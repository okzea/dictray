// Builds a portable Windows package: unzip anywhere and run DicTray.cmd.
//
//   node scripts/build-windows-package.mjs --dir       stage dist/DicTray-windows-x64
//   node scripts/build-windows-package.mjs --archive   also produce the .zip
//   ... --with-cuda   ship cuBLAS/cuDNN inside the package (see below)
//
// The CUDA libraries are left out by default. They are roughly 1.3 GB, which
// pushes the zip past the 2 GB GitHub release asset limit, and they are useless
// on machines without an NVIDIA GPU. On an NVIDIA machine the tray reports the
// GPU as unavailable and offers "Enable GPU Acceleration", which downloads them
// into a per-user folder (src/gpu-acceleration.mjs). --with-cuda is for builds
// handed out another way, to a GPU machine with no internet access.

import { existsSync } from 'node:fs'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { CUDA_PACKAGES } from '../src/gpu-acceleration.mjs'
import { powershellArgs, powershellEnv } from '../src/script-process.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const distRoot = path.join(rootDir, 'dist')
const bundleRuntimeScript = path.join(rootDir, 'scripts', 'prepare-bundled-runtime.mjs')
const bundledRuntimeRoot = path.join(rootDir, 'build', 'bundled-runtime')
const packageName = 'DicTray-windows-x64'

// Installed on demand, or by --with-cuda.
const EXCLUDED_RUNTIME_DIRS = new Set(['nvidia'])

const HELPER_PROJECTS = [
  { dir: 'windows-hotkey-hook', csproj: 'WindowsHotkeyHook.csproj' },
  { dir: 'windows-ui-automation', csproj: 'WindowsUiAutomation.csproj' },
  { dir: 'windows-system-volume', csproj: 'WindowsSystemVolume.csproj' },
  { dir: 'windows-native-capture', csproj: 'WindowsNativeCapture.csproj' },
  { dir: 'windows-tray-host', csproj: 'WindowsTrayHost.csproj' },
  { dir: 'windows-voice-overlay', csproj: 'WindowsVoiceOverlay.csproj' },
  { dir: 'windows-onboarding', csproj: 'WindowsOnboarding.csproj' },
  { dir: 'windows-control-pipe', csproj: 'WindowsControlPipe.csproj' }
]

function log(message) {
  console.log(`[windows-package] ${message}`)
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd || rootDir,
      stdio: options.stdio || 'inherit',
      env: options.env || process.env,
      windowsHide: true
    })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code === 0) {
        resolve()
        return
      }
      reject(new Error(`${command} ${args.join(' ')} exited with code ${code ?? 1}`))
    })
  })
}

function parseArgs(argv = process.argv.slice(2)) {
  return {
    archive: argv.includes('--archive'),
    dirOnly: argv.includes('--dir'),
    withCuda: argv.includes('--with-cuda'),
    skipRuntime: argv.includes('--skip-runtime')
  }
}

async function readPackageVersion() {
  const payload = JSON.parse(await readFile(path.join(rootDir, 'package.json'), 'utf8'))
  return String(payload?.version || '0.1.0').trim() || '0.1.0'
}

// A .cmd rather than a shortcut: it needs no COM, survives being moved with the
// folder, and keeps the package a plain unzip-and-run directory.
function launcherScript() {
  return [
    '@echo off',
    'setlocal',
    'set "DICTRAY_HOME=%~dp0"',
    'set "DICTATION_TRAY_PACKAGED=1"',
    'set "DICTATION_TRAY_BUNDLED_RUNTIME_DIR=%DICTRAY_HOME%resources\\runtime"',
    'start "" /b "%DICTRAY_HOME%resources\\node\\node.exe" "%DICTRAY_HOME%resources\\app\\scripts\\run-tray.mjs" %*',
    'endlocal'
  ].join('\r\n') + '\r\n'
}

async function copyRuntimeWithoutCuda(source, destination) {
  await cp(source, destination, {
    recursive: true,
    force: true,
    dereference: true,
    filter: (entry) => {
      const segments = path.relative(source, entry).split(path.sep)
      return !segments.some((segment) => EXCLUDED_RUNTIME_DIRS.has(segment))
    }
  })
}

async function installCudaIntoPackage(resourcesDir) {
  const pythonBin = path.join(resourcesDir, 'runtime', 'stt', 'python', 'python.exe')
  log(`Installing ${CUDA_PACKAGES.join(', ')} into the packaged runtime (--with-cuda).`)
  await run(pythonBin, ['-m', 'pip', 'install', '--no-input', '--disable-pip-version-check', ...CUDA_PACKAGES])
}

