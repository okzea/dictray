import { test } from 'node:test'
import assert from 'node:assert/strict'
import { NearbyDuckingService, PAIR_REQUEST_RATE_LIMIT } from '../src/nearby-ducking.mjs'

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

async function postRaw(port, body) {
  const response = await fetch(`http://127.0.0.1:${port}/nearby`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
  await response.arrayBuffer()
  return response.status
}

test('a joiner resending a wrong code over TCP counts as one guess', async () => {
  const events = []
  const pc = device('pc', { tcpPort: 47400 }, { onPairingEvent: async (event) => events.push(event) })
  const mac = device('mac', { scanTargets: ['127.0.0.1:47400'] })
  await pc.start()
  await mac.start()
  try {
    pc.beginPairingHost()
    void mac.joinPairingCode('ZZZ-ZZZ', { timeoutMs: 30000 }).catch(() => null)
    assert.ok(await waitFor(() => events.some((event) => event.type === 'request-rejected')), 'host never saw the wrong code')
    // Let the joiner resend a few times.
    await new Promise((resolve) => setTimeout(resolve, 2500))
    assert.equal(events.filter((event) => event.type === 'request-rejected').length, 1)
    assert.ok(pc.pendingHostPairing, 'one mistyped code does not cancel the pairing')
  } finally {
    mac.clearJoinPairing()
    await pc.dispose()
    await mac.dispose()
  }
})

test(`pair requests over TCP are rate-limited per address`, async () => {
  const pc = device('pc', { tcpPort: 47401 })
  await pc.start()
  try {
    pc.beginPairingHost()
    await waitFor(() => pc.server)
    const { pairingId } = pc.pendingHostPairing
    // Same proof every time: the guess cap stays out of it.
    const request = {
      protocol: 'dictray.nearby-ducking',
      version: 1,
      type: 'pair-request',
      pairingId,
      deviceId: 'guesser',
      deviceName: 'guesser',
      publicKey: 'AAAA',
      proof: 'ab'.repeat(32),
      ts: Date.now()
    }
    const statuses = []
    for (let index = 0; index < PAIR_REQUEST_RATE_LIMIT + 2; index += 1) {
      statuses.push(await postRaw(47401, request))
    }
    assert.deepEqual(statuses.slice(0, PAIR_REQUEST_RATE_LIMIT), Array(PAIR_REQUEST_RATE_LIMIT).fill(204))
    assert.deepEqual(statuses.slice(PAIR_REQUEST_RATE_LIMIT), [429, 429])
    // A seek is not a guess and still gets the offer.
    const seek = await fetch('http://127.0.0.1:47401/nearby', {
      method: 'POST',
      body: JSON.stringify({ protocol: 'dictray.nearby-ducking', version: 1, type: 'pair-seek', deviceId: 'guesser', ts: Date.now() })
    })
    assert.equal((await seek.json()).type, 'pair-offer')
  } finally {
    await pc.dispose()
  }
})
