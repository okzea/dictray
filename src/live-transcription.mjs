import { randomUUID } from 'node:crypto'

/**
 * Passes a recording on to the speech daemon while it is being made, so a long
 * dictation is mostly transcribed by the time it stops. It is only a head
 * start: after any failure finish() returns no id, and the recording is
 * transcribed whole, as it would be without this.
 */
export function createLiveTranscription({ enabled = () => true, send, cancel: sendCancel = async () => {}, logger = () => {} }) {
  let current = null

  async function pump(recording) {
    if (recording.sending) {
      return
    }
    recording.sending = true
    try {
      while (recording.waiting.length && !recording.ended && !recording.failed) {
        const audio = Buffer.concat(recording.waiting)
        recording.waiting = []
        await send(recording.id, recording.sent, audio)
        recording.sent += audio.length
      }
    } catch (error) {
      // The recording may have ended while this was on its way.
      if (!recording.ended) {
        recording.failed = true
        recording.waiting = []
        logger(`Not transcribing while you speak this time: ${error?.message || error}`)
      }
    } finally {
      recording.sending = false
    }
  }

  function end() {
    const recording = current
    current = null
    if (recording) {
      recording.ended = true
      recording.waiting = []
    }
    return recording
  }

  return {
    /** The next piece of the recording; one at offset 0 starts a new recording. */
    push(offset, audio) {
      if (offset === 0) {
        end()
        if (enabled()) {
          current = { id: randomUUID(), received: 0, sent: 0, waiting: [], sending: false, failed: false, ended: false }
        }
      }
      if (!current || current.failed) {
        return
      }
      if (offset !== current.received) {
        current.failed = true
        return
      }
      current.received += audio.length
      current.waiting.push(audio)
      void pump(current)
    },

    /** Recording stopped: the id to transcribe it with, or '' when there is nothing to build on. */
    finish() {
      const recording = end()
      return recording && !recording.failed && recording.sent > 0 ? recording.id : ''
    },

    cancel() {
      const recording = end()
      if (recording && !recording.failed) {
        void Promise.resolve(sendCancel(recording.id)).catch(() => {})
      }
    }
  }
}
