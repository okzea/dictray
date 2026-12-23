import { spawn } from 'node:child_process'
import readline from 'node:readline'

const REPLY_TIMEOUT_MS = 5000
const FALLBACK_HOLDER = 'app-ducking'


function clampUnit(value, fallback = 0) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) {
    return fallback
  }
  return Math.max(0, Math.min(1, numeric))
}

/**
 * Talks to a long-running `<helper> duck-apps <pid>` that lowers every other
 * app's audio and leaves the system volume and our own process tree (earcons
 * included) alone: `WindowsSystemVolume.exe` (per-session channel volumes) or
 * `macos-app-ducking` (a muting process tap replayed at a lower gain). One
 * command per line, one JSON reply per line. If DicTray dies, the helper's
 * stdin closes and it restores. If the helper itself is killed, the next one
 * repairs the volumes from `recordPath` (Windows only).
 */
export class AppDuckingHelperBridge {
  constructor({ helperPath, rootPid = process.pid, recordPath = '', logger = () => {} } = {}) {
    this.helperPath = helperPath
    this.rootPid = rootPid
    this.recordPath = recordPath
    this.lost = false
    this.logger = logger
    this.child = null
    this.pending = []
  }

  duck(level) {
    return this.send(`duck ${clampUnit(level, 0.3).toFixed(3)}`)
  }

  restore() {
    if (!this.child && !(this.lost && this.recordPath)) {
      // Nothing running means nothing ducked: a dead helper restored on exit.
      // A killed one did not, so a new one is started to repair the volumes.
      return Promise.resolve({ ok: true, restored: 0 })
    }
    return this.send('restore')
  }

  // Starts the helper now, which repairs what a killed one left lowered.
  recover() {
    if (this.recordPath && !this.child) {
      this.start()
    }
  }

  close() {
    const child = this.child
    this.child = null
    child?.stdin?.end()
  }

  start() {
    const child = spawn(this.helperPath, ['duck-apps', String(this.rootPid), ...(this.recordPath ? [this.recordPath] : [])], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    this.child = child
    this.lost = false

    const fail = (error) => {
      if (this.child === child) {
        this.child = null
        this.lost = true
      }
      for (const entry of this.pending.splice(0)) {
        clearTimeout(entry.timer)
        entry.reject(error)
      }
    }

    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      const entry = this.pending.shift()
      if (!entry) {
        return
      }
      clearTimeout(entry.timer)
      let reply = null
      try {
        reply = JSON.parse(line)
      } catch {
        entry.reject(new Error(`Unreadable app ducking reply: ${line}`))
        return
      }
      if (reply?.ok) {
        entry.resolve(reply)
      } else {
        entry.reject(new Error(reply?.error || 'App ducking failed.'))
      }
    })
    child.stderr.on('data', (chunk) => {
      this.logger(`[dictray] App ducking helper: ${String(chunk || '').trim()}`)
    })
    child.on('error', fail)
    child.stdin.on('error', fail)
    child.on('exit', (code) => fail(new Error(`App ducking helper exited with code ${code ?? 1}`)))
    return child
  }

  send(command) {
    return new Promise((resolve, reject) => {
      const child = this.child || this.start()
      const entry = { resolve, reject, timer: null }
      entry.timer = setTimeout(() => {
        const index = this.pending.indexOf(entry)
        if (index >= 0) {
          this.pending.splice(index, 1)
        }
        reject(new Error(`App ducking helper did not answer "${command}".`))
      }, REPLY_TIMEOUT_MS)
      this.pending.push(entry)
      child.stdin.write(`${command}\n`)
    })
  }
}

export const WindowsAppDuckingBridge = AppDuckingHelperBridge

/**
 * Same contract as VolumeDuckCoordinator (holders, lowest level wins, ordered
 * queue), but ducks other apps instead of the system volume. The level is the
 * share of its own volume each other app keeps.
 *
 * With a fallback (a VolumeDuckCoordinator), a duck the helper refuses (no
 * System Audio Recording permission on macOS, helper missing) ducks the system
 * volume instead, until the last holder leaves; the next duck tries per-app
 * again.
 *
 * `videos` (macOS; the Windows helper does it itself) pauses the playing video
 * once everything is ducked, and resumes it with the volume.
 */
export class AppDuckCoordinator {
  constructor({ bridge, fallback = null, videos = null, logger = () => {} } = {}) {
    this.bridge = bridge
    this.fallback = fallback
    this.videos = videos
    this.fallbackActive = false
    this.logger = logger
    this.holders = new Map()
    this.appliedLevel = null
    this.queue = Promise.resolve()
  }

  // Our own sounds are never ducked, so callers need not time around them.
  get keepsOwnAudio() {
    return !this.fallbackActive
  }

  isDucked() {
    return this.holders.size > 0
  }

  hasHolder(holder) {
    return this.holders.has(holder)
  }

  holderIds() {
    return [...this.holders.keys()]
  }

  acquire(holder, level) {
    return this.enqueue(async () => {
      this.holders.set(String(holder), clampUnit(level, 0.3))
      await this.apply()
    })
  }

  release(holder) {
    return this.enqueue(async () => {
      if (!this.holders.delete(String(holder))) {
        return
      }
      await this.apply()
    })
  }

  releaseMatching(predicate) {
    return this.enqueue(async () => {
      let changed = false
      for (const holder of [...this.holders.keys()]) {
        if (predicate(holder)) {
          this.holders.delete(holder)
          changed = true
        }
      }
      if (changed) {
        await this.apply()
      }
    })
  }

  releaseAll() {
    return this.releaseMatching(() => true)
  }

  // The helper restores on its own when DicTray dies. Only a killed helper
  // leaves volumes lowered, and starting a new one repairs them.
  async recoverAfterCrash() {
    this.bridge.recover?.()
  }

  async dispose() {
    await this.releaseAll().catch(() => null)
    this.bridge.close?.()
  }

  enqueue(task) {
    const run = this.queue.then(task)
    this.queue = run.catch((error) => {
      this.logger(`[dictray] App ducking failed: ${error?.message || error}`)
    })
    return run
  }

  async apply() {
    const target = this.holders.size ? Math.min(...this.holders.values()) : null
    if (target === null || target >= 1) {
      // Together, so the video fades back up with everything else.
      const resumed = this.videos?.resume()
      try {
        await this.applyLevel(target)
      } finally {
        await resumed
      }
      return
    }
    await this.applyLevel(target)
    // Not before: the helper checks its permission by listening to what plays.
    this.videos?.begin()
  }

  async applyLevel(target) {
    if (this.fallbackActive) {
      if (target === null) {
        this.fallbackActive = false
        await this.fallback.releaseAll()
      } else {
        await this.fallback.acquire(FALLBACK_HOLDER, target)
      }
      return
    }
    if (target === null || target >= 1) {
      if (this.appliedLevel !== null) {
        this.appliedLevel = null
        await this.bridge.restore()
      }
      return
    }
    if (this.appliedLevel !== null && Math.abs(this.appliedLevel - target) < 0.001) {
      return
    }
    this.appliedLevel = target
    try {
      await this.bridge.duck(target)
    } catch (error) {
      if (!this.fallback) {
        throw error
      }
      this.logger(`[dictray] Per-app ducking unavailable, ducking the system volume instead: ${error?.message || error}`)
      this.appliedLevel = null
      await this.bridge.restore().catch(() => null)
      this.fallbackActive = true
      await this.fallback.acquire(FALLBACK_HOLDER, target)
    }
  }
}
