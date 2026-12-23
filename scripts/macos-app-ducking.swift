// macos-app-ducking: lowers every other app's audio while DicTray listens,
// without touching the system volume, so DicTray's own earcons (afplay
// children) stay at full level. Core Audio process tap, macOS 14.2+.
//
// How: a stereo tap of every audio process outside DicTray's process tree,
// with muteBehavior .mutedWhenTapped, so the tapped apps go silent on the
// device while the tap is read. A private aggregate device on the default output
// reads the tap and plays it back multiplied by the duck gain. Restoring
// fades back to 1.0, then destroys the aggregate and the tap, and the apps
// play natively again. The tap belongs to this process: if it dies, Core
// Audio drops the tap and the apps are unmuted.
//
// The tap lists the processes to duck, fixed when the duck starts, rather
// than excluding DicTray: Core Audio refuses to change a tap's process list
// once created (kAudioTapPropertyDescription answers '!hog'), so an earcon's
// fresh afplay, which appears mid-duck, would be ducked by an exclusion tap.
// The other side of it: an app that first opens audio during a duck plays at
// full level until the next duck.
//
// Needs the "System Audio Recording Only" permission of the responsible app
// (NSAudioCaptureUsageDescription). Without it the tap delivers silence; the
// helper detects that and restores instead of muting everything.
//
// Usage: macos-app-ducking duck-apps <rootPid>
// stdin, one command per line, each answered by exactly one JSON line:
//   duck <gain>  other apps at <gain> (0..1, linear): {"ok":true,"ducked":N}
//   restore      {"ok":true,"restored":N}
//   stdin EOF    restore and exit 0 (SIGTERM and SIGINT too)
// Errors: {"ok":false,"error":"..."}.

import CoreAudio
import Darwin
import Foundation

let rampDownSeconds = 0.16
let rampUpSeconds = 0.30
// With other apps playing, a tap that stays this long at exactly zero means
// the System Audio Recording permission is missing.
let permissionProbeSeconds = 0.5

func reply(_ payload: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: payload),
        let line = String(data: data, encoding: .utf8) else { return }
  FileHandle.standardOutput.write((line + "\n").data(using: .utf8)!)
}

func log(_ message: String) {
  FileHandle.standardError.write("[app-ducking] \(message)\n".data(using: .utf8)!)
}

struct DuckError: Error {
  let message: String
  init(_ message: String, status: OSStatus? = nil) {
    self.message = status.map { "\(message) (OSStatus \($0))" } ?? message
  }
}

// MARK: - Core Audio helpers

func address(_ selector: AudioObjectPropertySelector) -> AudioObjectPropertyAddress {
  AudioObjectPropertyAddress(
    mSelector: selector,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain)
}

// Only for plain value types (IDs, ASBD, UInt32); CF objects need Unmanaged.
func getProperty<T>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ initial: T) -> (OSStatus, T) {
  var addr = address(selector)
  var value = initial
  var size = UInt32(MemoryLayout<T>.size)
  let status = withUnsafeMutablePointer(to: &value) {
    AudioObjectGetPropertyData(object, &addr, 0, nil, &size, $0)
  }
  return (status, value)
}

func defaultOutputDevice() throws -> (AudioObjectID, String) {
  let (status, deviceID) = getProperty(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDefaultOutputDevice, AudioObjectID(0))
  if status != noErr || deviceID == 0 { throw DuckError("No default output device", status: status) }
  var addr = address(kAudioDevicePropertyDeviceUID)
  var uid: Unmanaged<CFString>?
  var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
  let uidStatus = AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, &uid)
  guard uidStatus == noErr, let uid else { throw DuckError("Cannot read output device UID", status: uidStatus) }
  return (deviceID, uid.takeRetainedValue() as String)
}

