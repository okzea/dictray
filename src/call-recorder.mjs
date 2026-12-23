// Call notes: records the microphone ("Me") and what the Mac plays ("Them")
// as two tracks of fixed-length WAV segments, transcribes each segment as soon
// as it closes, and writes a timestamped Markdown transcript when the call ends.
//
// Segments keep the transcript ready seconds after hang-up and bound what a
// crash can lose. Both tracks start together and segment on audio time, so
// segment N of each track covers the same span of the call.

import { spawn as nodeSpawn } from 'node:child_process'
import { appendFile, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import readline from 'node:readline'

export const CALL_SEGMENT_SECONDS = 30
// With call plugins, lines must reach them within seconds, not half a minute.
// Shorter segments give the speech-to-text less context, so 10 s is a floor
// for now; cutting at pauses would allow less (see docs/call-plugins.md).
export const CALL_LIVE_SEGMENT_SECONDS = 10
const MIN_SEGMENT_SECONDS = 5
const MAX_SEGMENT_SECONDS = 120

// `segmentSeconds` from the settings: a whole number of seconds within
// bounds, or 0 for the default.
export function normalizeCallSegmentSeconds(value) {
  const seconds = Math.round(Number(value))
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return 0
  }
  return Math.min(MAX_SEGMENT_SECONDS, Math.max(MIN_SEGMENT_SECONDS, seconds))
}
// Segments quieter than this (about -50 dBFS) are skipped: Whisper invents
// text ("Thank you.") on near-silence.
export const CALL_MIN_SPEECH_RMS = 0.003
const STOP_TIMEOUT_MS = 10000
// A recorder can run for a whole call and pick up nothing: wrong device, a
// missing permission (macOS then delivers silence), a call taken on another
// device. A side never heard is reported sooner than one that went quiet,
// which may just be listening.
export const CALL_NEVER_HEARD_WARNING_MS = 2 * 60 * 1000
export const CALL_WENT_QUIET_WARNING_MS = 5 * 60 * 1000
const SILENCE_CHECK_INTERVAL_MS = 10000
// Speech stays clear at this rate, at about 20 MB per hour and track.
const KEPT_AUDIO_BITRATE = '48k'
// A Me line is the speakers' echo when this share of its words appears in
// Them's text from the same or a neighbouring segment.
export const CALL_ECHO_WORD_SHARE = 0.8
// Shorter lines ("yes", "okay") are kept: too short to tell echo from reply.
const CALL_ECHO_MIN_WORDS = 3
const MIC_SAMPLE_RATE = 16000
const SEGMENT_FILE_PATTERN = /-(\d{6})\.wav$/

export const CALL_TRACKS = [
  { id: 'me', label: 'Me' },
  { id: 'them', label: 'Them' }
]

const TRACK_SOURCES = { me: 'your mic', them: 'the other side' }

// "your mic", "the other side" or both, for messages.
export function describeCallTracks(tracks) {
  return tracks.map((track) => TRACK_SOURCES[track] || track).join(' or ')
}

export function segmentIndexFromPath(filePath) {
  const match = SEGMENT_FILE_PATTERN.exec(String(filePath || ''))
  return match ? Number(match[1]) : -1
}

// RMS of a 16-bit PCM WAV, normalized to 0..1. Walks the RIFF chunks because
// ffmpeg writes a LIST chunk before `data`.
export function wavRms(buffer) {
  if (!buffer || buffer.length < 12 || buffer.toString('ascii', 0, 4) !== 'RIFF') {
    return 0
  }
  let offset = 12
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    const start = offset + 8
    if (id === 'data') {
      const end = Math.min(buffer.length, start + size)
      const samples = Math.floor((end - start) / 2)
      if (samples === 0) {
        return 0
      }
      let sum = 0
      for (let i = 0; i < samples; i += 1) {
        const value = buffer.readInt16LE(start + i * 2) / 32768
        sum += value * value
      }
      return Math.sqrt(sum / samples)
    }
    offset = start + size + (size % 2)
  }
  return 0
}

