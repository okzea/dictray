import AppKit
import AVFoundation
import Foundation

struct OverlayBounds: Decodable {
  let x: Double?
  let y: Double?
  let width: Double?
  let height: Double?
}

struct OverlayPayload: Decodable {
  let visible: Bool?
  let phase: String?
  let targetWindow: String?
  let note: String?
  let error: String?
  let inputLevel: Double?
  let bounds: OverlayBounds?
  let quit: Bool?
}

final class OverlayView: NSView {
  var payload = OverlayPayload(visible: false, phase: "idle", targetWindow: "", note: "", error: "", inputLevel: 0, bounds: nil, quit: nil) {
    didSet {
      if !isListening {
        resetWave()
      }
      needsDisplay = true
    }
  }

  // Waveform: a scrolling history of mic levels drawn as one flat, mirrored
  // white contour, one sample per poll tick. The frame timer runs only while
  // the newest sample slides in, so silence and idle cost nothing extra.
  static let sampleInterval: TimeInterval = 0.08
  private static let waveSamples = 30
  private static let wavePitch: CGFloat = 5
  private static let waveSilence: CGFloat = 0.08
  private static let waveFrameInterval: TimeInterval = 0.04
  private var wave = [CGFloat](repeating: 0, count: OverlayView.waveSamples)
  private var waveHead = 0
  private var waveSampleAt = Date.distantPast
  private var waveTimer: Timer?

  private var isListening: Bool {
    let phase = (payload.phase ?? "idle").trimmingCharacters(in: .whitespacesAndNewlines)
    return payload.visible == true && (payload.error ?? "").isEmpty && (phase == "listening" || phase == "processing")
  }

  private var waveRect: NSRect {
    let width = CGFloat(OverlayView.waveSamples) * OverlayView.wavePitch
    let rect = bounds.insetBy(dx: 1, dy: 1)
    return NSRect(x: bounds.width - 18 - width, y: rect.height - 27 - 14, width: width, height: 28)
  }

  private func resetWave() {
    waveTimer?.invalidate()
    waveTimer = nil
    wave = [CGFloat](repeating: 0, count: OverlayView.waveSamples)
    waveHead = 0
  }

  private var waveProgress: CGFloat {
    CGFloat(min(1, max(0, Date().timeIntervalSince(waveSampleAt) / OverlayView.sampleInterval)))
  }

  func pushWaveSample() {
    guard isListening else {
      return
    }
    let level = CGFloat(min(1, max(0, payload.inputLevel ?? 0)))
    // Perceptual lift: quiet speech should still move the contour.
    let sample = pow(level, 0.7)
    if sample <= OverlayView.waveSilence && !wave.contains(where: { $0 > OverlayView.waveSilence }) {
      // A flat line scrolling into a flat line changes no pixel.
      return
    }
    wave[waveHead] = sample
    waveHead = (waveHead + 1) % OverlayView.waveSamples
    waveSampleAt = Date()
    if waveTimer == nil {
      waveTimer = Timer.scheduledTimer(withTimeInterval: OverlayView.waveFrameInterval, repeats: true) { [weak self] _ in
        self?.stepWave()
      }
    }
    setNeedsDisplay(waveRect)
  }

  private func stepWave() {
    setNeedsDisplay(waveRect)
    // Stop once the newest sample has slid in; the next sample restarts it.
    if waveProgress >= 1 {
      waveTimer?.invalidate()
      waveTimer = nil
    }
  }