func audioProcessObjects() -> [AudioObjectID] {
  var addr = address(kAudioHardwarePropertyProcessObjectList)
  var size: UInt32 = 0
  let system = AudioObjectID(kAudioObjectSystemObject)
  guard AudioObjectGetPropertyDataSize(system, &addr, 0, nil, &size) == noErr, size > 0 else { return [] }
  var objects = [AudioObjectID](repeating: 0, count: Int(size) / MemoryLayout<AudioObjectID>.size)
  guard AudioObjectGetPropertyData(system, &addr, 0, nil, &size, &objects) == noErr else { return [] }
  return objects
}

func processPID(_ object: AudioObjectID) -> pid_t {
  getProperty(object, kAudioProcessPropertyPID, pid_t(-1)).1
}

func processIsPlaying(_ object: AudioObjectID) -> Bool {
  getProperty(object, kAudioProcessPropertyIsRunningOutput, UInt32(0)).1 != 0
}

// rootPid and every process below it, read from the kernel process table.
func processTree(root: pid_t) -> Set<pid_t> {
  var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_ALL, 0]
  var size = 0
  guard sysctl(&mib, UInt32(mib.count), nil, &size, nil, 0) == 0, size > 0 else { return [root] }
  // The table can grow between the two calls.
  size += size / 8
  var procs = [kinfo_proc](repeating: kinfo_proc(), count: size / MemoryLayout<kinfo_proc>.stride)
  guard sysctl(&mib, UInt32(mib.count), &procs, &size, nil, 0) == 0 else { return [root] }
  let count = size / MemoryLayout<kinfo_proc>.stride
  var children: [pid_t: [pid_t]] = [:]
  for proc in procs.prefix(count) {
    children[proc.kp_eproc.e_ppid, default: []].append(proc.kp_proc.p_pid)
  }
  var tree: Set<pid_t> = [root]
  var queue = [root]
  while let pid = queue.popLast() {
    for child in children[pid] ?? [] where !tree.contains(child) {
      tree.insert(child)
      queue.append(child)
    }
  }
  return tree
}

// MARK: - Ducker

@available(macOS 14.2, *)
final class Ducker {
  private let rootPid: pid_t
  // Commands and Core Audio listeners all run here, so the state below has
  // one writer. The IO thread only reads targetGain and writes its telemetry.
  let control = DispatchQueue(label: "dictray.app-ducking.control")

  private var tapID = AudioObjectID(0)
  private var tapDescription: CATapDescription?
  private var aggregateID = AudioObjectID(0)
  private var procID: AudioDeviceIOProcID?
  private var outputUID = ""
  // The processes the tap ducks, fixed when the duck starts.
  private var included: [AudioObjectID] = []
  private var listenersInstalled = false
  private var watchdog: DispatchSourceTimer?
  private var silentSince: Date?
  // The tap has delivered sound during this duck, so the permission is there
  // and any later silence is real: a paused video keeps its output open.
  private var heard = false
  private var lastCallbacks = 0

  // Shared with the IO thread; aligned 32-bit loads and stores are atomic on
  // the platforms this runs on.
  private var targetGain: Float = 1
  private var currentGain: Float = 1
  private var rampStepDown: Float = 0
  private var rampStepUp: Float = 0
  private var peakInput: Float = 0
  private var callbacks = 0

  init(rootPid: pid_t) {
    self.rootPid = rootPid
  }

  var active: Bool { tapID != 0 }

  func duck(_ gain: Float) throws -> Int {
    let gain = max(0, min(1, gain))
    if !active {
      try start()
      guard active else { return 0 }
      targetGain = gain
      try probePermission()
      startWatchdog()
    } else {
      targetGain = gain
    }
    return duckedCount()
  }

  func restore() -> Int {
    guard active else { return 0 }
    let count = duckedCount()
    targetGain = 1
    // Let the fade up finish before the apps go back to playing natively.
    Thread.sleep(forTimeInterval: rampUpSeconds + 0.05)
    teardown()
    return count
  }

  // Apps that play through the tap right now.
  private func duckedCount() -> Int {
    included.filter(processIsPlaying).count
  }

  // Every audio process outside DicTray's tree and this helper.
  private func otherProcessObjects() -> [AudioObjectID] {
    var tree = processTree(root: rootPid)
    tree.insert(getpid())
    return audioProcessObjects().filter { !tree.contains(processPID($0)) }
  }

