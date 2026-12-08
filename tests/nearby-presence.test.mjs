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
    assert.equal(heard.length, 1)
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
