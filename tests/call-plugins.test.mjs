import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildPluginLine,
  createCallPluginHost,
  findCardSource,
  normalizeCallPlugins,
  parsePluginMessage,
  sourceFileAction,
  stripLineSuffix
} from '../src/call-plugins.mjs'

const node = process.execPath

function waitFor(predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const tick = () => {
      const value = predicate()
      if (value) {
        resolve(value)
      } else if (Date.now() - started > timeoutMs) {
        reject(new Error('Timed out waiting.'))
      } else {
        setTimeout(tick, 10)
      }
    }
    tick()
  })
}

test('normalizeCallPlugins keeps valid argv entries with unique names', () => {
  assert.deepEqual(normalizeCallPlugins('copilot'), [])
  assert.deepEqual(normalizeCallPlugins([
    { name: 'copilot', command: ['a'] },
    { name: 'copilot', command: ['b', 1] },
    { command: [] },
    { name: 'no command' },
    { command: ['c'] }
  ]), [
    { name: 'copilot', command: ['a'] },
    { name: 'copilot 2', command: ['b', '1'] },
    { name: 'plugin 3', command: ['c'] }
  ])
})

test('parsePluginMessage validates cards and drops unsafe links', () => {
  assert.equal(parsePluginMessage('not json'), null)
  assert.equal(parsePluginMessage('{"type":"card","id":"x"}'), null)
  assert.equal(parsePluginMessage('{"type":"nope"}'), null)
  assert.deepEqual(parsePluginMessage(JSON.stringify({
    type: 'card',
    id: 'q-1',
    title: ' Limit ',
    body: 'Two lines',
    sources: [
      { label: 'Docs', url: 'https://example.com/docs' },
      { label: 'Bad', url: 'javascript:alert(1)' },
      { path: 'src/rules.js:42' }
    ],
    actions: [{ id: 'task', label: 'Create task' }, { label: 'no id' }]
  })), {
    type: 'card',
    id: 'q-1',
    title: 'Limit',
    body: 'Two lines',
    sources: [
      { label: 'Docs', url: 'https://example.com/docs' },
      { label: 'src/rules.js:42', path: 'src/rules.js:42' }
    ],
    actions: [{ id: 'task', label: 'Create task' }]
  })
  assert.deepEqual(parsePluginMessage('{"type":"remove","id":"q-1"}'), { type: 'remove', id: 'q-1' })
  assert.deepEqual(parsePluginMessage('{"type":"status","text":"Searching"}'), { type: 'status', text: 'Searching' })
})

test('buildPluginLine turns a transcript entry into a line message', () => {
  assert.deepEqual(buildPluginLine({ track: 'them', index: 3, startSeconds: 30, text: 'Hello' }), {
    type: 'line', id: 'them-3', speaker: 'them', t: 30, text: 'Hello', final: true
  })
})

// Echoes every message it gets as a card, and answers actions with a status.
const ECHO_PLUGIN = `
  const rl = require('node:readline').createInterface({ input: process.stdin })
  let n = 0
  rl.on('line', (raw) => {
    const m = JSON.parse(raw)
    if (m.type === 'start') console.log(JSON.stringify({ type: 'status', text: 'v' + m.version }))
    if (m.type === 'line') {
      n += 1
      console.log('plain log line')
      console.log(JSON.stringify({ type: 'card', id: 'c' + n, title: m.speaker, body: m.text, actions: [{ id: 'ok', label: 'OK' }] }))
    }
    if (m.type === 'action') console.log(JSON.stringify({ type: 'remove', id: m.card }))
    if (m.type === 'end') console.error('ended after ' + m.durationSeconds + 's')
  })
`

test('plugins get the call as JSON lines and their cards reach the panel', async () => {
  const panels = []
  const logs = []
  const exits = []
  const host = createCallPluginHost({
    plugins: [{ name: 'echo', command: [node, '-e', ECHO_PLUGIN] }],
    onPanelChange: (state) => panels.push(state),
    onPluginExit: (exit) => exits.push(exit),
    log: (line) => logs.push(line)
  })
  host.start({ sessionDir: '/calls/x', startedAt: 0 })
  host.sendLine({ track: 'them', index: 0, startSeconds: 0, text: 'What is the limit?' })
  host.sendLine({ track: 'me', index: 1, startSeconds: 10, text: 'Let me check.' })

  const state = await waitFor(() => {
    const last = panels.at(-1)
    return last?.cards.length === 2 ? last : null
  })
  assert.deepEqual(state.statuses, [{ plugin: 'echo', text: 'v1' }])
  assert.deepEqual(state.cards.map((card) => card.title), ['me', 'them'], 'newest card first')

  const first = state.cards.find((card) => card.id === 'c1')
  assert.equal(host.sendAction(first.key, 'unknown'), false)
  assert.equal(host.sendAction(first.key, 'ok'), true)
  assert.equal(host.panelState().cards.find((card) => card.id === 'c1').pending, true)
  await waitFor(() => host.panelState().cards.length === 1)

  host.dismiss(host.panelState().cards[0].key)
  assert.equal(host.panelState().cards.length, 0)

  await host.end({ durationSeconds: 12.4, transcriptPath: '/calls/x/transcript.md' })
  assert.deepEqual(host.panelState().statuses, [])
  assert.ok(logs.includes('echo: plain log line'))
  assert.ok(logs.includes('echo: ended after 12s'))
  assert.equal(exits.length, 1)
  assert.equal(exits[0].expected, true)
  assert.equal(exits[0].code, 0)
})

