// Runs a user-configured command after a call transcript is saved, so the
// transcript can be sent anywhere (a notes app, a ticket, an email) without
// DicTray knowing about the destination.
//
// Contract:
// - The command is an argv array, run without a shell.
// - stdin gets one JSON object (see buildCallNotesHookPayload).
// - Exit 0 is success; the last non-empty stdout line, if any, is shown to the
//   user (a link to the created note, "Skipped", ...).
// - Any other exit, a spawn error or the timeout is a failure; the last
//   non-empty stderr line is shown.
import { spawn as nodeSpawn } from 'node:child_process'
import path from 'node:path'

export const CALL_NOTES_HOOK_VERSION = 1
// The command may wait for the user (a picker dialog), so allow minutes.
export const CALL_NOTES_HOOK_TIMEOUT_MS = 10 * 60 * 1000
const OUTPUT_LIMIT = 64 * 1024
// After the timeout, how long a command gets to exit on SIGTERM before SIGKILL.
const KILL_GRACE_MS = 2000
// Once a command has exited, how long to wait for its pipes to close. A
// subprocess it left behind can hold them open forever.
export const PIPE_CLOSE_GRACE_MS = 1000

// Ends a command and every process it started. On macOS and Linux the command
// leads its own process group (spawned detached); on Windows taskkill walks
// the tree.
export function killProcessTree(child, signal, { platform = process.platform, spawn = nodeSpawn } = {}) {
  const pid = child?.pid
  try {
    if (pid && platform === 'win32') {
      spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true }).on?.('error', () => {})
    } else if (pid) {
      process.kill(-pid, signal)
    } else {
      child?.kill?.(signal)
    }
  } catch {
    // The group is gone; make sure the command itself is too.
    try {
      child?.kill?.(signal)
    } catch {
      // Already gone.
    }
  }
}

// Apps started from Finder or launchd get a minimal PATH; add the usual
// package manager folders so a bare command name like `node` still resolves.
const EXTRA_PATH_DIRS = ['/opt/homebrew/bin', '/usr/local/bin']

export function normalizeCallNotesHookCommand(value) {
  if (!Array.isArray(value)) {
    return null
  }
  const argv = value.map((part) => String(part ?? ''))
  if (!argv.length || !argv[0].trim()) {
    return null
  }
  return argv
}

export function buildCallNotesHookPayload(result = {}) {
  return {
    version: CALL_NOTES_HOOK_VERSION,
    transcriptPath: String(result.transcriptPath || ''),
    sessionDir: result.transcriptPath ? path.dirname(result.transcriptPath) : '',
    startedAt: result.startedAt ? new Date(result.startedAt).toISOString() : '',
    durationSeconds: result.startedAt && result.stoppedAt
      ? Math.max(0, Math.round((result.stoppedAt - result.startedAt) / 1000))
      : 0,
    entries: Array.isArray(result.entries) ? result.entries.length : 0,
    markdown: String(result.markdown || '')
  }
}

export function hookPathEnv(currentPath = '', platform = process.platform) {
  if (platform === 'win32') {
    return currentPath
  }
  const parts = String(currentPath || '').split(path.delimiter).filter(Boolean)
  for (const dir of EXTRA_PATH_DIRS) {
    if (!parts.includes(dir)) {
      parts.push(dir)
    }
  }
  return parts.join(path.delimiter)
}

function lastLine(text) {
  const lines = String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  return lines.length ? lines[lines.length - 1] : ''
}

export function runCallNotesHook({
  command,
  payload,
  spawn = nodeSpawn,
  env = process.env,
  timeoutMs = CALL_NOTES_HOOK_TIMEOUT_MS
}) {
  const argv = normalizeCallNotesHookCommand(command)
  if (!argv) {
    return Promise.resolve({ ok: false, code: null, message: 'The call notes command is not set up correctly.' })
  }
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let timer = null
    let child

    const finish = (result) => {
      if (settled) {
        return
      }
      settled = true
      if (timer) {
        clearTimeout(timer)
      }
      resolve(result)
    }

    try {
      child = spawn(argv[0], argv.slice(1), {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...env, PATH: hookPathEnv(env.PATH) },
        // Its own process group, so a timeout also ends what it started.
        detached: process.platform !== 'win32',
        windowsHide: true
      })
    } catch (error) {
      finish({ ok: false, code: null, message: String(error?.message || error) })
      return
    }

    const kill = (signal) => killProcessTree(child, signal)
    const timedOutResult = { ok: false, code: null, message: 'The call notes command took too long and was stopped.' }
    timer = setTimeout(() => {
      timedOut = true
      kill('SIGTERM')
      // A command that ignores SIGTERM must not hold the hook forever.
      timer = setTimeout(() => {
        kill('SIGKILL')
        finish(timedOutResult)
      }, KILL_GRACE_MS)
    }, timeoutMs)

    // Keep the tail: the last line is the one reported.
    child.stdout?.setEncoding?.('utf8')
    child.stderr?.setEncoding?.('utf8')
    child.stdout?.on('data', (chunk) => {
      stdout = (stdout + chunk).slice(-OUTPUT_LIMIT)
    })
    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-OUTPUT_LIMIT)
    })
    child.on('error', (error) => {
      finish({ ok: false, code: null, message: String(error?.message || error) })
    })
    const settle = (code) => {
      if (timedOut) {
        finish({ ...timedOutResult, code })
        return
      }
      if (code === 0) {
        finish({ ok: true, code, message: lastLine(stdout) })
        return
      }
      finish({ ok: false, code, message: lastLine(stderr) || `The call notes command exited with code ${code}.` })
    }
    child.on('close', (code) => settle(code))
    // 'close' also waits for the pipes, which a subprocess the command left
    // running may keep open: once the command itself exited, move on.
    child.on('exit', (code) => {
      setTimeout(() => settle(code), PIPE_CLOSE_GRACE_MS).unref?.()
    })

    // A command that ignores stdin closes it early; that is not a failure.
    child.stdin?.on('error', () => {})
    child.stdin?.end(`${JSON.stringify(payload)}\n`)
  })
}
