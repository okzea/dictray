import crypto from 'node:crypto'
import http from 'node:http'

// Shared inference: one DicTray device (usually the one with a GPU) runs speech
// to text for the other devices it is paired with on the LAN.
//
// Trust and discovery come from nearby pairing: the host announces its port in
// signed presence messages, and every request and response body is sealed with
// AES-256-GCM under a key derived from the pairing secret. Audio and
// transcripts never cross the network in clear, and a device without the
// secret can neither use the host nor read what it returns.

export const SHARED_INFERENCE_DEFAULT_PORT = 47322
const PROTOCOL = 'dictray.shared-inference.v1'
const MAX_CLOCK_SKEW_MS = 120000
const MAX_AUDIO_BYTES = 64 * 1024 * 1024
const MAX_META_BYTES = 64 * 1024
// Health answers within this even when the model is busy or loading, so a
// client deciding whether to use the host is never stuck behind a dictation.
const HEALTH_ANSWER_MS = 1500

export function deriveSharedInferenceKey(sharedSecret) {
  const secret = String(sharedSecret || '').trim()
  if (!secret) {
    return null
  }
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(secret), Buffer.alloc(0), Buffer.from(PROTOCOL), 32))
}

// Sealed frame: 12-byte nonce | ciphertext | 16-byte tag. The plaintext is a
// 4-byte meta length, the JSON meta, then the raw payload (audio or nothing).
// `aad` binds a frame to its direction so a response cannot be replayed as a
// request.
export function sealFrame(key, meta, payload = Buffer.alloc(0), aad = 'request') {
  const metaBuffer = Buffer.from(JSON.stringify(meta || {}))
  const header = Buffer.alloc(4)
  header.writeUInt32BE(metaBuffer.length)
  const nonce = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(Buffer.from(`${PROTOCOL}:${aad}`))
  const ciphertext = Buffer.concat([cipher.update(header), cipher.update(metaBuffer), cipher.update(payload), cipher.final()])
  return Buffer.concat([nonce, ciphertext, cipher.getAuthTag()])
}

export function openFrame(key, frame, aad = 'request') {
  const buffer = Buffer.isBuffer(frame) ? frame : Buffer.from(frame || [])
  if (buffer.length < 12 + 4 + 16) {
    throw new Error('Shared inference frame is too short.')
  }
  const nonce = buffer.subarray(0, 12)
  const tag = buffer.subarray(buffer.length - 16)
  const ciphertext = buffer.subarray(12, buffer.length - 16)
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce)
  decipher.setAAD(Buffer.from(`${PROTOCOL}:${aad}`))
  decipher.setAuthTag(tag)
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()])
  const metaLength = plain.readUInt32BE(0)
  if (metaLength > MAX_META_BYTES || 4 + metaLength > plain.length) {
    throw new Error('Shared inference frame is malformed.')
  }
  return {
    meta: JSON.parse(plain.subarray(4, 4 + metaLength).toString('utf8') || '{}'),
    payload: plain.subarray(4 + metaLength)
  }
}

function readBody(request, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(Object.assign(new Error('Request too large.'), { statusCode: 413 }))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks)))
    request.on('error', reject)
  })
}

/**
 * Serves this device's speech model to paired devices.
 * transcribe(audioBuffer, contentType, { language, initialPrompt, signal })
 * resolves to { transcript, language, usedVadFallback, timingsMs }.
 */
export class SharedInferenceServer {
  constructor({ sharedSecret, transcribe, health = async () => ({ ok: true }), port = SHARED_INFERENCE_DEFAULT_PORT, host = '0.0.0.0', deviceName = '', logger = () => {} } = {}) {
    this.key = deriveSharedInferenceKey(sharedSecret)
    this.transcribe = transcribe
    this.health = health
    this.port = Number.isInteger(Number(port)) && Number(port) >= 0 ? Number(port) : SHARED_INFERENCE_DEFAULT_PORT
    this.host = host
    this.deviceName = String(deviceName || '').trim()
    this.logger = logger
    this.server = null
    this.seenNonces = new Map()
    this.activeRequests = 0
  }

