import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { normalizeCaptureBackendId } from './capture-protocol.mjs'
import { projectRoot, resolveBundledSttConfig } from './runtime-paths.mjs'

const DEFAULTS = {
  memory: {
    stateDir: './local/state'
  },
  capture: {
    backend: 'native'
  },
  stt: {
    enabled: true,
    provider: 'local',
    timeoutMs: 120000,
    keepWarmIntervalMs: 900000,
    local: {
      pythonBin: 'python',
      ffmpegBin: 'ffmpeg',
      transcribeScript: './scripts/faster_whisper_cli.py',
      workerScript: './scripts/faster_whisper_worker.py',
      daemonScript: './scripts/faster_whisper_daemon.py',
      model: 'base.en',
      modelDir: '',
      device: 'auto',
      computeType: 'auto',
      // A Whisper language code such as 'fr', a list such as 'en,fr' to detect
      // among per dictation, or empty to detect any language.
      language: 'en',
      // Transcribe long dictations at their pauses while they are spoken.
      liveTranscription: true
    },
    http: {
      baseUrl: 'http://127.0.0.1:4593',
      path: '/transcribe',
      healthPath: '/health',
      timeoutMs: 120000
    }
  },
  rewrite: {
    provider: 'none',
    ollama: {
      baseUrl: 'http://127.0.0.1:11434',
      model: 'qwen3-coder:30b',
      timeoutMs: 45000,
      keepAlive: '30m',
      temperature: 0.1,
      think: 'default'
    }
  },
  dictation: {
    rewriteEnabled: false,
    duckingEnabled: true,
    duckingLevel: 0.3
  },
  nearbyDucking: {
    enabled: false,
    sendEvents: true,
    receiveEvents: true,
    port: 47321,
    sharedSecret: '',
    allowUnsigned: false,
    heartbeatIntervalMs: 3000,
    staleTimeoutMs: 12000
  }
}

function clampTimeout(value, fallback) {
  if (!Number.isFinite(value)) {
    return fallback
  }
  return Math.max(250, Math.floor(value))
}

function clampInterval(value, fallback) {
  if (value === 0 || value === '0') {
    return 0
  }
  if (!Number.isFinite(value)) {
    return fallback
  }
  return Math.max(60000, Math.floor(value))
}

function clampRatio(value, fallback) {
  if (!Number.isFinite(value)) {
    return fallback
  }
  return Math.max(0, Math.min(1, Number(value)))
}

function clampPort(value, fallback) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) {
    return fallback
  }
  return Math.max(1024, Math.min(65535, Math.floor(numeric)))
}

function clampNearbyInterval(value, fallback, minimum = 1000) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) {
    return fallback
  }
  return Math.max(minimum, Math.floor(numeric))
}

function normalizeUrl(value, fallback) {
  return String(value || fallback).replace(/\/+$/, '')
}

function resolvePathLike(rootDir, value) {
  const text = String(value || '').trim()
  if (!text) {
    return ''
  }
  if (path.isAbsolute(text)) {
    return text
  }
  if (text.startsWith('.') || text.includes('/') || text.includes('\\')) {
    return path.resolve(rootDir, text)
  }
  return text
}

function resolveStateDir(rootDir, value) {
  const text = String(value || '').trim()
  if (!text) {
    return path.resolve(rootDir, DEFAULTS.memory.stateDir)
  }
  if (path.isAbsolute(text)) {
    return text
  }
  return path.resolve(rootDir, text)
}

function preferBundledPython(value) {
  const normalized = String(value || '').trim().toLowerCase()
  return !normalized || normalized === 'python' || normalized === 'python3'
}

function preferBundledTranscribeScript(value, fallback) {
  const normalized = String(value || '').trim()
  if (!normalized) {
    return true
  }
  return normalized === String(fallback || '').trim()
}

function preferBundledModelDir(value) {
  return !String(value || '').trim()
}

function mergeHttpProvider(parsed = {}, fallback) {
  return {
    baseUrl: normalizeUrl(parsed?.baseUrl, fallback.baseUrl),
    path: String(parsed?.path || fallback.path),
    healthPath: String(parsed?.healthPath || fallback.healthPath),
    timeoutMs: clampTimeout(parsed?.timeoutMs ?? fallback.timeoutMs, fallback.timeoutMs)
  }
}

export function normalizeSttProviderId(value) {
  const normalized = String(value || '').trim().toLowerCase()
  if (!normalized) {
    return DEFAULTS.stt.provider
  }
  switch (normalized) {
    case 'http':
      return 'http'
    case 'local-http':
    case 'local_http':
    case 'local':
      return 'local'
    default:
      return normalized
  }
}

export function normalizeRewriteProviderId(value) {
  const normalized = String(value || '').trim().toLowerCase()
  if (!normalized) {
    return DEFAULTS.rewrite.provider
  }
  switch (normalized) {
    case 'none':
    case 'disabled':
    case 'off':
      return 'none'
    case 'ollama':
      return 'ollama'
    default:
      return normalized
  }
}

export function legacySttProviderId(providerId) {
  return normalizeSttProviderId(providerId)
}

