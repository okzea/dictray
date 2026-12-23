import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { spawn, spawnSync } from 'node:child_process'
import { AppDuckCoordinator, AppDuckingHelperBridge } from '../src/app-ducking.mjs'
import { SYSTEM_VOLUME_HELPER } from '../src/system-volume.mjs'

// Kills the real helper while it ducks a silent player started here. The
// player is PowerShell looping an empty WAV,
// and the helper is told to touch no other process.
const skip = process.platform !== 'win32' || !existsSync(SYSTEM_VOLUME_HELPER)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function silentWav() {
  const data = Buffer.alloc(44100 * 2)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(44100, 24)
  header.writeUInt32LE(88200, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

function levelOf(pid) {
  const { stdout } = spawnSync(SYSTEM_VOLUME_HELPER, ['sessions'], { encoding: 'utf8' })
  const session = JSON.parse(stdout).sessions.find((entry) => entry.pid === pid)
  return session ? Math.round(session.volumes[0] * 100) / 100 : null
}

async function waitForLevel(pid, accept, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs
  let level = levelOf(pid)
  while (!accept(level) && Date.now() < deadline) {
    await sleep(100)
    level = levelOf(pid)
  }
  return level
}

async function withPlayer(run) {
  const directory = await mkdtemp(path.join(tmpdir(), 'dictray-kill-'))
  const wav = path.join(directory, 'silence.wav')
  const recordPath = path.join(directory, 'app-duck.json')
  await writeFile(wav, silentWav())
  const players = []
  const bridges = []
  const play = async () => {
    const player = spawn('powershell', ['-NoProfile', '-Command',
      `$p = New-Object System.Media.SoundPlayer '${wav}'; $p.PlayLooping(); Start-Sleep 60`], { stdio: 'ignore', windowsHide: true })
    players.push(player)
    process.env.DICTATION_TRAY_DUCK_ONLY_PIDS = String(player.pid)
    assert.notEqual(await waitForLevel(player.pid, (level) => level !== null), null, 'the player has an audio session')
    return player
  }
  // rootPid 0: the player is a child of this process, and would be left alone.
  const helper = () => {
    const bridge = new AppDuckingHelperBridge({ helperPath: SYSTEM_VOLUME_HELPER, rootPid: 0, recordPath })
    bridges.push(bridge)
    return bridge
  }
  try {
    await run({ play, helper, recordPath })
  } finally {
    bridges.forEach((bridge) => bridge.close())
    await sleep(600)
    players.forEach((player) => player.kill())
    delete process.env.DICTATION_TRAY_DUCK_ONLY_PIDS
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

async function kill(bridge) {
  const child = bridge.child
  const gone = new Promise((resolve) => child.once('exit', resolve))
  child.kill('SIGKILL')
  await gone
}

test('a new helper puts back what a killed one left lowered', { skip }, async () => {
  await withPlayer(async ({ play, helper, recordPath }) => {
    const player = await play()
    const own = levelOf(player.pid)

    const ducked = helper()
    await ducked.duck(0.3)
    await kill(ducked)
    assert.ok(levelOf(player.pid) < own, 'left lowered by the kill')
    helper().recover()
    assert.equal(await waitForLevel(player.pid, (level) => level === own), own)

    // Killed while the volume is still moving.
    const moving = helper()
    await moving.restore()
    moving.start()
    await sleep(500)
    moving.duck(0.1).catch(() => {})
    await waitForLevel(player.pid, (level) => level < own)
    await kill(moving)
    helper().recover()
    assert.equal(await waitForLevel(player.pid, (level) => level === own), own)
    await sleep(100)
    assert.equal(existsSync(recordPath), false)
  })
})

test('an app reopened after the kill gets its volume back', { skip }, async () => {
  await withPlayer(async ({ play, helper }) => {
    const player = await play()
    const own = levelOf(player.pid)
    const ducked = helper()
    await ducked.duck(0.3)
    await kill(ducked)
    const closed = new Promise((resolve) => player.once('exit', resolve))
    player.kill()
    await closed

    helper().recover()
    await sleep(500)
    const again = await play()
    assert.equal(await waitForLevel(again.pid, (level) => level === own), own)
  })
})

test('a helper killed during a dictation is repaired when it ends', { skip }, async () => {
  await withPlayer(async ({ play, helper }) => {
    const player = await play()
    const own = levelOf(player.pid)
    const bridge = helper()
    const duck = new AppDuckCoordinator({ bridge })
    await duck.acquire('local', 0.3)
    await kill(bridge)
    assert.ok(levelOf(player.pid) < own)
    await duck.release('local')
    assert.equal(levelOf(player.pid), own)
  })
})