  async start() {
    if (!this.key) {
      throw new Error('Pair with another DicTray device before sharing the speech model.')
    }
    if (this.server) {
      return this.port
    }
    const server = http.createServer((request, response) => {
      void this.handle(request, response)
    })
    // Long dictations on a busy host can take a while to transcribe.
    server.requestTimeout = 180000
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.port, this.host, () => {
        server.off('error', reject)
        resolve()
      })
    })
    this.server = server
    this.port = server.address().port
    return this.port
  }

  async dispose() {
    const server = this.server
    this.server = null
    if (!server) {
      return
    }
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(() => resolve()))
  }

  rememberNonce(nonce) {
    const now = Date.now()
    for (const [value, seenAt] of this.seenNonces) {
      if (now - seenAt > MAX_CLOCK_SKEW_MS * 2) {
        this.seenNonces.delete(value)
      }
    }
    if (this.seenNonces.has(nonce)) {
      return false
    }
    this.seenNonces.set(nonce, now)
    return true
  }

  reply(response, statusCode, meta) {
    const body = sealFrame(this.key, meta, Buffer.alloc(0), 'response')
    response.writeHead(statusCode, {
      'content-type': 'application/octet-stream',
      'content-length': body.length
    })
    response.end(body)
  }

  async handle(request, response) {
    if (request.method !== 'POST' || request.url !== '/v1') {
      response.writeHead(404).end()
      return
    }

    let opened = null
    try {
      const body = await readBody(request, MAX_AUDIO_BYTES + MAX_META_BYTES + 64)
      opened = openFrame(this.key, body, 'request')
    } catch (error) {
      // Not paired with us, or tampered: say nothing more than that.
      response.writeHead(error?.statusCode || 401).end()
      return
    }

    const { meta, payload } = opened
    const ts = Number(meta?.ts)
    const nonce = String(meta?.nonce || '')
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > MAX_CLOCK_SKEW_MS || !nonce || !this.rememberNonce(nonce)) {
      this.reply(response, 409, { ok: false, error: 'Stale or replayed request; check both clocks.' })
      return
    }

    const abort = new AbortController()
    response.on('close', () => {
      if (!response.writableFinished) {
        abort.abort()
      }
    })

    try {
      this.logger(`[dictray] Shared inference ${String(meta.action || '?')} request from ${String(meta.deviceName || 'a paired device')} (${request.socket?.remoteAddress || '?'}).`)
      if (meta.action === 'health') {
        const health = await Promise.race([
          Promise.resolve(this.health()).catch((error) => ({ ok: false, error: String(error?.message || error) })),
          new Promise((resolve) => setTimeout(() => resolve({ ok: true, slow: true }), HEALTH_ANSWER_MS).unref?.())
        ])
        this.reply(response, 200, {
          ok: Boolean(health?.ok),
          deviceName: this.deviceName,
          model: String(health?.model || ''),
          device: String(health?.device || ''),
          busy: this.activeRequests > 0,
          error: String(health?.error || '')
        })
        return
      }

      if (meta.action === 'transcribe') {
        this.activeRequests += 1
        try {
          const started = Date.now()
          const result = await this.transcribe(payload, String(meta.contentType || 'audio/wav'), {
            language: typeof meta.language === 'string' ? meta.language : undefined,
            initialPrompt: typeof meta.initialPrompt === 'string' ? meta.initialPrompt : undefined,
            signal: abort.signal
          })
          this.logger(`[dictray] Shared inference served ${payload.length} bytes for ${String(meta.deviceName || 'a paired device')} in ${Date.now() - started} ms.`)
          this.reply(response, 200, {
            ok: true,
            transcript: String(result?.transcript || ''),
            language: String(result?.language || ''),
            usedVadFallback: Boolean(result?.usedVadFallback),
            timingsMs: result?.timingsMs || {}
          })
        } finally {
          this.activeRequests -= 1
        }
        return
      }

      this.reply(response, 400, { ok: false, error: `Unknown action: ${String(meta.action || '')}` })
    } catch (error) {
      if (abort.signal.aborted) {
        return
      }
      this.logger(`[dictray] Shared inference request failed: ${error?.message || error}`)
      this.reply(response, 500, { ok: false, error: String(error?.message || error) })
    }
  }
}

/**
 * Sends audio to a paired host. The host's address comes from its presence
 * messages; setHost() keeps it current and forgets it once announcements stop.
 */
