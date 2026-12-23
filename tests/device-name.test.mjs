import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { MAX_DEVICE_NAME_LENGTH, sanitizeDeviceName, UNNAMED_DEVICE } from '../src/device-name.mjs'
import { NearbyDuckingService } from '../src/nearby-ducking.mjs'
import { SharedInferenceClient, SharedInferenceServer } from '../src/shared-inference.mjs'

test('ordinary device names are kept as they are', () => {
  for (const name of [
    'Zo\u00E9\u2019s PC',
    "Bob's MacBook Pro (2)",
    'DESKTOP-4F2K9',
    '\u0E40\u0E04\u0E23\u0E37\u0E48\u0E2D\u0E07\u0E02\u0E2D\u0E07\u0E09\u0E31\u0E19',
    '\u05D4\u05DE\u05D7\u05E9\u05D1 \u05E9\u05DC\u05D9',
    '\u{1F469}\u200D\u{1F4BB} laptop'
  ]) {
    assert.equal(sanitizeDeviceName(name), name)
  }
})

test('control and direction characters are removed from device names', () => {
  assert.equal(sanitizeDeviceName('  my\r\n\tPC \0\x07\x1B\x7F\x9B '), 'my PC')
  assert.equal(sanitizeDeviceName('\u202Egnp\u202C.\u2066PC\u2069\u200E\u200F\u061C'), 'gnp.PC')
  assert.equal(sanitizeDeviceName('PC\uD83D'), 'PC')
})

test('long device names are cut without splitting a character', () => {
  assert.equal(sanitizeDeviceName('x'.repeat(5000)), 'x'.repeat(MAX_DEVICE_NAME_LENGTH))
  assert.equal(sanitizeDeviceName('\u{1F399}'.repeat(100)), '\u{1F399}'.repeat(MAX_DEVICE_NAME_LENGTH))
})

test('a missing, blank or non-text device name gets the fallback', () => {
  for (const value of [undefined, null, '', '   ', '\u202E\0', '\u200B\u200D', 42, {}, ['PC'], { toString: () => 'PC' }]) {
    assert.equal(sanitizeDeviceName(value), UNNAMED_DEVICE)
  }
  assert.equal(sanitizeDeviceName('', '192.168.1.5'), '192.168.1.5')
})

const RAW_NAME = `\u202EZo\u00E9\u2019s\nPC\x07 ${'x'.repeat(100)}`
const SHOWN_NAME = `Zo\u00E9\u2019s PC ${'x'.repeat(MAX_DEVICE_NAME_LENGTH - 9)}`

function device(name, config = {}, hooks = {}) {
  return new NearbyDuckingService({
    // UDP goes to a documentation address nobody answers: TCP only.
    config: { enabled: true, port: 47411, deviceName: name, broadcastHosts: ['203.0.113.1'], scanTargets: [], ...config },
    logger: () => {},
    ...hooks
  })
}

test('devices whose names need cleaning still pair, and are shown clean', async () => {
  const names = []
  const hooks = {
    onPairingEvent: async (event) => { if ('peerDeviceName' in event) names.push(event.peerDeviceName) },
    onPairingComplete: async (result) => { names.push(result.peerDeviceName) }
  }
  const host = device(RAW_NAME, { tcpPort: 47412 }, hooks)
  const joiner = device(RAW_NAME, { scanTargets: ['127.0.0.1:47412'] }, hooks)
  await host.start()
  await joiner.start()
  try {
    const { code } = host.beginPairingHost()
    const result = await joiner.joinPairingCode(code, { timeoutMs: 30000 })
    assert.equal(result.peerDeviceName, SHOWN_NAME)
    assert.ok(names.length >= 6, 'both sides report the other')
    assert.deepEqual([...new Set(names)], [SHOWN_NAME])
    assert.equal(host.currentPairingOffer(), null)
    assert.equal(host.completedHostPairing.acceptMessage.deviceName, RAW_NAME.trim(), 'the name is sent as before')
  } finally {
    await host.dispose()
    await joiner.dispose()
  }
})

test('a signature covers the name as sent, and events carry it clean', async () => {
  const heard = []
  const peer = device('mac', { sharedSecret: 'secret' }, { onRemotePresence: async (event) => heard.push(event) })
  // Signed the way released versions do it, over the untouched name.
  const message = {
    protocol: 'dictray.nearby-ducking',
    version: 1,
    type: 'presence',
    eventId: 'event',
    deviceId: 'pc',
    deviceName: RAW_NAME,
    ts: Date.now(),
    level: 0,
    inferencePort: 47322
  }
  message.signature = crypto.createHmac('sha256', 'secret').update(JSON.stringify(message)).digest('hex')
  await peer.handleParsedMessage(message, { address: '192.168.1.5' })
  assert.equal(heard.length, 1)
  assert.equal(heard[0].deviceName, SHOWN_NAME)
})

test('a shared speech model lists its clients by their clean names', async () => {
  const server = new SharedInferenceServer({ sharedSecret: 'secret', port: 0, host: '127.0.0.1', transcribe: async () => ({}) })
  const port = await server.start()
  try {
    const client = new SharedInferenceClient({ sharedSecret: 'secret', deviceName: RAW_NAME })
    assert.equal(await client.setHost({ address: '127.0.0.1', port }), true)
    assert.deepEqual(server.activePeers().map((peer) => peer.deviceName), [SHOWN_NAME])
  } finally {
    await server.dispose()
  }
})