  /// One filled, mirrored contour through the level history: a smooth curve
  /// along the top, its mirror along the bottom, both pinned to the hairline
  /// at the ends. Matches the Windows overlay (GDI+ AddCurve, tension 0.5).
  private func drawWave() {
    let rect = waveRect
    let mid = rect.midY
    // Silence reads as a flat hairline; the contour rises from it only with sound.
    NSColor(calibratedWhite: 0.28, alpha: 1).setStroke()
    let rest = NSBezierPath()
    rest.lineWidth = 1
    rest.move(to: NSPoint(x: rect.minX, y: mid))
    rest.line(to: NSPoint(x: rect.maxX, y: mid))
    rest.stroke()
    if !wave.contains(where: { $0 > OverlayView.waveSilence }) {
      return
    }

    // Newest sample enters at the right edge and slides one pitch left per sample.
    let slide = (1 - waveProgress) * OverlayView.wavePitch
    let maxHalf = rect.height / 2 - 2
    let n = OverlayView.waveSamples + 2
    var top = [NSPoint]()
    top.reserveCapacity(n)
    for i in 0..<n {
      // Points run left to right; i = 0 and i = n - 1 are the pinned ends.
      let age = n - 2 - i
      var value: CGFloat = (i == 0 || i == n - 1) ? 0 : wave[(waveHead - 1 - age + OverlayView.waveSamples * 2) % OverlayView.waveSamples]
      if value <= OverlayView.waveSilence {
        value = 0
      }
      let x = rect.maxX - CGFloat(age) * OverlayView.wavePitch + slide
      top.append(NSPoint(x: x, y: mid + value * maxHalf * OverlayView.edgeTaper(x, in: rect)))
    }
    let bottom = top.reversed().map { NSPoint(x: $0.x, y: mid - ($0.y - mid)) }

    let path = NSBezierPath()
    path.move(to: top[0])
    OverlayView.appendSmoothCurve(through: top, to: path)
    OverlayView.appendSmoothCurve(through: bottom, to: path)
    path.close()

    NSGraphicsContext.saveGraphicsState()
    NSBezierPath(rect: rect).addClip()
    NSColor(calibratedWhite: 0.93, alpha: 1).setFill()
    path.fill()
    NSGraphicsContext.restoreGraphicsState()
  }

  /// Amplitude falloff near the edges: the contour narrows into the hairline
  /// over the last 22 pt on the left (old samples leaving) and 6 pt on the
  /// right (new ones entering), instead of being cut by the clip.
  private static func edgeTaper(_ x: CGFloat, in rect: NSRect) -> CGFloat {
    func smooth(_ value: CGFloat) -> CGFloat {
      let t = min(1, max(0, value))
      return t * t * (3 - 2 * t)
    }
    return smooth((x - rect.minX) / 22) * smooth((rect.maxX - x) / 6)
  }

  /// Catmull-Rom through the points as cubic Béziers (the same curve as GDI+
  /// cardinal splines at tension 0.5). The path must already sit at points[0].
  private static func appendSmoothCurve(through points: [NSPoint], to path: NSBezierPath) {
    guard points.count > 1 else {
      return
    }
    path.line(to: points[0])
    for i in 0..<(points.count - 1) {
      let p0 = points[max(0, i - 1)]
      let p1 = points[i]
      let p2 = points[i + 1]
      let p3 = points[min(points.count - 1, i + 2)]
      let c1 = NSPoint(x: p1.x + (p2.x - p0.x) / 6, y: p1.y + (p2.y - p0.y) / 6)
      let c2 = NSPoint(x: p2.x - (p3.x - p1.x) / 6, y: p2.y - (p3.y - p1.y) / 6)
      path.curve(to: p2, controlPoint1: c1, controlPoint2: c2)
    }
  }

  private func phaseTitle() -> String {
    switch (payload.phase ?? "idle").trimmingCharacters(in: .whitespacesAndNewlines) {
    case "processing":
      return "Listening"
    case "listening":
      return "Listening"
    case "transcribing":
      return "Transcribing"
    case "rewriting":
      return "Improving Text"
    case "inserting":
      return "Inserting"
    case "pending_insert":
      return "Waiting To Insert"
    default:
      return payload.error?.isEmpty == false || payload.note?.isEmpty == false ? "DicTray" : "Ready"
    }
  }

