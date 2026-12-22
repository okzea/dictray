import { access, chmod, cp, mkdir, open as openFile, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ensureBundledSttRuntime } from './stt-runtime-bootstrap.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const rootDir = path.resolve(__dirname, '..')
const distRoot = path.join(rootDir, 'dist')
const buildRoot = path.join(rootDir, 'build', 'macos')
const appName = 'DicTray'
const bundleIdentifier = 'com.okzea.dictray'
const archName = process.arch === 'arm64' ? 'arm64' : 'x64'
const packageName = `${appName}-macos-${archName}`
// A stable identity keeps the designated requirement independent of the
// cdhash, so macOS keeps the Accessibility (TCC) grant across rebuilds.
// Unset means ad-hoc ('-'), which macOS treats as a new app on every build.
const signingIdentity = String(process.env.DICTRAY_MACOS_SIGN_IDENTITY || '').trim() || '-'
const isAdHocSigning = signingIdentity === '-'
// Developer ID builds get the hardened runtime and a secure timestamp, which
// notarization requires. Credentials never live in this repo: the identity
// comes from the keychain, notarization from a notarytool keychain profile.
const isDeveloperIdSigning = /^Developer ID Application:/.test(signingIdentity)
  || process.env.DICTRAY_MACOS_HARDENED_RUNTIME === '1'
const notaryProfile = String(process.env.DICTRAY_MACOS_NOTARY_PROFILE || '').trim()
const entitlementsPath = path.join(rootDir, 'scripts', 'macos-dictray.entitlements')
// LSMinimumSystemVersion, and the deployment target every Swift binary is
// built for: swiftc otherwise targets the toolchain's own macOS, and
// LaunchServices refuses a main executable newer than the running system.
const macosMinimumVersion = '13.0'
const swiftTarget = `${archName === 'arm64' ? 'arm64' : 'x86_64'}-apple-macos${macosMinimumVersion}`

const appCoreEntries = [
  { source: path.join(rootDir, 'src'), destination: 'src' },
  { source: path.join(rootDir, 'tray'), destination: 'tray' },
  { source: path.join(rootDir, 'assets'), destination: 'assets' },
  { source: path.join(rootDir, 'scripts'), destination: 'scripts' },
  { source: path.join(rootDir, 'package.json'), destination: 'package.json' },
  { source: path.join(rootDir, 'dictation-tray.config.json'), destination: 'dictation-tray.config.json' },
  { source: path.join(rootDir, 'README.md'), destination: 'README.md' }
]

function log(message) {
  console.log(`[macos-package] ${message}`)
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd || rootDir,
      stdio: options.stdio || 'inherit',
      env: options.env || process.env,
      windowsHide: false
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

function runCapture(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd || rootDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: options.env || process.env,
      windowsHide: false
    })

    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk || '')
    })
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk || '')
    })
    child.on('error', reject)
    child.on('exit', (code) => {
      if (code === 0) {
        resolve({ stdout, stderr })
        return
      }
      reject(new Error(stderr.trim() || stdout.trim() || `${command} ${args.join(' ')} exited with code ${code ?? 1}`))
    })
  })
}

function hasCommand(command) {
  const result = spawnSync('which', [command], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore']
  })
  return result.status === 0
}

function resolveCommand(command) {
  const result = spawnSync('which', [command], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore']
  })
  if (result.status !== 0) {
    return ''
  }
  return String(result.stdout || '').split(/\r?\n/, 1)[0].trim()
}

