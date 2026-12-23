// Pieces of the macOS capture helper that do not need ffmpeg or a Mac, kept
// apart so they can be tested anywhere.

/**
 * Resolves once the recorder delivers its first audio bytes, which is when
 * avfoundation has really opened the microphone. ffmpeg itself starts long
 * before that (device open, format probing, a first-run Microphone prompt), and
 * anything said in between never reaches the recording.
 *
 * Rejects if the recorder exits first or nothing arrives within timeoutMs.
 * Resolves with the milliseconds waited.
 */
export function waitForFirstAudio(recorder, { timeoutMs = 8000, now = Date.now } = {}) {
  const startedAt = now()
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      recorder.stdout?.off?.('data', onData)
      recorder.off?.('exit', onExit)
      recorder.off?.('error', onError)
      if (error) {
        reject(error)
      } else {
        resolve(Math.max(0, now() - startedAt))
      }
    }
    const onData = (chunk) => {
      if (chunk?.length) {
        finish(null)
      }
    }
    const onExit = () => finish(new Error('macOS audio capture stopped before the microphone opened.'))
    const onError = (error) => finish(error instanceof Error ? error : new Error(String(error)))
    const timer = setTimeout(() => {
      finish(new Error('The microphone did not start. If macOS asked for Microphone access, allow it and try again.'))
    }, Math.max(1, Number(timeoutMs) || 8000))

    recorder.stdout?.on('data', onData)
    recorder.on('exit', onExit)
    recorder.on('error', onError)
  })
}

// A 16-bit PCM WAV file around raw little-endian samples.
export function buildWavFile(pcm, { sampleRate = 16000, channels = 1 } = {}) {
  const data = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm || [])
  const bytesPerSample = 2
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * channels * bytesPerSample, 28)
  header.writeUInt16LE(channels * bytesPerSample, 32)
  header.writeUInt16LE(bytesPerSample * 8, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

/**
 * Turns the recorder's 16-bit little-endian mono PCM into input levels for the
 * overlay waveform: one 0..1 value per window of windowSamples samples (50 ms
 * at 16 kHz), scaled like the Linux GStreamer level element (RMS amplitude x 8).
 * Chunks may split a sample; the odd byte is carried to the next chunk.
 */
export function createPcmLevelMeter(onLevel, { windowSamples = 800 } = {}) {
  let carry = null
  let sumSquares = 0
  let count = 0

  return function push(chunk) {
    let bytes = chunk
    if (carry) {
      bytes = Buffer.concat([carry, chunk])
      carry = null
    }
    const usable = bytes.length - (bytes.length % 2)
    if (usable < bytes.length) {
      carry = bytes.subarray(usable)
    }
    for (let offset = 0; offset < usable; offset += 2) {
      const sample = bytes.readInt16LE(offset) / 32768
      sumSquares += sample * sample
      count += 1
      if (count >= windowSamples) {
        const rms = Math.sqrt(sumSquares / count)
        onLevel(Math.max(0, Math.min(1, rms * 8)))
        sumSquares = 0
        count = 0
      }
    }
  }
}

/** Hands on the recorder's PCM in pieces of at least `minBytes`, whole samples only. */
export function createAudioChunker(onChunk, { minBytes = 16000 } = {}) {
  let parts = []
  let size = 0
  let offset = 0
  return (chunk) => {
    parts.push(chunk)
    size += chunk.length
    if (size < minBytes) {
      return
    }
    const all = Buffer.concat(parts, size)
    const whole = all.length - (all.length % 2)
    onChunk(offset, all.subarray(0, whole))
    offset += whole
    parts = whole < all.length ? [all.subarray(whole)] : []
    size = all.length - whole
  }
}
