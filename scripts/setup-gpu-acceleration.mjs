#!/usr/bin/env node

// Detects the local GPU and installs the CUDA runtime libraries that CTranslate2
// needs for GPU transcription, into the bundled STT Python environment.
//
//   node scripts/setup-gpu-acceleration.mjs           detect, install, verify
//   node scripts/setup-gpu-acceleration.mjs --check    report only, change nothing
//
// Works from a dev checkout and from an unzipped release. Nothing is installed
// system-wide: the libraries land in a per-user folder (see
// src/gpu-acceleration.mjs) that the speech daemon finds on its own, the same
// one the tray's "Enable GPU Acceleration" action installs into.

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { CUDA_LIBRARY_ROOT_ENV, CUDA_PACKAGES, cudaLibraryRoot, installCudaLibraries } from '../src/gpu-acceleration.mjs'
import { resolveBundledSttConfig } from '../src/runtime-paths.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const configPath = path.join(rootDir, 'dictation-tray.config.json')
const speechPreferencesPath = path.join(rootDir, 'local', 'state', 'speech-preferences.json')

const checkOnly = process.argv.includes('--check')

function log(message) {
  console.log(`[gpu-setup] ${message}`)
}

function run(command, args, { capture = false, env = process.env } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: rootDir,
      env,
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'inherit', 'inherit'],
      windowsHide: true
    })
    let stdout = ''
    let stderr = ''
    if (capture) {
      child.stdout.on('data', (chunk) => { stdout += String(chunk) })
      child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    }
    child.on('error', (error) => resolve({ ok: false, code: 1, stdout, stderr: String(error?.message || error) }))
    child.on('exit', (code) => resolve({ ok: code === 0, code: code ?? 1, stdout, stderr }))
  })
}

// In an unzipped release this script lives in resources/app/scripts and the
// runtime in resources/runtime; DicTray.cmd points the tray at it, but a hand
// run of this script does not go through DicTray.cmd.
function resolveSttRuntime() {
  if (!process.env.DICTATION_TRAY_BUNDLED_RUNTIME_DIR) {
    const packagedRuntime = path.resolve(rootDir, '..', 'runtime')
    if (existsSync(path.join(packagedRuntime, 'stt', 'manifest.json'))) {
      process.env.DICTATION_TRAY_BUNDLED_RUNTIME_DIR = packagedRuntime
    }
  }
  const bundled = resolveBundledSttConfig()
  if (!bundled) {
    return null
  }
  return {
    pythonBin: bundled.pythonBin,
    scriptsDir: path.dirname(bundled.daemonScript)
  }
}

async function detectGpu() {
  const result = await run('nvidia-smi', ['--query-gpu=name,driver_version', '--format=csv,noheader'], { capture: true })
  if (!result.ok) {
    return { vendor: 'none' }
  }
  const [name = '', driver = ''] = String(result.stdout || '').trim().split('\n')[0].split(',').map((v) => v.trim())
  return name ? { vendor: 'nvidia', name, driver } : { vendor: 'none' }
}

async function probeCuda(runtime, { runInference = true } = {}) {
  // Same library lookup as the speech daemon: scripts/dictray_cuda.py.
  const script = [
    'import json, sys',
    `sys.path.insert(0, ${JSON.stringify(runtime.scriptsDir)})`,
    'import dictray_cuda',
    '_dirs = dictray_cuda.register_library_dirs()',
    'out = {"cudaDevices": 0, "inference": False, "libraries": bool(_dirs), "error": ""}',
    'try:',
    '    import ctranslate2',
    '    out["cudaDevices"] = ctranslate2.get_cuda_device_count()',
    'except Exception as error:',
    '    out["error"] = str(error)',
    'if out["cudaDevices"] > 0:',
    '    out["error"] = out["error"] or dictray_cuda.probe_runtime_libraries()',
    'if out["cudaDevices"] > 0 and not out["error"] and ' + (runInference ? 'True' : 'False') + ':',
    '    try:',
    '        import numpy as np',
    '        from faster_whisper import WhisperModel',
    '        model = WhisperModel("tiny.en", device="cuda", compute_type="float16")',
    '        list(model.transcribe(np.zeros(16000, dtype="float32"))[0])',
    '        out["inference"] = True',
    '    except Exception as error:',
    '        out["error"] = str(error)',
    'print(json.dumps(out))'
  ].join('\n')

  const child = await run(runtime.pythonBin, ['-c', script], { capture: true, env: probeEnv() })
  const line = String(child.stdout || '').trim().split('\n').filter(Boolean).pop()
  try {
    return JSON.parse(line)
  } catch {
    return { cudaDevices: 0, inference: false, error: String(child.stderr || 'probe failed').trim() }
  }
}