async function pathExists(filePath) {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

function parseArgs(argv = process.argv.slice(2)) {
  return {
    help: argv.includes('--help') || argv.includes('-h'),
    dirOnly: argv.includes('--dir'),
    dmg: argv.includes('--dmg') || argv.includes('--archive'),
    skipStt: argv.includes('--skip-stt')
  }
}

function printHelp() {
  console.log([
    'Usage: node scripts/build-macos-dmg.mjs [--dir|--dmg] [--skip-stt]',
    '',
    'Builds dist/DicTray-macos-<arch>/DicTray.app and, by default, a compressed DMG.',
    '',
    'ffmpeg source resolution order:',
    '  DICTATION_TRAY_BUNDLE_FFMPEG',
    '  DICTATION_TRAY_CAPTURE_FFMPEG_BIN',
    '  STT_FFMPEG_BIN',
    '  ffmpeg on PATH',
    '',
    'The builder vendors ffmpeg and non-system dylibs under Contents/Resources/runtime/ffmpeg.',
    '',
    'Code signing:',
    '  DICTRAY_MACOS_SIGN_IDENTITY  codesign identity (certificate name or SHA-1).',
    '                               Unset = ad-hoc, which loses the Accessibility grant on every rebuild.',
    '                               A "Developer ID Application: ..." identity also turns on the hardened',
    '                               runtime and a secure timestamp, and signs every bundled binary.',
    '  DICTRAY_MACOS_NOTARY_PROFILE notarytool keychain profile (xcrun notarytool store-credentials).',
    '                               Set with a Developer ID identity to notarize and staple the DMG.'
  ].join('\n'))
}

async function readPackageVersion() {
  const payload = JSON.parse(await readFile(path.join(rootDir, 'package.json'), 'utf8'))
  return String(payload?.version || '0.1.0').trim() || '0.1.0'
}

function plist(version) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>${appName}</string>
  <key>CFBundleExecutable</key>
  <string>dictray</string>
  <key>CFBundleIdentifier</key>
  <string>${bundleIdentifier}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${appName}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${version}</string>
  <key>CFBundleVersion</key>
  <string>${version}</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>LSMinimumSystemVersion</key>
  <string>${macosMinimumVersion}</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSAppleEventsUsageDescription</key>
  <string>DicTray uses System Events to paste dictation into the focused app.</string>
  <key>NSMicrophoneUsageDescription</key>
  <string>DicTray records microphone audio for local speech-to-text dictation.</string>
  <key>NSAudioCaptureUsageDescription</key>
  <string>DicTray uses system audio to transcribe the other side of your calls and to lower other apps while you dictate, on this Mac.</string>
  <key>NSLocalNetworkUsageDescription</key>
  <string>DicTray uses your local network to pair nearby devices for LAN-only ducking.</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
`
}

function helperPlist({
  executable,
  identifier,
  displayName = appName,
  version = '0.1.0'
}) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>${displayName}</string>
  <key>CFBundleExecutable</key>
  <string>${executable}</string>
  <key>CFBundleIdentifier</key>
  <string>${identifier}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${displayName}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${version}</string>
  <key>CFBundleVersion</key>
  <string>${version}</string>
</dict>
</plist>
`
}

function launcherScript() {
  return `#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${'${BASH_SOURCE[0]}'}")" && pwd)"
CONTENTS_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
RESOURCES_DIR="$CONTENTS_DIR/Resources"
RUNTIME_DIR="$RESOURCES_DIR/runtime"
NODE_BIN="$RUNTIME_DIR/node/bin/node"
FFMPEG_BIN="$RUNTIME_DIR/ffmpeg/bin/ffmpeg"
APP_CORE="$RUNTIME_DIR/app-core"

export DICTATION_TRAY_PACKAGED=1
export DICTATION_TRAY_RESOURCES_DIR="$RESOURCES_DIR"
export DICTATION_TRAY_BUNDLED_RUNTIME_DIR="$RUNTIME_DIR"
export DICTATION_TRAY_FFMPEG_BIN="$FFMPEG_BIN"
export DICTATION_TRAY_CAPTURE_FFMPEG_BIN="$FFMPEG_BIN"
export STT_FFMPEG_BIN="$FFMPEG_BIN"
export PYTHONDONTWRITEBYTECODE=1
export PATH="$RUNTIME_DIR/ffmpeg/bin:$RUNTIME_DIR/node/bin:$PATH"

exec -a "${appName}" "$NODE_BIN" "$APP_CORE/tray/main.mjs" "$@"
`
}

async function stageAppCore(appCoreDir) {
  await mkdir(appCoreDir, { recursive: true })
  for (const entry of appCoreEntries) {
    await cp(entry.source, path.join(appCoreDir, entry.destination), {
      recursive: true,
      force: true,
      dereference: true
    })
  }
}

function resolveNodeSource() {
  const explicit = String(process.env.DICTATION_TRAY_NODE_BIN || '').trim()
  if (explicit) {
    return path.resolve(explicit)
  }
  return path.resolve(process.execPath)
}

