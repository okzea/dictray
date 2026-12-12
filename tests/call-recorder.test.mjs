import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import {
  buildCallTranscript,
  createCallRecorder,
  dropEchoedEntries,
  formatCallClock,
  micRecorderArgs,
  normalizeCallSegmentSeconds,
  segmentIndexFromPath,
  wavRms
} from '../src/call-recorder.mjs'

// 16-bit mono WAV with an optional LIST chunk before `data`, as ffmpeg writes.
function wav(samples, { withList = false } = {}) {
  const data = Buffer.alloc(samples.length * 2)
  samples.forEach((value, i) => data.writeInt16LE(value, i * 2))
  const fmt = Buffer.alloc(24)
  fmt.write('fmt ', 0, 'ascii')
  fmt.writeUInt32LE(16, 4)
  fmt.writeUInt16LE(1, 8)
  fmt.writeUInt16LE(1, 10)
  fmt.writeUInt32LE(16000, 12)
  fmt.writeUInt32LE(32000, 16)
  fmt.writeUInt16LE(2, 20)
  fmt.writeUInt16LE(16, 22)
  const list = withList ? Buffer.concat([Buffer.from('LIST', 'ascii'), Buffer.from([3, 0, 0, 0]), Buffer.from('abc\0', 'ascii')]) : Buffer.alloc(0)
  const dataHeader = Buffer.alloc(8)
  dataHeader.write('data', 0, 'ascii')
  dataHeader.writeUInt32LE(data.length, 4)
  const body = Buffer.concat([Buffer.from('WAVE', 'ascii'), fmt, list, dataHeader, data])
  const riff = Buffer.alloc(8)
  riff.write('RIFF', 0, 'ascii')
  riff.writeUInt32LE(body.length, 4)
  return Buffer.concat([riff, body])
}

const LOUD = wav(Array.from({ length: 1600 }, (_, i) => (i % 2 ? 8000 : -8000)))
const SILENT = wav(new Array(1600).fill(0))

test('wavRms reads the data chunk past a LIST chunk', () => {
  const rms = wavRms(wav([16384, -16384, 16384, -16384], { withList: true }))
  assert.ok(Math.abs(rms - 0.5) < 1e-6)
  assert.equal(wavRms(SILENT), 0)
  assert.equal(wavRms(Buffer.from('not a wav')), 0)
  assert.equal(wavRms(null), 0)
})

test('segment index comes from the six-digit suffix', () => {
  assert.equal(segmentIndexFromPath('/tmp/call/me-000012.wav'), 12)
  assert.equal(segmentIndexFromPath('them-000000.wav'), 0)
  assert.equal(segmentIndexFromPath('transcript.md'), -1)
})

test('call clock formats minutes and hours', () => {
  assert.equal(formatCallClock(0), '00:00')
  assert.equal(formatCallClock(95), '01:35')
  assert.equal(formatCallClock(3725), '1:02:05')
})

test('transcript orders by time, then Me before Them, and drops empty text', () => {
  const markdown = buildCallTranscript({
    startedAt: new Date(2026, 11, 10, 9, 5).getTime(),
    durationSeconds: 75,
    entries: [
      { track: 'them', index: 1, startSeconds: 30, text: 'Sounds good.' },
      { track: 'them', index: 0, startSeconds: 0, text: 'Hi there.' },
      { track: 'me', index: 0, startSeconds: 0, text: 'Hello.' },
      { track: 'me', index: 1, startSeconds: 30, text: '   ' }
    ]
  })
  assert.equal(markdown, [
    '# Call notes, 2026-12-10 09:05',
    '',
    'Duration: 01:15',
    '',
    '**[00:00] Me:** Hello.',
    '',
    '**[00:00] Them:** Hi there.',
    '',
    '**[00:30] Them:** Sounds good.',
    ''
  ].join('\n'))
})

