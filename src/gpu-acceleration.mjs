// Installs the NVIDIA CUDA 12 libraries CTranslate2 needs for GPU transcription.
//
// Release packages leave them out: cuBLAS and cuDNN are about 1.3 GB, over the
// GitHub release asset limit and useless without an NVIDIA GPU. They are
// installed on demand with the bundled Python's pip into a per-user folder,
// outside the app folder, so the download survives unzipping a newer release.
// scripts/dictray_cuda.py finds them there; keep cudaLibraryRoot() in sync with
// its default_library_root().

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, rename, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

// CTranslate2 4.x links against the CUDA 12 runtime and cuDNN 9.
export const CUDA_PACKAGES = ['nvidia-cublas-cu12', 'nvidia-cudnn-cu12>=9,<10']
export const CUDA_DOWNLOAD_SIZE_LABEL = '~1.3 GB'
export const CUDA_LIBRARY_ROOT_ENV = 'DICTRAY_CUDA_LIBRARY_ROOT'

export function cudaLibraryRoot(env = process.env, platform = process.platform) {
  if (platform === 'win32') {
    const base = String(env.LOCALAPPDATA || '').trim() || path.join(os.homedir(), 'AppData', 'Local')
    return path.join(base, 'DicTray', 'cuda12')
  }
  if (platform === 'darwin') {
    return ''
  }
  const base = String(env.XDG_DATA_HOME || '').trim() || path.join(os.homedir(), '.local', 'share')
  return path.join(base, 'dictray', 'cuda12')
}

export async function cudaLibrariesInstalled(root = cudaLibraryRoot()) {
  if (!root) {
    return false
  }
  try {
    const entries = await readdir(path.join(root, 'nvidia'))
    return entries.includes('cublas') && entries.includes('cudnn')
  } catch {
    return false
  }
}

// Only a missing library can be fixed by installing them; a driver too old
// for CUDA 12, or a fault inside a running context, cannot.
export function gpuReasonIsMissingLibraries(reason) {
  return /cuda libraries|cublas|cudnn/i.test(String(reason || ''))
}

function runPip(pythonBin, args, { onOutput } = {}) {
  return new Promise((resolve) => {
    const child = spawn(pythonBin, ['-m', 'pip', ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, PIP_DISABLE_PIP_VERSION_CHECK: '1', PYTHONUTF8: '1' }
    })
    let tail = ''
    const collect = (chunk) => {
      const text = String(chunk)
      tail = `${tail}${text}`.slice(-4000)
      onOutput?.(text)
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.on('error', (error) => resolve({ ok: false, output: String(error?.message || error) }))
    child.on('exit', (code) => resolve({ ok: code === 0, output: tail }))
  })
}

/**
 * Downloads the CUDA libraries into `root`. Installs into a sibling staging
 * folder first and swaps it in, so an interrupted download never leaves a
 * half-installed root that the daemon would pick up.
 */
export async function installCudaLibraries({ pythonBin, root = cudaLibraryRoot(), onOutput } = {}) {
  if (!pythonBin || !existsSync(pythonBin)) {
    return { ok: false, error: 'The bundled Python runtime was not found.' }
  }
  if (!root) {
    return { ok: false, error: 'GPU acceleration is not supported on this platform.' }
  }

  const staging = `${root}.partial`
  await rm(staging, { recursive: true, force: true })
  await mkdir(path.dirname(root), { recursive: true })

  const result = await runPip(pythonBin, [
    'install',
    '--no-input',
    '--no-warn-script-location',
    '--target', staging,
    ...CUDA_PACKAGES
  ], { onOutput })
  if (!result.ok) {
    await rm(staging, { recursive: true, force: true }).catch(() => null)
    const lastLine = String(result.output || '').trim().split(/\r?\n/).filter(Boolean).pop() || 'pip install failed'
    return { ok: false, error: lastLine }
  }

  try {
    await rm(root, { recursive: true, force: true })
    await rename(staging, root)
  } catch (error) {
    return { ok: false, error: `Could not move the CUDA libraries into ${root}: ${error?.message || error}` }
  }
  return { ok: true, root }
}