async function stageNodeRuntime(runtimeDir) {
  const sourceNode = resolveNodeSource()
  const nodeRoot = path.join(runtimeDir, 'node')
  const nodeBinDir = path.join(runtimeDir, 'node', 'bin')
  const nodeLibDir = path.join(runtimeDir, 'node', 'lib')
  const targetNode = path.join(nodeBinDir, 'node')
  const copied = new Map()

  log(`Bundling Node runtime from ${sourceNode}.`)
  await mkdir(nodeBinDir, { recursive: true })
  await mkdir(nodeLibDir, { recursive: true })
  await cp(sourceNode, targetNode, { force: true, dereference: true })
  await chmod(targetNode, 0o755)

  const deps = parseOtoolDependencies((await runCapture('otool', ['-L', targetNode])).stdout)
  for (const dep of deps) {
    if (isSystemDylib(dep)) {
      continue
    }
    const depSource = resolveDependencyPath(dep, path.dirname(sourceNode), path.dirname(sourceNode))
    if (!depSource || !await pathExists(depSource)) {
      log(`Skipping unresolved Node dependency ${dep}.`)
      continue
    }
    const stagedDep = await stageDylibDependency({
      sourcePath: depSource,
      libDir: nodeLibDir,
      executableDir: path.dirname(sourceNode),
      copied
    })
    await changeInstallName(targetNode, dep, `@executable_path/../lib/${path.basename(stagedDep)}`)
  }

  log(`Signing bundled Node (${signingLabel()}).`)
  for (const libraryPath of [...copied.values()].sort((a, b) => a.localeCompare(b))) {
    await signBinary(libraryPath)
  }
  await signBinary(targetNode, { identifier: `${bundleIdentifier}.node` })

  await writeFile(path.join(runtimeDir, 'node', 'manifest.json'), `${JSON.stringify({
    stagedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    executable: 'bin/node',
    source: sourceNode,
    bundledLibraries: [...copied.values()].map((filePath) => path.basename(filePath)).sort()
  }, null, 2)}\n`, 'utf8')
}

function resolveFfmpegSource() {
  const explicit = [
    process.env.DICTATION_TRAY_BUNDLE_FFMPEG,
    process.env.DICTATION_TRAY_CAPTURE_FFMPEG_BIN,
    process.env.STT_FFMPEG_BIN
  ].map((value) => String(value || '').trim()).find(Boolean)
  if (explicit) {
    return path.resolve(explicit)
  }
  return resolveCommand('ffmpeg')
}

function parseOtoolDependencies(output = '') {
  const deps = []
  for (const line of String(output || '').split(/\r?\n/).slice(1)) {
    const match = line.match(/^\s+(.+?)\s+\(/)
    if (match?.[1]) {
      deps.push(match[1].trim())
    }
  }
  return deps
}

function isSystemDylib(dep) {
  return dep.startsWith('/usr/lib/')
    || dep.startsWith('/System/Library/')
}

function resolveDependencyPath(dep, loaderDir, executableDir) {
  if (path.isAbsolute(dep)) {
    return dep
  }
  if (dep.startsWith('@loader_path/')) {
    return path.resolve(loaderDir, dep.slice('@loader_path/'.length))
  }
  if (dep.startsWith('@executable_path/')) {
    return path.resolve(executableDir, dep.slice('@executable_path/'.length))
  }
  if (dep.startsWith('@rpath/')) {
    const suffix = dep.slice('@rpath/'.length)
    const candidates = [
      path.join(loaderDir, suffix),
      path.join(loaderDir, '..', 'lib', suffix),
      path.join(loaderDir, '..', 'libexec', 'lib', suffix),
      path.join(executableDir, suffix),
      path.join(executableDir, '..', 'lib', suffix),
      path.join(executableDir, '..', 'libexec', 'lib', suffix),
      path.join('/opt/homebrew/lib', suffix),
      path.join('/usr/local/lib', suffix)
    ]
    return candidates.find((candidate) => spawnSync('test', ['-f', candidate]).status === 0) || ''
  }
  return ''
}

async function changeInstallName(binaryPath, oldName, newName) {
  await run('install_name_tool', ['-change', oldName, newName, binaryPath], { stdio: 'ignore' })
}

function signingLabel() {
  return isAdHocSigning ? 'ad-hoc' : `identity "${signingIdentity}"`
}

function codesignArgs(targetPath, { identifier, entitlements = false } = {}) {
  const args = ['--force', '--sign', signingIdentity]
  if (isDeveloperIdSigning) {
    args.push('--options', 'runtime', '--timestamp')
    if (entitlements) {
      args.push('--entitlements', entitlementsPath)
    }
  } else if (!isAdHocSigning) {
    // No secure timestamp: a self-signed identity cannot get one, and it is
    // only needed for notarization (Developer ID builds).
    args.push('--timestamp=none')
  }
  if (identifier) {
    args.push('--identifier', identifier)
  }
  args.push(targetPath)
  return args
}

async function signBinary(binaryPath, options = {}) {
  if (!hasCommand('codesign')) {
    throw new Error('codesign is required to re-sign bundled macOS binaries after load-path rewrites.')
  }
  await run('codesign', codesignArgs(binaryPath, options), { stdio: isAdHocSigning ? 'ignore' : 'inherit' })
}

const MACHO_MAGICS = new Set(['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', 'bebafeca'])

async function isMachO(filePath) {
  const handle = await openFile(filePath, 'r').catch(() => null)
  if (!handle) {
    return false
  }
  try {
    const buffer = Buffer.alloc(4)
    const { bytesRead } = await handle.read(buffer, 0, 4, 0)
    return bytesRead === 4 && MACHO_MAGICS.has(buffer.toString('hex'))
  } finally {
    await handle.close()
  }
}

async function listMachOFiles(directory) {
  const found = []
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name)
    if (entry.isSymbolicLink()) {
      continue
    }
    if (entry.isDirectory()) {
      found.push(...await listMachOFiles(fullPath))
    } else if (entry.isFile() && await isMachO(fullPath)) {
      found.push(fullPath)
    }
  }
  return found
}

