import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { AppDuckCoordinator, AppDuckingHelperBridge } from '../src/app-ducking.mjs'
import { VolumeDuckCoordinator } from '../src/volume-ducking.mjs'
import { SYSTEM_VOLUME_HELPER } from '../src/system-volume.mjs'

function fakeBridge() {
  const bridge = {
    calls: [],
    async duck(level) {
      bridge.calls.push(['duck', level])
    },
    async restore() {
      bridge.calls.push(['restore'])
    },
    close() {
      bridge.calls.push(['close'])
    }
  }
  return bridge
}

test('ducks once, then restores when the last holder leaves', async () => {
  const bridge = fakeBridge()
  const duck = new AppDuckCoordinator({ bridge })
  await duck.acquire('local', 0.3)
  await duck.acquire('remote:mac', 0.3)
  await duck.release('local')
  assert.deepEqual(bridge.calls, [['duck', 0.3]])
  await duck.release('remote:mac')
  assert.deepEqual(bridge.calls, [['duck', 0.3], ['restore']])
})

test('the lowest level wins and a heartbeat at the same level sends nothing', async () => {
  const bridge = fakeBridge()
  const duck = new AppDuckCoordinator({ bridge })
  await duck.acquire('remote:mac', 0.6)
  await duck.acquire('local', 0.2)
  await duck.acquire('remote:mac', 0.6)
  assert.deepEqual(bridge.calls, [['duck', 0.6], ['duck', 0.2]])
  await duck.release('local')
  assert.deepEqual(bridge.calls.at(-1), ['duck', 0.6])
})

test('a full level never ducks', async () => {
  const bridge = fakeBridge()
  const duck = new AppDuckCoordinator({ bridge })
  await duck.acquire('local', 1)
  await duck.release('local')
  assert.deepEqual(bridge.calls, [])
})

test('dispose restores and closes the helper', async () => {
  const bridge = fakeBridge()
  const duck = new AppDuckCoordinator({ bridge })
  await duck.acquire('local', 0.3)
  await duck.dispose()
  assert.deepEqual(bridge.calls, [['duck', 0.3], ['restore'], ['close']])
})

test('a failed duck still restores on release', async () => {
  const bridge = fakeBridge()
  bridge.duck = async () => {
    bridge.calls.push(['duck-failed'])
    throw new Error('helper gone')
  }
  const duck = new AppDuckCoordinator({ bridge })
  await assert.rejects(duck.acquire('local', 0.3))
  await duck.release('local')
  assert.deepEqual(bridge.calls, [['duck-failed'], ['restore']])
})

function fakeVolumeBridge(level = 0.8) {
  const bridge = {
    state: { level, muted: false },
    async getState() {
      return { ...bridge.state }
    },
    async setState(next) {
      bridge.state = { ...next }
    }
  }
  return bridge
}

test('a refused duck falls back to the system volume, then tries per-app again', async () => {
  const bridge = fakeBridge()
  let refuse = true
  bridge.duck = async (level) => {
    bridge.calls.push(['duck', level])
    if (refuse) {
      throw new Error('System Audio Recording permission is probably missing')
    }
  }
  const volume = fakeVolumeBridge(0.8)
  const duck = new AppDuckCoordinator({ bridge, fallback: new VolumeDuckCoordinator({ bridge: volume }) })

  await duck.acquire('local', 0.3)
  assert.equal(volume.state.level, 0.3)
  assert.equal(duck.keepsOwnAudio, false)
  await duck.acquire('remote:mac', 0.2)
  assert.equal(volume.state.level, 0.2)
  await duck.release('remote:mac')
  await duck.release('local')
  assert.equal(volume.state.level, 0.8)
  assert.equal(duck.keepsOwnAudio, true)

  refuse = false
  bridge.calls.length = 0
  await duck.acquire('local', 0.3)
  assert.deepEqual(bridge.calls, [['duck', 0.3]])
  assert.equal(volume.state.level, 0.8)
})

test('the Windows helper answers duck and restore', {
  skip: process.platform !== 'win32' || !existsSync(SYSTEM_VOLUME_HELPER)
}, async () => {
  const bridge = new AppDuckingHelperBridge({ helperPath: SYSTEM_VOLUME_HELPER })
  try {
    const ducked = await bridge.duck(0.9)
    assert.equal(ducked.ok, true)
    const restored = await bridge.restore()
    assert.equal(restored.ok, true)
    assert.equal(restored.restored, ducked.ducked)
  } finally {
    bridge.close()
  }
})