export function formatCallClock(totalSeconds) {
  const seconds = Math.max(0, Math.floor(Number(totalSeconds) || 0))
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const rest = seconds % 60
  const mmss = `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
  return hours > 0 ? `${hours}:${mmss}` : mmss
}

function trackOrder(trackId) {
  const index = CALL_TRACKS.findIndex((track) => track.id === trackId)
  return index < 0 ? CALL_TRACKS.length : index
}

function trackLabel(trackId) {
  return CALL_TRACKS.find((track) => track.id === trackId)?.label || trackId
}

function words(text) {
  return String(text || '').toLowerCase().match(/[\p{L}\p{N}']+/gu) || []
}

// Without headphones the microphone also hears the other side through the
// speakers, so the same sentence is transcribed on both tracks. Drops Me
// entries made mostly of words Them said around the same time.
export function dropEchoedEntries(entries, { wordShare = CALL_ECHO_WORD_SHARE } = {}) {
  const themWords = new Map()
  for (const entry of entries) {
    if (entry.track === 'them') {
      themWords.set(entry.index, words(entry.text))
    }
  }
  return entries.filter((entry) => {
    if (entry.track !== 'me') {
      return true
    }
    const mine = words(entry.text)
    if (mine.length < CALL_ECHO_MIN_WORDS) {
      return true
    }
    const nearby = new Set([
      ...(themWords.get(entry.index - 1) || []),
      ...(themWords.get(entry.index) || []),
      ...(themWords.get(entry.index + 1) || [])
    ])
    const shared = mine.filter((word) => nearby.has(word)).length
    return shared / mine.length < wordShare
  })
}

// Entries: { track, index, startSeconds, text }. Within one segment the order
// of the two speakers is unknown, so Me comes before Them.
export function buildCallTranscript({ startedAt, durationSeconds, entries }) {
  const started = new Date(startedAt)
  const pad = (value) => String(value).padStart(2, '0')
  const title = `${started.getFullYear()}-${pad(started.getMonth() + 1)}-${pad(started.getDate())} ${pad(started.getHours())}:${pad(started.getMinutes())}`
  const lines = [`# Call notes, ${title}`, '', `Duration: ${formatCallClock(durationSeconds)}`, '']
  const sorted = [...entries]
    .filter((entry) => String(entry?.text || '').trim())
    .sort((a, b) => (a.startSeconds - b.startSeconds) || (trackOrder(a.track) - trackOrder(b.track)))
  if (!sorted.length) {
    lines.push('_Nothing was transcribed._')
  }
  for (const entry of sorted) {
    lines.push(`**[${formatCallClock(entry.startSeconds)}] ${trackLabel(entry.track)}:** ${String(entry.text).trim()}`, '')
  }
  return `${lines.join('\n').trimEnd()}\n`
}

export function micRecorderArgs({ deviceId, sessionDir, segmentSeconds }) {
  return [
    '-hide_banner',
    '-loglevel', 'error',
    '-f', 'avfoundation',
    '-i', `:${String(deviceId || '').trim() || 'default'}`,
    '-vn',
    '-ac', '1',
    '-ar', String(MIC_SAMPLE_RATE),
    '-c:a', 'pcm_s16le',
    '-f', 'segment',
    '-segment_time', String(segmentSeconds),
    '-reset_timestamps', '1',
    // Each closed segment's file name is printed on stdout.
    '-segment_list', 'pipe:1',
    '-segment_list_type', 'flat',
    path.join(sessionDir, 'me-%06d.wav')
  ]
}

export function systemRecorderArgs({ sessionDir, segmentSeconds }) {
  return ['--out-dir', sessionDir, '--segment-seconds', String(segmentSeconds), '--prefix', 'them']
}

export function joinAudioArgs({ listPath, outPath }) {
  return [
    '-hide_banner',
    '-loglevel', 'error',
    '-y',
    '-f', 'concat',
    '-i', listPath,
    '-c:a', 'aac',
    '-b:a', KEPT_AUDIO_BITRATE,
    '-f', 'ipod',
    outPath
  ]
}

function runToExit(spawn, command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr?.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-2000)
    })
    child.once('error', reject)
    child.once('close', (code) => {
      if (code === 0) {
        resolve()
      } else {
        reject(new Error(stderr.trim() || `ffmpeg exited with code ${code}`))
      }
    })
  })
}

// Joins each track's kept segments into me.m4a and them.m4a. The segments are
// deleted only once their joined file is in place, so a failure or a quit
// halfway loses no audio. Returns the files written.
export async function joinCallAudio({ sessionDir, ffmpegBin = 'ffmpeg', spawn = nodeSpawn }) {
  const names = await readdir(sessionDir)
  const written = []
  for (const { id } of CALL_TRACKS) {
    const segments = names.filter((name) => name.startsWith(`${id}-`) && segmentIndexFromPath(name) >= 0).sort()
    if (!segments.length) {
      continue
    }
    const listPath = path.join(sessionDir, `${id}-segments.txt`)
    const partialPath = path.join(sessionDir, `${id}.m4a.partial`)
    const outPath = path.join(sessionDir, `${id}.m4a`)
    try {
      // Bare file names: ffmpeg resolves them from the list's own folder.
      await writeFile(listPath, segments.map((name) => `file '${name}'\n`).join(''), 'utf8')
      await runToExit(spawn, ffmpegBin, joinAudioArgs({ listPath, outPath: partialPath }))
      if (!(await stat(partialPath)).size) {
        throw new Error(`The joined ${id} audio is empty.`)
      }
      await rename(partialPath, outPath)
      written.push(outPath)
      await Promise.all(segments.map((name) => unlink(path.join(sessionDir, name)).catch(() => {})))
    } finally {
      await unlink(listPath).catch(() => {})
      await unlink(partialPath).catch(() => {})
    }
  }
  return written
}

