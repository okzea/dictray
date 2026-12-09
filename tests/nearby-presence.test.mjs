import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_PAIRING_FAILURES, NearbyDuckingService } from '../src/nearby-ducking.mjs'

const PORT = 47391

// Wait for a condition instead of a fixed delay: UDP delivery on a busy
// machine (or macOS directed broadcasts) can take well over 300 ms.
async function waitFor(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return true
}

function service(name, secret, onRemotePresence = async () => {}) {
  return new NearbyDuckingService({
    config: { enabled: true, port: PORT, deviceName: name, sharedSecret: secret, scanTargets: [] },
    getDuckingLevel: () => 0.3,
    onRemotePresence,
    logger: () => {}
  })
}

test('paired devices hear signed presence with the inference port; strangers do not', async () => {
  const heard = []
  const stranger = []
  const host = service('pc', 'secret')
  const peer = service('mac', 'secret', async (event) => heard.push(event))
  const other = service('other', 'different', async (event) => stranger.push(event))
  await host.start()
  await peer.start()
  await other.start()
  try {
    host.sendPresence({ inferencePort: 47322 })
    assert.ok(await waitFor(() => heard.length >= 1), 'peer never heard the presence')
    // Give the stranger the same chance to (wrongly) hear it.
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(heard[0].inferencePort, 47322)
    assert.equal(heard[0].deviceName, 'pc')
    assert.ok(heard[0].address)
    assert.equal(stranger.length, 0)
  } finally {
    await host.dispose()
    await peer.dispose()
    await other.dispose()
  }
})

test('pairing completes on both sides even when the host accept is lost', async () => {
  const results = {}
  const make = (name) => new NearbyDuckingService({
    config: { enabled: true, port: PORT, deviceName: name, scanTargets: [] },
    getDuckingLevel: () => 0.3,
    onPairingComplete: async (result) => {
      results[name] = result.sharedSecret
    },
    logger: () => {}
  })
  const host = make('pc')
  const joiner = make('mac')
  await host.start()
  await joiner.start()
  // Drop the host's first three accepts, as a lossy network would.
  let dropped = 0
  const sendRaw = host.sendRaw.bind(host)
  host.sendRaw = (message) => {
    if (message.type === 'pair-accept' && dropped < 3) {
      dropped += 1
      return
    }
    sendRaw(message)
  }
  try {
    const { code } = host.beginPairingHost()
    await joiner.joinPairingCode(code, { timeoutMs: 30000 })
    assert.equal(dropped, 3)
    assert.ok(results.pc)
    assert.equal(results.mac, results.pc)
  } finally {
    await host.dispose()
    await joiner.dispose()
  }
})

test('a replayed presence message is handled only once', async () => {
  const heard = []
  const host = service('pc', 'secret')
  const peer = service('mac', 'secret', async (event) => heard.push(event))
  await host.start()
  await peer.start()
  try {
    const captured = []
    const sendRaw = host.sendRaw.bind(host)
    host.sendRaw = (message) => {
      captured.push(message)
      sendRaw(message)
    }
    host.sendPresence({ inferencePort: 47322 })
    assert.ok(await waitFor(() => heard.length >= 1), 'peer never heard the presence')
    sendRaw(captured[0])
    sendRaw(captured[0])
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(heard.length, 1)
  } finally {
    await host.dispose()
    await peer.dispose()
  }
})

test('a joiner announces itself first, so the host offers at once', async () => {
  const host = service('pc', '')
  const joiner = service('mac', '')
  await host.start()
  await joiner.start()
  const sent = []
  const sendRaw = joiner.sendRaw.bind(joiner)
  joiner.sendRaw = (message) => {
    sent.push(message.type)
    sendRaw(message)
  }
  try {
    const { code } = host.beginPairingHost()
    await joiner.joinPairingCode(code, { timeoutMs: 30000 })
    assert.equal(sent[0], 'pair-seek', 'the joiner sends before it has heard any offer')
  } finally {
    await host.dispose()
    await joiner.dispose()
  }
})

