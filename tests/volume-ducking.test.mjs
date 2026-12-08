import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { VolumeDuckCoordinator } from '../src/volume-ducking.mjs'

function fakeBridge(level = 0.8, muted = false) {
  const bridge = {
    state: { level, muted },
    sets: [],
    async getState() {
      return { ...bridge.state }
    },
    async setState(next) {
      bridge.sets.push({ ...next })
      bridge.state = { ...next }
    }
  }
  return bridge
}

test('local duck lowers then restores the previous level', async () => {
  const bridge = fakeBridge(0.8)
  const duck = new VolumeDuckCoordinator({ bridge })
  await duck.acquire('local', 0.3)
  assert.equal(bridge.state.level, 0.3)
  await duck.release('local')
  assert.equal(bridge.state.level, 0.8)
})

test('a peer stopping while I still dictate keeps the volume ducked', async () => {
  const bridge = fakeBridge(0.8)
  const duck = new VolumeDuckCoordinator({ bridge })
  await duck.acquire('remote:mac', 0.3)
  await duck.acquire('local', 0.3)
  await duck.release('remote:mac')
  assert.equal(bridge.state.level, 0.3)
  await duck.release('local')
  assert.equal(bridge.state.level, 0.8)
})

test('my dictation ending while a peer still talks keeps the volume ducked', async () => {
  const bridge = fakeBridge(0.8)
  const duck = new VolumeDuckCoordinator({ bridge })
  await duck.acquire('local', 0.3)
  await duck.acquire('remote:mac', 0.3)
  await duck.release('local')
  assert.equal(bridge.state.level, 0.3)
  await duck.release('remote:mac')
  assert.equal(bridge.state.level, 0.8)
})

test('the lowest requested level wins and never goes above the original', async () => {
  const bridge = fakeBridge(0.5)
  const duck = new VolumeDuckCoordinator({ bridge })
  await duck.acquire('remote:mac', 0.6)
  assert.equal(bridge.sets.length, 0)
  await duck.acquire('local', 0.2)
  assert.equal(bridge.state.level, 0.2)
  await duck.release('local')
  assert.equal(bridge.state.level, 0.5)
  await duck.release('remote:mac')
  assert.equal(bridge.state.level, 0.5)
})

test('a muted or already quiet output is left alone', async () => {
  const muted = fakeBridge(0.8, true)
  const duckMuted = new VolumeDuckCoordinator({ bridge: muted })
  await duckMuted.acquire('local', 0.3)
  await duckMuted.release('local')
  assert.deepEqual(muted.sets, [])

  const quiet = fakeBridge(0.2)
  const duckQuiet = new VolumeDuckCoordinator({ bridge: quiet })
  await duckQuiet.acquire('local', 0.3)
  await duckQuiet.release('local')
  assert.deepEqual(quiet.sets, [])
})

test('a volume the user changed while ducked is not restored over', async () => {
  const bridge = fakeBridge(0.8)
  const duck = new VolumeDuckCoordinator({ bridge })
  await duck.acquire('local', 0.3)
  bridge.state = { level: 0.55, muted: false }
  await duck.release('local')
  assert.equal(bridge.state.level, 0.55)
})

test('a level change during dictation re-ducks to the new level', async () => {
  const bridge = fakeBridge(0.8)
  const duck = new VolumeDuckCoordinator({ bridge })
  await duck.acquire('local', 0.3)
  await duck.acquire('local', 0.1)
  assert.equal(bridge.state.level, 0.1)
  await duck.release('local')
  assert.equal(bridge.state.level, 0.8)
})

test('a release queued behind its acquire still restores', async () => {
  const bridge = fakeBridge(0.8)
  const duck = new VolumeDuckCoordinator({ bridge })
  const acquired = duck.acquire('local', 0.3)
  const released = duck.release('local')
  await Promise.all([acquired, released])
  assert.equal(bridge.state.level, 0.8)
})

