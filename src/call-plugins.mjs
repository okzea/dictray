// Call plugins: programs that follow a call live. Each configured plugin is
// started with the call, gets the transcript as JSON lines on stdin, and
// prints cards on stdout that DicTray shows in a floating panel. The protocol
// is described in docs/call-plugins.md.
import { spawn as nodeSpawn } from 'node:child_process'
import path from 'node:path'
import readline from 'node:readline'
import { hookPathEnv, PIPE_CLOSE_GRACE_MS, processTreeAlive, terminateProcessTree } from './call-notes-hook.mjs'

export const CALL_PLUGIN_PROTOCOL_VERSION = 1
// How long a plugin gets after `end` to wrap up before it is terminated.
export const CALL_PLUGIN_EXIT_GRACE_MS = 30000
// Lines are dropped for a plugin that stops reading once this much is queued.
export const CALL_PLUGIN_MAX_PENDING_BYTES = 1024 * 1024
const MAX_PLUGINS = 8
const MAX_CARDS_PER_PLUGIN = 50
const MAX_TITLE = 200
const MAX_BODY = 4000
const MAX_STATUS = 200
const MAX_SOURCES = 8
const MAX_ACTIONS = 4
const KILL_GRACE_MS = 2000

function cleanText(value, limit) {
  return String(value ?? '').trim().slice(0, limit)
}

function cleanName(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, 40)
}

// `plugins` from the settings: [{ name, command: [argv...] }]. Invalid entries
// are skipped; names are made unique so cards and logs stay attributable.
export function normalizeCallPlugins(value) {
  if (!Array.isArray(value)) {
    return []
  }
  const plugins = []
  const names = new Set()
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.command)) {
      continue
    }
    const command = raw.command.map((part) => String(part ?? ''))
    if (!command.length || !command[0].trim()) {
      continue
    }
    let name = cleanName(raw.name) || `plugin ${plugins.length + 1}`
    for (let suffix = 2; names.has(name); suffix += 1) {
      name = `${cleanName(raw.name) || 'plugin'} ${suffix}`
    }
    names.add(name)
    plugins.push({ name, command })
    if (plugins.length >= MAX_PLUGINS) {
      break
    }
  }
  return plugins
}

function cleanSources(value) {
  if (!Array.isArray(value)) {
    return []
  }
  const sources = []
  for (const raw of value) {
    const url = cleanText(raw?.url, 2000)
    const filePath = cleanText(raw?.path, 2000)
    // Only web links and local files: no javascript:, file: or app schemes.
    const safeUrl = /^https?:\/\//i.test(url) ? url : ''
    if (!safeUrl && !filePath) {
      continue
    }
    const source = { label: cleanText(raw?.label, 120) || safeUrl || filePath }
    if (safeUrl) {
      source.url = safeUrl
    } else {
      source.path = filePath
    }
    sources.push(source)
    if (sources.length >= MAX_SOURCES) {
      break
    }
  }
  return sources
}

function cleanActions(value) {
  if (!Array.isArray(value)) {
    return []
  }
  const actions = []
  for (const raw of value) {
    const id = cleanText(raw?.id, 80)
    if (!id) {
      continue
    }
    actions.push({ id, label: cleanText(raw?.label, 60) || id })
    if (actions.length >= MAX_ACTIONS) {
      break
    }
  }
  return actions
}

// One stdout line from a plugin, validated. Returns null for anything that is
// not a known message, which then goes to the log only.
export function parsePluginMessage(line) {
  let message = null
  try {
    message = JSON.parse(String(line || ''))
  } catch {
    return null
  }
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return null
  }
  switch (message.type) {
    case 'card': {
      const id = cleanText(message.id, 80)
      const title = cleanText(message.title, MAX_TITLE)
      const body = cleanText(message.body, MAX_BODY)
      if (!id || (!title && !body)) {
        return null
      }
      return {
        type: 'card',
        id,
        title,
        body,
        sources: cleanSources(message.sources),
        actions: cleanActions(message.actions)
      }
    }
    case 'remove': {
      const id = cleanText(message.id, 80)
      return id ? { type: 'remove', id } : null
    }
    case 'status':
      return { type: 'status', text: cleanText(message.text, MAX_STATUS) }
    default:
      return null
  }
}

// A click on a card source. Only a target the card itself offers is opened, so
// the panel can never be made to open something else.
export function findCardSource(cards, key, target) {
  const card = (cards || []).find((item) => item.key === key)
  const source = card?.sources?.find((item) => (item.url || item.path) === target)
  if (!source) {
    return null
  }
  return source.url ? { url: source.url } : { path: source.path }
}

