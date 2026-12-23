import assert from 'node:assert/strict'
import { test } from 'node:test'

import { buildDictationSteps, renderTimingTimeline } from '../src/timing-timeline.mjs'

const turn = {
  marks: { stop: 1000, submit: 1010, stt: 1012, focus: 1170, insert: 1172 },
  sttMs: 156,
  sttDetail: { normalize: 12, transcribe: 140 },
  rewriteMs: 0,
  focusMs: 2,
  insertMs: 34,
  insertDetail: {
    enter: 0,
    helperDetail: { windowResolve: 0, elementResolve: 0, action: { focus: 0, clipboardSet: 16, paste: 7, clipboardRestore: 0 } }
  },
  totalMs: 196
}

test('timeline counts from the end of the recording and leaves out steps that did not run', () => {
  const { steps, totalMs } = buildDictationSteps(turn)
  assert.equal(totalMs, 206)
  assert.deepEqual(steps.map((step) => [step.label, step.startMs, step.ms]), [
    ['get the recording', 0, 10],
    ['speech to text', 12, 156],
    ['prepare audio', 12, 12],
    ['model', 24, 140],
    ['transfer', 164, 4],
    ['check window', 170, 2],
    ['insert', 172, 34],
    ['set clipboard', 172, 16],
    ['paste', 188, 7],
    ['other', 195, 11]
  ])
})

test('timeline falls back to the audio hand-over when the stop time is unknown', () => {
  const { steps, totalMs } = buildDictationSteps({ ...turn, marks: { ...turn.marks, stop: undefined }, sttDetail: null, insertDetail: null })
  assert.equal(totalMs, 196)
  assert.deepEqual(steps.map((step) => step.label), ['speech to text', 'check window', 'insert'])
})

test('timeline renders aligned bars inside the axis, with colour only when asked', () => {
  const data = { ...buildDictationSteps(turn), recordingMs: 10221, method: 'paste_text', note: 'hello' }
  const plain = renderTimingTimeline(data, { columns: 100 })
  assert.ok(!plain.includes('\u001b'))
  const [header, axis, ...rows] = plain.split('\n')
  assert.match(header, /10\.2 s dictation, done in 206 ms \(paste_text\)/)
  assert.ok(axis.endsWith('206 ms'))
  assert.equal(rows.at(-1), '  note: hello')
  for (const row of rows.slice(0, -1)) {
    assert.ok(row.length <= axis.length, row)
    assert.match(row, /[█▌▐]/)
  }
  const colored = renderTimingTimeline(data, { color: true, columns: 100 })
  assert.equal(colored.replace(/\u001b\[\d+m/g, ''), plain)
})

test('timeline names a wait for the target window', () => {
  const { steps } = buildDictationSteps({ ...turn, marks: { ...turn.marks, context: 1169 }, contextMs: 460 })
  const step = steps.find(({ label }) => label === 'wait for window info')
  assert.deepEqual([step.startMs, step.ms], [169, 460])
})

test('timeline survives an empty turn', () => {
  assert.match(renderTimingTimeline(buildDictationSteps({ marks: { submit: 5 } })), /done in 1 ms/)
})