async function stagePackage(outputDir, version, { skipRuntime = false, withCuda = false } = {}) {
  const resourcesDir = path.join(outputDir, 'resources')
  const appDir = path.join(resourcesDir, 'app')

  await rm(outputDir, { recursive: true, force: true })
  await mkdir(appDir, { recursive: true })

  if (skipRuntime) {
    log('Reusing the existing bundled runtime (--skip-runtime).')
    // The package runs the helpers published into the runtime, not the dotnet
    // build output below, so a runtime prepared before a helper was added would
    // ship without it.
    const missing = HELPER_PROJECTS.filter((project) => !existsSync(
      path.join(bundledRuntimeRoot, 'helpers', project.dir, project.csproj.replace(/\.csproj$/, '.exe'))
    ))
    if (missing.length) {
      throw new Error(`The bundled runtime lacks ${missing.map((project) => project.dir).join(', ')}. Run without --skip-runtime to rebuild it.`)
    }
  } else {
    log('Preparing bundled runtime.')
    await run(process.execPath, [bundleRuntimeScript])
  }

  log('Building Windows helpers.')
  for (const project of HELPER_PROJECTS) {
    await run('dotnet', ['build', path.join('scripts', project.dir, project.csproj), '-c', 'Release', '--nologo', '-v', 'q'])
  }

  log('Copying application sources.')
  for (const entry of ['src', 'tray', 'assets', 'package.json', 'dictation-tray.config.json']) {
    await cp(path.join(rootDir, entry), path.join(appDir, entry), { recursive: true, force: true, dereference: true })
  }
  await mkdir(path.join(appDir, 'scripts'), { recursive: true })
  for (const entry of ['run-tray.mjs', 'start.mjs', 'setup-gpu-acceleration.mjs', 'stt-runtime-bootstrap.mjs']) {
    await cp(path.join(rootDir, 'scripts', entry), path.join(appDir, 'scripts', entry), { force: true, dereference: true })
  }

  log('Copying bundled runtime (excluding CUDA libraries).')
  await copyRuntimeWithoutCuda(bundledRuntimeRoot, path.join(resourcesDir, 'runtime'))
  if (withCuda) {
    await installCudaIntoPackage(resourcesDir)
  }

  log('Copying Node runtime.')
  await mkdir(path.join(resourcesDir, 'node'), { recursive: true })
  await cp(process.execPath, path.join(resourcesDir, 'node', 'node.exe'), { force: true, dereference: true })

  await writeFile(path.join(outputDir, 'DicTray.cmd'), launcherScript(), 'utf8')
  await writeFile(path.join(outputDir, 'manifest.json'), `${JSON.stringify({
    version,
    builtAt: new Date().toISOString(),
    platform: 'win32',
    launcher: 'DicTray.cmd',
    resourcesDir: 'resources',
    gpuSupport: withCuda
      ? 'CUDA libraries bundled'
      : 'NVIDIA GPU: tray menu > Speech to Text Device > Enable GPU Acceleration, or run resources\\node\\node.exe resources\\app\\scripts\\setup-gpu-acceleration.mjs'
  }, null, 2)}
`, 'utf8')
}

async function createArchive(outputDir) {
  const archivePath = path.join(distRoot, `${packageName}.zip`)
  await rm(archivePath, { force: true })
  log(`Creating ${archivePath}.`)
  // Compress-Archive is present on every supported Windows host, so the build
  // needs no third-party archiver.
  const script = 'Compress-Archive -Path $env:DICTRAY_PACKAGE_DIR -DestinationPath $env:DICTRAY_PACKAGE_ZIP -CompressionLevel Optimal'
  await run('powershell.exe', powershellArgs(script), {
    env: powershellEnv({ DICTRAY_PACKAGE_DIR: outputDir, DICTRAY_PACKAGE_ZIP: archivePath })
  })
}

async function main() {
  if (process.platform !== 'win32') {
    throw new Error('Windows packaging is only supported on Windows hosts.')
  }

  const args = parseArgs()
  const version = await readPackageVersion()
  const outputDir = path.join(distRoot, packageName)
  await mkdir(distRoot, { recursive: true })
  await stagePackage(outputDir, version, { skipRuntime: args.skipRuntime, withCuda: args.withCuda })

  if (!args.dirOnly || args.archive) {
    await createArchive(outputDir)
  }

  log(`Windows package ready at ${outputDir}.`)
}

main().catch((error) => {
  console.error(`[windows-package] ${error?.message || error}`)
  process.exitCode = 1
})