// Files a card may open in their default app. Card text can come from what was
// said on the call, so nothing that runs or installs is opened: executables,
// app bundles, scripts and installers are shown in Finder instead.
const RUNNABLE_EXTENSIONS = new Set([
  '.app', '.command', '.tool', '.sh', '.zsh', '.bash', '.csh', '.ksh', '.terminal',
  '.workflow', '.action', '.scpt', '.scptd', '.applescript', '.pkg', '.mpkg', '.dmg',
  '.prefpane', '.webloc', '.inetloc', '.fileloc', '.jar', '.py', '.rb', '.pl'
])

// `stat` is from fs.stat of the path, without the `:line` suffix.
export function sourceFileAction(filePath, stat) {
  if (!path.isAbsolute(String(filePath || '')) || !stat) {
    return 'none'
  }
  const runnable = RUNNABLE_EXTENSIONS.has(path.extname(filePath).toLowerCase()) ||
    (stat.isFile() && (stat.mode & 0o111) !== 0)
  if (!stat.isFile() || runnable) {
    return 'reveal'
  }
  return 'open'
}

// `path:line` or `path:line:column` from a source, as a plain path.
export function stripLineSuffix(filePath) {
  return String(filePath || '').replace(/:\d+(?::\d+)?$/, '')
}

export function buildPluginLine(entry = {}) {
  const track = entry.track === 'me' ? 'me' : 'them'
  const index = Number.isFinite(entry.index) ? entry.index : 0
  return {
    type: 'line',
    id: `${track}-${index}`,
    speaker: track,
    t: Math.round((Number(entry.startSeconds) || 0) * 10) / 10,
    text: String(entry.text || ''),
    final: true
  }
}

