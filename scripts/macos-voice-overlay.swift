import AppKit
import AVFoundation
import QuartzCore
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
  let cancelled: Bool?
}

final class OverlayView: NSView {
  var payload = OverlayPayload(visible: false, phase: "idle", targetWindow: "", note: "", error: "", inputLevel: 0, bounds: nil, quit: nil, cancelled: nil) {
    didSet {
      if !isListening {
        resetWave()
      }
      needsDisplay = true
    }
  }

  // Waveform: a scrolling history of mic levels drawn as one flat, mirrored
  // white contour. Its right end is live: it follows the mic on every poll, and
  // every sampleInterval its value is committed to the history that scrolls
  // left. Silence repaints nothing. One sample per mic level (the capture
  // reports every 50 ms) at a fine pitch, so speech enters as small steps
  // rather than wide bumps; 50 x 3 pt keeps the waveform 150 pt wide and
  // scrolls it at 60 pt/s. The live tip is only 2 pt: a wider flat tip moved as
  // one block.
  static let pollInterval: TimeInterval = 0.08
  static let listeningPollInterval: TimeInterval = 0.033
  private static let sampleInterval: TimeInterval = 0.05
  // The live tip reaches 85% of a new level on the first poll (two polls at 0.65).
  private static let liveEase: CGFloat = 0.85
  private static let waveTip: CGFloat = 2
  // Row layout: horizontal inner padding and the gap before the waveform.
  private static let padX: CGFloat = 24
  private static let textWaveGap: CGFloat = 16
  private static let titleX: CGFloat = OverlayView.padX + 20
  private static let minWidth: CGFloat = 160
  private static let appNameMax = 28
  private static let titleAttributes: [NSAttributedString.Key: Any] = [
    .font: NSFont.boldSystemFont(ofSize: 15),
    .foregroundColor: NSColor.white
  ]

  /// Width that fits the status text without truncating it: padding, dot,
  /// text, and the waveform with its gap while listening.
  func preferredWidth() -> CGFloat {
    let text = NSString(string: statusText())
    var width = OverlayView.titleX + ceil(text.size(withAttributes: OverlayView.titleAttributes).width) + OverlayView.padX
    if isListening {
      width += OverlayView.textWaveGap + CGFloat(OverlayView.waveSamples) * OverlayView.wavePitch
    }
    return max(OverlayView.minWidth, width)
  }
  private static let waveSamples = 50
  private static let wavePitch: CGFloat = 3
  private static let waveSilence: CGFloat = 0.08
  private var wave = [CGFloat](repeating: 0, count: OverlayView.waveSamples)
  private var waveHead = 0
  private var waveSampleAt = Date.distantPast
  private var waveLive: CGFloat = 0

  var isListening: Bool {
    let phase = (payload.phase ?? "idle").trimmingCharacters(in: .whitespacesAndNewlines)
    return payload.visible == true && (payload.error ?? "").isEmpty && (phase == "listening" || phase == "processing")
  }

  private var waveRect: NSRect {
    let width = CGFloat(OverlayView.waveSamples) * OverlayView.wavePitch
    return NSRect(x: bounds.width - OverlayView.padX - width, y: bounds.midY - 14, width: width, height: 28)
  }

  private func resetWave() {
    waveLive = 0
    wave = [CGFloat](repeating: 0, count: OverlayView.waveSamples)
    waveHead = 0
  }

  private var waveProgress: CGFloat {
    CGFloat(min(1, max(0, Date().timeIntervalSince(waveSampleAt) / OverlayView.sampleInterval)))
  }

  private var waveSilent: Bool {
    waveLive <= OverlayView.waveSilence && !wave.contains(where: { $0 > OverlayView.waveSilence })
  }

