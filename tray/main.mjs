import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, watch as fsWatch, writeFileSync } from 'node:fs'
import { access, mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import { isLinuxHeadlessHost, isWindowsHeadlessHost, loadHostRuntime, macosConfigHome } from '../src/host-runtime.mjs'
import { loadConfig, normalizeRewriteProviderId } from '../src/config.mjs'
import { CALL_LIVE_SEGMENT_SECONDS, CALL_SEGMENT_SECONDS, createCallRecorder, describeCallTracks, formatCallClock, joinCallAudio, normalizeCallSegmentSeconds } from '../src/call-recorder.mjs'
import { createCallPluginHost, findCardSource, normalizeCallPlugins, sourceFileAction, stripLineSuffix } from '../src/call-plugins.mjs'
import { buildCallNotesHookPayload, normalizeCallNotesHookCommand, runCallNotesHook } from '../src/call-notes-hook.mjs'
import { askSpokenLanguages } from '../src/language-prompt.mjs'
import { createCaptureBridge } from '../src/capture-bridge.mjs'
import { createDiagnosticsLog } from '../src/diagnostics-log.mjs'
import { createEarconPlayer } from '../src/earcon-player.mjs'
import { createLiveTranscription } from '../src/live-transcription.mjs'
import { buildDictationSteps, renderTimingTimeline } from '../src/timing-timeline.mjs'
import { createWarmupRetry } from '../src/warmup-retry.mjs'
import {
  CONTROL_ERROR_BUSY,
  CONTROL_ERROR_NOT_READY,
  createControlService,
  resolveControlPipePath
} from '../src/control-protocol.mjs'
import { startControlServer } from '../src/control-server.mjs'
import {
  CAPTURE_BACKEND_NATIVE,
  CAPTURE_EVENT_ERROR,
  CAPTURE_EVENT_INPUT_DEVICES,
  CAPTURE_EVENT_AUDIO_CHUNK,
  CAPTURE_EVENT_INPUT_LEVEL,
  CAPTURE_EVENT_READY,
  CAPTURE_EVENT_RECORDING_STATE,
  CAPTURE_REQUEST_SUBMIT_AUDIO,
  createCaptureResponse
} from '../src/capture-protocol.mjs'
import { buildLinuxLauncherManifest, ensureLinuxProductSetup } from '../src/linux-product-integration.mjs'
import { launchLinuxNativeUi } from '../src/linux-native-ui.mjs'
import { NearbyDuckingService, PAIRING_TTL_MS } from '../src/nearby-ducking.mjs'
import { SHARED_INFERENCE_DEFAULT_PORT, SharedInferenceClient, SharedInferenceServer } from '../src/shared-inference.mjs'
import { isWindowsAutostartEnabled, setWindowsAutostart } from '../src/windows-autostart.mjs'
import { checkForUpdate, releasesPageUrl } from '../src/update-check.mjs'
import { createRewriteProvider } from '../src/rewrite-provider.mjs'
import { resolveBundledHelperExecutable, resolveBundledSttConfig } from '../src/runtime-paths.mjs'
import { normalizeSpeechTranscript } from '../src/speech-lexicon.mjs'
import {
  defaultSttPromptTemplate,
  normalizeSttPromptTemplate,
  normalizeSttPromptContext,
  sttPromptTemplateLabel,
  sttPromptTemplateMenuLabel,
  sttPromptTemplateOptions,
  sttPromptTextForPreferences
} from '../src/stt-prompt-templates.mjs'
import { createSttProvider } from '../src/stt-provider.mjs'
import { CUDA_DOWNLOAD_SIZE_LABEL, gpuInstallCanHelp, installCudaLibraries } from '../src/gpu-acceleration.mjs'
import {
  SPEECH_EFFORT_HIGH,
  SPEECH_EFFORT_LOW,
  SPEECH_EFFORT_MID,
  STT_DEVICE_CPU,
  STT_DEVICE_GPU,
  STT_LANGUAGE_EN,
  STT_LANGUAGE_OPTIONS,
  STT_MODEL_ADVANCED,
  STT_MODEL_MIDDLE,
  STT_MODEL_PRECISE,
  STT_MODEL_TINY,
  normalizeSpeechEffort,
  normalizeSttDevicePreference,
  DECLINED_LANGUAGE_CHOICE,
  newerLanguageChoice,
  normalizeSttLanguages,
  sttLanguageChoice,
  sttLanguagesAreEnglishOnly,
  sttLanguagesChangedAt,
  sttModelIsEnglishOnly,
  normalizeSttModelPreference,
  onboardingSttModelPreference,
  speechEffortForModel,
  speechPreferenceRuntimePatch,
  startupSttRuntimePatch,
  sttLanguageOptionCodes,
  sttModelNameForPreference,
  sttModelPreferenceOptions
} from '../src/stt-preferences.mjs'
import { SystemVolumeBridge, SYSTEM_VOLUME_HELPER } from '../src/system-volume.mjs'
import { VolumeDuckCoordinator } from '../src/volume-ducking.mjs'
import { AppDuckCoordinator, AppDuckingHelperBridge } from '../src/app-ducking.mjs'
import { UiAutomationBridge } from '../src/ui-automation.mjs'
import { macosWindowTitles } from '../src/macos-ui-automation.mjs'
import { MacosVideoPauser } from '../src/macos-video-pause.mjs'

const HOST_RUNTIME = await loadHostRuntime()
const {
  app,
  clipboard,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  Notification,
  screen,
  session,
  shell,
  Tray
} = HOST_RUNTIME
const LINUX_HEADLESS_HOST = HOST_RUNTIME.headless === true && isLinuxHeadlessHost()
const MACOS_HEADLESS_HOST = HOST_RUNTIME.headless === true && process.platform === 'darwin'
const WINDOWS_HEADLESS_HOST = HOST_RUNTIME.headless === true && isWindowsHeadlessHost()

app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')
if (process.platform === 'linux') {
  // Use software GL on Linux to avoid NVIDIA driver crashes that can
  // freeze the entire desktop session (especially on Wayland + proprietary drivers).
  app.commandLine.appendSwitch('use-gl', 'angle')
  app.commandLine.appendSwitch('use-angle', 'swiftshader')
}
if (process.platform === 'win32') {
  app.setAppUserModelId('com.okzea.dictray')
}

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const APP_NAME = 'DicTray'
const XDG_CONFIG_HOME = String(process.env.XDG_CONFIG_HOME || '').trim() || path.join(os.homedir(), '.config')
const GNOME_PANEL_DIR = path.join(XDG_CONFIG_HOME, 'dictray', 'gnome-panel')
const GNOME_PANEL_STATE_PATH = path.join(GNOME_PANEL_DIR, 'status.json')
const GNOME_PANEL_COMMAND_PATH = path.join(GNOME_PANEL_DIR, 'command.json')
const GNOME_PANEL_LEVEL_SYNC_MS = 90
const LINUX_NATIVE_UI_DIR = path.join(XDG_CONFIG_HOME, 'dictray', 'linux-ui')
const LINUX_INPUT_SOURCE_STATE_PATH = path.join(LINUX_NATIVE_UI_DIR, 'input-source-state.json')
const LINUX_INPUT_SOURCE_COMMAND_PATH = path.join(LINUX_NATIVE_UI_DIR, 'input-source-command.json')
const LINUX_ONBOARDING_STATE_PATH = path.join(LINUX_NATIVE_UI_DIR, 'onboarding-state.json')
const LINUX_ONBOARDING_COMMAND_PATH = path.join(LINUX_NATIVE_UI_DIR, 'onboarding-command.json')
const LINUX_NATIVE_UI_POLL_INTERVAL_MS = 220
const MACOS_MENU_DIR = path.join(macosConfigHome(), 'menu')
const MACOS_MENU_STATE_PATH = path.join(MACOS_MENU_DIR, 'status.json')
const MACOS_MENU_COMMAND_PATH = path.join(MACOS_MENU_DIR, 'command.json')
const MACOS_MENU_HELPER = path.join(__dirname, '..', 'scripts', 'macos-menu-bar')
const MACOS_ONBOARDING_DIR = path.join(macosConfigHome(), 'onboarding')
const MACOS_ONBOARDING_STATE_PATH = path.join(MACOS_ONBOARDING_DIR, 'status.json')
const MACOS_ONBOARDING_COMMAND_PATH = path.join(MACOS_ONBOARDING_DIR, 'command.json')
const MACOS_ONBOARDING_HELPER = path.join(__dirname, '..', 'scripts', 'macos-onboarding')
const MACOS_OVERLAY_DIR = path.join(macosConfigHome(), 'overlay')
const MACOS_OVERLAY_STATE_PATH = path.join(MACOS_OVERLAY_DIR, 'status.json')
const MACOS_OVERLAY_HELPER = path.join(__dirname, '..', 'scripts', 'macos-voice-overlay')
const MACOS_SYSTEM_AUDIO_HELPER = path.join(__dirname, '..', 'scripts', 'macos-system-audio-tap')
const MACOS_APP_DUCKING_HELPER = path.join(__dirname, '..', 'scripts', 'macos-app-ducking')
const MACOS_CALL_PANEL_HELPER = path.join(__dirname, '..', 'scripts', 'macos-call-panel')
// How long call plugins get to wrap up when DicTray quits during a call.
const CALL_PLUGINS_QUIT_GRACE_MS = 5000
// How long quitting waits for a call's last segments to be transcribed.
const CALL_NOTES_QUIT_TIMEOUT_MS = 30000
const MACOS_MENU_POLL_INTERVAL_MS = 500
const WINDOWS_APPDATA_HOME = String(process.env.APPDATA || '').trim() || path.join(os.homedir(), 'AppData', 'Roaming')
const WINDOWS_TRAY_DIR = path.join(WINDOWS_APPDATA_HOME, 'DicTray', 'tray')
const WINDOWS_OVERLAY_DIR = path.join(WINDOWS_APPDATA_HOME, 'DicTray', 'overlay')
const WINDOWS_OVERLAY_STATE_PATH = path.join(WINDOWS_OVERLAY_DIR, 'status.json')
const WINDOWS_OVERLAY_HELPER = resolveBundledHelperExecutable('windows-voice-overlay', 'WindowsVoiceOverlay.exe')
  || path.join(__dirname, '..', 'scripts', 'windows-voice-overlay', 'bin', 'Release', 'net10.0-windows', 'WindowsVoiceOverlay.exe')
const WINDOWS_TRAY_STATE_PATH = path.join(WINDOWS_TRAY_DIR, 'status.json')
const WINDOWS_TRAY_COMMAND_PATH = path.join(WINDOWS_TRAY_DIR, 'command.json')
const WINDOWS_TRAY_HELPER = resolveBundledHelperExecutable('windows-tray-host', 'WindowsTrayHost.exe')
  || path.join(__dirname, '..', 'scripts', 'windows-tray-host', 'bin', 'Release', 'net10.0-windows', 'WindowsTrayHost.exe')
const WINDOWS_TRAY_POLL_INTERVAL_MS = 500
const WINDOWS_ONBOARDING_DIR = path.join(WINDOWS_APPDATA_HOME, 'DicTray', 'onboarding')
const WINDOWS_ONBOARDING_STATE_PATH = path.join(WINDOWS_ONBOARDING_DIR, 'status.json')
const WINDOWS_ONBOARDING_COMMAND_PATH = path.join(WINDOWS_ONBOARDING_DIR, 'command.json')
const WINDOWS_ONBOARDING_HELPER = resolveBundledHelperExecutable('windows-onboarding', 'WindowsOnboarding.exe')
  || path.join(__dirname, '..', 'scripts', 'windows-onboarding', 'bin', 'Release', 'net10.0-windows', 'WindowsOnboarding.exe')
const DEFAULT_HOTKEY = 'CommandOrControl+Space'
const DEFAULT_PROMPT_HOTKEY = 'Alt+Shift+Space'
const SHORTCUT_MODE_TOGGLE = 'toggle'
const SHORTCUT_MODE_HOLD = 'hold'
const DUCKING_LEVEL_OPTIONS = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9]
const REWRITE_TEMPERATURE_OPTIONS = [0, 0.1, 0.2, 0.3, 0.5, 0.7, 1]
const APP_ICON_SVG_PATH = path.join(__dirname, '..', 'assets', 'app-icon.svg')
const APP_ICON_PNG_PATH = path.join(__dirname, '..', 'assets', 'app-icon.png')
const APP_ICON_ICO_PATH = path.join(__dirname, '..', 'assets', 'app-icon.ico')
const BRAND_LOGO_DARK_PNG_PATH = path.join(__dirname, '..', 'assets', 'brand', 'dictray-logo-dark.png')
const BRAND_LOGO_LIGHT_PNG_PATH = path.join(__dirname, '..', 'assets', 'brand', 'dictray-logo-light.png')
const BRAND_LOGO_TEMPLATE_PNG_PATH = path.join(__dirname, '..', 'assets', 'brand', 'dictray-logo-template.png')
const BRAND_LOGO_ACTIVE_PNG_PATH = path.join(__dirname, '..', 'assets', 'brand', 'dictray-logo-active.png')
const TRAY_ICON_PALETTES = {
  ready: {
    primary: '#2fcb74',
    accent: '#84efb1',
    depth: '#18784e'
  },
  hot: {
    primary: '#ff5d5d',
    accent: '#ff9b9b',
    depth: '#b42323'
  }
}
const HOTKEY_PRESETS = [
  { value: 'CommandOrControl+Space', label: 'Ctrl+Space' },
  { value: 'Alt+Space', label: 'Alt+Space' },
  { value: 'CommandOrControl+Alt+F12', label: 'Ctrl+Alt+F12' },
  { value: 'CommandOrControl+Alt+F13', label: 'Ctrl+Alt+F13' },
  { value: 'CommandOrControl+Alt+O', label: 'Ctrl+Alt+O' }
]
const PROMPT_HOTKEY_PRESETS = [
  { value: 'Alt+Shift+Space', label: 'Alt+Shift+Space' },
  { value: 'CommandOrControl+Shift+Space', label: 'Ctrl+Shift+Space' },
  { value: 'CommandOrControl+Alt+Shift+F12', label: 'Ctrl+Alt+Shift+F12' },
  { value: 'CommandOrControl+Alt+Shift+F13', label: 'Ctrl+Alt+Shift+F13' },
  { value: 'CommandOrControl+Alt+Shift+O', label: 'Ctrl+Alt+Shift+O' }
]
const MACOS_ACCESSIBILITY_HELPER = path.join(
  __dirname,
  '..',
  'scripts',
  process.env.DICTATION_TRAY_PACKAGED ? 'DicTray' : 'macos-hotkey-hook'
)
const HOTKEY_BRIDGE = String(process.env.DICTATION_TRAY_HOTKEY_HELPER || '').trim()
  || (process.platform === 'darwin'
    ? MACOS_ACCESSIBILITY_HELPER
    : resolveBundledHelperExecutable('windows-hotkey-hook', 'WindowsHotkeyHook.exe')
      || path.join(__dirname, '..', 'scripts', 'windows-hotkey-hook', 'bin', 'Release', 'net10.0-windows', 'WindowsHotkeyHook.exe'))
const ALLOWED_PERMISSIONS = new Set(['media', 'microphone'])
const FORCE_ONBOARDING = /^(1|true|yes)$/i.test(String(process.env.DICTATION_TRAY_FORCE_ONBOARDING || '').trim())
const SPEECH_TO_TEXT_LABEL = 'Speech to Text'
const TEXT_IMPROVEMENT_LABEL = 'Text Improvement'
const DAILY_CHARACTER_STATS_RETENTION_DAYS = 7
const DAILY_SAVINGS_VOICE_DETAIL_RATIO = 2
const OUTPUT_HISTORY_LIMIT = 5
const ONBOARDING_SAMPLE_TEXT = "I'm ready to give up on typing with my keyboard for ever"
const HOTKEY_BRIDGE_RESTART_DELAY_MS = 150
const HOTKEY_BRIDGE_RESTART_WINDOW_MS = 60000
const HOTKEY_BRIDGE_MAX_RESTARTS = 20
// The macOS hook exits with 2 when Accessibility is not granted. Restarting it
// at once only floods the log and re-asks; check back slowly instead, so a
// permission granted later in System Settings is still picked up.
const HOTKEY_BRIDGE_PERMISSION_EXIT_CODE = 2
const HOTKEY_BRIDGE_PERMISSION_RETRY_MS = 30000
const VOICE_OVERLAY_WIDTH = 316
const VOICE_OVERLAY_HEIGHT = 52
const VOICE_OVERLAY_MARGIN = 28
const VOLUME_DUCK_DELAY_MS = 260
const LOCAL_DUCK_HOLDER = 'local'
const REMOTE_DUCK_HOLDER_PREFIX = 'remote:'
const UPDATE_CHECK_STARTUP_DELAY_MS = 15000
const VOICE_OVERLAY_GAP = 14
const VOICE_OVERLAY_IDLE_HIDE_DELAY_MS = 1800
const VOICE_STATE_NOTICE_CLEAR_DELAY_MS = 2200
const INPUT_SOURCE_WINDOW_WIDTH = 420
const INPUT_SOURCE_WINDOW_HEIGHT = 520
const TARGET_WINDOW_POLL_INTERVAL_MS = 280
const EXIT_EXISTING_INSTANCE_ARG = '--dictray-exit-existing'
const REQUEST_EXIT_EXISTING_INSTANCE = process.argv.includes(EXIT_EXISTING_INSTANCE_ARG)
const GNOME_PANEL_POLL_INTERVAL_MS = 900
const GNOME_PANEL_ACTIVE_PHASES = new Set(['listening', 'processing', 'transcribing', 'rewriting', 'inserting', 'pending_insert'])

let runtimeConfig = null
let speech = null
let rewriteProvider = null
let systemVolume = null
let nearbyDucking = null
let uiAutomation = null
let captureBridge = null
let earconPlayer = null
let captureRecordingPhase = 'idle'
// performance.now() when the recorder last stopped, for the timing log.
let captureStoppedAt = null
let stateDir = ''
let traySettingsPath = ''
let speechPreferencesPath = ''
let rewritePreferencesPath = ''
let legacyRewritePreferencesPath = ''
let dailyCharacterStatsPath = ''
let onboardingStatePath = ''
let outputHistoryPath = ''
let diagnosticsLog = null
let tray = null
let voiceWindow = null
let inputSourceWindow = null
let onboardingWindow = null
let trayIcons = new Map()
let windowIcon = null
let hotkeyBridge = null
let hotkeyBridgeRestartTimer = null
let hotkeyBridgeRestartAtMs = []
let shortcutReleaseEventsAvailable = false
let refreshTimer = null
let sttKeepWarmTimer = null
let voiceOverlayHideTimer = null
let voiceStateNoticeClearTimer = null
let voiceOverlayFocusedBounds = null
let voiceOverlayFocusedBoundsRefresh = null
let isQuitting = false
let quitCleanupPromise = null
let quitCleanupComplete = false
let gnomePanelPollTimer = null
let gnomePanelCommandWatcher = null
let gnomePanelBridgeEnabled = false
let gnomePanelLastToggleMs = 0
let gnomePanelInputLevel = 0
let gnomePanelStateSyncTimer = null
let linuxNativeUiPollTimer = null
let linuxNativeUiCommandWatcher = null
let linuxNativeUiCommandProcessing = false
let linuxOnboardingUiPending = false
let linuxOnboardingUiError = ''
let macosMenuProcess = null
let macosMenuPollTimer = null
let macosMenuCommandWatcher = null
let macosMenuCommandProcessing = false
let macosMenuBridgeEnabled = false
let macosOnboardingProcess = null
let macosOnboardingCommandWatcher = null
let macosOnboardingCommandProcessing = false
let macosOnboardingUiPending = false
let macosOnboardingUiError = ''
let macosOverlayProcess = null
let macosOverlayEnabled = false
let macosOverlayLastPayload = ''
let windowsAutostartEnabled = false
let availableUpdateVersion = ''
let windowsOverlayProcess = null
let windowsOverlayEnabled = false
let windowsOverlayLastPayload = ''
let windowsOverlayStatusWriter = null
let windowsOverlayResyncTimer = null
let windowsOverlayWriteFailures = 0
let windowsTrayStatusWriter = null
let windowsTrayProcess = null
let windowsTrayPollTimer = null
let windowsTrayCommandWatcher = null
let windowsTrayCommandProcessing = false
let windowsTrayBridgeEnabled = false
let windowsOnboardingProcess = null
let windowsOnboardingStatusWriter = null
let windowsOnboardingPollTimer = null
let windowsOnboardingCommandWatcher = null
let windowsOnboardingCommandProcessing = false
let windowsOnboardingUiPending = false
let windowsOnboardingUiError = ''
let trayHotkey = DEFAULT_HOTKEY
let promptTrayHotkey = DEFAULT_PROMPT_HOTKEY
let rewriteEnabled = false
let duckingEnabled = true
let duckingLevel = 0.3
let nearbyDuckingEnabled = false
let nearbyDuckingSharedSecret = ''
let sharedInferenceHostEnabled = false
let sharedInferenceClientEnabled = false
let sharedInferenceServer = null
let sharedInferenceClient = null
// A paired device's language choice that could not be applied here, not retried.
let refusedLanguageChoiceAt = 0
let adoptingLanguageChoice = false
let sharedInferencePresenceTimer = null
let sharedInferenceStatusTimer = null
let sharedInferenceLastStatus = ''
let pressEnterAfterInsert = false
let activePressEnterAfterInsert = false
let shortcutMode = SHORTCUT_MODE_TOGGLE
let pauseShortcutInGames = true
let currentRewriteModel = ''
let currentRewriteThink = 'off'
let currentRewriteTemperature = 0.1
let rewriteModels = []
let latestHealth = {
  stt: null,
  rewrite: null,
  automation: null
}
let sttPreferences = {
  supported: false,
  options: [],
  modelOptions: [],
  languageOptions: [],
  templateSupported: false,
  templateOptions: [],
  selectedDevice: '',
  selectedModel: '',
  selectedLanguages: [STT_LANGUAGE_EN],
  selectedTemplate: defaultSttPromptTemplate(),
  selectedPromptContext: '',
  currentDevice: '',
  currentModel: '',
  gpuUnavailableReason: '',
  gpuUnavailableKind: '',
  provider: '',
  error: ''
}
let gpuAccelerationInstall = null
let speechEngineSwapInProgress = false
let preferredInputDeviceId = ''
// Optional argv run after each call transcript is saved (see call-notes-hook.mjs).
let callNotesAfterSave = null
let callNotesPlugins = []
// Segment length set by hand; 0 uses the default (shorter with plugins).
let callNotesSegmentSeconds = 0
// Keeps each call's audio next to its transcript. Off unless chosen.
let callNotesKeepAudio = false
// Plugins of the call being recorded, and the host whose cards the panel shows
// (it outlives the call so the last cards stay readable).
let callPluginHost = null
// Hosts of calls that ended but whose plugins are still wrapping up, with
// the promise of their end. Several calls can overlap here.
const callPluginEndings = new Map()
let callPanelHost = null
let callPanelProcess = null
let callPanelLastState = ''
let callPanelClosedKeys = null
let callRecorder = null
let callNotesState = { phase: 'idle' }
// The in-flight stopCallNotes(), so quitting can wait for a call already finishing.
let callStopPromise = null
let inputDeviceState = {
  available: [],
  permission: 'unknown',
  activeDeviceId: '',
  activeLabel: '',
  error: ''
}
let voiceState = {
  phase: 'idle',
  transcript: '',
  finalText: '',
  targetWindow: '',
  targetBounds: null,
  targetElementBounds: null,
  note: '',
  error: ''
}
let activeTurnContext = null
// A dictation started over the control pipe (src/control-protocol.mjs): its
// text goes back to the pipe client instead of being pasted. See
// startControlCapture().
let controlCapture = null
let controlServer = null
let activeSubmission = null
let nextSubmissionId = 0
let sttWarmupInFlight = null
const sttWarmupRetry = createWarmupRetry({
  wanted: () => !isQuitting && Boolean(speech?.config?.enabled),
  retry: () => {
    if (sttReadyForDictation || sttWarmupInFlight) {
      return
    }
    // Leave the engine alone while its files are being replaced.
    if (speechEngineSwapInProgress) {
      sttWarmupRetry.failed()
      return
    }
    void scheduleSttWarmup({ notifyReady: true }).catch(() => {})
  }
})
let sttReadyForDictation = false
let sttReadyNotificationAttached = false
let lastSttBlockedNotificationAt = 0
let sttKeepWarmInFlight = false
let runtimeReloadInFlight = null
let lastSttDiagnosticSignature = ''
let lastSttHealthLogSignature = ''
let volumeDucking = null
let volumeDuckSessionId = 0
const nearbyRemoteRestoreTimers = new Map()
// The dictation each peer is ducking for, so a stop for an earlier one that
// arrives late (UDP reorders) does not release a newer one.
const nearbyRemoteEventIds = new Map()
let dailyCharacterStats = {
  days: {}
}
let outputHistory = {
  entries: []
}
let onboardingState = {
  version: 2,
  seenAt: '',
  completedAt: '',
  profile: {
    name: ''
  },
  choices: {
    rewriteCleanup: false,
    speechEffort: SPEECH_EFFORT_MID,
    pushToTalkHotkey: DEFAULT_HOTKEY,
    sttPromptContext: ''
  },
  typingBenchmark: {
    sampleText: ONBOARDING_SAMPLE_TEXT,
    elapsedMs: 0,
    charactersPerMinute: 0,
    wordsPerMinute: 0,
    measuredAt: ''
  }
}

const singleInstance = app.requestSingleInstanceLock()
const shouldExitEarly = !singleInstance || REQUEST_EXIT_EXISTING_INSTANCE
if (shouldExitEarly) {
  app.quit()
}

app.on('second-instance', (_event, commandLine = []) => {
  if (Array.isArray(commandLine) && commandLine.includes(EXIT_EXISTING_INSTANCE_ARG)) {
    isQuitting = true
    app.quit()
    return
  }
  void reloadRuntimeConfig().then(async () => {
    await scheduleSttWarmup({ notifyReady: true }).catch(() => null)
    await refreshRuntimeState(false)
    rebuildMenu()
  }).catch((error) => {
    console.error(`[dictray] Failed to reload runtime after relaunch: ${error?.message || error}`)
  })
})

function compactText(value, limit = 88) {
  const text = String(value || '').replace(/\s+/g, ' ').trim()
  if (text.length <= limit) {
    return text
  }
  return `${text.slice(0, Math.max(0, limit - 3)).trim()}...`
}

function supportsAnsiTimingLogs() {
  return Boolean(process?.stdout?.isTTY) && process.env.NO_COLOR === undefined
}

function isGnomeSession() {
  const currentDesktop = String(process.env.XDG_CURRENT_DESKTOP || '').toLowerCase()
  const sessionType = String(process.env.XDG_SESSION_TYPE || '').toLowerCase()
  const sessionDesktop = String(process.env.DESKTOP_SESSION || '').toLowerCase()
  return currentDesktop.includes('gnome')
    || sessionDesktop.includes('gnome')
    || sessionType === 'wayland'
    && (currentDesktop.includes('ubuntu') || currentDesktop.includes('pop'))
}

function normalizeAbsoluteEnvPath(value) {
  const text = String(value || '').trim()
  return text && path.isAbsolute(text) ? path.resolve(text) : ''
}

function resolveLinuxHeadlessLauncherExecPath() {
  const envCandidates = [
    process.env.DICTATION_TRAY_NODE_BIN,
    process.env.npm_node_execpath,
    process.env.NODE
  ]

  for (const candidate of envCandidates) {
    const resolved = normalizeAbsoluteEnvPath(candidate)
    if (resolved) {
      return resolved
    }
  }

  const currentExecName = path.basename(String(process.execPath || '')).toLowerCase()
  if (currentExecName === 'node' || currentExecName === 'node.exe') {
    return process.execPath
  }

  try {
    const result = spawnSync('which', ['node'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    })
    if (result.status === 0) {
      const resolved = normalizeAbsoluteEnvPath(String(result.stdout || '').split(/\r?\n/, 1)[0])
      if (resolved) {
        return resolved
      }
    }
  } catch {
    // ignore node lookup failures and fall back to the current runtime
  }

  return process.execPath
}

function runtimeResourcesDir() {
  return normalizeAbsoluteEnvPath(
    process.env.DICTATION_TRAY_RESOURCES_DIR
      || process.env.DICTATION_TRAY_BUNDLED_RESOURCES_DIR
      || process.resourcesPath
  )
}

function packagedLinuxHeadlessLauncherPaths() {
  const resourcesDir = runtimeResourcesDir()
  const nodeExec = resourcesDir ? path.join(resourcesDir, 'runtime', 'node', 'bin', 'node') : ''
  const nodeLibDir = resourcesDir ? path.join(resourcesDir, 'runtime', 'node', 'lib') : ''
  const mainEntryPath = resourcesDir ? path.join(resourcesDir, 'runtime', 'linux-core', 'tray', 'main.mjs') : ''
  return {
    resourcesDir,
    nodeExec,
    nodeLibDir,
    mainEntryPath,
    available: Boolean(resourcesDir && existsSync(nodeExec) && existsSync(mainEntryPath))
  }
}

function linuxNativeUiEnabled() {
  const override = String(process.env.DICTATION_TRAY_LINUX_NATIVE_UI || '').trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(override)) {
    return true
  }
  if (['0', 'false', 'no', 'off'].includes(override)) {
    return false
  }
  return process.platform === 'linux' && isGnomeSession()
}

function linuxHeadlessLauncherEnabled() {
  const override = String(process.env.DICTATION_TRAY_ENABLE_LINUX_HEADLESS_LAUNCHER || '').trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(override)) {
    return true
  }
  if (['0', 'false', 'no', 'off'].includes(override)) {
    return false
  }
  return process.platform === 'linux'
}

function gnomeNativeOverlayActive() {
  return linuxNativeUiEnabled()
}

function isActiveDictationPhase(value) {
  return GNOME_PANEL_ACTIVE_PHASES.has(String(value || 'idle').trim())
}

function buildGnomePanelMenu() {
  const greetingMenuLabel = greetingLabel()
  const dailyTimeSavedLabel = compactText(timeSavedTrayLabel(), 110)
  const historyMenu = outputHistory.entries.length > 0
    ? [{
        label: 'Click any entry to copy it',
        enabled: false
      }, {
        type: 'separator'
      }, ...outputHistory.entries.map((entry) => ({
        label: outputHistoryMenuLabel(entry),
        command: {
          action: 'copy_history',
          value: String(entry?.text || '')
        }
      }))]
    : [{
        label: 'No saved text yet',
        enabled: false
      }]
  const selectedInputDevice = selectedInputSource()
  const inputSourceMenu = [
    {
      label: inputSourcePrimaryActionLabel(),
      command: {
        action: 'open_input_preview'
      }
    },
    { type: 'separator' },
    ...(preferredInputDeviceId && inputDeviceState.available.length && !selectedInputDevice
      ? [{
          label: 'Selected microphone is unavailable. Falling back to the system default when needed.',
          enabled: false
        }]
      : []),
    ...(inputDeviceState.error
      ? [{
          label: `Status: ${compactText(inputDeviceState.error, 72)}`,
          enabled: false
        }]
      : []),
    {
      label: 'System Default',
      type: 'radio',
      checked: !preferredInputDeviceId,
      command: {
        action: 'set_input_source',
        value: ''
      }
    },
    ...(inputDeviceState.available.length
      ? inputDeviceState.available.map((device) => ({
          label: compactText(device.label, 56),
          type: 'radio',
          checked: preferredInputDeviceId === device.deviceId,
          command: {
            action: 'set_input_source',
            value: device.deviceId
          }
        }))
      : [{
          label: inputDeviceState.permission === 'denied'
            ? 'Microphone access denied'
            : inputDeviceState.permission === 'granted'
              ? 'No microphones detected'
              : 'Start dictation once to grant microphone access',
          enabled: false
        }]),
    { type: 'separator' },
    {
      label: 'Refresh Inputs',
      command: {
        action: 'refresh_inputs'
      }
    }
  ]
  const duckingLevelMenu = [{
    label: 'Ducking Level',
    type: 'slider',
    value: duckingLevel,
    min: DUCKING_LEVEL_OPTIONS[0],
    max: DUCKING_LEVEL_OPTIONS[DUCKING_LEVEL_OPTIONS.length - 1],
    step: 0.1,
    command: {
      action: 'set_ducking_level'
    }
  }]

  return [
    { label: greetingMenuLabel, enabled: false },
    { label: dailyTimeSavedLabel, enabled: false },
    ...sharedInferenceLinkMenuItems(),
    ...accessibilityMenuItems(({ label, action }) => ({ label, command: { action } })),
    {
      label: isActiveDictationPhase(voiceState?.phase) ? 'Stop Dictation' : 'Start Dictation',
      command: {
        action: 'toggle'
      }
    },
    {
      label: 'History',
      submenu: historyMenu
    },
    { type: 'separator' },
    {
      label: 'Output Ducking',
      submenu: [
        {
          label: duckingEnabled ? `Enabled (${duckingPercentLabel()})` : 'Disabled',
          enabled: false
        },
        {
          label: 'Enable Ducking',
          type: 'checkbox',
          checked: duckingEnabled,
          command: {
            action: 'set_ducking_enabled',
            value: !duckingEnabled
          }
        },
        { type: 'separator' },
        ...duckingLevelMenu
      ]
    },
    {
      label: 'Input Source',
      submenu: inputSourceMenu
    },
    { type: 'separator' },
    {
      label: 'Preferences',
      command: {
        action: 'open_preferences'
      }
    },
    { type: 'separator' },
    {
      label: 'Quit',
      command: {
        action: 'quit_app'
      }
    }
  ]
}

