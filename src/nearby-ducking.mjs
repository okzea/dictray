import crypto from 'node:crypto'
import dgram from 'node:dgram'
import http from 'node:http'
import os from 'node:os'
import { defaultScanAddresses, openMessageStream, postMessage, readJsonBody, scanTargets } from './nearby-link.mjs'

const PROTOCOL = 'dictray.nearby-ducking'
export const PAIRING_NO_OFFER_WARNING_MS = 8000
const VERSION = 1
const BROADCAST_HOST = '255.255.255.255'
// Signed messages older or newer than this are dropped, and each one is
// accepted once; generous, since peer clocks are only roughly in sync.
const MAX_MESSAGE_AGE_MS = 5 * 60 * 1000
export const PAIRING_TTL_MS = 5 * 60 * 1000
// How long a lone device waits between scans for a paired peer.
const LINK_BACKOFF_MS = [5000, 30000, 120000]
const MAX_LINK_STREAMS = 8
const LINK_STREAM_PING_MS = 15000
// A pairing code is short enough to guess online: a host cancels its code
// after this many distinct wrong proofs, so a guesser gets a handful of tries
// out of ~1e9 codes, and the user starts over with a fresh one.
export const MAX_PAIRING_FAILURES = 5
// Pair requests one address may POST over TCP per window. An honest joiner
// sends at most one a second, and its first right one is accepted.
export const PAIR_REQUEST_RATE_LIMIT = 10
export const PAIR_REQUEST_RATE_WINDOW_MS = 10000

// 255.255.255.255 leaves through one interface only on multi-homed Windows
// machines, and macOS does not loop it back locally; each IPv4 interface's
// directed broadcast covers both. Receivers may see a message twice, which
// every handler tolerates.
function defaultBroadcastHosts() {
  const hosts = new Set([BROADCAST_HOST])
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const entry of addresses || []) {
      if (entry.family !== 'IPv4' || entry.internal || !entry.netmask) {
        continue
      }
      const ip = entry.address.split('.').map(Number)
      const mask = entry.netmask.split('.').map(Number)
      if (ip.length !== 4 || mask.length !== 4 || mask.some((part) => !Number.isInteger(part))) {
        continue
      }
      hosts.add(ip.map((part, index) => (part | (~mask[index] & 255)) & 255).join('.'))
    }
  }
  return [...hosts]
}

function nowMs() {
  return Date.now()
}

function clampUnitInterval(value, fallback = 0.3) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) {
    return fallback
  }
  return Math.max(0, Math.min(1, numeric))
}

function randomId() {
  return crypto.randomBytes(12).toString('hex')
}

function normalizePort(value, fallback = 47321) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) {
    return fallback
  }
  return Math.max(1024, Math.min(65535, Math.floor(numeric)))
}

function normalizeInterval(value, fallback, minimum) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) {
    return fallback
  }
  return Math.max(minimum, Math.floor(numeric))
}

function signingPayload(message) {
  return JSON.stringify({
    protocol: message.protocol,
    version: message.version,
    type: message.type,
    eventId: message.eventId,
    deviceId: message.deviceId,
    deviceName: message.deviceName,
    ts: message.ts,
    level: message.level,
    // Only presence messages carry it; JSON.stringify drops it when undefined,
    // so ducking signatures stay compatible with older peers.
    inferencePort: message.inferencePort
  })
}

function signMessage(message, sharedSecret) {
  const secret = String(sharedSecret || '').trim()
  if (!secret) {
    return ''
  }
  return crypto
    .createHmac('sha256', secret)
    .update(signingPayload(message))
    .digest('hex')
}

function signaturesMatch(left, right) {
  const leftBuffer = Buffer.from(String(left || ''), 'hex')
  const rightBuffer = Buffer.from(String(right || ''), 'hex')
  return leftBuffer.length === rightBuffer.length && leftBuffer.length > 0 && crypto.timingSafeEqual(leftBuffer, rightBuffer)
}

function normalizeConfig(config = {}) {
  return {
    enabled: Boolean(config?.enabled),
    sendEvents: config?.sendEvents !== false,
    receiveEvents: config?.receiveEvents !== false,
    port: normalizePort(config?.port),
    sharedSecret: String(config?.sharedSecret || '').trim(),
    allowUnsigned: config?.allowUnsigned === true,
    heartbeatIntervalMs: normalizeInterval(config?.heartbeatIntervalMs, 3000, 1000),
    staleTimeoutMs: normalizeInterval(config?.staleTimeoutMs, 12000, 3000),
    // Where broadcasts go: the limited broadcast plus each interface's own.
    broadcastHosts: Array.isArray(config?.broadcastHosts) && config.broadcastHosts.length
      ? config.broadcastHosts.map((host) => String(host || '').trim()).filter(Boolean)
      : defaultBroadcastHosts(),
    // TCP: the same port number. Only listened on while hosting a pairing code
    // or when acceptLinks is set, since on macOS listening asks the user.
    tcpPort: normalizePort(config?.tcpPort ?? config?.port),
    acceptLinks: config?.acceptLinks === true,
    linkScan: config?.linkScan !== false,
    scanTargets: Array.isArray(config?.scanTargets) ? config.scanTargets.map(String) : null,
    deviceId: String(config?.deviceId || '').trim() || randomId(),
    deviceName: String(config?.deviceName || os.hostname() || 'DicTray').trim() || 'DicTray'
  }
}

