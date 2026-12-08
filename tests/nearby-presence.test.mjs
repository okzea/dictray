import { test } from 'node:test'
import assert from 'node:assert/strict'
import { NearbyDuckingService } from '../src/nearby-ducking.mjs'

const PORT = 47391

function service(name, secret, onRemotePresence = async () => {}) {
  return new NearbyDuckingService({
    config: { enabled: true, port: PORT, deviceName: name, sharedSecret: secret },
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
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.ok(heard.length >= 1)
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
    config: { enabled: true, port: PORT, deviceName: name },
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
    await new Promise((resolve) => setTimeout(resolve, 200))
    const first = heard.length
    assert.ok(first >= 1)
    sendRaw(captured[0])
    sendRaw(captured[0])
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.equal(heard.length, 1)
  } finally {
    await host.dispose()
    await peer.dispose()
  }
})
