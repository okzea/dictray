import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const project = path.join(path.dirname(fileURLToPath(import.meta.url)), 'windows-video-pause')
const hasDotnet = process.platform === 'win32' && spawnSync('dotnet', ['--version'], { stdio: 'ignore' }).status === 0

// The rules live in the Windows helper, which has to restore on its own when
// DicTray dies, so they are tested there with fake players.
test('the Windows helper pauses the right videos and records what it lowers', { skip: !hasDotnet }, () => {
  const result = spawnSync('dotnet', ['run', '--project', project, '-c', 'Release'], { encoding: 'utf8' })
  assert.match(result.stdout, /^ok /m, result.stderr || result.stdout)
  assert.equal(result.status, 0, result.stdout + result.stderr)
})