  private func start() throws {
    heard = false
    included = otherProcessObjects()
    // No other process has opened audio: nothing to duck, no tap.
    if included.isEmpty { return }
    log("ducking pids \(included.map(processPID).sorted())")
    let description = CATapDescription(stereoMixdownOfProcesses: included)
    description.uuid = UUID()
    description.isPrivate = true
    description.muteBehavior = .mutedWhenTapped
    description.name = "DicTray ducking"

    let status = AudioHardwareCreateProcessTap(description, &tapID)
    if status != noErr {
      tapID = 0
      throw DuckError("Cannot create the process tap", status: status)
    }
    tapDescription = description

    let (formatStatus, format) = getProperty(tapID, kAudioTapPropertyFormat, AudioStreamBasicDescription())
    if formatStatus != noErr || format.mFormatFlags & kAudioFormatFlagIsFloat == 0 || format.mBitsPerChannel != 32 {
      teardown()
      throw DuckError("Unexpected tap format", status: formatStatus)
    }
    let rate = Float(format.mSampleRate > 0 ? format.mSampleRate : 48000)
    rampStepDown = 1 / (rate * Float(rampDownSeconds))
    rampStepUp = 1 / (rate * Float(rampUpSeconds))
    currentGain = 1
    targetGain = 1

    do {
      try startAggregate(tapFormat: format)
    } catch {
      teardown()
      throw error
    }
    installListeners()
  }

