import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { createDiagnosticsLog } from '../src/diagnostics-log.mjs'

test('diagnostics log appends lines in call order and keeps earlier content', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dictray-log-'))
  const file = path.join(dir, 'nested', 'debug.log')
  const first = createDiagnosticsLog(file)
  await first.append({ n: 0 })
  await first.close()

  const log = createDiagnosticsLog(file)
  await Promise.all([1, 2, 3].map((n) => log.append({ n })))
  // Readable while the handle is still open.
  const lines = (await readFile(file, 'utf8')).trim().split('\n').map((line) => JSON.parse(line).n)
  assert.deepEqual(lines, [0, 1, 2, 3])
  await log.close()
  await rm(dir, { recursive: true, force: true })
})

test('diagnostics log swallows failures', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dictray-log-'))
  const blocker = path.join(dir, 'file')
  await writeFile(blocker, 'x')
  const log = createDiagnosticsLog(path.join(blocker, 'debug.log'))
  await log.append({ n: 1 })
  await log.append({ n: 2 })
  await log.close()
  await rm(dir, { recursive: true, force: true })
})