// Notarization rejects any Mach-O in the bundle that lacks a Developer ID
// signature with the hardened runtime: Python, its extension modules, the
// speech model libraries, ffmpeg and its dylibs.
async function signNestedBinaries(appPath) {
  const runtimeDir = path.join(appPath, 'Contents', 'Resources', 'runtime')
  const binaries = await listMachOFiles(runtimeDir)
  log(`Signing ${binaries.length} bundled binaries for the hardened runtime.`)
  for (const binaryPath of binaries) {
    await signBinary(binaryPath, { entitlements: true })
  }
}

function versionParts(value) {
  return String(value || '').split('.').map((part) => Number(part) || 0)
}

function versionAbove(left, right) {
  const a = versionParts(left)
  const b = versionParts(right)
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    if ((a[index] || 0) !== (b[index] || 0)) {
      return (a[index] || 0) > (b[index] || 0)
    }
  }
  return false
}

// Fails the build when any bundled binary needs a newer macOS than the app
// declares: such an app installs fine and then refuses to open.
async function assertDeploymentTargets(appPath) {
  if (!hasCommand('vtool')) {
    log('vtool not found: skipping the deployment target check.')
    return
  }
  // Our own binaries must match; vendored ones (ffmpeg, Python wheels) come
  // as built upstream, so they only warn.
  const ownBinaries = new Set([
    path.join(appPath, 'Contents', 'MacOS', 'dictray'),
    ...['DicTray', 'macos-hotkey-hook', 'macos-menu-bar', 'macos-onboarding', 'macos-voice-overlay', 'macos-ui-automation']
      .map((name) => path.join(appPath, 'Contents', 'Resources', 'runtime', 'app-core', 'scripts', name))
  ])
  const offenders = []
  const vendored = []
  for (const binaryPath of await listMachOFiles(path.join(appPath, 'Contents'))) {
    const { stdout } = await runCapture('vtool', ['-show-build', binaryPath]).catch(() => ({ stdout: '' }))
    for (const match of String(stdout).matchAll(/minos\s+([\d.]+)/g)) {
      if (versionAbove(match[1], macosMinimumVersion)) {
        const entry = `${path.relative(appPath, binaryPath)} (minos ${match[1]})`
        if (ownBinaries.has(binaryPath)) {
          offenders.push(entry)
        } else {
          vendored.push(entry)
        }
      }
    }
  }
  if (vendored.length) {
    log(`Vendored binaries need a newer macOS than ${macosMinimumVersion}: ${vendored.slice(0, 5).join(', ')}${vendored.length > 5 ? ` and ${vendored.length - 5} more` : ''}.`)
  }
  if (offenders.length) {
    throw new Error(`These binaries need a newer macOS than ${macosMinimumVersion}: ${offenders.join(', ')}`)
  }
  log(`Deployment targets checked: nothing above macOS ${macosMinimumVersion}.`)
}

async function notarizeAndStaple(dmgPath) {
  if (!notaryProfile) {
    log('DICTRAY_MACOS_NOTARY_PROFILE is unset: the DMG is signed but not notarized.')
    return
  }
  if (!isDeveloperIdSigning) {
    throw new Error('Notarization needs a "Developer ID Application" signing identity.')
  }
  log('Submitting the DMG for notarization (this can take a few minutes).')
  await run('xcrun', ['notarytool', 'submit', dmgPath, '--keychain-profile', notaryProfile, '--wait'])
  await run('xcrun', ['stapler', 'staple', dmgPath])
  await run('xcrun', ['stapler', 'validate', dmgPath])
}

