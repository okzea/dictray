import { readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import path from 'node:path'

// How far the volume may drift from the level we set before we treat it as
// the user's own change and stop restoring over it.
const USER_CHANGE_TOLERANCE = 0.02

function clampUnit(value, fallback = 0) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) {
    return fallback
  }
  return Math.max(0, Math.min(1, numeric))
}

/**
 * Owns the system output volume while anything wants it ducked.
 *
 * Several holders can duck at once: the local push-to-talk and any number of
 * nearby peers. The volume sits at the lowest level any holder asks for, and
 * goes back to the level it had before the first holder arrived only once the
 * last holder has left. Every operation runs in order on one queue, so a
 * release can never overtake the acquire it undoes.
 *
 * With a baselinePath, the pre-duck level is written to disk while ducked, so a
 * crash mid-dictation can be repaired at the next start by recoverAfterCrash().
 */
export class VolumeDuckCoordinator {
  constructor({ bridge, baselinePath = '', logger = () => {} } = {}) {
    this.bridge = bridge
    this.baselinePath = String(baselinePath || '').trim()
    this.logger = logger
    this.holders = new Map()
    // { level, muted } as found before ducking; appliedLevel: the level we last
    // set, or null when we have not touched the volume; userOverride: the user
    // changed the volume while ducked, so we leave it alone until released.
    this.baseline = null
    this.queue = Promise.resolve()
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

  // Restores a volume left ducked by a previous run that never got to restore
  // it, as long as nobody has touched the volume since.
  recoverAfterCrash() {
    return this.enqueue(async () => {
      const saved = await this.readSavedBaseline()
      if (!saved) {
        return false
      }
      await this.clearSavedBaseline()
      if (saved.appliedLevel === null || saved.appliedLevel === undefined) {
        return false
      }
      const current = await this.bridge.getState()
      if (!this.stillAtAppliedLevel(current, saved.appliedLevel)) {
        return false
      }
      await this.bridge.setState({ level: saved.level, muted: saved.muted })
      this.logger(`[dictray] Restored output volume to ${Math.round(saved.level * 100)}% after an unfinished duck.`)
      return true
    })
  }

  enqueue(task) {
    const run = this.queue.then(task)
    this.queue = run.catch((error) => {
      this.logger(`[dictray] Volume ducking failed: ${error?.message || error}`)
    })
    return run
  }

  targetLevel() {
    return Math.min(...this.holders.values())
  }

  stillAtAppliedLevel(state, appliedLevel) {
    return !state?.muted
      && Math.abs(clampUnit(state?.level) - appliedLevel) <= USER_CHANGE_TOLERANCE
  }

  async apply() {
    if (!this.holders.size) {
      await this.restore()
      return
    }

    if (!this.baseline) {
      const state = await this.bridge.getState()
      this.baseline = {
        level: clampUnit(state?.level),
        muted: Boolean(state?.muted),
        appliedLevel: null,
        userOverride: false
      }
    }

    const baseline = this.baseline
    if (baseline.muted || baseline.userOverride) {
      return
    }

    // Never raise the volume above where the user had it.
    const target = Math.min(this.targetLevel(), baseline.level)
    if (baseline.appliedLevel === null) {
      if (baseline.level <= target) {
        return
      }
    } else {
      if (Math.abs(baseline.appliedLevel - target) < 0.001) {
        return
      }
      const current = await this.bridge.getState()
      if (!this.stillAtAppliedLevel(current, baseline.appliedLevel)) {
        // The user moved the volume while ducked: it is theirs now.
        baseline.userOverride = true
        baseline.appliedLevel = null
        await this.clearSavedBaseline()
        return
      }
    }

    await this.bridge.setState({ level: target, muted: false })
    baseline.appliedLevel = target
    await this.saveBaseline()
  }

  async restore() {
    const baseline = this.baseline
    this.baseline = null
    if (!baseline || baseline.appliedLevel === null) {
      return
    }

    try {
      const current = await this.bridge.getState()
      if (!this.stillAtAppliedLevel(current, baseline.appliedLevel)) {
        this.logger('[dictray] Output volume changed while ducked; leaving it where the user put it.')
        return
      }
      await this.bridge.setState({ level: baseline.level, muted: baseline.muted })
    } finally {
      await this.clearSavedBaseline()
    }
  }

  async saveBaseline() {
    if (!this.baselinePath || !this.baseline) {
      return
    }
    try {
      await mkdir(path.dirname(this.baselinePath), { recursive: true })
      await writeFile(this.baselinePath, JSON.stringify(this.baseline))
    } catch (error) {
      this.logger(`[dictray] Could not save the pre-duck volume: ${error?.message || error}`)
    }
  }

  async readSavedBaseline() {
    if (!this.baselinePath) {
      return null
    }
    try {
      const parsed = JSON.parse(await readFile(this.baselinePath, 'utf8'))
      return {
        level: clampUnit(parsed?.level, 1),
        muted: Boolean(parsed?.muted),
        appliedLevel: parsed?.appliedLevel === null || parsed?.appliedLevel === undefined
          ? null
          : clampUnit(parsed.appliedLevel)
      }
    } catch {
      return null
    }
  }

  async clearSavedBaseline() {
    if (!this.baselinePath) {
      return
    }
    await rm(this.baselinePath, { force: true }).catch(() => null)
  }
}