  private func detailText() -> String {
    let error = (payload.error ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if !error.isEmpty {
      return compactDetail(error)
    }
    let note = (payload.note ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if !note.isEmpty {
      return compactDetail(note)
    }
    let target = (payload.targetWindow ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if !target.isEmpty {
      return compactDetail(target)
    }
    return "Hold the shortcut and speak."
  }

  private func compactDetail(_ value: String) -> String {
    let text = value.trimmingCharacters(in: .whitespacesAndNewlines)
    let limit = 34
    if text.count <= limit {
      return text
    }
    return String(text.prefix(limit - 1)).trimmingCharacters(in: .whitespacesAndNewlines) + "…"
  }

  override func draw(_ dirtyRect: NSRect) {
    super.draw(dirtyRect)

    let rect = bounds.insetBy(dx: 1, dy: 1)
    let background = NSBezierPath(roundedRect: rect, xRadius: 16, yRadius: 16)
    NSColor(calibratedWhite: 0.06, alpha: 0.88).setFill()
    background.fill()
    NSColor(calibratedWhite: 1.0, alpha: 0.12).setStroke()
    background.lineWidth = 1
    background.stroke()

    let phase = (payload.phase ?? "idle").trimmingCharacters(in: .whitespacesAndNewlines)
    let accent: NSColor = {
      if !(payload.error ?? "").isEmpty {
        return .systemRed
      }
      if phase == "listening" {
        return .systemGreen
      }
      if phase == "inserting" || phase == "rewriting" || phase == "transcribing" {
        return .systemBlue
      }
      return .systemTeal
    }()

    let dot = NSBezierPath(ovalIn: NSRect(x: 18, y: rect.height - 33, width: 12, height: 12))
    accent.setFill()
    dot.fill()

    let titleAttributes: [NSAttributedString.Key: Any] = [
      .font: NSFont.boldSystemFont(ofSize: 15),
      .foregroundColor: NSColor.white
    ]
    let detailAttributes: [NSAttributedString.Key: Any] = [
      .font: NSFont.systemFont(ofSize: 12),
      .foregroundColor: NSColor(calibratedWhite: 1, alpha: 0.74)
    ]

    let listening = isListening
    let titleWidth = listening ? waveRect.minX - 46 : rect.width - 56
    NSString(string: phaseTitle()).draw(in: NSRect(x: 38, y: rect.height - 37, width: titleWidth, height: 20), withAttributes: titleAttributes)
    if listening {
      drawWave()
    }
    NSString(string: detailText()).draw(in: NSRect(x: 18, y: 10, width: rect.width - 36, height: 26), withAttributes: detailAttributes)
  }
}

final class EarconCuePlayer {
  private var players: [String: AVAudioPlayer] = [:]
  private var lastPlayedAt: [String: Date] = [:]

  init() {
    preload("listen")
    preload("submit")
  }

  private func assetURL(named name: String) -> URL? {
    let executablePath = (CommandLine.arguments.first ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let executableURL = executablePath.isEmpty
      ? (Bundle.main.executableURL ?? URL(fileURLWithPath: "macos-voice-overlay").standardizedFileURL)
      : URL(fileURLWithPath: executablePath).standardizedFileURL
    let appCoreURL = executableURL.deletingLastPathComponent().deletingLastPathComponent()
    let url = appCoreURL
      .appendingPathComponent("assets")
      .appendingPathComponent("earcons")
      .appendingPathComponent("\(name).mp3")
    return FileManager.default.fileExists(atPath: url.path) ? url : nil
  }

  private func preload(_ name: String) {
    guard let url = assetURL(named: name) else {
      return
    }

    do {
      let player = try AVAudioPlayer(contentsOf: url)
      player.volume = 1.0
      player.prepareToPlay()
      players[name] = player
    } catch {
      fputs("[dictray] Failed to preload \(name) earcon: \(error.localizedDescription)\n", stderr)
    }
  }

  func play(_ name: String) {
    let now = Date()
    if let previous = lastPlayedAt[name], now.timeIntervalSince(previous) < 0.12 {
      return
    }
    guard let player = players[name] else {
      return
    }

    lastPlayedAt[name] = now
    player.stop()
    player.currentTime = 0
    player.prepareToPlay()
    player.play()
  }
}

final class OverlayController: NSObject, NSApplicationDelegate {
  private let statePath: String
  private let overlayView = OverlayView(frame: NSRect(x: 0, y: 0, width: 292, height: 78))
  private let earconCuePlayer = EarconCuePlayer()
  private var window: NSPanel?
  private var timer: Timer?
  private var lastRenderedState = ""
  private var lastCuePhase = "idle"
  private var lastCueVisible = false

  init(statePath: String) {
    self.statePath = statePath
    super.init()
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.setActivationPolicy(.accessory)
    let panel = NSPanel(
      contentRect: NSRect(x: 200, y: 200, width: 292, height: 78),
      styleMask: [.borderless, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    panel.level = .floating
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    panel.backgroundColor = .clear
    panel.isOpaque = false
    panel.hasShadow = true
    panel.ignoresMouseEvents = true
    panel.contentView = overlayView
    panel.orderOut(nil)
    window = panel
    refresh()
    timer = Timer.scheduledTimer(withTimeInterval: OverlayView.sampleInterval, repeats: true) { [weak self] _ in
      self?.refresh()
      self?.overlayView.pushWaveSample()
    }
  }

  func applicationWillTerminate(_ notification: Notification) {
    timer?.invalidate()
  }

  private func appKitFrame(from bounds: OverlayBounds?) -> NSRect {
    let width = max(220, bounds?.width ?? 292)
    let height = max(72, bounds?.height ?? 78)
    let topLeftX = bounds?.x ?? 200
    let topLeftY = bounds?.y ?? 200
    let screen = NSScreen.screens.first { screen in
      let frame = screen.frame
      let convertedY = frame.maxY - topLeftY - height
      return frame.contains(NSPoint(x: topLeftX + 4, y: convertedY + 4))
    } ?? NSScreen.main
    let screenFrame = screen?.frame ?? NSRect(x: 0, y: 0, width: 1920, height: 1080)
    let x = min(max(topLeftX, screenFrame.minX + 12), screenFrame.maxX - width - 12)
    let y = min(max(screenFrame.maxY - topLeftY - height, screenFrame.minY + 12), screenFrame.maxY - height - 12)
    return NSRect(x: x, y: y, width: width, height: height)
  }

  private func normalizedPhase(_ payload: OverlayPayload) -> String {
    return (payload.phase ?? "idle").trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private func syncEarconCue(for payload: OverlayPayload) {
    let visible = payload.visible == true
    let phase = normalizedPhase(payload)
    defer {
      lastCueVisible = visible
      lastCuePhase = phase
    }

    guard visible else {
      return
    }

    if phase == "listening" && (!lastCueVisible || lastCuePhase != "listening") {
      earconCuePlayer.play("listen")
      return
    }

    if ["processing", "transcribing", "rewriting"].contains(phase) && lastCueVisible && lastCuePhase == "listening" {
      earconCuePlayer.play("submit")
    }
  }

  private func refresh() {
    guard let data = FileManager.default.contents(atPath: statePath),
          let raw = String(data: data, encoding: .utf8),
          !raw.isEmpty,
          raw != lastRenderedState
    else {
      return
    }

    lastRenderedState = raw
    guard let payload = try? JSONDecoder().decode(OverlayPayload.self, from: data) else {
      return
    }
    if payload.quit == true {
      NSApp.terminate(nil)
      return
    }

    overlayView.payload = payload
    window?.setFrame(appKitFrame(from: payload.bounds), display: true)
    syncEarconCue(for: payload)
    if payload.visible == true {
      window?.orderFrontRegardless()
    } else {
      window?.orderOut(nil)
    }
  }
}

if CommandLine.arguments.contains("--self-test") {
  print("{\"ok\":true,\"script\":\"macos-voice-overlay\"}")
  exit(0)
}

let statePath = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : ""
if statePath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
  fputs("Usage: macos-voice-overlay <state-path>\n", stderr)
  exit(1)
}

let controller = OverlayController(statePath: statePath)
NSApplication.shared.delegate = controller
NSApplication.shared.run()
