import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createWarmupRetry } from '../src/warmup-retry.mjs'

function setup({ wanted } = {}) {
  const planned = new Map()
  let nextId = 0
  let retries = 0
  const timers = {
    setTimeout(callback, delayMs) {
      planned.set(++nextId, { callback, delayMs })
      return nextId
    },
    clearTimeout: (id) => planned.delete(id)
  }
  const warmup = createWarmupRetry({ retry: () => { retries += 1 }, wanted, delaysMs: [5, 15, 60], timers })
  return {
    warmup,
    delays: () => [...planned.values()].map(({ delayMs }) => delayMs),
    fire() {
      const [[id, { callback }]] = planned
      planned.delete(id)
      callback()
    },
    retries: () => retries
  }
}

test('a failed warmup is retried with growing delays, then at the longest one', () => {
  const { warmup, delays, fire, retries } = setup()
  for (const expected of [5, 15, 60, 60]) {
    warmup.failed()
    assert.deepEqual(delays(), [expected])
    fire()
  }
  assert.equal(retries(), 4)
})

test('success stops the retries and starts over from the shortest delay', () => {
  const { warmup, delays } = setup()
  warmup.failed()
  warmup.failed()
  assert.deepEqual(delays(), [15])
  warmup.succeeded()
  assert.deepEqual(delays(), [])
  warmup.failed()
  assert.deepEqual(delays(), [5])
})

test('a warmup started elsewhere replaces the planned retry', () => {
  const { warmup, delays } = setup()
  warmup.failed()
  warmup.started()
  assert.deepEqual(delays(), [])
})

test('nothing is retried once the warmup is no longer wanted', () => {
  let wanted = true
  const { warmup, delays, fire, retries } = setup({ wanted: () => wanted })
  warmup.failed()
  wanted = false
  fire()
  assert.equal(retries(), 0)
  warmup.failed()
  assert.deepEqual(delays(), [])
})