async function assertSigningIdentity() {
  if (isAdHocSigning) {
    log('DICTRAY_MACOS_SIGN_IDENTITY is unset: signing ad-hoc. macOS will drop the Accessibility grant on every rebuild.')
    return
  }
  if (!hasCommand('codesign') || !hasCommand('security')) {
    throw new Error('codesign and security are required to sign with DICTRAY_MACOS_SIGN_IDENTITY.')
  }
  // Without -v: a self-signed certificate is listed as untrusted but still signs.
  const { stdout } = await runCapture('security', ['find-identity', '-p', 'codesigning'])
  if (!stdout.includes(signingIdentity)) {
    throw new Error(`Code-signing identity "${signingIdentity}" not found in the keychain (security find-identity -p codesigning).`)
  }
  log(`Signing with ${signingLabel()}.`)
}

async function verifyDesignatedRequirement(targetPath) {
  const { stdout, stderr } = await runCapture('codesign', ['-d', '-r-', targetPath])
  const requirement = `${stdout}\n${stderr}`.split(/\r?\n/).find((line) => line.includes('designated =>')) || ''
  log(`${path.basename(targetPath)}: ${requirement.trim() || 'no designated requirement found'}`)
  if (!isAdHocSigning && (!requirement || requirement.includes('cdhash'))) {
    throw new Error(`${targetPath} still has a cdhash-based designated requirement; the Accessibility grant would not survive a rebuild.`)
  }
}

async function stageDylibDependency({
  sourcePath,
  libDir,
  executableDir,
  copied
}) {
  const resolvedSource = path.resolve(sourcePath)
  const existing = copied.get(resolvedSource)
  if (existing) {
    return existing
  }

  const targetPath = path.join(libDir, path.basename(resolvedSource))
  copied.set(resolvedSource, targetPath)
  await mkdir(libDir, { recursive: true })
  await cp(resolvedSource, targetPath, { force: true, dereference: true })
  await chmod(targetPath, 0o755).catch(() => null)

  const installId = `@loader_path/${path.basename(targetPath)}`
  await run('install_name_tool', ['-id', installId, targetPath], { stdio: 'ignore' }).catch(() => null)

  const deps = parseOtoolDependencies((await runCapture('otool', ['-L', targetPath])).stdout)
  for (const dep of deps) {
    if (isSystemDylib(dep)) {
      continue
    }
    const depSource = resolveDependencyPath(dep, path.dirname(resolvedSource), executableDir)
    if (!depSource || !await pathExists(depSource)) {
      log(`Skipping unresolved dylib dependency ${dep} from ${path.basename(targetPath)}.`)
      continue
    }
    const stagedDep = await stageDylibDependency({
      sourcePath: depSource,
      libDir,
      executableDir,
      copied
    })
    await changeInstallName(targetPath, dep, `@loader_path/${path.basename(stagedDep)}`)
  }

  return targetPath
}

async function signFfmpegRuntime(targetFfmpeg, copiedLibraries) {
  log(`Signing bundled ffmpeg (${signingLabel()}).`)
  const libraries = [...copiedLibraries].sort((a, b) => a.localeCompare(b))
  for (const libraryPath of libraries) {
    await signBinary(libraryPath)
  }
  await signBinary(targetFfmpeg)
}

async function validateFfmpegRuntime(targetFfmpeg) {
  const { stdout, stderr } = await runCapture(targetFfmpeg, ['-version'])
  const output = `${stdout}\n${stderr}`
  if (!output.includes('ffmpeg version')) {
    throw new Error(`Bundled ffmpeg did not report its version: ${targetFfmpeg}`)
  }
}