function buildDetailedControlMenu(options = {}) {
  const useDuckingSlider = Boolean(options?.duckingSlider)
  const greetingMenuLabel = greetingLabel()
  const dailyTimeSavedLabel = compactText(timeSavedTrayLabel(), 110)
  const quickStartMenuLabel = onboardingCompleted() ? 'Open Quick Start' : 'Finish Quick Start'
  const historyMenu = outputHistory.entries.length > 0
    ? [{
        label: 'Click any entry to copy it',
        enabled: false
      }, {
        type: 'separator'
      }, ...outputHistory.entries.map((entry) => ({
        label: outputHistoryMenuLabel(entry),
        command: {
          action: 'copy_history',
          value: String(entry?.text || '')
        }
      }))]
    : [{
        label: 'No saved text yet',
        enabled: false
      }]

  const modelMenu = rewriteSupportsModelSelection()
    ? rewriteModels.length
      ? rewriteModels.map((model) => ({
        label: String(model?.name || '').trim() || 'unknown',
        type: 'radio',
        checked: String(model?.name || '').trim() === currentRewriteModel,
        command: {
          action: 'switch_rewrite_model',
          value: String(model?.name || '').trim()
        }
      }))
      : [{
          label: latestHealth.rewrite?.ok === false
            ? `Unavailable: ${compactText(latestHealth.rewrite?.error || `${rewriteProviderLabel()} is down`, 70)}`
            : `No ${rewriteProviderLabel()} models found`,
          enabled: false
        }]
    : [{
        label: rewriteProviderId() === 'none'
          ? 'Choose Text Improvement Provider first'
          : `Model selection unavailable for ${rewriteProviderLabel()}`,
        enabled: false
      }]

  const rewriteThinkMenu = [{
    label: rewriteThinkMenuOptionLabel('off'),
    type: 'radio',
    checked: normalizeRewriteThink(currentRewriteThink) === 'off',
    command: {
      action: 'set_rewrite_think',
      value: 'off'
    }
  }, {
    label: rewriteThinkMenuOptionLabel('default'),
    type: 'radio',
    checked: normalizeRewriteThink(currentRewriteThink) === 'default',
    command: {
      action: 'set_rewrite_think',
      value: 'default'
    }
  }, {
    label: rewriteThinkMenuOptionLabel('on'),
    type: 'radio',
    checked: normalizeRewriteThink(currentRewriteThink) === 'on',
    command: {
      action: 'set_rewrite_think',
      value: 'on'
    }
  }]

  const rewriteTemperatureMenu = REWRITE_TEMPERATURE_OPTIONS.map((value) => ({
    label: rewriteTemperatureMenuOptionLabel(value),
    type: 'radio',
    checked: normalizeRewriteTemperature(currentRewriteTemperature) === value,
    command: {
      action: 'set_rewrite_temperature',
      value
    }
  }))

  const rewriteProviderMenu = [{
    label: 'Off (skip text improvement)',
    type: 'radio',
    checked: rewriteProviderId() === 'none',
    command: {
      action: 'set_rewrite_provider',
      value: 'none'
    }
  }, {
    label: 'Ollama (local rewrite provider)',
    type: 'radio',
    checked: rewriteProviderId() === 'ollama',
    command: {
      action: 'set_rewrite_provider',
      value: 'ollama'
    }
  }]

  const selectedInputDevice = selectedInputSource()
  const inputSourceMenu = [
    {
      label: inputSourcePrimaryActionLabel(),
      command: {
        action: 'open_input_preview'
      }
    },
    { type: 'separator' },
    ...(preferredInputDeviceId && inputDeviceState.available.length && !selectedInputDevice
      ? [{
          label: 'Selected microphone is unavailable. Falling back to the system default when needed.',
          enabled: false
        }]
      : []),
    ...(inputDeviceState.error
      ? [{
          label: `Status: ${compactText(inputDeviceState.error, 72)}`,
          enabled: false
        }]
      : []),
    {
      label: 'System Default',
      type: 'radio',
      checked: !preferredInputDeviceId,
      command: {
        action: 'set_input_source',
        value: ''
      }
    },
    ...(inputDeviceState.available.length
      ? inputDeviceState.available.map((device) => ({
          label: compactText(device.label, 56),
          type: 'radio',
          checked: preferredInputDeviceId === device.deviceId,
          command: {
            action: 'set_input_source',
            value: device.deviceId
          }
        }))
      : [{
          label: inputDeviceState.permission === 'denied'
            ? 'Microphone access denied'
            : inputDeviceState.permission === 'granted'
              ? 'No microphones detected'
              : 'Start dictation once to grant microphone access',
          enabled: false
        }]),
    { type: 'separator' },
    {
      label: 'Refresh Inputs',
      command: {
        action: 'refresh_inputs'
      }
    }
  ]

  const sttDeviceMenu = sttPreferences.supported
    ? [...gpuStatusMenuItems((action) => ({ command: { action } })), ...sttPreferences.options.map((value) => ({
        label: sttDeviceMenuLabel(value),
        type: 'radio',
        checked: sttPreferences.selectedDevice === value,
        command: {
          action: 'set_stt_device',
          value
        }
      }))]
    : [{
        label: 'Not available for this STT provider',
        enabled: false
      }]

  const sttModelMenu = sttPreferences.supported
    ? sttPreferences.modelOptions.map((value) => ({
        label: sttModelMenuOptionLabel(value),
        type: 'radio',
        checked: sttPreferences.selectedModel === value,
        command: {
          action: 'set_stt_model',
          value
        }
      }))
    : [{
        label: 'Not available for this STT provider',
        enabled: false
      }]

  const sttLanguageMenu = sttPreferences.supported
    ? [
        { label: sttLanguagesLabel(sttPreferences.selectedLanguages), enabled: false },
        { label: 'Tick every language you speak', enabled: false },
        { type: 'separator' },
        ...sttPreferences.languageOptions.map((code) => {
          const enabled = sttPreferences.selectedLanguages.includes(code)
          return {
            label: sttLanguageLabel(code),
            type: 'checkbox',
            checked: enabled,
            command: {
              action: 'set_stt_language_enabled',
              language: code,
              value: !enabled
            }
          }
        })
      ]
    : [{
        label: 'Not available for this STT provider',
        enabled: false
      }]

  const sttPromptTemplateMenu = sttPreferences.templateSupported
    ? sttPreferences.templateOptions.map((value) => ({
        label: sttPromptTemplateMenuLabel(value),
        type: 'radio',
        checked: sttPreferences.selectedTemplate === value,
        command: {
          action: 'set_stt_prompt_template',
          value
        }
      }))
    : [{
        label: 'Only available for local Speech to Text',
        enabled: false
      }]

  const duckingLevelMenu = useDuckingSlider
    ? [{
        label: 'Ducking Level',
        type: 'slider',
        value: duckingLevel,
        min: DUCKING_LEVEL_OPTIONS[0],
        max: DUCKING_LEVEL_OPTIONS[DUCKING_LEVEL_OPTIONS.length - 1],
        step: 0.1,
        command: {
          action: 'set_ducking_level'
        }
      }]
    : DUCKING_LEVEL_OPTIONS.map((value) => ({
        label: duckingLevelMenuLabel(value),
        type: 'radio',
        checked: duckingLevel === value,
        command: {
          action: 'set_ducking_level',
          value
        }
      }))

  return [
    { label: greetingMenuLabel, enabled: false },
    { label: dailyTimeSavedLabel, enabled: false },
    ...sharedInferenceLinkMenuItems(),
    ...accessibilityMenuItems(({ label, action }) => ({ label, command: { action } })),
    {
      label: isActiveDictationPhase(voiceState?.phase) ? 'Stop Dictation' : 'Start Dictation',
      command: {
        action: 'toggle'
      }
    },
    ...callNotesMenuItems(),
    {
      label: 'History',
      submenu: historyMenu
    },
    { type: 'separator' },
    {
      label: 'Output Ducking',
      submenu: [
        {
          label: duckingEnabled ? `Enabled (${duckingPercentLabel()})` : 'Disabled',
          enabled: false
        },
        {
          label: 'Enable Ducking',
          type: 'checkbox',
          checked: duckingEnabled,
          command: {
            action: 'set_ducking_enabled',
            value: !duckingEnabled
          }
        },
        { type: 'separator' },
        ...duckingLevelMenu
      ]
    },
    {
      label: 'Nearby Ducking',
      submenu: [
        {
          label: nearbyDuckingStatusLabel(),
          enabled: false
        },
        {
          label: 'Enable Nearby Ducking',
          type: 'checkbox',
          checked: nearbyDuckingEnabled,
          command: {
            action: 'set_nearby_ducking_enabled',
            value: !nearbyDuckingEnabled
          }
        },
        { type: 'separator' },
        ...sharedInferenceStatusLines().map((label) => ({ label, enabled: false })),
        {
          label: SHARE_SPEECH_MODEL_LABEL,
          type: 'checkbox',
          checked: sharedInferenceHostEnabled,
          command: {
            action: 'set_shared_inference_host',
            value: !sharedInferenceHostEnabled
          }
        },
        {
          label: useSharedSpeechModelLabel(),
          type: 'checkbox',
          checked: sharedInferenceClientEnabled,
          command: {
            action: 'set_shared_inference_client',
            value: !sharedInferenceClientEnabled
          }
        },
        { type: 'separator' },
        {
          label: 'Show Pairing Code',
          command: {
            action: 'start_nearby_pairing'
          }
        },
        {
          label: 'Connect with Code',
          command: {
            action: 'connect_nearby_pairing'
          }
        },
        ...(nearbyDuckingSharedSecret
          ? [{
              type: 'separator'
            }, {
              label: 'Forget Paired Device',
              command: {
                action: 'forget_nearby_pairing'
              }
            }]
          : [])
      ]
    },
    { type: 'separator' },
    {
      label: 'Input Source',
      submenu: inputSourceMenu
    },
    {
      label: sttDeviceMenuTitle(),
      submenu: sttDeviceMenu
    },
    {
      label: 'Speech to Text Model',
      submenu: sttModelMenu
    },
    {
      label: 'Languages You Speak',
      submenu: sttLanguageMenu
    },
    {
      label: 'Speech to Text Template',
      submenu: sttPromptTemplateMenu
    },
    { type: 'separator' },
    ...(process.platform === 'win32'
      ? [{
          label: 'Start at Login',
          type: 'checkbox',
          checked: windowsAutostartEnabled,
          command: {
            action: 'set_windows_autostart',
            value: !windowsAutostartEnabled
          }
        }]
      : []),
    {
      label: 'Improve Text',
      type: 'checkbox',
      checked: rewriteEnabled,
      command: {
        action: 'set_rewrite_enabled',
        value: !rewriteEnabled
      }
    },
    ...(rewriteEnabled
      ? [{
          label: 'Text Improvement Provider',
          submenu: rewriteProviderMenu
        },
        {
          label: 'Text Improvement Model',
          submenu: modelMenu
        },
        {
          label: 'Text Improvement Thinking',
          submenu: rewriteThinkMenu
        },
        {
          label: 'Text Improvement Temperature',
          submenu: rewriteTemperatureMenu
        }]
      : []),
    { type: 'separator' },
    {
      label: 'Dictation Shortcut',
      submenu: hotkeyManagedByEnv()
        ? [{
            label: `Managed by DICTATION_TRAY_HOTKEY: ${formatHotkey(trayHotkey)}`,
            enabled: false
          }]
        : HOTKEY_PRESETS.map((preset) => ({
            label: preset.label,
            type: 'radio',
            checked: trayHotkey === preset.value,
            command: {
              action: 'set_tray_hotkey',
              value: preset.value
            }
          }))
    },
    {
      label: 'Shortcut Mode',
      submenu: [{
        label: 'Press once to start, again to stop',
        type: 'radio',
        checked: shortcutMode === SHORTCUT_MODE_TOGGLE,
        command: {
          action: 'set_shortcut_mode',
          value: SHORTCUT_MODE_TOGGLE
        }
      }, {
        label: shortcutHoldModeMenuLabel(),
        type: 'radio',
        enabled: shortcutHoldModeAvailable(),
        checked: shortcutMode === SHORTCUT_MODE_HOLD,
        command: {
          action: 'set_shortcut_mode',
          value: SHORTCUT_MODE_HOLD
        }
      }]
    },
    ...(process.platform === 'win32'
      ? [{
          label: 'Pause Shortcut in Games',
          type: 'checkbox',
          checked: pauseShortcutInGames,
          command: {
            action: 'set_pause_shortcut_in_games',
            value: !pauseShortcutInGames
          }
        }]
      : []),
    {
      label: 'Submit Shortcut (with Enter)',
      submenu: PROMPT_HOTKEY_PRESETS.map((preset) => ({
        label: preset.label,
        type: 'radio',
        checked: promptTrayHotkey === preset.value,
        command: {
          action: 'set_prompt_hotkey',
          value: preset.value
        }
      }))
    },
    { type: 'separator' },
    {
      label: quickStartMenuLabel,
      command: {
        action: 'open_quick_start'
      }
    },
    {
      label: availableUpdateVersion
        ? `Update Available (${availableUpdateVersion})`
        : 'Check for Updates',
      command: {
        action: 'check_for_updates'
      }
    },
    { type: 'separator' },
    {
      label: 'Quit',
      command: {
        action: 'quit_app'
      }
    }
  ]
}

function buildPreferenceOptions(values = [], labelForValue = (value) => String(value), currentValue = '') {
  return values.map((value) => ({
    label: labelForValue(value),
    value,
    checked: value === currentValue
  }))
}

function buildCommandOptions(options = [], action = '', currentValue = '') {
  return options.map((option) => ({
    label: String(option?.label || '').trim(),
    value: option?.value,
    checked: option?.value === currentValue,
    command: {
      action,
      value: option?.value
    }
  }))
}

function buildGnomePanelPreferencesPayload() {
  const selectedInputDevice = selectedInputSource()
  const inputOptions = [
    {
      label: 'System Default',
      value: '',
      checked: !preferredInputDeviceId,
      command: {
        action: 'set_input_source',
        value: ''
      }
    },
    ...inputDeviceState.available.map((device) => ({
      label: compactText(device.label, 72),
      value: device.deviceId,
      checked: preferredInputDeviceId === device.deviceId,
      command: {
        action: 'set_input_source',
        value: device.deviceId
      }
    }))
  ]

  return {
    quickStart: {
      completed: onboardingCompleted(),
      label: onboardingCompleted() ? 'Open Quick Start' : 'Finish Quick Start',
      command: {
        action: 'open_quick_start'
      }
    },
    inputSource: {
      label: inputSourceMenuLabel(),
      activeLabel: inputDeviceState.activeLabel,
      selectedUnavailable: Boolean(preferredInputDeviceId && inputDeviceState.available.length && !selectedInputDevice),
      error: inputDeviceState.error,
      options: inputOptions,
      setupCommand: {
        action: 'open_input_preview'
      },
      refreshCommand: {
        action: 'refresh_inputs'
      }
    },
    ducking: {
      enabled: duckingEnabled,
      level: duckingLevel,
      options: buildCommandOptions(
        buildPreferenceOptions(DUCKING_LEVEL_OPTIONS, duckingLevelMenuLabel, duckingLevel),
        'set_ducking_level',
        duckingLevel
      ),
      enabledCommand: {
        action: 'set_ducking_enabled',
        value: !duckingEnabled
      }
    },
    nearbyDucking: {
      enabled: nearbyDuckingEnabled,
      paired: Boolean(nearbyDuckingSharedSecret),
      status: nearbyDuckingStatusLabel(),
      enabledCommand: {
        action: 'set_nearby_ducking_enabled',
        value: !nearbyDuckingEnabled
      },
      hostCommand: {
        action: 'start_nearby_pairing'
      },
      connectCommand: {
        action: 'connect_nearby_pairing'
      },
      forgetCommand: nearbyDuckingSharedSecret
        ? {
            action: 'forget_nearby_pairing'
          }
        : null
    },
    stt: {
      supported: sttPreferences.supported,
      templateSupported: sttPreferences.templateSupported,
      deviceOptions: sttPreferences.supported
        ? buildCommandOptions(
          buildPreferenceOptions(sttPreferences.options, sttDeviceMenuLabel, sttPreferences.selectedDevice),
          'set_stt_device',
          sttPreferences.selectedDevice
        )
        : [],
      modelOptions: sttPreferences.supported
        ? buildCommandOptions(
          buildPreferenceOptions(sttPreferences.modelOptions, sttModelMenuOptionLabel, sttPreferences.selectedModel),
          'set_stt_model',
          sttPreferences.selectedModel
        )
        : [],
      languageOptions: sttPreferences.supported
        ? sttPreferences.languageOptions.map((code) => ({
          label: sttLanguageLabel(code),
          value: code,
          checked: sttPreferences.selectedLanguages.includes(code),
          command: {
            action: 'set_stt_language_enabled',
            language: code
          }
        }))
        : [],
      templateOptions: sttPreferences.templateSupported
        ? buildCommandOptions(
          buildPreferenceOptions(sttPreferences.templateOptions, sttPromptTemplateMenuLabel, sttPreferences.selectedTemplate),
          'set_stt_prompt_template',
          sttPreferences.selectedTemplate
        )
        : []
    },
    rewrite: {
      enabled: rewriteEnabled,
      provider: rewriteProviderId(),
      model: currentRewriteModel,
      think: currentRewriteThink,
      temperature: currentRewriteTemperature,
      enabledCommand: {
        action: 'set_rewrite_enabled',
        value: !rewriteEnabled
      },
      providerOptions: buildCommandOptions([{
        label: 'Off (skip text improvement)',
        value: 'none'
      }, {
        label: 'Ollama (local rewrite provider)',
        value: 'ollama'
      }], 'set_rewrite_provider', rewriteProviderId()),
      thinkOptions: buildCommandOptions(['off', 'default', 'on'].map((value) => ({
        label: rewriteThinkMenuOptionLabel(value),
        value
      })), 'set_rewrite_think', normalizeRewriteThink(currentRewriteThink)),
      temperatureOptions: buildCommandOptions(REWRITE_TEMPERATURE_OPTIONS.map((value) => ({
        label: rewriteTemperatureMenuOptionLabel(value),
        value
      })), 'set_rewrite_temperature', normalizeRewriteTemperature(currentRewriteTemperature)),
      modelOptions: rewriteSupportsModelSelection()
        ? rewriteModels.map((model) => ({
          label: String(model?.name || '').trim() || 'unknown',
          value: String(model?.name || '').trim(),
          checked: String(model?.name || '').trim() === currentRewriteModel,
          command: {
            action: 'switch_rewrite_model',
            value: String(model?.name || '').trim()
          }
        }))
        : []
    },
    shortcuts: {
      hotkeyManagedByEnv: hotkeyManagedByEnv(),
      shortcutMode,
      hotkey: trayHotkey,
      promptHotkey: promptTrayHotkey,
      shortcutModeOptions: [{
        label: 'Press once to start, again to stop',
        value: SHORTCUT_MODE_TOGGLE,
        checked: shortcutMode === SHORTCUT_MODE_TOGGLE,
        command: {
          action: 'set_shortcut_mode',
          value: SHORTCUT_MODE_TOGGLE
        }
      }, {
        label: shortcutHoldModeMenuLabel(),
        value: SHORTCUT_MODE_HOLD,
        checked: shortcutMode === SHORTCUT_MODE_HOLD,
        command: {
          action: 'set_shortcut_mode',
          value: SHORTCUT_MODE_HOLD
        }
      }],
      hotkeyOptions: hotkeyManagedByEnv()
        ? []
        : buildCommandOptions(HOTKEY_PRESETS, 'set_tray_hotkey', trayHotkey),
      promptHotkeyOptions: buildCommandOptions(PROMPT_HOTKEY_PRESETS, 'set_prompt_hotkey', promptTrayHotkey)
    }
  }
}

function buildGnomePanelPayload() {
  return {
    version: 1,
    app: APP_NAME,
    updatedAt: Date.now(),
    phase: String(voiceState?.phase || 'idle').trim() || 'idle',
    phaseLabel: phaseLabel().replace('State: ', ''),
    dictating: isActiveDictationPhase(voiceState?.phase),
    // A shared speech link is up: the tray shows its D in blue.
    linked: Boolean(sharedInferenceLinkText()),
    rewriteEnabled: Boolean(rewriteEnabled),
    duckingEnabled: Boolean(duckingEnabled),
    hotkey: trayHotkey,
    promptHotkey: promptTrayHotkey,
    shortcutMode,
    targetWindow: compactText(voiceState?.targetWindow || '', 70),
    note: compactText(voiceState?.note || '', 110),
    error: compactText(voiceState?.error || '', 180),
    nativeOverlay: gnomeNativeOverlayActive(),
    inputLevel: Number(gnomePanelInputLevel.toFixed(3)),
    preferences: buildGnomePanelPreferencesPayload(),
    menu: buildGnomePanelMenu()
  }
}

async function syncGnomePanelState() {
  if (!gnomePanelBridgeEnabled) {
    return
  }
  try {
    await writeFile(GNOME_PANEL_STATE_PATH, JSON.stringify(buildGnomePanelPayload()), { encoding: 'utf8' })
  } catch (error) {
    console.error('[dictray] Failed to sync GNOME panel state:', error?.message || error)
  }
}

function scheduleGnomePanelStateSync(delayMs = 0) {
  if (!gnomePanelBridgeEnabled) {
    return
  }

  const delay = Math.max(0, Number(delayMs) || 0)
  if (delay === 0) {
    if (gnomePanelStateSyncTimer) {
      clearTimeout(gnomePanelStateSyncTimer)
      gnomePanelStateSyncTimer = null
    }
    void syncGnomePanelState()
    return
  }

  if (gnomePanelStateSyncTimer) {
    return
  }

  gnomePanelStateSyncTimer = setTimeout(() => {
    gnomePanelStateSyncTimer = null
    void syncGnomePanelState()
  }, delay)
}

let gnomePanelCommandProcessing = false

// Call notes: records the microphone and system audio of a call, transcribes it
// in segments while it runs, and saves a Markdown transcript at the end.
// macOS only for now: system audio comes from a Core Audio process tap.
function callNotesAvailable() {
  return process.platform === 'darwin' && existsSync(MACOS_SYSTEM_AUDIO_HELPER)
}

function callNotesElapsedLabel() {
  const startedAt = Number(callNotesState.startedAt) || Date.now()
  return formatCallClock((Date.now() - startedAt) / 1000)
}

function callNotesMenuItems() {
  if (!callNotesAvailable()) {
    return []
  }
  const phase = callNotesState.phase
  if (phase === 'recording') {
    const failed = (callNotesState.failedTracks || []).map((track) => (track === 'me' ? 'mic' : 'system audio'))
    const silent = callNotesState.silentTracks || []
    const warning = [
      failed.length ? `, ${failed.join(' and ')} not recording` : '',
      silent.length ? `, nothing heard from ${describeCallTracks(silent)}` : ''
    ].join('')
    return [{
      label: `Stop Call Notes (${callNotesElapsedLabel()}${warning})`,
      command: { action: 'toggle_call_notes' }
    }]
  }
  if (phase === 'finishing') {
    const left = Math.max(0, (callNotesState.segmentsQueued || 0) - (callNotesState.segmentsDone || 0))
    return [{
      label: left > 0 ? `Transcribing Call (${left} left)` : 'Saving Call Notes',
      enabled: false
    }]
  }
  return [
    {
      label: 'Start Call Notes',
      command: { action: 'toggle_call_notes' }
    },
    {
      label: 'Call Notes Options',
      submenu: [
        {
          label: 'Open Call Notes Folder',
          command: { action: 'open_call_notes_folder' }
        },
        {
          label: 'Keep Call Audio',
          type: 'checkbox',
          checked: callNotesKeepAudio,
          command: { action: 'set_call_notes_keep_audio', value: !callNotesKeepAudio }
        }
      ]
    }
  ]
}

function callNotesDir() {
  return path.join(stateDir || path.join(os.tmpdir(), 'dictray'), 'calls')
}

async function openCallNotesFolder() {
  const dir = callNotesDir()
  try {
    await mkdir(dir, { recursive: true })
    await shell.openPath?.(dir)
  } catch (error) {
    showNotification(APP_NAME, `The call notes folder could not be opened: ${compactText(error?.message || String(error), 120)}`)
  }
}

async function setCallNotesKeepAudio(value) {
  callNotesKeepAudio = Boolean(value)
  await saveTraySettings()
  refreshCallNotesMenu()
  showNotification(APP_NAME, callNotesKeepAudio
    ? 'The audio of your next calls will be kept with their notes.'
    : 'Call audio will be deleted once transcribed.')
}

function refreshCallNotesMenu() {
  rebuildMenu()
  void syncMacosMenuState()
}

