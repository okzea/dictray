import Darwin
import Foundation

// Contents/MacOS/dictray: the app's main executable. It stays running as the
// parent of the bundled node runtime instead of exec'ing into it, so macOS
// attributes every privacy permission (Accessibility, Microphone, Local
// Network) to DicTray.app, with its name and icon, rather than to "node".

let executableURL = (Bundle.main.executableURL ?? URL(fileURLWithPath: CommandLine.arguments[0]))
  .resolvingSymlinksInPath()
let contentsURL = executableURL.deletingLastPathComponent().deletingLastPathComponent()
let resourcesPath = contentsURL.appendingPathComponent("Resources").path
let runtimePath = "\(resourcesPath)/runtime"
let nodePath = "\(runtimePath)/node/bin/node"
let ffmpegPath = "\(runtimePath)/ffmpeg/bin/ffmpeg"
let mainScript = "\(runtimePath)/app-core/tray/main.mjs"

var environment = ProcessInfo.processInfo.environment
environment["DICTATION_TRAY_PACKAGED"] = "1"
environment["DICTATION_TRAY_RESOURCES_DIR"] = resourcesPath
environment["DICTATION_TRAY_BUNDLED_RUNTIME_DIR"] = runtimePath
environment["DICTATION_TRAY_FFMPEG_BIN"] = ffmpegPath
environment["DICTATION_TRAY_CAPTURE_FFMPEG_BIN"] = ffmpegPath
environment["STT_FFMPEG_BIN"] = ffmpegPath
environment["PYTHONDONTWRITEBYTECODE"] = "1"
environment["PATH"] = "\(runtimePath)/ffmpeg/bin:\(runtimePath)/node/bin:\(environment["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin")"

let arguments = ["DicTray", mainScript] + CommandLine.arguments.dropFirst()
var argv: [UnsafeMutablePointer<CChar>?] = arguments.map { strdup($0) } + [nil]
var envp: [UnsafeMutablePointer<CChar>?] = environment.map { strdup("\($0.key)=\($0.value)") } + [nil]

var childPid: pid_t = 0
let spawnResult = posix_spawn(&childPid, nodePath, nil, nil, &argv, &envp)
if spawnResult != 0 {
  fputs("DicTray could not start its runtime at \(nodePath): \(String(cString: strerror(spawnResult)))\n", stderr)
  exit(1)
}

// Quit, logout and Ctrl+C reach this process; pass them on to the runtime.
var signalSources: [DispatchSourceSignal] = []
for signalNumber in [SIGTERM, SIGINT, SIGHUP, SIGQUIT] {
  signal(signalNumber, SIG_IGN)
  let source = DispatchSource.makeSignalSource(signal: signalNumber, queue: .main)
  source.setEventHandler {
    kill(childPid, signalNumber)
  }
  source.resume()
  signalSources.append(source)
}

DispatchQueue.global().async {
  var status: Int32 = 0
  while waitpid(childPid, &status, 0) == -1 && errno == EINTR {}
  let termination = status & 0x7f
  let code = termination == 0 ? (status >> 8) & 0xff : 128 + termination
  exit(code)
}

dispatchMain()