// Starts the plugins for one call and keeps the panel state (cards and status
// lines) they produce. Never throws into the recorder: a plugin that fails is
// reported through onPluginExit and the call goes on.
export function createCallPluginHost({
  plugins,
  spawn = nodeSpawn,
  env = process.env,
  exitGraceMs = CALL_PLUGIN_EXIT_GRACE_MS,
  maxPendingBytes = CALL_PLUGIN_MAX_PENDING_BYTES,
  onPanelChange = () => {},
  onPluginExit = () => {},
  log = () => {}
}) {
  const running = new Map()
  // Insertion order is display order, newest first after reversal.
  const cards = new Map()
  const statuses = new Map()
  let ended = false

  function panelChanged() {
    try {
      onPanelChange(panelState())
    } catch {
      // A listener failure must not stop the plugins.
    }
  }

  function panelState() {
    return {
      cards: [...cards.values()].reverse().map((card) => ({ ...card })),
      statuses: [...statuses.entries()]
        .filter(([, text]) => text)
        .map(([plugin, text]) => ({ plugin, text }))
    }
  }

  function cardKey(plugin, id) {
    return `${plugin}\u0000${id}`
  }

  function handleMessage(plugin, message) {
    if (message.type === 'card') {
      const key = cardKey(plugin, message.id)
      const card = { key, plugin, ...message, pending: false }
      delete card.type
      if (cards.has(key)) {
        cards.set(key, card)
      } else {
        cards.set(key, card)
        const own = [...cards.values()].filter((item) => item.plugin === plugin)
        if (own.length > MAX_CARDS_PER_PLUGIN) {
          cards.delete(own[0].key)
        }
      }
    } else if (message.type === 'remove') {
      if (!cards.delete(cardKey(plugin, message.id))) {
        return
      }
    } else if (message.type === 'status') {
      statuses.set(plugin, message.text)
    }
    panelChanged()
  }

  // Transcript lines are dropped while a plugin is not reading; the messages
  // it must not miss (an action click, the end) are always queued.
  function write(name, message, { force = false } = {}) {
    const item = running.get(name)
    if (!item || item.closed || !item.child.stdin || item.child.stdin.destroyed) {
      return false
    }
    const stdin = item.child.stdin
    if (!force && (stdin.writableLength || 0) > maxPendingBytes) {
      if (!item.overflowLogged) {
        item.overflowLogged = true
        log(`${name}: not reading its input, lines are being dropped.`)
      }
      return false
    }
    try {
      stdin.write(`${JSON.stringify(message)}\n`)
      return true
    } catch {
      return false
    }
  }

  function broadcast(message, options) {
    for (const name of running.keys()) {
      write(name, message, options)
    }
  }

  function startOne(plugin, startMessage) {
    let child
    try {
      child = spawn(plugin.command[0], plugin.command.slice(1), {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...env, PATH: hookPathEnv(env.PATH) },
        // Its own process group, so ending it also ends what it started.
        detached: process.platform !== 'win32',
        windowsHide: true
      })
    } catch (error) {
      onPluginExit({ name: plugin.name, expected: false, message: String(error?.message || error) })
      return
    }
    const item = { child, closed: false, overflowLogged: false, exited: null }
    item.exited = new Promise((resolve) => {
      let done = false
      const finish = (result) => {
        if (done) {
          return
        }
        done = true
        item.closed = true
        resolve(result)
        onPluginExit({ name: plugin.name, expected: ended, ...result })
      }
      child.once('close', (code, signal) => finish({ code, signal, message: '' }))
      // 'close' also waits for the pipes, which a leftover subprocess may keep
      // open: after the plugin itself exited, give them a moment, then move on.
      child.once('exit', (code, signal) => {
        setTimeout(() => finish({ code, signal, message: '' }), PIPE_CLOSE_GRACE_MS).unref?.()
      })
      child.once('error', (error) => finish({ code: null, signal: null, message: String(error?.message || error) }))
    })
    // A plugin that closes stdin early is not an error for DicTray.
    child.stdin?.on('error', () => {})
    if (child.stdout) {
      readline.createInterface({ input: child.stdout }).on('line', (line) => {
        const message = parsePluginMessage(line)
        if (message) {
          handleMessage(plugin.name, message)
        } else if (String(line).trim()) {
          log(`${plugin.name}: ${String(line).trim().slice(0, 500)}`)
        }
      })
    }
    if (child.stderr) {
      readline.createInterface({ input: child.stderr }).on('line', (line) => {
        if (String(line).trim()) {
          log(`${plugin.name}: ${String(line).trim().slice(0, 500)}`)
        }
      })
    }
    running.set(plugin.name, item)
    write(plugin.name, startMessage)
  }

  function start({ sessionDir = '', startedAt = Date.now() } = {}) {
    const startMessage = {
      type: 'start',
      version: CALL_PLUGIN_PROTOCOL_VERSION,
      sessionDir: String(sessionDir || ''),
      startedAt: new Date(startedAt).toISOString(),
      speakers: ['me', 'them']
    }
    for (const plugin of plugins) {
      startOne(plugin, startMessage)
    }
  }

  function sendLine(entry) {
    if (!ended) {
      broadcast(buildPluginLine(entry))
    }
  }

  // A click on a card button. The buttons stay greyed until the plugin
  // replaces or removes the card.
  function sendAction(key, actionId) {
    const card = cards.get(key)
    if (!card || card.pending || !card.actions.some((action) => action.id === actionId)) {
      return false
    }
    if (!write(card.plugin, { type: 'action', card: card.id, action: actionId }, { force: true })) {
      return false
    }
    cards.set(key, { ...card, pending: true })
    panelChanged()
    return true
  }

  // The user closed a card. The plugin is not told; sending the same id
  // again brings it back.
  function dismiss(key) {
    if (cards.delete(key)) {
      panelChanged()
    }
  }

  async function terminate(item) {
    await terminateProcessTree(item.child, { graceMs: KILL_GRACE_MS })
    let timer = null
    await Promise.race([
      item.exited,
      new Promise((resolve) => {
        timer = setTimeout(resolve, PIPE_CLOSE_GRACE_MS)
      })
    ])
    clearTimeout(timer)
  }

  // Ends the grace period now (DicTray is quitting): plugins still running
  // are terminated right away.
  let hurryEnd = null
  const hurried = new Promise((resolve) => {
    hurryEnd = resolve
  })
  function hurry() {
    hurryEnd(true)
  }

  // Tells every plugin the call ended, closes their input and waits for them
  // to exit, terminating the ones still running after the grace period.
  async function end({ durationSeconds = 0, transcriptPath = '' } = {}, { graceMs = exitGraceMs } = {}) {
    if (ended) {
      return
    }
    broadcast(
      { type: 'end', durationSeconds: Math.max(0, Math.round(durationSeconds)), transcriptPath: String(transcriptPath || '') },
      { force: true }
    )
    ended = true
    const items = [...running.values()]
    for (const item of items) {
      try {
        item.child.stdin?.end()
      } catch {
        // Already gone.
      }
    }
    await Promise.all(items.map(async (item) => {
      let timer = null
      const timedOut = await Promise.race([
        item.exited.then(() => false),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(true), graceMs)
        }),
        hurried
      ])
      clearTimeout(timer)
      // A plugin that exited may still leave processes behind: they go too.
      if (timedOut || processTreeAlive(item.child)) {
        await terminate(item)
      }
    }))
    statuses.clear()
    panelChanged()
  }

  return { start, sendLine, sendAction, dismiss, end, hurry, panelState }
}