function callSessionDirName(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

async function toggleCallNotes() {
  if (callNotesState.phase === 'recording') {
    await stopCallNotes()
  } else if (callNotesState.phase === 'idle') {
    await startCallNotes()
  }
}

function callFfmpegBin() {
  return String(process.env.DICTATION_TRAY_CAPTURE_FFMPEG_BIN || runtimeConfig?.stt?.local?.ffmpegBin || 'ffmpeg').trim() || 'ffmpeg'
}

async function startCallNotes() {
  if (!callNotesAvailable() || callRecorder) {
    return
  }
  const sessionDir = path.join(callNotesDir(), callSessionDirName())
  // Plugins follow the call live, so lines must come sooner than every 30 s.
  const segmentSeconds = callNotesSegmentSeconds ||
    (callNotesPlugins.length ? CALL_LIVE_SEGMENT_SECONDS : CALL_SEGMENT_SECONDS)
  try {
    await mkdir(sessionDir, { recursive: true })
    const pluginHost = callNotesPlugins.length ? createCallPluginHostForCall() : null
    callRecorder = createCallRecorder({
      segmentSeconds,
      onEntry: (entry) => pluginHost?.sendLine(entry),
      sessionDir,
      keepAudio: callNotesKeepAudio,
      ffmpegBin: callFfmpegBin(),
      systemAudioHelper: MACOS_SYSTEM_AUDIO_HELPER,
      micDeviceId: preferredInputDeviceId,
      transcribe: (audio, contentType, options) => transcribeDictationAudio(audio, contentType, options),
      onChange: (state) => {
        if (state.errors.length > (callNotesState.errors?.length || 0)) {
          console.error(`[dictray] Call notes: ${state.errors.at(-1)}`)
        }
        const newlyFailed = state.failedTracks.length > (callNotesState.failedTracks?.length || 0)
        const newlySilent = state.silentTracks.filter((track) => !callNotesState.silentTracks?.includes(track))
        callNotesState = state
        refreshCallNotesMenu()
        if (newlySilent.length && state.phase === 'recording') {
          showNotification(APP_NAME, `Nothing heard from ${describeCallTracks(newlySilent)} for a while. Is the call on this Mac, with the right mic selected?`)
          void appendDiagnosticsLog('call-notes-silent', { tracks: newlySilent, trackStats: state.trackStats })
        }
        if (newlyFailed && state.phase === 'recording') {
          handleCallRecorderFailure(state)
        }
      }
    })
    const started = callRecorder.start()
    if (pluginHost) {
      callPluginHost = pluginHost
      pluginHost.start({ sessionDir, startedAt: started.startedAt })
    }
    void appendDiagnosticsLog('call-notes-start', { sessionDir, segmentSeconds, plugins: callNotesPlugins.length })
    showNotification(APP_NAME, 'Recording this call. Let the other participants know.')
  } catch (error) {
    callRecorder = null
    callNotesState = { phase: 'idle' }
    console.error('[dictray] Call notes failed to start:', error?.message || error)
    showNotification(APP_NAME, `Call notes could not start: ${compactText(error?.message || String(error), 120)}`)
    refreshCallNotesMenu()
  }
}

// Warns as soon as a track stops recording. With both gone there is nothing
// left to record, so the call is finished to save what was transcribed.
function handleCallRecorderFailure(state) {
  const detail = compactText(state.errors.at(-1) || '', 120)
  if (state.failedTracks.length >= 2) {
    showNotification(APP_NAME, `Call notes stopped: neither the mic nor system audio is recording. ${detail}`)
    void stopCallNotes()
    return
  }
  const lost = state.failedTracks.includes('me') ? 'Your mic' : 'System audio (the other side)'
  showNotification(APP_NAME, `${lost} is no longer being recorded. ${detail}`)
}

function stopCallNotes() {
  if (!callStopPromise) {
    callStopPromise = finishCallNotes().finally(() => {
      callStopPromise = null
    })
  }
  return callStopPromise
}

async function finishCallNotes() {
  const recorder = callRecorder
  if (!recorder) {
    return null
  }
  const callAudioKept = recorder.keepAudio
  try {
    const result = await recorder.stop()
    endCallPlugins(result)
    clipboard.writeText(result.markdown)
    void appendDiagnosticsLog('call-notes-saved', {
      transcriptPath: result.transcriptPath,
      entries: result.entries.length,
      errors: result.errors.length,
      trackStats: result.trackStats,
      systemAudio: result.systemAudio
    })
    if (callAudioKept) {
      void saveCallAudio(path.dirname(result.transcriptPath))
    }
    const issues = result.errors.length ? ` ${result.errors.length} problem(s); failed segments were kept on disk.` : ''
    const unheard = Object.keys(result.trackStats).filter((track) => !result.trackStats[track].lines)
    const missing = unheard.length ? ` No speech was picked up from ${describeCallTracks(unheard)}.` : ''
    showNotification(APP_NAME, `Call notes saved and copied to the clipboard.${missing}${issues}`)
    if (!isQuitting) {
      if (callNotesAfterSave) {
        void runCallNotesAfterSave(result)
      } else {
        void Promise.resolve(shell.openPath?.(result.transcriptPath)).catch(() => {})
      }
    }
    return result
  } catch (error) {
    endCallPlugins(null)
    console.error('[dictray] Call notes failed to finish:', error?.message || error)
    showNotification(APP_NAME, `Call notes could not be saved: ${compactText(error?.message || String(error), 120)}`)
    return null
  } finally {
    callRecorder = null
    callNotesState = { phase: 'idle' }
    refreshCallNotesMenu()
  }
}

// Runs in the background: the transcript is already saved, and the segments
// stay on disk if joining them fails.
async function saveCallAudio(sessionDir) {
  try {
    const files = await joinCallAudio({ sessionDir, ffmpegBin: callFfmpegBin() })
    void appendDiagnosticsLog('call-audio-saved', { files })
  } catch (error) {
    console.error('[dictray] Call audio could not be joined:', error?.message || error)
    void appendDiagnosticsLog('call-audio-failed', { sessionDir, error: String(error?.message || error) })
    showNotification(APP_NAME, 'The call audio could not be joined; its parts were kept in the call folder.')
  }
}

// Runs after the recorder state is reset, so a new call can start while the
// command (which may wait on a dialog) is still open. Skipped on quit.
async function runCallNotesAfterSave(result) {
  const outcome = await runCallNotesHook({
    command: callNotesAfterSave,
    payload: buildCallNotesHookPayload(result)
  })
  void appendDiagnosticsLog('call-notes-hook', { ok: outcome.ok, code: outcome.code })
  if (outcome.ok) {
    if (outcome.message) {
      showNotification(APP_NAME, compactText(outcome.message, 160))
    }
    return
  }
  console.error('[dictray] Call notes command failed:', outcome.message)
  showNotification(APP_NAME, `Call notes command failed: ${compactText(outcome.message, 120)}`)
  void Promise.resolve(shell.openPath?.(result.transcriptPath)).catch(() => {})
}

async function finishCallNotesForQuit() {
  if (!callRecorder) {
    // The call already stopped, but its plugins may still be wrapping up.
    await finishCallPluginsForQuit()
    return
  }
  // Recording or already finishing, wait for the same stop. Segments not
  // transcribed in time stay on disk, the rest in segments.jsonl.
  await Promise.race([
    stopCallNotes(),
    new Promise((resolve) => setTimeout(resolve, CALL_NOTES_QUIT_TIMEOUT_MS))
  ])
  // The transcript did not finish in time: tell the plugins anyway.
  endCallPlugins(null, { graceMs: CALL_PLUGINS_QUIT_GRACE_MS })
  await finishCallPluginsForQuit()
}

// Plugins that ended with a normal call get the quit grace period, not the
// rest of their 30 s, before they are terminated.
async function finishCallPluginsForQuit() {
  if (!callPluginEndings.size) {
    return
  }
  const pending = Promise.all(callPluginEndings.values())
  let timer = null
  await Promise.race([
    pending,
    new Promise((resolve) => {
      timer = setTimeout(resolve, CALL_PLUGINS_QUIT_GRACE_MS)
    })
  ])
  clearTimeout(timer)
  for (const host of callPluginEndings.keys()) {
    host.hurry()
  }
  await Promise.all(callPluginEndings.values())
}

function createCallPluginHostForCall() {
  const host = createCallPluginHost({
    plugins: callNotesPlugins,
    onPanelChange: (state) => {
      if (callPanelHost === host) {
        syncCallPanel(state)
      }
    },
    onPluginExit: ({ name, expected, code, signal, message }) => {
      void appendDiagnosticsLog('call-plugin-exit', { name, expected, code, signal })
      if (!expected) {
        const detail = message || (signal ? `stopped by ${signal}` : `exited with code ${code}`)
        console.error(`[dictray] Call plugin ${name} stopped: ${detail}`)
        showNotification(APP_NAME, `Call plugin "${name}" stopped: ${compactText(detail, 100)}`)
      }
    },
    log: (line) => console.error(`[dictray] Call plugin ${line}`)
  })
  // A new call takes the panel over; the previous call's cards are cleared.
  callPanelHost = host
  callPanelClosedKeys = null
  syncCallPanel(host.panelState())
  return host
}

// Tells the plugins the call ended. Not awaited by the caller: a plugin may
// take its time to wrap up while the transcript is already handled.
function endCallPlugins(result, { graceMs } = {}) {
  const host = callPluginHost
  if (!host) {
    return
  }
  callPluginHost = null
  // Show the call as ended now: plugins may take a while to exit.
  if (callPanelHost === host) {
    syncCallPanel(host.panelState())
  }
  // Quitting cannot wait for plugins as long as a normal end does.
  if (!graceMs && isQuitting) {
    graceMs = CALL_PLUGINS_QUIT_GRACE_MS
  }
  const durationSeconds = result?.startedAt && result?.stoppedAt ? (result.stoppedAt - result.startedAt) / 1000 : 0
  const ending = host.end(
    { durationSeconds, transcriptPath: result?.transcriptPath || '' },
    graceMs ? { graceMs } : {}
  ).catch((error) => {
    console.error('[dictray] Call plugins failed to end:', error?.message || error)
  }).finally(() => {
    callPluginEndings.delete(host)
  })
  callPluginEndings.set(host, ending)
}

// The floating panel. It opens on the first card, stays hidden from screen
// sharing, and reopens after being closed only when a new card arrives.
function callPanelAvailable() {
  return process.platform === 'darwin' && existsSync(MACOS_CALL_PANEL_HELPER)
}

function syncCallPanel(state) {
  if (!callPanelAvailable()) {
    return
  }
  const keys = state.cards.map((card) => card.key)
  if (!callPanelProcess) {
    const hasNewCard = callPanelClosedKeys
      ? keys.some((key) => !callPanelClosedKeys.has(key))
      : keys.length > 0
    if (!hasNewCard) {
      return
    }
    callPanelClosedKeys = null
    startCallPanel()
  }
  const line = JSON.stringify({
    type: 'state',
    callActive: Boolean(callPluginHost && callPluginHost === callPanelHost),
    ...state
  })
  if (line === callPanelLastState) {
    return
  }
  callPanelLastState = line
  try {
    callPanelProcess?.stdin?.write(`${line}\n`)
  } catch {
    // The helper is gone; the next card starts it again.
  }
}

function startCallPanel() {
  try {
    const helper = spawn(MACOS_CALL_PANEL_HELPER, [], { stdio: ['pipe', 'pipe', 'pipe'] })
    callPanelProcess = helper
    callPanelLastState = ''
    helper.stdin?.on('error', () => {})
    helper.on('error', (error) => {
      console.error('[dictray] Call panel failed:', error?.message || error)
    })
    helper.on('close', () => {
      if (callPanelProcess === helper) {
        callPanelProcess = null
        callPanelLastState = ''
      }
    })
    readline.createInterface({ input: helper.stderr }).on('line', (line) => {
      if (String(line).trim()) {
        console.error(`[dictray] Call panel: ${line}`)
      }
    })
    readline.createInterface({ input: helper.stdout }).on('line', (line) => {
      let event = null
      try {
        event = JSON.parse(line)
      } catch {
        return
      }
      handleCallPanelEvent(event)
    })
  } catch (error) {
    callPanelProcess = null
    console.error('[dictray] Call panel failed to start:', error?.message || error)
  }
}

function handleCallPanelEvent(event = {}) {
  const host = callPanelHost
  if (event.type === 'action' && host) {
    host.sendAction(String(event.key || ''), String(event.action || ''))
  } else if (event.type === 'dismiss' && host) {
    host.dismiss(String(event.key || ''))
  } else if (event.type === 'open' && host) {
    const source = findCardSource(host.panelState().cards, String(event.key || ''), String(event.url || ''))
    if (source) {
      void openCallPanelSource(source)
    }
  } else if (event.type === 'closed') {
    callPanelClosedKeys = new Set((host?.panelState().cards || []).map((card) => card.key))
    stopCallPanel()
  }
}

// Web links open in the browser (their scheme was checked when the card came
// in); files open in their default app, unless they could run something.
async function openCallPanelSource(source) {
  if (source.url) {
    await Promise.resolve(shell.openExternal?.(source.url)).catch(() => {})
    return
  }
  const filePath = stripLineSuffix(source.path)
  const info = await stat(filePath).catch(() => null)
  const action = sourceFileAction(filePath, info)
  if (action === 'open') {
    await Promise.resolve(shell.openPath?.(filePath)).catch(() => {})
  } else if (action === 'reveal') {
    await Promise.resolve(shell.showItemInFolder?.(filePath)).catch(() => {})
  }
}

function stopCallPanel() {
  const helper = callPanelProcess
  callPanelProcess = null
  callPanelLastState = ''
  if (helper && !helper.killed) {
    try {
      helper.stdin?.end()
      helper.kill()
    } catch {
      // Already gone.
    }
  }
}

async function handleExternalMenuCommand(command = {}) {
  const action = String(command?.action || '').trim()
  void appendDiagnosticsLog('external-menu-command', {
    action,
    hasValue: command?.value !== undefined
  })

  switch (action) {
    case 'toggle': {
      const now = Date.now()
      if ((now - gnomePanelLastToggleMs) < 400) {
        break
      }
      gnomePanelLastToggleMs = now
      const overridePressEnter = Boolean(command?.value?.pressEnterAfterInsert)
      void toggleDictationCapture({
        pressEnterAfterInsert: overridePressEnter
      })
      break
    }
    case 'start':
      if (voiceState.phase !== 'listening') {
        void startDictationCapture()
      }
      break
    case 'stop':
      void stopOrCancelActiveDictation()
      break
    case 'cancel':
      void cancelDictationCapture('Dictation was cancelled.')
      break
    case 'copy_history':
      clipboard.writeText(String(command?.value || ''))
      showNotification(APP_NAME, 'Saved text copied to clipboard.')
      break
    case 'set_rewrite_enabled':
      void updateRewriteEnabled(Boolean(command?.value))
      break
    case 'set_windows_autostart':
      void updateWindowsAutostart(Boolean(command?.value))
      break
    case 'check_for_updates':
      void runUpdateCheck({ announce: true }).catch((error) => {
        void appendDiagnosticsLog('update-check-error', { reason: String(error?.message || error) })
      })
      break
    case 'set_press_enter_after_insert':
      void updatePressEnterAfterInsert(Boolean(command?.value))
      break
    case 'set_shortcut_mode':
      void updateShortcutMode(command?.value)
      break
    case 'set_pause_shortcut_in_games':
      void updatePauseShortcutInGames(command?.value)
      break
    case 'set_rewrite_provider':
      void updateRewriteProvider(command?.value)
      break
    case 'set_ducking_enabled':
      void updateDuckingEnabled(Boolean(command?.value))
      break
    case 'set_ducking_level':
      void updateDuckingLevel(command?.value)
      break
    case 'set_nearby_ducking_enabled':
      void updateNearbyDuckingEnabled(Boolean(command?.value))
      break
    case 'start_nearby_pairing':
      void startNearbyDuckingPairingHost()
      break
    case 'request_accessibility':
      openAccessibilityOnboarding()
      break
    case 'connect_nearby_pairing':
      void connectNearbyDuckingPairing()
      break
    case 'forget_nearby_pairing':
      void forgetNearbyDuckingPairing()
      break
    case 'set_shared_inference_host':
      void updateSharedInferenceHost(Boolean(command?.value))
      break
    case 'set_shared_inference_client':
      void updateSharedInferenceClient(Boolean(command?.value))
      break
    case 'switch_rewrite_model':
      if (String(command?.value || '').trim()) {
        void switchRewriteModel(String(command.value).trim())
      }
      break
    case 'set_rewrite_think':
      void updateRewriteThink(command?.value)
      break
    case 'set_rewrite_temperature':
      void updateRewriteTemperature(command?.value)
      break
    case 'open_input_preview':
      void openInputSourceWindow()
      break
    case 'set_input_source':
      void updateInputSourcePreference(command?.value)
      break
    case 'refresh_inputs':
      void refreshInputSources()
      break
    case 'set_stt_device':
      void updateSttPreferences({ sttDevice: command?.value })
      break
    case 'enable_gpu_acceleration':
      void enableGpuAcceleration()
      break
    case 'set_stt_model':
      void updateSttPreferences({ sttModel: command?.value })
      break
    case 'set_stt_language_enabled':
      void setSttLanguageEnabled(command?.language, command?.value)
      break
    case 'set_stt_prompt_template':
      void updateSttPromptTemplate(command?.value)
      break
    case 'set_tray_hotkey':
      void updateTrayHotkey(command?.value)
      break
    case 'set_prompt_hotkey':
      void updatePromptTrayHotkey(command?.value)
      break
    case 'open_quick_start':
      void openOnboardingWindow({ markSeen: true })
      break
    case 'toggle_call_notes':
      void toggleCallNotes()
      break
    case 'open_call_notes_folder':
      void openCallNotesFolder()
      break
    case 'set_call_notes_keep_audio':
      void setCallNotesKeepAudio(command?.value)
      break
    case 'quit_app':
      app.quit()
      break
    default:
      break
  }
}

async function processGnomePanelCommand() {
  if (!gnomePanelBridgeEnabled || gnomePanelCommandProcessing) {
    return
  }
  gnomePanelCommandProcessing = true
  try {
    await processGnomePanelCommandInner()
  } finally {
    gnomePanelCommandProcessing = false
  }
}

async function processGnomePanelCommandInner() {
  let rawCommand = ''
  try {
    rawCommand = await readFile(GNOME_PANEL_COMMAND_PATH, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.error('[dictray] Failed to read GNOME panel command file:', error?.message || error)
    }
    return
  }
  if (!String(rawCommand || '').trim()) {
    await unlink(GNOME_PANEL_COMMAND_PATH).catch(() => {})
    return
  }

  // Delete before processing to avoid re-reading the same command
  await unlink(GNOME_PANEL_COMMAND_PATH).catch(() => {})

  let command = {}
  try {
    command = JSON.parse(String(rawCommand || '').trim())
  } catch {
    return
  }

  await handleExternalMenuCommand(command)
}

async function initGnomePanelBridge() {
  if (process.platform !== 'linux' || !isGnomeSession()) {
    return false
  }

  try {
    await mkdir(GNOME_PANEL_DIR, { recursive: true })
  } catch (error) {
    console.error('[dictray] Failed to prepare GNOME panel state directory:', error?.message || error)
    return false
  }

  gnomePanelBridgeEnabled = true
  if (!gnomePanelPollTimer) {
    gnomePanelPollTimer = setInterval(() => {
      void processGnomePanelCommand().catch(() => {})
    }, GNOME_PANEL_POLL_INTERVAL_MS)
  }

  if (!gnomePanelCommandWatcher) {
    try {
      gnomePanelCommandWatcher = fsWatch(GNOME_PANEL_DIR, { persistent: false }, (eventType, filename) => {
        if (filename === 'command.json') {
          void processGnomePanelCommand().catch(() => {})
        }
      })
      gnomePanelCommandWatcher.on('error', () => {})
    } catch {
      // fs.watch not supported on this filesystem — poll timer is the fallback
    }
  }

  await syncGnomePanelState()
  return true
}

function stopGnomePanelBridge() {
  if (gnomePanelPollTimer) {
    clearInterval(gnomePanelPollTimer)
    gnomePanelPollTimer = null
  }
  if (gnomePanelCommandWatcher) {
    gnomePanelCommandWatcher.close()
    gnomePanelCommandWatcher = null
  }
  if (gnomePanelStateSyncTimer) {
    clearTimeout(gnomePanelStateSyncTimer)
    gnomePanelStateSyncTimer = null
  }
  gnomePanelBridgeEnabled = false

  try {
    writeFileSync(GNOME_PANEL_STATE_PATH, JSON.stringify({ version: 1, quit: true }), 'utf8')
  } catch {
    // best-effort — the process is exiting
  }
}

function buildMacosMenuPayload() {
  const payload = buildGnomePanelPayload()
  return {
    ...payload,
    platform: 'darwin',
    // A call is being recorded: the menu-bar icon carries a red dot.
    callRecording: callNotesState.phase === 'recording',
    menu: buildDetailedControlMenu({ duckingSlider: true })
  }
}

async function syncMacosMenuState() {
  if (!macosMenuBridgeEnabled) {
    return
  }
  try {
    await writeFile(MACOS_MENU_STATE_PATH, JSON.stringify(buildMacosMenuPayload()), { encoding: 'utf8' })
  } catch (error) {
    console.error('[dictray] Failed to sync macOS menu state:', error?.message || error)
  }
}

async function processMacosMenuCommand() {
  if (!macosMenuBridgeEnabled || macosMenuCommandProcessing) {
    return
  }
  macosMenuCommandProcessing = true
  try {
    let rawCommand = ''
    try {
      rawCommand = await readFile(MACOS_MENU_COMMAND_PATH, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        console.error('[dictray] Failed to read macOS menu command file:', error?.message || error)
      }
      return
    }
    await unlink(MACOS_MENU_COMMAND_PATH).catch(() => {})
    if (!String(rawCommand || '').trim()) {
      return
    }

    let command = {}
    try {
      command = JSON.parse(String(rawCommand || '').trim())
    } catch {
      return
    }
    await handleExternalMenuCommand(command)
  } finally {
    macosMenuCommandProcessing = false
  }
}

async function initMacosMenuBarBridge() {
  if (process.platform !== 'darwin') {
    return false
  }

  try {
    await mkdir(MACOS_MENU_DIR, { recursive: true })
    await mkdir(MACOS_ONBOARDING_DIR, { recursive: true })
  } catch (error) {
    console.error('[dictray] Failed to prepare macOS menu state directory:', error?.message || error)
    return false
  }

  macosMenuBridgeEnabled = true
  await syncMacosMenuState()
  await syncMacosOnboardingState().catch(() => null)

  if (!macosMenuProcess || macosMenuProcess.killed) {
    try {
      macosMenuProcess = spawn(MACOS_MENU_HELPER, [MACOS_MENU_STATE_PATH, MACOS_MENU_COMMAND_PATH], {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true
      })
      const stderr = readline.createInterface({ input: macosMenuProcess.stderr })
      stderr.on('line', (line) => {
        const message = String(line || '').trim()
        if (message) {
          console.error(`[dictray] macOS menu bar: ${message}`)
        }
      })
      const helper = macosMenuProcess
      helper.on('exit', (code) => {
        if (macosMenuProcess === helper) {
          macosMenuProcess = null
        }
        if (!isQuitting) {
          console.error(`[dictray] macOS menu bar helper exited with code ${code ?? 0}.`)
        }
      })
      helper.on('error', (error) => {
        if (macosMenuProcess === helper) {
          macosMenuProcess = null
        }
        console.error('[dictray] Failed to start macOS menu bar helper:', error?.message || error)
      })
    } catch (error) {
      console.error('[dictray] Failed to launch macOS menu bar helper:', error?.message || error)
    }
  }

  if (!macosMenuPollTimer) {
    macosMenuPollTimer = setInterval(() => {
      void processMacosMenuCommand().catch(() => {})
      void processMacosOnboardingCommand().catch(() => {})
    }, MACOS_MENU_POLL_INTERVAL_MS)
  }

  if (!macosMenuCommandWatcher) {
    try {
      macosMenuCommandWatcher = fsWatch(MACOS_MENU_DIR, { persistent: false }, (_eventType, filename) => {
        if (filename === path.basename(MACOS_MENU_COMMAND_PATH)) {
          void processMacosMenuCommand().catch(() => {})
        }
      })
      macosMenuCommandWatcher.on('error', () => {})
    } catch {
      macosMenuCommandWatcher = null
    }
  }

  if (!macosOnboardingCommandWatcher) {
    try {
      macosOnboardingCommandWatcher = fsWatch(MACOS_ONBOARDING_DIR, { persistent: false }, (_eventType, filename) => {
        if (filename === path.basename(MACOS_ONBOARDING_COMMAND_PATH)) {
          void processMacosOnboardingCommand().catch(() => {})
        }
      })
      macosOnboardingCommandWatcher.on('error', () => {})
    } catch {
      macosOnboardingCommandWatcher = null
    }
  }

  return true
}

function stopMacosMenuBarBridge() {
  if (macosMenuPollTimer) {
    clearInterval(macosMenuPollTimer)
    macosMenuPollTimer = null
  }
  if (macosMenuCommandWatcher) {
    macosMenuCommandWatcher.close()
    macosMenuCommandWatcher = null
  }
  if (macosOnboardingCommandWatcher) {
    macosOnboardingCommandWatcher.close()
    macosOnboardingCommandWatcher = null
  }
  if (macosMenuProcess && !macosMenuProcess.killed) {
    try {
      macosMenuProcess.kill()
    } catch {
      // ignore
    }
  }
  macosMenuProcess = null
  if (macosOnboardingProcess && !macosOnboardingProcess.killed) {
    try {
      macosOnboardingProcess.kill()
    } catch {
      // ignore
    }
  }
  macosOnboardingProcess = null
  if (macosOverlayProcess && !macosOverlayProcess.killed) {
    try {
      macosOverlayProcess.kill()
    } catch {
      // ignore
    }
  }
  macosOverlayProcess = null
  macosOverlayEnabled = false
  stopCallPanel()
  stopWindowsVoiceOverlayBridge()
  macosOverlayLastPayload = ''
  macosMenuBridgeEnabled = false

  try {
    writeFileSync(MACOS_MENU_STATE_PATH, JSON.stringify({ version: 1, quit: true }), 'utf8')
  } catch {
    // best-effort — the process is exiting
  }
  try {
    writeFileSync(MACOS_ONBOARDING_STATE_PATH, JSON.stringify({ version: 1, quit: true }), 'utf8')
  } catch {
    // best-effort — the process is exiting
  }
  try {
    writeFileSync(MACOS_OVERLAY_STATE_PATH, JSON.stringify({ version: 1, quit: true }), 'utf8')
  } catch {
    // best-effort — the process is exiting
  }
  try {
    if (process.platform === 'win32') {
      writeFileSync(WINDOWS_OVERLAY_STATE_PATH, JSON.stringify({ version: 1, quit: true }), 'utf8')
    }
  } catch {
    // best-effort — the process is exiting
  }
}

function buildWindowsTrayPayload() {
  const payload = buildGnomePanelPayload()
  return {
    ...payload,
    // The Windows tray host shows this as the icon's tooltip.
    phaseLabel: trayPhaseWithLink(),
    platform: 'win32',
    menu: buildDetailedControlMenu()
  }
}

async function syncWindowsTrayState() {
  if (!windowsTrayBridgeEnabled) {
    return
  }
  windowsTrayStatusWriter ||= createStatusFileWriter(WINDOWS_TRAY_STATE_PATH, (error) => {
    void appendDiagnosticsLog('tray-sync-error', {
      error: String(error?.message || error)
    })
  })
  try {
    await windowsTrayStatusWriter(JSON.stringify(buildWindowsTrayPayload()))
  } catch (error) {
    void appendDiagnosticsLog('tray-sync-error', {
      error: String(error?.message || error)
    })
  }
}

async function processWindowsTrayCommand() {
  if (!windowsTrayBridgeEnabled || windowsTrayCommandProcessing) {
    return
  }
  windowsTrayCommandProcessing = true
  try {
    let rawCommand = ''
    try {
      rawCommand = await readFile(WINDOWS_TRAY_COMMAND_PATH, 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        console.error('[dictray] Failed to read Windows tray command file:', error?.message || error)
      }
      return
    }
    await unlink(WINDOWS_TRAY_COMMAND_PATH).catch(() => {})
    if (!String(rawCommand || '').trim()) {
      return
    }

    let command = {}
    try {
      command = JSON.parse(String(rawCommand || '').trim())
    } catch {
      return
    }
    await handleExternalMenuCommand(command)
  } finally {
    windowsTrayCommandProcessing = false
  }
}

async function initWindowsTrayBridge() {
  if (process.platform !== 'win32') {
    return false
  }

  try {
    await mkdir(WINDOWS_TRAY_DIR, { recursive: true })
    await access(WINDOWS_TRAY_HELPER)
  } catch (error) {
    console.error('[dictray] Windows tray helper is unavailable:', error?.message || error)
    void appendDiagnosticsLog('windows-tray-error', {
      stage: 'helper-unavailable',
      helper: WINDOWS_TRAY_HELPER,
      error: String(error?.message || error)
    })
    return false
  }

  windowsTrayBridgeEnabled = true
  await syncWindowsTrayState()

  if (!windowsTrayProcess || windowsTrayProcess.killed) {
    try {
      windowsTrayProcess = spawn(WINDOWS_TRAY_HELPER, [WINDOWS_TRAY_STATE_PATH, WINDOWS_TRAY_COMMAND_PATH, APP_ICON_ICO_PATH, String(process.pid)], {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true
      })
      if (windowsTrayProcess.stderr) {
        const stderr = readline.createInterface({ input: windowsTrayProcess.stderr })
        stderr.on('line', (line) => {
          const message = String(line || '').trim()
          if (message) {
            console.error(`[dictray] Windows tray helper: ${message}`)
          }
        })
      }
      const helper = windowsTrayProcess
      helper.on('exit', (code) => {
        if (windowsTrayProcess === helper) {
          windowsTrayProcess = null
        }
        if (!isQuitting) {
          console.error(`[dictray] Windows tray helper exited with code ${code ?? 0}.`)
          void appendDiagnosticsLog('windows-tray-error', {
            stage: 'helper-exited',
            code: code ?? 0
          })
        }
      })
      helper.on('error', (error) => {
        if (windowsTrayProcess === helper) {
          windowsTrayProcess = null
        }
        console.error('[dictray] Failed to start Windows tray helper:', error?.message || error)
        void appendDiagnosticsLog('windows-tray-error', {
          stage: 'helper-spawn',
          error: String(error?.message || error)
        })
      })
    } catch (error) {
      console.error('[dictray] Failed to launch Windows tray helper:', error?.message || error)
      windowsTrayBridgeEnabled = false
      return false
    }
  }

  if (!windowsTrayPollTimer) {
    windowsTrayPollTimer = setInterval(() => {
      void processWindowsTrayCommand().catch(() => {})
    }, WINDOWS_TRAY_POLL_INTERVAL_MS)
  }

  if (!windowsTrayCommandWatcher) {
    try {
      windowsTrayCommandWatcher = fsWatch(WINDOWS_TRAY_DIR, { persistent: false }, (_eventType, filename) => {
        if (filename === path.basename(WINDOWS_TRAY_COMMAND_PATH)) {
          void processWindowsTrayCommand().catch(() => {})
        }
      })
      windowsTrayCommandWatcher.on('error', () => {})
    } catch {
      windowsTrayCommandWatcher = null
    }
  }

  return true
}

function stopWindowsTrayBridge() {
  if (windowsTrayPollTimer) {
    clearInterval(windowsTrayPollTimer)
    windowsTrayPollTimer = null
  }
  if (windowsTrayCommandWatcher) {
    windowsTrayCommandWatcher.close()
    windowsTrayCommandWatcher = null
  }
  if (windowsTrayProcess && !windowsTrayProcess.killed) {
    try {
      windowsTrayProcess.kill()
    } catch {
      // ignore
    }
  }
  windowsTrayProcess = null
  windowsTrayBridgeEnabled = false

  try {
    writeFileSync(WINDOWS_TRAY_STATE_PATH, JSON.stringify({ version: 1, quit: true }), 'utf8')
  } catch {
    // best-effort — the process is exiting
  }
  stopWindowsOnboardingWindow()
}

function audioExtensionForMimeType(value) {
  const mimeType = String(value || '').split(';', 1)[0].trim().toLowerCase()
  switch (mimeType) {
    case 'audio/webm':
      return '.webm'
    case 'audio/ogg':
      return '.ogg'
    case 'audio/wav':
    case 'audio/x-wav':
      return '.wav'
    case 'audio/mp4':
    case 'audio/m4a':
      return '.m4a'
    case 'audio/mpeg':
      return '.mp3'
    default:
      return '.bin'
  }
}

function formatCount(value) {
  return Math.max(0, Math.floor(Number(value) || 0)).toLocaleString('en-US')
}

function clampUnitInterval(value) {
  if (!Number.isFinite(value)) {
    return 0
  }
  return Math.max(0, Math.min(1, Number(value)))
}

function clampNumber(value, min, max) {
  return Math.max(min, Math.min(max, value))
}

function normalizeDuckingEnabled(value) {
  return value === undefined ? true : Boolean(value)
}

function normalizeDuckingLevel(value) {
  const level = clampUnitInterval(Number(value))
  if (!level) {
    return 0
  }

  let best = DUCKING_LEVEL_OPTIONS[0]
  let bestDistance = Math.abs(best - level)
  for (const option of DUCKING_LEVEL_OPTIONS.slice(1)) {
    const distance = Math.abs(option - level)
    if (distance < bestDistance) {
      best = option
      bestDistance = distance
    }
  }
  return best
}

function duckingPercentLabel(value = duckingLevel) {
  return `${Math.round(clampUnitInterval(value) * 100)}%`
}

function rewriteThinkMenuOptionLabel(value) {
  switch (normalizeRewriteThink(value)) {
    case 'off':
      return 'Off (fast, no extra creativity)'
    case 'default':
      return 'Default (balanced)'
    case 'on':
      return 'On (more effort, sometimes better phrasing)'
    default:
      return rewriteThinkMenuLabel(value)
  }
}

function rewriteTemperatureMenuOptionLabel(value) {
  const numeric = normalizeRewriteTemperature(value)
  switch (numeric) {
    case 0:
      return '0.0 (Strict and deterministic, almost no guesswork)'
    case 0.1:
      return '0.1 (Very focused and predictable)'
    case 0.2:
      return '0.2 (Straightforward, slight flexibility)'
    case 0.3:
      return '0.3 (Balanced cleanup and fluency)'
    case 0.5:
      return '0.5 (Freer wording, still close to source)'
    case 0.7:
      return '0.7 (Creative phrasing, keep meaning)'
    case 1:
      return '1.0 (Most freeform, biggest variation)'
    default:
      return `${numeric.toFixed(1)} (Moderate variation)`
  }
}

function duckingLevelMenuLabel(value) {
  const percent = duckingPercentLabel(value)
  if (value <= 0.2) {
    return `Duck To ${percent} (low)`
  }
  if (value <= 0.5) {
    return `Duck To ${percent} (medium)`
  }
  if (value <= 0.8) {
    return `Duck To ${percent} (high)`
  }
  return `Duck To ${percent} (very high)`
}

function hotkeyManagedByEnv() {
  return Boolean(String(process.env.DICTATION_TRAY_HOTKEY || '').trim())
}

function normalizeTrayHotkey(value) {
  const normalized = String(value || '').trim()
  if (HOTKEY_PRESETS.some((preset) => preset.value === normalized)) {
    return normalized
  }
  return DEFAULT_HOTKEY
}

function normalizePromptHotkey(value) {
  const normalized = String(value || '').trim()
  if (PROMPT_HOTKEY_PRESETS.some((preset) => preset.value === normalized)) {
    return normalized
  }
  return DEFAULT_PROMPT_HOTKEY
}

function formatHotkey(value) {
  return String(value || DEFAULT_HOTKEY)
    .replace(/CommandOrControl/g, 'Ctrl')
}

function normalizeRewriteThink(value) {
  const normalized = String(value || '').trim().toLowerCase()
  if (['on', 'true', 'enabled', 'enable', '1'].includes(normalized)) {
    return 'on'
  }
  if (['off', 'false', 'disabled', 'disable', '0', 'none'].includes(normalized)) {
    return 'off'
  }
  return 'default'
}

function rewriteThinkMenuLabel(value) {
  switch (normalizeRewriteThink(value)) {
    case 'on':
      return 'On'
    case 'off':
      return 'Off'
    default:
      return 'Default'
  }
}

function normalizeRewriteTemperature(value) {
  const numeric = Number(value)
  if (!Number.isFinite(numeric)) {
    return 0.1
  }

  let best = REWRITE_TEMPERATURE_OPTIONS[0]
  let bestDistance = Math.abs(best - numeric)
  for (const option of REWRITE_TEMPERATURE_OPTIONS.slice(1)) {
    const distance = Math.abs(option - numeric)
    if (distance < bestDistance) {
      best = option
      bestDistance = distance
    }
  }
  return best
}

function rewriteTemperatureLabel(value = currentRewriteTemperature) {
  return normalizeRewriteTemperature(value).toFixed(1)
}

function normalizeInputDeviceId(value) {
  return String(value || '').trim()
}

function normalizeInputPermission(value) {
  const normalized = String(value || '').trim().toLowerCase()
  if (normalized === 'granted' || normalized === 'denied' || normalized === 'prompt') {
    return normalized
  }
  return 'unknown'
}

function normalizeAvailableInputDevices(values) {
  const devices = []
  const seen = new Set()
  let unnamedIndex = 0

  for (const value of Array.isArray(values) ? values : []) {
    const deviceId = normalizeInputDeviceId(value?.deviceId)
    const groupId = String(value?.groupId || '').trim()
    const label = compactText(String(value?.label || '').trim() || `Microphone ${unnamedIndex + 1}`, 64)
    const key = deviceId || `${groupId}:${label}`
    if (!key || seen.has(key)) {
      continue
    }
    seen.add(key)
    devices.push({
      deviceId,
      groupId,
      label
    })
    unnamedIndex += 1
  }

  return devices
}

function selectedInputSource() {
  return inputDeviceState.available.find((device) => device.deviceId === preferredInputDeviceId) || null
}

function captureBackendId() {
  return String(runtimeConfig?.capture?.backend || CAPTURE_BACKEND_NATIVE).trim().toLowerCase() || CAPTURE_BACKEND_NATIVE
}

function inputSourceMenuLabel() {
  if (preferredInputDeviceId) {
    if (!inputDeviceState.available.length) {
      return 'Selected microphone'
    }
    return selectedInputSource()?.label || 'Selected microphone unavailable'
  }

  const activeLabel = compactText(inputDeviceState.activeLabel || '', 40)
  return activeLabel ? `System Default (${activeLabel})` : 'System Default'
}

function inputSourcePrimaryActionLabel() {
  if (process.platform === 'darwin') {
    return 'Refresh Microphones'
  }
  return linuxNativeUtilityWindowsEnabled() ? 'Open Microphone Setup' : 'Open Live Preview'
}

function runtimeSttDevicePreference(value) {
  return normalizeSttDevicePreference(value) || STT_DEVICE_CPU
}

function runtimeSttDeviceOptions(values) {
  const options = Array.isArray(values)
    ? values
      .map((value) => runtimeSttDevicePreference(value))
      .filter(Boolean)
    : []
  return options.length ? [...new Set(options)] : [STT_DEVICE_CPU]
}

function applySttPromptTemplateToConfig(templateId) {
  if (!runtimeConfig?.stt?.local) {
    return
  }

  const initialPrompt = sttPromptTextForPreferences(templateId, sttPreferences.selectedPromptContext)
  runtimeConfig.stt.local.initialPrompt = initialPrompt
  if (speech?.config?.stt?.local) {
    speech.config.stt.local.initialPrompt = initialPrompt
  }
}

function sttLanguageLabel(code) {
  return STT_LANGUAGE_OPTIONS.find((option) => option.code === code)?.label || String(code || '')
}

function sttLanguagesLabel(languages) {
  const normalized = normalizeSttLanguages(languages)
  if (normalized.length > 1) {
    return `Auto-detect: ${normalized.map(sttLanguageLabel).join(' / ')}`
  }
  return sttLanguageLabel(normalized[0] || STT_LANGUAGE_EN)
}

// The daemon forces a single code and detects among a comma-separated list
// on each dictation.
function applySttLanguagesToConfig(languages) {
  const runtimeLanguage = normalizeSttLanguages(languages).join(',') || STT_LANGUAGE_EN
  if (runtimeConfig?.stt?.local) {
    runtimeConfig.stt.local.language = runtimeLanguage
  }
  if (speech?.config?.stt?.local) {
    speech.config.stt.local.language = runtimeLanguage
  }
}

async function setSttLanguageEnabled(code, enabled) {
  const language = normalizeSttLanguages([code])[0]
  if (!language) {
    return
  }
  const current = normalizeSttLanguages(sttPreferences.selectedLanguages)
  const next = normalizeSttLanguages(enabled ? [...current, language] : current.filter((item) => item !== language))
  if (!next.length) {
    showNotification(APP_NAME, 'Keep at least one language you speak.')
    rebuildMenu()
    return
  }
  if (next.join(',') === current.join(',')) {
    return
  }
  await updateSttPreferences({ sttLanguages: next })
}

function speechEffortLabel(value) {
  switch (normalizeSpeechEffort(value)) {
    case SPEECH_EFFORT_LOW:
      return 'Low (Faster)'
    case SPEECH_EFFORT_HIGH:
      return 'High (Quality)'
    case SPEECH_EFFORT_MID:
    default:
      return 'Mid (Balanced)'
  }
}

function runtimeSttModelPreference(value) {
  return normalizeSttModelPreference(value) || ''
}

function applySttRuntimePatchToConfig(runtimePatch = {}) {
  if (!runtimeConfig?.stt?.local) {
    return
  }

  if (runtimePatch.device !== undefined && String(runtimePatch.device || '').trim()) {
    runtimeConfig.stt.local.device = String(runtimePatch.device || '').trim()
  }
  if (runtimePatch.computeType !== undefined && String(runtimePatch.computeType || '').trim()) {
    runtimeConfig.stt.local.computeType = String(runtimePatch.computeType || '').trim()
  }
  if (runtimePatch.model !== undefined && String(runtimePatch.model || '').trim()) {
    runtimeConfig.stt.local.model = String(runtimePatch.model || '').trim()
  }
}

function sttRuntimeMatchesPatch(runtime = {}, runtimePatch = {}) {
  const sameDevice = runtimePatch.device === undefined
    || String(runtime.device || '').trim().toLowerCase() === String(runtimePatch.device || '').trim().toLowerCase()
  const sameComputeType = runtimePatch.computeType === undefined
    || String(runtime.computeType || '').trim().toLowerCase() === String(runtimePatch.computeType || '').trim().toLowerCase()
  const sameModel = runtimePatch.model === undefined
    || String(runtime.model || '').trim() === String(runtimePatch.model || '').trim()
  return sameDevice && sameComputeType && sameModel
}

function normalizeRewriteEnabled(value) {
  return value === undefined ? true : Boolean(value)
}

function normalizeShortcutMode(value) {
  const normalized = String(value || '').trim().toLowerCase()
  if (normalized === SHORTCUT_MODE_HOLD || normalized === 'push_to_talk' || normalized === 'push-to-talk') {
    return SHORTCUT_MODE_HOLD
  }
  return SHORTCUT_MODE_TOGGLE
}

function shortcutModeLabel(value = shortcutMode) {
  return normalizeShortcutMode(value) === SHORTCUT_MODE_HOLD
    ? 'Hold to dictate'
    : 'Press once to start, again to stop'
}

function shortcutHoldModeAvailable() {
  return Boolean(shortcutReleaseEventsAvailable)
}

function setShortcutReleaseEventsAvailable(value) {
  const nextValue = Boolean(value)
  if (shortcutReleaseEventsAvailable === nextValue) {
    return
  }
  shortcutReleaseEventsAvailable = nextValue
  rebuildMenu()
}

function shortcutHoldModeMenuLabel() {
  return shortcutHoldModeAvailable()
    ? 'Hold to dictate'
    : 'Hold to dictate (native shortcut helper required)'
}

function nowMs(startedAt) {
  return Math.max(0, Math.round(performance.now() - startedAt))
}

function showNotification(title, body) {
  void appendDiagnosticsLog('notification', {
    title: String(title || '').trim(),
    body: String(body || '').trim()
  })
  if (!Notification.isSupported()) {
    return
  }
  new Notification({
    title,
    body,
    icon: appIcon()
  }).show()
}

function maybePlayCaptureEarcon(kind) {
  const normalizedKind = String(kind || '').trim().toLowerCase()
  if (process.platform === 'darwin' && ['listen', 'submit'].includes(normalizedKind)) {
    return
  }
  if (captureBackendId() !== 'native' || !earconPlayer) {
    return
  }
  void earconPlayer.play(normalizedKind).then((result) => {
    void appendDiagnosticsLog('earcon-result', { kind: normalizedKind, result: result || null })
  }).catch((error) => {
    void appendDiagnosticsLog('earcon-error', { kind: normalizedKind, error: String(error?.message || error) })
    console.error('[dictray] Failed to play earcon:', error?.message || error)
  })
}

function notifySttReady() {
  showNotification(APP_NAME, `${SPEECH_TO_TEXT_LABEL} is ready.`)
}

function maybeNotifySttBlocked(message, minIntervalMs = 4000) {
  const now = Date.now()
  if ((now - lastSttBlockedNotificationAt) < minIntervalMs) {
    return
  }
  lastSttBlockedNotificationAt = now
  showNotification(APP_NAME, message)
}

function providerUsesHttpStt() {
  const providerId = String(speech?.id || runtimeConfig?.stt?.provider || '').trim().toLowerCase()
  return providerId === 'http'
}

function sttDiagnosticSnapshot(health = latestHealth.stt) {
  if (!health) {
    return null
  }

  return {
    provider: String(health?.providerId || health?.provider || runtimeConfig?.stt?.provider || '').trim(),
    message: String(health?.error || '').trim(),
    detail: String(health?.detail || '').trim(),
    pythonBin: String(health?.pythonBin || runtimeConfig?.stt?.local?.pythonBin || '').trim(),
    daemonScript: String(health?.daemonScript || runtimeConfig?.stt?.local?.daemonScript || '').trim(),
    transcribeScript: String(health?.transcribeScript || runtimeConfig?.stt?.local?.transcribeScript || '').trim(),
    model: String(health?.model || runtimeConfig?.stt?.local?.model || '').trim(),
    modelDir: String(health?.modelDir || runtimeConfig?.stt?.local?.modelDir || '').trim(),
    device: String(health?.device || runtimeConfig?.stt?.local?.device || '').trim(),
    computeType: String(health?.computeType || runtimeConfig?.stt?.local?.computeType || '').trim(),
    bundledRuntimeDir: String(process.env.DICTATION_TRAY_BUNDLED_RUNTIME_DIR || '').trim(),
    stateDir: String(stateDir || '').trim()
  }
}

function logSttDiagnostic(context, health = latestHealth.stt, force = false) {
  if (!health || health.ok) {
    return
  }

  const snapshot = {
    context,
    ...sttDiagnosticSnapshot(health)
  }
  const signature = JSON.stringify(snapshot)
  if (!force && signature === lastSttDiagnosticSignature) {
    return
  }
  lastSttDiagnosticSignature = signature

  console.error('[dictray] Speech to Text diagnostic:', snapshot)
  if (snapshot.detail) {
    console.error(`[dictray] Speech to Text raw detail:\n${snapshot.detail}`)
  }
  void appendDiagnosticsLog('stt-diagnostic', snapshot)
}

async function appendDiagnosticsLog(kind, payload = {}) {
  if (!diagnosticsLog) {
    return
  }

  await diagnosticsLog.append({
    at: new Date().toISOString(),
    kind,
    payload
  })
}

async function saveFailedSubmissionSample(kind, audioBytes, mimeType, metadata = {}) {
  if (!(audioBytes instanceof Uint8Array) || !audioBytes.length || !stateDir) {
    return null
  }

  const debugDir = path.join(stateDir, 'stt-debug')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const baseName = `${stamp}-${kind}`
  const audioPath = path.join(debugDir, `${baseName}${audioExtensionForMimeType(mimeType)}`)
  const metadataPath = path.join(debugDir, `${baseName}.json`)

  try {
    await mkdir(debugDir, { recursive: true })
    await writeFile(audioPath, Buffer.from(audioBytes))
    await writeFile(metadataPath, `${JSON.stringify({
      at: new Date().toISOString(),
      kind,
      mimeType: String(mimeType || 'application/octet-stream').trim(),
      audioBytes: audioBytes.length,
      ...metadata
    }, null, 2)}\n`, 'utf8')
    return {
      audioPath,
      metadataPath
    }
  } catch {
    return null
  }
}

function createAbortError(message = 'Dictation was cancelled.') {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

function isAbortError(error) {
  return error?.name === 'AbortError' || /aborted|cancelled|canceled/i.test(String(error?.message || error || ''))
}

function abortReasonAsError(reason, fallbackMessage = 'Dictation was cancelled.') {
  return reason instanceof Error ? reason : createAbortError(fallbackMessage)
}

function cancelActiveSubmission(reason = 'Dictation was cancelled by a new push-to-talk turn.') {
  const submission = activeSubmission
  if (!submission || submission.controller.signal.aborted) {
    return false
  }
  submission.controller.abort(createAbortError(reason))
  return true
}

async function cancelDictationCapture(reason = 'Dictation was cancelled.') {
  void appendDiagnosticsLog('cancel-requested', {
    reason: String(reason || ''),
    phase: voiceState.phase,
    captureRecordingPhase
  })
  liveTranscription.cancel()
  let cancelled = cancelActiveSubmission(reason)

  if (
    voiceState.phase === 'listening'
    || voiceState.phase === 'processing'
    || captureRecordingPhase === 'listening'
    || captureRecordingPhase === 'processing'
  ) {
    try {
      const bridge = await ensureCaptureBackend()
      const result = await bridge.cancelRecording()
      cancelled = Boolean(result?.cancelled) || cancelled
    } catch {
      // Best effort. An in-flight submission is still covered by aborting activeSubmission.
    }
    void restoreSystemVolumeAfterPushToTalk().catch(() => {})
  }

  if (cancelled || voiceState.phase !== 'idle') {
    maybePlayCaptureEarcon('cancel')
    updateVoiceState({
      phase: 'idle',
      transcript: '',
      finalText: '',
      targetWindow: '',
      targetBounds: null,
      targetElementBounds: null,
      note: String(reason || 'Dictation was cancelled.'),
      error: '',
      // The overlay helpers shake and dismiss on this instead of a plain fade.
      cancelled: true
    })
  }

  return cancelled
}

function throwIfSubmissionCancelled(submission) {
  if (!submission) {
    return
  }
  if (submission.controller.signal.aborted) {
    throw abortReasonAsError(submission.controller.signal.reason)
  }
  if (activeSubmission !== submission) {
    throw createAbortError('Dictation was superseded by a newer push-to-talk turn.')
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function clearVoiceOverlayHideTimer() {
  if (voiceOverlayHideTimer) {
    clearTimeout(voiceOverlayHideTimer)
    voiceOverlayHideTimer = null
  }
}

function clearVoiceStateNoticeClearTimer() {
  if (voiceStateNoticeClearTimer) {
    clearTimeout(voiceStateNoticeClearTimer)
    voiceStateNoticeClearTimer = null
  }
}

function scheduleVoiceStateNoticeClear() {
  clearVoiceStateNoticeClearTimer()
  const scheduledNote = String(voiceState.note || '').trim()
  const scheduledError = String(voiceState.error || '').trim()
  if (voiceState.phase !== 'idle' || (!scheduledNote && !scheduledError)) {
    return
  }

  voiceStateNoticeClearTimer = setTimeout(() => {
    voiceStateNoticeClearTimer = null
    if (voiceState.phase !== 'idle') {
      return
    }
    if (String(voiceState.note || '').trim() !== scheduledNote || String(voiceState.error || '').trim() !== scheduledError) {
      return
    }
    clearVoiceState()
  }, VOICE_STATE_NOTICE_CLEAR_DELAY_MS)
}

function normalizeOverlayBounds(bounds, { allowPoint = false } = {}) {
  if (!bounds || typeof bounds !== 'object') {
    return null
  }

  const left = Number(bounds.left)
  const top = Number(bounds.top)
  const width = Number(bounds.width)
  const height = Number(bounds.height)
  if (![left, top, width, height].every(Number.isFinite)) {
    return null
  }

  if (width <= 0 || height <= 0) {
    if (!allowPoint) {
      return null
    }
    return {
      left,
      top,
      width: 1,
      height: 1
    }
  }

  return {
    left,
    top,
    width,
    height
  }
}

function sameOverlayBounds(a, b) {
  if (!a && !b) {
    return true
  }
  if (!a || !b) {
    return false
  }
  return a.left === b.left
    && a.top === b.top
    && a.width === b.width
    && a.height === b.height
}

function resolveVoiceOverlayWindowBounds(state = voiceState) {
  const focusedWindowBounds = normalizeOverlayBounds(voiceOverlayFocusedBounds)
  if (focusedWindowBounds) {
    return focusedWindowBounds
  }
  const windowBounds = normalizeOverlayBounds(state?.targetBounds)
  if (windowBounds) {
    return windowBounds
  }

  return null
}

function clampOverlayAxis(value, origin, availableSize, overlaySize) {
  const maxOffset = Math.max(0, availableSize - overlaySize)
  const min = origin + Math.min(VOICE_OVERLAY_MARGIN, maxOffset)
  const max = origin + Math.max(0, maxOffset - VOICE_OVERLAY_MARGIN)
  return Math.round(clampNumber(value, Math.min(min, max), Math.max(min, max)))
}

function computeVoiceOverlayBounds(state = voiceState) {
  const windowBounds = resolveVoiceOverlayWindowBounds(state)
  if (!windowBounds && voiceWindow && !voiceWindow.isDestroyed() && voiceWindow.isVisible()) {
    return voiceWindow.getBounds()
  }
  const matchingRect = windowBounds
    ? {
        x: Math.round(windowBounds.left),
        y: Math.round(windowBounds.top),
        width: Math.max(1, Math.round(windowBounds.width)),
        height: Math.max(1, Math.round(windowBounds.height))
      }
    : {
        x: 0,
        y: 0,
        width: VOICE_OVERLAY_WIDTH,
        height: VOICE_OVERLAY_HEIGHT
      }
  const display = windowBounds
    ? screen.getDisplayMatching(matchingRect)
    : screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
      || screen.getPrimaryDisplay()
      || screen.getAllDisplays()[0]
      || null
  const workArea = (display?.workArea?.width > 0 && display?.workArea?.height > 0)
    ? display.workArea
    : (display?.bounds?.width > 0 && display?.bounds?.height > 0)
      ? display.bounds
      : { x: 0, y: 0, width: 1920, height: 1080 }

  let x = workArea.x + Math.round((workArea.width - VOICE_OVERLAY_WIDTH) / 2)
  let y = workArea.y + workArea.height - VOICE_OVERLAY_HEIGHT - VOICE_OVERLAY_MARGIN

  return {
    x: clampOverlayAxis(x, workArea.x, workArea.width, VOICE_OVERLAY_WIDTH),
    y: clampOverlayAxis(y, workArea.y, workArea.height, VOICE_OVERLAY_HEIGHT),
    width: VOICE_OVERLAY_WIDTH,
    height: VOICE_OVERLAY_HEIGHT
  }
}

function voiceOverlayVisible(state = voiceState) {
  // A pipe client that asked for overlay:false draws its own listening UI.
  if (controlOverlaySuppressed()) {
    return false
  }
  return state.phase !== 'idle' || Boolean(state.error || state.note)
}

function buildVoiceOverlayPayload(state = voiceState) {
  return {
    visible: voiceOverlayVisible(state),
    phase: String(state?.phase || 'idle').trim() || 'idle',
    targetWindow: compactText(state?.targetWindow || '', 70),
    note: compactText(state?.note || '', 120),
    error: compactText(state?.error || '', 120),
    cancelled: state?.phase === 'idle' && Boolean(state?.cancelled)
  }
}

function syncInputSourceWindowConfig(window, { refresh = false } = {}) {
  if (!window || window.isDestroyed() || window.webContents.isDestroyed()) {
    return
  }

  window.webContents.send('dictation:audio-input-config', {
    preferredInputDeviceId,
    refresh: Boolean(refresh)
  })
}

async function ensureCaptureBackend() {
  const backendId = captureBackendId()
  if (captureBridge && captureBridge.backendId === backendId) {
    return captureBridge
  }

  if (captureBridge) {
    await captureBridge.dispose().catch(() => null)
  }

  captureBridge = createCaptureBridge({
    backendId,
    onEvent: handleCaptureBackendEvent,
    onRequest: handleCaptureBackendRequest,
    logger: (message) => {
      console.log(message)
    }
  })

  return captureBridge
}

async function syncCaptureBackendConfig({ refresh = false } = {}) {
  const bridge = await ensureCaptureBackend()
  await bridge.configure({
    preferredInputDeviceId,
    refresh: Boolean(refresh)
  })
}

function syncAllAudioInputConfig({ refresh = false } = {}) {
  syncInputSourceWindowConfig(inputSourceWindow, { refresh })
  void syncLinuxInputSourceState().catch(() => {})
  void syncCaptureBackendConfig({ refresh }).catch((error) => {
    console.error('[dictray] Failed to sync capture backend config:', error?.message || error)
  })
}

function scheduleVoiceOverlayHide(delayMs = VOICE_OVERLAY_IDLE_HIDE_DELAY_MS) {
  clearVoiceOverlayHideTimer()
  voiceOverlayHideTimer = setTimeout(() => {
    voiceOverlayHideTimer = null
    if (!voiceWindow || voiceWindow.isDestroyed()) {
      return
    }
    if (voiceState.phase === 'idle') {
      voiceWindow.hide()
    }
  }, Math.max(0, Number(delayMs) || 0))
}

async function refreshVoiceOverlayFocusedBounds() {
  if (voiceOverlayFocusedBoundsRefresh || !uiAutomation || !voiceOverlayVisible()) {
    return voiceOverlayFocusedBoundsRefresh
  }

  voiceOverlayFocusedBoundsRefresh = (async () => {
    try {
      const focusedWindow = await getFocusedWindowSnapshot().catch(() => null)
      const nextBounds = normalizeOverlayBounds(focusedWindow?.bounds)
      if (!sameOverlayBounds(voiceOverlayFocusedBounds, nextBounds)) {
        voiceOverlayFocusedBounds = nextBounds
        if (voiceWindow && !voiceWindow.isDestroyed() && voiceOverlayVisible()) {
          voiceWindow.setBounds(computeVoiceOverlayBounds(), false)
        }
        void syncMacosOverlayState({ force: true })
      }
    } finally {
      voiceOverlayFocusedBoundsRefresh = null
    }
  })()

  return voiceOverlayFocusedBoundsRefresh
}

function syncVoiceInputLevel(level = 0) {
  const normalizedLevel = Math.max(0, Math.min(1, Number(level) || 0))
  gnomePanelInputLevel = normalizedLevel
  if (controlCapture && !controlCapture.settled) {
    controlCapture.onLevel?.(normalizedLevel)
  }

  if (gnomeNativeOverlayActive()) {
    scheduleGnomePanelStateSync(GNOME_PANEL_LEVEL_SYNC_MS)
  }
  void syncMacosOverlayState()
  void syncWindowsOverlayState()

  if (!voiceWindow || voiceWindow.isDestroyed() || voiceWindow.webContents.isDestroyed()) {
    return
  }

  voiceWindow.webContents.send('dictation:input-level', {
    level: normalizedLevel
  })
}

function syncVoiceOverlay() {
  if (process.platform === 'win32') {
    clearVoiceOverlayHideTimer()
    void refreshVoiceOverlayFocusedBounds()
    void syncWindowsOverlayState({ force: true })
    return
  }

  if (process.platform === 'darwin') {
    clearVoiceOverlayHideTimer()
    void refreshVoiceOverlayFocusedBounds()
    void syncMacosOverlayState({ force: true })
    return
  }

  if (!voiceWindow || voiceWindow.isDestroyed()) {
    return
  }

  clearVoiceOverlayHideTimer()
  const payload = buildVoiceOverlayPayload()
  if (!payload.visible) {
    voiceOverlayFocusedBounds = null
    syncVoiceInputLevel(0)
    if (voiceWindow.isVisible()) {
      voiceWindow.hide()
    }
    return
  }

  void refreshVoiceOverlayFocusedBounds()
  voiceWindow.setBounds(computeVoiceOverlayBounds(), false)
  if (!voiceWindow.webContents.isDestroyed()) {
    voiceWindow.webContents.send('dictation:voice-state', payload)
  }
  if (!voiceWindow.isVisible()) {
    voiceWindow.showInactive()
  }
  if (voiceState.phase === 'idle') {
    scheduleVoiceOverlayHide()
  }
}

async function readJsonFile(filePath, fallback = {}) {
  try {
    const raw = await readFile(filePath, 'utf8')
    return JSON.parse(raw)
  } catch {
    return fallback
  }
}

async function writeJsonFile(filePath, payload) {
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

// Replaces a file that a helper polls, via a temporary file and a rename, so the
// helper never reads a partial payload. Writes to one path run one at a time:
// overlapping writes shared the temporary file, so one rename moved it away and
// the next failed with ENOENT, and an older payload could land after a newer
// one. While a write runs, only the latest pending payload is kept. A rename
// can also hit EPERM while the helper has the file open, so it is retried.
function createStatusFileWriter(filePath, onError, onWritten = () => {}) {
  const tempPath = `${filePath}.tmp`
  let pending = null
  let running = null

  async function replaceFile(serialized) {
    await writeFile(tempPath, serialized, { encoding: 'utf8' })
    for (let attempt = 1; ; attempt += 1) {
      try {
        await rename(tempPath, filePath)
        return
      } catch (error) {
        if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) {
          throw error
        }
        await new Promise((resolve) => setTimeout(resolve, 15 * attempt))
      }
    }
  }

  async function drain() {
    while (pending !== null) {
      const serialized = pending
      pending = null
      try {
        await replaceFile(serialized)
        onWritten()
      } catch (error) {
        onError(error)
      }
    }
    running = null
  }

  return function write(serialized) {
    pending = serialized
    running ||= drain()
    return running
  }
}

function linuxNativeUtilityWindowsEnabled() {
  return process.platform === 'linux' && linuxNativeUiEnabled()
}

function buildLinuxInputSourceState() {
  return {
    preferredInputDeviceId,
    activeDeviceId: inputDeviceState.activeDeviceId,
    activeLabel: inputDeviceState.activeLabel,
    permission: inputDeviceState.permission,
    error: inputDeviceState.error,
    devices: inputDeviceState.available.map((device) => ({
      deviceId: device.deviceId,
      groupId: device.groupId,
      label: device.label
    }))
  }
}

function buildLinuxOnboardingState() {
  return {
    ...onboardingStatePayload(),
    ui: {
      pending: linuxOnboardingUiPending,
      error: linuxOnboardingUiError
    }
  }
}

function buildMacosOnboardingState() {
  return {
    ...onboardingStatePayload(),
    platform: 'darwin',
    ui: {
      pending: macosOnboardingUiPending,
      error: macosOnboardingUiError
    }
  }
}

async function syncLinuxInputSourceState() {
  if (!linuxNativeUtilityWindowsEnabled()) {
    return
  }
  await writeJsonFile(LINUX_INPUT_SOURCE_STATE_PATH, buildLinuxInputSourceState())
}

async function syncLinuxOnboardingState() {
  if (!linuxNativeUtilityWindowsEnabled()) {
    return
  }
  await writeJsonFile(LINUX_ONBOARDING_STATE_PATH, buildLinuxOnboardingState())
}

async function syncMacosOnboardingState() {
  if (process.platform !== 'darwin') {
    return
  }
  await writeJsonFile(MACOS_ONBOARDING_STATE_PATH, buildMacosOnboardingState())
}

function buildWindowsOnboardingState() {
  return {
    ...onboardingStatePayload(),
    platform: 'win32',
    ui: {
      pending: windowsOnboardingUiPending,
      error: windowsOnboardingUiError
    }
  }
}

// Only written while the Quick Start window is open: nothing reads it otherwise.
async function syncWindowsOnboardingState({ force = false } = {}) {
  if (process.platform !== 'win32' || (!force && !windowsOnboardingProcess)) {
    return
  }
  windowsOnboardingStatusWriter ||= createStatusFileWriter(WINDOWS_ONBOARDING_STATE_PATH, (error) => {
    console.error('[dictray] Failed to write Windows Quick Start state:', error?.message || error)
  })
  await windowsOnboardingStatusWriter(JSON.stringify(buildWindowsOnboardingState()))
}

function buildMacosOverlayPayload() {
  const payload = buildVoiceOverlayPayload()
  return {
    ...payload,
    platform: 'darwin',
    inputLevel: Number(gnomePanelInputLevel.toFixed(3)),
    bounds: computeVoiceOverlayBounds(),
    updatedAt: Date.now()
  }
}

async function syncMacosOverlayState({ force = false } = {}) {
  if (process.platform !== 'darwin' || !macosOverlayEnabled) {
    return
  }
  const payload = buildMacosOverlayPayload()
  const serialized = JSON.stringify(payload)
  if (!force && serialized === macosOverlayLastPayload) {
    return
  }
  macosOverlayLastPayload = serialized
  try {
    await writeFile(MACOS_OVERLAY_STATE_PATH, serialized, { encoding: 'utf8' })
  } catch (error) {
    console.error('[dictray] Failed to sync macOS overlay state:', error?.message || error)
  }
}

// Windows apps routinely put document content in the window title - an unsaved
// Notepad buffer is titled with its own first line - so the overlay shows just
// the owning process instead of echoing the text back at the speaker.
function windowsOverlayTargetLabel(value) {
  const text = String(value || '').trim()
  if (text.endsWith(')')) {
    const open = text.lastIndexOf(' (')
    if (open > 0) {
      const processName = text.slice(open + 2, -1).trim()
      if (processName) {
        return processName
      }
    }
  }
  return text
}

function stopWindowsVoiceOverlayBridge() {
  if (windowsOverlayProcess && !windowsOverlayProcess.killed) {
    try {
      windowsOverlayProcess.kill()
    } catch {
      // ignore
    }
  }
  windowsOverlayProcess = null
  windowsOverlayEnabled = false
  windowsOverlayLastPayload = ''
}

function buildWindowsOverlayPayload() {
  const payload = buildVoiceOverlayPayload()
  const windowBounds = resolveVoiceOverlayWindowBounds()
  return {
    ...payload,
    targetWindow: compactText(windowsOverlayTargetLabel(payload.targetWindow), 70),
    platform: 'win32',
    inputLevel: Number(gnomePanelInputLevel.toFixed(3)),
    // The host-runtime screen shim reports a fixed 1920x1080 display, so overlay
    // placement is resolved by the helper against real screen metrics instead.
    windowBounds: windowBounds
      ? {
          left: Math.round(windowBounds.left),
          top: Math.round(windowBounds.top),
          width: Math.round(windowBounds.width),
          height: Math.round(windowBounds.height)
        }
      : null,
    size: { width: VOICE_OVERLAY_WIDTH, height: VOICE_OVERLAY_HEIGHT },
    margin: VOICE_OVERLAY_MARGIN,
    updatedAt: Date.now()
  }
}

async function syncWindowsOverlayState({ force = false } = {}) {
  if (process.platform !== 'win32' || !windowsOverlayEnabled) {
    return
  }
  const payload = buildWindowsOverlayPayload()
  const serialized = JSON.stringify(payload)
  // updatedAt changes on every build, so the dedup key ignores it.
  const { updatedAt: _updatedAt, ...dedupPayload } = payload
  const dedupKey = JSON.stringify(dedupPayload)
  if (!force && dedupKey === windowsOverlayLastPayload) {
    return
  }
  windowsOverlayLastPayload = dedupKey
  windowsOverlayStatusWriter ||= createStatusFileWriter(WINDOWS_OVERLAY_STATE_PATH, (error) => {
    void appendDiagnosticsLog('overlay-sync-error', {
      error: String(error?.message || error)
    })
    // The dedup key already claims this payload was delivered. If it was the
    // last state of a turn, nothing else would resend it and the overlay would
    // sit on "Inserting" or stay hidden, so forget the key and try again.
    windowsOverlayLastPayload = ''
    windowsOverlayWriteFailures += 1
    if (windowsOverlayWriteFailures <= 5 && !windowsOverlayResyncTimer) {
      windowsOverlayResyncTimer = setTimeout(() => {
        windowsOverlayResyncTimer = null
        void syncWindowsOverlayState()
      }, 200)
    }
  }, () => {
    windowsOverlayWriteFailures = 0
  })
  await windowsOverlayStatusWriter(serialized)
}

async function initWindowsVoiceOverlayBridge() {
  if (process.platform !== 'win32') {
    return false
  }
  try {
    await access(WINDOWS_OVERLAY_HELPER)
  } catch {
    console.error(`[dictray] Missing Windows overlay helper: ${WINDOWS_OVERLAY_HELPER}`)
    return false
  }
  try {
    await mkdir(WINDOWS_OVERLAY_DIR, { recursive: true })
  } catch (error) {
    console.error('[dictray] Failed to prepare Windows overlay state directory:', error?.message || error)
    return false
  }

  windowsOverlayEnabled = true
  await syncWindowsOverlayState({ force: true })
  if (windowsOverlayProcess && !windowsOverlayProcess.killed) {
    return true
  }

  try {
    // stdin stays open so the helper exits on EOF if the tray dies without
    // writing a quit payload; a Node child is not reaped with its parent on
    // Windows, and an orphan would keep an always-on-top window alive.
    windowsOverlayProcess = spawn(WINDOWS_OVERLAY_HELPER, [WINDOWS_OVERLAY_STATE_PATH], {
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true
    })
    const stderr = readline.createInterface({ input: windowsOverlayProcess.stderr })
    stderr.on('line', (line) => {
      const message = String(line || '').trim()
      if (message) {
        console.error(`[dictray] Windows overlay: ${message}`)
      }
    })
    const helper = windowsOverlayProcess
    helper.on('exit', () => {
      if (windowsOverlayProcess === helper) {
        windowsOverlayProcess = null
      }
    })
    helper.on('error', (error) => {
      console.error('[dictray] Windows overlay helper failed:', error?.message || error)
      if (windowsOverlayProcess === helper) {
        windowsOverlayProcess = null
      }
    })
    return true
  } catch (error) {
    console.error('[dictray] Failed to launch Windows overlay helper:', error?.message || error)
    windowsOverlayProcess = null
    return false
  }
}

async function initMacosVoiceOverlayBridge() {
  if (process.platform !== 'darwin') {
    return false
  }
  try {
    await mkdir(MACOS_OVERLAY_DIR, { recursive: true })
  } catch (error) {
    console.error('[dictray] Failed to prepare macOS overlay state directory:', error?.message || error)
    return false
  }

  macosOverlayEnabled = true
  await syncMacosOverlayState({ force: true })
  if (macosOverlayProcess && !macosOverlayProcess.killed) {
    return true
  }

  try {
    macosOverlayProcess = spawn(MACOS_OVERLAY_HELPER, [MACOS_OVERLAY_STATE_PATH], {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true
    })
    const stderr = readline.createInterface({ input: macosOverlayProcess.stderr })
    stderr.on('line', (line) => {
      const message = String(line || '').trim()
      if (message) {
        console.error(`[dictray] macOS overlay: ${message}`)
      }
    })
    const helper = macosOverlayProcess
    helper.on('exit', (code) => {
      if (macosOverlayProcess === helper) {
        macosOverlayProcess = null
      }
      if (!isQuitting && code && code !== 0) {
        console.error(`[dictray] macOS overlay helper exited with code ${code}.`)
      }
    })
    helper.on('error', (error) => {
      if (macosOverlayProcess === helper) {
        macosOverlayProcess = null
      }
      console.error('[dictray] Failed to start macOS overlay helper:', error?.message || error)
    })
  } catch (error) {
    console.error('[dictray] Failed to launch macOS overlay helper:', error?.message || error)
  }

  return true
}

async function launchLinuxNativeInputSourceWindow() {
  await syncLinuxInputSourceState()
  await launchLinuxNativeUi('input-source.mjs', {
    statePath: LINUX_INPUT_SOURCE_STATE_PATH,
    commandPath: LINUX_INPUT_SOURCE_COMMAND_PATH
  })
}

async function launchLinuxNativeOnboardingWindow() {
  await syncLinuxOnboardingState()
  await launchLinuxNativeUi('onboarding.mjs', {
    statePath: LINUX_ONBOARDING_STATE_PATH,
    commandPath: LINUX_ONBOARDING_COMMAND_PATH
  })
}

async function launchMacosNativeOnboardingWindow() {
  await mkdir(MACOS_ONBOARDING_DIR, { recursive: true })
  await syncMacosOnboardingState()
  if (macosOnboardingProcess && !macosOnboardingProcess.killed) {
    return
  }

  macosOnboardingProcess = spawn(MACOS_ONBOARDING_HELPER, [MACOS_ONBOARDING_STATE_PATH, MACOS_ONBOARDING_COMMAND_PATH], {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true
  })

  const stderr = readline.createInterface({ input: macosOnboardingProcess.stderr })
  stderr.on('line', (line) => {
    const message = String(line || '').trim()
    if (message) {
      console.error(`[dictray] macOS Quick Start: ${message}`)
    }
  })

  const helper = macosOnboardingProcess
  helper.on('exit', (code) => {
    if (macosOnboardingProcess === helper) {
      macosOnboardingProcess = null
    }
    if (!isQuitting && code && code !== 0) {
      console.error(`[dictray] macOS Quick Start helper exited with code ${code}.`)
    }
  })
  helper.on('error', (error) => {
    if (macosOnboardingProcess === helper) {
      macosOnboardingProcess = null
    }
    console.error('[dictray] Failed to start macOS Quick Start helper:', error?.message || error)
  })
}

async function launchWindowsNativeOnboardingWindow() {
  if (windowsOnboardingProcess && !windowsOnboardingProcess.killed) {
    // Reopening Quick Start should surface the window the user may have hidden.
    windowsOnboardingProcess.stdin?.write('focus\n')
    return
  }
  await access(WINDOWS_ONBOARDING_HELPER)
  await mkdir(WINDOWS_ONBOARDING_DIR, { recursive: true })
  // A command from a window that closed before the tray read it would
  // otherwise be applied as soon as this window opens.
  await unlink(WINDOWS_ONBOARDING_COMMAND_PATH).catch(() => null)
  windowsOnboardingUiPending = false
  windowsOnboardingUiError = ''
  await syncWindowsOnboardingState({ force: true })

  // stdin stays open: the helper exits on EOF if the tray dies without writing
  // a quit payload, and a "focus" line brings the window back when reopened.
  windowsOnboardingProcess = spawn(WINDOWS_ONBOARDING_HELPER, [WINDOWS_ONBOARDING_STATE_PATH, WINDOWS_ONBOARDING_COMMAND_PATH, APP_ICON_ICO_PATH], {
    stdio: ['pipe', 'ignore', 'pipe'],
    windowsHide: false
  })
  windowsOnboardingProcess.stdin.on('error', () => {})

  const stderr = readline.createInterface({ input: windowsOnboardingProcess.stderr })
  stderr.on('line', (line) => {
    const message = String(line || '').trim()
    if (message) {
      console.error(`[dictray] Windows Quick Start: ${message}`)
    }
  })

  const helper = windowsOnboardingProcess
  helper.on('exit', (code) => {
    if (windowsOnboardingProcess === helper) {
      windowsOnboardingProcess = null
      stopWindowsOnboardingCommandWatch()
    }
    if (!isQuitting && code && code !== 0) {
      console.error(`[dictray] Windows Quick Start helper exited with code ${code}.`)
    }
  })
  helper.on('error', (error) => {
    if (windowsOnboardingProcess === helper) {
      windowsOnboardingProcess = null
      stopWindowsOnboardingCommandWatch()
    }
    console.error('[dictray] Failed to start Windows Quick Start helper:', error?.message || error)
  })

  startWindowsOnboardingCommandWatch()
}

function startWindowsOnboardingCommandWatch() {
  if (!windowsOnboardingPollTimer) {
    windowsOnboardingPollTimer = setInterval(() => {
      void processWindowsOnboardingCommand().catch(() => {})
    }, WINDOWS_TRAY_POLL_INTERVAL_MS)
  }
  if (!windowsOnboardingCommandWatcher) {
    try {
      windowsOnboardingCommandWatcher = fsWatch(WINDOWS_ONBOARDING_DIR, { persistent: false }, (_eventType, filename) => {
        if (filename === path.basename(WINDOWS_ONBOARDING_COMMAND_PATH)) {
          void processWindowsOnboardingCommand().catch(() => {})
        }
      })
      windowsOnboardingCommandWatcher.on('error', () => {})
    } catch {
      windowsOnboardingCommandWatcher = null
    }
  }
}

function stopWindowsOnboardingCommandWatch() {
  if (windowsOnboardingPollTimer) {
    clearInterval(windowsOnboardingPollTimer)
    windowsOnboardingPollTimer = null
  }
  if (windowsOnboardingCommandWatcher) {
    windowsOnboardingCommandWatcher.close()
    windowsOnboardingCommandWatcher = null
  }
}

function stopWindowsOnboardingWindow() {
  stopWindowsOnboardingCommandWatch()
  if (!windowsOnboardingProcess) {
    return
  }
  try {
    writeFileSync(WINDOWS_ONBOARDING_STATE_PATH, JSON.stringify({ version: 1, quit: true }), 'utf8')
  } catch {
    // best-effort — the process is exiting
  }
  try {
    windowsOnboardingProcess.kill()
  } catch {
    // ignore
  }
  windowsOnboardingProcess = null
}

async function handleLinuxNativeInputSourceCommand(command = {}) {
  switch (String(command?.action || '').trim()) {
    case 'set_input_source':
      await updateInputSourcePreference(command?.value)
      return
    case 'refresh_inputs':
      await refreshInputSources()
      return
    default:
      return
  }
}

async function handleLinuxNativeOnboardingCommand(command = {}) {
  switch (String(command?.action || '').trim()) {
    case 'complete_onboarding': {
      linuxOnboardingUiPending = true
      linuxOnboardingUiError = ''
      await syncLinuxOnboardingState().catch(() => null)
      try {
        await completeOnboarding(command?.payload || {})
      } catch (error) {
        linuxOnboardingUiError = compactText(error?.message || error || 'Failed to finish Quick Start.', 160)
      } finally {
        linuxOnboardingUiPending = false
        await syncLinuxOnboardingState().catch(() => null)
      }
      return
    }
    default:
      return
  }
}

async function handleMacosNativeOnboardingCommand(command = {}) {
  switch (String(command?.action || '').trim()) {
    case 'complete_onboarding': {
      macosOnboardingUiPending = true
      macosOnboardingUiError = ''
      await syncMacosOnboardingState().catch(() => null)
      try {
        await completeOnboarding(command?.payload || {})
      } catch (error) {
        macosOnboardingUiError = compactText(error?.message || error || 'Failed to finish Quick Start.', 160)
      } finally {
        macosOnboardingUiPending = false
        await syncMacosOnboardingState().catch(() => null)
      }
      return
    }
    default:
      return
  }
}

async function handleWindowsNativeOnboardingCommand(command = {}) {
  switch (String(command?.action || '').trim()) {
    case 'complete_onboarding': {
      windowsOnboardingUiPending = true
      windowsOnboardingUiError = ''
      await syncWindowsOnboardingState().catch(() => null)
      try {
        await completeOnboarding(command?.payload || {})
      } catch (error) {
        windowsOnboardingUiError = compactText(error?.message || error || 'Failed to finish Quick Start.', 160)
      } finally {
        windowsOnboardingUiPending = false
        await syncWindowsOnboardingState().catch(() => null)
      }
      return
    }
    default:
      return
  }
}

async function processWindowsOnboardingCommand() {
  if (process.platform !== 'win32' || windowsOnboardingCommandProcessing) {
    return
  }
  windowsOnboardingCommandProcessing = true
  try {
    const command = await readJsonFile(WINDOWS_ONBOARDING_COMMAND_PATH, null)
    if (command && typeof command === 'object') {
      await unlink(WINDOWS_ONBOARDING_COMMAND_PATH).catch(() => null)
      await handleWindowsNativeOnboardingCommand(command)
    }
  } finally {
    windowsOnboardingCommandProcessing = false
  }
}

async function processMacosOnboardingCommand() {
  if (process.platform !== 'darwin' || macosOnboardingCommandProcessing) {
    return
  }
  macosOnboardingCommandProcessing = true
  try {
    const command = await readJsonFile(MACOS_ONBOARDING_COMMAND_PATH, null)
    if (command && typeof command === 'object') {
      await unlink(MACOS_ONBOARDING_COMMAND_PATH).catch(() => null)
      await handleMacosNativeOnboardingCommand(command)
    }
  } finally {
    macosOnboardingCommandProcessing = false
  }
}

async function processLinuxNativeUiCommands() {
  if (!linuxNativeUtilityWindowsEnabled() || linuxNativeUiCommandProcessing) {
    return
  }

  linuxNativeUiCommandProcessing = true
  try {
    const inputCommand = await readJsonFile(LINUX_INPUT_SOURCE_COMMAND_PATH, null)
    if (inputCommand && typeof inputCommand === 'object') {
      await unlink(LINUX_INPUT_SOURCE_COMMAND_PATH).catch(() => null)
      await handleLinuxNativeInputSourceCommand(inputCommand)
    }

    const onboardingCommand = await readJsonFile(LINUX_ONBOARDING_COMMAND_PATH, null)
    if (onboardingCommand && typeof onboardingCommand === 'object') {
      await unlink(LINUX_ONBOARDING_COMMAND_PATH).catch(() => null)
      await handleLinuxNativeOnboardingCommand(onboardingCommand)
    }
  } finally {
    linuxNativeUiCommandProcessing = false
  }
}

async function initLinuxNativeUiBridge() {
  if (!linuxNativeUtilityWindowsEnabled()) {
    return
  }

  await mkdir(LINUX_NATIVE_UI_DIR, { recursive: true })
  await syncLinuxInputSourceState().catch(() => null)
  await syncLinuxOnboardingState().catch(() => null)

  if (!linuxNativeUiPollTimer) {
    linuxNativeUiPollTimer = setInterval(() => {
      void processLinuxNativeUiCommands().catch(() => {})
    }, LINUX_NATIVE_UI_POLL_INTERVAL_MS)
  }

  if (!linuxNativeUiCommandWatcher) {
    try {
      linuxNativeUiCommandWatcher = fsWatch(LINUX_NATIVE_UI_DIR, { persistent: false }, (eventType, filename) => {
        if (eventType === 'rename' || eventType === 'change') {
          const target = String(filename || '').trim()
          if (target === path.basename(LINUX_INPUT_SOURCE_COMMAND_PATH) || target === path.basename(LINUX_ONBOARDING_COMMAND_PATH)) {
            void processLinuxNativeUiCommands().catch(() => {})
          }
        }
      })
      linuxNativeUiCommandWatcher.on('error', () => {})
    } catch {
      linuxNativeUiCommandWatcher = null
    }
  }
}

function stopLinuxNativeUiBridge() {
  if (linuxNativeUiPollTimer) {
    clearInterval(linuxNativeUiPollTimer)
    linuxNativeUiPollTimer = null
  }
  if (linuxNativeUiCommandWatcher) {
    linuxNativeUiCommandWatcher.close()
    linuxNativeUiCommandWatcher = null
  }
}

function dayKeyForDate(date = new Date()) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function retainedDayKeys(referenceDate = new Date(), retentionDays = DAILY_CHARACTER_STATS_RETENTION_DAYS) {
  const keys = []
  for (let offset = 0; offset < retentionDays; offset += 1) {
    const date = new Date(referenceDate)
    date.setDate(referenceDate.getDate() - offset)
    keys.push(dayKeyForDate(date))
  }
  return keys
}

function buildTypingBenchmark(input = {}) {
  const elapsedMs = Math.max(0, Math.floor(Number(input?.elapsedMs || 0) || 0))
  const characters = Array.from(ONBOARDING_SAMPLE_TEXT).length
  const words = ONBOARDING_SAMPLE_TEXT.trim().split(/\s+/).filter(Boolean).length
  return {
    sampleText: ONBOARDING_SAMPLE_TEXT,
    elapsedMs,
    charactersPerMinute: elapsedMs > 0 ? Math.max(0, Math.round((characters / elapsedMs) * 60000)) : 0,
    wordsPerMinute: elapsedMs > 0 ? Math.max(0, Number(((words / elapsedMs) * 60000).toFixed(1)) || 0) : 0,
    measuredAt: elapsedMs > 0 ? String(input?.measuredAt || new Date().toISOString()).trim() : ''
  }
}

function normalizeProfileName(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 40)
}

function normalizeOnboardingState(input = {}) {
  const source = input && typeof input === 'object' ? input : {}
  const defaultRewriteCleanup = rewriteProviderId() !== 'none' && rewriteEnabled
  const defaultSpeechEffort = speechEffortForModel(runtimeConfig?.stt?.local?.model || sttPreferences.currentModel || 'base.en')
  const defaultPushToTalkHotkey = hotkeyManagedByEnv()
    ? String(process.env.DICTATION_TRAY_HOTKEY || DEFAULT_HOTKEY).trim() || DEFAULT_HOTKEY
    : normalizeTrayHotkey(trayHotkey || DEFAULT_HOTKEY)
  return {
    version: 2,
    seenAt: String(source?.seenAt || '').trim(),
    completedAt: String(source?.completedAt || '').trim(),
    profile: {
      name: normalizeProfileName(source?.profile?.name)
    },
    choices: {
      rewriteCleanup: source?.choices?.rewriteCleanup !== undefined ? Boolean(source.choices.rewriteCleanup) : defaultRewriteCleanup,
      speechEffort: normalizeSpeechEffort(source?.choices?.speechEffort) || defaultSpeechEffort,
      pushToTalkHotkey: normalizeTrayHotkey(source?.choices?.pushToTalkHotkey || defaultPushToTalkHotkey),
      sttPromptContext: normalizeSttPromptContext(source?.choices?.sttPromptContext)
    },
    typingBenchmark: buildTypingBenchmark(source?.typingBenchmark || {})
  }
}

async function loadOnboardingState() {
  onboardingState = normalizeOnboardingState(await readJsonFile(onboardingStatePath, {}))
}

async function saveOnboardingState() {
  onboardingState = normalizeOnboardingState(onboardingState)
  await writeJsonFile(onboardingStatePath, onboardingState)
}

function typingBenchmarkCharactersPerMinute() {
  return Math.max(0, Math.floor(Number(onboardingState?.typingBenchmark?.charactersPerMinute || 0) || 0))
}

function typingBenchmarkReady() {
  return typingBenchmarkCharactersPerMinute() > 0
}

function onboardingProfileName() {
  return normalizeProfileName(onboardingState?.profile?.name)
}

function onboardingCompleted() {
  return Boolean(String(onboardingState?.completedAt || '').trim())
}

function estimateTypingMsForCharacters(count) {
  const characters = Math.max(0, Math.floor(Number(count || 0) || 0))
  const cpm = typingBenchmarkCharactersPerMinute()
  if (!characters || !cpm) {
    return 0
  }
  return Math.max(0, Math.round((characters / cpm) * 60000))
}

function formatDurationCompact(valueMs) {
  const totalSeconds = Math.max(0, Math.round((Number(valueMs) || 0) / 1000))
  if (totalSeconds < 60) {
    return `${totalSeconds}s`
  }
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, '0')}m`
  }
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`
}

function greetingLabel() {
  const name = onboardingProfileName()
  return name ? `Hi, ${name}` : `Hi from ${APP_NAME}`
}

function timeSavedTrayLabel() {
  if (!typingBenchmarkReady()) {
    return 'Finish Quick Start to estimate your typing time savings.'
  }
  return `Saved today: ${formatDurationCompact(currentDailyTimeSavedMs())}`
}

function normalizeDailyCharacterEntry(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return {
      characters: Math.max(0, Math.floor(Number(value?.characters ?? value?.count ?? 0) || 0)),
      estimatedTypingMs: Math.max(0, Math.floor(Number(value?.estimatedTypingMs || 0) || 0)),
      dictationMs: Math.max(0, Math.floor(Number(value?.dictationMs ?? value?.roundTripMs ?? 0) || 0)),
      sessions: Math.max(0, Math.floor(Number(value?.sessions || 0) || 0))
    }
  }
  return {
    characters: Math.max(0, Math.floor(Number(value || 0) || 0)),
    estimatedTypingMs: 0,
    dictationMs: 0,
    sessions: 0
  }
}