export class NearbyDuckingService {
  constructor({
    config = {},
    getDuckingLevel = () => 0.3,
    onRemoteStart = async () => {},
    onRemoteHeartbeat = async () => {},
    onRemoteStop = async () => {},
    onRemotePresence = async () => {},
    onPairingComplete = async () => {},
    onPairingEvent = async () => {},
    logger = () => {}
  } = {}) {
    this.config = normalizeConfig(config)
    this.getDuckingLevel = getDuckingLevel
    this.onRemoteStart = onRemoteStart
    this.onRemoteHeartbeat = onRemoteHeartbeat
    this.onRemoteStop = onRemoteStop
    this.onRemotePresence = onRemotePresence
    this.onPairingComplete = onPairingComplete
    this.onPairingEvent = onPairingEvent
    this.logger = logger
    this.socket = null
    this.activeEventId = ''
    this.heartbeatTimer = null
    this.pendingHostPairing = null
    this.pendingJoinPairing = null
    this.completedHostPairing = null
    this.seenMessages = new Map()
    this.pairingOffers = new Map()
    this.started = false
    // TCP: our listener and the peers streaming from it; our own outbound
    // link to a peer, and the scan that finds one.
    this.server = null
    this.serverStarting = null
    this.streams = new Set()
    this.link = null
    this.linking = false
    this.linkTimer = null
    this.linkBackoff = 0
    this.lastPeerTarget = ''
    this.lastInferencePort = 0
    // TCP pair-request times per source address, for the rate limit.
    this.pairRequestTimes = new Map()
  }

  reportPairingEvent(type, payload = {}) {
    void this.onPairingEvent({
      type,
      ...payload,
      at: nowMs()
    }).catch((error) => {
      this.logger(`[dictray] Nearby ducking pairing event failed: ${error?.message || error}`)
    })
  }

  async start() {
    if (this.started || !this.config.enabled) {
      return
    }
    this.started = true

    if (!this.config.sendEvents && !this.config.receiveEvents) {
      return
    }

    await new Promise((resolve) => {
      const socket = dgram.createSocket({
        type: 'udp4',
        reuseAddr: true
      })
      let settled = false
      const finish = () => {
        if (settled) {
          return
        }
        settled = true
        resolve()
      }
      this.socket = socket
      socket.on('message', (buffer, remote) => {
        void this.handleMessage(buffer, remote).catch((error) => {
          this.logger(`[dictray] Nearby ducking message failed: ${error?.message || error}`)
        })
      })
      socket.on('error', (error) => {
        this.logger(`[dictray] Nearby ducking socket failed: ${error?.message || error}`)
        finish()
      })
      socket.bind(this.config.port, () => {
        try {
          socket.setBroadcast(true)
        } catch (error) {
          this.logger(`[dictray] Nearby ducking broadcast unavailable: ${error?.message || error}`)
        }
        finish()
      })
    })
    if (this.config.acceptLinks) {
      await this.startServer()
    }
    this.scheduleLink(0)
  }

  async dispose() {
    this.started = false
    this.stopHeartbeat()
    this.clearHostPairing()
    this.clearJoinPairing()
    this.stopLink()
    await this.stopServer()
    const socket = this.socket
    this.socket = null
    if (!socket) {
      return
    }
    await new Promise((resolve) => {
      socket.close(() => resolve())
    }).catch(() => null)
  }

  // Lets paired devices link to this one over TCP even when not pairing.
  async setAcceptLinks(value) {
    this.config.acceptLinks = Boolean(value)
    if (!this.started) {
      return
    }
    if (this.config.acceptLinks) {
      await this.startServer()
    } else if (!this.pendingHostPairing) {
      await this.stopServer()
    }
  }

  async startServer() {
    if (this.server) {
      return
    }
    if (this.serverStarting) {
      return this.serverStarting
    }
    const server = http.createServer((request, response) => {
      void this.handleHttp(request, response).catch((error) => {
        this.logger(`[dictray] Nearby link request failed: ${error?.message || error}`)
        if (!response.headersSent) {
          response.writeHead(500).end()
        }
      })
    })
    server.headersTimeout = 5000
    server.requestTimeout = 10000
    this.serverStarting = new Promise((resolve) => {
      server.once('error', (error) => {
        this.logger(`[dictray] Nearby link listener failed on TCP ${this.config.tcpPort}: ${error?.message || error}`)
        this.serverStarting = null
        resolve()
      })
      server.listen(this.config.tcpPort, '0.0.0.0', () => {
        this.server = server
        this.serverStarting = null
        resolve()
      })
    })
    return this.serverStarting
  }