function probeEnv() {
  return { ...process.env, [CUDA_LIBRARY_ROOT_ENV]: process.env[CUDA_LIBRARY_ROOT_ENV] || cudaLibraryRoot() }
}

async function setConfigDevice(device, computeType) {
  let raw
  try {
    raw = await readFile(configPath, 'utf8')
  } catch {
    log('Config file not found; leaving device selection unchanged.')
    return false
  }
  const config = JSON.parse(raw)
  config.stt = config.stt || {}
  config.stt.local = config.stt.local || {}
  if (config.stt.local.device === device && config.stt.local.computeType === computeType) {
    return false
  }
  config.stt.local.device = device
  config.stt.local.computeType = computeType
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
  return true
}

/// A device chosen from the tray menu is persisted separately and reapplied on
/// startup, which would override whatever this script writes to the config. Clear
/// it so the config selection is the one that takes effect.
async function clearStoredDevicePreference() {
  let raw
  try {
    raw = await readFile(speechPreferencesPath, 'utf8')
  } catch {
    return false
  }

  let preferences
  try {
    preferences = JSON.parse(raw)
  } catch {
    return false
  }

  if (!preferences || preferences.sttDevice === undefined || preferences.sttDevice === '') {
    return false
  }

  delete preferences.sttDevice
  await writeFile(speechPreferencesPath, `${JSON.stringify(preferences, null, 2)}
`, 'utf8')
  return true
}

async function main() {
  const runtime = resolveSttRuntime()
  if (!runtime) {
    log('Bundled STT runtime is missing. Run `pnpm start` once to prepare it, then retry.')
    process.exitCode = 1
    return
  }

  log(`Platform: ${process.platform} ${process.arch}`)

  const gpu = await detectGpu()
  if (gpu.vendor !== 'nvidia') {
    // "auto" already resolves to the CPU here; pinning it in the config would
    // outlive a later GPU or driver install.
    log('No NVIDIA GPU detected. GPU acceleration is only supported on NVIDIA hardware; "auto" stays on the CPU.')
    return
  }
  log(`GPU: ${gpu.name} (driver ${gpu.driver})`)

  if (process.platform === 'darwin') {
    log('macOS has no CUDA support; staying on CPU.')
    return
  }

  // Check mode must not download a Whisper model just to answer a question, so it
  // reports on library availability instead of running a real inference.
  let probe = await probeCuda(runtime, { runInference: !checkOnly })
  log(`CUDA devices visible to CTranslate2: ${probe.cudaDevices}`)

  if (checkOnly) {
    // Inference is not exercised in check mode: constructing a model would
    // download one. Report on what is installed instead.
    if (probe.cudaDevices > 0 && probe.libraries) {
      log('CUDA libraries are installed and a device is visible. Nothing to do.')
    } else if (probe.cudaDevices > 0) {
      log('CUDA device visible but the runtime libraries are missing.')
      log(`Would install: ${CUDA_PACKAGES.join(', ')}`)
    } else {
      log(`CTranslate2 reports no CUDA device${probe.error ? `: ${probe.error}` : '.'}`)
    }
    return
  }

  if (probe.inference) {
    log('CUDA inference already works. No install needed.')
  } else {

    const root = cudaLibraryRoot()
    log(`Installing CUDA runtime libraries: ${CUDA_PACKAGES.join(', ')}`)
    log(`Into ${root}. This downloads roughly 1.3 GB and may take a few minutes.`)
    const install = await installCudaLibraries({
      pythonBin: runtime.pythonBin,
      root,
      onOutput: (text) => process.stdout.write(text)
    })
    if (!install.ok) {
      log(`Install failed: ${install.error}`)
      log('Nothing changed: "auto" keeps using the CPU until the libraries are installed.')
      process.exitCode = 1
      return
    }

    probe = await probeCuda(runtime)
    if (!probe.inference) {
      log(`CUDA still unavailable after install: ${probe.error || 'unknown error'}`)
      log('Nothing changed: "auto" keeps using the CPU, and DicTray shows why in its Speech to Text Device menu.')
      process.exitCode = 1
      return
    }
    log('CUDA inference verified.')
  }

  if (await clearStoredDevicePreference()) {
    log('Cleared the stored per-user device preference so the config selection applies.')
  }
  const changed = await setConfigDevice('auto', 'auto')
  log(changed
    ? 'Config set to device "auto" — DicTray will use the GPU.'
    : 'Config already set to device "auto".')
  log('Restart DicTray to pick up the change.')
}

main().catch((error) => {
  log(`Unexpected failure: ${error?.message || error}`)
  process.exitCode = 1
})