test('releasing remote holders on a nearby restart restores the volume', async () => {
  const bridge = fakeBridge(0.8)
  const duck = new VolumeDuckCoordinator({ bridge })
  await duck.acquire('remote:mac', 0.3)
  await duck.releaseMatching((holder) => holder.startsWith('remote:'))
  assert.equal(bridge.state.level, 0.8)
})

test('a crash while ducked is repaired at the next start', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dictray-duck-'))
  const baselinePath = path.join(dir, 'volume-duck.json')
  const bridge = fakeBridge(0.8)
  const crashed = new VolumeDuckCoordinator({ bridge, baselinePath })
  await crashed.acquire('local', 0.3)
  assert.equal(JSON.parse(await readFile(baselinePath, 'utf8')).level, 0.8)

  const next = new VolumeDuckCoordinator({ bridge, baselinePath })
  assert.equal(await next.recoverAfterCrash(), true)
  assert.equal(bridge.state.level, 0.8)
  assert.equal(await next.recoverAfterCrash(), false)
})

test('crash recovery leaves a volume the user has since changed', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dictray-duck-'))
  const baselinePath = path.join(dir, 'volume-duck.json')
  await writeFile(baselinePath, JSON.stringify({ level: 0.8, muted: false, appliedLevel: 0.3 }))
  const bridge = fakeBridge(0.6)
  const next = new VolumeDuckCoordinator({ bridge, baselinePath })
  assert.equal(await next.recoverAfterCrash(), false)
  assert.equal(bridge.state.level, 0.6)
})

test('an output with no adjustable volume is left alone and does not wedge the duck', async () => {
  const bridge = fakeBridge(0.8)
  const realGet = bridge.getState
  bridge.getState = async () => {
    throw new Error('no adjustable volume')
  }
  const duck = new VolumeDuckCoordinator({ bridge })
  await assert.rejects(duck.acquire('local', 0.3))
  await duck.release('local')
  assert.deepEqual(bridge.sets, [])

  bridge.getState = realGet
  await duck.acquire('local', 0.3)
  assert.equal(bridge.state.level, 0.3)
  await duck.release('local')
  assert.equal(bridge.state.level, 0.8)
})

test('a duck that lowers the volume but then fails is still restored', async () => {
  const bridge = fakeBridge(0.8)
  bridge.setState = async (next) => {
    bridge.sets.push({ ...next })
    bridge.state = { level: next.level, muted: bridge.state.muted }
    if (bridge.sets.length === 1) {
      throw new Error('set-mute failed')
    }
  }
  const duck = new VolumeDuckCoordinator({ bridge })
  await assert.rejects(duck.acquire('local', 0.3))
  assert.equal(bridge.state.level, 0.3)
  await duck.release('local')
  assert.equal(bridge.state.level, 0.8)
})

test('a failed read during restore keeps the original level for the next try', async () => {
  const bridge = fakeBridge(0.8)
  const duck = new VolumeDuckCoordinator({ bridge })
  await duck.acquire('local', 0.3)
  const realGet = bridge.getState
  bridge.getState = async () => {
    throw new Error('helper failed')
  }
  await assert.rejects(duck.release('local'))
  bridge.getState = realGet
  // The next dictation must not take the ducked 30% as the user's level.
  await duck.acquire('local', 0.3)
  await duck.release('local')
  assert.equal(bridge.state.level, 0.8)
})

test('crash recovery keeps its file when the volume cannot be read yet', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dictray-duck-'))
  const baselinePath = path.join(dir, 'volume-duck.json')
  await writeFile(baselinePath, JSON.stringify({ level: 0.8, muted: false, appliedLevel: 0.3 }))
  const bridge = fakeBridge(0.3)
  const realGet = bridge.getState
  bridge.getState = async () => {
    throw new Error('no adjustable volume')
  }
  await assert.rejects(new VolumeDuckCoordinator({ bridge, baselinePath }).recoverAfterCrash())
  bridge.getState = realGet
  assert.equal(await new VolumeDuckCoordinator({ bridge, baselinePath }).recoverAfterCrash(), true)
  assert.equal(bridge.state.level, 0.8)
})