  async stopServer() {
    await this.serverStarting
    const server = this.server
    this.server = null
    for (const stream of this.streams) {
      stream.end()
    }
    this.streams.clear()
    if (server) {
      await new Promise((resolve) => server.close(() => resolve()))
    }
  }

  async handleHttp(request, response) {
    if (request.method !== 'POST' || !['/nearby', '/nearby/events'].includes(request.url)) {
      response.writeHead(404).end()
      return
    }
    let message = null
    try {
      message = await readJsonBody(request)
    } catch (error) {
      response.writeHead(error?.statusCode || 400).end()
      return
    }
    const remote = { address: String(request.socket?.remoteAddress || '').replace(/^::ffff:/, '') }
    const type = String(message?.type || '')

    if (request.url === '/nearby/events') {
      if (type !== 'subscribe' || !this.isValidMessage(message)) {
        response.writeHead(401).end()
        return
      }
      if (this.streams.size >= MAX_LINK_STREAMS) {
        response.writeHead(503).end()
        return
      }
      response.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store' })
      response.write(`${JSON.stringify(this.signedMessage('presence', { inferencePort: this.lastInferencePort }))}\n`)
      const ping = setInterval(() => response.write('\n'), LINK_STREAM_PING_MS)
      ping.unref?.()
      this.streams.add(response)
      this.stopLink()
      this.logger(`[dictray] ${message.deviceName || remote.address} linked to this device.`)
      response.on('close', () => {
        clearInterval(ping)
        this.streams.delete(response)
        this.logger(`[dictray] ${message.deviceName || remote.address} unlinked.`)
        this.scheduleLink(LINK_BACKOFF_MS[0])
      })
      return
    }

    let reply = null
    if (this.isPairingMessage(message)) {
      if (type === 'pair-seek') {
        reply = this.currentPairingOffer()
      } else if (type === 'pair-request') {
        if (!this.allowPairRequest(remote.address)) {
          response.writeHead(429).end()
          return
        }
        reply = await this.handlePairingRequest(message, remote)
      }
    } else if (this.isValidMessage(message)) {
      if (type === 'hello') {
        reply = this.signedMessage('presence', { inferencePort: this.lastInferencePort })
      } else {
        await this.handleParsedMessage(message, remote, { validated: true })
      }
    }
    if (!reply) {
      response.writeHead(204).end()
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply))
  }

  // Sliding-window limit on TCP pair requests per source address.
  allowPairRequest(address) {
    const now = nowMs()
    const key = String(address || '')
    if (this.pairRequestTimes.size > 256) {
      for (const [seenKey, times] of this.pairRequestTimes) {
        if (!times.length || now - times.at(-1) > PAIR_REQUEST_RATE_WINDOW_MS) {
          this.pairRequestTimes.delete(seenKey)
        }
      }
    }
    const times = (this.pairRequestTimes.get(key) || []).filter((at) => now - at < PAIR_REQUEST_RATE_WINDOW_MS)
    if (times.length >= PAIR_REQUEST_RATE_LIMIT) {
      this.pairRequestTimes.set(key, times)
      return false
    }
    times.push(now)
    this.pairRequestTimes.set(key, times)
    return true
  }

  signedMessage(type, extra = {}) {
    const message = {
      protocol: PROTOCOL,
      version: VERSION,
      type,
      eventId: randomId(),
      deviceId: this.config.deviceId,
      deviceName: this.config.deviceName,
      ts: nowMs(),
      level: 0,
      ...extra
    }
    message.signature = signMessage(message, this.config.sharedSecret)
    return message
  }

  scanList() {
    const targets = this.config.scanTargets
      || defaultScanAddresses().map((address) => `${address}:${this.config.tcpPort}`)
    return this.lastPeerTarget
      ? [this.lastPeerTarget, ...targets.filter((target) => target !== this.lastPeerTarget)]
      : targets
  }

  scheduleLink(delayMs) {
    clearTimeout(this.linkTimer)
    this.linkTimer = null
    if (!this.started || !this.config.linkScan || !this.config.sharedSecret || this.link) {
      return
    }
    this.linkTimer = setTimeout(() => {
      this.linkTimer = null
      void this.maintainLink().catch((error) => {
        this.logger(`[dictray] Nearby link scan failed: ${error?.message || error}`)
      })
    }, delayMs)
    this.linkTimer.unref?.()
  }

  // Finds a paired peer by asking around over TCP, then keeps a stream open to
  // it. All outbound, so it works where inbound LAN traffic is blocked.
  async maintainLink() {
    if (this.link || this.linking || !this.started || !this.config.sharedSecret) {
      return
    }
    if (this.streams.size) {
      // A peer already streams from us: the link exists.
      this.scheduleLink(LINK_BACKOFF_MS.at(-1))
      return
    }
    this.linking = true
    let found = false
    try {
      found = await scanTargets(this.scanList(), async (target) => {
        if (this.link || !this.started) {
          return true
        }
        const reply = await postMessage(target, '/nearby', this.signedMessage('hello'))
        if (reply?.type !== 'presence' || !this.isValidMessage(reply)) {
          return false
        }
        const address = target.slice(0, target.lastIndexOf(':'))
        this.lastPeerTarget = target
        this.openLink(target)
        await this.handleParsedMessage(reply, { address }, { validated: true })
        return true
      })
    } finally {
      this.linking = false
    }
    if (found) {
      this.linkBackoff = 0
      return
    }
    this.scheduleLink(LINK_BACKOFF_MS[Math.min(this.linkBackoff, LINK_BACKOFF_MS.length - 1)])
    this.linkBackoff += 1
  }

  openLink(target) {
    if (this.link) {
      return
    }
    const address = target.slice(0, target.lastIndexOf(':'))
    const link = { target, handle: null }
    this.link = link
    link.handle = openMessageStream(target, '/nearby/events', this.signedMessage('subscribe'), {
      onMessage: (message) => {
        void this.handleParsedMessage(message, { address }).catch((error) => {
          this.logger(`[dictray] Nearby link message failed: ${error?.message || error}`)
        })
      },
      onClose: (reason) => {
        if (this.link === link) {
          this.link = null
          this.logger(`[dictray] Nearby link to ${address} closed (${reason}).`)
          this.scheduleLink(2000)
        }
      }
    })
    this.logger(`[dictray] Nearby link open to ${address}.`)
  }

  stopLink() {
    clearTimeout(this.linkTimer)
    this.linkTimer = null
    const link = this.link
    this.link = null
    link?.handle?.close()
  }

  isLinked() {
    return Boolean(this.link || this.streams.size)
  }

  sendStart(level = this.getDuckingLevel()) {
    if (!this.canSend()) {
      return
    }
    this.activeEventId = randomId()
    this.send('start', level)
    this.startHeartbeat()
  }

  sendHeartbeat(level = this.getDuckingLevel()) {
    if (!this.canSend() || !this.activeEventId) {
      return
    }
    this.send('heartbeat', level)
  }

  sendStop(level = this.getDuckingLevel()) {
    if (!this.canSend() || !this.activeEventId) {
      return
    }
    const eventId = this.activeEventId
    this.stopHeartbeat()
    this.send('stop', level, eventId)
    this.activeEventId = ''
  }

  // Tells paired devices what this one offers (today: a shared speech model).
  sendPresence({ inferencePort } = {}) {
    this.lastInferencePort = Number(inferencePort) || 0
    if (!this.socket || !this.config.enabled || !this.config.sharedSecret) {
      return
    }
    this.sendRaw(this.signedMessage('presence', { inferencePort: this.lastInferencePort }))
  }

  beginPairingHost({ ttlMs = PAIRING_TTL_MS } = {}) {
    if (!this.socket) {
      throw new Error('Nearby ducking is not listening yet.')
    }
    this.clearHostPairing()
    // Joiners that cannot hear broadcasts ask over TCP.
    void this.startServer()
    const ecdh = crypto.createECDH('prime256v1')
    ecdh.generateKeys()
    const code = randomPairingCode()
    const pairing = {
      code,
      pairingId: randomId(),
      ecdh,
      publicKey: ecdh.getPublicKey('base64'),
      expiresAt: nowMs() + Math.max(30000, Number(ttlMs) || PAIRING_TTL_MS),
      broadcastTimer: null,
      expiryTimer: null,
      // Distinct wrong proofs: a joiner resends the same one every second.
      failedProofs: new Set()
    }
    pairing.broadcastTimer = setInterval(() => {
      this.broadcastPairingOffer()
    }, 1000)
    pairing.expiryTimer = setTimeout(() => {
      this.clearHostPairing()
    }, Math.max(30000, Number(ttlMs) || PAIRING_TTL_MS))
    this.pendingHostPairing = pairing
    this.broadcastPairingOffer()
    this.reportPairingEvent('host-started', {
      pairingId: pairing.pairingId,
      expiresAt: pairing.expiresAt
    })
    return {
      code,
      expiresAt: pairing.expiresAt
    }
  }

  async joinPairingCode(code, { timeoutMs = PAIRING_TTL_MS } = {}) {
    if (!this.socket) {
      throw new Error('Nearby ducking is not listening yet.')
    }
    const normalizedCode = normalizePairingCode(code)
    if (!normalizedCode) {
      throw new Error('Enter the pairing code from the other DicTray device.')
    }

    this.clearJoinPairing()
    const ecdh = crypto.createECDH('prime256v1')
    ecdh.generateKeys()
    const publicKey = ecdh.getPublicKey('base64')
    this.reportPairingEvent('join-started')
    return await new Promise((resolve, reject) => {
      const pairing = {
        code: normalizedCode,
        ecdh,
        publicKey,
        resolve,
        reject,
        retryTimer: setInterval(() => {
          this.sendPairSeek()
          this.sendPairRequestsForKnownOffers()
        }, 1000),
        // Silence this long almost always means the network drops packets
        // from the other device (a firewall); the join keeps waiting.
        noOfferTimer: setTimeout(() => {
          if (!pairing.offerSeen) {
            this.reportPairingEvent('no-offers')
          }
        }, PAIRING_NO_OFFER_WARNING_MS),
        expiryTimer: setTimeout(() => {
          this.clearJoinPairing()
          this.reportPairingEvent('join-timeout')
          reject(new Error('Nearby ducking pairing timed out. Start pairing on the other device and try again.'))
        }, Math.max(30000, Number(timeoutMs) || PAIRING_TTL_MS))
      }
      this.pendingJoinPairing = pairing
      this.sendPairSeek()
      this.sendPairRequestsForKnownOffers()
      void this.scanForPairingOffers(pairing)
    })
  }

  // Asks every LAN address over TCP for an offer, again every few seconds
  // until one answers, so pairing works where broadcasts never arrive.
  async scanForPairingOffers(pairing) {
    while (this.pendingJoinPairing === pairing) {
      const seek = {
        protocol: PROTOCOL,
        version: VERSION,
        type: 'pair-seek',
        deviceId: this.config.deviceId,
        deviceName: this.config.deviceName,
        ts: nowMs()
      }
      await scanTargets(this.scanList(), async (target) => {
        if (this.pendingJoinPairing !== pairing) {
          return true
        }
        const offer = await postMessage(target, '/nearby', seek)
        if (offer?.type !== 'pair-offer' || !this.isPairingMessage(offer)) {
          return false
        }
        this.handlePairingOffer(offer, { address: target.slice(0, target.lastIndexOf(':')) }, target)
        return false
      })
      await new Promise((resolve) => setTimeout(resolve, 3000).unref?.())
    }
  }

  // The joiner speaks first: macOS only asks for Local Network access when an
  // app sends, and until it is granted the host's offers never arrive. A host
  // that hears a seek also answers with its offer right away.
  sendPairSeek() {
    this.sendRaw({
      protocol: PROTOCOL,
      version: VERSION,
      type: 'pair-seek',
      deviceId: this.config.deviceId,
      deviceName: this.config.deviceName,
      ts: nowMs()
    })
  }

  clearHostPairing() {
    const pairing = this.pendingHostPairing
    this.pendingHostPairing = null
    if (pairing?.broadcastTimer) {
      clearInterval(pairing.broadcastTimer)
    }
    if (pairing?.expiryTimer) {
      clearTimeout(pairing.expiryTimer)
    }
    if (pairing && !this.config.acceptLinks && this.started) {
      // Let the in-flight accept go out first.
      setTimeout(() => {
        if (!this.pendingHostPairing && !this.config.acceptLinks) {
          void this.stopServer()
        }
      }, 2000).unref?.()
    }
  }

  clearJoinPairing() {
    const pairing = this.pendingJoinPairing
    this.pendingJoinPairing = null
    if (pairing?.retryTimer) {
      clearInterval(pairing.retryTimer)
    }
    if (pairing?.expiryTimer) {
      clearTimeout(pairing.expiryTimer)
    }
    if (pairing?.noOfferTimer) {
      clearTimeout(pairing.noOfferTimer)
    }
  }

  canSend() {
    return Boolean(this.config.enabled && this.config.sendEvents && this.socket && (this.config.sharedSecret || this.config.allowUnsigned))
  }

  startHeartbeat() {
    this.stopHeartbeat()
    this.heartbeatTimer = setInterval(() => {
      this.sendHeartbeat()
    }, this.config.heartbeatIntervalMs)
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  send(type, level = this.getDuckingLevel(), eventId = this.activeEventId) {
    const message = {
      protocol: PROTOCOL,
      version: VERSION,
      type,
      eventId,
      deviceId: this.config.deviceId,
      deviceName: this.config.deviceName,
      ts: nowMs(),
      level: clampUnitInterval(level, 0.3)
    }
    const signature = signMessage(message, this.config.sharedSecret)
    if (signature) {
      message.signature = signature
    }
    const buffer = Buffer.from(JSON.stringify(message))
    this.broadcast(buffer)
  }

  currentPairingOffer() {
    const pairing = this.pendingHostPairing
    if (!pairing || pairing.expiresAt <= nowMs()) {
      return null
    }
    return {
      protocol: PROTOCOL,
      version: VERSION,
      type: 'pair-offer',
      pairingId: pairing.pairingId,
      deviceId: this.config.deviceId,
      deviceName: this.config.deviceName,
      publicKey: pairing.publicKey,
      expiresAt: pairing.expiresAt,
      ts: nowMs()
    }
  }

  broadcastPairingOffer() {
    const offer = this.currentPairingOffer()
    if (!offer || !this.socket) {
      this.clearHostPairing()
      return
    }
    this.sendRaw(offer)
  }

  broadcast(buffer) {
    // Peers linked over TCP get everything the LAN gets.
    for (const stream of this.streams) {
      stream.write(`${buffer.toString('utf8')}\n`)
    }
    for (const host of this.config.broadcastHosts) {
      this.socket.send(buffer, 0, buffer.length, this.config.port, host, (error) => {
        if (error) {
          this.logger(`[dictray] Nearby ducking send failed: ${error?.message || error}`)
        }
      })
    }
  }

  sendRaw(message) {
    if (!this.socket) {
      return
    }
    const buffer = Buffer.from(JSON.stringify(message))
    this.broadcast(buffer)
  }

  async handleMessage(buffer, remote) {
    if (!this.config.enabled || !this.config.receiveEvents) {
      return
    }

    let message = null
    try {
      message = JSON.parse(String(buffer || ''))
    } catch {
      return
    }
    await this.handleParsedMessage(message, remote)
  }

  async handleParsedMessage(message, remote, { validated = false } = {}) {
    if (!this.config.enabled || !this.config.receiveEvents) {
      return
    }
    if (!validated && !this.isValidMessage(message)) {
      if (this.isPairingMessage(message)) {
        await this.handlePairingMessage(message, remote)
      }
      return
    }

    const event = {
      eventId: String(message.eventId || '').trim(),
      deviceId: String(message.deviceId || '').trim(),
      deviceName: String(message.deviceName || '').trim(),
      address: String(remote?.address || '').trim(),
      level: clampUnitInterval(message.level, this.getDuckingLevel()),
      receivedAt: nowMs(),
      staleTimeoutMs: this.config.staleTimeoutMs
    }

    switch (String(message.type || '').trim()) {
      case 'start':
        await this.onRemoteStart(event)
        return
      case 'heartbeat':
        await this.onRemoteHeartbeat(event)
        return
      case 'stop':
        await this.onRemoteStop(event)
        return
      case 'presence':
        // Presence must be signed: it tells us where to send audio.
        if (!this.config.sharedSecret) {
          return
        }
        await this.onRemotePresence({
          ...event,
          inferencePort: Number(message.inferencePort) || 0
        })
        return
      default:
        return
    }
  }

  isValidMessage(message) {
    if (!message || message.protocol !== PROTOCOL || message.version !== VERSION) {
      return false
    }
    if (String(message.deviceId || '').trim() === this.config.deviceId) {
      return false
    }
    if (!String(message.eventId || '').trim()) {
      return false
    }

    const secret = this.config.sharedSecret
    if (!secret) {
      return this.config.allowUnsigned && !message.signature
    }

    if (!signaturesMatch(signMessage(message, secret), message.signature)) {
      return false
    }
    const ts = Number(message.ts)
    if (!Number.isFinite(ts) || Math.abs(nowMs() - ts) > MAX_MESSAGE_AGE_MS) {
      return false
    }
    // Copies arrive through several broadcast addresses, and a recorded
    // message can be replayed by anyone on the LAN: handle each one once.
    return this.firstSighting(`${message.type}|${message.deviceId}|${message.eventId}|${ts}`)
  }

  firstSighting(key) {
    const now = nowMs()
    if (this.seenMessages.size > 512) {
      for (const [seenKey, seenAt] of this.seenMessages) {
        if (now - seenAt > MAX_MESSAGE_AGE_MS * 2) {
          this.seenMessages.delete(seenKey)
        }
      }
    }
    if (this.seenMessages.has(key)) {
      return false
    }
    this.seenMessages.set(key, now)
    return true
  }

  // Takes the secret from a pairing that just completed without restarting
  // the socket, so a resend of the pairing accept still goes out.
  adoptSharedSecret(sharedSecret) {
    this.config.sharedSecret = String(sharedSecret || '').trim()
    this.stopLink()
    this.linkBackoff = 0
    this.scheduleLink(0)
  }

  isPairingMessage(message) {
    const type = String(message?.type || '').trim()
    return message?.protocol === PROTOCOL
      && message?.version === VERSION
      && ['pair-seek', 'pair-offer', 'pair-request', 'pair-accept'].includes(type)
      && String(message.deviceId || '').trim() !== this.config.deviceId
  }

  async handlePairingMessage(message, remote) {
    switch (String(message?.type || '').trim()) {
      case 'pair-seek':
        this.broadcastPairingOffer()
        return
      case 'pair-offer':
        this.handlePairingOffer(message, remote)
        return
      case 'pair-request':
        await this.handlePairingRequest(message, remote)
        return
      case 'pair-accept':
        await this.handlePairingAccept(message, remote)
        return
      default:
        return
    }
  }

  handlePairingOffer(message, remote, tcpTarget = '') {
    const pairingId = String(message?.pairingId || '').trim()
    const deviceId = String(message?.deviceId || '').trim()
    const publicKey = String(message?.publicKey || '').trim()
    const expiresAt = Number(message?.expiresAt || 0)
    if (!pairingId || !deviceId || !publicKey || expiresAt <= nowMs()) {
      return
    }
    this.pairingOffers.set(pairingId, {
      pairingId,
      deviceId,
      deviceName: String(message?.deviceName || '').trim(),
      publicKey,
      expiresAt,
      address: String(remote?.address || '').trim(),
      tcpTarget: tcpTarget || this.pairingOffers.get(pairingId)?.tcpTarget || ''
    })
    if (this.pendingJoinPairing) {
      this.pendingJoinPairing.offerSeen = true
    }
    this.reportPairingEvent('offer-received', {
      pairingId,
      peerDeviceId: deviceId,
      peerDeviceName: String(message?.deviceName || '').trim(),
      address: String(remote?.address || '').trim()
    })
    this.sendPairRequestsForKnownOffers()
  }

  sendPairRequestsForKnownOffers() {
    const pairing = this.pendingJoinPairing
    if (!pairing) {
      return
    }
    const currentTime = nowMs()
    for (const offer of this.pairingOffers.values()) {
      if (offer.expiresAt <= currentTime) {
        this.pairingOffers.delete(offer.pairingId)
        continue
      }
      const proof = pairProof(pairing.code, 'request', {
        pairingId: offer.pairingId,
        hostDeviceId: offer.deviceId,
        joinDeviceId: this.config.deviceId,
        hostPublicKey: offer.publicKey,
        joinPublicKey: pairing.publicKey
      })
      const request = {
        protocol: PROTOCOL,
        version: VERSION,
        type: 'pair-request',
        pairingId: offer.pairingId,
        deviceId: this.config.deviceId,
        deviceName: this.config.deviceName,
        publicKey: pairing.publicKey,
        proof,
        ts: nowMs()
      }
      this.sendRaw(request)
      if (offer.tcpTarget && !offer.requestInFlight) {
        // The accept comes back on our own connection: no inbound needed.
        offer.requestInFlight = true
        const target = offer.tcpTarget
        void postMessage(target, '/nearby', request, { timeoutMs: 3000 }).then((reply) => {
          offer.requestInFlight = false
          if (reply?.type === 'pair-accept' && this.isPairingMessage(reply)) {
            this.lastPeerTarget = target
            return this.handlePairingAccept(reply)
          }
          return null
        }).catch((error) => {
          this.logger(`[dictray] Nearby pairing over TCP failed: ${error?.message || error}`)
        })
      }
      this.reportPairingEvent('request-sent', {
        pairingId: offer.pairingId,
        peerDeviceId: offer.deviceId,
        peerDeviceName: offer.deviceName,
        address: offer.address
      })
    }
  }

  async handlePairingRequest(message) {
    const pairing = this.pendingHostPairing
    const pairingId = String(message?.pairingId || '').trim()
    const joinDeviceId = String(message?.deviceId || '').trim()
    const joinPublicKey = String(message?.publicKey || '').trim()
    const completed = this.completedHostPairing
    if (completed && completed.expiresAt > nowMs()
      && completed.pairingId === pairingId
      && completed.joinDeviceId === joinDeviceId
      && completed.joinPublicKey === joinPublicKey) {
      this.sendRaw(completed.acceptMessage)
      return completed.acceptMessage
    }
    if (!pairing || pairing.expiresAt <= nowMs() || pairingId !== pairing.pairingId || !joinDeviceId || !joinPublicKey) {
      return null
    }

    this.reportPairingEvent('request-received', {
      pairingId,
      peerDeviceId: joinDeviceId,
      peerDeviceName: String(message?.deviceName || '').trim()
    })

    const expectedProof = pairProof(pairing.code, 'request', {
      pairingId,
      hostDeviceId: this.config.deviceId,
      joinDeviceId,
      hostPublicKey: pairing.publicKey,
      joinPublicKey
    })
    if (!signaturesMatch(expectedProof, message?.proof)) {
      const proof = String(message?.proof || '')
      if (pairing.failedProofs.has(proof)) {
        return null
      }
      pairing.failedProofs.add(proof)
      const attemptsLeft = Math.max(0, MAX_PAIRING_FAILURES - pairing.failedProofs.size)
      this.reportPairingEvent('request-rejected', {
        pairingId,
        peerDeviceId: joinDeviceId,
        reason: 'code_mismatch',
        attemptsLeft
      })
      if (!attemptsLeft) {
        this.clearHostPairing()
        this.reportPairingEvent('pairing-cancelled', {
          pairingId,
          reason: 'too_many_attempts'
        })
      }
      return null
    }

    const sharedSecret = derivePairingSecret(pairing.ecdh, joinPublicKey)
    const acceptProof = pairProof(pairing.code, 'accept', {
      pairingId,
      hostDeviceId: this.config.deviceId,
      joinDeviceId,
      hostPublicKey: pairing.publicKey,
      joinPublicKey
    })
    const acceptMessage = {
      protocol: PROTOCOL,
      version: VERSION,
      type: 'pair-accept',
      pairingId,
      deviceId: this.config.deviceId,
      deviceName: this.config.deviceName,
      joinDeviceId,
      publicKey: pairing.publicKey,
      proof: acceptProof,
      ts: nowMs()
    }
    this.completedHostPairing = {
      pairingId,
      joinDeviceId,
      joinPublicKey,
      acceptMessage,
      expiresAt: nowMs() + 60000
    }
    this.sendRaw(acceptMessage)
    for (const delayMs of [300, 1000]) {
      setTimeout(() => this.sendRaw(acceptMessage), delayMs).unref?.()
    }
    this.reportPairingEvent('accept-sent', {
      pairingId,
      peerDeviceId: joinDeviceId,
      peerDeviceName: String(message?.deviceName || '').trim()
    })
    this.clearHostPairing()
    await this.onPairingComplete({
      role: 'host',
      sharedSecret,
      peerDeviceId: joinDeviceId,
      peerDeviceName: String(message?.deviceName || '').trim()
    })
    return acceptMessage
  }

  async handlePairingAccept(message) {
    const pairing = this.pendingJoinPairing
    const pairingId = String(message?.pairingId || '').trim()
    const hostDeviceId = String(message?.deviceId || '').trim()
    const hostPublicKey = String(message?.publicKey || '').trim()
    const joinDeviceId = String(message?.joinDeviceId || '').trim()
    if (!pairing || joinDeviceId !== this.config.deviceId || !pairingId || !hostDeviceId || !hostPublicKey) {
      return
    }

    this.reportPairingEvent('accept-received', {
      pairingId,
      peerDeviceId: hostDeviceId,
      peerDeviceName: String(message?.deviceName || '').trim()
    })

    const expectedProof = pairProof(pairing.code, 'accept', {
      pairingId,
      hostDeviceId,
      joinDeviceId: this.config.deviceId,
      hostPublicKey,
      joinPublicKey: pairing.publicKey
    })
    if (!signaturesMatch(expectedProof, message?.proof)) {
      this.reportPairingEvent('accept-rejected', {
        pairingId,
        peerDeviceId: hostDeviceId,
        reason: 'proof_mismatch'
      })
      return
    }

    const sharedSecret = derivePairingSecret(pairing.ecdh, hostPublicKey)
    this.clearJoinPairing()
    await this.onPairingComplete({
      role: 'join',
      sharedSecret,
      peerDeviceId: hostDeviceId,
      peerDeviceName: String(message?.deviceName || '').trim()
    })
    pairing.resolve({
      sharedSecret,
      peerDeviceId: hostDeviceId,
      peerDeviceName: String(message?.deviceName || '').trim()
    })
  }
}

function randomPairingCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let code = ''
  for (let index = 0; index < 6; index += 1) {
    code += alphabet[crypto.randomInt(0, alphabet.length)]
  }
  return `${code.slice(0, 3)}-${code.slice(3)}`
}

function normalizePairingCode(value) {
  const compact = String(value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '')
  return compact.length >= 6 ? compact.slice(0, 6) : ''
}

function pairProof(code, purpose, parts = {}) {
  return crypto
    .createHmac('sha256', normalizePairingCode(code))
    .update([
      purpose,
      parts.pairingId,
      parts.hostDeviceId,
      parts.joinDeviceId,
      parts.hostPublicKey,
      parts.joinPublicKey
    ].map((value) => String(value || '')).join('\n'))
    .digest('hex')
}

function derivePairingSecret(ecdh, peerPublicKey) {
  const secret = ecdh.computeSecret(Buffer.from(String(peerPublicKey || ''), 'base64'))
  return crypto.createHash('sha256').update(secret).digest('hex')
}
