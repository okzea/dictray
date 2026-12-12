import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildCallNotesHookPayload,
  hookPathEnv,
  normalizeCallNotesHookCommand,
  runCallNotesHook
} from '../src/call-notes-hook.mjs'

const node = process.execPath

test('normalizeCallNotesHookCommand accepts argv arrays only', () => {
  assert.equal(normalizeCallNotesHookCommand('notes-tool import'), null)
  assert.equal(normalizeCallNotesHookCommand([]), null)
  assert.equal(normalizeCallNotesHookCommand(['  ']), null)
  assert.deepEqual(normalizeCallNotesHookCommand(['tool', 1]), ['tool', '1'])
})

test('buildCallNotesHookPayload describes the saved call', () => {
  const payload = buildCallNotesHookPayload({
    transcriptPath: '/calls/2026-12-11_10-00-00/transcript.md',
    startedAt: Date.UTC(2026, 11, 11, 10, 0, 0),
    stoppedAt: Date.UTC(2026, 11, 11, 10, 12, 30),
    entries: [{}, {}],
    markdown: '# Call'
  })
  assert.deepEqual(payload, {
    version: 1,
    transcriptPath: '/calls/2026-12-11_10-00-00/transcript.md',
    sessionDir: '/calls/2026-12-11_10-00-00',
    startedAt: '2026-12-11T10:00:00.000Z',
    durationSeconds: 750,
    entries: 2,
    markdown: '# Call'
  })
})

test('hookPathEnv appends package manager folders once', () => {
  assert.equal(hookPathEnv('/usr/bin:/bin', 'darwin'), '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin')
  assert.equal(hookPathEnv('/opt/homebrew/bin:/usr/bin', 'darwin'), '/opt/homebrew/bin:/usr/bin:/usr/local/bin')
  assert.equal(hookPathEnv('C:\\bin', 'win32'), 'C:\\bin')
})

test('runCallNotesHook passes the payload on stdin and reports the last stdout line', async () => {
  const script = `
    let input = ''
    process.stdin.on('data', (c) => { input += c })
    process.stdin.on('end', () => {
      const payload = JSON.parse(input)
      console.log('working')
      console.log('Saved ' + payload.entries + ' lines')
    })
  `
  const outcome = await runCallNotesHook({ command: [node, '-e', script], payload: { entries: 3 } })
  assert.deepEqual(outcome, { ok: true, code: 0, message: 'Saved 3 lines' })
})

test('runCallNotesHook reports stderr on failure', async () => {
  const outcome = await runCallNotesHook({
    command: [node, '-e', 'console.error("first"); console.error("no project chosen"); process.exit(2)'],
    payload: {}
  })
  assert.deepEqual(outcome, { ok: false, code: 2, message: 'no project chosen' })
})

test('runCallNotesHook survives a command that ignores stdin', async () => {
  const outcome = await runCallNotesHook({
    command: [node, '-e', 'process.stdin.destroy(); console.log("ok")'],
    payload: { markdown: 'x'.repeat(200000) }
  })
  assert.equal(outcome.ok, true)
  assert.equal(outcome.message, 'ok')
})

test('runCallNotesHook reports a missing command', async () => {
  const outcome = await runCallNotesHook({ command: ['/nonexistent/call-notes-tool'], payload: {} })
  assert.equal(outcome.ok, false)
  assert.match(outcome.message, /ENOENT/)
})

test('runCallNotesHook stops a command that hangs', async () => {
  const outcome = await runCallNotesHook({
    command: [node, '-e', 'setTimeout(() => {}, 60000)'],
    payload: {},
    timeoutMs: 200
  })
  assert.equal(outcome.ok, false)
  assert.match(outcome.message, /took too long/)
})

test('runCallNotesHook gives up on a command that ignores SIGTERM', async () => {
  const outcome = await runCallNotesHook({
    command: [node, '-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'],
    payload: {},
    timeoutMs: 200
  })
  assert.equal(outcome.ok, false)
  assert.match(outcome.message, /took too long/)
})

test('runCallNotesHook reports the last line of long output', async () => {
  const outcome = await runCallNotesHook({
    command: [node, '-e', 'for (let i = 0; i < 5000; i++) console.log("progress line " + i); console.log("https://notes.test/1")'],
    payload: {}
  })
  assert.deepEqual(outcome, { ok: true, code: 0, message: 'https://notes.test/1' })
})

test('runCallNotesHook reports a command that cannot be spawned', async () => {
  const outcome = await runCallNotesHook({ command: ['bad\u0000name'], payload: {} })
  assert.equal(outcome.ok, false)
  assert.ok(outcome.message)
})

test('runCallNotesHook does not wait for a subprocess the command left running', async () => {
  // The subprocess inherits stdout, so the pipe stays open after the command exits.
  const script = `
    const { spawn } = require('node:child_process')
    const sub = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'inherit' })
    sub.unref()
    console.log('Done')
    process.exit(0)
  `
  const started = Date.now()
  const outcome = await runCallNotesHook({ command: [node, '-e', script], payload: {} })
  assert.ok(Date.now() - started < 5000, 'waited for the subprocess')
  assert.deepEqual(outcome, { ok: true, code: 0, message: 'Done' })
})