function normalizeDailyCharacterStats(input = {}, referenceDate = new Date()) {
  const allowedKeys = new Set(retainedDayKeys(referenceDate))
  const source = input && typeof input === 'object' ? input : {}
  const days = {}
  for (const [key, value] of Object.entries(source.days || {})) {
    if (!allowedKeys.has(String(key))) {
      continue
    }
    const entry = normalizeDailyCharacterEntry(value)
    if (entry.characters > 0 || entry.estimatedTypingMs > 0 || entry.dictationMs > 0 || entry.sessions > 0) {
      days[String(key)] = entry
    }
  }
  return { days }
}

function normalizeOutputHistoryEntry(input = {}) {
  const source = input && typeof input === 'object' ? input : {}
  const text = String(source?.text || '').replace(/\s+/g, ' ').trim()
  const mode = String(source?.mode || '').trim().toLowerCase() === 'improved'
    ? 'improved'
    : 'speech'
  const createdAt = String(source?.createdAt || '').trim()
  return {
    text: text.slice(0, 4000),
    mode,
    createdAt
  }
}

function normalizeOutputHistory(input = {}) {
  const source = input && typeof input === 'object' ? input : {}
  const rawEntries = Array.isArray(source.entries) ? source.entries : []
  const entries = rawEntries
    .map((entry) => normalizeOutputHistoryEntry(entry))
    .filter((entry) => entry.text)
    .slice(0, OUTPUT_HISTORY_LIMIT)
  return { entries }
}

async function loadDailyCharacterStats() {
  dailyCharacterStats = normalizeDailyCharacterStats(await readJsonFile(dailyCharacterStatsPath, {}))
}

async function saveDailyCharacterStats() {
  dailyCharacterStats = normalizeDailyCharacterStats(dailyCharacterStats)
  await writeJsonFile(dailyCharacterStatsPath, dailyCharacterStats)
}

async function loadOutputHistory() {
  outputHistory = normalizeOutputHistory(await readJsonFile(outputHistoryPath, {}))
}

async function saveOutputHistory() {
  outputHistory = normalizeOutputHistory(outputHistory)
  await writeJsonFile(outputHistoryPath, outputHistory)
}

async function recordOutputHistory(text, { improved = false } = {}) {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim()
  if (!normalized) {
    return null
  }

  outputHistory = normalizeOutputHistory(outputHistory)
  outputHistory.entries = [
    {
      text: normalized,
      mode: improved ? 'improved' : 'speech',
      createdAt: new Date().toISOString()
    },
    ...outputHistory.entries
  ].slice(0, OUTPUT_HISTORY_LIMIT)

  await saveOutputHistory()
  rebuildMenu()
  return outputHistory.entries[0]
}

function outputHistoryMenuLabel(entry) {
  const mode = String(entry?.mode || '').trim() === 'improved' ? 'Improved' : 'Speech'
  return `[${mode}] ${compactText(entry?.text || '', 96)}`
}

function currentDailyCharacterCount() {
  return normalizeDailyCharacterEntry(dailyCharacterStats?.days?.[dayKeyForDate()]).characters
}

function currentDailyEstimatedTypingMs() {
  const today = normalizeDailyCharacterEntry(dailyCharacterStats?.days?.[dayKeyForDate()])
  return Math.max(today.estimatedTypingMs, estimateTypingMsForCharacters(today.characters))
}

function currentDailyDictationMs() {
  return normalizeDailyCharacterEntry(dailyCharacterStats?.days?.[dayKeyForDate()]).dictationMs
}

function currentDailyBaseTimeSavedMs() {
  return Math.max(0, currentDailyEstimatedTypingMs() - currentDailyDictationMs())
}

function currentDailyVoiceDetailMs(baseSavedMs = currentDailyBaseTimeSavedMs()) {
  const ratio = Math.max(1, Number(DAILY_SAVINGS_VOICE_DETAIL_RATIO) || 1)
  if (ratio <= 1 || baseSavedMs <= 0) {
    return 0
  }
  const fullTypingMs = currentDailyEstimatedTypingMs()
  const detailMs = Math.round(fullTypingMs * (1 - (1 / ratio)))
  return Math.max(0, Math.min(baseSavedMs, detailMs))
}

function currentDailyTimeSavedMs() {
  const baseSavedMs = currentDailyBaseTimeSavedMs()
  const estimatedTypingMs = currentDailyEstimatedTypingMs()
  return Math.max(0, Math.min(estimatedTypingMs, baseSavedMs + currentDailyVoiceDetailMs(baseSavedMs)))
}

async function recordGeneratedCharacters(text, { dictationMs = 0 } = {}) {
  const count = Array.from(String(text || '')).length
  const roundTripMs = Math.max(0, Math.floor(Number(dictationMs || 0) || 0))
  if (!count && !roundTripMs) {
    return 0
  }

  dailyCharacterStats = normalizeDailyCharacterStats(dailyCharacterStats)
  const todayKey = dayKeyForDate()
  const today = normalizeDailyCharacterEntry(dailyCharacterStats.days[todayKey])
  dailyCharacterStats.days[todayKey] = {
    characters: today.characters + count,
    estimatedTypingMs: today.estimatedTypingMs + estimateTypingMsForCharacters(count),
    dictationMs: today.dictationMs + roundTripMs,
    sessions: today.sessions + 1
  }
  await saveDailyCharacterStats()
  rebuildMenu()
  return count
}

async function readSharedSpeechPreferences() {
  const parsed = await readJsonFile(speechPreferencesPath, {})
  return {
    sttDevice: normalizeSttDevicePreference(parsed?.sttDevice),
    sttModel: normalizeSttModelPreference(parsed?.sttModel),
    sttLanguages: normalizeSttLanguages(parsed?.sttLanguages),
    sttLanguagesChangedAt: sttLanguageChoice(parsed).changedAt,
    sttPromptTemplate: normalizeSttPromptTemplate(parsed?.sttPromptTemplate, defaultSttPromptTemplate()),
    sttPromptContext: normalizeSttPromptContext(parsed?.sttPromptContext)
  }
}

async function writeSharedSpeechPreferences(input = {}) {
  const previous = await readJsonFile(speechPreferencesPath, {})
  const payload = {
    sttDevice: normalizeSttDevicePreference(input?.sttDevice ?? previous?.sttDevice),
    sttModel: normalizeSttModelPreference(input?.sttModel ?? previous?.sttModel),
    sttLanguages: normalizeSttLanguages(input?.sttLanguages ?? previous?.sttLanguages),
    sttLanguagesChangedAt: input?.sttLanguages
      ? input.sttLanguagesChangedAt || sttLanguagesChangedAt(previous, input.sttLanguages)
      : previous?.sttLanguagesChangedAt,
    sttPromptTemplate: normalizeSttPromptTemplate(input?.sttPromptTemplate ?? previous?.sttPromptTemplate, defaultSttPromptTemplate()),
    sttPromptContext: normalizeSttPromptContext(input?.sttPromptContext ?? previous?.sttPromptContext)
  }
  await writeJsonFile(speechPreferencesPath, payload)
  return payload
}

async function readSharedRewritePreferences() {
  const primary = await readJsonFile(rewritePreferencesPath, {})
  const hasPrimaryPreferences = primary && typeof primary === 'object'
    && ['provider', 'think', 'model', 'temperature'].some((key) => primary[key] !== undefined)
  const parsed = hasPrimaryPreferences
    ? primary
    : await readJsonFile(legacyRewritePreferencesPath, {})
  const rawThink = String(parsed?.think || '').trim()
  const migratedThink = !rawThink || rawThink.toLowerCase() === 'default'
    ? 'off'
    : rawThink
  return {
    provider: String(parsed?.provider || '').trim(),
    think: normalizeRewriteThink(migratedThink),
    model: String(parsed?.model || '').trim(),
    temperature: normalizeRewriteTemperature(parsed?.temperature ?? 0.1)
  }
}

async function writeSharedRewritePreferences(input = {}) {
  const payload = {
    provider: String(input?.provider || runtimeConfig?.rewrite?.provider || '').trim(),
    think: normalizeRewriteThink(input?.think || currentRewriteThink || runtimeConfig?.rewrite?.ollama?.think || 'off'),
    model: String(input?.model || currentRewriteModel || runtimeConfig?.rewrite?.ollama?.model || '').trim(),
    temperature: normalizeRewriteTemperature(input?.temperature ?? currentRewriteTemperature ?? runtimeConfig?.rewrite?.ollama?.temperature ?? 0.1)
  }
  await writeJsonFile(rewritePreferencesPath, payload)
  return payload
}

async function loadTraySettings() {
  if (hotkeyManagedByEnv()) {
    trayHotkey = String(process.env.DICTATION_TRAY_HOTKEY).trim()
  } else {
    trayHotkey = DEFAULT_HOTKEY
  }

  const parsed = await readJsonFile(traySettingsPath, {})
  rewriteEnabled = normalizeRewriteEnabled(runtimeConfig?.dictation?.rewriteEnabled)
  duckingEnabled = normalizeDuckingEnabled(runtimeConfig?.dictation?.duckingEnabled)
  duckingLevel = normalizeDuckingLevel(runtimeConfig?.dictation?.duckingLevel)
  nearbyDuckingEnabled = Boolean(runtimeConfig?.nearbyDucking?.enabled)
  nearbyDuckingSharedSecret = String(runtimeConfig?.nearbyDucking?.sharedSecret || '').trim()
  if (!hotkeyManagedByEnv()) {
    trayHotkey = normalizeTrayHotkey(parsed?.hotkey)
  }
  if (parsed?.rewriteEnabled !== undefined) {
    rewriteEnabled = normalizeRewriteEnabled(parsed?.rewriteEnabled)
  }
  if (String(runtimeConfig?.rewrite?.provider || '').trim().toLowerCase() === 'none') {
    rewriteEnabled = false
  }
  if (parsed?.duckingEnabled !== undefined) {
    duckingEnabled = normalizeDuckingEnabled(parsed?.duckingEnabled)
  }
  if (parsed?.duckingLevel !== undefined) {
    duckingLevel = normalizeDuckingLevel(parsed?.duckingLevel)
  }
  if (parsed?.nearbyDuckingEnabled !== undefined) {
    nearbyDuckingEnabled = Boolean(parsed?.nearbyDuckingEnabled)
  }
  if (parsed?.nearbyDuckingSharedSecret !== undefined) {
    nearbyDuckingSharedSecret = String(parsed?.nearbyDuckingSharedSecret || '').trim()
  }
  sharedInferenceHostEnabled = parsed?.sharedInferenceHost === true
  sharedInferenceClientEnabled = parsed?.sharedInferenceClient === true
  if (parsed?.pressEnterAfterInsert !== undefined) {
    pressEnterAfterInsert = Boolean(parsed?.pressEnterAfterInsert)
  }
  shortcutMode = normalizeShortcutMode(parsed?.shortcutMode)
  pauseShortcutInGames = parsed?.pauseShortcutInGames !== false
  if (parsed?.promptHotkey !== undefined) {
    promptTrayHotkey = normalizePromptHotkey(parsed?.promptHotkey)
    if (promptTrayHotkey === trayHotkey) {
      promptTrayHotkey = DEFAULT_PROMPT_HOTKEY
    }
  }
  preferredInputDeviceId = normalizeInputDeviceId(parsed?.inputDeviceId)
  callNotesAfterSave = normalizeCallNotesHookCommand(parsed?.callNotes?.afterSave)
  callNotesPlugins = normalizeCallPlugins(parsed?.callNotes?.plugins)
  callNotesSegmentSeconds = normalizeCallSegmentSeconds(parsed?.callNotes?.segmentSeconds)
  callNotesKeepAudio = parsed?.callNotes?.keepAudio === true
}

