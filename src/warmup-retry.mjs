const RETRY_DELAYS_MS = [5000, 15000, 30000, 60000]

/**
 * Keeps retrying a failed Speech to Text warmup until it succeeds, waiting
 * longer after each failure, up to once a minute. Without it, one slow start
 * (a sleeping Mac, for example) left dictation "not ready" until someone tried
 * to dictate.
 */
export function createWarmupRetry({ retry, wanted = () => true, delaysMs = RETRY_DELAYS_MS, timers = globalThis }) {
  let timer = null
  let failures = 0

  function cancelTimer() {
    if (timer !== null) {
      timers.clearTimeout(timer)
      timer = null
    }
  }

  return {
    failed() {
      cancelTimer()
      if (!wanted()) {
        failures = 0
        return
      }
      const delayMs = delaysMs[Math.min(failures, delaysMs.length - 1)]
      failures += 1
      timer = timers.setTimeout(() => {
        timer = null
        if (wanted()) {
          retry()
        }
      }, delayMs)
      timer?.unref?.()
    },
    /** A warmup started or succeeded elsewhere: drop the planned retry. */
    started: cancelTimer,
    succeeded() {
      cancelTimer()
      failures = 0
    }
  }
}