async function stageFfmpegRuntime(runtimeDir) {
  const sourceFfmpeg = resolveFfmpegSource()
  if (!sourceFfmpeg || !await pathExists(sourceFfmpeg)) {
    throw new Error(
      [
        'ffmpeg is required to build the macOS DMG because the app vendors it into the bundle.',
        'Install it with `brew install ffmpeg`, or set DICTATION_TRAY_BUNDLE_FFMPEG to an ffmpeg binary.'
      ].join(' ')
    )
  }
  if (!hasCommand('otool') || !hasCommand('install_name_tool')) {
    throw new Error('macOS packaging needs otool and install_name_tool from Xcode Command Line Tools.')
  }

  const ffmpegRoot = path.join(runtimeDir, 'ffmpeg')
  const binDir = path.join(ffmpegRoot, 'bin')
  const libDir = path.join(ffmpegRoot, 'lib')
  const targetFfmpeg = path.join(binDir, 'ffmpeg')
  const copied = new Map()

  log(`Bundling ffmpeg from ${sourceFfmpeg}.`)
  await mkdir(binDir, { recursive: true })
  await mkdir(libDir, { recursive: true })
  await cp(sourceFfmpeg, targetFfmpeg, { force: true, dereference: true })
  await chmod(targetFfmpeg, 0o755)

  const deps = parseOtoolDependencies((await runCapture('otool', ['-L', targetFfmpeg])).stdout)
  for (const dep of deps) {
    if (isSystemDylib(dep)) {
      continue
    }
    const depSource = resolveDependencyPath(dep, path.dirname(sourceFfmpeg), binDir)
    if (!depSource || !await pathExists(depSource)) {
      log(`Skipping unresolved ffmpeg dependency ${dep}.`)
      continue
    }
    const stagedDep = await stageDylibDependency({
      sourcePath: depSource,
      libDir,
      executableDir: binDir,
      copied
    })
    await changeInstallName(targetFfmpeg, dep, `@executable_path/../lib/${path.basename(stagedDep)}`)
  }

  await signFfmpegRuntime(targetFfmpeg, copied.values())
  await validateFfmpegRuntime(targetFfmpeg)

  await writeFile(path.join(ffmpegRoot, 'manifest.json'), `${JSON.stringify({
    stagedAt: new Date().toISOString(),
    executable: 'bin/ffmpeg',
    source: sourceFfmpeg,
    bundledLibraries: [...copied.values()].map((filePath) => path.basename(filePath)).sort()
  }, null, 2)}\n`, 'utf8')
}

async function compileSwiftHelpers(appCoreDir, version) {
  if (!hasCommand('swiftc')) {
    throw new Error('macOS packaging needs swiftc from Xcode Command Line Tools.')
  }

  const scriptsDir = path.join(appCoreDir, 'scripts')
  const helperPlistDir = path.join(buildRoot, 'helper-plists')
  await mkdir(helperPlistDir, { recursive: true })
  const helpers = [
    {
      source: path.join(rootDir, 'scripts', 'macos-hotkey-hook.swift'),
      output: path.join(scriptsDir, 'DicTray'),
      plist: {
        executable: 'DicTray',
        identifier: `${bundleIdentifier}.accessibility-helper`,
        displayName: appName
      }
    },
    {
      source: path.join(rootDir, 'scripts', 'macos-menu-bar.swift'),
      output: path.join(scriptsDir, 'macos-menu-bar')
    },
    {
      source: path.join(rootDir, 'scripts', 'macos-onboarding.swift'),
      output: path.join(scriptsDir, 'macos-onboarding')
    },
    {
      source: path.join(rootDir, 'scripts', 'macos-voice-overlay.swift'),
      output: path.join(scriptsDir, 'macos-voice-overlay')
    },
    {
      source: path.join(rootDir, 'scripts', 'macos-ui-automation.swift'),
      output: path.join(scriptsDir, 'macos-ui-automation')
    },
    {
      source: path.join(rootDir, 'scripts', 'macos-system-audio-tap.swift'),
      output: path.join(scriptsDir, 'macos-system-audio-tap')
    },
    {
      source: path.join(rootDir, 'scripts', 'macos-app-ducking.swift'),
      output: path.join(scriptsDir, 'macos-app-ducking')
    },
    {
      source: path.join(rootDir, 'scripts', 'macos-call-panel.swift'),
      output: path.join(scriptsDir, 'macos-call-panel')
    }
  ]

  for (const helper of helpers) {
    log(`Compiling ${path.basename(helper.output)}.`)
    const args = [helper.source, '-O', '-target', swiftTarget, '-o', helper.output]
    if (helper.plist) {
      const plistPath = path.join(helperPlistDir, `${path.basename(helper.output)}.plist`)
      await writeFile(plistPath, helperPlist({
        ...helper.plist,
        version
      }), 'utf8')
      args.push(
        '-Xlinker',
        '-sectcreate',
        '-Xlinker',
        '__TEXT',
        '-Xlinker',
        '__info_plist',
        '-Xlinker',
        plistPath
      )
    }
    await run('swiftc', args)
    await chmod(helper.output, 0o755)
  }
}