  private func startAggregate(tapFormat: AudioStreamBasicDescription) throws {
    guard let tapDescription else { throw DuckError("No tap") }
    let (_, uid) = try defaultOutputDevice()
    outputUID = uid
    let aggregate: [String: Any] = [
      kAudioAggregateDeviceNameKey: "DicTray Ducking",
      kAudioAggregateDeviceUIDKey: "com.okzea.dictray.app-ducking.\(UUID().uuidString)",
      kAudioAggregateDeviceMainSubDeviceKey: uid,
      kAudioAggregateDeviceIsPrivateKey: true,
      kAudioAggregateDeviceIsStackedKey: false,
      kAudioAggregateDeviceTapAutoStartKey: true,
      kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: uid]],
      kAudioAggregateDeviceTapListKey: [[
        kAudioSubTapDriftCompensationKey: true,
        kAudioSubTapUIDKey: tapDescription.uuid.uuidString
      ]]
    ]
    var status = AudioHardwareCreateAggregateDevice(aggregate as CFDictionary, &aggregateID)
    if status != noErr {
      aggregateID = 0
      throw DuckError("Cannot create the aggregate device", status: status)
    }

    let tapChannels = Int(tapFormat.mChannelsPerFrame)
    let tapNonInterleaved = tapFormat.mFormatFlags & kAudioFormatFlagIsNonInterleaved != 0
    let tapBufferCount = tapNonInterleaved ? tapChannels : 1

    status = AudioDeviceCreateIOProcIDWithBlock(&procID, aggregateID, nil) { [unowned self] _, inData, _, outData, _ in
      self.render(inData, outData, tapChannels: tapChannels, tapBufferCount: tapBufferCount)
    }
    if status != noErr { throw DuckError("Cannot create the IO proc", status: status) }
    status = AudioDeviceStart(aggregateID, procID)
    if status != noErr { throw DuckError("Cannot start the aggregate device", status: status) }
  }

  // IO thread: tap input -> output, times a gain that ramps toward targetGain.
  private func render(_ inData: UnsafePointer<AudioBufferList>, _ outData: UnsafeMutablePointer<AudioBufferList>,
                      tapChannels: Int, tapBufferCount: Int) {
    callbacks &+= 1
    let outputs = UnsafeMutableAudioBufferListPointer(outData)
    let allInputs = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inData))

    // Silence first, so any channel left unwritten plays nothing.
    for buffer in outputs {
      if let data = buffer.mData { memset(data, 0, Int(buffer.mDataByteSize)) }
    }
    // A duplex output device adds its own input streams ahead of the tap's.
    guard allInputs.count >= tapBufferCount, tapChannels > 0 else { return }
    let inputs = Array(allInputs[(allInputs.count - tapBufferCount)...])
    guard let firstIn = inputs.first, firstIn.mData != nil else { return }
    let inStride = Int(firstIn.mNumberChannels)
    let frames = Int(firstIn.mDataByteSize) / (MemoryLayout<Float>.size * max(inStride, 1))

    // (buffer, channel within it, stride) for every output channel, in order.
    var outChannels: [(UnsafeMutablePointer<Float>, Int, Int, Int)] = []
    for buffer in outputs {
      guard let data = buffer.mData else { continue }
      let stride = Int(buffer.mNumberChannels)
      let bufferFrames = Int(buffer.mDataByteSize) / (MemoryLayout<Float>.size * max(stride, 1))
      for c in 0..<stride {
        outChannels.append((data.assumingMemoryBound(to: Float.self), c, stride, bufferFrames))
      }
    }
    if outChannels.isEmpty { return }

    func inputSample(_ channel: Int, _ frame: Int) -> Float {
      if tapBufferCount == 1 {
        let samples = firstIn.mData!.assumingMemoryBound(to: Float.self)
        return samples[frame * inStride + min(channel, inStride - 1)]
      }
      let buffer = inputs[min(channel, inputs.count - 1)]
      guard let data = buffer.mData else { return 0 }
      return data.assumingMemoryBound(to: Float.self)[frame]
    }

    let target = targetGain
    var gain = currentGain
    var peak = peakInput
    let mono = outChannels.count == 1
    for frame in 0..<frames {
      if gain > target { gain = max(target, gain - rampStepDown) }
      else if gain < target { gain = min(target, gain + rampStepUp) }
      if mono {
        let (data, c, stride, bufferFrames) = outChannels[0]
        guard frame < bufferFrames else { continue }
        var sum: Float = 0
        for ch in 0..<tapChannels { sum += inputSample(ch, frame) }
        let sample = sum / Float(tapChannels)
        peak = max(peak, abs(sample))
        data[frame * stride + c] = sample * gain
      } else {
        // Tap channel n to output channel n; extra output channels stay silent.
        for (index, out) in outChannels.prefix(tapChannels).enumerated() {
          let (data, c, stride, bufferFrames) = out
          guard frame < bufferFrames else { continue }
          let sample = inputSample(index, frame)
          peak = max(peak, abs(sample))
          data[frame * stride + c] = sample * gain
        }
      }
    }
    currentGain = gain
    peakInput = peak
  }

  // Without the permission the tap reads zeros while apps play, and with
  // .mutedWhenTapped that would silence them instead of ducking them. Checked
  // when the duck starts (if something already plays) and by the watchdog.
  private func othersPlaying() -> Bool {
    included.contains(where: processIsPlaying)
  }

  private func probePermission() throws {
    peakInput = 0
    guard othersPlaying() else { return }
    let deadline = Date().addingTimeInterval(permissionProbeSeconds)
    while Date() < deadline {
      if peakInput > 0 {
        heard = true
        return
      }
      Thread.sleep(forTimeInterval: 0.05)
    }
    teardown()
    throw DuckError("The tap reads silence while apps play: System Audio Recording permission is probably missing")
  }

  private func startWatchdog() {
    silentSince = nil
    let timer = DispatchSource.makeTimerSource(queue: control)
    timer.schedule(deadline: .now() + 0.25, repeating: 0.25)
    timer.setEventHandler { [weak self] in self?.watchdogTick() }
    timer.resume()
    watchdog = timer
  }

  private func watchdogTick() {
    guard active else { return }
    let stalled = callbacks == lastCallbacks
    lastCallbacks = callbacks
    if peakInput > 0 {
      heard = true
      peakInput = 0
      silentSince = nil
      return
    }
    // A stalled device replays nothing while the tap still mutes the apps, so
    // that counts even after sound was heard.
    guard stalled || !heard, othersPlaying() else {
      silentSince = nil
      return
    }
    let now = Date()
    let since = silentSince ?? now
    silentSince = since
    if now.timeIntervalSince(since) >= permissionProbeSeconds {
      log(stalled
        ? "the output device stopped while apps play; restoring"
        : "the tap reads silence while apps play (System Audio Recording permission?); restoring")
      teardown()
    }
  }

  // The default output changed: rebuild the aggregate on the new device and
  // keep the tap, so the apps stay ducked.
  private func followDefaultOutput() {
    guard active, let (_, uid) = try? defaultOutputDevice(), uid != outputUID else { return }
    stopAggregate()
    let (_, format) = getProperty(tapID, kAudioTapPropertyFormat, AudioStreamBasicDescription())
    do {
      try startAggregate(tapFormat: format)
    } catch let error as DuckError {
      // Better unducked than muted: drop the tap so the apps play natively.
      log("\(error.message); restoring")
      teardown()
    } catch {}
  }

  private func installListeners() {
    guard !listenersInstalled else { return }
    listenersInstalled = true
    let system = AudioObjectID(kAudioObjectSystemObject)
    var output = address(kAudioHardwarePropertyDefaultOutputDevice)
    AudioObjectAddPropertyListenerBlock(system, &output, control) { [weak self] _, _ in
      self?.followDefaultOutput()
    }
  }

  private func stopAggregate() {
    if let procID, aggregateID != 0 {
      AudioDeviceStop(aggregateID, procID)
      AudioDeviceDestroyIOProcID(aggregateID, procID)
    }
    procID = nil
    if aggregateID != 0 { AudioHardwareDestroyAggregateDevice(aggregateID) }
    aggregateID = 0
  }

  func teardown() {
    watchdog?.cancel()
    watchdog = nil
    stopAggregate()
    if tapID != 0 { AudioHardwareDestroyProcessTap(tapID) }
    tapID = 0
    tapDescription = nil
    included = []
    targetGain = 1
    currentGain = 1
  }
}

