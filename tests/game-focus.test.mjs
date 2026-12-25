import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const project = path.join(path.dirname(fileURLToPath(import.meta.url)), 'windows-game-focus')
const hasDotnet = process.platform === 'win32' && spawnSync('dotnet', ['--version'], { stdio: 'ignore' }).status === 0

test('the Windows shortcut helper tells games from other apps', { skip: !hasDotnet }, () => {
  const result = spawnSync('dotnet', ['run', '--project', project, '-c', 'Release'], { encoding: 'utf8' })
  assert.match(result.stdout, /^ok /m, result.stderr || result.stdout)
  assert.equal(result.status, 0, result.stdout + result.stderr)
})