test('a joiner that hears no offer warns', async () => {
  const events = []
  const make = (name) => new NearbyDuckingService({
    config: { enabled: true, port: PORT, deviceName: name, scanTargets: [] },
    getDuckingLevel: () => 0.3,
    onPairingEvent: async (event) => events.push(`${name}:${event.type}`),
    logger: () => {}
  })
  const joiner = make('mac')
  await joiner.start()
  try {
    // Cleared below without settling; nothing awaits it.
    void joiner.joinPairingCode('ABC-DEF', { timeoutMs: 30000 }).catch(() => null)
    assert.ok(await waitFor(() => events.includes('mac:no-offers'), 12000), 'no warning without a host')
    joiner.clearJoinPairing()
  } finally {
    await joiner.dispose()
  }
})

function pairingHost(name, events) {
  return new NearbyDuckingService({
    config: { enabled: true, port: PORT, deviceName: name, scanTargets: [] },
    getDuckingLevel: () => 0.3,
    onPairingEvent: async (event) => events.push(event),
    logger: () => {}
  })
}

function guess(pairingId, proof) {
  return {
    protocol: 'dictray.nearby-ducking',
    version: 1,
    type: 'pair-request',
    pairingId,
    deviceId: 'guesser',
    deviceName: 'guesser',
    publicKey: 'AAAA',
    proof,
    ts: Date.now()
  }
}

const wrongProof = (index) => String(index).padStart(2, '0').repeat(32)

test(`a host cancels its code after ${MAX_PAIRING_FAILURES} wrong guesses`, async () => {
  const events = []
  const host = pairingHost('pc', events)
  await host.start()
  try {
    host.beginPairingHost()
    const { pairingId } = host.pendingHostPairing
    for (let index = 1; index < MAX_PAIRING_FAILURES; index += 1) {
      assert.equal(await host.handlePairingRequest(guess(pairingId, wrongProof(index))), null)
      // A resend of the same wrong proof is not another guess.
      await host.handlePairingRequest(guess(pairingId, wrongProof(index)))
    }
    assert.ok(host.pendingHostPairing, 'still pairing before the last allowed guess')
    assert.equal(events.filter((event) => event.type === 'request-rejected').length, MAX_PAIRING_FAILURES - 1)

    await host.handlePairingRequest(guess(pairingId, wrongProof(MAX_PAIRING_FAILURES)))
    assert.equal(host.pendingHostPairing, null)
    assert.equal(host.currentPairingOffer(), null)
    const rejected = events.filter((event) => event.type === 'request-rejected')
    assert.equal(rejected.at(-1).attemptsLeft, 0)
    const cancelled = events.find((event) => event.type === 'pairing-cancelled')
    assert.equal(cancelled?.reason, 'too_many_attempts')
    assert.equal(cancelled?.pairingId, pairingId)
  } finally {
    await host.dispose()
  }
})

test('the right code still pairs after a few wrong guesses', async () => {
  const events = []
  const results = {}
  const host = new NearbyDuckingService({
    config: { enabled: true, port: PORT, deviceName: 'pc', scanTargets: [] },
    getDuckingLevel: () => 0.3,
    onPairingEvent: async (event) => events.push(event),
    onPairingComplete: async (result) => { results.pc = result.sharedSecret },
    logger: () => {}
  })
  const joiner = new NearbyDuckingService({
    config: { enabled: true, port: PORT, deviceName: 'mac', scanTargets: [] },
    getDuckingLevel: () => 0.3,
    onPairingComplete: async (result) => { results.mac = result.sharedSecret },
    logger: () => {}
  })
  await host.start()
  await joiner.start()
  try {
    const { code } = host.beginPairingHost()
    const { pairingId } = host.pendingHostPairing
    for (let index = 1; index < MAX_PAIRING_FAILURES; index += 1) {
      await host.handlePairingRequest(guess(pairingId, wrongProof(index)))
    }
    await joiner.joinPairingCode(code, { timeoutMs: 30000 })
    assert.ok(results.pc)
    assert.equal(results.mac, results.pc)
    assert.ok(!events.some((event) => event.type === 'pairing-cancelled'))
  } finally {
    await host.dispose()
    await joiner.dispose()
  }
})
