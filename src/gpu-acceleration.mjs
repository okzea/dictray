// Installs the NVIDIA CUDA 12 libraries CTranslate2 needs for GPU transcription.
//
// Release packages leave them out: cuBLAS and cuDNN are a 1.3 GB download, over
// the GitHub release asset limit and useless without an NVIDIA GPU. They are
// installed on demand with the bundled Python's pip into a per-user folder,
// outside the app folder, so the download survives unzipping a newer release.
// scripts/dictray_cuda.py finds them there; keep cudaLibraryRoot() in sync with
// its default_library_root().

import { spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

// CTranslate2 4.x links against the CUDA 12 runtime and cuDNN 9.
export const CUDA_PACKAGES = ['nvidia-cublas-cu12', 'nvidia-cudnn-cu12>=9,<10']
export const CUDA_DOWNLOAD_SIZE_LABEL = '~1.3 GB'
export const CUDA_LIBRARY_ROOT_ENV = 'DICTRAY_CUDA_LIBRARY_ROOT'

// The daemon's gpuUnavailableKind for libraries that failed to load
// (dictray_cuda.MISSING_LIBRARIES). Only this kind is fixed by installing them.
export const GPU_UNAVAILABLE_MISSING_LIBRARIES = 'missing-libraries'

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

/**
 * The library directories inside a root: nvidia/<package>/lib on Linux. The
 * Linux loader reads LD_LIBRARY_PATH only at process start, so the tray has to
 * put these in the daemon's environment; the daemon cannot add them itself.
 */
export function cudaLibraryDirs(root = cudaLibraryRoot(), platform = process.platform) {
  if (!root) {
    return []
  }
  const subdir = platform === 'win32' ? 'bin' : 'lib'
  const nvidiaRoot = path.join(root, 'nvidia')
  try {
    return readdirSync(nvidiaRoot)
      .sort()
      .map((entry) => path.join(nvidiaRoot, entry, subdir))
      .filter((dir) => existsSync(dir))
  } catch {
    return []
  }
}

export function gpuInstallCanHelp(kind) {
  return String(kind || '').trim() === GPU_UNAVAILABLE_MISSING_LIBRARIES
}

function looksLikePath(value) {
  return path.isAbsolute(value) || /[\\/]/.test(value)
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Antivirus scanners briefly lock freshly written DLLs on Windows, so a rename
// right after pip finishes can fail with EPERM/EBUSY and succeed a moment later.
async function renameWithRetry(fs, from, to, attempts = 5, delayMs = 400) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fs.rename(from, to)
      return
    } catch (error) {
      if (attempt >= attempts || !['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) {
        throw error
      }
      await sleep(delayMs)
    }
  }
}

/**
 * Replaces `root` with `staging` without ever leaving `root` half-deleted: the
 * old root is moved aside, the new one renamed in, and the old one deleted only
 * after that succeeded. On failure the old root is put back. The caller must
 * have stopped every process that loads DLLs from `root` first.
 */
export async function swapInLibraryRoot(staging, root, { fs = fsPromises, retryDelayMs = 400 } = {}) {
  const previous = `${root}.previous`
  await fs.rm(previous, { recursive: true, force: true })

  let movedAside = false
  if (existsSync(root)) {
    await renameWithRetry(fs, root, previous, 5, retryDelayMs)
    movedAside = true
  }

  try {
    await renameWithRetry(fs, staging, root, 5, retryDelayMs)
  } catch (error) {
    if (movedAside) {
      await renameWithRetry(fs, previous, root, 5, retryDelayMs).catch(() => null)
    }
    throw error
  }

  if (movedAside) {
    // Best effort: a leftover .previous is harmless and removed next time.
    await fs.rm(previous, { recursive: true, force: true }).catch(() => null)
  }
}

/**
 * Downloads the CUDA libraries into a staging folder next to `root`, then
 * calls `beforeSwap` (which must stop the speech daemon, since it holds the
 * DLLs in `root` open) and swaps the staging folder in.
 */
export async function installCudaLibraries({ pythonBin, root = cudaLibraryRoot(), onOutput, beforeSwap } = {}) {
  const python = String(pythonBin || '').trim()
  if (!python) {
    return { ok: false, error: 'No Python runtime is configured for Speech to Text.' }
  }
  // A bare command such as "python" is resolved through PATH by spawn.
  if (looksLikePath(python) && !existsSync(python)) {
    return { ok: false, error: `The Speech to Text Python runtime was not found at ${python}.` }
  }
  if (!root) {
    return { ok: false, error: 'GPU acceleration is not supported on this platform.' }
  }

  const staging = `${root}.partial`
  await fsPromises.rm(staging, { recursive: true, force: true })
  await fsPromises.mkdir(path.dirname(root), { recursive: true })

  const result = await runPip(python, [
    'install',
    '--no-input',
    '--no-warn-script-location',
    '--target', staging,
    ...CUDA_PACKAGES
  ], { onOutput })
  if (!result.ok) {
    await fsPromises.rm(staging, { recursive: true, force: true }).catch(() => null)
    const lastLine = String(result.output || '').trim().split(/\r?\n/).filter(Boolean).pop() || 'pip install failed'
    return { ok: false, error: lastLine }
  }

  try {
    await beforeSwap?.()
    await swapInLibraryRoot(staging, root)
  } catch (error) {
    await fsPromises.rm(staging, { recursive: true, force: true }).catch(() => null)
    return { ok: false, error: `Could not move the CUDA libraries into ${root}: ${error?.message || error}` }
  }
  return { ok: true, root }
}