test('a plugin that dies or never starts is reported and the others keep going', async () => {
  const exits = []
  const host = createCallPluginHost({
    plugins: [
      { name: 'crash', command: [node, '-e', 'process.exit(3)'] },
      { name: 'missing', command: ['/nonexistent/dictray-plugin'] },
      { name: 'echo', command: [node, '-e', ECHO_PLUGIN] }
    ],
    onPluginExit: (exit) => exits.push(exit)
  })
  host.start()
  await waitFor(() => exits.length === 2)
  assert.deepEqual(exits.map((exit) => exit.name).sort(), ['crash', 'missing'])
  assert.ok(exits.every((exit) => exit.expected === false))

  host.sendLine({ track: 'them', index: 0, startSeconds: 0, text: 'Still there?' })
  await waitFor(() => host.panelState().cards.length === 1)
  await host.end()
})

test('a plugin that ignores the end is terminated after the grace period', async () => {
  const host = createCallPluginHost({
    plugins: [{ name: 'stubborn', command: [node, '-e', 'process.stdin.resume(); process.stdin.on("end", () => setInterval(() => {}, 1000))'] }]
  })
  host.start()
  const started = Date.now()
  await host.end({}, { graceMs: 200 })
  assert.ok(Date.now() - started < 3000)
})

test('ending a plugin also ends the subprocesses it started, even one that ignores SIGTERM', { skip: process.platform === 'win32' }, async () => {
  // The plugin starts a long subprocess that inherits its output, then
  // ignores the end: both must be gone, and end() must not wait for them.
  const script = `
    const { spawn } = require('node:child_process')
    const sub = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: 'inherit' })
    console.log(JSON.stringify({ type: 'status', text: String(sub.pid) }))
    process.stdin.resume()
    process.stdin.on('end', () => setInterval(() => {}, 1000))
  `
  const host = createCallPluginHost({ plugins: [{ name: 'parent', command: [node, '-e', script] }] })
  host.start()
  const subPid = Number(await waitFor(() => host.panelState().statuses?.[0]?.text))
  assert.ok(subPid > 0)
  const started = Date.now()
  await host.end({}, { graceMs: 100 })
  assert.ok(Date.now() - started < 3000, 'end() waited for the subprocess')
  // SIGKILL was sent before end() returned; the system reaps it right after.
  await waitFor(() => {
    try {
      process.kill(subPid, 0)
      return false
    } catch {
      return true
    }
  }, 1000)
})

test('a plugin behind on its input still gets the end', async () => {
  // Reads nothing for a while, so its input backs up past the limit.
  const script = `
    setTimeout(() => {
      let buffer = ''
      process.stdin.on('data', (chunk) => {
        buffer += chunk
        if (buffer.includes('"type":"end"')) {
          console.log(JSON.stringify({ type: 'status', text: 'got end' }))
        }
      })
    }, 500)
  `
  const statuses = []
  const host = createCallPluginHost({
    plugins: [{ name: 'slow-reader', command: [node, '-e', script] }],
    maxPendingBytes: 1000,
    onPanelChange: (state) => statuses.push(...state.statuses.map((status) => status.text))
  })
  host.start()
  for (let index = 0; index < 200; index += 1) {
    host.sendLine({ track: 'them', index, startSeconds: index, text: 'x'.repeat(2000) })
  }
  const ending = host.end({}, { graceMs: 3000 })
  await waitFor(() => statuses.includes('got end'), 3000)
  await ending
})

test('hurry() cuts the grace period short', async () => {
  const host = createCallPluginHost({
    plugins: [{ name: 'slow', command: [node, '-e', 'process.stdin.resume(); process.stdin.on("end", () => setInterval(() => {}, 1000))'] }]
  })
  host.start()
  const started = Date.now()
  const ending = host.end({}, { graceMs: 60000 })
  setTimeout(() => host.hurry(), 100)
  await ending
  assert.ok(Date.now() - started < 5000)
})

test('only a source the card offers can be opened', () => {
  const cards = [{ key: 'p\u0000c1', sources: [{ label: 'Docs', url: 'https://example.com' }, { label: 'f', path: '/repo/a.js:3' }] }]
  assert.deepEqual(findCardSource(cards, 'p\u0000c1', 'https://example.com'), { url: 'https://example.com' })
  assert.deepEqual(findCardSource(cards, 'p\u0000c1', '/repo/a.js:3'), { path: '/repo/a.js:3' })
  assert.equal(findCardSource(cards, 'p\u0000c1', '/Applications/Calculator.app'), null)
  assert.equal(findCardSource(cards, 'other', 'https://example.com'), null)
})

test('files that could run something are revealed, not opened', () => {
  const file = (mode = 0o644) => ({ isFile: () => true, mode })
  const dir = { isFile: () => false, mode: 0o755 }
  assert.equal(stripLineSuffix('/repo/a.js:12:4'), '/repo/a.js')
  assert.equal(sourceFileAction('/repo/a.js', file()), 'open')
  assert.equal(sourceFileAction('/repo/README.md', file()), 'open')
  assert.equal(sourceFileAction('relative/a.js', file()), 'none')
  assert.equal(sourceFileAction('/repo/missing.js', null), 'none')
  assert.equal(sourceFileAction('/repo/run.command', file()), 'reveal')
  assert.equal(sourceFileAction('/repo/Install.PKG', file()), 'reveal')
  assert.equal(sourceFileAction('/repo/bin/tool', file(0o755)), 'reveal')
  assert.equal(sourceFileAction('/Applications/Calculator.app', dir), 'reveal')
})
