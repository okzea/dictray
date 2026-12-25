import crypto from 'node:crypto'
import http from 'node:http'
import { sanitizeDeviceName } from './device-name.mjs'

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
// A two-minute 16 kHz mono WAV is about 4 MB; compressed captures are smaller.
const MAX_AUDIO_BYTES = 24 * 1024 * 1024
const MAX_RESPONSE_BYTES = 1024 * 1024
// The body is read before it can be authenticated, so cap how many strangers
// can make the host buffer one at a time.
const MAX_CONNECTIONS = 8
const MAX_META_BYTES = 64 * 1024
// Health answers within this even when the model is busy or loading, so a
// client deciding whether to use the host is never stuck behind a dictation.
const HEALTH_ANSWER_MS = 1500
// A linked client checks its host this often, so both sides can show whether
// the link is up; the host counts a client as linked for a few missed beats.
export const SHARED_INFERENCE_HEARTBEAT_MS = 15000
export const SHARED_INFERENCE_PEER_ACTIVE_MS = 45000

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

// Languages are a convenience on top of the link: they never fail a health check.
async function readLanguageChoice(read) {
  try {
    return await read()
  } catch {
    return null
  }
}

function passLanguageChoice(receive, choice) {
  if (choice && typeof choice === 'object') {
    Promise.resolve().then(() => receive(choice)).catch(() => {})
  }
}

/**
 * Serves this device's speech model to paired devices.
 * transcribe(audioBuffer, contentType, { language, languageHint, initialPrompt, signal })
 * resolves to { transcript, language, usedVadFallback, timingsMs }.
 *
 * Both sides swap their languageChoice() ({ languages, changedAt }) with every
 * health check, and hand the other's to onPeerLanguageChoice.
 */
export class SharedInferenceServer {
  constructor({ sharedSecret, transcribe, health = async () => ({ ok: true }), port = SHARED_INFERENCE_DEFAULT_PORT, host = '0.0.0.0', deviceName = '', logger = () => {}, onPeersChanged = () => {}, languageChoice = async () => null, onPeerLanguageChoice = () => {} } = {}) {
    this.languageChoice = languageChoice
    this.onPeerLanguageChoice = onPeerLanguageChoice
    this.key = deriveSharedInferenceKey(sharedSecret)
    this.onPeersChanged = onPeersChanged
    // Paired clients by name, with when they last made an authenticated request.
    this.peers = new Map()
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
    // Uploads are small and on the LAN; a slow sender is holding a slot.
    // (requestTimeout covers receiving the request, not transcribing it.)
    server.requestTimeout = 30000
    server.headersTimeout = 10000
    server.maxConnections = MAX_CONNECTIONS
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

  notePeer(deviceName, address) {
    const name = sanitizeDeviceName(deviceName, '')
    const key = name || String(address || '')
    const previous = this.peers.get(key)
    const now = Date.now()
    this.peers.set(key, { deviceName: name, address: String(address || ''), seenAt: now })
    if (!previous || now - previous.seenAt > SHARED_INFERENCE_PEER_ACTIVE_MS) {
      try {
        this.onPeersChanged()
      } catch {
        // A status refresh must never fail a request.
      }
    }
  }

  // Paired clients heard from recently, i.e. the devices linked right now.
  activePeers(withinMs = SHARED_INFERENCE_PEER_ACTIVE_MS) {
    const now = Date.now()
    return [...this.peers.values()].filter((peer) => now - peer.seenAt <= withinMs)
  }

  reply(response, statusCode, meta) {
    // Naming the request's nonce makes a recorded reply useless for any other request.
    const body = sealFrame(this.key, { ...meta, requestNonce: response.requestNonce || '' }, Buffer.alloc(0), 'response')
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

    const declared = Number(request.headers['content-length'])
    if (Number.isFinite(declared) && declared > MAX_AUDIO_BYTES + MAX_META_BYTES + 64) {
      response.writeHead(413, { connection: 'close' }).end()
      request.destroy()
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
    response.requestNonce = nonce
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > MAX_CLOCK_SKEW_MS || !nonce || !this.rememberNonce(nonce)) {
      this.reply(response, 409, { ok: false, error: 'Stale or replayed request; check both clocks.' })
      return
    }
    this.notePeer(meta.deviceName, request.socket?.remoteAddress)
    const peerName = sanitizeDeviceName(meta.deviceName, 'a paired device')

    const abort = new AbortController()
    response.on('close', () => {
      if (!response.writableFinished) {
        abort.abort()
      }
    })

    try {
      this.logger(`[dictray] Shared inference ${String(meta.action || '?')} request from ${peerName} (${request.socket?.remoteAddress || '?'}).`)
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
          languageChoice: await readLanguageChoice(this.languageChoice),
          error: String(health?.error || '')
        })
        passLanguageChoice(this.onPeerLanguageChoice, meta.languageChoice)
        return
      }