// MARK: - Main

@available(macOS 14.2, *)
func run(rootPid: pid_t) -> Never {
  let ducker = Ducker(rootPid: rootPid)

  func shutdown() -> Never {
    ducker.control.sync { _ = ducker.restore() }
    exit(0)
  }

  signal(SIGINT, SIG_IGN)
  signal(SIGTERM, SIG_IGN)
  let sigint = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
  let sigterm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
  sigint.setEventHandler { shutdown() }
  sigterm.setEventHandler { shutdown() }
  sigint.resume()
  sigterm.resume()

  DispatchQueue.global().async {
    while let raw = readLine(strippingNewline: true) {
      let parts = raw.split(separator: " ", omittingEmptySubsequences: true)
      guard let command = parts.first else { continue }
      ducker.control.sync {
        switch command {
        case "duck":
          guard parts.count == 2, let gain = Float(parts[1]), gain.isFinite else {
            reply(["ok": false, "error": "Usage: duck <gain between 0 and 1>"])
            return
          }
          do {
            reply(["ok": true, "ducked": try ducker.duck(gain)])
          } catch let error as DuckError {
            reply(["ok": false, "error": error.message])
          } catch {
            reply(["ok": false, "error": "\(error)"])
          }
        case "restore":
          reply(["ok": true, "restored": ducker.restore()])
        default:
          reply(["ok": false, "error": "Unknown command: \(command)"])
        }
      }
    }
    DispatchQueue.main.async { shutdown() }
  }

  dispatchMain()
}

let arguments = CommandLine.arguments
guard arguments.count == 3, arguments[1] == "duck-apps", let rootPid = pid_t(arguments[2]), rootPid > 0 else {
  reply(["ok": false, "error": "Usage: macos-app-ducking duck-apps <rootPid>"])
  exit(2)
}
if #available(macOS 14.2, *) {
  run(rootPid: rootPid)
} else {
  reply(["ok": false, "error": "Per-app ducking needs macOS 14.2 or later."])
  exit(1)
}
