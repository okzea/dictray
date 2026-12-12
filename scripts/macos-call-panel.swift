// Floating panel for call plugin cards. DicTray writes the panel state as JSON
// lines on stdin; clicks go back as JSON lines on stdout. The window floats
// over other apps without taking focus and is left out of screen sharing and
// recordings, so the other side of a call never sees it.
import AppKit
import Foundation

struct CardSource: Decodable {
  let label: String?
  let url: String?
  let path: String?
}

struct CardAction: Decodable {
  let id: String
  let label: String?
}

struct Card: Decodable {
  let key: String
  let plugin: String?
  let title: String?
  let body: String?
  let sources: [CardSource]?
  let actions: [CardAction]?
  let pending: Bool?
}

struct PluginStatus: Decodable {
  let plugin: String
  let text: String
}

struct PanelState: Decodable {
  let type: String?
  let callActive: Bool?
  let cards: [Card]?
  let statuses: [PluginStatus]?
}

func emit(_ event: [String: String]) {
  guard let data = try? JSONSerialization.data(withJSONObject: event),
        let line = String(data: data, encoding: .utf8)
  else {
    return
  }
  print(line)
  fflush(stdout)
}

final class ClosureButton: NSButton {
  var handler: (() -> Void)?

  convenience init(title: String, handler: @escaping () -> Void) {
    self.init(frame: .zero)
    self.title = title
    self.handler = handler
    target = self
    action = #selector(run)
  }

  @objc private func run() {
    handler?()
  }
}

final class FlippedView: NSView {
  override var isFlipped: Bool { true }
}

// Bold, italic, inline code and plain text from a small Markdown subset.
// Lines are kept as they are, so "- item" lists read as lists.
func renderMarkdown(_ text: String, size: CGFloat) -> NSAttributedString {
  let base = NSFont.systemFont(ofSize: size)
  let output = NSMutableAttributedString()
  let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
  guard let parsed = try? AttributedString(markdown: text, options: options) else {
    return NSAttributedString(string: text, attributes: [.font: base, .foregroundColor: NSColor.labelColor])
  }
  for run in parsed.runs {
    let piece = String(parsed[run.range].characters)
    var font = base
    let intent = run.inlinePresentationIntent ?? []
    if intent.contains(.code) {
      font = NSFont.monospacedSystemFont(ofSize: size - 1, weight: .regular)
    } else if intent.contains(.stronglyEmphasized) {
      font = NSFont.boldSystemFont(ofSize: size)
    } else if intent.contains(.emphasized) {
      font = NSFontManager.shared.convert(base, toHaveTrait: .italicFontMask)
    }
    output.append(NSAttributedString(string: piece, attributes: [.font: font, .foregroundColor: NSColor.labelColor]))
  }
  return output
}

func wrappingLabel(_ attributed: NSAttributedString, width: CGFloat) -> NSTextField {
  let label = NSTextField(labelWithAttributedString: attributed)
  label.lineBreakMode = .byWordWrapping
  label.maximumNumberOfLines = 0
  label.preferredMaxLayoutWidth = width
  label.isSelectable = true
  label.translatesAutoresizingMaskIntoConstraints = false
  return label
}

final class CallPanelController: NSObject, NSApplicationDelegate, NSWindowDelegate {
  private let width: CGFloat = 360
  private let padding: CGFloat = 12
  private var panel: NSPanel!
  private let stack = NSStackView()
  private let documentView = FlippedView()
  private let scrollView = NSScrollView()
  private var placed = false
  private var inputClosed = false

  func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.setActivationPolicy(.accessory)
    panel = NSPanel(
      contentRect: NSRect(x: 0, y: 0, width: width, height: 120),
      styleMask: [.titled, .closable, .utilityWindow, .hudWindow, .nonactivatingPanel],
      backing: .buffered,
      defer: false
    )
    panel.title = "DicTray"
    panel.level = .floating
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    panel.isFloatingPanel = true
    panel.hidesOnDeactivate = false
    panel.becomesKeyOnlyIfNeeded = true
    // Never part of a screen share, a screenshot or a recording. The variable
    // lets a developer screenshot the panel itself.
    if ProcessInfo.processInfo.environment["DICTRAY_CALL_PANEL_CAPTURABLE"] != "1" {
      panel.sharingType = .none
    }
    panel.delegate = self

