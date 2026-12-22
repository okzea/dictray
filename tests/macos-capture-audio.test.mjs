import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { buildWavFile, waitForFirstAudio } from '../src/macos-capture-audio.mjs'

function fakeRecorder() {
  const recorder = new EventEmitter()
  recorder.stdout = new EventEmitter()
  return recorder
}

test('waits for the first audio bytes, not for the process to start', async () => {
  const recorder = fakeRecorder()
  let clock = 1000
  let opened = false
  const wait = waitForFirstAudio(recorder, { now: () => clock }).then((ms) => {
    opened = true
    return ms
  })

  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(opened, false)
  recorder.stdout.emit('data', Buffer.alloc(0))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(opened, false, 'an empty chunk is not audio')

  clock = 2300
  recorder.stdout.emit('data', Buffer.alloc(320))
  assert.equal(await wait, 1300)
  assert.equal(recorder.stdout.listenerCount('data'), 0)
  assert.equal(recorder.listenerCount('exit'), 0)
})

test('fails when the recorder exits before any audio', async () => {
  const recorder = fakeRecorder()
  const wait = waitForFirstAudio(recorder)
  recorder.emit('exit', 1, null)
  await assert.rejects(wait, /before the microphone opened/)
})

test('fails when the recorder cannot be spawned', async () => {
  const recorder = fakeRecorder()
  const wait = waitForFirstAudio(recorder)
  recorder.emit('error', new Error('spawn ffmpeg ENOENT'))
  await assert.rejects(wait, /ENOENT/)
})

test('fails when the microphone never opens', async () => {
  const recorder = fakeRecorder()
  await assert.rejects(waitForFirstAudio(recorder, { timeoutMs: 20 }), /did not start/)
})

test('wraps raw PCM in a 16-bit mono WAV header', () => {
  const pcm = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0])
  const wav = buildWavFile(pcm, { sampleRate: 16000, channels: 1 })
  assert.equal(wav.length, 44 + pcm.length)
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
  assert.equal(wav.readUInt32LE(4), 36 + pcm.length)
  assert.equal(wav.toString('ascii', 8, 16), 'WAVEfmt ')
  assert.equal(wav.readUInt16LE(20), 1)
  assert.equal(wav.readUInt16LE(22), 1)
  assert.equal(wav.readUInt32LE(24), 16000)
  assert.equal(wav.readUInt32LE(28), 32000)
  assert.equal(wav.readUInt16LE(32), 2)
  assert.equal(wav.readUInt16LE(34), 16)
  assert.equal(wav.toString('ascii', 36, 40), 'data')
  assert.equal(wav.readUInt32LE(40), pcm.length)
  assert.deepEqual(wav.subarray(44), pcm)
})

test('the level meter reports one scaled RMS level per window, across split chunks', async () => {
  const { createPcmLevelMeter } = await import('../src/macos-capture-audio.mjs')
  const levels = []
  const push = createPcmLevelMeter((level) => levels.push(level), { windowSamples: 4 })
  const pcm = Buffer.alloc(16)
  // Window 1: constant amplitude 0.05 -> RMS 0.05 -> level 0.4.
  for (let i = 0; i < 4; i += 1) pcm.writeInt16LE(Math.round(0.05 * 32768), i * 2)
  // Window 2: silence -> level 0.
  push(pcm.subarray(0, 3))
  push(pcm.subarray(3, 11))
  push(pcm.subarray(11))
  assert.equal(levels.length, 2)
  assert.ok(Math.abs(levels[0] - 0.4) < 0.001)
  assert.equal(levels[1], 0)

  const loud = Buffer.alloc(8)
  for (let i = 0; i < 4; i += 1) loud.writeInt16LE(32767, i * 2)
  push(loud)
  assert.equal(levels[2], 1)
})