async function stageSttRuntime(runtimeDir, { skipStt = false } = {}) {
  if (skipStt) {
    log('Skipping bundled STT runtime because --skip-stt was provided.')
    return
  }

  await ensureBundledSttRuntime({
    rootDir,
    outputRoot: runtimeDir,
    logger: log,
    env: {
      ...process.env,
      STT_FFMPEG_BIN: path.join(runtimeDir, 'ffmpeg', 'bin', 'ffmpeg')
    }
  })
}

// AppIcon.icns from assets/app-icon.png, so Finder, the Dock and the
// privacy lists in System Settings show DicTray's icon, not a generic one.
async function writeAppIcon(appPath) {
  if (!hasCommand('sips') || !hasCommand('iconutil')) {
    log('sips or iconutil not found: the app will have no icon.')
    return
  }
  const source = path.join(rootDir, 'assets', 'app-icon.png')
  const iconset = path.join(buildRoot, 'AppIcon.iconset')
  await rm(iconset, { recursive: true, force: true })
  await mkdir(iconset, { recursive: true })
  for (const size of [16, 32, 128, 256, 512]) {
    for (const scale of [1, 2]) {
      const pixels = String(size * scale)
      const name = scale === 1 ? `icon_${size}x${size}.png` : `icon_${size}x${size}@2x.png`
      await run('sips', ['-z', pixels, pixels, source, '--out', path.join(iconset, name)], { stdio: 'ignore' })
    }
  }
  await run('iconutil', ['-c', 'icns', iconset, '-o', path.join(appPath, 'Contents', 'Resources', 'AppIcon.icns')])
}

async function writeLauncher(appPath, version) {
  const contentsDir = path.join(appPath, 'Contents')
  const macosDir = path.join(contentsDir, 'MacOS')
  await mkdir(macosDir, { recursive: true })
  await writeFile(path.join(contentsDir, 'Info.plist'), plist(version), 'utf8')
  await mkdir(path.join(contentsDir, 'Resources'), { recursive: true })
  await writeAppIcon(appPath)
  const launcherPath = path.join(macosDir, 'dictray')
  if (hasCommand('swiftc')) {
    // A native parent keeps DicTray.app the responsible process, so privacy
    // prompts and System Settings show "DicTray" instead of "node".
    log('Compiling the native launcher.')
    await run('swiftc', [path.join(rootDir, 'scripts', 'macos-launcher.swift'), '-O', '-target', swiftTarget, '-o', launcherPath])
  } else {
    log('swiftc not found: using the shell launcher; permissions will be listed under "node".')
    await writeFile(launcherPath, launcherScript(), 'utf8')
  }
  await chmod(launcherPath, 0o755)
}

async function stageAppBundle(outputDir, version, args) {
  const appPath = path.join(outputDir, `${appName}.app`)
  const resourcesDir = path.join(appPath, 'Contents', 'Resources')
  const runtimeDir = path.join(resourcesDir, 'runtime')
  const appCoreDir = path.join(runtimeDir, 'app-core')

  await rm(outputDir, { recursive: true, force: true })
  await mkdir(resourcesDir, { recursive: true })
  await writeLauncher(appPath, version)

  log('Copying app core.')
  await stageAppCore(appCoreDir)
  await compileSwiftHelpers(appCoreDir, version)
  await stageNodeRuntime(runtimeDir)
  await stageFfmpegRuntime(runtimeDir)
  await stageSttRuntime(runtimeDir, args)

  await writeFile(path.join(outputDir, 'manifest.json'), `${JSON.stringify({
    version,
    builtAt: new Date().toISOString(),
    platform: 'darwin',
    arch: process.arch,
    app: `${appName}.app`,
    includes: {
      node: true,
      ffmpeg: true,
      sttRuntime: !args.skipStt,
      swiftHelpers: true
    }
  }, null, 2)}\n`, 'utf8')

  return appPath
}