function emptyTrackStats() {
  return { segments: 0, quiet: 0, empty: 0, lines: 0, peakRms: 0 }
}

export function createCallRecorder({
  sessionDir,
  ffmpegBin = 'ffmpeg',
  systemAudioHelper,
  micDeviceId = '',
  segmentSeconds = CALL_SEGMENT_SECONDS,
  minSpeechRms = CALL_MIN_SPEECH_RMS,
  keepAudio = false,
  transcribe,
  onChange = () => {},
  // Called with each transcribed entry as soon as it is saved, for live
  // listeners such as call plugins.
  onEntry = () => {},
  spawn = nodeSpawn,
  now = Date.now,
  silenceCheckIntervalMs = SILENCE_CHECK_INTERVAL_MS
}) {
  const state = {
    phase: 'idle',
    startedAt: 0,
    stoppedAt: 0,
    segmentsQueued: 0,
    segmentsDone: 0,
    errors: [],
    // Tracks whose recorder failed to start or died during the call.
    failedTracks: [],
    // Tracks still recording that have had no speech for too long.
    silentTracks: [],
    // What became of each track's segments, to tell a quiet recording from
    // speech the model returned nothing for.
    trackStats: { me: emptyTrackStats(), them: emptyTrackStats() },
    // The system audio helper's own summary of the call.
    systemAudio: null,
    transcriptPath: ''
  }
  // Each transcribed segment is appended here before its audio is deleted,
  // so a crash or a cut-short quit never loses text already transcribed.
  const progressPath = path.join(sessionDir, 'segments.jsonl')
  const entries = []
  const seenSegments = new Set()
  const processes = new Map()
  const lastHeardAt = new Map()
  let silenceTimer = null
  // Both sides of a call speak the same language most of the time.
  let lastLanguage = ''
  let queue = Promise.resolve()

  function notify() {
    try {
      onChange(snapshot())
    } catch {
      // A listener failure must not stop the recording.
    }
  }

  function snapshot() {
    return {
      ...state,
      errors: [...state.errors],
      failedTracks: [...state.failedTracks],
      silentTracks: [...state.silentTracks],
      trackStats: { me: { ...state.trackStats.me }, them: { ...state.trackStats.them } }
    }
  }

  function recordError(message) {
    state.errors.push(String(message || 'Unknown error'))
    notify()
  }

  function markTrackFailed(track, message) {
    if (!state.failedTracks.includes(track)) {
      state.failedTracks.push(track)
    }
    recordError(message)
  }

  function markHeard(track) {
    lastHeardAt.set(track, now())
    state.silentTracks = state.silentTracks.filter((item) => item !== track)
  }

  function checkSilence() {
    // Audio still waiting for its transcription is not silence.
    if (state.phase !== 'recording' || state.segmentsDone < state.segmentsQueued) {
      return
    }
    const silent = CALL_TRACKS.map((track) => track.id).filter((track) => {
      if (state.failedTracks.includes(track)) {
        return false
      }
      const heardAt = lastHeardAt.get(track)
      return heardAt === undefined
        ? now() - state.startedAt >= CALL_NEVER_HEARD_WARNING_MS
        : now() - heardAt >= CALL_WENT_QUIET_WARNING_MS
    })
    if (silent.join() !== state.silentTracks.join()) {
      state.silentTracks = silent
      notify()
    }
  }

  // A Me entry echoing what Them said is not passed on. Only Them entries
  // already transcribed can be compared, so an echo transcribed before its
  // Them segment still gets through live; the saved transcript drops it.
  function emitEntry(entry) {
    if (entry.track === 'me' && !dropEchoedEntries(entries).includes(entry)) {
      return
    }
    try {
      onEntry({ ...entry })
    } catch {
      // A listener failure must not stop the recording.
    }
  }

  function enqueueSegment(track, filePath) {
    const index = segmentIndexFromPath(filePath)
    const key = `${track}:${index}`
    if (index < 0 || seenSegments.has(key)) {
      return
    }
    seenSegments.add(key)
    state.segmentsQueued += 1
    notify()
    queue = queue.then(() => transcribeSegment(track, index, filePath))
  }

  async function transcribeSegment(track, index, filePath) {
    try {
      const audio = await readFile(filePath)
      const stats = state.trackStats[track]
      const rms = wavRms(audio)
      stats.segments += 1
      stats.peakRms = Math.max(stats.peakRms, rms)
      if (rms < minSpeechRms) {
        stats.quiet += 1
      } else {
        const result = await transcribe(audio, 'audio/wav', { languageHint: lastLanguage })
        const text = String(result?.transcript || '').trim()
        if (text) {
          const entry = { track, index, startSeconds: index * segmentSeconds, text }
          await appendFile(progressPath, `${JSON.stringify(entry)}\n`, 'utf8')
          entries.push(entry)
          stats.lines += 1
          lastLanguage = String(result?.language || '') || lastLanguage
          markHeard(track)
          emitEntry(entry)
        } else {
          stats.empty += 1
        }
      }
      if (!keepAudio) {
        await unlink(filePath).catch(() => {})
      }
    } catch (error) {
      // The segment stays on disk so the audio is not lost.
      recordError(`${trackLabel(track)} segment ${index}: ${error?.message || error}`)
    } finally {
      state.segmentsDone += 1
      notify()
    }
  }

  function startTrack(track, command, args, onLine) {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    const exited = new Promise((resolve) => {
      // `close`, not `exit`: it waits for stdout to drain, so the last
      // segment line is never lost.
      child.once('close', (code, signal) => resolve({ code, signal }))
      child.once('error', (error) => {
        markTrackFailed(track, `${trackLabel(track)} recorder failed to start: ${error?.message || error}`)
        resolve({ code: -1, signal: null })
      })
    })
    // Writing `stop` to a recorder that already died must not throw.
    child.stdin?.on('error', () => {})
    let stderr = ''
    child.stderr?.on('data', (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-2000)
    })
    readline.createInterface({ input: child.stdout }).on('line', onLine)
    exited.then(({ code, signal }) => {
      if (state.phase === 'recording' && !child.stopRequested && !state.failedTracks.includes(track)) {
        markTrackFailed(track, `${trackLabel(track)} recorder stopped unexpectedly (${signal || code}). ${stderr.trim()}`.trim())
      }
    })
    processes.set(track, { child, exited })
  }

  function start() {
    if (state.phase !== 'idle') {
      throw new Error('This call recorder was already started.')
    }
    state.phase = 'recording'
    state.startedAt = now()

    startTrack('me', ffmpegBin, micRecorderArgs({ deviceId: micDeviceId, sessionDir, segmentSeconds }), (line) => {
      const name = String(line || '').trim()
      if (name) {
        enqueueSegment('me', path.join(sessionDir, path.basename(name)))
      }
    })

    startTrack('them', systemAudioHelper, systemRecorderArgs({ sessionDir, segmentSeconds }), (line) => {
      let event = null
      try {
        event = JSON.parse(line)
      } catch {
        return
      }
      if (event?.type === 'segment' && event.path) {
        enqueueSegment('them', String(event.path))
      } else if (event?.type === 'error') {
        markTrackFailed('them', `Them recorder: ${event.message || 'failed'}`)
      } else if (event?.type === 'stopped') {
        const { callbacks, peakRms, silent, seconds } = event
        state.systemAudio = { callbacks, peakRms, silent, seconds }
      }
    })

    silenceTimer = setInterval(checkSilence, silenceCheckIntervalMs)
    silenceTimer.unref?.()

    notify()
    return snapshot()
  }

  async function stopProcess({ child, exited }, stopLine) {
    child.stopRequested = true
    try {
      child.stdin?.write(stopLine)
      child.stdin?.end()
    } catch {
      // Already gone.
    }
    const timer = setTimeout(() => child.kill('SIGTERM'), STOP_TIMEOUT_MS)
    await exited
    clearTimeout(timer)
  }

  async function stop() {
    if (state.phase !== 'recording') {
      throw new Error('No call is being recorded.')
    }
    clearInterval(silenceTimer)
    state.phase = 'finishing'
    state.stoppedAt = now()
    notify()

    // ffmpeg finalizes on `q`; the helper on `stop`. Both report their last
    // segment on the way out.
    await Promise.all([
      processes.has('me') ? stopProcess(processes.get('me'), 'q\n') : null,
      processes.has('them') ? stopProcess(processes.get('them'), 'stop\n') : null
    ])
    await queue

    const kept = dropEchoedEntries(entries)
    const markdown = buildCallTranscript({
      startedAt: state.startedAt,
      durationSeconds: (state.stoppedAt - state.startedAt) / 1000,
      entries: kept
    })
    state.transcriptPath = path.join(sessionDir, 'transcript.md')
    await writeFile(state.transcriptPath, markdown, 'utf8')
    state.phase = 'done'
    notify()
    return { ...snapshot(), markdown, entries: kept }
  }

  return { start, stop, snapshot, keepAudio }
}