      if (meta.action === 'transcribe') {
        this.activeRequests += 1
        try {
          const started = Date.now()
          const result = await this.transcribe(payload, String(meta.contentType || 'audio/wav'), {
            language: typeof meta.language === 'string' ? meta.language : undefined,
            languageHint: typeof meta.languageHint === 'string' ? meta.languageHint : undefined,
            initialPrompt: typeof meta.initialPrompt === 'string' ? meta.initialPrompt : undefined,
            signal: abort.signal
          })
          this.logger(`[dictray] Shared inference served ${payload.length} bytes for ${peerName} in ${Date.now() - started} ms.`)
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
 * Sends audio to a paired host. Hosts come from presence messages, which only
 * say where to look: a host is used once it has answered a sealed health
 * check bound to a fresh nonce, which only a device holding the pairing secret
 * can do. A replayed or spoofed presence therefore never receives audio.
 */
export class SharedInferenceClient {
  constructor({ sharedSecret, deviceName = '', hostStaleMs = 20000, logger = () => {}, languageChoice = async () => null, onPeerLanguageChoice = () => {} } = {}) {
    this.languageChoice = languageChoice
    this.onPeerLanguageChoice = onPeerLanguageChoice
    this.key = deriveSharedInferenceKey(sharedSecret)
    this.deviceName = String(deviceName || '').trim()
    this.hostStaleMs = hostStaleMs
    this.logger = logger
    // The verified host in use, and one being checked before it may replace it.
    this.host = null
    this.candidate = null
    this.heartbeatTimer = null
    this.beating = false
  }

  // Checks the host every intervalMs: keeps the host's view of the link fresh,
  // and drops a host that stopped answering before a dictation finds out.
  startHeartbeat(intervalMs = SHARED_INFERENCE_HEARTBEAT_MS) {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      void this.beat()
    }, intervalMs)
    this.heartbeatTimer.unref?.()
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  async beat() {
    const host = this.currentHost()
    if (!host || this.beating) {
      return
    }
    this.beating = true
    try {
      await this.checkHost(host)
    } catch (error) {
      if (this.host === host) {
        this.host = null
        this.logger(`[dictray] Lost the link to ${host.deviceName || host.address}: ${error?.message || error}; using this device's model.`)
      }
    } finally {
      this.beating = false
    }
  }

  dispose() {
    this.stopHeartbeat()
    this.forgetHost()
  }

  // Returns the verification promise (resolves true once the host is usable).
  setHost({ address, port, deviceId = '', deviceName = '' } = {}) {
    const cleanAddress = String(address || '').trim()
    const cleanPort = Number(port)
    if (!this.key || !cleanAddress || !Number.isInteger(cleanPort) || cleanPort <= 0 || cleanPort > 65535) {
      return Promise.resolve(false)
    }
    const info = {
      address: cleanAddress,
      port: cleanPort,
      deviceId: String(deviceId || '').trim(),
      deviceName: String(deviceName || '').trim(),
      seenAt: Date.now()
    }
    const same = (host) => host && host.address === cleanAddress && host.port === cleanPort
    if (same(this.host)) {
      this.host.seenAt = info.seenAt
      this.host.reportedQuiet = false
      return Promise.resolve(true)
    }
    if (same(this.candidate)) {
      return this.candidate.verifying
    }
    const candidate = { ...info }
    candidate.verifying = this.verify(candidate).then((ok) => {
      if (this.candidate !== candidate) {
        return false
      }
      this.candidate = null
      if (!ok) {
        return false
      }
      delete candidate.verifying
      this.host = candidate
      this.logger(`[dictray] Shared inference host found: ${candidate.deviceName || cleanAddress} at ${cleanAddress}:${cleanPort}.`)
      return true
    })
    this.candidate = candidate
    return candidate.verifying
  }

  async checkHost(host) {
    const languageChoice = await readLanguageChoice(this.languageChoice)
    const reply = await this.requestOnce({ action: 'health', languageChoice }, Buffer.alloc(0), { timeoutMs: 3000 }, host)
    // A busy host may answer without naming its model.
    host.model = String(reply.model || '') || host.model || ''
    passLanguageChoice(this.onPeerLanguageChoice, reply.languageChoice)
  }

  async verify(candidate) {
    try {
      await this.checkHost(candidate)
      return true
    } catch (error) {
      this.logger(`[dictray] Ignoring shared inference host at ${candidate.address}:${candidate.port}: ${error?.message || error}`)
      return false
    }
  }

  forgetHost() {
    this.host = null
    this.candidate = null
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
    const host = this.currentHost()
    if (!host) {
      throw new Error('No paired device is sharing its speech model.')
    }
    try {
      return await this.requestOnce(meta, payload, options, host)
    } catch (error) {
      // A pooled connection to a host that restarted fails at once; one fresh
      // attempt (with a new nonce) is safe since the host never saw the first.
      const code = error?.cause?.code || ''
      if (!['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE'].includes(code) || options?.signal?.aborted) {
        throw error
      }
      return await this.requestOnce(meta, payload, options, host)
    }
  }

  async requestOnce(meta, payload, { timeoutMs = 120000, signal = null } = {}, host) {
    const nonce = crypto.randomBytes(16).toString('hex')
    const frame = sealFrame(this.key, {
      ...meta,
      ts: Date.now(),
      nonce,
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
    const { meta: reply } = openFrame(this.key, await readCappedBody(response, MAX_RESPONSE_BYTES), 'response')
    // A sealed reply recorded earlier would open fine; only one naming this
    // request's nonce is an answer to it.
    if (reply?.requestNonce !== nonce) {
      throw new Error('Shared inference reply does not match the request.')
    }
    if (!response.ok || !reply?.ok) {
      throw new Error(String(reply?.error || `Shared inference failed with ${response.status}.`))
    }
    return reply
  }

  health(options = {}) {
    return this.request({ action: 'health' }, Buffer.alloc(0), { timeoutMs: 3000, ...options })
  }

  async transcribe(audioBuffer, contentType, { language, languageHint, initialPrompt, signal, timeoutMs = 120000 } = {}) {
    const started = performance.now()
    const reply = await this.request({
      action: 'transcribe',
      contentType: String(contentType || 'audio/wav'),
      language: language === undefined ? undefined : String(language),
      languageHint: languageHint ? String(languageHint) : undefined,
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

async function readCappedBody(response, limit) {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => null)
    throw new Error('Shared inference reply is too large.')
  }
  const chunks = []
  let size = 0
  for await (const chunk of response.body || []) {
    size += chunk.length
    if (size > limit) {
      throw new Error('Shared inference reply is too large.')
    }
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks)
}