function normalizeOllamaConfig(input = {}, fallback = DEFAULTS.rewrite.ollama) {
  return {
    baseUrl: normalizeUrl(input?.baseUrl, fallback.baseUrl),
    model: String(input?.model || fallback.model).trim() || fallback.model,
    timeoutMs: clampTimeout(input?.timeoutMs ?? fallback.timeoutMs, fallback.timeoutMs),
    keepAlive: String(input?.keepAlive || fallback.keepAlive).trim() || fallback.keepAlive,
    temperature: clampRatio(input?.temperature ?? fallback.temperature, fallback.temperature),
    think: String(input?.think || fallback.think).trim() || fallback.think
  }
}

export async function loadConfig(configPathArg) {
  const defaultConfigPath = path.join(projectRoot(), 'dictation-tray.config.json')
  const configPath = path.resolve(configPathArg || process.env.DICTATION_TRAY_CONFIG || defaultConfigPath)
  const rootDir = path.dirname(configPath)
  // A path written in the config is relative to that file; a default one
  // names a file shipped with the app, so it is relative to the app.
  const appRoot = projectRoot()
  const resolveConfigured = (value, fallback) => value
    ? resolvePathLike(rootDir, value)
    : resolvePathLike(appRoot, fallback)
  const raw = await readFile(configPath, 'utf8')
  const parsed = JSON.parse(raw)
  const parsedSpeech = parsed?.speech || {}
  const parsedLegacyStt = parsedSpeech?.stt || {}
  const parsedStt = parsed?.stt || {}
  const parsedCapture = parsed?.capture || {}
  const parsedRewrite = parsed?.rewrite || {}
  const bundledStt = resolveBundledSttConfig()
  const envSttProvider = String(process.env.DICTATION_TRAY_STT_PROVIDER || '').trim()
  const envCaptureBackend = String(process.env.DICTATION_TRAY_CAPTURE_BACKEND || '').trim()
  const envFfmpegBin = String(process.env.DICTATION_TRAY_FFMPEG_BIN || process.env.STT_FFMPEG_BIN || '').trim()
  const envStateDir = String(process.env.DICTATION_TRAY_STATE_DIR || '').trim()

  const sttProvider = normalizeSttProviderId(envSttProvider || parsedStt?.provider || parsedLegacyStt?.provider || DEFAULTS.stt.provider)
  const parsedLocalPythonBin = parsedStt?.local?.pythonBin ?? parsedLegacyStt?.local?.pythonBin
  const parsedLocalTranscribeScript = parsedStt?.local?.transcribeScript ?? parsedLegacyStt?.local?.transcribeScript
  const parsedLocalWorkerScript = parsedStt?.local?.workerScript ?? parsedLegacyStt?.local?.workerScript
  const parsedLocalDaemonScript = parsedStt?.local?.daemonScript ?? parsedLegacyStt?.local?.daemonScript
  const parsedLocalModelDir = parsedStt?.local?.modelDir ?? parsedLegacyStt?.local?.modelDir
  const stt = {
    enabled: parsedStt?.enabled !== undefined
      ? Boolean(parsedStt.enabled)
      : parsedSpeech?.enabled !== undefined
        ? Boolean(parsedSpeech.enabled)
        : DEFAULTS.stt.enabled,
    provider: sttProvider,
    timeoutMs: clampTimeout(parsedStt?.timeoutMs ?? parsedLegacyStt?.timeoutMs ?? DEFAULTS.stt.timeoutMs, DEFAULTS.stt.timeoutMs),
    keepWarmIntervalMs: clampInterval(
      parsedStt?.keepWarmIntervalMs ?? parsedLegacyStt?.keepWarmIntervalMs ?? DEFAULTS.stt.keepWarmIntervalMs,
      DEFAULTS.stt.keepWarmIntervalMs
    ),
    local: {
      pythonBin: bundledStt?.pythonBin && preferBundledPython(parsedLocalPythonBin)
        ? bundledStt.pythonBin
        : String(parsedLocalPythonBin || DEFAULTS.stt.local.pythonBin),
      ffmpegBin: String(envFfmpegBin || parsedStt?.local?.ffmpegBin || parsedLegacyStt?.local?.ffmpegBin || DEFAULTS.stt.local.ffmpegBin),
      transcribeScript: bundledStt?.transcribeScript && preferBundledTranscribeScript(parsedLocalTranscribeScript, DEFAULTS.stt.local.transcribeScript)
        ? bundledStt.transcribeScript
        : resolveConfigured(parsedLocalTranscribeScript, DEFAULTS.stt.local.transcribeScript),
      workerScript: bundledStt?.workerScript && preferBundledTranscribeScript(parsedLocalWorkerScript, DEFAULTS.stt.local.workerScript)
        ? bundledStt.workerScript
        : resolveConfigured(parsedLocalWorkerScript, DEFAULTS.stt.local.workerScript),
      daemonScript: bundledStt?.daemonScript && preferBundledTranscribeScript(parsedLocalDaemonScript, DEFAULTS.stt.local.daemonScript)
        ? bundledStt.daemonScript
        : resolveConfigured(parsedLocalDaemonScript, DEFAULTS.stt.local.daemonScript),
      model: String(parsedStt?.local?.model || parsedLegacyStt?.local?.model || bundledStt?.model || DEFAULTS.stt.local.model).trim() || DEFAULTS.stt.local.model,
      modelDir: bundledStt?.modelDir && preferBundledModelDir(parsedLocalModelDir)
        ? bundledStt.modelDir
        : resolvePathLike(rootDir, parsedLocalModelDir || DEFAULTS.stt.local.modelDir),
      device: String(parsedStt?.local?.device || parsedLegacyStt?.local?.device || DEFAULTS.stt.local.device).trim() || DEFAULTS.stt.local.device,
      computeType: String(parsedStt?.local?.computeType || parsedLegacyStt?.local?.computeType || DEFAULTS.stt.local.computeType).trim() || DEFAULTS.stt.local.computeType,
      liveTranscription: process.env.DICTATION_TRAY_LIVE_TRANSCRIPTION !== '0'
        && Boolean(parsedStt?.local?.liveTranscription ?? DEFAULTS.stt.local.liveTranscription)
    },
    http: mergeHttpProvider(parsedStt?.http || parsedLegacyStt?.http, DEFAULTS.stt.http)
  }

  const rewriteProvider = normalizeRewriteProviderId(parsedRewrite?.provider ?? (parsed?.ollama ? 'ollama' : DEFAULTS.rewrite.provider))
  const rewrite = {
    provider: rewriteProvider,
    ollama: normalizeOllamaConfig(parsedRewrite?.ollama || parsed?.ollama, DEFAULTS.rewrite.ollama)
  }

  return {
    configPath,
    rootDir,
    memory: {
      stateDir: envStateDir
        ? path.resolve(envStateDir)
        : resolveStateDir(rootDir, parsed?.memory?.stateDir || DEFAULTS.memory.stateDir)
    },
    capture: {
      backend: normalizeCaptureBackendId(envCaptureBackend || parsedCapture?.backend || DEFAULTS.capture.backend)
    },
    stt,
    rewrite,
    // Legacy aliases kept so existing runtime helpers continue to work while the tray migrates.
    speech: {
      enabled: stt.enabled,
      stt: {
        provider: legacySttProviderId(stt.provider),
        timeoutMs: stt.timeoutMs,
        keepWarmIntervalMs: stt.keepWarmIntervalMs,
        local: stt.local,
        http: stt.http
      }
    },
    ollama: rewrite.ollama,
    dictation: {
      rewriteEnabled: parsed?.dictation?.rewriteEnabled !== undefined
        ? Boolean(parsed.dictation.rewriteEnabled)
        : DEFAULTS.dictation.rewriteEnabled,
      duckingEnabled: parsed?.dictation?.duckingEnabled !== undefined
        ? Boolean(parsed.dictation.duckingEnabled)
        : DEFAULTS.dictation.duckingEnabled,
      duckingLevel: clampRatio(parsed?.dictation?.duckingLevel ?? DEFAULTS.dictation.duckingLevel, DEFAULTS.dictation.duckingLevel)
    },
    nearbyDucking: {
      enabled: parsed?.nearbyDucking?.enabled !== undefined
        ? Boolean(parsed.nearbyDucking.enabled)
        : DEFAULTS.nearbyDucking.enabled,
      sendEvents: parsed?.nearbyDucking?.sendEvents !== undefined
        ? Boolean(parsed.nearbyDucking.sendEvents)
        : DEFAULTS.nearbyDucking.sendEvents,
      receiveEvents: parsed?.nearbyDucking?.receiveEvents !== undefined
        ? Boolean(parsed.nearbyDucking.receiveEvents)
        : DEFAULTS.nearbyDucking.receiveEvents,
      port: clampPort(parsed?.nearbyDucking?.port ?? DEFAULTS.nearbyDucking.port, DEFAULTS.nearbyDucking.port),
      sharedSecret: String(parsed?.nearbyDucking?.sharedSecret || '').trim(),
      allowUnsigned: parsed?.nearbyDucking?.allowUnsigned !== undefined
        ? Boolean(parsed.nearbyDucking.allowUnsigned)
        : DEFAULTS.nearbyDucking.allowUnsigned,
      heartbeatIntervalMs: clampNearbyInterval(
        parsed?.nearbyDucking?.heartbeatIntervalMs ?? DEFAULTS.nearbyDucking.heartbeatIntervalMs,
        DEFAULTS.nearbyDucking.heartbeatIntervalMs,
        1000
      ),
      staleTimeoutMs: clampNearbyInterval(
        parsed?.nearbyDucking?.staleTimeoutMs ?? DEFAULTS.nearbyDucking.staleTimeoutMs,
        DEFAULTS.nearbyDucking.staleTimeoutMs,
        3000
      )
    },
    resolved: {
      hotkeyEnv: String(process.env.DICTATION_TRAY_HOTKEY || '').trim(),
      helperRoot: resolvePathLike(appRoot, './scripts'),
      bundledStt
    }
  }
}