function callNotesSettings() {
  const settings = {}
  if (callNotesAfterSave) {
    settings.afterSave = callNotesAfterSave
  }
  if (callNotesPlugins.length) {
    settings.plugins = callNotesPlugins
  }
  if (callNotesSegmentSeconds) {
    settings.segmentSeconds = callNotesSegmentSeconds
  }
  if (callNotesKeepAudio) {
    settings.keepAudio = true
  }
  return Object.keys(settings).length ? settings : undefined
}

async function saveTraySettings() {
  await writeJsonFile(traySettingsPath, {
    hotkey: hotkeyManagedByEnv() ? undefined : trayHotkey,
    rewriteEnabled,
    duckingEnabled,
    duckingLevel,
    nearbyDuckingEnabled,
    nearbyDuckingSharedSecret: nearbyDuckingSharedSecret || undefined,
    sharedInferenceHost: sharedInferenceHostEnabled || undefined,
    sharedInferenceClient: sharedInferenceClientEnabled || undefined,
    pressEnterAfterInsert,
    shortcutMode,
    pauseShortcutInGames,
    promptHotkey: promptTrayHotkey,
    inputDeviceId: preferredInputDeviceId || undefined,
    callNotes: callNotesSettings()
  })
}

function buildFallbackIcon(size = 256) {
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 256 256">
      <rect width="256" height="256" rx="52" fill="#0f1115"/>
      <path fill="#ffffff" d="M125 83c43 0 75 20 75 45s-32 45-75 45h-10v-21h11c22 0 35-10 35-24s-13-24-35-24h-11V83h10Z"/>
      <rect x="55" y="83" width="75" height="21" rx="7" fill="#ffffff"/>
      <rect x="55" y="152" width="75" height="21" rx="7" fill="#ffffff"/>
      <path fill="#ffffff" d="M75 108h19c4 0 6 3 6 6s-2 6-6 6h-5v17h5c4 0 6 3 6 6s-2 6-6 6H75c-4 0-6-3-6-6s2-6 6-6h5v-17h-5c-4 0-6-3-6-6s2-6 6-6Z"/>
    </svg>
  `.trim()
  return nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`)
}

function loadIconSvgSource() {
  try {
    return readFileSync(APP_ICON_SVG_PATH, 'utf8')
  } catch {
    return ''
  }
}

