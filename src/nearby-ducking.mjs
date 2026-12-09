import crypto from 'node:crypto'
import dgram from 'node:dgram'
import os from 'node:os'

const PROTOCOL = 'dictray.nearby-ducking'
export const PAIRING_NO_OFFER_WARNING_MS = 8000
const VERSION = 1
const BROADCAST_HOST = '255.255.255.255'
// Signed messages older or newer than this are dropped, and each one is
// accepted once; generous, since peer clocks are only roughly in sync.
const MAX_MESSAGE_AGE_MS = 5 * 60 * 1000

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
  }

  async dispose() {
    this.stopHeartbeat()
    this.clearHostPairing()
    this.clearJoinPairing()
    const socket = this.socket
    this.socket = null
    this.started = false
    if (!socket) {
      return
    }
    await new Promise((resolve) => {
      socket.close(() => resolve())
    }).catch(() => null)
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
    if (!this.socket || !this.config.enabled || !this.config.sharedSecret) {
      return
    }
    const message = {
      protocol: PROTOCOL,
      version: VERSION,
      type: 'presence',
      eventId: randomId(),
      deviceId: this.config.deviceId,
      deviceName: this.config.deviceName,
      ts: nowMs(),
      level: 0,
      inferencePort: Number(inferencePort) || 0
    }
    message.signature = signMessage(message, this.config.sharedSecret)
    this.sendRaw(message)
  }

  beginPairingHost({ ttlMs = 120000 } = {}) {
    if (!this.socket) {
      throw new Error('Nearby ducking is not listening yet.')
    }
    this.clearHostPairing()
    const ecdh = crypto.createECDH('prime256v1')
    ecdh.generateKeys()
    const code = randomPairingCode()
    const pairing = {
      code,
      pairingId: randomId(),
      ecdh,
      publicKey: ecdh.getPublicKey('base64'),
      expiresAt: nowMs() + Math.max(30000, Number(ttlMs) || 120000),
      broadcastTimer: null,
      expiryTimer: null
    }
    pairing.broadcastTimer = setInterval(() => {
      this.broadcastPairingOffer()
    }, 1000)
    pairing.expiryTimer = setTimeout(() => {
      this.clearHostPairing()
    }, Math.max(30000, Number(ttlMs) || 120000))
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

  async joinPairingCode(code, { timeoutMs = 120000 } = {}) {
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
        }, Math.max(30000, Number(timeoutMs) || 120000))
      }
      this.pendingJoinPairing = pairing
      this.sendPairSeek()
      this.sendPairRequestsForKnownOffers()
    })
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

  broadcastPairingOffer() {
    const pairing = this.pendingHostPairing
    if (!pairing || !this.socket || pairing.expiresAt <= nowMs()) {
      this.clearHostPairing()
      return
    }
    this.sendRaw({
      protocol: PROTOCOL,
      version: VERSION,
      type: 'pair-offer',
      pairingId: pairing.pairingId,
      deviceId: this.config.deviceId,
      deviceName: this.config.deviceName,
      publicKey: pairing.publicKey,
      expiresAt: pairing.expiresAt,
      ts: nowMs()
    })
  }

  broadcast(buffer) {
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

    if (!this.isValidMessage(message)) {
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

  handlePairingOffer(message, remote) {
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
      address: String(remote?.address || '').trim()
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
      this.sendRaw({
        protocol: PROTOCOL,
        version: VERSION,
        type: 'pair-request',
        pairingId: offer.pairingId,
        deviceId: this.config.deviceId,
        deviceName: this.config.deviceName,
        publicKey: pairing.publicKey,
        proof,
        ts: nowMs()
      })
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
      return
    }
    if (!pairing || pairing.expiresAt <= nowMs() || pairingId !== pairing.pairingId || !joinDeviceId || !joinPublicKey) {
      return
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
      this.reportPairingEvent('request-rejected', {
        pairingId,
        peerDeviceId: joinDeviceId,
        reason: 'code_mismatch'
      })
      return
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