  func stepWave() {
    guard isListening else {
      return
    }
    let level = CGFloat(min(1, max(0, payload.inputLevel ?? 0)))
    // Perceptual lift: quiet speech should still move the contour.
    let target = pow(level, 0.7)
    if target <= OverlayView.waveSilence && waveSilent {
      // A flat line scrolling into a flat line changes no pixel.
      return
    }
    waveLive += (target - waveLive) * OverlayView.liveEase
    let now = Date()
    let elapsed = now.timeIntervalSince(waveSampleAt)
    if elapsed >= OverlayView.sampleInterval {
      wave[waveHead] = waveLive
      waveHead = (waveHead + 1) % OverlayView.waveSamples
      // Carry the overshoot so the scroll speed stays even; after a pause,
      // start afresh.
      waveSampleAt = elapsed < OverlayView.sampleInterval * 2
        ? waveSampleAt.addingTimeInterval(OverlayView.sampleInterval)
        : now
    }
    setNeedsDisplay(waveRect)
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
    if waveSilent {
      return
    }

    // The live level runs flat from waveTip pt before the right edge to the
    // edge itself, where the box cuts it: no rounding off on the right.
    // Committed samples slide left from it, one pitch per sample.
    let liveX = rect.maxX - OverlayView.waveTip
    let progress = waveProgress
    let maxHalf = rect.height / 2 - 2
    let n = OverlayView.waveSamples + 4
    var top = [NSPoint]()
    top.reserveCapacity(n)
    for i in 0..<n {
      // Points run left to right; only i = 0 is pinned to the hairline.
      let age = n - 4 - i
      var value: CGFloat
      let x: CGFloat
      if i == n - 1 {
        value = waveLive
        x = rect.maxX
      } else if i == n - 2 {
        value = waveLive
        x = liveX + OverlayView.waveTip * 0.65
      } else if i == n - 3 {
        value = waveLive
        x = liveX
      } else {
        value = i == 0 ? 0 : wave[(waveHead - 1 - age + OverlayView.waveSamples * 2) % OverlayView.waveSamples]
        x = liveX - (CGFloat(age) + progress) * OverlayView.wavePitch
      }
      if value <= OverlayView.waveSilence {
        value = 0
      }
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

  /// Amplitude falloff on the left: the contour narrows into the hairline over
  /// the last 22 pt as old samples leave, instead of being cut by the clip. The
  /// right end is the live level, so nothing may flatten it.
  private static func edgeTaper(_ x: CGFloat, in rect: NSRect) -> CGFloat {
    let t = min(1, max(0, (x - rect.minX) / 22))
    return t * t * (3 - 2 * t)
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

  /// The overlay is a single row, so the status line carries everything: an
  /// error or notice when there is one, the target app while inserting.
  private func statusText() -> String {
    let error = (payload.error ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if !error.isEmpty {
      return compactDetail(error)
    }
    let target = (payload.targetWindow ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    switch (payload.phase ?? "idle").trimmingCharacters(in: .whitespacesAndNewlines) {
    case "listening", "processing":
      return "Listening"
    case "transcribing":
      return "Transcribing"
    case "rewriting":
      return "Improving Text"
    case "inserting":
      return target.isEmpty ? "Inserting" : "Inserting to \(compactDetail(target, limit: OverlayView.appNameMax))"
    case "pending_insert":
      // The note says which window to return to; without it the user has no
      // way to know what the overlay is waiting for.
      let note = (payload.note ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      return note.isEmpty ? "Waiting To Insert" : compactDetail(note, limit: 64)
    default:
      let note = (payload.note ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      return note.isEmpty ? "Ready" : compactDetail(note)
    }
  }

  /// Widget text is a label, not a sentence: no full stop at the end, even when
  /// the tray's notice has one ("Dictation was cancelled."). An ellipsis stays.
  private func compactDetail(_ value: String, limit: Int = 48) -> String {
    var text = value.trimmingCharacters(in: .whitespacesAndNewlines)
    if text.hasSuffix(".") && !text.hasSuffix("..") {
      text = String(text.dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if text.count <= limit {
      return text
    }
    return String(text.prefix(limit - 1)).trimmingCharacters(in: .whitespacesAndNewlines) + "…"
  }

  override func draw(_ dirtyRect: NSRect) {
    super.draw(dirtyRect)

    let rect = bounds.insetBy(dx: 1, dy: 1)
    let background = NSBezierPath(roundedRect: rect, xRadius: 14, yRadius: 14)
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

    // Dot, text and the waveform's hairline share the row's centre line.
    let mid = bounds.midY
    let dot = NSBezierPath(ovalIn: NSRect(x: OverlayView.padX, y: mid - 6, width: 12, height: 12))
    accent.setFill()
    dot.fill()

    let paragraph = NSMutableParagraphStyle()
    paragraph.lineBreakMode = .byClipping
    var titleAttributes = OverlayView.titleAttributes
    titleAttributes[.paragraphStyle] = paragraph

    let listening = isListening
    let titleX = OverlayView.titleX
    let title = NSString(string: statusText())
    let titleSize = title.size(withAttributes: titleAttributes)
    let titleWidth = max(ceil(titleSize.width), (listening ? waveRect.minX - OverlayView.textWaveGap : bounds.width - OverlayView.padX) - titleX)
    let titleHeight = ceil(titleSize.height)
    title.draw(in: NSRect(x: titleX, y: mid - titleHeight / 2, width: titleWidth, height: titleHeight), withAttributes: titleAttributes)
    if listening {
      drawWave()
    }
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
  private let overlayView = OverlayView(frame: NSRect(x: 0, y: 0, width: 316, height: 52))
  private let earconCuePlayer = EarconCuePlayer()
  private var window: NSPanel?
  private var timer: Timer?
  private var lastRenderedState = ""
  private var lastCuePhase = "idle"
  private var lastCueVisible = false
  private static let riseOffset: CGFloat = 8
  private var shown = false
  private var restFrame = NSRect.zero
  private var pendingHiddenPayload: OverlayPayload?
  private static let shakeDuration: TimeInterval = 0.38
  private var shakeTimer: Timer?
  private var cancelDismissed = false

  init(statePath: String) {
    self.statePath = statePath
    super.init()
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.setActivationPolicy(.accessory)
    let panel = NSPanel(
      contentRect: NSRect(x: 200, y: 200, width: 316, height: 52),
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
    schedulePoll(every: OverlayView.pollInterval)
  }

  /// While listening the poll also drives the waveform, so it runs at its frame
  /// rate; otherwise it drops back to the slower state poll.
  private func schedulePoll(every interval: TimeInterval) {
    timer?.invalidate()
    timer = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in
      guard let self = self else {
        return
      }
      self.refresh()
      self.overlayView.stepWave()
      let next = self.overlayView.isListening ? OverlayView.listeningPollInterval : OverlayView.pollInterval
      if next != interval {
        self.schedulePoll(every: next)
      }
    }
  }

  func applicationWillTerminate(_ notification: Notification) {
    timer?.invalidate()
  }

  private func appKitFrame(from bounds: OverlayBounds?) -> NSRect {
    let width = max(220, bounds?.width ?? 316)
    let height = max(36, bounds?.height ?? 52)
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

    let anchor = appKitFrame(from: payload.bounds)
    // A cancel shakes the overlay, then fades it out, and keeps it dismissed
    // for the rest of that idle notice; the next turn clears it.
    if payload.visible != true || normalizedPhase(payload) != "idle" {
      cancelDismissed = false
      // Only a new turn stops a cancellation still shaking out, or the end of
      // that shake would hide the overlay the new turn is showing. The hide
      // that follows a cancel must not stop it: the fade waits for the shake.
      if payload.visible == true && normalizedPhase(payload) != "idle" && shakeTimer != nil {
        shakeTimer?.invalidate()
        shakeTimer = nil
        window?.setFrameOrigin(restFrame.origin)
      }
    } else if payload.cancelled == true && !cancelDismissed {
      cancelDismissed = true
      if shown {
        overlayView.payload = payload
        // Keep the width through the shake and the fade (a shrink under the
        // shake hides it); grow only if the notice would not fit.
        let fit = fitted(anchor)
        if fit.width > restFrame.width {
          restFrame = fit
        }
        window?.setFrame(restFrame, display: true)
        startShake()
      }
    }

    if payload.visible == true && !cancelDismissed {
      pendingHiddenPayload = nil
      overlayView.payload = payload
      setPresence(true, rest: fitted(anchor))
    } else if shown {
      if payload.visible == true {
        overlayView.payload = payload
      } else {
        // Keep drawing the last visible state while it fades out; the hidden
        // payload is applied once the window is gone.
        pendingHiddenPayload = payload
      }
      if shakeTimer == nil {
        setPresence(false, rest: restFrame)
      }
    } else {
      overlayView.payload = payload
      restFrame = fitted(anchor)
    }
    syncEarconCue(for: payload)
  }

  /// The tray's bounds are an anchor: the width follows the status text, and
  /// the overlay stays centred on the anchor.
  private func fitted(_ anchor: NSRect) -> NSRect {
    let width = overlayView.preferredWidth()
    return NSRect(x: anchor.midX - width / 2, y: anchor.minY, width: width, height: anchor.height)
  }

  /// Decaying horizontal shake (about 3 slow swings, ±8 pt), then the
  /// fade-out. Its timer runs only for the shake.
  private func startShake() {
    guard let window else {
      return
    }
    let start = Date()
    shakeTimer?.invalidate()
    shakeTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 60, repeats: true) { [weak self] timer in
      guard let self else {
        timer.invalidate()
        return
      }
      let t = Date().timeIntervalSince(start)
      if t >= OverlayController.shakeDuration {
        timer.invalidate()
        self.shakeTimer = nil
        window.setFrameOrigin(self.restFrame.origin)
        // A new turn invalidates this timer, so reaching the end means the
        // cancellation still stands, even if its hide already arrived.
        self.setPresence(false, rest: self.restFrame)
        return
      }
      let decay = 1 - t / OverlayController.shakeDuration
      let dx = 8 * decay * sin(2 * Double.pi * 8 * t)
      window.setFrameOrigin(NSPoint(x: self.restFrame.minX + CGFloat(dx), y: self.restFrame.minY))
    }
  }

  /// Show: fade in while rising into place. Hide: fade out while drifting back
  /// down. AppKit animates the window's alpha and frame from their current
  /// values, so a show arriving mid-hide reverses without a jump, and nothing
  /// runs once a transition settles.
  private func setPresence(_ show: Bool, rest: NSRect) {
    guard let window else {
      return
    }
    let restChanged = rest != restFrame
    restFrame = rest
    if show == shown {
      if show && restChanged && rest.width > window.frame.width {
        // Growing snaps, so the new text never overflows the card for the
        // length of a resize.
        window.setFrame(rest, display: true)
      } else if show && restChanged {
        // Shorter status text: shrink smoothly around the same centre.
        NSAnimationContext.runAnimationGroup { context in
          context.duration = 0.15
          context.timingFunction = CAMediaTimingFunction(name: .easeOut)
          window.animator().setFrame(rest, display: true)
        }
      }
      return
    }
    shown = show
    let lowered = rest.offsetBy(dx: 0, dy: -OverlayController.riseOffset)
    if show && !window.isVisible {
      window.alphaValue = 0
      window.setFrame(lowered, display: false)
      window.orderFrontRegardless()
    } else if show {
      window.orderFrontRegardless()
    }
    NSAnimationContext.runAnimationGroup({ context in
      context.duration = show ? 0.17 : 0.14
      context.timingFunction = CAMediaTimingFunction(name: .easeOut)
      window.animator().alphaValue = show ? 1 : 0
      window.animator().setFrame(show ? rest : lowered, display: true)
    }, completionHandler: { [weak self] in
      guard let self, !self.shown else {
        return
      }
      window.orderOut(nil)
      if let hidden = self.pendingHiddenPayload {
        self.pendingHiddenPayload = nil
        self.overlayView.payload = hidden
      }
    })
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