test('an empty call still produces a transcript', () => {
  const markdown = buildCallTranscript({ startedAt: Date.now(), durationSeconds: 3, entries: [] })
  assert.match(markdown, /Nothing was transcribed/)
})

test('mic recorder falls back to the default input device', () => {
  const args = micRecorderArgs({ deviceId: '', sessionDir: '/tmp/x', segmentSeconds: 30 })
  assert.equal(args[args.indexOf('-i') + 1], ':default')
  assert.equal(args[args.indexOf('-segment_time') + 1], '30')
  assert.equal(args.at(-1), path.join('/tmp/x', 'me-%06d.wav'))
  const chosen = micRecorderArgs({ deviceId: '2', sessionDir: '/tmp/x', segmentSeconds: 30 })
  assert.equal(chosen[chosen.indexOf('-i') + 1], ':2')
})

// A child process stand-in: the test writes segments and stdout lines the way
// ffmpeg and the Swift helper do, and it exits when told to stop on stdin.
function fakeProcess(onStop) {
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.stdin = new PassThrough()
  child.kill = () => child.emit('close', null, 'SIGTERM')
  child.stdin.on('data', async () => {
    await onStop(child)
    child.stdout.end()
    child.emit('exit', 0, null)
    child.emit('close', 0, null)
  })
  return child
}

