import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { createLiveTranscription } from '../src/live-transcription.mjs'
import { createAudioChunker } from '../src/macos-capture-audio.mjs'

function recorder(overrides = {}) {
  const sent = []
  const cancelled = []
  const live = createLiveTranscription({
    send: async (id, offset, audio) => {
      await sleep(2)
      sent.push({ id, offset, text: audio.toString() })
    },
    cancel: async (id) => cancelled.push(id),
    ...overrides
  })
  return { live, sent, cancelled }
}

test('sends the recording in order and hands over its id', async () => {
  const { live, sent } = recorder()
  live.push(0, Buffer.from('ab'))
  live.push(2, Buffer.from('cd'))
  live.push(4, Buffer.from('ef'))
  await sleep(40)
  assert.equal(sent.map((part) => part.text).join(''), 'abcdef')
  assert.deepEqual(sent.map((part) => part.offset), [0, 2])
  assert.equal(live.finish(), sent[0].id)
  assert.equal(live.finish(), '')
})

test('a failed send, a gap or a recording that is off gives no id', async () => {
  const failing = recorder({ send: async () => { throw new Error('down') } })
  failing.live.push(0, Buffer.from('ab'))
  await sleep(5)
  failing.live.push(2, Buffer.from('cd'))
  assert.equal(failing.live.finish(), '')

  const gap = recorder()
  gap.live.push(0, Buffer.from('ab'))
  await sleep(10)
  gap.live.push(4, Buffer.from('ef'))
  assert.equal(gap.live.finish(), '')

  const off = recorder({ enabled: () => false })
  off.live.push(0, Buffer.from('ab'))
  await sleep(10)
  assert.equal(off.live.finish(), '')
  assert.equal(off.sent.length, 0)
})

test('cancelling tells the daemon, and the next recording gets its own id', async () => {
  const { live, sent, cancelled } = recorder()
  live.push(0, Buffer.from('ab'))
  await sleep(10)
  live.cancel()
  assert.deepEqual(cancelled, [sent[0].id])
  live.push(2, Buffer.from('late'))
  live.push(0, Buffer.from('new'))
  await sleep(10)
  const id = live.finish()
  assert.ok(id && id !== sent[0].id)
})

test('the macOS recorder hands on whole samples without losing any', () => {
  const chunks = []
  const push = createAudioChunker((offset, audio) => chunks.push([offset, Buffer.from(audio)]), { minBytes: 4 })
  for (const part of ['abc', 'de', 'f', 'ghijk', 'lm']) {
    push(Buffer.from(part))
  }
  let expected = 0
  for (const [offset, audio] of chunks) {
    assert.equal(offset, expected)
    assert.equal(audio.length % 2, 0)
    expected += audio.length
  }
  assert.ok('abcdefghijklm'.startsWith(Buffer.concat(chunks.map(([, audio]) => audio)).toString()))
  assert.ok(expected >= 10)
})