function buildTrayIconVariant(kind = 'ready', size = 64) {
  const active = kind !== 'ready'
  const logoPath = process.platform === 'darwin'
    ? active
      ? BRAND_LOGO_DARK_PNG_PATH
      : BRAND_LOGO_TEMPLATE_PNG_PATH
    : active
      ? BRAND_LOGO_ACTIVE_PNG_PATH
      : BRAND_LOGO_DARK_PNG_PATH
  const logoImage = nativeImage.createFromPath(logoPath)
  if (!logoImage.isEmpty()) {
    const resized = logoImage.resize({ width: size, height: size, quality: 'best' })
    if (process.platform === 'darwin' && !active && typeof resized.setTemplateImage === 'function') {
      resized.setTemplateImage(true)
    }
    return resized
  }

  const palette = TRAY_ICON_PALETTES[kind] || TRAY_ICON_PALETTES.ready
  const sourceSvg = loadIconSvgSource()
  if (!sourceSvg) {
    return buildFallbackIcon(size)
  }

  const recoloredSvg = sourceSvg
    .replace(/#0dcdfc/gi, palette.accent)
    .replace(/#20a3f5/gi, palette.primary)
    .replace(/#3378ed/gi, palette.depth)
  const image = nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(recoloredSvg).toString('base64')}`)
  return image.isEmpty()
    ? buildFallbackIcon(size)
    : image.resize({ width: size, height: size, quality: 'best' })
}

function trayIconState() {
  return voiceState.phase === 'idle' ? 'ready' : 'hot'
}

function loadIconAsset() {
  const iconPath = process.platform === 'win32' ? APP_ICON_ICO_PATH : APP_ICON_PNG_PATH
  const primaryIcon = nativeImage.createFromPath(iconPath)
  if (!primaryIcon.isEmpty()) {
    return primaryIcon
  }

  const fallbackIcon = nativeImage.createFromPath(APP_ICON_PNG_PATH)
  if (!fallbackIcon.isEmpty()) {
    return fallbackIcon
  }

  return null
}

function loadTrayIconAsset(size = 32) {
  const candidates = process.platform === 'win32'
    ? [APP_ICON_ICO_PATH, BRAND_LOGO_LIGHT_PNG_PATH, APP_ICON_PNG_PATH]
    : [BRAND_LOGO_DARK_PNG_PATH, APP_ICON_PNG_PATH]

  for (const iconPath of candidates) {
    const image = nativeImage.createFromPath(iconPath)
    if (!image.isEmpty()) {
      return image.resize({ width: size, height: size, quality: 'best' })
    }
  }

  return null
}

function appIcon() {
  if (windowIcon && !windowIcon.isEmpty()) {
    return windowIcon
  }

  windowIcon = loadIconAsset() || buildFallbackIcon(256)
  return windowIcon
}

function currentTrayIcon() {
  const state = trayIconState()
  const cached = trayIcons.get(state)
  if (cached && !cached.isEmpty()) {
    return cached
  }

  const icon = process.platform === 'win32'
    ? (loadTrayIconAsset(32) || buildTrayIconVariant(state, 32))
    : buildTrayIconVariant(state, 64)
  trayIcons.set(state, icon)
  return icon
}

function configureSessionPermissions(targetSession) {
  if (!targetSession) {
    return
  }

  targetSession.setPermissionCheckHandler((_webContents, permission) => {
    return ALLOWED_PERMISSIONS.has(String(permission || '').trim().toLowerCase())
  })

  targetSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(ALLOWED_PERMISSIONS.has(String(permission || '').trim().toLowerCase()))
  })
}

function installPermissionHandlers() {
  configureSessionPermissions(session.defaultSession)
}

async function ensureVoiceWindow() {
  await ensureCaptureBackend().catch(() => null)
  await syncCaptureBackendConfig({ refresh: true }).catch((error) => {
    console.error('[dictray] Failed to initialize native capture backend:', error?.message || error)
  })
  if (process.platform === 'darwin') {
    await initMacosVoiceOverlayBridge().catch((error) => {
      console.error('[dictray] macOS overlay setup failed:', error?.message || error)
    })
  }
  if (process.platform === 'win32') {
    await initWindowsVoiceOverlayBridge().catch((error) => {
      console.error('[dictray] Windows overlay setup failed:', error?.message || error)
    })
  }
  return null
}

async function ensureInputSourceWindow() {
  return null
}

async function openInputSourceWindow() {
  if (process.platform === 'darwin') {
    await refreshInputSources()
    showNotification(APP_NAME, 'Microphone list refreshed from macOS audio devices.')
    return null
  }

  if (process.platform === 'win32') {
    await refreshInputSources()
    showNotification(APP_NAME, 'Microphone list refreshed from Windows input devices.')
    return null
  }

  if (!linuxNativeUtilityWindowsEnabled()) {
    showNotification(APP_NAME, 'Microphone setup now requires the native GNOME utility window.')
    return null
  }

  try {
    await launchLinuxNativeInputSourceWindow()
    return null
  } catch (error) {
    console.error('[dictray] Failed to open native Linux input source window:', error?.message || error)
    showNotification(APP_NAME, compactText(error?.message || error || 'Failed to open input source window.', 180))
    return null
  }
}

async function ensureOnboardingWindow() {
  return null
}

async function openOnboardingWindow({ markSeen = false } = {}) {
  if (markSeen && !onboardingState.seenAt) {
    onboardingState.seenAt = new Date().toISOString()
    await saveOnboardingState().catch(() => null)
    rebuildMenu()
  }

  if (process.platform === 'darwin') {
    try {
      await launchMacosNativeOnboardingWindow()
    } catch (error) {
      console.error('[dictray] Failed to open native macOS Quick Start window:', error?.message || error)
      showNotification(APP_NAME, compactText(error?.message || error || 'Failed to open Quick Start.', 180))
    }
    return null
  }

  if (process.platform === 'win32') {
    try {
      await launchWindowsNativeOnboardingWindow()
    } catch (error) {
      console.error('[dictray] Failed to open native Windows Quick Start window:', error?.message || error)
      showNotification(APP_NAME, compactText(error?.message || error || 'Failed to open Quick Start.', 180))
    }
    return null
  }

  if (!linuxNativeUtilityWindowsEnabled()) {
    showNotification(APP_NAME, 'Quick Start now requires the native GNOME utility window.')
    return null
  }

  linuxOnboardingUiPending = false
  linuxOnboardingUiError = ''
  await syncLinuxOnboardingState().catch(() => null)
  try {
    await launchLinuxNativeOnboardingWindow()
    return null
  } catch (error) {
    console.error('[dictray] Failed to open native Linux onboarding window:', error?.message || error)
    showNotification(APP_NAME, compactText(error?.message || error || 'Failed to open Quick Start.', 180))
    return null
  }
}

// Asked once, on installs whose Quick Start came before it asked for
// languages. The answer is stored either way, so it never comes back.
async function maybeAskSpokenLanguages() {
  if (process.platform !== 'darwin' || !onboardingState.completedAt || !sttPreferences.supported) {
    return
  }
  const unanswered = async () => !(await readSharedSpeechPreferences()).sttLanguagesChangedAt
  try {
    if (!await unanswered()) {
      return
    }
    const picked = await askSpokenLanguages({ options: STT_LANGUAGE_OPTIONS, fallback: STT_LANGUAGE_EN })
    // The menu or a paired device may have answered while the dialog was open.
    if (!picked.length && !await unanswered()) {
      return
    }
    const current = normalizeSttLanguages(sttPreferences.selectedLanguages)
    if (!picked.length) {
      await writeSharedSpeechPreferences({ sttLanguages: current, sttLanguagesChangedAt: DECLINED_LANGUAGE_CHOICE })
    } else if (picked.join(',') !== current.join(',')) {
      await updateSttPreferences({ sttLanguages: picked })
    } else {
      await writeSharedSpeechPreferences({ sttLanguages: picked })
      void sharedInferenceClient?.beat?.()
    }
  } catch (error) {
    console.error('[dictray] Could not ask for languages:', error?.message || error)
  }
}

async function maybeShowOnboarding() {
  if (!FORCE_ONBOARDING && onboardingState.seenAt) {
    return
  }
  await openOnboardingWindow({ markSeen: !onboardingState.seenAt }).catch((error) => {
    console.error(`[dictray] Failed to open onboarding: ${error?.message || error}`)
  })
}

function onboardingStatePayload() {
  const currentSpeechEffort = normalizeSpeechEffort(onboardingState?.choices?.speechEffort)
    || speechEffortForModel(runtimeConfig?.stt?.local?.model || sttPreferences.currentModel || 'base.en')
  return {
    sampleText: ONBOARDING_SAMPLE_TEXT,
    state: onboardingState,
    runtime: {
      sttProvider: String(speech?.label || latestHealth.stt?.providerLabel || runtimeConfig?.stt?.provider || '').trim(),
      rewriteProvider: String(rewriteProvider?.label || latestHealth.rewrite?.providerLabel || runtimeConfig?.rewrite?.provider || '').trim(),
      rewriteEnabled,
      speechEffort: currentSpeechEffort,
      sttPromptTemplate: sttPreferences.selectedTemplate,
      sttPromptContext: sttPreferences.selectedPromptContext || onboardingState?.choices?.sttPromptContext || '',
      sttLanguages: normalizeSttLanguages(sttPreferences.selectedLanguages),
      sttLanguageOptions: STT_LANGUAGE_OPTIONS,
      hotkey: trayHotkey,
      hotkeyManagedByEnv: hotkeyManagedByEnv(),
      hotkeyPresets: HOTKEY_PRESETS
    }
  }
}

async function completeOnboarding(input = {}) {
  const measuredAt = new Date().toISOString()
  const profileName = normalizeProfileName(input?.profile?.name)
  const rewriteCleanup = Boolean(input?.choices?.rewriteCleanup)
  const speechEffort = normalizeSpeechEffort(input?.choices?.speechEffort)
    || speechEffortForModel(runtimeConfig?.stt?.local?.model || sttPreferences.currentModel || 'base.en')
  const pushToTalkHotkey = normalizeTrayHotkey(input?.choices?.pushToTalkHotkey || trayHotkey || DEFAULT_HOTKEY)
  const sttPromptContext = normalizeSttPromptContext(input?.choices?.sttPromptContext)
  const requestedSttLanguages = normalizeSttLanguages(input?.choices?.sttLanguages)
  const sttLanguages = requestedSttLanguages.length
    ? requestedSttLanguages
    : normalizeSttLanguages(sttPreferences.selectedLanguages)
  const typingBenchmark = buildTypingBenchmark({
    ...input?.typingBenchmark,
    measuredAt
  })
  if (!typingBenchmark.elapsedMs) {
    throw new Error('Complete the typing benchmark before finishing Quick Start.')
  }
  if (!profileName) {
    throw new Error('Add your name before finishing Quick Start.')
  }

  onboardingState = normalizeOnboardingState({
    ...onboardingState,
    seenAt: onboardingState.seenAt || measuredAt,
    completedAt: measuredAt,
    profile: {
      ...onboardingState.profile,
      name: profileName
    },
    choices: {
      ...onboardingState.choices,
      rewriteCleanup,
      speechEffort,
      pushToTalkHotkey,
      sttPromptContext
    },
    typingBenchmark
  })

  sttPreferences = {
    ...sttPreferences,
    selectedLanguages: sttLanguages.length ? sttLanguages : [STT_LANGUAGE_EN],
    selectedPromptContext: sttPromptContext
  }
  // Saved with the other speech preferences: otherwise the next start would
  // bring back whatever model was stored before Quick Start.
  const storedSpeechPreferences = await readSharedSpeechPreferences().catch(() => ({ sttModel: '' }))
  const sttModel = onboardingSttModelPreference(onboardingState.choices.speechEffort, storedSpeechPreferences.sttModel)
  runtimeConfig.stt.local.model = sttModelNameForPreference(sttModel, sttPreferences.selectedLanguages)
  applySttLanguagesToConfig(sttPreferences.selectedLanguages)
  applySttPromptTemplateToConfig(sttPreferences.selectedTemplate || defaultSttPromptTemplate())
  await replaceSpeechProvider(runtimeConfig.stt)
  sttReadyForDictation = false

  if (!hotkeyManagedByEnv()) {
    trayHotkey = onboardingState.choices.pushToTalkHotkey
    await registerHotkey()
  }

  if (rewriteCleanup && rewriteProviderId() === 'none') {
    runtimeConfig.rewrite.provider = 'ollama'
    rewriteProvider = createRewriteProvider(runtimeConfig.rewrite)
  }

  rewriteEnabled = rewriteCleanup && rewriteProviderId() !== 'none'
  await writeSharedRewritePreferences({
    provider: runtimeConfig.rewrite.provider,
    think: currentRewriteThink,
    model: currentRewriteModel,
    temperature: currentRewriteTemperature
  })
  await writeSharedSpeechPreferences({
    sttModel,
    sttPromptContext,
    sttLanguages: sttPreferences.selectedLanguages
  })
  await saveTraySettings()
  await saveOnboardingState()
  await scheduleSttWarmup({ notifyReady: false }).catch(() => null)
  await refreshRuntimeState(false)
  rebuildMenu()
  linuxOnboardingUiError = ''
  macosOnboardingUiError = ''
  windowsOnboardingUiError = ''
  await syncLinuxOnboardingState().catch(() => null)
  await syncMacosOnboardingState().catch(() => null)
  await syncWindowsOnboardingState().catch(() => null)
  return onboardingStatePayload()
}

function updateVoiceState(patch = {}) {
  voiceState = {
    ...voiceState,
    ...patch
  }
  // A cancel stays flagged for the rest of its idle notice; the next turn
  // clears it.
  if (voiceState.phase !== 'idle') {
    voiceState.cancelled = false
  }
  if (voiceState.phase === 'idle' && (String(voiceState.note || '').trim() || String(voiceState.error || '').trim())) {
    scheduleVoiceStateNoticeClear()
  } else {
    clearVoiceStateNoticeClearTimer()
  }
  rebuildMenu()
  syncVoiceOverlay()
  scheduleGnomePanelStateSync()
  void syncMacosMenuState()
  void syncWindowsTrayState()
}

function clearVoiceState(error = '') {
  updateVoiceState({
    phase: 'idle',
    transcript: '',
    finalText: '',
    targetWindow: '',
    targetBounds: null,
    targetElementBounds: null,
    note: '',
    error: String(error || '')
  })
}

function phaseLabel() {
  switch (voiceState.phase) {
    case 'listening':
      return 'State: listening'
    case 'transcribing':
      return 'State: transcribing'
    case 'rewriting':
      return 'State: rewriting'
    case 'inserting':
      return 'State: inserting'
    case 'pending_insert':
      return 'State: waiting to insert'
    case 'processing':
      return 'State: listening'
    default:
      return 'State: idle'
  }
}

function runtimeLabel() {
  const device = String(sttPreferences.currentDevice || '').trim()
  const model = String(sttPreferences.currentModel || '').trim()
  const modelLabel = model
    ? sttModelMenuLabel(runtimeSttModelPreference(model) || model)
    : ''
  return [device ? sttDeviceLabel(device) : '', modelLabel].filter(Boolean).join(' / ') || 'Ready'
}

function healthValue(ok, up = 'ready', down = 'down') {
  return ok ? up : down
}

function sttDeviceLabel(value) {
  return value === STT_DEVICE_GPU ? 'GPU (CUDA)' : 'CPU'
}

// "auto" falls back to the CPU when the GPU cannot be used; say so where the
// device is chosen rather than letting a 50 s CPU transcription pass as normal.
function sttDeviceMenuTitle() {
  if (!sttPreferences.gpuUnavailableReason) {
    return 'Speech to Text Device'
  }
  return `Speech to Text Device: ${sttDeviceLabel(sttPreferences.currentDevice || STT_DEVICE_CPU)} (GPU unavailable)`
}

function gpuStatusMenuItems(actionItem) {
  const reason = sttPreferences.gpuUnavailableReason
  if (!reason) {
    return []
  }
  const items = [{ label: `GPU unavailable: ${compactText(reason, 90)}`, enabled: false }]
  if (gpuAccelerationInstall) {
    items.push({ label: 'Installing GPU libraries…', enabled: false })
  } else if (gpuInstallCanHelp(sttPreferences.gpuUnavailableKind)) {
    items.push({
      label: `Enable GPU Acceleration (downloads ${CUDA_DOWNLOAD_SIZE_LABEL})`,
      ...actionItem('enable_gpu_acceleration')
    })
  }
  items.push({ type: 'separator' })
  return items
}

function speechEngineBusy() {
  return Boolean(
    activeSubmission
    || controlCapture
    || voiceState.phase !== 'idle'
    || sttWarmupInFlight
    || sttKeepWarmInFlight
  )
}

/**
 * Waits, without a deadline, until no dictation or warmup uses the speech
 * engine, then claims it: beginCaptureTurn refuses new dictations until
 * releaseSpeechEngine(). The check and the claim run in the same tick, so a
 * dictation cannot slip in between.
 */
async function claimIdleSpeechEngine() {
  while (speechEngineBusy()) {
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  speechEngineSwapInProgress = true
}

function releaseSpeechEngine() {
  speechEngineSwapInProgress = false
}

/**
 * Downloads cuBLAS/cuDNN with the bundled Python's pip, then restarts the
 * speech engine so "auto" picks the GPU. Dictation keeps running on the CPU
 * during the download; the restart waits for the current one to finish.
 */
function enableGpuAcceleration() {
  if (gpuAccelerationInstall) {
    return gpuAccelerationInstall
  }
  gpuAccelerationInstall = (async () => {
    const pythonBin = String(runtimeConfig?.stt?.local?.pythonBin || '').trim()
    showNotification(APP_NAME, `Downloading GPU libraries (${CUDA_DOWNLOAD_SIZE_LABEL}). Dictation keeps working on the CPU meanwhile.`)
    void appendDiagnosticsLog('gpu-acceleration-install', { pythonBin })
    rebuildMenu()

    let result
    try {
      // The daemon holds the DLLs open, so it stops before the folders swap.
      result = await installCudaLibraries({
        pythonBin,
        beforeSwap: async () => {
          await claimIdleSpeechEngine()
          await speech.dispose()
        }
      })
      void appendDiagnosticsLog('gpu-acceleration-install-result', result)
      if (result.ok) {
        await speech.warmStt().catch(() => null)
      }
    } finally {
      releaseSpeechEngine()
    }
    if (!result.ok) {
      showNotification(APP_NAME, `GPU libraries could not be installed: ${compactText(result.error, 120)}`)
      return result
    }

    await refreshRuntimeState(false)
    if (sttPreferences.gpuUnavailableReason) {
      showNotification(APP_NAME, `GPU libraries installed, but the GPU is still unavailable: ${compactText(sttPreferences.gpuUnavailableReason, 100)}`)
    } else if (sttPreferences.currentDevice === STT_DEVICE_GPU) {
      showNotification(APP_NAME, `GPU acceleration is on: ${SPEECH_TO_TEXT_LABEL} now runs on the GPU (CUDA).`)
    } else {
      showNotification(APP_NAME, 'GPU libraries installed. Choose GPU (CUDA) under Speech to Text Device to use it.')
    }
    return result
  })().finally(() => {
    gpuAccelerationInstall = null
    rebuildMenu()
  })
  return gpuAccelerationInstall
}

function sttDeviceMenuLabel(value) {
  const normalized = String(value || '').trim().toLowerCase()
  if (normalized === STT_DEVICE_GPU) {
    return sttPreferences.gpuUnavailableReason
      ? 'GPU (CUDA): unavailable, see above'
      : 'GPU (CUDA): faster, needs compatible GPU/driver'
  }
  if (normalized === STT_DEVICE_CPU) {
    return 'CPU: works everywhere, slower on bigger models'
  }
  return `${sttDeviceLabel(value)} (${compactText(normalized, 28)})`
}

function sttModelMenuLabel(value) {
  const normalized = String(value || '').trim().toLowerCase()
  const modelName = sttModelNameForPreference(normalized, sttPreferences.selectedLanguages)
  switch (normalized) {
    case STT_MODEL_TINY:
      return `Tiny (${modelName})`
    case STT_MODEL_MIDDLE:
      return `Middle (${modelName})`
    case STT_MODEL_ADVANCED:
      return `Advanced (${modelName})`
    case STT_MODEL_PRECISE:
      return `Precise (${modelName})`
    default:
      return String(value || 'Unknown')
  }
}

function sttModelMenuOptionLabel(value) {
  const normalized = normalizeSttModelPreference(value) || String(value || '').trim().toLowerCase()
  if (normalized === STT_MODEL_TINY) {
    return `tiny (${sttModelNameForPreference(normalized, sttPreferences.selectedLanguages)}) - fastest, lower detail`
  }
  if (normalized === STT_MODEL_MIDDLE) {
    return `middle (${sttModelNameForPreference(normalized, sttPreferences.selectedLanguages)}) - balanced speed and accuracy`
  }
  if (normalized === STT_MODEL_PRECISE) {
    return `${sttModelMenuLabel(normalized)} - most accurate, heavier on CPU`
  }
  if (normalized === STT_MODEL_ADVANCED || normalized.includes('small') || normalized.includes('large')) {
    return `${sttModelMenuLabel(normalized)} - highest quality, slower`
  }
  if (normalized.includes('base')) {
    return `${sttModelMenuLabel(normalized)} - baseline, stable`
  }
  return `${sttModelMenuLabel(normalized)} - compatible choice`
}

function rewriteProviderId() {
  return String(rewriteProvider?.id || runtimeConfig?.rewrite?.provider || 'none').trim() || 'none'
}

function rewriteProviderLabel() {
  return String(rewriteProvider?.label || latestHealth.rewrite?.providerLabel || rewriteProviderId()).trim() || TEXT_IMPROVEMENT_LABEL
}

function rewriteProviderMenuLabel(value = rewriteProviderId()) {
  switch (normalizeRewriteProviderId(value)) {
    case 'ollama':
      return 'Ollama'
    case 'none':
    default:
      return 'Off'
  }
}

function rewriteSupportsModelSelection() {
  return Boolean(rewriteProvider?.supportsModelSelection?.())
}

function rewriteStatusLabel() {
  if (rewriteProviderId() === 'none') {
    return 'disabled'
  }
  return currentRewriteModel || rewriteProviderLabel()
}

function rewriteThinkSetting() {
  return normalizeRewriteThink(currentRewriteThink || runtimeConfig?.rewrite?.ollama?.think || 'off')
}

function nearbyDuckingStatusLabel() {
  if (!nearbyDuckingEnabled) {
    return 'Disabled'
  }
  if (nearbyDuckingSharedSecret) {
    return 'Enabled and paired'
  }
  return runtimeConfig?.nearbyDucking?.allowUnsigned === true
    ? 'Enabled, unsigned LAN mode'
    : 'Enabled, pairing required'
}

function buildNearbyDuckingMenuTemplate() {
  return [
    {
      label: nearbyDuckingStatusLabel(),
      enabled: false
    },
    {
      label: 'Enable Nearby Ducking',
      type: 'checkbox',
      checked: nearbyDuckingEnabled,
      click: (item) => {
        void updateNearbyDuckingEnabled(Boolean(item.checked))
      }
    },
    { type: 'separator' },
    ...sharedInferenceStatusLines().map((label) => ({ label, enabled: false })),
    {
      label: SHARE_SPEECH_MODEL_LABEL,
      type: 'checkbox',
      checked: sharedInferenceHostEnabled,
      click: (item) => {
        void updateSharedInferenceHost(Boolean(item.checked))
      }
    },
    {
      label: useSharedSpeechModelLabel(),
      type: 'checkbox',
      checked: sharedInferenceClientEnabled,
      click: (item) => {
        void updateSharedInferenceClient(Boolean(item.checked))
      }
    },
    { type: 'separator' },
    {
      label: 'Show Pairing Code',
      click: () => {
        void startNearbyDuckingPairingHost()
      }
    },
    {
      label: 'Connect with Code',
      click: () => {
        void connectNearbyDuckingPairing()
      }
    },
    ...(nearbyDuckingSharedSecret
      ? [{
          type: 'separator'
        }, {
          label: 'Forget Paired Device',
          click: () => {
            void forgetNearbyDuckingPairing()
          }
        }]
      : [])
  ]
}

function rebuildMenu() {
  if (!tray) {
    return
  }

  const greetingMenuLabel = greetingLabel()
  const dailyTimeSavedLabel = compactText(timeSavedTrayLabel(), 110)
  const quickStartMenuLabel = onboardingCompleted() ? 'Open Quick Start' : 'Finish Quick Start'
  const historyMenu = outputHistory.entries.length > 0
    ? [{
        label: 'Click any entry to copy it',
        enabled: false
      }, {
        type: 'separator'
      }, ...outputHistory.entries.map((entry) => ({
        label: outputHistoryMenuLabel(entry),
        click: () => {
          clipboard.writeText(String(entry?.text || ''))
          showNotification(APP_NAME, 'Saved text copied to clipboard.')
        }
      }))]
    : [{
        label: 'No saved text yet',
        enabled: false
      }]

  const modelMenu = rewriteSupportsModelSelection()
    ? rewriteModels.length
      ? rewriteModels.map((model) => ({
        label: String(model?.name || '').trim() || 'unknown',
        type: 'radio',
        checked: String(model?.name || '').trim() === currentRewriteModel,
        click: () => {
          void switchRewriteModel(String(model?.name || '').trim())
        }
      }))
      : [{
          label: latestHealth.rewrite?.ok === false
            ? `Unavailable: ${compactText(latestHealth.rewrite?.error || `${rewriteProviderLabel()} is down`, 70)}`
            : `No ${rewriteProviderLabel()} models found`,
          enabled: false
        }]
    : [{
        label: rewriteProviderId() === 'none'
          ? 'Choose Text Improvement Provider first'
          : `Model selection unavailable for ${rewriteProviderLabel()}`,
        enabled: false
      }]

  const rewriteThinkMenu = [{
    label: rewriteThinkMenuOptionLabel('off'),
    type: 'radio',
    checked: normalizeRewriteThink(currentRewriteThink) === 'off',
    click: () => {
      void updateRewriteThink('off')
    }
  }, {
    label: rewriteThinkMenuOptionLabel('default'),
    type: 'radio',
    checked: normalizeRewriteThink(currentRewriteThink) === 'default',
    click: () => {
      void updateRewriteThink('default')
    }
  }, {
    label: rewriteThinkMenuOptionLabel('on'),
    type: 'radio',
    checked: normalizeRewriteThink(currentRewriteThink) === 'on',
    click: () => {
      void updateRewriteThink('on')
    }
  }]

  const rewriteTemperatureMenu = REWRITE_TEMPERATURE_OPTIONS.map((value) => ({
    label: rewriteTemperatureMenuOptionLabel(value),
    type: 'radio',
    checked: normalizeRewriteTemperature(currentRewriteTemperature) === value,
    click: () => {
      void updateRewriteTemperature(value)
    }
  }))

  const rewriteProviderMenu = [{
    label: 'Off (skip text improvement)',
    type: 'radio',
    checked: rewriteProviderId() === 'none',
    click: () => {
      void updateRewriteProvider('none')
    }
  }, {
    label: 'Ollama (local rewrite provider)',
    type: 'radio',
    checked: rewriteProviderId() === 'ollama',
    click: () => {
      void updateRewriteProvider('ollama')
    }
  }]

  const selectedInputDevice = selectedInputSource()
  const inputSourceMenu = [
    {
      label: inputSourcePrimaryActionLabel(),
      click: () => {
        void openInputSourceWindow()
      }
    },
    { type: 'separator' },
    ...(preferredInputDeviceId && inputDeviceState.available.length && !selectedInputDevice
      ? [{
          label: 'Selected microphone is unavailable. Falling back to the system default when needed.',
          enabled: false
        }]
      : []),
    ...(inputDeviceState.error
      ? [{
          label: `Status: ${compactText(inputDeviceState.error, 72)}`,
          enabled: false
        }]
      : []),
    {
      label: 'System Default',
      type: 'radio',
      checked: !preferredInputDeviceId,
      click: () => {
        void updateInputSourcePreference('')
      }
    },
    ...(inputDeviceState.available.length
      ? inputDeviceState.available.map((device) => ({
          label: compactText(device.label, 56),
          type: 'radio',
          checked: preferredInputDeviceId === device.deviceId,
          click: () => {
            void updateInputSourcePreference(device.deviceId)
          }
        }))
      : [{
          label: inputDeviceState.permission === 'denied'
            ? 'Microphone access denied'
            : inputDeviceState.permission === 'granted'
              ? 'No microphones detected'
              : 'Start dictation once to grant microphone access',
          enabled: false
        }]),
    { type: 'separator' },
    {
      label: 'Refresh Inputs',
      click: () => {
        void refreshInputSources()
      }
    }
  ]

  const sttDeviceMenu = sttPreferences.supported
    ? [...gpuStatusMenuItems((action) => ({ click: () => void handleExternalMenuCommand({ action }) })), ...sttPreferences.options.map((value) => ({
        label: sttDeviceMenuLabel(value),
        type: 'radio',
        checked: sttPreferences.selectedDevice === value,
        click: () => {
          void updateSttPreferences({ sttDevice: value })
        }
      }))]
    : [{
        label: 'Not available for this STT provider',
        enabled: false
      }]

  const sttModelMenu = sttPreferences.supported
    ? sttPreferences.modelOptions.map((value) => ({
        label: sttModelMenuOptionLabel(value),
        type: 'radio',
        checked: sttPreferences.selectedModel === value,
        click: () => {
          void updateSttPreferences({ sttModel: value })
        }
      }))
    : [{
        label: 'Not available for this STT provider',
        enabled: false
      }]

  const sttLanguageMenu = sttPreferences.supported
    ? [
        { label: sttLanguagesLabel(sttPreferences.selectedLanguages), enabled: false },
        { label: 'Tick every language you speak', enabled: false },
        { type: 'separator' },
        ...sttPreferences.languageOptions.map((code) => ({
          label: sttLanguageLabel(code),
          type: 'checkbox',
          checked: sttPreferences.selectedLanguages.includes(code),
          click: (item) => {
            void setSttLanguageEnabled(code, Boolean(item.checked))
          }
        }))
      ]
    : [{
        label: 'Not available for this STT provider',
        enabled: false
      }]

  const sttPromptTemplateMenu = sttPreferences.templateSupported
    ? sttPreferences.templateOptions.map((value) => ({
        label: sttPromptTemplateMenuLabel(value),
        type: 'radio',
        checked: sttPreferences.selectedTemplate === value,
        click: () => {
          void updateSttPromptTemplate(value)
        }
      }))
    : [{
        label: 'Only available for local Speech to Text',
        enabled: false
      }]

  const duckingLevelMenu = DUCKING_LEVEL_OPTIONS.map((value) => ({
    label: duckingLevelMenuLabel(value),
    type: 'radio',
    checked: duckingLevel === value,
    click: () => {
      void updateDuckingLevel(value)
    }
  }))

  const menu = Menu.buildFromTemplate([
    { label: greetingMenuLabel, enabled: false },
    { label: dailyTimeSavedLabel, enabled: false },
    ...sharedInferenceLinkMenuItems(),
    ...accessibilityMenuItems(({ label, action }) => ({ label, command: { action } })),
    {
      label: 'History',
      submenu: historyMenu
    },
    { type: 'separator' },
    {
      label: 'Output Ducking',
      submenu: [
        {
          label: duckingEnabled ? `Enabled (${duckingPercentLabel()})` : 'Disabled',
          enabled: false
        },
        {
          label: 'Enable Ducking',
          type: 'checkbox',
          checked: duckingEnabled,
          click: (item) => {
            void updateDuckingEnabled(Boolean(item.checked))
          }
        },
        { type: 'separator' },
        ...duckingLevelMenu
      ]
    },
    {
      label: 'Nearby Ducking',
      submenu: buildNearbyDuckingMenuTemplate()
    },
    { type: 'separator' },
    {
      label: 'Input Source',
      submenu: inputSourceMenu
    },
    {
      label: sttDeviceMenuTitle(),
      submenu: sttDeviceMenu
    },
    {
      label: 'Speech to Text Model',
      submenu: sttModelMenu
    },
    {
      label: 'Languages You Speak',
      submenu: sttLanguageMenu
    },
    {
      label: 'Speech to Text Template',
      submenu: sttPromptTemplateMenu
    },
    { type: 'separator' },
    {
      label: 'Improve Text',
      type: 'checkbox',
      checked: rewriteEnabled,
      click: (item) => {
        void updateRewriteEnabled(Boolean(item.checked))
      }
    },
    ...(rewriteEnabled
      ? [{
          label: 'Text Improvement Provider',
          submenu: rewriteProviderMenu
        },
        {
          label: 'Text Improvement Model',
          submenu: modelMenu
        },
        {
          label: 'Text Improvement Thinking',
          submenu: rewriteThinkMenu
        },
        {
          label: 'Text Improvement Temperature',
          submenu: rewriteTemperatureMenu
        }]
      : []),
    { type: 'separator' },
    {
      label: 'Dictation Shortcut',
      submenu: hotkeyManagedByEnv()
        ? [{
            label: `Managed by DICTATION_TRAY_HOTKEY: ${formatHotkey(trayHotkey)}`,
            enabled: false
          }]
        : HOTKEY_PRESETS.map((preset) => ({
            label: preset.label,
            type: 'radio',
            checked: trayHotkey === preset.value,
            click: () => {
              void updateTrayHotkey(preset.value)
            }
          }))
    },
    {
      label: 'Shortcut Mode',
      submenu: [{
        label: 'Press once to start, again to stop',
        type: 'radio',
        checked: shortcutMode === SHORTCUT_MODE_TOGGLE,
        click: () => {
          void updateShortcutMode(SHORTCUT_MODE_TOGGLE)
        }
      }, {
        label: shortcutHoldModeMenuLabel(),
        type: 'radio',
        enabled: shortcutHoldModeAvailable(),
        checked: shortcutMode === SHORTCUT_MODE_HOLD,
        click: () => {
          void updateShortcutMode(SHORTCUT_MODE_HOLD)
        }
      }]
    },
    ...(process.platform === 'win32'
      ? [{
          label: 'Pause Shortcut in Games',
          type: 'checkbox',
          checked: pauseShortcutInGames,
          click: () => {
            void updatePauseShortcutInGames(!pauseShortcutInGames)
          }
        }]
      : []),
    {
      label: 'Submit Shortcut (with Enter)',
      submenu: PROMPT_HOTKEY_PRESETS.map((preset) => ({
        label: preset.label,
        type: 'radio',
        checked: promptTrayHotkey === preset.value,
        click: () => {
          void updatePromptTrayHotkey(preset.value)
        }
      }))
    },
    { type: 'separator' },
    {
      label: quickStartMenuLabel,
      click: () => {
        void openOnboardingWindow({ markSeen: true })
      }
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => app.quit()
    }
  ])

  tray.setImage(currentTrayIcon())
  tray.setContextMenu(menu)
  tray.setToolTip(`${APP_NAME} - ${trayPhaseWithLink()}`)
  void syncGnomePanelState()
  void syncMacosMenuState()
  void syncMacosOnboardingState()
  void syncWindowsOnboardingState()
  void syncWindowsTrayState()
}

async function listRewriteModels() {
  if (!rewriteProvider) {
    return {
      ok: false,
      supported: false,
      error: 'Rewrite provider is not ready.',
      models: []
    }
  }
  return rewriteProvider.listModels()
}

async function waitForSttHealthy(timeoutMs = 45000) {
  const startedAt = Date.now()
  while ((Date.now() - startedAt) < timeoutMs) {
    const health = await speech.checkSttHealth().catch(() => null)
    if (health?.ok) {
      return health
    }
    await sleep(1500)
  }
  return null
}

function scheduleSttWarmup({
  waitForHealthy = false,
  notifyReady = false
} = {}) {
  if (!sttWarmupInFlight) {
    sttReadyForDictation = false
    sttWarmupRetry.started()
    const pending = (async () => {
      try {
        if (!speech) {
          return { ok: false, skipped: true, reason: 'not_ready' }
        }
        if (waitForHealthy) {
          const health = await waitForSttHealthy().catch(() => null)
          if (!health?.ok) {
            return { ok: false, reason: 'stt_unhealthy' }
          }
        }
        const result = await speech.warmStt().catch(() => ({ ok: false, reason: 'warmup_failed' }))
        sttReadyForDictation = Boolean(result?.ok)
        if (!result?.ok) {
          logSttDiagnostic('warmup', latestHealth.stt)
        }
        return result
      } finally {
        if (sttWarmupInFlight === pending) {
          sttWarmupInFlight = null
        }
        if (sttReadyForDictation) {
          sttWarmupRetry.succeeded()
        } else {
          sttWarmupRetry.failed()
        }
      }
    })()

    sttWarmupInFlight = pending
  }

  if (notifyReady && !sttReadyNotificationAttached) {
    sttReadyNotificationAttached = true
    void sttWarmupInFlight.finally(() => {
      if (sttReadyForDictation) {
        notifySttReady()
      }
      sttReadyNotificationAttached = false
    })
  }

  return sttWarmupInFlight
}

async function waitForPendingSttWarmup(signal = null) {
  const pending = sttWarmupInFlight
  if (!pending) {
    return null
  }
  if (!signal) {
    return pending
  }
  if (signal.aborted) {
    throw abortReasonAsError(signal.reason)
  }

  return await new Promise((resolve, reject) => {
    const onAbort = () => {
      reject(abortReasonAsError(signal.reason))
    }

    signal.addEventListener('abort', onAbort, { once: true })
    pending.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

function beginVolumeDuckSession() {
  volumeDuckSessionId += 1
  return volumeDuckSessionId
}

function volumeDuckSessionIsCurrent(sessionId) {
  return !sessionId || sessionId === volumeDuckSessionId
}

function normalizeVolumeDuckOptions(input = {}) {
  if (typeof input === 'boolean') {
    return {
      force: input,
      sessionId: 0
    }
  }

  return {
    force: Boolean(input?.force),
    sessionId: Number(input?.sessionId) || 0
  }
}

function volumeDuckingSupported() {
  return ['win32', 'linux', 'darwin'].includes(process.platform) && Boolean(volumeDucking)
}

async function duckSystemVolumeForPushToTalk(input = {}) {
  const { sessionId } = normalizeVolumeDuckOptions(input)
  if (!volumeDuckingSupported() || !duckingEnabled || !volumeDuckSessionIsCurrent(sessionId)) {
    return
  }

  try {
    await volumeDucking.acquire(LOCAL_DUCK_HOLDER, duckingLevel)
  } catch (error) {
    console.error(`[dictray] Failed to duck system volume: ${error?.message || error}`)
  }
}

function notifyNearbyDuckingStart() {
  try {
    nearbyDucking?.sendStart?.(duckingLevel)
  } catch (error) {
    console.error(`[dictray] Failed to send nearby ducking start: ${error?.message || error}`)
  }
}

function notifyNearbyDuckingStop() {
  try {
    nearbyDucking?.sendStop?.(duckingLevel)
  } catch (error) {
    console.error(`[dictray] Failed to send nearby ducking stop: ${error?.message || error}`)
  }
}

function nearbyDuckHolder(event = {}) {
  return `${REMOTE_DUCK_HOLDER_PREFIX}${String(event?.deviceId || '').trim() || 'unknown'}`
}

function clearNearbyRemoteRestoreTimer(holder = '') {
  const holders = holder ? [holder] : [...nearbyRemoteRestoreTimers.keys()]
  for (const key of holders) {
    clearTimeout(nearbyRemoteRestoreTimers.get(key))
    nearbyRemoteRestoreTimers.delete(key)
  }
}

// A peer that vanishes without sending stop (sleep, crash, Wi-Fi drop) releases
// its duck once its heartbeats stop arriving.
function scheduleNearbyRemoteRestore(event = {}) {
  const holder = nearbyDuckHolder(event)
  clearNearbyRemoteRestoreTimer(holder)
  const timeoutMs = Math.max(3000, Number(event?.staleTimeoutMs || runtimeConfig?.nearbyDucking?.staleTimeoutMs || 12000))
  nearbyRemoteRestoreTimers.set(holder, setTimeout(() => {
    void restoreSystemVolumeAfterNearbyDucking(event).catch(() => null)
  }, timeoutMs))
}

async function duckSystemVolumeForNearbyPeer(event = {}) {
  if (!volumeDuckingSupported() || !duckingEnabled) {
    return
  }

  scheduleNearbyRemoteRestore(event)
  const eventId = String(event?.eventId || '').trim()
  if (eventId) {
    nearbyRemoteEventIds.set(nearbyDuckHolder(event), eventId)
  }
  try {
    await volumeDucking.acquire(nearbyDuckHolder(event), normalizeDuckingLevel(event?.level ?? duckingLevel))
  } catch (error) {
    console.error(`[dictray] Failed to duck system volume for nearby peer: ${error?.message || error}`)
  }
}

async function refreshNearbyDuckingHeartbeat(event = {}) {
  await duckSystemVolumeForNearbyPeer(event)
}

// With an event, releases that peer; without one, every peer.
async function restoreSystemVolumeAfterNearbyDucking(event = null) {
  if (!volumeDuckingSupported()) {
    return
  }

  try {
    if (event) {
      const holder = nearbyDuckHolder(event)
      const eventId = String(event?.eventId || '').trim()
      const currentEventId = nearbyRemoteEventIds.get(holder)
      if (eventId && currentEventId && eventId !== currentEventId) {
        return
      }
      nearbyRemoteEventIds.delete(holder)
      clearNearbyRemoteRestoreTimer(holder)
      await volumeDucking.release(holder)
      return
    }
    nearbyRemoteEventIds.clear()
    clearNearbyRemoteRestoreTimer()
    await volumeDucking.releaseMatching((holder) => holder.startsWith(REMOTE_DUCK_HOLDER_PREFIX))
  } catch (error) {
    console.error(`[dictray] Failed to restore system volume after nearby ducking: ${error?.message || error}`)
  }
}

async function restoreSystemVolumeAfterPushToTalk() {
  volumeDuckSessionId += 1
  notifyNearbyDuckingStop()
  if (!volumeDuckingSupported()) {
    return
  }

  try {
    await volumeDucking.release(LOCAL_DUCK_HOLDER)
  } catch (error) {
    console.error(`[dictray] Failed to restore system volume: ${error?.message || error}`)
  }
}

function clearSttKeepWarmTimer() {
  if (sttKeepWarmTimer) {
    clearInterval(sttKeepWarmTimer)
    sttKeepWarmTimer = null
  }
}

async function runSttKeepWarmTick() {
  if (sttKeepWarmInFlight || !speech?.config?.enabled) {
    return
  }
  if (voiceState.phase !== 'idle' || activeSubmission || sttWarmupInFlight || speechEngineSwapInProgress) {
    return
  }

  sttKeepWarmInFlight = true
  try {
    const health = await speech.checkSttHealth().catch(() => null)
    if (!health?.ok) {
      return
    }
    await speech.warmStt().catch(() => null)
  } finally {
    sttKeepWarmInFlight = false
  }
}

function startSttKeepWarmTimer() {
  clearSttKeepWarmTimer()

  const intervalMs = Math.max(0, Number(runtimeConfig?.speech?.stt?.keepWarmIntervalMs || 0))
  if (!intervalMs || !speech?.config?.enabled) {
    return
  }

  sttKeepWarmTimer = setInterval(() => {
    void runSttKeepWarmTick()
  }, intervalMs)
}

function shouldSkipBackgroundRuntimeRefresh() {
  if (!speech || speech.id !== 'local') {
    return false
  }
  return Boolean(
    speechEngineSwapInProgress
    || activeSubmission
    || sttWarmupInFlight
    || sttKeepWarmInFlight
    || voiceState.phase !== 'idle'
  )
}

async function refreshRuntimeState(notify = false) {
  const [sttHealth, rewriteHealth, automationHealth, runtime, modelsPayload] = await Promise.all([
    speech.checkSttHealth(),
    rewriteProvider.checkHealth(),
    uiAutomation.checkHealth(),
    speech.getRuntime(),
    listRewriteModels()
  ])

  latestHealth = {
    stt: sttHealth,
    rewrite: rewriteHealth,
    automation: automationHealth
  }

  currentRewriteModel = String(currentRewriteModel || runtimeConfig.rewrite?.ollama?.model || '').trim()
  rewriteModels = Array.isArray(modelsPayload?.models) ? modelsPayload.models : []

  const currentDevice = runtime.supported
    ? runtimeSttDevicePreference(runtime.device)
    : sttHealth?.ok
      ? normalizeSttDevicePreference(sttHealth.device)
      : ''
  const currentModel = String(runtime.model || '').trim() || (sttHealth?.ok ? String(sttHealth.model || '').trim() : '')

  const supported = Boolean(runtime.supported && typeof speech?.supportsRuntimePreferences === 'function' && speech.supportsRuntimePreferences())
  const templateSupported = String(speech?.id || '').trim() === 'local'
  const availableDevices = runtimeSttDeviceOptions(runtime.availableDevices)
  const storedPreferences = (supported || templateSupported)
    ? await readSharedSpeechPreferences().catch(() => ({
        sttDevice: '',
        sttModel: '',
        sttLanguages: [],
        sttPromptTemplate: defaultSttPromptTemplate(),
        sttPromptContext: ''
      }))
    : {
        sttDevice: '',
        sttModel: '',
        sttLanguages: [],
        sttPromptTemplate: defaultSttPromptTemplate(),
        sttPromptContext: ''
      }
  const selectedStoredDevice = availableDevices.includes(storedPreferences.sttDevice)
    ? storedPreferences.sttDevice
    : ''
  const currentModelPreference = runtimeSttModelPreference(currentModel)
  const selectedTemplate = normalizeSttPromptTemplate(storedPreferences.sttPromptTemplate, defaultSttPromptTemplate())
  const selectedPromptContext = normalizeSttPromptContext(storedPreferences.sttPromptContext)

  if (templateSupported) {
    sttPreferences = {
      ...sttPreferences,
      selectedPromptContext
    }
    applySttPromptTemplateToConfig(selectedTemplate)
  }

  sttPreferences = {
    supported,
    options: availableDevices,
    modelOptions: sttModelPreferenceOptions(),
    languageOptions: sttLanguageOptionCodes(),
    templateSupported,
    templateOptions: sttPromptTemplateOptions(),
    selectedDevice: selectedStoredDevice || currentDevice || availableDevices[0] || '',
    selectedModel: currentModelPreference || storedPreferences.sttModel || STT_MODEL_MIDDLE,
    selectedLanguages: storedPreferences.sttLanguages.length ? storedPreferences.sttLanguages : [STT_LANGUAGE_EN],
    selectedTemplate,
    selectedPromptContext,
    provider: String(sttHealth?.providerLabel || speech?.label || runtimeConfig?.stt?.provider || '').trim(),
    currentDevice,
    currentModel,
    gpuUnavailableReason: String(runtime.gpuUnavailableReason || sttHealth?.gpuUnavailableReason || '').trim(),
    gpuUnavailableKind: String(runtime.gpuUnavailableKind || sttHealth?.gpuUnavailableKind || '').trim(),
    error: String(runtime.error || sttHealth?.error || '').trim()
  }

  const sttHealthSnapshot = {
    ok: Boolean(sttHealth?.ok),
    error: String(sttHealth?.error || '').trim(),
    detail: String(sttHealth?.detail || '').trim(),
    pythonBin: String(sttHealth?.pythonBin || runtimeConfig?.stt?.local?.pythonBin || '').trim(),
    transcribeScript: String(sttHealth?.transcribeScript || runtimeConfig?.stt?.local?.transcribeScript || '').trim(),
    model: String(sttHealth?.model || runtimeConfig?.stt?.local?.model || '').trim(),
    modelDir: String(sttHealth?.modelDir || runtimeConfig?.stt?.local?.modelDir || '').trim(),
    device: String(sttHealth?.device || runtimeConfig?.stt?.local?.device || '').trim(),
    computeType: String(sttHealth?.computeType || runtimeConfig?.stt?.local?.computeType || '').trim(),
    gpuUnavailableReason: String(sttHealth?.gpuUnavailableReason || '').trim()
  }
  const sttHealthSignature = JSON.stringify(sttHealthSnapshot)
  if (sttHealthSignature !== lastSttHealthLogSignature) {
    lastSttHealthLogSignature = sttHealthSignature
    void appendDiagnosticsLog('stt-health', sttHealthSnapshot)
  }

  if (!sttHealth?.ok) {
    logSttDiagnostic('health-check', sttHealth)
  }

  if (notify) {
    if (sttHealth.ok && (rewriteProviderId() === 'none' || rewriteHealth.ok)) {
      showNotification(APP_NAME, rewriteProviderId() === 'none' ? `${SPEECH_TO_TEXT_LABEL} is responding. ${TEXT_IMPROVEMENT_LABEL} is off.` : `${SPEECH_TO_TEXT_LABEL} and ${TEXT_IMPROVEMENT_LABEL.toLowerCase()} are responding.`)
    } else {
      const problems = [
        !sttHealth.ok ? `${SPEECH_TO_TEXT_LABEL}: ${compactText(sttHealth.error || 'down', 60)}` : '',
        rewriteProviderId() !== 'none' && !rewriteHealth.ok ? `${rewriteProviderLabel()}: ${compactText(rewriteHealth.error || 'down', 60)}` : ''
      ].filter(Boolean)
      showNotification(APP_NAME, problems.join(' | ') || 'Runtime health check failed.')
    }
  }

  rebuildMenu()
}

/**
 * With announce set the result is always reported, because the user asked. The
 * startup check stays silent unless there is genuinely something newer, so it
 * cannot become noise on every launch.
 */
async function runUpdateCheck({ announce = false } = {}) {
  const currentVersion = String(app.getVersion?.() || '').trim()
  const result = await checkForUpdate(currentVersion)

  if (result?.updateAvailable && result.latestVersion) {
    availableUpdateVersion = result.latestVersion
    rebuildMenu()
    showNotification(APP_NAME, `DicTray ${result.latestVersion} is available.`)
    if (announce) {
      void shell.openExternal(String(result.url || releasesPageUrl())).catch(() => {})
    }
    return
  }

  availableUpdateVersion = ''
  if (!announce) {
    return
  }

  showNotification(APP_NAME, result?.ok
    ? `DicTray ${currentVersion} is up to date.`
    : 'Could not check for updates.')
  if (!result?.ok) {
    void appendDiagnosticsLog('update-check-error', { reason: String(result?.reason || 'unknown') })
  }
}

async function refreshWindowsAutostartState() {
  if (process.platform !== 'win32') {
    return
  }
  windowsAutostartEnabled = await isWindowsAutostartEnabled().catch(() => false)
}

async function updateWindowsAutostart(value) {
  if (process.platform !== 'win32') {
    return
  }

  const enabled = Boolean(value)
  const result = await setWindowsAutostart(enabled, {
    packaged: app.isPackaged,
    rootDir: path.resolve(__dirname, '..'),
    execPath: process.execPath
  }).catch((error) => ({ ok: false, reason: String(error?.message || error) }))

  await refreshWindowsAutostartState()
  rebuildMenu()

  if (!result?.ok) {
    void appendDiagnosticsLog('windows-autostart-error', {
      requested: enabled,
      reason: String(result?.reason || 'unknown')
    })
    showNotification(APP_NAME, `Could not ${enabled ? 'enable' : 'disable'} Start at Login.`)
    return
  }

  showNotification(APP_NAME, `Start at Login is ${windowsAutostartEnabled ? 'enabled' : 'disabled'}.`)
}

async function updateRewriteEnabled(value) {
  if (Boolean(value) && rewriteProviderId() === 'none') {
    runtimeConfig.rewrite.provider = 'ollama'
    rewriteProvider = createRewriteProvider(runtimeConfig.rewrite)
    await writeSharedRewritePreferences({
      provider: runtimeConfig.rewrite.provider,
      think: currentRewriteThink,
      model: currentRewriteModel,
      temperature: currentRewriteTemperature
    })
  }

  rewriteEnabled = Boolean(value)
  await saveTraySettings()
  rebuildMenu()
  if (!rewriteEnabled) {
    showNotification(APP_NAME, `${TEXT_IMPROVEMENT_LABEL} is off. Raw speech text will be inserted.`)
    await refreshRuntimeState(false)
    return
  }

  const modelName = String(currentRewriteModel || runtimeConfig?.rewrite?.ollama?.model || '').trim()
  showNotification(APP_NAME, modelName ? `${TEXT_IMPROVEMENT_LABEL} is on. Warming ${modelName}.` : `${TEXT_IMPROVEMENT_LABEL} is on.`)
  try {
    const warmResult = await warmSelectedModel()
    if (warmResult?.ok === false || warmResult?.skipped) {
      showNotification(APP_NAME, rewriteProviderId() === 'none' ? `${TEXT_IMPROVEMENT_LABEL} is on, but no provider is configured.` : `${TEXT_IMPROVEMENT_LABEL} is on, but model warmup was skipped.`)
    } else {
      showNotification(APP_NAME, modelName ? `${modelName} is ready for text improvement.` : `${TEXT_IMPROVEMENT_LABEL} is ready.`)
    }
  } catch (error) {
    showNotification(APP_NAME, `${TEXT_IMPROVEMENT_LABEL} is on, but model warmup failed: ${compactText(error?.message || error, 96)}`)
  } finally {
    await refreshRuntimeState(false)
  }
}

async function updateRewriteProvider(value) {
  const providerId = normalizeRewriteProviderId(value)
  if (providerId === rewriteProviderId()) {
    return
  }

  runtimeConfig.rewrite.provider = providerId
  rewriteProvider = createRewriteProvider(runtimeConfig.rewrite)

  if (providerId === 'none') {
    rewriteEnabled = false
    rewriteModels = []
  }

  await writeSharedRewritePreferences({
    provider: providerId,
    think: currentRewriteThink,
    model: currentRewriteModel,
    temperature: currentRewriteTemperature
  })
  await saveTraySettings()
  rebuildMenu()
  await refreshRuntimeState(false)

  if (providerId === 'none') {
    showNotification(APP_NAME, `${TEXT_IMPROVEMENT_LABEL} is off.`)
    return
  }

  showNotification(APP_NAME, `${TEXT_IMPROVEMENT_LABEL} provider set to ${rewriteProviderMenuLabel(providerId)}. Turn on Improve Text when ready.`)
}

async function updateDuckingEnabled(value) {
  duckingEnabled = Boolean(value)
  await saveTraySettings()
  rebuildMenu()
  if (!duckingEnabled) {
    void restoreSystemVolumeAfterPushToTalk().catch(() => {})
    void restoreSystemVolumeAfterNearbyDucking().catch(() => {})
    showNotification(APP_NAME, 'Output ducking disabled.')
    return
  }

  showNotification(APP_NAME, `Output ducking enabled. Target volume: ${duckingPercentLabel()}.`)
  if (voiceState.phase === 'listening') {
    await duckSystemVolumeForPushToTalk().catch(() => null)
  }
}

async function updateDuckingLevel(value) {
  duckingLevel = normalizeDuckingLevel(value)
  await saveTraySettings()
  rebuildMenu()
  if (!duckingEnabled) {
    showNotification(APP_NAME, `Output ducking target set to ${duckingPercentLabel()}. Enable ducking to apply it.`)
    return
  }

  showNotification(APP_NAME, `Output ducking set to ${duckingPercentLabel()} while recording.`)
  if (voiceState.phase === 'listening') {
    await duckSystemVolumeForPushToTalk().catch(() => null)
  }
}

async function updateNearbyDuckingEnabled(value) {
  nearbyDuckingEnabled = Boolean(value)
  await saveTraySettings()
  await restartNearbyDucking()
  rebuildMenu()
  showNotification(APP_NAME, nearbyDuckingEnabled ? 'Nearby ducking enabled.' : 'Nearby ducking disabled.')
}

async function completeNearbyDuckingPairing(result = {}) {
  const secret = String(result?.sharedSecret || '').trim()
  if (!secret) {
    return
  }
  const wasEnabled = nearbyDuckingEnabled
  nearbyDuckingEnabled = true
  nearbyDuckingSharedSecret = secret
  await saveTraySettings()
  if (nearbyDucking && wasEnabled) {
    // Restarting would drop the service that still has to resend the pairing
    // accept if the first one was lost.
    nearbyDucking.adoptSharedSecret(secret)
    await restartSharedInference()
  } else {
    await restartNearbyDucking()
  }
  rebuildMenu()
  const peerName = String(result?.peerDeviceName || result?.peerDeviceId || 'nearby device').trim()
  showNotification(APP_NAME, `Nearby ducking paired with ${compactText(peerName, 48)}.`)
}

async function startNearbyDuckingPairingHost() {
  if (!nearbyDuckingEnabled) {
    nearbyDuckingEnabled = true
    await saveTraySettings()
    await restartNearbyDucking()
  }
  if (!nearbyDucking) {
    showNotification(APP_NAME, 'Nearby ducking could not start on this device.')
    return
  }
  const pairing = nearbyDucking.beginPairingHost({ ttlMs: PAIRING_TTL_MS })
  clipboard.writeText(pairing.code)
  rebuildMenu()
  showNotification(APP_NAME, `Nearby ducking code: ${pairing.code}. It was copied and expires in 5 minutes.`)
}

async function connectNearbyDuckingPairing() {
  if (!nearbyDuckingEnabled) {
    nearbyDuckingEnabled = true
    await saveTraySettings()
    await restartNearbyDucking()
  }
  if (!nearbyDucking) {
    showNotification(APP_NAME, 'Nearby ducking could not start on this device.')
    return
  }

  const code = await promptNearbyPairingCode().catch((error) => {
    showNotification(APP_NAME, compactText(error?.message || error || 'Could not open pairing prompt.', 140))
    return ''
  })
  if (!code) {
    return
  }

  showNotification(APP_NAME, 'Looking for the nearby DicTray pairing host...')
  await nearbyDucking.joinPairingCode(code, { timeoutMs: PAIRING_TTL_MS }).catch((error) => {
    showNotification(APP_NAME, compactText(error?.message || error || 'Nearby ducking pairing failed.', 160))
  })
}

async function forgetNearbyDuckingPairing() {
  nearbyDuckingSharedSecret = ''
  await saveTraySettings()
  await restartNearbyDucking()
  rebuildMenu()
  showNotification(APP_NAME, 'Nearby ducking paired device forgotten.')
}

function runTextPrompt(command, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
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
        resolve(String(stdout || '').trim())
        return
      }
      if (code === 1) {
        resolve('')
        return
      }
      reject(new Error(stderr.trim() || `${command} exited with code ${code ?? 1}`))
    })
  })
}

async function promptNearbyPairingCode() {
  if (process.platform === 'darwin') {
    return runTextPrompt('osascript', [
      '-e',
      'text returned of (display dialog "Enter the DicTray nearby ducking code from the other device." default answer "" with title "DicTray Nearby Ducking" buttons {"Cancel", "Connect"} default button "Connect")'
    ])
  }

  if (process.platform === 'linux') {
    if (commandAvailable('zenity')) {
      return runTextPrompt('zenity', [
        '--entry',
        '--title',
        'DicTray Nearby Ducking',
        '--text',
        'Enter the pairing code from the other DicTray device:',
        '--entry-text',
        ''
      ])
    }
    if (commandAvailable('kdialog')) {
      return runTextPrompt('kdialog', [
        '--title',
        'DicTray Nearby Ducking',
        '--inputbox',
        'Enter the pairing code from the other DicTray device:'
      ])
    }
  }

  if (process.platform === 'win32') {
    return runTextPrompt('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-STA',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      WINDOWS_PAIRING_PROMPT_SCRIPT
    ])
  }

  throw new Error('No pairing prompt is available. Install zenity/kdialog or use the tray on a desktop session.')
}

// A small topmost WinForms dialog: prints the code and exits 0 on Connect,
// exits 1 on Cancel or close (read as "no code" by runTextPrompt).
const WINDOWS_PAIRING_PROMPT_SCRIPT = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
$form = New-Object System.Windows.Forms.Form
$form.Text = 'DicTray Nearby Ducking'
$form.FormBorderStyle = 'FixedDialog'
$form.StartPosition = 'CenterScreen'
$form.MinimizeBox = $false
$form.MaximizeBox = $false
$form.TopMost = $true
$form.AutoScaleMode = 'Dpi'
$form.ClientSize = New-Object System.Drawing.Size(360, 130)
$label = New-Object System.Windows.Forms.Label
$label.Text = 'Enter the pairing code shown on the other DicTray device.'
$label.SetBounds(14, 14, 332, 20)
$box = New-Object System.Windows.Forms.TextBox
$box.SetBounds(14, 42, 332, 24)
$box.CharacterCasing = 'Upper'
$box.MaxLength = 32
$box.Font = New-Object System.Drawing.Font('Segoe UI', 11)
$ok = New-Object System.Windows.Forms.Button
$ok.Text = 'Connect'
$ok.DialogResult = 'OK'
$ok.SetBounds(190, 88, 75, 28)
$cancel = New-Object System.Windows.Forms.Button
$cancel.Text = 'Cancel'
$cancel.DialogResult = 'Cancel'
$cancel.SetBounds(271, 88, 75, 28)
$form.Controls.AddRange(@($label, $box, $ok, $cancel))
$form.AcceptButton = $ok
$form.CancelButton = $cancel
$form.Add_Shown({ $form.Activate(); $box.Focus() })
if ($form.ShowDialog() -eq 'OK' -and $box.Text.Trim()) {
  [Console]::Out.Write($box.Text.Trim())
  exit 0
}
exit 1
`

async function updatePressEnterAfterInsert(value) {
  pressEnterAfterInsert = Boolean(value)
  await saveTraySettings()
  rebuildMenu()
  showNotification(APP_NAME, `Send Enter after insert is ${pressEnterAfterInsert ? 'enabled' : 'disabled'}.`)
}

async function updateShortcutMode(value) {
  const nextMode = normalizeShortcutMode(value)
  if (nextMode === shortcutMode) {
    return
  }
  if (nextMode === SHORTCUT_MODE_HOLD && !shortcutHoldModeAvailable()) {
    showNotification(APP_NAME, 'Hold to dictate requires the native shortcut helper. Press-to-toggle remains active.')
    rebuildMenu()
    return
  }

  shortcutMode = nextMode
  await saveTraySettings()
  rebuildMenu()
  void syncMacosMenuState()
  showNotification(APP_NAME, `Shortcut mode: ${shortcutModeLabel(shortcutMode)}.`)
}

async function updatePauseShortcutInGames(value) {
  pauseShortcutInGames = Boolean(value)
  await saveTraySettings()
  await registerHotkey()
  rebuildMenu()
  showNotification(APP_NAME, `Pause shortcut in games is ${pauseShortcutInGames ? 'enabled' : 'disabled'}.`)
}

async function updateTrayHotkey(value) {
  trayHotkey = normalizeTrayHotkey(value)
  if (trayHotkey === promptTrayHotkey) {
    promptTrayHotkey = DEFAULT_PROMPT_HOTKEY
    showNotification(APP_NAME, `Submit shortcut reset to ${formatHotkey(promptTrayHotkey)} to avoid conflict.`)
  }
  await saveTraySettings()
  await registerHotkey()
  rebuildMenu()
  showNotification(APP_NAME, `Shortcut set to ${formatHotkey(trayHotkey)}.`)
}

async function updatePromptTrayHotkey(value) {
  promptTrayHotkey = normalizePromptHotkey(value)
  if (promptTrayHotkey === trayHotkey) {
    showNotification(APP_NAME, 'Submit shortcut cannot match the main shortcut. Please pick a different key.')
    return
  }
  await saveTraySettings()
  await registerHotkey()
  rebuildMenu()
  showNotification(APP_NAME, `Submit Shortcut set to ${formatHotkey(promptTrayHotkey)}.`)
}

async function updateRewriteThink(value) {
  const nextValue = normalizeRewriteThink(value)
  if (nextValue === normalizeRewriteThink(currentRewriteThink)) {
    return
  }

  currentRewriteThink = nextValue
  runtimeConfig.rewrite.ollama.think = nextValue
  runtimeConfig.ollama.think = nextValue
  await writeSharedRewritePreferences({
    provider: runtimeConfig.rewrite.provider,
    think: nextValue,
    model: currentRewriteModel,
    temperature: currentRewriteTemperature
  })
  rebuildMenu()
  showNotification(APP_NAME, `Text improvement thinking set to ${rewriteThinkMenuLabel(nextValue)}.`)
}

async function updateRewriteTemperature(value) {
  const nextValue = normalizeRewriteTemperature(value)
  if (nextValue === normalizeRewriteTemperature(currentRewriteTemperature)) {
    return
  }

  currentRewriteTemperature = nextValue
  runtimeConfig.rewrite.ollama.temperature = nextValue
  runtimeConfig.ollama.temperature = nextValue
  await writeSharedRewritePreferences({
    provider: runtimeConfig.rewrite.provider,
    think: currentRewriteThink,
    model: currentRewriteModel,
    temperature: nextValue
  })
  rebuildMenu()
  showNotification(APP_NAME, `Text improvement temperature set to ${rewriteTemperatureLabel(nextValue)}.`)
}

async function updateInputSourcePreference(value) {
  const nextDeviceId = normalizeInputDeviceId(value)
  if (nextDeviceId === preferredInputDeviceId) {
    syncAllAudioInputConfig({ refresh: true })
    rebuildMenu()
    return
  }

  preferredInputDeviceId = nextDeviceId
  await saveTraySettings()
  rebuildMenu()
  syncAllAudioInputConfig({ refresh: true })
  showNotification(APP_NAME, `Input source set to ${inputSourceMenuLabel()}.`)
}

async function refreshInputSources() {
  rebuildMenu()
  syncAllAudioInputConfig({ refresh: true })
}

async function updateSttPromptTemplate(value) {
  const nextTemplate = normalizeSttPromptTemplate(value, defaultSttPromptTemplate())
  if (!nextTemplate) {
    return
  }

  if (String(speech?.id || '').trim() !== 'local') {
    showNotification(APP_NAME, `${SPEECH_TO_TEXT_LABEL} templates are only available for local Speech to Text.`)
    return
  }

  if (nextTemplate === sttPreferences.selectedTemplate
    && String(runtimeConfig?.stt?.local?.initialPrompt || '') === sttPromptTextForPreferences(nextTemplate, sttPreferences.selectedPromptContext)) {
    return
  }

  sttPreferences = {
    ...sttPreferences,
    selectedTemplate: nextTemplate,
    error: ''
  }
  rebuildMenu()

  applySttPromptTemplateToConfig(nextTemplate)
  await writeSharedSpeechPreferences({
    sttPromptTemplate: nextTemplate
  })

  if (nextTemplate === 'off') {
    showNotification(APP_NAME, `${SPEECH_TO_TEXT_LABEL} template disabled.`)
    return
  }

  showNotification(APP_NAME, `${SPEECH_TO_TEXT_LABEL} template set to ${sttPromptTemplateLabel(nextTemplate)}.`)
}

async function updateSttPreferences(input = {}) {
  const requestedDevice = normalizeSttDevicePreference(input?.sttDevice)
  const requestedModel = normalizeSttModelPreference(input?.sttModel)
  const requestedLanguages = normalizeSttLanguages(input?.sttLanguages)
  const languagesRequested = requestedLanguages.length > 0
  if (!requestedDevice && !requestedModel && !languagesRequested) {
    return
  }

  if (typeof speech?.supportsRuntimePreferences !== 'function' || !speech.supportsRuntimePreferences()) {
    showNotification(APP_NAME, `Live ${SPEECH_TO_TEXT_LABEL.toLowerCase()} switching is not supported for ${runtimeConfig.stt.provider}.`)
    return
  }

  const stored = await readSharedSpeechPreferences()
  const nextSelectedDevice = requestedDevice || stored.sttDevice || sttPreferences.selectedDevice
  const nextSelectedModel = requestedModel || stored.sttModel || sttPreferences.selectedModel
  const nextSelectedLanguages = languagesRequested
    ? requestedLanguages
    : stored.sttLanguages.length ? stored.sttLanguages : normalizeSttLanguages(sttPreferences.selectedLanguages)
  const requestedParts = [
    requestedDevice ? `device ${sttDeviceLabel(requestedDevice)}` : '',
    requestedModel ? `model ${sttModelMenuLabel(requestedModel)}` : '',
    languagesRequested ? `language ${sttLanguagesLabel(requestedLanguages)}` : ''
  ].filter(Boolean)

  sttPreferences = {
    ...sttPreferences,
    selectedDevice: nextSelectedDevice,
    selectedModel: nextSelectedModel,
    selectedLanguages: nextSelectedLanguages.length ? nextSelectedLanguages : [STT_LANGUAGE_EN],
    error: ''
  }
  rebuildMenu()

  if (requestedParts.length) {
    showNotification(APP_NAME, `Applying ${SPEECH_TO_TEXT_LABEL.toLowerCase()} ${requestedParts.join(' and ')}.`)
  }

  try {
    const runtimePatch = requestedDevice
      ? speechPreferenceRuntimePatch(requestedDevice)
      : {}
    if (requestedModel || languagesRequested) {
      // The language decides between the English-only and multilingual
      // checkpoint, so a language change reloads the model too.
      runtimePatch.model = sttModelNameForPreference(nextSelectedModel, nextSelectedLanguages)
    }

    const result = await speech.updateSttRuntime(runtimePatch)
    if (!result.ok) {
      showNotification(APP_NAME, `${SPEECH_TO_TEXT_LABEL} update failed: ${compactText(result.error || 'unknown error', 96)}`)
      await refreshRuntimeState(false)
      return
    }
    if (!sttRuntimeMatchesPatch(result, runtimePatch)) {
      showNotification(APP_NAME, `${SPEECH_TO_TEXT_LABEL} update failed: requested runtime was not applied.`)
      await refreshRuntimeState(false)
      return
    }

    applySttRuntimePatchToConfig(result)
    applySttLanguagesToConfig(nextSelectedLanguages)

    await writeSharedSpeechPreferences({
      sttDevice: nextSelectedDevice,
      sttModel: nextSelectedModel,
      // Only a language change counts as choosing them.
      sttLanguages: languagesRequested ? nextSelectedLanguages : undefined,
      sttLanguagesChangedAt: input?.sttLanguagesChangedAt
    })
    if (languagesRequested) {
      // Tells the paired host now; a client hears at its next check.
      void sharedInferenceClient?.beat?.()
    }
    sttReadyForDictation = false
    await waitForPendingSttWarmup().catch(() => null)
    const warmResult = await scheduleSttWarmup({
      waitForHealthy: true,
      notifyReady: false
    }).catch(() => ({ ok: false, reason: 'warmup_failed' }))
    await refreshRuntimeState(false)

    const appliedDevice = runtimeSttDevicePreference(result.device)
    const appliedModel = runtimeSttModelPreference(result.model)
    const appliedParts = [
      appliedDevice ? sttDeviceLabel(appliedDevice) : '',
      appliedModel ? sttModelMenuLabel(appliedModel) : String(result.model || '').trim()
    ].filter(Boolean)
    if (appliedParts.length) {
      showNotification(APP_NAME, `${SPEECH_TO_TEXT_LABEL} ready: ${appliedParts.join(' / ')}.`)
    }
    if (!warmResult?.ok) {
      showNotification(APP_NAME, `${SPEECH_TO_TEXT_LABEL} runtime changed, but warmup failed. The next dictation may be slower.`)
    }
  } catch (error) {
    showNotification(APP_NAME, `${SPEECH_TO_TEXT_LABEL} update failed: ${compactText(error?.message || error, 96)}`)
    await refreshRuntimeState(false)
  }
}

// The local daemon is not running yet here, so the stored device and model go
// straight into the config its first warmup loads. Switching it through PUT
// /runtime instead raced a cold load of a large model (Precise) against the
// request timeout, and a timeout silently left the configured default running.
async function applySharedSpeechPreferencesOnStartup() {
  const stored = await readSharedSpeechPreferences()
  const local = String(speech?.id || '').trim() === 'local'
  if (local) {
    sttPreferences = {
      ...sttPreferences,
      selectedPromptContext: stored.sttPromptContext
    }
    applySttPromptTemplateToConfig(stored.sttPromptTemplate)
  }
  const hasStoredLanguages = stored.sttLanguages.length > 0
  if (hasStoredLanguages) {
    sttPreferences = {
      ...sttPreferences,
      selectedLanguages: stored.sttLanguages
    }
    applySttLanguagesToConfig(stored.sttLanguages)
  }
  if (typeof speech?.supportsRuntimePreferences !== 'function' || !speech.supportsRuntimePreferences()) {
    return null
  }

  const runtimePatch = startupSttRuntimePatch(stored, runtimeConfig?.stt?.local?.model)
  if (!Object.keys(runtimePatch).length) {
    return null
  }
  if (local) {
    applySttRuntimePatchToConfig(runtimePatch)
    void appendDiagnosticsLog('stt-startup-preferences', runtimePatch)
    return runtimePatch
  }

  // A remote HTTP service keeps its own runtime, so it has to be asked.
  const currentRuntime = await speech.getSttRuntime().catch(() => null)
  if (currentRuntime?.ok && sttRuntimeMatchesPatch(currentRuntime, runtimePatch)) {
    applySttRuntimePatchToConfig(currentRuntime)
    return currentRuntime
  }
  const result = await speech.updateSttRuntime(runtimePatch).catch(() => null)
  if (result?.ok && sttRuntimeMatchesPatch(result, runtimePatch)) {
    applySttRuntimePatchToConfig(result)
  } else {
    void appendDiagnosticsLog('stt-startup-preferences-error', {
      ...runtimePatch,
      error: String(result?.error || 'requested runtime was not applied')
    })
  }
  return result
}

async function switchRewriteModel(modelName) {
  const name = String(modelName || '').trim()
  if (!name || name === currentRewriteModel) {
    return
  }

  currentRewriteModel = name
  runtimeConfig.rewrite.ollama.model = name
  runtimeConfig.ollama.model = name
  rewriteProvider = createRewriteProvider(runtimeConfig.rewrite)
  await writeSharedRewritePreferences({
    provider: runtimeConfig.rewrite.provider,
    think: currentRewriteThink,
    model: name,
    temperature: currentRewriteTemperature
  })
  rebuildMenu()

  if (!rewriteEnabled) {
    showNotification(APP_NAME, `Text improvement model set to ${name}. ${TEXT_IMPROVEMENT_LABEL} is currently off.`)
    return
  }

  showNotification(APP_NAME, `Switching to ${name} and warming it.`)
  try {
    await warmSelectedModel()
    showNotification(APP_NAME, `${name} is ready for text improvement.`)
  } catch (error) {
    showNotification(APP_NAME, `Model switch saved, but warmup failed: ${compactText(error?.message || error, 96)}`)
  } finally {
    await refreshRuntimeState(false)
  }
}

async function warmSelectedModel() {
  if (!rewriteEnabled) {
    return { ok: false, skipped: true, reason: 'rewrite_disabled' }
  }
  if (!rewriteProvider || rewriteProviderId() === 'none') {
    return { ok: false, skipped: true, reason: 'rewrite_provider_disabled' }
  }
  const modelName = String(currentRewriteModel || runtimeConfig?.rewrite?.ollama?.model || '').trim()
  if (!modelName) {
    return { ok: false, skipped: true, reason: 'missing_model' }
  }
  return rewriteProvider.warmModel(modelName)
}

async function ensureDictationCanStart() {
  if (sttReadyForDictation || !speech?.config?.enabled) {
    return true
  }

  if (!sttWarmupInFlight) {
    void scheduleSttWarmup({
      notifyReady: true
    }).catch(() => {})
  }

  if (latestHealth.stt?.ok === false && latestHealth.stt?.error) {
    logSttDiagnostic('dictation-blocked', latestHealth.stt)
    maybeNotifySttBlocked(`${SPEECH_TO_TEXT_LABEL} is not ready: ${compactText(latestHealth.stt.error, 160)}`)
    return false
  }

  maybeNotifySttBlocked(`Dictation is still starting. ${SPEECH_TO_TEXT_LABEL} is not ready yet. You will get a notification when it is ready.`)
  return false
}

function uniquePush(values, seen, value, limit) {
  const text = compactText(value, 90)
  if (!text) {
    return
  }
  const normalized = text.toLowerCase()
  if (seen.has(normalized)) {
    return
  }
  seen.add(normalized)
  values.push(text)
  if (values.length > limit) {
    values.length = limit
  }
}

function walkSnapshot(node, visitor) {
  if (!node || typeof node !== 'object') {
    return
  }
  visitor(node)
  const children = Array.isArray(node.children) ? node.children : []
  for (const child of children) {
    walkSnapshot(child, visitor)
  }
}

function findFocusedElement(node) {
  let found = null
  walkSnapshot(node, (current) => {
    if (!found && current?.hasKeyboardFocus) {
      found = current
    }
  })
  return found
}

function collectSnapshotSnippets(node, limit = 8) {
  const values = []
  const seen = new Set()
  walkSnapshot(node, (current) => {
    if (values.length >= limit) {
      return
    }
    uniquePush(values, seen, current?.name, limit)
    uniquePush(values, seen, current?.value, limit)
    uniquePush(values, seen, current?.text, limit)
  })
  return values.slice(0, limit)
}

function inferModeHint(windowContext) {
  const text = [
    windowContext?.processName,
    windowContext?.title,
    windowContext?.focusedElement?.controlType,
    windowContext?.focusedElement?.name,
    ...(windowContext?.snippets || [])
  ].join(' ').toLowerCase()

  if (/(outlook|gmail|mail|inbox|subject|compose|draft)/i.test(text)) {
    return 'email'
  }
  if (/(slack|teams|discord|telegram|whatsapp|chat|thread|message)/i.test(text)) {
    return 'chat'
  }
  if (/(cursor|code|visual studio|vscode|terminal|powershell|cmd|console|git)/i.test(text)) {
    return 'code'
  }
  if (/(search|find|omnibox|address bar)/i.test(text)) {
    return 'search'
  }
  if (/(form|input|textbox|textarea|edit)/i.test(text)) {
    return 'form'
  }
  return 'general'
}

function buildWindowPrompt(windowContext) {
  if (!windowContext) {
    return ''
  }

  const lines = []
  if (windowContext.processName) {
    lines.push(`App process: ${windowContext.processName}`)
  }
  if (windowContext.title) {
    lines.push(`Window title: ${windowContext.title}`)
  }
  lines.push(`Mode hint: ${windowContext.modeHint}`)
  if (windowContext.focusedElement) {
    const focused = windowContext.focusedElement
    const parts = [
      focused.controlType ? `type=${focused.controlType}` : '',
      focused.name ? `name=${focused.name}` : '',
      focused.value ? `value=${focused.value}` : '',
      focused.text ? `text=${focused.text}` : ''
    ].filter(Boolean)
    if (parts.length) {
      lines.push(`Focused element: ${parts.join(' | ')}`)
    }
  }
  if (windowContext.snippets?.length) {
    lines.push(`Visible text snippets: ${windowContext.snippets.join(' | ')}`)
  }
  return lines.join('\n')
}

function formatTargetWindow(windowContext) {
  if (!windowContext) {
    return ''
  }
  const title = compactText(windowContext.title, 54)
  const processName = compactText(windowContext.processName, 28)
  if (title && processName) {
    return `${title} (${processName})`
  }
  return title || processName || ''
}

// `readContent` also reads the window's visible text, which only the rewrite
// prompt uses. The target app answers that read, so a busy one can take seconds,
// and the insert waits for it.
async function captureFocusedWindowContext({ readContent = true } = {}) {
  const focusedWindow = await getFocusedWindowSnapshot()
  if (!focusedWindow) {
    return null
  }

  const selector = focusedWindow?.hwnd
    ? { hwnd: String(focusedWindow.hwnd).trim() }
    : focusedWindow?.linuxWindowId
      ? { linuxWindowId: String(focusedWindow.linuxWindowId).trim() }
      : {
          processName: String(focusedWindow?.processName || '').trim(),
          titleContains: compactText(focusedWindow?.title || '', 120)
        }

  let snapshotResult = null
  if (readContent) {
    try {
      snapshotResult = await uiAutomation.snapshot({
        window: selector,
        maxDepth: 2,
        maxNodes: 60,
        searchLimit: 160
      })
    } catch {
      snapshotResult = null
    }
  }

  const target = snapshotResult?.target
  const focusedElement = findFocusedElement(target)
  const context = {
    selector,
    hwnd: String(focusedWindow?.hwnd || '').trim(),
    title: compactText(focusedWindow?.title || '', 180),
    processName: String(focusedWindow?.processName || '').trim(),
    className: String(focusedWindow?.className || '').trim(),
    windowBounds: normalizeOverlayBounds(focusedWindow?.bounds),
    focusedElement: focusedElement
      ? {
          name: compactText(focusedElement.name || '', 100),
          controlType: String(focusedElement.controlType || '').trim(),
          value: compactText(focusedElement.value || '', 120),
          text: compactText(focusedElement.text || '', 120),
          bounds: normalizeOverlayBounds(focusedElement.bounds)
        }
      : null,
    snippets: collectSnapshotSnippets(target, 8)
  }

  context.modeHint = inferModeHint(context)
  return context
}

async function getFocusedWindowSnapshot() {
  const windowsResult = await uiAutomation.listWindows({ limit: 32, focusedOnly: true })
  return Array.isArray(windowsResult?.windows)
    ? windowsResult.windows.find((window) => window?.focused) || windowsResult.windows[0] || null
    : null
}

function normalizeWindowToken(value) {
  return String(value || '').trim().toLowerCase()
}

function matchesCapturedWindow(windowContext, candidateWindow) {
  if (!windowContext || !candidateWindow) {
    return false
  }

  const targetHwnd = normalizeWindowToken(windowContext?.hwnd || windowContext?.selector?.hwnd)
  const currentHwnd = normalizeWindowToken(candidateWindow?.hwnd)
  if (targetHwnd && currentHwnd) {
    return targetHwnd === currentHwnd
  }

  const targetProcess = normalizeWindowToken(windowContext?.processName)
  const currentProcess = normalizeWindowToken(candidateWindow?.processName)
  if (targetProcess && currentProcess && targetProcess !== currentProcess) {
    return false
  }

  const targetClass = normalizeWindowToken(windowContext?.className)
  const currentClass = normalizeWindowToken(candidateWindow?.className)
  if (targetClass && currentClass && targetClass !== currentClass) {
    return false
  }

  const targetTitle = normalizeWindowToken(windowContext?.title)
  const currentTitle = normalizeWindowToken(candidateWindow?.title)
  if (targetTitle && currentTitle) {
    return currentTitle.includes(targetTitle) || targetTitle.includes(currentTitle)
  }

  return Boolean(targetProcess || targetClass)
}

async function waitForTargetWindowFocus(windowContext, submission) {
  if (!windowContext?.selector) {
    return null
  }

  let waitingShown = false
  while (true) {
    throwIfSubmissionCancelled(submission)

    let focusedWindow = null
    try {
      focusedWindow = await getFocusedWindowSnapshot()
    } catch {
      return null
    }

    if (!focusedWindow || matchesCapturedWindow(windowContext, focusedWindow)) {
      return focusedWindow
    }

    if (!waitingShown) {
      waitingShown = true
      updateVoiceState({
        phase: 'pending_insert',
        note: `Return to ${formatTargetWindow(windowContext) || 'the original window'} to insert.`,
        error: ''
      })
    }

    await sleep(TARGET_WINDOW_POLL_INTERVAL_MS)
  }
}

function unwrapModelText(value) {
  let text = String(value || '').trim()
  if (!text) {
    return ''
  }

  text = text.replace(/^```(?:text)?\s*/i, '').replace(/\s*```$/, '').trim()
  const pairs = [
    ['"', '"'],
    ["'", "'"],
    ['`', '`']
  ]
  for (const [start, end] of pairs) {
    if (text.startsWith(start) && text.endsWith(end) && text.length >= 2) {
      text = text.slice(1, -1).trim()
      break
    }
  }
  return text
}

async function rewriteTranscript(transcript, windowContext, options = {}) {
  if (!rewriteProvider || rewriteProviderId() === 'none') {
    return ''
  }
  const promptContext = buildWindowPrompt(windowContext)
  const payload = await rewriteProvider.requestChat({
    model: currentRewriteModel || runtimeConfig.rewrite.ollama.model,
    stream: false,
    think: rewriteThinkSetting(),
    messages: [
      {
        role: 'system',
        content: [
          'You rewrite raw local speech-to-text into the exact final text to insert into the current Windows app.',
          'Return only the final text.',
          'Keep the same language as the transcript.',
          'Treat the transcript as spoken draft text, not as final wording.',
          'Rewrite it into the message the speaker intended to type.',
          'Remove filler words, repetition, false starts, self-corrections, and other speech artifacts.',
          'Delete hesitation-only phrases completely instead of preserving or paraphrasing them.',
          'Common hesitation-only phrases include um, uh, er, ah, like, you know, I mean, sort of, kind of, basically, maybe, I guess, I do not know, and let me think when they do not add real meaning.',
          'Collapse repeated words and restarts such as can can, the the, or we should we should into one clean phrasing.',
          'If a word like maybe or I do not know expresses real uncertainty that matters to the message, keep the uncertainty but rewrite it naturally.',
          'Restructure sentences when needed so the result reads naturally and makes sense on first read.',
          'Use the app context only to improve wording, structure, tone, and app fit.',
          'Do not invent facts, commands, links, recipients, or code that the transcript did not support.',
          'You may add only minimal connector words needed to make the meaning clear.',
          'If the context looks like chat, email, form, or general prose, make the text natural, coherent, and ready to send or paste.',
          'If the context looks like search, keep it short.',
          'If the context looks like code or a terminal, do not generate code; only lightly normalize what was spoken.',
          'Prefer complete thoughts over transcript-like fragments.'
        ].join(' ')
      },
      {
        role: 'user',
        content: [
          `Transcript:\n${transcript}`,
          promptContext ? `\nFocused app context:\n${promptContext}` : '',
          '\nRewrite this into the final text that should be inserted.'
        ].join('\n')
      }
    ],
    options: {
      temperature: currentRewriteTemperature,
      num_predict: 220
    }
  }, {
    signal: options?.signal || null
  })

  return unwrapModelText(payload?.message?.content || '')
}

async function insertText(text, windowContext, options = {}) {
  const normalized = String(text || '').trim()
  if (!normalized) {
    return {
      ok: false,
      method: 'none',
      error: 'Final text was empty.',
      timingsMs: {
        waitTarget: 0,
        helper: 0,
        clipboard: 0,
        enter: 0
      }
    }
  }

  const waitTargetMs = 0
  let enterMs = 0
  let enterError
  let helperNote
  const shouldPressEnter = Boolean(options?.pressEnterAfterInsert ?? pressEnterAfterInsert)

  try {
    const helperStartedAt = performance.now()
    const result = await uiAutomation.action({
      action: 'paste_text',
      window: windowContext?.selector || {},
      text: normalized
    }, {
      signal: options?.signal || null
    })
    const helperMs = Math.round(performance.now() - helperStartedAt)
    const actionDetail = result?.timings?.action || null
    const clipboardPreserveSuccess = actionDetail?.clipboardPreserveSuccess ?? actionDetail?.clipboardRestoreSuccess
    const clipboardPreserveError = actionDetail?.clipboardPreserveError ?? actionDetail?.clipboardRestoreError
    if (clipboardPreserveSuccess === false) {
      helperNote = `Paste attempted, but preserving the final text on the clipboard may have failed: ${String(clipboardPreserveError || 'Clipboard busy/unavailable').trim()}`
    }

    if (shouldPressEnter) {
      try {
        const enterStartedAt = performance.now()
        await uiAutomation.action({
          action: 'send_keys',
          window: windowContext?.selector || {},
          text: '{ENTER}'
        }, {
          signal: options?.signal || null
        })
        enterMs = Math.round(performance.now() - enterStartedAt)
      } catch (error) {
        if (isAbortError(error)) {
          throw error
        }
        enterError = String(error?.message || error).trim()
      }
    }

    await appendDiagnosticsLog('insert-attempt', {
      method: 'paste_text',
      ok: true,
      targetWindow: formatTargetWindow(windowContext),
      selector: windowContext?.selector || null,
      textLength: normalized.length,
      helperMs,
      helperDetail: result?.timings || null,
      enterMs,
      enterError: enterError || '',
      note: helperNote || ''
    })

    return {
      ok: true,
      method: 'paste_text',
      targetWindow: result?.window || null,
      timingsMs: {
        waitTarget: waitTargetMs,
        helper: helperMs,
        clipboard: 0,
        enter: enterMs,
        helperDetail: result?.timings || null
      },
      enterError,
      note: helperNote
    }
  } catch (error) {
    if (isAbortError(error)) {
      throw error
    }
    const clipboardStartedAt = performance.now()
    await appendDiagnosticsLog('insert-fallback', {
      error: String(error?.message || error).trim(),
      targetWindow: formatTargetWindow(windowContext),
      selector: windowContext?.selector || null,
      textLength: normalized.length
    })
    clipboard.writeText(normalized)
    const clipboardMs = Math.round(performance.now() - clipboardStartedAt)
    return {
      ok: false,
      method: 'clipboard',
      error: String(error?.message || error),
      copied: true,
      timingsMs: {
        waitTarget: waitTargetMs,
        helper: 0,
        clipboard: clipboardMs,
        enter: 0,
        helperDetail: null
      }
    }
  }
}

function logDictationTiming(payload) {
  console.log(renderTimingTimeline({
    ...buildDictationSteps(payload),
    recordingMs: payload.recordingMs,
    method: String(payload.outputMethod || 'none'),
    note: payload.note ? compactText(payload.note, 100) : ''
  }, {
    color: supportsAnsiTimingLogs(),
    columns: process.stdout.columns || 100
  }))
}

// `control` is set when the turn belongs to a control pipe client: the text
// goes through the same STT, normalization and rewrite, then comes back in the
// result instead of being inserted. No focus wait, clipboard or keystroke.
async function processAudioSubmission(payload = {}, { control = null } = {}) {
  const rewriteForSubmission = control && typeof control.refine === 'boolean'
    ? control.refine
    : rewriteEnabled
  if (activeSubmission && !activeSubmission.controller.signal.aborted) {
    return {
      ok: false,
      cancelled: true,
      reason: 'submission_in_flight'
    }
  }

  const submission = {
    id: ++nextSubmissionId,
    controller: new AbortController(),
    contextHandle: activeTurnContext
  }
  const pressEnterAfterInsertForSubmission = activePressEnterAfterInsert
  activeSubmission = submission
  const signal = submission.controller.signal
  const liveId = liveTranscription.finish()
  const startedAt = performance.now()
  const marks = { stop: captureStoppedAt ?? undefined, submit: startedAt }
  captureStoppedAt = null
  const recordingMs = Number.isFinite(payload?.recordingMs) ? Math.max(0, Math.round(Number(payload.recordingMs))) : 0
  const audioBytes = payload?.audioBytes instanceof Uint8Array
    ? payload.audioBytes
    : new Uint8Array(payload?.audioBytes || [])

  try {
    if (!audioBytes.length) {
      throw new Error('Recording was empty.')
    }

    await appendDiagnosticsLog('submission-start', {
      mimeType: String(payload?.mimeType || 'application/octet-stream').trim(),
      audioBytes: audioBytes.length,
      recordingMs,
      captureDevice: payload?.captureDevice || null
    })

    const contextPromise = submission.contextHandle?.promise || Promise.resolve(null)
    throwIfSubmissionCancelled(submission)
    updateVoiceState({
      phase: 'transcribing',
      transcript: '',
      finalText: '',
      note: '',
      error: ''
    })

    const sttStartedAt = performance.now()
    marks.stt = sttStartedAt
    await waitForPendingSttWarmup(signal)
    throwIfSubmissionCancelled(submission)
    let transcribePayload
    try {
      transcribePayload = await transcribeDictationAudio(
        Buffer.from(audioBytes),
        payload?.mimeType || 'application/octet-stream',
        { signal, liveId }
      )
    } catch (error) {
      if (isAbortError(error)) {
        throw error
      }
      const currentHealth = await speech.checkSttHealth().catch(() => null)
      if (currentHealth) {
        latestHealth = {
          ...latestHealth,
          stt: currentHealth
        }
      }
      await appendDiagnosticsLog('stt-transcribe-error', {
        message: String(error?.message || error).trim(),
        detail: String(error?.detail || '').trim(),
        mimeType: String(payload?.mimeType || 'application/octet-stream').trim(),
        pythonBin: String(error?.pythonBin || runtimeConfig?.stt?.local?.pythonBin || '').trim(),
        transcribeScript: String(error?.transcribeScript || runtimeConfig?.stt?.local?.transcribeScript || '').trim(),
        model: String(error?.model || runtimeConfig?.stt?.local?.model || '').trim(),
        modelDir: String(error?.modelDir || runtimeConfig?.stt?.local?.modelDir || '').trim(),
        device: String(error?.device || runtimeConfig?.stt?.local?.device || '').trim(),
        computeType: String(error?.computeType || runtimeConfig?.stt?.local?.computeType || '').trim(),
        health: currentHealth || null
      })
      if (currentHealth && !currentHealth.ok) {
        logSttDiagnostic('transcribe', currentHealth, true)
      }
      throw error
    }
    throwIfSubmissionCancelled(submission)

    const sttMs = nowMs(sttStartedAt)
    await appendDiagnosticsLog('submission-transcribed', {
      sttMs,
      transcriptLength: String(transcribePayload?.transcript || '').trim().length,
      timingsMs: transcribePayload?.timingsMs || null,
      live: transcribePayload?.live || null
    })
    const rawTranscript = String(transcribePayload?.transcript || '').trim()
    const transcript = normalizeSpeechTranscript(rawTranscript)
    throwIfSubmissionCancelled(submission)
    if (!transcript) {
      const audioStats = transcribePayload?.audioStats || null
      const peakDb = Number(audioStats?.inputPeakDb)
      const rmsDb = Number(audioStats?.inputRmsDb)
      const lowSignal = (Number.isFinite(peakDb) && peakDb < -45) || (Number.isFinite(rmsDb) && rmsDb < -55)
      const message = 'No speech detected.'
      const debugSample = await saveFailedSubmissionSample('empty-transcript', audioBytes, payload?.mimeType, {
        recordingMs,
        rawTranscriptLength: rawTranscript.length,
        normalizedTranscriptLength: transcript.length,
        timingsMs: transcribePayload?.timingsMs || null,
        usedVadFallback: Boolean(transcribePayload?.usedVadFallback),
        provider: String(runtimeConfig?.stt?.provider || '').trim(),
        audioStats,
        captureDevice: payload?.captureDevice || null
      })
      await appendDiagnosticsLog('empty-transcript', {
        mimeType: String(payload?.mimeType || 'application/octet-stream').trim(),
        audioBytes: audioBytes.length,
        recordingMs,
        lowSignal,
        rawTranscriptLength: rawTranscript.length,
        normalizedTranscriptLength: transcript.length,
        timingsMs: transcribePayload?.timingsMs || null,
        usedVadFallback: Boolean(transcribePayload?.usedVadFallback),
        audioStats,
        captureDevice: payload?.captureDevice || null,
        debugSample: debugSample || null
      })
      updateVoiceState({
        phase: 'idle',
        transcript: '',
        finalText: '',
        targetWindow: '',
        targetBounds: null,
        targetElementBounds: null,
        note: message,
        error: ''
      })
      return {
        ok: false,
        cancelled: true,
        reason: 'empty_transcript',
        error: message
      }
    }

    marks.context = performance.now()
    const windowContext = await contextPromise.catch(() => null)
    const contextMs = nowMs(marks.context)
    throwIfSubmissionCancelled(submission)
    updateVoiceState({
      phase: rewriteForSubmission ? 'rewriting' : (process.platform === 'darwin' ? 'transcribing' : 'inserting'),
      transcript,
      finalText: '',
      targetWindow: formatTargetWindow(windowContext),
      note: '',
      error: ''
    })

    let finalText = transcript
    let rewriteMs = 0
    let note = ''

    if (rewriteForSubmission) {
      const rewriteStartedAt = performance.now()
      marks.rewrite = rewriteStartedAt
      try {
        const rewritten = await rewriteTranscript(transcript, windowContext, { signal })
        throwIfSubmissionCancelled(submission)
        rewriteMs = nowMs(rewriteStartedAt)
        if (rewritten) {
          finalText = rewritten
        }
      } catch (error) {
        if (isAbortError(error)) {
          throw error
        }
        rewriteMs = nowMs(rewriteStartedAt)
        note = `Rewrite failed, using the raw transcript instead: ${compactText(error?.message || error, 80)}`
      }
    }

    throwIfSubmissionCancelled(submission)
    let insertResult
    let insertMs = 0
    let focusMs = 0
    if (control) {
      // The pipe client inserts the text itself; nothing is pasted, copied
      // or typed here.
      insertResult = { ok: true, method: 'control-pipe', timingsMs: null }
    } else {
      marks.focus = performance.now()
      const focusedWindowForInsert = await waitForTargetWindowFocus(windowContext, submission)
      focusMs = nowMs(marks.focus)
      throwIfSubmissionCancelled(submission)
      const insertState = {
        transcript,
        finalText,
        targetWindow: formatTargetWindow(windowContext),
        targetBounds: normalizeOverlayBounds(focusedWindowForInsert?.bounds) || windowContext?.windowBounds || null,
        targetElementBounds: windowContext?.focusedElement?.bounds || null,
        note,
        error: ''
      }
      updateVoiceState(process.platform === 'darwin'
        ? insertState
        : {
            phase: 'inserting',
            ...insertState
          })

      // On Wayland, the voice overlay can steal focus from the target window
      // even with showInactive/setIgnoreMouseEvents. Hide it before pasting so
      // wtype sends Ctrl+V to the user's app, not the overlay.
      if (process.platform === 'linux' && voiceWindow && !voiceWindow.isDestroyed() && voiceWindow.isVisible()) {
        voiceWindow.hide()
      }

      const insertStartedAt = performance.now()
      marks.insert = insertStartedAt
      insertResult = await insertText(finalText, windowContext, {
        signal,
        pressEnterAfterInsert: pressEnterAfterInsertForSubmission
      })
      throwIfSubmissionCancelled(submission)
      insertMs = nowMs(insertStartedAt)
    }
    if (insertResult.note) {
      const insertNote = compactText(String(insertResult.note), 120)
      note = note ? `${note} ${insertNote}` : insertNote
    }
    if (!insertResult.ok && insertResult.copied) {
      note = `Paste failed. Copied the final text to the clipboard instead. ${insertResult.error ? `Reason: ${compactText(insertResult.error, 80)}` : ''}`.trim()
      showNotification(APP_NAME, compactText(note, 180))
    } else if (insertResult?.enterError) {
      const baseNote = `Insert succeeded, but Enter failed. ${compactText(insertResult.enterError, 80)}`
      note = note ? `${note} ${baseNote}` : baseNote
      showNotification(APP_NAME, compactText(note, 180))
    }

    const totalMs = nowMs(startedAt)
    updateVoiceState({
      phase: 'idle',
      transcript,
      finalText,
      targetWindow: formatTargetWindow(windowContext),
      note,
      error: ''
    })
    await recordOutputHistory(finalText, {
      improved: rewriteForSubmission && finalText !== transcript
    }).catch((error) => {
      console.error(`[dictray] Failed to record output history: ${error?.message || error}`)
    })
    if (insertResult.ok) {
      await recordGeneratedCharacters(finalText, { dictationMs: recordingMs + totalMs }).catch((error) => {
        console.error(`[dictray] Failed to record generated characters: ${error?.message || error}`)
      })
    }

    logDictationTiming({
      marks,
      recordingMs,
      sttMs,
      sttDetail: transcribePayload?.timingsMs || null,
      contextMs,
      rewriteMs,
      focusMs,
      insertMs,
      insertDetail: insertResult.timingsMs || null,
      totalMs,
      outputMethod: insertResult.method,
      note
    })

    return {
      ok: true,
      transcript,
      finalText,
      outputMethod: insertResult.method,
      recordingMs,
      timingsMs: {
        normalize: Number(transcribePayload?.timingsMs?.normalize || 0),
        transcribe: Number(transcribePayload?.timingsMs?.transcribe || sttMs),
        stt: Number(transcribePayload?.timingsMs?.total || sttMs),
        rewrite: rewriteMs,
        insert: insertMs,
        insertDetail: insertResult.timingsMs || null,
        total: totalMs
      }
    }
  } catch (error) {
    if (isAbortError(error)) {
      if (activeSubmission === submission) {
        clearVoiceState()
      }
      return {
        ok: false,
        cancelled: true,
        error: String(error?.message || 'Dictation was cancelled.')
      }
    }
    throw error
  } finally {
    activePressEnterAfterInsert = false
    if (activeSubmission === submission) {
      activeSubmission = null
    }
    if (activeTurnContext === submission.contextHandle) {
      activeTurnContext = null
    }
  }
}

function beginTurnContextCapture({ defer = false } = {}) {
  const readContent = controlCapture?.refine ?? rewriteEnabled
  const capturePromise = defer
    ? new Promise((resolve) => {
        setImmediate(() => {
          resolve(captureFocusedWindowContext({ readContent }))
        })
      })
    : captureFocusedWindowContext({ readContent })

  const contextHandle = {
    promise: capturePromise
      .then((context) => {
        if (activeTurnContext === contextHandle) {
          updateVoiceState({
            targetWindow: formatTargetWindow(context),
            targetBounds: context?.windowBounds || null,
            targetElementBounds: context?.focusedElement?.bounds || null
          })
        }
        return context
      })
      .catch(() => null)
  }
  activeTurnContext = contextHandle
}

async function toggleDictationCapture({ pressEnterAfterInsert: overridePressEnter } = {}) {
  // The submit shortcut also finishes a dictation started with the plain one: stopping with it
  // presses Enter after the text is inserted, so you can decide to send when you're done talking.
  if (overridePressEnter && voiceState.phase === 'listening') {
    activePressEnterAfterInsert = true
  }
  if (await stopOrCancelActiveDictation()) {
    return
  }
  await startDictationCapture({
    pressEnterAfterInsert: overridePressEnter
  })
}

async function stopOrCancelActiveDictation() {
  if (voiceState.phase === 'listening') {
    await stopDictationCapture()
    return true
  }
  if (isActiveDictationPhase(voiceState.phase)) {
    await cancelDictationCapture('Dictation was cancelled.')
    return true
  }
  return false
}

async function startDictationCapture({
  pressEnterAfterInsert: forcePressEnterAfterInsert
} = {}) {
  if (voiceState.phase !== 'idle' || activeSubmission || controlCapture) {
    return
  }
  activePressEnterAfterInsert = Boolean(forcePressEnterAfterInsert ?? pressEnterAfterInsert)
  const ready = await ensureDictationCanStart()
  if (!ready) {
    activePressEnterAfterInsert = false
    return
  }

  try {
    await beginCaptureTurn()
  } catch (error) {
    showNotification(APP_NAME, compactText(error?.message || error || 'Failed to start recording.', 180))
  }
}

// Everything between "start" and an open microphone, shared by the shortcut and
// the control pipe. Throws if recording could not start, after resetting the
// voice state and the ducked volume.
async function beginCaptureTurn() {
  if (speechEngineSwapInProgress) {
    throw new Error('Switching Speech to Text to the GPU. Try again in a few seconds.')
  }
  cancelActiveSubmission()
  voiceOverlayFocusedBounds = null
  beginTurnContextCapture({ defer: process.platform === 'darwin' })

  updateVoiceState({
    phase: process.platform === 'darwin' ? 'listening' : 'processing',
    transcript: '',
    finalText: '',
    targetBounds: null,
    targetElementBounds: null,
    note: '',
    error: '',
    targetWindow: ''
  })

  const volumeDuckSession = beginVolumeDuckSession()
  // Let the start earcon open at full volume and duck partway through it, so the
  // cue reads as a fade rather than arriving already dimmed. The session check
  // inside the duck call makes a late duck a no-op if capture already ended.
  // Not needed when the duck leaves our own audio alone.
  if (process.platform === 'win32' && !volumeDucking?.keepsOwnAudio) {
    setTimeout(() => {
      void duckSystemVolumeForPushToTalk({ sessionId: volumeDuckSession }).catch(() => {})
    }, VOLUME_DUCK_DELAY_MS)
  } else {
    void duckSystemVolumeForPushToTalk({ sessionId: volumeDuckSession }).catch(() => {})
  }
  try {
    const bridge = await ensureCaptureBackend()
    await bridge.startRecording({
      preferredInputDeviceId
    })
    notifyNearbyDuckingStart()
  } catch (error) {
    clearVoiceState(String(error?.message || error || 'Failed to start recording.'))
    void restoreSystemVolumeAfterPushToTalk().catch(() => {})
    throw error
  }
}

function controlOverlaySuppressed() {
  return Boolean(controlCapture && !controlCapture.overlay)
}

function controlDictationReady() {
  return Boolean(speech) && (sttReadyForDictation || !speech.config?.enabled)
}

// The live settings a pipe client mirrors, read from memory on every request
// so a change in the tray menu shows up on the next one. `mode` is what the
// shortcut actually does: hold falls back to toggle without release events.
function controlPipeConfig() {
  return {
    hotkey: trayHotkey,
    mode: shortcutMode === SHORTCUT_MODE_HOLD && shortcutHoldModeAvailable()
      ? SHORTCUT_MODE_HOLD
      : SHORTCUT_MODE_TOGGLE,
    promptHotkey: promptTrayHotkey,
    ready: controlDictationReady()
  }
}

function settleControlCapture(control, outcome) {
  if (!control || control.settled) {
    return
  }
  control.settled = true
  control.resolveResult(outcome)
  // Normally released by the capture backend's final idle event; this is the
  // backstop so a missing event cannot leave the overlay suppressed for good.
  control.releaseTimer = setTimeout(() => {
    releaseControlCapture(control)
  }, 3000)
  control.releaseTimer.unref?.()
}

function releaseControlCapture(control) {
  if (control?.releaseTimer) {
    clearTimeout(control.releaseTimer)
    control.releaseTimer = null
  }
  if (!control || controlCapture !== control) {
    return
  }
  settleControlCapture(control, { type: 'error', message: 'Dictation ended.' })
  clearTimeout(control.releaseTimer)
  controlCapture = null
  if (!control.overlay && voiceState.phase === 'idle') {
    // Drop this turn's leftover note ("No speech detected.", "Dictation was
    // cancelled.") so the overlay does not pop up once suppression ends.
    updateVoiceState({ note: '', error: '' })
  } else {
    syncVoiceOverlay()
  }
}

function controlOutcomeFromSubmission(result) {
  if (result?.ok) {
    return { type: 'final', text: String(result.finalText ?? '') }
  }
  // Silence is an answer, not a failure: the client gets empty text.
  if (result?.reason === 'empty_transcript') {
    return { type: 'final', text: '' }
  }
  if (result?.cancelled) {
    return { type: 'cancelled' }
  }
  return { type: 'error', message: String(result?.error || 'Dictation failed.') }
}

// Starts a dictation for a control pipe client, exactly as the shortcut would
// (same readiness rule, earcons, ducking, window context and rewrite), except
// that the text is handed back instead of inserted and, with overlay:false,
// DicTray's own overlay stays hidden. DicTray shows no notification for it
// either; every failure goes back to the client.
async function startControlCapture({ id, overlay = true, refine = null, onLevel = null } = {}) {
  if (controlCapture || activeSubmission || voiceState.phase !== 'idle') {
    throw new Error(CONTROL_ERROR_BUSY)
  }
  if (!controlDictationReady()) {
    if (speech && !sttWarmupInFlight) {
      void scheduleSttWarmup().catch(() => {})
    }
    throw new Error(CONTROL_ERROR_NOT_READY)
  }

  const control = {
    id,
    overlay: overlay !== false,
    refine: typeof refine === 'boolean' ? refine : null,
    onLevel: typeof onLevel === 'function' ? onLevel : null,
    settled: false,
    sawListening: false,
    submitting: false,
    cancelRequested: false,
    cancelling: false,
    releaseTimer: null,
    resolveResult: null,
    result: null
  }
  control.result = new Promise((resolve) => {
    control.resolveResult = resolve
  })
  controlCapture = control
  activePressEnterAfterInsert = false

  try {
    await beginCaptureTurn()
  } catch (error) {
    settleControlCapture(control, { type: 'error', message: String(error?.message || error) })
    releaseControlCapture(control)
    throw error
  }

  return {
    result: control.result,
    async stop() {
      if (control.settled || control.submitting || controlCapture !== control) {
        return
      }
      await stopDictationCapture()
    },
    async cancel() {
      if (control.settled || controlCapture !== control) {
        return
      }
      control.cancelRequested = true
      control.cancelling = true
      try {
        await cancelDictationCapture('Dictation was cancelled.')
      } finally {
        control.cancelling = false
        settleControlCapture(control, { type: 'cancelled' })
        // Released here rather than on the idle event: cancelDictationCapture
        // sets its "cancelled" note after that event, and the overlay must
        // still be suppressed when it does.
        releaseControlCapture(control)
      }
    }
  }
}

// Called for every recording-state event from the capture backend.
function trackControlCaptureRecordingState(phase) {
  const control = controlCapture
  if (!control) {
    return
  }
  if (phase === 'listening') {
    control.sawListening = true
    return
  }
  if (phase !== 'idle' || !control.sawListening) {
    return
  }
  // Recording ended without a submission (too short, or cancelled).
  if (!control.settled && !control.submitting) {
    settleControlCapture(control, control.cancelRequested
      ? { type: 'cancelled' }
      : { type: 'final', text: '' })
  }
  if (control.settled && !activeSubmission && !control.cancelling) {
    releaseControlCapture(control)
  }
}

async function startControlPipe() {
  if (controlServer) {
    return
  }
  const pipePath = resolveControlPipePath()
  const logger = (message) => {
    console.log(`[dictray] control pipe: ${message}`)
  }
  const service = createControlService({
    backend: {
      getConfig: controlPipeConfig,
      startListen: startControlCapture
    },
    logger
  })
  try {
    controlServer = await startControlServer({ service, pipePath, logger })
    console.log(`[dictray] Control pipe listening on ${controlServer.path}`)
  } catch (error) {
    console.error(`[dictray] Control pipe unavailable: ${error?.message || error}`)
    void appendDiagnosticsLog('control-pipe-error', {
      pipe: pipePath,
      error: String(error?.message || error)
    })
  }
}

async function stopDictationCapture() {
  try {
    const bridge = await ensureCaptureBackend()
    await bridge.stopRecording()
  } finally {
    void restoreSystemVolumeAfterPushToTalk().catch(() => {})
  }
}

function stopHotkeyBridge() {
  setShortcutReleaseEventsAvailable(false)
  if (hotkeyBridgeRestartTimer) {
    clearTimeout(hotkeyBridgeRestartTimer)
    hotkeyBridgeRestartTimer = null
  }

  const bridge = hotkeyBridge
  hotkeyBridge = null
  if (!bridge || bridge.killed) {
    return
  }

  bridge.kill()
}

function registerPressOnlyHotkey() {
  if (MACOS_HEADLESS_HOST || WINDOWS_HEADLESS_HOST || (LINUX_HEADLESS_HOST && gnomePanelBridgeEnabled)) {
    return false
  }

  setShortcutReleaseEventsAvailable(false)
  globalShortcut.unregisterAll()
  const ok = globalShortcut.register(trayHotkey, () => {
    void toggleDictationCapture()
  })
  if (!ok) {
    showNotification(APP_NAME, `Failed to register hotkey ${formatHotkey(trayHotkey)}.`)
  }

  const promptOk = registerPromptShortcut()
  if (!promptOk && trayHotkey !== promptTrayHotkey) {
    return false
  }

  return ok
}

function registerPromptShortcut() {
  if (MACOS_HEADLESS_HOST || WINDOWS_HEADLESS_HOST || (LINUX_HEADLESS_HOST && gnomePanelBridgeEnabled)) {
    return true
  }

  if (promptTrayHotkey === trayHotkey) {
    return true
  }

  const ok = globalShortcut.register(promptTrayHotkey, () => {
    void toggleDictationCapture({
      pressEnterAfterInsert: true
    })
  })
  if (!ok) {
    showNotification(APP_NAME, `Failed to register submit shortcut ${formatHotkey(promptTrayHotkey)}.`)
    return false
  }

  return true
}

let hotkeyBridgeAwaitingPermission = false
let accessibilityOnboarding = null
let accessibilityOnboardingDeclined = false

function scheduleHotkeyBridgeRestart() {
  const now = Date.now()
  hotkeyBridgeRestartAtMs = hotkeyBridgeRestartAtMs.filter((value) => (now - value) < HOTKEY_BRIDGE_RESTART_WINDOW_MS)
  hotkeyBridgeRestartAtMs.push(now)

  if (hotkeyBridgeRestartAtMs.length > HOTKEY_BRIDGE_MAX_RESTARTS) {
    return false
  }

  if (hotkeyBridgeRestartTimer) {
    clearTimeout(hotkeyBridgeRestartTimer)
  }
  hotkeyBridgeRestartTimer = setTimeout(() => {
    hotkeyBridgeRestartTimer = null
    if (isQuitting) {
      return
    }
    console.warn('[dictray] Restarting hold-to-talk bridge.')
    startHotkeyBridge()
  }, HOTKEY_BRIDGE_RESTART_DELAY_MS)
  return true
}

// The one explained Accessibility step (macOS): a small window whose button
// asks macOS once and opens the right System Settings pane. It exits as soon
// as the grant lands, and the hotkey starts right away, with no relaunch.
function openAccessibilityOnboarding() {
  if (process.platform !== 'darwin' || accessibilityOnboarding || !HOTKEY_BRIDGE) {
    return
  }
  const child = spawn(HOTKEY_BRIDGE, ['ax-onboard'], { stdio: ['ignore', 'pipe', 'pipe'] })
  accessibilityOnboarding = child
  child.stderr?.on('data', (chunk) => console.error(`[dictray] Accessibility step: ${String(chunk).trim()}`))
  child.on('error', (error) => {
    console.error('[dictray] Could not open the Accessibility step:', error?.message || error)
  })
  child.on('exit', (code) => {
    accessibilityOnboarding = null
    if (isQuitting) {
      return
    }
    if (code === 0) {
      console.log('[dictray] Accessibility granted; starting the dictation shortcut.')
      accessibilityOnboardingDeclined = false
      hotkeyBridgeAwaitingPermission = false
      if (hotkeyBridgeRestartTimer) {
        clearTimeout(hotkeyBridgeRestartTimer)
        hotkeyBridgeRestartTimer = null
      }
      globalShortcut.unregister?.(trayHotkey)
      startHotkeyBridge()
      rebuildMenu()
    } else {
      // "Later": the menu keeps an entry to reopen it; no more popups.
      accessibilityOnboardingDeclined = true
      rebuildMenu()
    }
  })
}

function accessibilityMenuItems(toItem) {
  if (process.platform !== 'darwin' || !hotkeyBridgeAwaitingPermission) {
    return []
  }
  return [toItem({ label: 'Allow Accessibility…', action: 'request_accessibility' })]
}

function startHotkeyBridge() {
  stopHotkeyBridge()
  const bridgeArgs = process.platform === 'darwin'
    ? [trayHotkey, promptTrayHotkey, MACOS_OVERLAY_STATE_PATH]
    : process.platform === 'win32'
      ? [trayHotkey, promptTrayHotkey, WINDOWS_OVERLAY_STATE_PATH, pauseShortcutInGames ? 'pause-in-games' : '']
      : [trayHotkey]
  const bridge = spawn(HOTKEY_BRIDGE, bridgeArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
  if (process.platform === 'darwin') {
    // The first helper may ask for Accessibility; every later spawn (the
    // retry, the UI automation helper) inherits this and stays quiet.
    process.env.DICTRAY_AX_PROMPT = '0'
  }
  hotkeyBridge = bridge
  setShortcutReleaseEventsAvailable(true)

  const stdout = readline.createInterface({ input: bridge.stdout })
  stdout.on('line', (line) => {
    if (hotkeyBridge !== bridge) {
      return
    }
    const event = String(line || '').trim().toLowerCase()
    if (event === 'down') {
      if (shortcutMode === SHORTCUT_MODE_HOLD && shortcutHoldModeAvailable()) {
        void startDictationCapture()
      } else {
        void toggleDictationCapture()
      }
      return
    }
    if (event === 'up') {
      if (shortcutMode === SHORTCUT_MODE_HOLD && shortcutHoldModeAvailable()) {
        void stopDictationCapture()
      }
      return
    }
    if (event === 'prompt-down') {
      if (shortcutMode === SHORTCUT_MODE_HOLD && shortcutHoldModeAvailable()) {
        void startDictationCapture({
          pressEnterAfterInsert: true
        })
      } else {
        void toggleDictationCapture({
          pressEnterAfterInsert: true
        })
      }
      return
    }
    if (event === 'prompt-up') {
      if (shortcutMode === SHORTCUT_MODE_HOLD && shortcutHoldModeAvailable()) {
        void stopDictationCapture()
      }
      return
    }
    if (event === 'cancel') {
      void cancelDictationCapture('Dictation was cancelled.')
    }
  })

  const stderr = readline.createInterface({ input: bridge.stderr })
  stderr.on('line', (line) => {
    if (hotkeyBridge !== bridge) {
      return
    }
    const message = String(line || '').trim()
    if (message) {
      console.error(`[dictray] hotkey bridge: ${message}`)
    }
  })

  bridge.on('error', (error) => {
    if (hotkeyBridge !== bridge) {
      return
    }
    setShortcutReleaseEventsAvailable(false)
    console.error('[dictray] Failed to start hotkey bridge:', error)
    stopHotkeyBridge()
    if (registerPressOnlyHotkey()) {
      showNotification(APP_NAME, `${process.platform === 'darwin' ? 'macOS' : 'Windows'} hold-to-talk bridge failed. Falling back to press-to-toggle.`)
    } else {
      showNotification(APP_NAME, `${process.platform === 'darwin' ? 'macOS' : 'Windows'} hold-to-talk bridge failed. Global shortcut is unavailable.`)
    }
  })

  bridge.on('exit', (code) => {
    if (hotkeyBridge === bridge) {
      hotkeyBridge = null
      setShortcutReleaseEventsAvailable(false)
    } else {
      return
    }
    if (isQuitting) {
      return
    }
    if (process.platform === 'darwin' && code === HOTKEY_BRIDGE_PERMISSION_EXIT_CODE) {
      registerPressOnlyHotkey()
      if (!hotkeyBridgeAwaitingPermission) {
        hotkeyBridgeAwaitingPermission = true
        console.warn('[dictray] Hold-to-talk needs Accessibility permission; checking again every 30 s.')
        rebuildMenu()
        if (!accessibilityOnboardingDeclined) {
          openAccessibilityOnboarding()
        }
      }
      if (hotkeyBridgeRestartTimer) {
        clearTimeout(hotkeyBridgeRestartTimer)
      }
      hotkeyBridgeRestartTimer = setTimeout(() => {
        hotkeyBridgeRestartTimer = null
        if (!isQuitting) {
          // If permission was granted the bridge owns the key now; if not, it
          // exits again and the fallback is registered again above.
          globalShortcut.unregister(trayHotkey)
          startHotkeyBridge()
        }
      }, HOTKEY_BRIDGE_PERMISSION_RETRY_MS)
      return
    }
    hotkeyBridgeAwaitingPermission = false
    console.error(`[dictray] Hotkey bridge exited with code ${code ?? 0}.`)
    if (scheduleHotkeyBridgeRestart()) {
      return
    }
    if (registerPressOnlyHotkey()) {
      showNotification(APP_NAME, `${process.platform === 'darwin' ? 'macOS' : 'Windows'} hold-to-talk bridge stopped. Falling back to press-to-toggle.`)
    } else {
      showNotification(APP_NAME, `${process.platform === 'darwin' ? 'macOS' : 'Windows'} hold-to-talk bridge stopped. Global shortcut is unavailable.`)
    }
  })

  registerPromptShortcut()
}

async function registerHotkey() {
  if (LINUX_HEADLESS_HOST && gnomePanelBridgeEnabled) {
    setShortcutReleaseEventsAvailable(false)
    console.log('[dictray] Linux headless host: shortcuts are managed by the GNOME Shell extension.')
    return
  }

  globalShortcut.unregisterAll()
  if (process.platform === 'win32' || process.platform === 'darwin') {
    try {
      await access(HOTKEY_BRIDGE)
      startHotkeyBridge()
      return
    } catch {
      const platformLabel = process.platform === 'darwin' ? 'macOS' : 'Windows'
      console.error(`[dictray] Missing ${platformLabel} hotkey helper: ${HOTKEY_BRIDGE}`)
      if (MACOS_HEADLESS_HOST || WINDOWS_HEADLESS_HOST) {
        showNotification(APP_NAME, `${platformLabel} hotkey helper is missing. Global shortcut is unavailable.`)
        return
      }
      showNotification(APP_NAME, `${platformLabel} hotkey helper is missing. Falling back to press-to-toggle.`)
    }
  }

  if (process.platform === 'linux' && gnomePanelBridgeEnabled) {
    setShortcutReleaseEventsAvailable(false)
    console.log('[dictray] Shortcuts are managed by the GNOME Shell extension on Linux GNOME.')
    return
  }

  registerPressOnlyHotkey()
}

async function handleCaptureSubmitAudio(payload = {}) {
  // Whoever started the recording owns its audio, however it was stopped.
  const control = controlCapture && !controlCapture.settled ? controlCapture : null
  if (control) {
    control.submitting = true
  }
  try {
    const result = await processAudioSubmission(payload, { control })
    if (control) {
      settleControlCapture(control, controlOutcomeFromSubmission(result))
    }
    if (result?.cancelled && result?.earcon === 'cancel') {
      maybePlayCaptureEarcon('cancel')
    }
    return result
  } catch (error) {
    if (isAbortError(error)) {
      settleControlCapture(control, { type: 'cancelled' })
      return {
        ok: false,
        cancelled: true,
        error: String(error?.message || 'Dictation was cancelled.')
      }
    }
    if (control) {
      settleControlCapture(control, { type: 'error', message: String(error?.message || error) })
      clearVoiceState('')
      return {
        ok: false,
        error: String(error?.message || error)
      }
    }
    clearVoiceState(String(error?.message || error))
    showNotification(APP_NAME, compactText(error?.message || error, 180))
    return {
      ok: false,
      error: String(error?.message || error)
    }
  }
}

async function handleCaptureBackendEvent(message = {}) {
  const type = String(message?.type || '').trim().toLowerCase()
  const payload = message?.payload || {}

  switch (type) {
    case CAPTURE_EVENT_RECORDING_STATE: {
      const nextPhase = String(payload?.phase || voiceState.phase || 'idle').trim() || 'idle'
      if (Number.isFinite(payload?.captureOpenMs)) {
        // How long the microphone took to deliver audio after the recorder started.
        console.log(`[dictray] Microphone open after ${Math.round(payload.captureOpenMs)} ms.`)
        void appendDiagnosticsLog('capture-open', { captureOpenMs: payload.captureOpenMs })
      }
      if (captureBackendId() === 'native') {
        if (nextPhase === 'listening' && captureRecordingPhase !== 'listening') {
          maybePlayCaptureEarcon('listen')
        } else if (nextPhase === 'processing' && captureRecordingPhase === 'listening') {
          captureStoppedAt = performance.now()
          maybePlayCaptureEarcon('submit')
        }
      }
      captureRecordingPhase = nextPhase
      updateVoiceState({
        phase: nextPhase,
        error: '',
        note: voiceState.note
      })
      trackControlCaptureRecordingState(nextPhase)
      return
    }
    case CAPTURE_EVENT_AUDIO_CHUNK:
      liveTranscription.push(Number(payload?.offset), Buffer.from(String(payload?.audioBase64 || ''), 'base64'))
      return
    case CAPTURE_EVENT_INPUT_LEVEL:
      syncVoiceInputLevel(payload?.level)
      return
    case CAPTURE_EVENT_INPUT_DEVICES: {
      const available = normalizeAvailableInputDevices(payload?.devices)
      const activeDeviceId = normalizeInputDeviceId(payload?.activeDeviceId)
      const activeLabel = compactText(
        String(payload?.activeLabel || available.find((device) => device.deviceId === activeDeviceId)?.label || '').trim(),
        64
      )

      inputDeviceState = {
        available,
        permission: normalizeInputPermission(payload?.permission),
        activeDeviceId,
        activeLabel,
        error: compactText(String(payload?.error || '').trim(), 120)
      }
      rebuildMenu()
      void syncLinuxInputSourceState().catch(() => {})
      return
    }
    case CAPTURE_EVENT_ERROR:
      captureRecordingPhase = 'idle'
      if (controlCapture) {
        // The pipe client reports it; no DicTray notification or overlay.
        settleControlCapture(controlCapture, {
          type: 'error',
          message: String(payload?.message || 'Unknown dictation error')
        })
        clearVoiceState('')
        void restoreSystemVolumeAfterPushToTalk().catch(() => {})
        return
      }
      clearVoiceState(String(payload?.message || 'Unknown dictation error'))
      void restoreSystemVolumeAfterPushToTalk().catch(() => {})
      showNotification(APP_NAME, compactText(payload?.message || 'Unknown dictation error', 180))
      return
    case CAPTURE_EVENT_READY:
      console.log(`[dictray] Capture backend ready: ${captureBackendId()}`)
      return
    default:
      return
  }
}

async function handleCaptureBackendRequest(message = {}) {
  const requestId = String(message?.id || '').trim()
  switch (String(message?.type || '').trim().toLowerCase()) {
    case CAPTURE_REQUEST_SUBMIT_AUDIO: {
      const requestPayload = {
        ...(message?.payload || {})
      }
      const audioBase64 = String(requestPayload.audioBase64 || '').trim()
      if (audioBase64 && !requestPayload.audioBytes) {
        requestPayload.audioBytes = new Uint8Array(Buffer.from(audioBase64, 'base64'))
      }
      const payload = await handleCaptureSubmitAudio(requestPayload)
      return createCaptureResponse(requestId, {
        ok: true,
        payload
      })
    }
    default:
      return createCaptureResponse(requestId, {
        ok: false,
        error: 'Unsupported capture request.'
      })
  }
}

ipcMain.handle('dictation:submit-audio', async (_event, payload) => {
  return handleCaptureSubmitAudio(payload)
})

ipcMain.handle('dictation:get-capture-runtime', async () => {
  return {
    backend: captureBackendId()
  }
})

ipcMain.on('dictation:capture-event', (_event, payload) => {
  void handleCaptureBackendEvent(payload).catch((error) => {
    console.error('[dictray] Failed to handle capture backend event:', error?.message || error)
  })
})

ipcMain.handle('dictation:capture-request', async (_event, payload) => {
  return handleCaptureBackendRequest(payload)
})

ipcMain.on('dictation:state', (_event, payload) => {
  updateVoiceState({
    phase: payload?.phase || voiceState.phase,
    error: '',
    note: voiceState.note
  })
})

ipcMain.on('dictation:input-devices', (_event, payload) => {
  const available = normalizeAvailableInputDevices(payload?.devices)
  const activeDeviceId = normalizeInputDeviceId(payload?.activeDeviceId)
  const activeLabel = compactText(
    String(payload?.activeLabel || available.find((device) => device.deviceId === activeDeviceId)?.label || '').trim(),
    64
  )

  inputDeviceState = {
    available,
    permission: normalizeInputPermission(payload?.permission),
    activeDeviceId,
    activeLabel,
    error: compactText(String(payload?.error || '').trim(), 120)
  }
  rebuildMenu()
  void syncLinuxInputSourceState().catch(() => {})
})

ipcMain.handle('dictation:set-input-device', async (_event, payload) => {
  await updateInputSourcePreference(payload?.deviceId)
  return {
    ok: true,
    deviceId: preferredInputDeviceId
  }
})

ipcMain.on('dictation:error', (_event, payload) => {
  clearVoiceState(String(payload?.message || 'Unknown dictation error'))
  void restoreSystemVolumeAfterPushToTalk().catch(() => {})
  showNotification(APP_NAME, compactText(payload?.message || 'Unknown dictation error', 180))
})

ipcMain.handle('onboarding:get-state', async () => {
  return onboardingStatePayload()
})

ipcMain.handle('onboarding:complete', async (_event, payload) => {
  const result = await completeOnboarding(payload)
  if (onboardingWindow && !onboardingWindow.isDestroyed()) {
    onboardingWindow.close()
  }
  return result
})

ipcMain.on('onboarding:close', () => {
  if (onboardingWindow && !onboardingWindow.isDestroyed()) {
    onboardingWindow.close()
  }
})

async function createTray() {
  if (LINUX_HEADLESS_HOST) {
    return null
  }

  tray = new Tray(currentTrayIcon())
  tray.on('click', () => {
    void toggleDictationCapture()
  })
  rebuildMenu()
}

function applyStatePaths(config) {
  stateDir = config.memory.stateDir
  traySettingsPath = path.join(stateDir, 'dictation-tray-settings.json')
  speechPreferencesPath = path.join(stateDir, 'speech-preferences.json')
  rewritePreferencesPath = path.join(stateDir, 'rewrite-preferences.json')
  legacyRewritePreferencesPath = path.join(stateDir, 'ollama-preferences.json')
  dailyCharacterStatsPath = path.join(stateDir, 'dictation-tray-daily-character-stats.json')
  onboardingStatePath = path.join(stateDir, 'dictation-tray-onboarding.json')
  outputHistoryPath = path.join(stateDir, 'dictation-tray-output-history.json')
  diagnosticsLog = createDiagnosticsLog(path.join(stateDir, 'dictation-tray-debug.log'))
}

async function replaceSpeechProvider(sttConfig) {
  const previousSpeech = speech
  if (previousSpeech) {
    await previousSpeech.dispose().catch((error) => {
      void appendDiagnosticsLog('stt-provider-dispose-error', {
        error: String(error?.message || error || 'Failed to dispose STT provider.')
      })
    })
  }
  speech = createSttProvider({
    ...sttConfig,
    rootDir: runtimeConfig.rootDir
  }, stateDir)
}

// macOS asks the user before an app may listen, so a Mac only listens for
// links while it shares its speech model; other systems always accept them.
function nearbyAcceptsLinks() {
  return process.platform !== 'darwin' || sharedInferenceHostEnabled
}

function effectiveNearbyDuckingConfig({ enabled = nearbyDuckingEnabled } = {}) {
  return {
    ...(runtimeConfig?.nearbyDucking || {}),
    acceptLinks: nearbyAcceptsLinks(),
    enabled: Boolean(enabled),
    sharedSecret: String(nearbyDuckingSharedSecret || runtimeConfig?.nearbyDucking?.sharedSecret || '').trim()
  }
}

async function logNearbyDuckingPairingEvent(event = {}) {
  const type = String(event?.type || '').trim()
  const peer = String(event?.peerDeviceName || event?.peerDeviceId || event?.address || '').trim()
  await appendDiagnosticsLog('nearby-ducking-pairing', {
    type,
    peer,
    address: String(event?.address || '').trim(),
    reason: String(event?.reason || '').trim()
  })

  if (type === 'offer-received') {
    console.log(`[dictray] Nearby ducking pairing offer received${peer ? ` from ${peer}` : ''}.`)
  } else if (type === 'request-received') {
    console.log(`[dictray] Nearby ducking pairing request received${peer ? ` from ${peer}` : ''}.`)
  } else if (type === 'request-rejected') {
    // The last wrong code cancels the pairing; that event says so instead.
    if (event?.attemptsLeft !== 0) {
      showNotification(APP_NAME, 'Nearby ducking pairing request received, but the code did not match.')
    }
  } else if (type === 'pairing-cancelled') {
    rebuildMenu()
    showNotification(APP_NAME, 'Nearby ducking pairing cancelled after too many wrong codes. Start pairing again to get a new code.')
  } else if (type === 'accept-received') {
    console.log(`[dictray] Nearby ducking pairing accept received${peer ? ` from ${peer}` : ''}.`)
  } else if (type === 'no-offers') {
    console.warn('[dictray] Nearby ducking pairing: no offers received yet.')
    showNotification(APP_NAME, process.platform === 'darwin'
      ? 'No pairing offer received yet. Make sure the other device shows its code, and that the macOS Firewall allows incoming connections for DicTray.'
      : 'No pairing offer received yet. Make sure the other device shows its code, and that the firewall allows DicTray on this network.')
  } else if (type === 'join-timeout') {
    console.log('[dictray] Nearby ducking pairing timed out.')
  }
}

const SHARE_SPEECH_MODEL_LABEL = 'Share Speech Model with Paired Device'
const SHARED_INFERENCE_PRESENCE_INTERVAL_MS = 5000

function useSharedSpeechModelLabel() {
  const host = sharedInferenceClient?.currentHost?.()
  return host
    ? `Use Speech Model on ${host.deviceName || host.address}`
    : "Use Paired Device's Speech Model"
}

function sharedInferenceActivePeers() {
  return sharedInferenceServer?.activePeers?.() || []
}

function peerNames(peers) {
  return peers.map((peer) => peer.deviceName || peer.address).join(', ')
}

// One short line when a link is up, for the top of the menu and the tooltip.
function sharedInferenceLinkText() {
  const host = sharedInferenceClient?.currentHost?.()
  if (host) {
    return `Speech on ${host.deviceName || host.address}`
  }
  const peers = sharedInferenceActivePeers()
  if (peers.length) {
    return `Speech for ${peerNames(peers)}`
  }
  return ''
}

function sharedInferenceLinkMenuItems() {
  const text = sharedInferenceLinkText()
  return text ? [{ label: `Linked: ${text}`, enabled: false }] : []
}

function trayPhaseWithLink() {
  const phase = phaseLabel().replace('State: ', '')
  const text = sharedInferenceLinkText()
  return text ? `${phase} · ${text}` : phase
}

// Where each enabled side of shared inference stands, for the submenu.
function sharedInferenceStatusLines() {
  const lines = []
  const ready = sharedInferencePairingReady()
  if (sharedInferenceHostEnabled) {
    const peers = sharedInferenceActivePeers()
    if (!ready) {
      lines.push('Sharing: pair a device first')
    } else if (!sharedInferenceServer) {
      lines.push('Sharing: not running')
    } else if (peers.length) {
      lines.push(`Sharing: linked to ${peerNames(peers)}`)
    } else {
      lines.push('Sharing: waiting for a paired device')
    }
  }
  if (sharedInferenceClientEnabled) {
    const host = sharedInferenceClient?.currentHost?.()
    if (!ready) {
      lines.push('Using: pair a device first')
    } else if (host) {
      lines.push(`Using: linked to ${host.deviceName || host.address}`)
    } else {
      lines.push("Using: no host found, this device's model")
    }
  }
  return lines
}

// Peers age out and hosts go quiet without an event; rebuild when it shows.
function refreshSharedInferenceStatus() {
  const status = [sharedInferenceLinkText(), ...sharedInferenceStatusLines()].join('|')
  if (status !== sharedInferenceLastStatus) {
    sharedInferenceLastStatus = status
    rebuildMenu()
  }
}

function sharedInferencePairingReady() {
  return Boolean(nearbyDucking && nearbyDuckingEnabled && effectiveNearbyDuckingConfig().sharedSecret)
}

async function stopSharedInference() {
  if (sharedInferencePresenceTimer) {
    clearInterval(sharedInferencePresenceTimer)
    sharedInferencePresenceTimer = null
  }
  if (sharedInferenceStatusTimer) {
    clearInterval(sharedInferenceStatusTimer)
    sharedInferenceStatusTimer = null
  }
  const server = sharedInferenceServer
  sharedInferenceServer = null
  sharedInferenceClient?.dispose?.()
  sharedInferenceClient = null
  if (server) {
    // Tell peers right away so they fall back to their own model.
    nearbyDucking?.sendPresence?.({ inferencePort: 0 })
    await server.dispose().catch((error) => {
      console.error('[dictray] Failed to stop shared inference:', error?.message || error)
    })
  }
}

// Host and client both ride on nearby pairing: same secret, same LAN channel.
let sharedInferenceRestart = Promise.resolve()

// Toggles, pairing and nearby restarts can all ask at once; overlapping runs
// would race for the port or leak the presence timer.
function restartSharedInference() {
  const run = sharedInferenceRestart.then(() => restartSharedInferenceNow())
  sharedInferenceRestart = run.catch((error) => {
    console.error('[dictray] Shared inference restart failed:', error?.message || error)
  })
  return run
}

async function restartSharedInferenceNow() {
  await stopSharedInference()
  await nearbyDucking?.setAcceptLinks?.(nearbyAcceptsLinks())
  if (!sharedInferencePairingReady()) {
    return
  }
  const { sharedSecret, deviceName } = effectiveNearbyDuckingConfig()

  if (sharedInferenceHostEnabled) {
    const server = new SharedInferenceServer({
      sharedSecret,
      deviceName: nearbyDucking?.config?.deviceName || deviceName,
      port: Number(process.env.DICTRAY_SHARED_INFERENCE_PORT) || SHARED_INFERENCE_DEFAULT_PORT,
      transcribe: (audio, contentType, options) => speech.transcribeAudioBuffer(audio, contentType, options),
      health: () => speech.checkSttHealth(),
      logger: (message) => console.log(message),
      onPeersChanged: () => refreshSharedInferenceStatus(),
      languageChoice: ownLanguageChoice,
      onPeerLanguageChoice: adoptPeerLanguageChoice
    })
    try {
      const port = await server.start()
      sharedInferenceServer = server
      const announce = () => nearbyDucking?.sendPresence?.({ inferencePort: port })
      announce()
      sharedInferencePresenceTimer = setInterval(announce, SHARED_INFERENCE_PRESENCE_INTERVAL_MS)
      console.log(`[dictray] Sharing the speech model with paired devices on TCP port ${port}.`)
    } catch (error) {
      console.error('[dictray] Failed to share the speech model:', error?.message || error)
      showNotification(APP_NAME, `Could not share the speech model: ${error?.message || error}`)
    }
  }

  if (sharedInferenceClientEnabled) {
    sharedInferenceClient = new SharedInferenceClient({
      sharedSecret,
      deviceName: nearbyDucking?.config?.deviceName || deviceName,
      hostStaleMs: SHARED_INFERENCE_PRESENCE_INTERVAL_MS * 4,
      languageChoice: ownLanguageChoice,
      onPeerLanguageChoice: adoptPeerLanguageChoice,
      logger: (message) => {
        console.log(message)
        refreshSharedInferenceStatus()
      }
    })
    sharedInferenceClient.startHeartbeat()
  }

  if (sharedInferenceHostEnabled || sharedInferenceClientEnabled) {
    sharedInferenceStatusTimer = setInterval(refreshSharedInferenceStatus, SHARED_INFERENCE_PRESENCE_INTERVAL_MS)
    sharedInferenceStatusTimer.unref?.()
  }
  refreshSharedInferenceStatus()
}

async function ownLanguageChoice() {
  return sttLanguageChoice(await readSharedSpeechPreferences())
}

// Paired devices sharing a speech model speak the same languages: the latest
// choice made on either applies to both, so the host loads a model that knows
// them.
async function adoptPeerLanguageChoice(peerChoice) {
  if (adoptingLanguageChoice || !speech?.supportsRuntimePreferences?.()) {
    return
  }
  adoptingLanguageChoice = true
  try {
    const own = await ownLanguageChoice()
    const choice = newerLanguageChoice(own, peerChoice)
    if (!choice || choice.changedAt === refusedLanguageChoiceAt) {
      return
    }
    const stamp = { sttLanguages: choice.languages, sttLanguagesChangedAt: choice.changedAt }
    if (choice.languages.join() === own.languages.join()) {
      await writeSharedSpeechPreferences(stamp)
      return
    }
    console.log(`[dictray] Using the languages chosen on a paired device: ${choice.languages.join(', ')}.`)
    await updateSttPreferences(stamp)
    if ((await ownLanguageChoice()).changedAt !== choice.changedAt) {
      refusedLanguageChoiceAt = choice.changedAt
    }
  } finally {
    adoptingLanguageChoice = false
  }
}

// The paired host doing the transcription, unless its model could not write
// the languages spoken here: an older DicTray, or one still switching models.
function usableInferenceHost() {
  const host = sharedInferenceClient?.currentHost?.()
  const needsMultilingual = !sttLanguagesAreEnglishOnly(sttPreferences.selectedLanguages)
  return host && !(needsMultilingual && sttModelIsEnglishOnly(host.model)) ? host : null
}

async function handleNearbyPresence(event = {}) {
  if (!sharedInferenceClient) {
    return
  }
  if (event.inferencePort > 0) {
    // Only used once it answers a sealed health check: a spoofed or replayed
    // presence cannot redirect audio.
    void sharedInferenceClient.setHost({
      address: event.address,
      port: event.inferencePort,
      deviceId: event.deviceId,
      deviceName: event.deviceName
    })
    return
  }
  if (sharedInferenceClient.host?.deviceId === event.deviceId) {
    sharedInferenceClient.forgetHost()
    console.log(`[dictray] ${event.deviceName || 'Paired device'} stopped sharing its speech model.`)
    rebuildMenu()
  }
}

// A paired host gets the whole recording at the end, so nothing is done here meanwhile.
const liveTranscription = createLiveTranscription({
  enabled: () => Boolean(speech)
    && runtimeConfig?.stt?.provider === 'local'
    && runtimeConfig.stt.local?.liveTranscription !== false
    && !usableInferenceHost(),
  send: (liveId, offset, audio) => speech.sendLiveAudio(liveId, offset, audio),
  cancel: (liveId) => speech.cancelLiveAudio(liveId),
  logger: (message) => console.log(`[dictray] ${message}`)
})

// Uses the paired host when one is announcing, and this device's own model
// otherwise or when the host fails.
async function transcribeDictationAudio(audioBuffer, contentType, options = {}) {
  const client = sharedInferenceClient
  if (usableInferenceHost()) {
    try {
      const local = runtimeConfig?.stt?.local || {}
      const result = await client.transcribe(audioBuffer, contentType, {
        language: String(local.language || ''),
        languageHint: String(options?.languageHint || ''),
        initialPrompt: String(local.initialPrompt || ''),
        signal: options?.signal,
        timeoutMs: Number(runtimeConfig?.stt?.timeoutMs) || 120000
      })
      console.log(`[dictray] Transcribed on ${result.sharedInferenceHost} in ${result.timingsMs.total} ms.`)
      return result
    } catch (error) {
      // A host timeout also reads as "aborted"; only the user's cancel ends here.
      if (options?.signal?.aborted) {
        throw error
      }
      console.error(`[dictray] Shared inference failed, using this device's model: ${error?.message || error}`)
    }
  }
  return speech.transcribeAudioBuffer(audioBuffer, contentType, options)
}

async function updateSharedInferenceHost(value) {
  sharedInferenceHostEnabled = Boolean(value)
  await saveTraySettings()
  await restartSharedInference()
  rebuildMenu()
  if (sharedInferenceHostEnabled && !sharedInferencePairingReady()) {
    showNotification(APP_NAME, 'Enable Nearby Ducking and pair a device first; the speech model is shared only with paired devices.')
  }
}

async function updateSharedInferenceClient(value) {
  sharedInferenceClientEnabled = Boolean(value)
  await saveTraySettings()
  await restartSharedInference()
  rebuildMenu()
  if (sharedInferenceClientEnabled && !sharedInferencePairingReady()) {
    showNotification(APP_NAME, 'Enable Nearby Ducking and pair with the device sharing its speech model first.')
  }
}

async function restartNearbyDucking() {
  const previous = nearbyDucking
  nearbyDucking = null
  if (previous) {
    await previous.dispose().catch((error) => {
      console.error('[dictray] Failed to stop nearby ducking:', error?.message || error)
    })
  }

  await restoreSystemVolumeAfterNearbyDucking()

  const config = effectiveNearbyDuckingConfig()
  if (!config.enabled) {
    await restartSharedInference()
    return
  }

  nearbyDucking = new NearbyDuckingService({
    config,
    getDuckingLevel: () => duckingLevel,
    onRemoteStart: duckSystemVolumeForNearbyPeer,
    onRemoteHeartbeat: refreshNearbyDuckingHeartbeat,
    onRemoteStop: restoreSystemVolumeAfterNearbyDucking,
    onRemotePresence: handleNearbyPresence,
    onPairingComplete: completeNearbyDuckingPairing,
    onPairingEvent: logNearbyDuckingPairingEvent,
    logger: (message) => {
      console.log(message)
    }
  })
  await nearbyDucking.start()
  console.log(`[dictray] Nearby ducking enabled on UDP port ${config.port}.`)
  await restartSharedInference()
}

async function applyRuntimeConfig(nextConfig, { loadPersistentState = false } = {}) {
  runtimeConfig = nextConfig
  applyStatePaths(runtimeConfig)

  if (loadPersistentState) {
    await loadDailyCharacterStats()
    await loadOutputHistory()
  }

  const rewritePreferences = await readSharedRewritePreferences()
  runtimeConfig.rewrite.provider = normalizeRewriteProviderId(rewritePreferences.provider || runtimeConfig.rewrite.provider)
  currentRewriteThink = normalizeRewriteThink(rewritePreferences.think || runtimeConfig.rewrite.ollama.think || 'off')
  currentRewriteTemperature = normalizeRewriteTemperature(rewritePreferences.temperature ?? runtimeConfig.rewrite.ollama.temperature ?? 0.1)
  currentRewriteModel = String(rewritePreferences.model || runtimeConfig.rewrite.ollama.model || '').trim()
  runtimeConfig.rewrite.ollama.model = currentRewriteModel
  runtimeConfig.rewrite.ollama.think = currentRewriteThink
  runtimeConfig.rewrite.ollama.temperature = currentRewriteTemperature
  runtimeConfig.ollama.model = currentRewriteModel
  runtimeConfig.ollama.think = currentRewriteThink
  runtimeConfig.ollama.temperature = currentRewriteTemperature
  await loadOnboardingState()
  if (!hotkeyManagedByEnv()) {
    trayHotkey = normalizeTrayHotkey(onboardingState?.choices?.pushToTalkHotkey || trayHotkey)
  }
  if (loadPersistentState) {
    await loadTraySettings()
  }

  await replaceSpeechProvider(runtimeConfig.stt)
  await applySharedSpeechPreferencesOnStartup().catch(() => null)
  rewriteProvider = createRewriteProvider(runtimeConfig.rewrite)
  await ensureCaptureBackend()
  void appendDiagnosticsLog('runtime-config', {
    captureBackend: runtimeConfig?.capture?.backend,
    sttProvider: runtimeConfig?.stt?.provider,
    pythonBin: runtimeConfig?.stt?.local?.pythonBin,
    daemonScript: runtimeConfig?.stt?.local?.daemonScript,
    transcribeScript: runtimeConfig?.stt?.local?.transcribeScript,
    model: runtimeConfig?.stt?.local?.model,
    modelDir: runtimeConfig?.stt?.local?.modelDir,
    bundledRuntimeDir: process.env.DICTATION_TRAY_BUNDLED_RUNTIME_DIR || '',
    stateDir
  })
}

async function reloadRuntimeConfig() {
  if (runtimeReloadInFlight) {
    return runtimeReloadInFlight
  }

  runtimeReloadInFlight = (async () => {
    await applyRuntimeConfig(await loadConfig(), { loadPersistentState: false })
    await restartNearbyDucking()
    sttReadyForDictation = false
    sttReadyNotificationAttached = false
    clearSttKeepWarmTimer()
    startSttKeepWarmTimer()
    return runtimeConfig
  })().finally(() => {
    runtimeReloadInFlight = null
  })

  return runtimeReloadInFlight
}

async function bootstrap() {
  if (app.isPackaged && !String(process.env.DICTATION_TRAY_STATE_DIR || '').trim()) {
    process.env.DICTATION_TRAY_STATE_DIR = path.join(app.getPath('userData'), 'state')
  }
  if (app.isPackaged && !String(process.env.DICTATION_TRAY_STT_PROVIDER || '').trim() && resolveBundledSttConfig()) {
    process.env.DICTATION_TRAY_STT_PROVIDER = 'local'
  }
  await applyRuntimeConfig(await loadConfig(), { loadPersistentState: true })
  systemVolume = new SystemVolumeBridge()
  const systemVolumeDucking = new VolumeDuckCoordinator({
    bridge: systemVolume,
    baselinePath: stateDir ? path.join(stateDir, 'volume-duck.json') : '',
    logger: (message) => console.log(message)
  })
  if (['win32', 'linux', 'darwin'].includes(process.platform)) {
    // Also on Windows, where ducking is now per app: repairs a system volume
    // left ducked by an older version.
    void systemVolumeDucking.recoverAfterCrash().catch(() => null)
  }
  // Windows and macOS duck the other apps, not the system volume, so our own
  // earcons keep their full level. The system volume stays the fallback.
  const appDuckingHelper = process.platform === 'win32'
    ? SYSTEM_VOLUME_HELPER
    : process.platform === 'darwin' && existsSync(MACOS_APP_DUCKING_HELPER)
      ? MACOS_APP_DUCKING_HELPER
      : ''
  volumeDucking = appDuckingHelper
    ? new AppDuckCoordinator({
      bridge: new AppDuckingHelperBridge({
        helperPath: appDuckingHelper,
        recordPath: process.platform === 'win32' && stateDir ? path.join(stateDir, 'app-duck.json') : '',
        logger: (message) => console.log(message)
      }),
      fallback: systemVolumeDucking,
      videos: process.platform === 'darwin'
        ? new MacosVideoPauser({ windowTitles: macosWindowTitles, logger: (message) => console.log(message) })
        : null,
      logger: (message) => console.log(message)
    })
    : systemVolumeDucking
  if (volumeDucking !== systemVolumeDucking) {
    void volumeDucking.recoverAfterCrash().catch(() => null)
  }
  await restartNearbyDucking()
  uiAutomation = new UiAutomationBridge()
  earconPlayer = createEarconPlayer({
    logger: (message) => {
      console.log(message)
    }
  })
  void earconPlayer.prepare().catch((error) => {
    console.error('[dictray] Failed to warm earcons:', error?.message || error)
  })
}

async function setupLinuxProductIntegration() {
  if (process.platform !== 'linux') {
    return
  }

  const rootDir = path.resolve(__dirname, '..')
  const resourcesDir = runtimeResourcesDir()
  const useLinuxHeadlessLauncher = linuxHeadlessLauncherEnabled()
  const packagedHeadlessPaths = packagedLinuxHeadlessLauncherPaths()
  if (useLinuxHeadlessLauncher && app.isPackaged && !packagedHeadlessPaths.available) {
    throw new Error('Packaged Linux headless runtime is incomplete. Rebuild the Linux package bundle.')
  }

  const launcherMainEntryPath = useLinuxHeadlessLauncher
    ? app.isPackaged
      ? packagedHeadlessPaths.mainEntryPath
      : path.join(rootDir, 'tray', 'main.mjs')
    : ''
  const launcherExecPath = useLinuxHeadlessLauncher
    ? app.isPackaged
      ? packagedHeadlessPaths.nodeExec
      : resolveLinuxHeadlessLauncherExecPath()
    : process.execPath
  const launcherEnv = useLinuxHeadlessLauncher
    ? {
        DICTATION_TRAY_LINUX_HEADLESS: '1',
        ...(app.isPackaged ? { DICTATION_TRAY_PACKAGED: '1' } : {}),
        ...(resourcesDir ? { DICTATION_TRAY_RESOURCES_DIR: resourcesDir } : {}),
        ...(app.isPackaged && packagedHeadlessPaths.nodeLibDir
          ? {
              LD_LIBRARY_PATH: packagedHeadlessPaths.nodeLibDir
            }
          : {})
      }
    : {}
  const launcher = buildLinuxLauncherManifest({
    packaged: app.isPackaged,
    rootDir,
    execPath: launcherExecPath,
    appImagePath: '',
    mainEntryPath: launcherMainEntryPath,
    env: launcherEnv
  })

  await ensureLinuxProductSetup({
    packaged: app.isPackaged,
    appVersion: app.getVersion(),
    rootDir,
    resourcesPath: resourcesDir,
    launcher,
    sessionIsGnome: isGnomeSession(),
    logger: (message) => {
      console.log(`[dictray] ${message}`)
    }
  })
}

async function performQuitCleanup() {
  if (quitCleanupPromise) {
    return quitCleanupPromise
  }

  if (refreshTimer) {
    clearInterval(refreshTimer)
    refreshTimer = null
  }
  stopGnomePanelBridge()
  stopLinuxNativeUiBridge()
  stopMacosMenuBarBridge()
  stopWindowsTrayBridge()
  clearSttKeepWarmTimer()
  stopHotkeyBridge()
  globalShortcut.unregisterAll()

  quitCleanupPromise = (async () => {
    await finishCallNotesForQuit()
    const server = controlServer
    controlServer = null
    await server?.close?.().catch((error) => {
      console.error('[dictray] Failed to close the control pipe during quit:', error?.message || error)
    })
    await captureBridge?.dispose?.().catch((error) => {
      console.error('[dictray] Failed to dispose capture bridge during quit:', error?.message || error)
    })
    await speech?.dispose?.().catch((error) => {
      console.error('[dictray] Failed to dispose speech runtime during quit:', error?.message || error)
    })
    accessibilityOnboarding?.kill()
    await stopSharedInference().catch(() => null)
    await nearbyDucking?.dispose?.().catch((error) => {
      console.error('[dictray] Failed to dispose nearby ducking during quit:', error?.message || error)
    })
    nearbyDucking = null

    // Makes a still-pending delayed duck (Windows, 260 ms) a no-op.
    volumeDuckSessionId += 1
    clearNearbyRemoteRestoreTimer()
    await volumeDucking?.releaseAll().catch(() => null)
    await volumeDucking?.dispose?.().catch(() => null)
  })().finally(() => {
    quitCleanupComplete = true
    quitCleanupPromise = null
  })

  return quitCleanupPromise
}

app.on('before-quit', (event) => {
  isQuitting = true
  if (quitCleanupComplete) {
    return
  }

  event.preventDefault()
  void performQuitCleanup().finally(() => {
    app.quit()
  })
})

if (!shouldExitEarly) {
  app.whenReady().then(async () => {
    installPermissionHandlers()
    await bootstrap()
    await setupLinuxProductIntegration().catch((error) => {
      console.error('[dictray] Linux product setup failed:', error?.message || error)
    })
    await refreshWindowsAutostartState().catch(() => {})
    // Deferred so a slow or unreachable network cannot hold up startup.
    setTimeout(() => {
      void runUpdateCheck().catch(() => {})
    }, UPDATE_CHECK_STARTUP_DELAY_MS)
    await initGnomePanelBridge().catch(() => {})
    await initLinuxNativeUiBridge().catch(() => {})
    await initMacosMenuBarBridge().catch((error) => {
      console.error('[dictray] macOS menu bar setup failed:', error?.message || error)
    })
    await initWindowsTrayBridge().catch((error) => {
      console.error('[dictray] Windows tray setup failed:', error?.message || error)
      void appendDiagnosticsLog('windows-tray-error', {
        stage: 'init',
        error: String(error?.message || error)
      })
    })
    await createTray()
    await ensureVoiceWindow()
    await maybeShowOnboarding()
    await startControlPipe()
    await scheduleSttWarmup({ notifyReady: true }).catch(() => null)
    await refreshRuntimeState(false)
    await registerHotkey()
    void maybeAskSpokenLanguages()

    refreshTimer = setInterval(() => {
      if (shouldSkipBackgroundRuntimeRefresh()) {
        return
      }
      void refreshRuntimeState(false)
    }, 15000)
    startSttKeepWarmTimer()

    if (rewriteEnabled) {
      void warmSelectedModel().catch(() => {})
    }
  }).catch(async (error) => {
    // A packaged Windows build has no visible console: the log is the only
    // trace a failed start leaves.
    console.error('[dictray] Failed to start:', error)
    await appendDiagnosticsLog('startup-error', {
      error: String(error?.stack || error?.message || error)
    })
    app.quit()
  })
}