    stack.orientation = .vertical
    stack.alignment = .leading
    stack.spacing = 8
    stack.edgeInsets = NSEdgeInsets(top: padding, left: padding, bottom: padding, right: padding)
    stack.translatesAutoresizingMaskIntoConstraints = false
    documentView.addSubview(stack)
    documentView.translatesAutoresizingMaskIntoConstraints = false
    scrollView.documentView = documentView
    scrollView.hasVerticalScroller = true
    scrollView.drawsBackground = false
    scrollView.autohidesScrollers = true
    NSLayoutConstraint.activate([
      stack.topAnchor.constraint(equalTo: documentView.topAnchor),
      stack.leadingAnchor.constraint(equalTo: documentView.leadingAnchor),
      stack.trailingAnchor.constraint(equalTo: documentView.trailingAnchor),
      stack.bottomAnchor.constraint(equalTo: documentView.bottomAnchor),
      documentView.widthAnchor.constraint(equalTo: scrollView.contentView.widthAnchor)
    ])
    panel.contentView = scrollView
    readInput()
  }

  // Where the panel was dragged to, kept across calls.
  private let positionKey = "callPanelTopLeft"

  func windowDidMove(_ notification: Notification) {
    guard placed else {
      return
    }
    UserDefaults.standard.set(NSStringFromPoint(NSPoint(x: panel.frame.minX, y: panel.frame.maxY)), forKey: positionKey)
  }

  private func savedTopLeft(within screens: [NSScreen]) -> NSPoint? {
    guard let raw = UserDefaults.standard.string(forKey: positionKey) else {
      return nil
    }
    let point = NSPointFromString(raw)
    // A screen that is gone would leave the panel off-screen.
    let onScreen = screens.contains { $0.visibleFrame.insetBy(dx: -1, dy: -1).contains(point) }
    return onScreen ? point : nil
  }

  func windowWillClose(_ notification: Notification) {
    // Only a close by the user is reported, not the one on quit.
    if !inputClosed {
      emit(["type": "closed"])
    }
    NSApp.terminate(nil)
  }

  private func readInput() {
    Thread.detachNewThread { [weak self] in
      while let line = readLine(strippingNewline: true) {
        guard let data = line.data(using: .utf8),
              let state = try? JSONDecoder().decode(PanelState.self, from: data),
              state.type == "state"
        else {
          continue
        }
        DispatchQueue.main.async {
          self?.render(state)
        }
      }
      // DicTray closed the pipe: it quit or no longer needs the panel.
      DispatchQueue.main.async {
        self?.inputClosed = true
        NSApp.terminate(nil)
      }
    }
  }

  private func render(_ state: PanelState) {
    for view in stack.arrangedSubviews {
      stack.removeArrangedSubview(view)
      view.removeFromSuperview()
    }
    let callActive = state.callActive == true
    let innerWidth = width - padding * 2

    for status in state.statuses ?? [] {
      let text = NSAttributedString(string: "\(status.plugin): \(status.text)", attributes: [
        .font: NSFont.systemFont(ofSize: 11),
        .foregroundColor: NSColor.secondaryLabelColor
      ])
      stack.addArrangedSubview(wrappingLabel(text, width: innerWidth))
    }
    if !callActive {
      let text = NSAttributedString(string: "Call ended", attributes: [
        .font: NSFont.systemFont(ofSize: 11),
        .foregroundColor: NSColor.secondaryLabelColor
      ])
      stack.addArrangedSubview(wrappingLabel(text, width: innerWidth))
    }
    for card in state.cards ?? [] {
      let view = cardView(card, width: innerWidth, callActive: callActive)
      stack.addArrangedSubview(view)
      view.widthAnchor.constraint(equalToConstant: innerWidth).isActive = true
    }
    resizeToFit()
    if !panel.isVisible {
      panel.orderFrontRegardless()
    }
  }

  private func cardView(_ card: Card, width: CGFloat, callActive: Bool) -> NSView {
    let box = NSView()
    box.wantsLayer = true
    box.layer?.cornerRadius = 8
    box.layer?.backgroundColor = NSColor.white.withAlphaComponent(0.07).cgColor
    box.translatesAutoresizingMaskIntoConstraints = false

    let content = NSStackView()
    content.orientation = .vertical
    content.alignment = .leading
    content.spacing = 6
    content.translatesAutoresizingMaskIntoConstraints = false
    box.addSubview(content)
    let inset: CGFloat = 10
    let textWidth = width - inset * 2
    NSLayoutConstraint.activate([
      content.topAnchor.constraint(equalTo: box.topAnchor, constant: inset),
      content.leadingAnchor.constraint(equalTo: box.leadingAnchor, constant: inset),
      content.trailingAnchor.constraint(equalTo: box.trailingAnchor, constant: -inset),
      content.bottomAnchor.constraint(equalTo: box.bottomAnchor, constant: -inset)
    ])

    let header = NSStackView()
    header.orientation = .horizontal
    header.alignment = .firstBaseline
    header.spacing = 6
    let title = (card.title ?? "").isEmpty ? (card.plugin ?? "") : (card.title ?? "")
    let titleLabel = wrappingLabel(NSAttributedString(string: title, attributes: [
      .font: NSFont.boldSystemFont(ofSize: 13),
      .foregroundColor: NSColor.labelColor
    ]), width: textWidth - 24)
    titleLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)
    titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    header.addArrangedSubview(titleLabel)
    // Pushes the dismiss button to the right edge.
    let spacer = NSView()
    spacer.setContentHuggingPriority(.init(1), for: .horizontal)
    header.addArrangedSubview(spacer)
    let dismiss = ClosureButton(title: "✕") {
      emit(["type": "dismiss", "key": card.key])
    }
    dismiss.isBordered = false
    dismiss.font = NSFont.systemFont(ofSize: 11)
    dismiss.contentTintColor = .secondaryLabelColor
    dismiss.toolTip = "Dismiss"
    header.addArrangedSubview(dismiss)
    content.addArrangedSubview(header)
    header.widthAnchor.constraint(equalToConstant: textWidth).isActive = true

    if let body = card.body, !body.isEmpty {
      content.addArrangedSubview(wrappingLabel(renderMarkdown(body, size: 12), width: textWidth))
    }

    for source in card.sources ?? [] {
      guard let target = source.url ?? source.path else {
        continue
      }
      let label = source.label ?? target
      let link = ClosureButton(title: "↗ \(label)") {
        emit(["type": "open", "key": card.key, "url": target])
      }
      link.isBordered = false
      link.font = NSFont.systemFont(ofSize: 11)
      link.contentTintColor = .linkColor
      link.toolTip = target
      link.lineBreakMode = .byTruncatingMiddle
      link.widthAnchor.constraint(lessThanOrEqualToConstant: textWidth).isActive = true
      content.addArrangedSubview(link)
    }

    // Buttons fill rows no wider than the text and wrap to the next row; a
    // label too long for a row on its own is truncated.
    let actions = card.actions ?? []
    var row: NSStackView?
    var rowWidth: CGFloat = 0
    for action in actions {
      let button = ClosureButton(title: action.label ?? action.id) {
        emit(["type": "action", "key": card.key, "action": action.id])
      }
      button.bezelStyle = .rounded
      button.controlSize = .small
      button.font = NSFont.systemFont(ofSize: 11)
      button.lineBreakMode = .byTruncatingTail
      button.toolTip = action.label ?? action.id
      button.isEnabled = callActive && card.pending != true
      let buttonWidth = min(button.fittingSize.width, textWidth)
      button.widthAnchor.constraint(lessThanOrEqualToConstant: textWidth).isActive = true
      if row == nil || rowWidth + 6 + buttonWidth > textWidth {
        let next = NSStackView()
        next.orientation = .horizontal
        next.spacing = 6
        content.addArrangedSubview(next)
        row = next
        rowWidth = buttonWidth
      } else {
        rowWidth += 6 + buttonWidth
      }
      row?.addArrangedSubview(button)
    }
    return box
  }

  // Grows with the cards up to 70% of the screen, keeping the top edge where
  // it is, then scrolls.
  private func resizeToFit() {
    stack.layoutSubtreeIfNeeded()
    let screen = panel.screen ?? NSScreen.main
    let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    let fitting = stack.fittingSize.height
    let contentHeight = min(max(fitting, 60), visible.height * 0.7)
    var frame = panel.frameRect(forContentRect: NSRect(x: 0, y: 0, width: width, height: contentHeight))
    if !placed {
      let topLeft = savedTopLeft(within: NSScreen.screens)
        ?? NSPoint(x: visible.maxX - frame.width - 16, y: visible.maxY - 8)
      frame.origin = NSPoint(x: topLeft.x, y: topLeft.y - frame.height)
    } else {
      frame.origin = NSPoint(x: panel.frame.minX, y: panel.frame.maxY - frame.height)
    }
    panel.setFrame(frame, display: true)
    placed = true
  }
}

let app = NSApplication.shared
let controller = CallPanelController()
app.delegate = controller
app.run()