async function withSessionDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dictray-call-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('a call records both tracks, skips silence and writes the transcript', async () => {
  await withSessionDir(async (dir) => {
    const transcribed = []
    const live = []
    const spawned = []
    const children = {}
    let clock = 1000
    const recorder = createCallRecorder({
      sessionDir: dir,
      systemAudioHelper: 'tap-helper',
      segmentSeconds: 30,
      now: () => clock,
      onEntry: (entry) => live.push(`${entry.track}:${entry.index}`),
      transcribe: async (audio, contentType) => {
        assert.equal(contentType, 'audio/wav')
        transcribed.push(audio.length)
        return { transcript: `line ${transcribed.length}` }
      },
      spawn: (command, args) => {
        spawned.push(command)
        if (command === 'ffmpeg') {
          return children.me = fakeProcess(async (child) => {
            // ffmpeg reports its last segment as it finalizes.
            await writeFile(path.join(dir, 'me-000001.wav'), SILENT)
            child.stdout.write('me-000001.wav\n')
          })
        }
        assert.deepEqual(args.slice(0, 2), ['--out-dir', dir])
        return children.them = fakeProcess(async (child) => {
          await writeFile(path.join(dir, 'them-000001.wav'), LOUD)
          child.stdout.write(`${JSON.stringify({ type: 'segment', index: 1, path: path.join(dir, 'them-000001.wav') })}\n`)
        })
      }
    })

    recorder.start()
    assert.deepEqual(spawned, ['ffmpeg', 'tap-helper'])
    assert.equal(recorder.snapshot().phase, 'recording')

    // A first segment closes on each track mid-call.
    await writeFile(path.join(dir, 'me-000000.wav'), LOUD)
    await writeFile(path.join(dir, 'them-000000.wav'), LOUD)
    children.me.stdout.write('me-000000.wav\n')
    children.them.stdout.write(`${JSON.stringify({ type: 'level', rms: 0.1 })}\n`)
    children.them.stdout.write(`${JSON.stringify({ type: 'segment', index: 0, path: path.join(dir, 'them-000000.wav') })}\n`)
    // The same segment reported twice is transcribed once.
    children.me.stdout.write('me-000000.wav\n')
    clock += 61000
    const result = await recorder.stop()

    assert.equal(result.phase, 'done')
    assert.equal(result.errors.length, 0)
    // me-000001 is silent: four segments seen, three transcribed.
    assert.equal(result.segmentsQueued, 4)
    assert.equal(result.segmentsDone, 4)
    assert.equal(transcribed.length, 3)
    assert.deepEqual(result.entries.map((entry) => `${entry.track}:${entry.index}`).sort(), ['me:0', 'them:0', 'them:1'])
    // Each entry was passed on live, in the order it was transcribed.
    assert.deepEqual([...live].sort(), ['me:0', 'them:0', 'them:1'])
    assert.match(result.markdown, /\*\*\[00:30\] Them:\*\* line \d/)
    assert.match(result.markdown, /Duration: 01:01/)
    assert.equal(await readFile(result.transcriptPath, 'utf8'), result.markdown)
    // Every transcribed segment was saved before its audio was deleted.
    const saved = (await readFile(path.join(dir, 'segments.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
    assert.equal(saved.length, 3)
    assert.ok(saved.every((entry) => entry.text.startsWith('line ')))
    // Transcribed and skipped segments are deleted once handled.
    assert.equal(existsSync(path.join(dir, 'me-000001.wav')), false)
    assert.equal(existsSync(path.join(dir, 'them-000001.wav')), false)
  })
})

test('Me lines echoing Them nearby are dropped, real replies are kept', () => {
  const entries = [
    { track: 'them', index: 0, startSeconds: 0, text: 'Hi, this is the client.' },
    { track: 'them', index: 1, startSeconds: 30, text: 'Can we ship the new dashboard next week?' },
    // Echo heard through the speakers, split across a segment boundary.
    { track: 'me', index: 0, startSeconds: 0, text: 'Hi. This is the client. Can we' },
    { track: 'me', index: 2, startSeconds: 60, text: 'ship the new dashboard next week?' },
    // A real answer reusing a few of the same words.
    { track: 'me', index: 1, startSeconds: 30, text: 'Next week is tight, I can ship a preview on Monday.' },
    // Too short to judge.
    { track: 'me', index: 1, startSeconds: 30, text: 'Yes.' },
    // Same words, but nowhere near in time.
    { track: 'me', index: 9, startSeconds: 270, text: 'Can we ship the new dashboard next week?' }
  ]
  const kept = dropEchoedEntries(entries).filter((entry) => entry.track === 'me').map((entry) => entry.index)
  assert.deepEqual(kept, [1, 1, 9])
})

test('a recorder that fails or dies is reported while the call goes on', async () => {
  await withSessionDir(async (dir) => {
    const snapshots = []
    const children = {}
    const recorder = createCallRecorder({
      sessionDir: dir,
      systemAudioHelper: 'missing-helper',
      transcribe: async () => ({ transcript: '' }),
      onChange: (state) => snapshots.push(state),
      spawn: (command) => {
        if (command === 'ffmpeg') {
          return children.me = fakeProcess(async () => {})
        }
        // A missing executable: spawn emits `error`, then `close`.
        const child = fakeProcess(async () => {})
        queueMicrotask(() => {
          child.emit('error', new Error('spawn missing-helper ENOENT'))
          child.emit('close', -2, null)
        })
        return child
      }
    })
    recorder.start()
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(recorder.snapshot().failedTracks, ['them'])
    assert.equal(recorder.snapshot().phase, 'recording')
    assert.equal(recorder.snapshot().errors.length, 1)

    // The mic recorder then dies mid-call.
    children.me.emit('close', 1, null)
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(recorder.snapshot().failedTracks, ['them', 'me'])
    assert.ok(snapshots.some((state) => state.failedTracks.length === 2))

    // Stopping a call whose recorders are gone still saves a transcript.
    const result = await recorder.stop()
    assert.equal(result.phase, 'done')
    assert.match(result.markdown, /Nothing was transcribed/)
  })
})

test('segment length from the settings stays within bounds', () => {
  assert.equal(normalizeCallSegmentSeconds(undefined), 0)
  assert.equal(normalizeCallSegmentSeconds('abc'), 0)
  assert.equal(normalizeCallSegmentSeconds(0), 0)
  assert.equal(normalizeCallSegmentSeconds(2), 5)
  assert.equal(normalizeCallSegmentSeconds(12.4), 12)
  assert.equal(normalizeCallSegmentSeconds(900), 120)
})
