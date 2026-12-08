// Regression checks for the on-demand CUDA library install. Run by scripts/check.mjs.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  GPU_UNAVAILABLE_MISSING_LIBRARIES,
  cudaLibraryDirs,
  gpuInstallCanHelp,
  installCudaLibraries,
  swapInLibraryRoot
} from '../src/gpu-acceleration.mjs'

const checks = []
function check(name, run) {
  checks.push({ name, run })
}

async function scratch() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dictray-gpu-check-'))
  const root = path.join(dir, 'cuda12')
  const staging = `${root}.partial`
  await fs.mkdir(staging, { recursive: true })
  await fs.writeFile(path.join(staging, 'marker'), 'new')
  return { dir, root, staging }
}

async function withOldRoot(root) {
  await fs.mkdir(root, { recursive: true })
  await fs.writeFile(path.join(root, 'marker'), 'old')
}

const read = (root) => fs.readFile(path.join(root, 'marker'), 'utf8')

function failingFs(shouldFail) {
  return {
    ...fs,
    rename: async (from, to) => {
      const error = shouldFail(from, to)
      if (error) {
        throw Object.assign(new Error(`${error} ${from}`), { code: error })
      }
      return fs.rename(from, to)
    }
  }
}

// Only a library that failed to load is fixed by downloading 1.3 GB.
check('only missing libraries offer the install', () => {
  assert.equal(gpuInstallCanHelp(GPU_UNAVAILABLE_MISSING_LIBRARIES), true)
  assert.equal(gpuInstallCanHelp(''), false)
  assert.equal(gpuInstallCanHelp('runtime-fault'), false)
})

check('a first install renames the staging folder into place', async () => {
  const { dir, root, staging } = await scratch()
  await swapInLibraryRoot(staging, root)
  assert.equal(await read(root), 'new')
  assert.equal(existsSync(staging), false)
  await fs.rm(dir, { recursive: true, force: true })
})

check('a reinstall replaces the old root and removes it afterwards', async () => {
  const { dir, root, staging } = await scratch()
  await withOldRoot(root)
  await swapInLibraryRoot(staging, root)
  assert.equal(await read(root), 'new')
  assert.equal(existsSync(`${root}.previous`), false)
  await fs.rm(dir, { recursive: true, force: true })
})

check('a blocked rename puts the old root back untouched', async () => {
  const { dir, root, staging } = await scratch()
  await withOldRoot(root)
  const blocked = failingFs((from) => (from === staging ? 'EPERM' : ''))
  await assert.rejects(swapInLibraryRoot(staging, root, { fs: blocked, retryDelayMs: 1 }), /EPERM/)
  assert.equal(await read(root), 'old')
  assert.equal(existsSync(`${root}.previous`), false)
  await fs.rm(dir, { recursive: true, force: true })
})

check('a root still held open is left in place', async () => {
  const { dir, root, staging } = await scratch()
  await withOldRoot(root)
  const held = failingFs((from) => (from === root ? 'EBUSY' : ''))
  await assert.rejects(swapInLibraryRoot(staging, root, { fs: held, retryDelayMs: 1 }), /EBUSY/)
  assert.equal(await read(root), 'old')
  await fs.rm(dir, { recursive: true, force: true })
})

check('a briefly locked staging folder is retried', async () => {
  const { dir, root, staging } = await scratch()
  let failures = 2
  const flaky = failingFs((from) => (from === staging && failures-- > 0 ? 'EBUSY' : ''))
  await swapInLibraryRoot(staging, root, { fs: flaky, retryDelayMs: 1 })
  assert.equal(await read(root), 'new')
  await fs.rm(dir, { recursive: true, force: true })
})

check('the Linux library directories come from nvidia/*/lib', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dictray-gpu-check-'))
  await fs.mkdir(path.join(dir, 'nvidia', 'cublas', 'lib'), { recursive: true })
  await fs.mkdir(path.join(dir, 'nvidia', 'cudnn', 'lib'), { recursive: true })
  await fs.mkdir(path.join(dir, 'nvidia', 'cudnn', 'bin'), { recursive: true })
  assert.deepEqual(cudaLibraryDirs(dir, 'linux'), [
    path.join(dir, 'nvidia', 'cublas', 'lib'),
    path.join(dir, 'nvidia', 'cudnn', 'lib')
  ])
  assert.deepEqual(cudaLibraryDirs(path.join(dir, 'missing'), 'linux'), [])
  await fs.rm(dir, { recursive: true, force: true })
})

check('a missing Python path is reported, a bare command is not checked as a path', async () => {
  const missing = path.join(os.tmpdir(), 'no-such-dictray-python', 'python.exe')
  const result = await installCudaLibraries({ pythonBin: missing, root: path.join(os.tmpdir(), 'unused') })
  assert.equal(result.ok, false)
  assert.match(result.error, /not found at/)
  const empty = await installCudaLibraries({ pythonBin: '', root: path.join(os.tmpdir(), 'unused') })
  assert.match(empty.error, /No Python runtime/)
})

let failed = 0
for (const { name, run } of checks) {
  try {
    await run()
  } catch (error) {
    failed += 1
    console.error(`[check] FAIL ${name}: ${error?.message || error}`)
  }
}
if (failed) {
  process.exitCode = 1
} else {
  console.log(`[check] GPU acceleration: ${checks.length} checks passed.`)
}