export class SharedInferenceClient {
  constructor({ sharedSecret, deviceName = '', hostStaleMs = 20000, logger = () => {} } = {}) {
    this.key = deriveSharedInferenceKey(sharedSecret)
    this.deviceName = String(deviceName || '').trim()
    this.hostStaleMs = hostStaleMs
    this.logger = logger
    this.host = null
  }

  setHost({ address, port, deviceId = '', deviceName = '' } = {}) {
    const cleanAddress = String(address || '').trim()
    const cleanPort = Number(port)
    if (!cleanAddress || !Number.isInteger(cleanPort) || cleanPort <= 0 || cleanPort > 65535) {
      return
    }
    const previous = this.host
    this.host = {
      address: cleanAddress,
      port: cleanPort,
      deviceId: String(deviceId || '').trim(),
      deviceName: String(deviceName || '').trim(),
      seenAt: Date.now()
    }
    if (!previous || previous.address !== cleanAddress || previous.port !== cleanPort) {
      this.logger(`[dictray] Shared inference host found: ${this.host.deviceName || cleanAddress} at ${cleanAddress}:${cleanPort}.`)
    }
  }

  forgetHost() {
    this.host = null
  }

  currentHost() {
    if (!this.host || !this.key) {
      return null
    }
    if (Date.now() - this.host.seenAt > this.hostStaleMs) {
      if (!this.host.reportedQuiet) {
        this.host.reportedQuiet = true
        this.logger(`[dictray] Shared inference host ${this.host.deviceName || this.host.address} went quiet; using this device's model.`)
      }
      return null
    }
    return this.host
  }

  isAvailable() {
    return Boolean(this.currentHost())
  }

  async request(meta, payload = Buffer.alloc(0), options = {}) {
    try {
      return await this.requestOnce(meta, payload, options)
    } catch (error) {
      // A pooled connection to a host that restarted fails at once; one fresh
      // attempt (with a new nonce) is safe since the host never saw the first.
      const code = error?.cause?.code || ''
      if (!['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE'].includes(code) || options?.signal?.aborted) {
        throw error
      }
      return await this.requestOnce(meta, payload, options)
    }
  }

  async requestOnce(meta, payload = Buffer.alloc(0), { timeoutMs = 120000, signal = null } = {}) {
    const host = this.currentHost()
    if (!host) {
      throw new Error('No paired device is sharing its speech model.')
    }
    const frame = sealFrame(this.key, {
      ...meta,
      ts: Date.now(),
      nonce: crypto.randomBytes(16).toString('hex'),
      deviceName: this.deviceName
    }, payload, 'request')

    const signals = [AbortSignal.timeout(timeoutMs)]
    if (signal) {
      signals.push(signal)
    }
    const response = await fetch(`http://${host.address.includes(':') ? `[${host.address}]` : host.address}:${host.port}/v1`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: frame,
      signal: AbortSignal.any(signals)
    })
    if (response.status === 401) {
      throw new Error(`${host.deviceName || host.address} rejected the request; pair the devices again.`)
    }
    const body = Buffer.from(await response.arrayBuffer())
    const { meta: reply } = openFrame(this.key, body, 'response')
    if (!response.ok || !reply?.ok) {
      throw new Error(String(reply?.error || `Shared inference failed with ${response.status}.`))
    }
    return reply
  }

  health(options = {}) {
    return this.request({ action: 'health' }, Buffer.alloc(0), { timeoutMs: 3000, ...options })
  }

  async transcribe(audioBuffer, contentType, { language, initialPrompt, signal, timeoutMs = 120000 } = {}) {
    const started = performance.now()
    const reply = await this.request({
      action: 'transcribe',
      contentType: String(contentType || 'audio/wav'),
      language: language === undefined ? undefined : String(language),
      initialPrompt: initialPrompt === undefined ? undefined : String(initialPrompt)
    }, Buffer.from(audioBuffer), { timeoutMs, signal })
    return {
      transcript: String(reply.transcript || '').trim(),
      language: String(reply.language || ''),
      usedVadFallback: Boolean(reply.usedVadFallback),
      sharedInferenceHost: this.host?.deviceName || this.host?.address || '',
      timingsMs: {
        normalize: Number(reply?.timingsMs?.normalize || 0),
        transcribe: Number(reply?.timingsMs?.transcribe || 0),
        total: Math.round(performance.now() - started)
      }
    }
  }
}