async function maybeCodesign(appPath) {
  if (!hasCommand('codesign')) {
    return
  }

  const scriptsDir = path.join(appPath, 'Contents', 'Resources', 'runtime', 'app-core', 'scripts')
  const accessibilityHelper = path.join(scriptsDir, 'DicTray')
  // Fixed identifiers: the designated requirement is "identifier X and
  // certificate ...", so X must not change between builds either.
  const executableCandidates = [
    { path: path.join(appPath, 'Contents', 'Resources', 'runtime', 'node', 'bin', 'node'), identifier: `${bundleIdentifier}.node` },
    { path: accessibilityHelper, identifier: `${bundleIdentifier}.accessibility-helper` },
    { path: path.join(scriptsDir, 'macos-hotkey-hook'), identifier: `${bundleIdentifier}.hotkey-hook` },
    { path: path.join(scriptsDir, 'macos-menu-bar'), identifier: `${bundleIdentifier}.menu-bar` },
    { path: path.join(scriptsDir, 'macos-onboarding'), identifier: `${bundleIdentifier}.onboarding` },
    { path: path.join(scriptsDir, 'macos-voice-overlay'), identifier: `${bundleIdentifier}.voice-overlay` },
    { path: path.join(scriptsDir, 'macos-ui-automation'), identifier: `${bundleIdentifier}.ui-automation` }
  ]

  if (isDeveloperIdSigning) {
    await signNestedBinaries(appPath)
  }

  log(`Signing app executables (${signingLabel()}).`)
  for (const entry of executableCandidates) {
    if (!await pathExists(entry.path)) {
      continue
    }
    await signBinary(entry.path, { identifier: entry.identifier, entitlements: true }).catch((error) => {
      // A stable identity is the whole point: fail rather than ship a build
      // that would silently lose the Accessibility grant.
      if (!isAdHocSigning) {
        throw error
      }
      log(`Ad-hoc codesign skipped for ${path.basename(entry.path)}: ${error?.message || error}`)
    })
  }

  // The bundle last: its signature seals everything signed above, and covers
  // the Contents/MacOS/dictray launcher as the main executable.
  log(`Signing ${appName}.app (${signingLabel()}).`)
  await signBinary(appPath, { identifier: bundleIdentifier, entitlements: true }).catch((error) => {
    if (!isAdHocSigning) {
      throw error
    }
    log(`Ad-hoc codesign skipped for ${appName}.app: ${error?.message || error}`)
  })

  if (!isAdHocSigning) {
    await run('codesign', ['--verify', '--verbose=2', appPath])
  }
  for (const target of [appPath, accessibilityHelper]) {
    if (await pathExists(target)) {
      await verifyDesignatedRequirement(target).catch((error) => {
        if (!isAdHocSigning) {
          throw error
        }
      })
    }
  }
}

async function createDmg(outputDir, version) {
  if (!hasCommand('hdiutil')) {
    throw new Error('hdiutil is required to create a DMG.')
  }

  const dmgRoot = path.join(buildRoot, 'dmg-root')
  const rawDmgPath = path.join(buildRoot, `${packageName}-${version}.raw.dmg`)
  const dmgPath = path.join(distRoot, `${packageName}-${version}.dmg`)
  await rm(dmgRoot, { recursive: true, force: true })
  await mkdir(dmgRoot, { recursive: true })
  await cp(path.join(outputDir, `${appName}.app`), path.join(dmgRoot, `${appName}.app`), {
    recursive: true,
    force: true,
    dereference: true
  })
  await symlink('/Applications', path.join(dmgRoot, 'Applications')).catch(() => null)
  await rm(rawDmgPath, { force: true })
  await rm(dmgPath, { force: true })

  log(`Creating raw image ${rawDmgPath}.`)
  await run('hdiutil', [
    'makehybrid',
    '-hfs',
    '-hfs-volume-name',
    appName,
    '-o',
    rawDmgPath,
    dmgRoot
  ])

  log(`Compressing ${dmgPath}.`)
  await run('hdiutil', [
    'convert',
    rawDmgPath,
    '-format',
    'UDZO',
    '-o',
    dmgPath
  ])
  await rm(rawDmgPath, { force: true })
  return dmgPath
}

async function main() {
  if (process.platform !== 'darwin') {
    throw new Error('macOS DMG packaging is only supported on macOS hosts.')
  }

  const args = parseArgs()
  if (args.help) {
    printHelp()
    return
  }

  await assertSigningIdentity()
  const version = await readPackageVersion()
  const outputDir = path.join(distRoot, packageName)
  await mkdir(distRoot, { recursive: true })
  await rm(buildRoot, { recursive: true, force: true })

  const appPath = await stageAppBundle(outputDir, version, args)
  await assertDeploymentTargets(appPath)
  await maybeCodesign(appPath)

  if (!args.dirOnly || args.dmg) {
    const dmgPath = await createDmg(outputDir, version)
    if (!isAdHocSigning) {
      await signBinary(dmgPath)
    }
    if (isDeveloperIdSigning) {
      await notarizeAndStaple(dmgPath)
    }
    log(`DMG ready at ${dmgPath}.`)
  }

  log(`macOS app bundle ready at ${appPath}.`)
}

main().catch((error) => {
  console.error(`[macos-package] ${error?.message || error}`)
  process.exitCode = 1
})
