import { test } from 'node:test'
import assert from 'node:assert/strict'
import { NearbyDuckingService } from '../src/nearby-ducking.mjs'

// UDP goes to a documentation address nobody answers, so everything below
// has to work over the joiner's own outbound TCP connections.
const NOWHERE = ['203.0.113.1']
const UDP_PORT = 47395

async function waitFor(check, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return true
}

function device(name, config = {}, hooks = {}) {
  return new NearbyDuckingService({
    config: { enabled: true, port: UDP_PORT, deviceName: name, broadcastHosts: NOWHERE, scanTargets: [], ...config },
    getDuckingLevel: () => 0.3,
    logger: () => {},
    ...hooks
  })
}

test('a device that is only a client opens no TCP listener', async () => {
  const mac = device('mac', { sharedSecret: 'secret' })
  await mac.start()
  try {
    assert.equal(mac.server, null)
  } finally {
    await mac.dispose()
  }
})

test('pairing completes over TCP when no broadcast arrives', async () => {
  const results = {}
  const onPairingComplete = (name) => async (result) => { results[name] = result.sharedSecret }
  const pc = device('pc', { tcpPort: 47396 }, { onPairingComplete: onPairingComplete('pc') })
  const mac = device('mac', { scanTargets: ['127.0.0.1:47396'] }, { onPairingComplete: onPairingComplete('mac') })
  await pc.start()
  await mac.start()
  try {
    assert.equal(pc.server, null, 'not listening before pairing')
    const { code } = pc.beginPairingHost()
    await mac.joinPairingCode(code, { timeoutMs: 30000 })
    assert.ok(results.pc)
    assert.equal(results.mac, results.pc)
    assert.equal(mac.lastPeerTarget, '127.0.0.1:47396')
  } finally {
    await pc.dispose()
    await mac.dispose()
  }
})

test('a wrong code is refused over TCP', async () => {
  let paired = false
  const pc = device('pc', { tcpPort: 47397 }, { onPairingComplete: async () => { paired = true } })
  const mac = device('mac', { scanTargets: ['127.0.0.1:47397'] })
  await pc.start()
  await mac.start()
  try {
    pc.beginPairingHost()
    void mac.joinPairingCode('ZZZ-ZZZ', { timeoutMs: 30000 }).catch(() => null)
    await new Promise((resolve) => setTimeout(resolve, 1500))
    assert.equal(paired, false)
  } finally {
    mac.clearJoinPairing()
    await pc.dispose()
    await mac.dispose()
  }
})

test('a paired client links out to the host and gets its presence and ducking', async () => {
  const presence = []
  const starts = []
  const pc = device('pc', { sharedSecret: 'secret', tcpPort: 47398, acceptLinks: true })
  const mac = device('mac', { sharedSecret: 'secret', scanTargets: ['127.0.0.1:47398'] }, {
    onRemotePresence: async (event) => presence.push(event),
    onRemoteStart: async (event) => starts.push(event)
  })
  await pc.start()
  pc.sendPresence({ inferencePort: 47322 })
  await mac.start()
  try {
    assert.ok(await waitFor(() => pc.isLinked() && mac.isLinked()), 'link never came up')
    assert.ok(await waitFor(() => presence.length >= 1))
    assert.equal(presence[0].inferencePort, 47322)
    assert.equal(presence[0].address, '127.0.0.1')
    pc.sendStart(0.4)
    assert.ok(await waitFor(() => starts.length === 1), 'ducking start never arrived')
    assert.equal(starts[0].deviceName, 'pc')
    pc.stopHeartbeat()
  } finally {
    await mac.dispose()
    await pc.dispose()
  }
})

test('a client with the wrong secret cannot link', async () => {
  const pc = device('pc', { sharedSecret: 'secret', tcpPort: 47399, acceptLinks: true })
  const stranger = device('other', { sharedSecret: 'different', scanTargets: ['127.0.0.1:47399'] })
  await pc.start()
  await stranger.start()
  try {
    await new Promise((resolve) => setTimeout(resolve, 1000))
    assert.equal(pc.isLinked(), false)
    assert.equal(stranger.isLinked(), false)
  } finally {
    await stranger.dispose()
    await pc.dispose()
  }
})
