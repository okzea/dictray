// macos-system-audio-tap: records what the Mac plays (the other side of a
// call) to a mono 16-bit WAV, using a Core Audio process tap (macOS 14.2+).
//
// A process tap only needs the "System Audio Recording Only" permission
// (NSAudioCaptureUsageDescription, read from the responsible app's
// Info.plist), not Screen Recording as ScreenCaptureKit does. Without that
// permission macOS delivers silence rather than an error.
//
// The tap only calls back while something plays, so buffers are placed by
// host time and gaps filled with silence: the file follows the wall clock and
// lines up with a microphone track recorded over the same span.
//
// Usage:
//   macos-system-audio-tap --out <file.wav> [--seconds <n>]
//   macos-system-audio-tap --out-dir <dir> --segment-seconds <n> [--prefix <name>]
// The second form rotates <dir>/<prefix>-000000.wav, -000001.wav, ... every
// <n> seconds of audio, so a caller can transcribe a call while it runs.
// Stops on SIGINT, SIGTERM, stdin EOF or after --seconds.
// Emits one JSON object per line on stdout: ready, level, segment, stopped,
// error.

import AVFoundation
import CoreAudio
import Foundation

func emit(_ payload: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: payload),
        let line = String(data: data, encoding: .utf8) else { return }
  FileHandle.standardOutput.write((line + "\n").data(using: .utf8)!)
}

func fail(_ message: String, status: OSStatus? = nil) -> Never {
  var payload: [String: Any] = ["type": "error", "message": message]
  if let status { payload["status"] = Int(status) }
  emit(payload)
  exit(1)
}

// Gaps shorter than this are clock jitter, not silence to fill.
let padToleranceSeconds = 0.05
// RMS under this counts as digital silence.
let silenceRms = 1e-6

// MARK: - Arguments

var outPath = ""
var outDir = ""
var segmentPrefix = "system"
var segmentSeconds: Double = 0
var maxSeconds: Double = 0
var argIndex = 1
let args = CommandLine.arguments
while argIndex < args.count {
  switch args[argIndex] {
  case "--out":
    argIndex += 1
    outPath = argIndex < args.count ? args[argIndex] : ""
  case "--out-dir":
    argIndex += 1
    outDir = argIndex < args.count ? args[argIndex] : ""
  case "--segment-seconds":
    argIndex += 1
    segmentSeconds = argIndex < args.count ? Double(args[argIndex]) ?? 0 : 0
  case "--prefix":
    argIndex += 1
    segmentPrefix = argIndex < args.count ? args[argIndex] : segmentPrefix
  case "--seconds":
    argIndex += 1
    maxSeconds = argIndex < args.count ? Double(args[argIndex]) ?? 0 : 0
  default:
    fail("Unknown argument: \(args[argIndex])")
  }
  argIndex += 1
}
if outPath.isEmpty == outDir.isEmpty { fail("Pass either --out <file.wav> or --out-dir <dir>") }
if !outDir.isEmpty && segmentSeconds <= 0 { fail("--out-dir needs --segment-seconds <n>") }

func segmentPath(_ index: Int) -> String {
  (outDir as NSString).appendingPathComponent(String(format: "%@-%06d.wav", segmentPrefix, index))
}

// MARK: - Streaming WAV writer (header patched on close)

final class WavWriter {
  private let handle: FileHandle
  private let sampleRate: UInt32
  private(set) var dataBytes: UInt32 = 0

  init(path: String, sampleRate: UInt32) throws {
    FileManager.default.createFile(atPath: path, contents: nil)
    guard let handle = FileHandle(forWritingAtPath: path) else {
      throw NSError(domain: "WavWriter", code: 1, userInfo: [NSLocalizedDescriptionKey: "Cannot open \(path)"])
    }
    self.handle = handle
    self.sampleRate = sampleRate
    handle.write(header(dataBytes: 0))
  }

  func append(_ samples: [Int16]) {
    samples.withUnsafeBufferPointer { handle.write(Data(buffer: $0)) }
    dataBytes &+= UInt32(samples.count * 2)
  }

  func close() {
    handle.seek(toFileOffset: 0)
    handle.write(header(dataBytes: dataBytes))
    handle.closeFile()
  }

  private func header(dataBytes: UInt32) -> Data {
    var data = Data()
    func u32(_ v: UInt32) { withUnsafeBytes(of: v.littleEndian) { data.append(contentsOf: $0) } }
    func u16(_ v: UInt16) { withUnsafeBytes(of: v.littleEndian) { data.append(contentsOf: $0) } }
    data.append(contentsOf: Array("RIFF".utf8)); u32(36 + dataBytes)
    data.append(contentsOf: Array("WAVE".utf8))
    data.append(contentsOf: Array("fmt ".utf8)); u32(16); u16(1); u16(1)
    u32(sampleRate); u32(sampleRate * 2); u16(2); u16(16)
    data.append(contentsOf: Array("data".utf8)); u32(dataBytes)
    return data
  }
}

// MARK: - Core Audio helpers

// Only for plain value types (IDs, ASBD); CF objects need Unmanaged.
func getProperty<T>(_ object: AudioObjectID, _ selector: AudioObjectPropertySelector, _ initial: T) -> (OSStatus, T) {
  var address = AudioObjectPropertyAddress(
    mSelector: selector,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain)
  var value = initial
  var size = UInt32(MemoryLayout<T>.size)
  let status = withUnsafeMutablePointer(to: &value) {
    AudioObjectGetPropertyData(object, &address, 0, nil, &size, $0)
  }
  return (status, value)
}

func defaultOutputDeviceUID() -> String {
  let (status, deviceID) = getProperty(AudioObjectID(kAudioObjectSystemObject), kAudioHardwarePropertyDefaultOutputDevice, AudioObjectID(0))
  if status != noErr || deviceID == 0 { fail("No default output device", status: status) }
  var address = AudioObjectPropertyAddress(
    mSelector: kAudioDevicePropertyDeviceUID,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain)
  var uid: Unmanaged<CFString>?
  var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
  let uidStatus = AudioObjectGetPropertyData(deviceID, &address, 0, nil, &size, &uid)
  guard uidStatus == noErr, let uid else { fail("Cannot read output device UID", status: uidStatus) }
  return uid.takeRetainedValue() as String
}

func ownProcessObject() -> AudioObjectID {
  var address = AudioObjectPropertyAddress(
    mSelector: kAudioHardwarePropertyTranslatePIDToProcessObject,
    mScope: kAudioObjectPropertyScopeGlobal,
    mElement: kAudioObjectPropertyElementMain)
  var pid = getpid()
  var object = AudioObjectID(0)
  var size = UInt32(MemoryLayout<AudioObjectID>.size)
  AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address,
                             UInt32(MemoryLayout<pid_t>.size), &pid, &size, &object)
  return object
}

// MARK: - Tap session

@available(macOS 14.2, *)
final class TapSession {
  private var tapID = AudioObjectID(0)
  private var aggregateID = AudioObjectID(0)
  private var procID: AudioDeviceIOProcID?
  private let writeQueue = DispatchQueue(label: "dictray.system-audio.write")
  private var writer: WavWriter?
  private var format = AudioStreamBasicDescription()

  // Level telemetry, touched only on writeQueue.
  private var windowSumSquares: Double = 0
  private var windowFrames = 0
  private var peakRms: Double = 0
  private var totalFrames = 0

  // Device-clock telemetry, written only on the IO thread, read after AudioDeviceStop.
  private var firstSampleTime: Double = -1
  private var lastSampleEnd: Double = 0
  private var callbacks = 0
  private var skippedBuffers = 0
  private var startedAt = Date()
  private var startNanos: UInt64 = 0
  private var paddedFrames = 0

  // Segment rotation, touched only on writeQueue. segmentFrames 0 = one file.
  private var segmentFrames = 0
  private var segmentIndex = 0
  private var segmentStartFrame = 0
  private var totalBytes = 0

  func start() {
    // Excludes only this helper. DicTray's chimes come from separate afplay
    // processes and are recorded; they carry no speech to transcribe.
    let exclude = ownProcessObject()
    let description = CATapDescription(stereoGlobalTapButExcludeProcesses: exclude == 0 ? [] : [exclude])
    description.uuid = UUID()
    description.isPrivate = true
    description.muteBehavior = .unmuted

    var status = AudioHardwareCreateProcessTap(description, &tapID)
    if status != noErr { fail("AudioHardwareCreateProcessTap failed", status: status) }

    let (formatStatus, tapFormat) = getProperty(tapID, kAudioTapPropertyFormat, AudioStreamBasicDescription())
    if formatStatus != noErr { fail("Cannot read tap format", status: formatStatus) }
    format = tapFormat
    if format.mFormatFlags & kAudioFormatFlagIsFloat == 0 || format.mBitsPerChannel != 32 {
      fail("Unexpected tap format: flags=\(format.mFormatFlags) bits=\(format.mBitsPerChannel)")
    }

    let outputUID = defaultOutputDeviceUID()
    let aggregate: [String: Any] = [
      kAudioAggregateDeviceNameKey: "DicTray System Audio",
      kAudioAggregateDeviceUIDKey: "com.okzea.dictray.system-audio.\(UUID().uuidString)",
      kAudioAggregateDeviceMainSubDeviceKey: outputUID,
      kAudioAggregateDeviceIsPrivateKey: true,
      kAudioAggregateDeviceIsStackedKey: false,
      kAudioAggregateDeviceTapAutoStartKey: true,
      kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: outputUID]],
      kAudioAggregateDeviceTapListKey: [[
        kAudioSubTapDriftCompensationKey: true,
        kAudioSubTapUIDKey: description.uuid.uuidString
      ]]
    ]
    status = AudioHardwareCreateAggregateDevice(aggregate as CFDictionary, &aggregateID)
    if status != noErr { fail("AudioHardwareCreateAggregateDevice failed", status: status) }

    if outDir.isEmpty {
      openWriter(path: outPath)
    } else {
      segmentFrames = Int(segmentSeconds * format.mSampleRate)
      openWriter(path: segmentPath(0))
    }

    let channels = Int(format.mChannelsPerFrame)
    let nonInterleaved = format.mFormatFlags & kAudioFormatFlagIsNonInterleaved != 0
    // The tap delivers one interleaved buffer, or one buffer per channel.
    let tapBufferCount = nonInterleaved ? channels : 1

    status = AudioDeviceCreateIOProcIDWithBlock(&procID, aggregateID, nil) { [weak self] _, inData, inTime, _, _ in
      guard let self else { return }
      self.callbacks += 1
      let allBuffers = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inData))
      // A duplex output device (a USB interface with inputs) adds its own
      // input streams to the aggregate ahead of the tap's, so the tap's
      // buffers are the last ones in the list.
      guard allBuffers.count >= tapBufferCount else { return }
      let buffers = allBuffers[(allBuffers.count - tapBufferCount)...]
      self.skippedBuffers = allBuffers.count - tapBufferCount
      guard let first = buffers.first, let firstData = first.mData else { return }
      let frames = nonInterleaved
        ? Int(first.mDataByteSize) / MemoryLayout<Float>.size
        : Int(first.mDataByteSize) / (MemoryLayout<Float>.size * max(channels, 1))
      if frames == 0 { return }
      let sampleTime = inTime.pointee.mSampleTime
      if self.firstSampleTime < 0 { self.firstSampleTime = sampleTime }
      self.lastSampleEnd = sampleTime + Double(frames)

      // The tap stops calling back while nothing plays (the output device
      // idles), so place each buffer by host time; consume() fills the gap.
      var offsetFrames = -1
      if inTime.pointee.mFlags.contains(.hostTimeValid) {
        let nanos = AudioConvertHostTimeToNanos(inTime.pointee.mHostTime)
        if nanos > self.startNanos {
          offsetFrames = Int(Double(nanos - self.startNanos) / 1e9 * self.format.mSampleRate)
        }
      }

      // Downmix to mono on the IO thread; hand plain values to the writer queue.
      var mono = [Float](repeating: 0, count: frames)
      if nonInterleaved {
        for buffer in buffers {
          guard let data = buffer.mData else { continue }
          let samples = data.assumingMemoryBound(to: Float.self)
          for i in 0..<frames { mono[i] += samples[i] }
        }
        let scale = 1 / Float(max(buffers.count, 1))
        for i in 0..<frames { mono[i] *= scale }
      } else {
        let samples = firstData.assumingMemoryBound(to: Float.self)
        for i in 0..<frames {
          var sum: Float = 0
          for c in 0..<channels { sum += samples[i * channels + c] }
          mono[i] = sum / Float(max(channels, 1))
        }
      }
      self.writeQueue.async { self.consume(mono, at: offsetFrames) }
    }
    if status != noErr { fail("AudioDeviceCreateIOProcIDWithBlock failed", status: status) }

    startedAt = Date()
    startNanos = AudioConvertHostTimeToNanos(AudioGetCurrentHostTime())
    status = AudioDeviceStart(aggregateID, procID)
    if status != noErr { fail("AudioDeviceStart failed", status: status) }

    emit([
      "type": "ready",
      "sampleRate": format.mSampleRate,
      "tapChannels": channels,
      "interleaved": !nonInterleaved,
      "outputDevice": outputUID
    ])
  }

  // Writes silence up to `frame`.
  private func pad(to frame: Int) {
    let missing = frame - totalFrames
    if missing <= Int(format.mSampleRate * padToleranceSeconds) { return }
    paddedFrames += missing
    // In one-second blocks: a long pause must not allocate the whole gap.
    let block = Int(format.mSampleRate)
    var left = missing
    while left > 0 {
      let count = min(left, block)
      write([Float](repeating: 0, count: count))
      left -= count
    }
  }

  private func consume(_ mono: [Float], at offsetFrames: Int) {
    if offsetFrames >= 0 { pad(to: offsetFrames) }
    write(mono)
  }

  private func openWriter(path: String) {
    do {
      writer = try WavWriter(path: path, sampleRate: UInt32(format.mSampleRate))
    } catch {
      fail(error.localizedDescription)
    }
  }

  // Closes the current segment and reports it; the next one opens at once so
  // the files tile the timeline with no gap.
  private func closeSegment(openNext: Bool) {
    guard let writer else { return }
    writer.close()
    totalBytes += Int(writer.dataBytes)
    self.writer = nil
    if segmentFrames > 0 {
      emit([
        "type": "segment",
        "index": segmentIndex,
        "path": segmentPath(segmentIndex),
        "startSeconds": Double(segmentStartFrame) / format.mSampleRate,
        "seconds": Double(totalFrames - segmentStartFrame) / format.mSampleRate
      ])
      if openNext {
        segmentIndex += 1
        segmentStartFrame = totalFrames
        openWriter(path: segmentPath(segmentIndex))
      }
    }
  }

  private func write(_ mono: [Float]) {
    var pcm = [Int16](repeating: 0, count: mono.count)
    for (i, sample) in mono.enumerated() {
      let clipped = max(-1, min(1, sample))
      pcm[i] = Int16(clipped * Float(Int16.max))
      windowSumSquares += Double(sample * sample)
    }
    // Split at segment boundaries so every segment has exactly segmentFrames.
    var offset = 0
    while offset < pcm.count {
      let room = segmentFrames > 0 ? segmentFrames - (totalFrames - segmentStartFrame) : pcm.count
      let count = min(room, pcm.count - offset)
      writer?.append(Array(pcm[offset..<(offset + count)]))
      offset += count
      totalFrames += count
      if segmentFrames > 0 && count == room { closeSegment(openNext: true) }
    }
    windowFrames += mono.count
    if windowFrames >= Int(format.mSampleRate) { flushLevelWindow() }
  }

  // Folds the current level window into peakRms and reports it.
  private func flushLevelWindow() {
    guard windowFrames > 0 else { return }
    let rms = (windowSumSquares / Double(windowFrames)).squareRoot()
    peakRms = max(peakRms, rms)
    emit(["type": "level", "rms": rms, "seconds": Double(totalFrames) / format.mSampleRate])
    windowSumSquares = 0
    windowFrames = 0
  }

  func stop() {
    if let procID {
      AudioDeviceStop(aggregateID, procID)
      AudioDeviceDestroyIOProcID(aggregateID, procID)
    }
    if aggregateID != 0 { AudioHardwareDestroyAggregateDevice(aggregateID) }
    if tapID != 0 { AudioHardwareDestroyProcessTap(tapID) }
    let wallFrames = Int(Date().timeIntervalSince(startedAt) * format.mSampleRate)
    writeQueue.sync {
      pad(to: wallFrames)
      // The last partial second counts too, or a short recording reads as silent.
      flushLevelWindow()
      closeSegment(openNext: false)
      emit([
        "type": "stopped",
        "seconds": Double(totalFrames) / max(format.mSampleRate, 1),
        "bytes": totalBytes,
        "peakRms": peakRms,
        "wallSeconds": Date().timeIntervalSince(startedAt),
        "callbacks": callbacks,
        // Hardware input buffers ahead of the tap's (duplex output devices).
        "skippedBuffers": skippedBuffers,
        // Frames the device clock says elapsed; more than written means drops.
        "deviceFrames": firstSampleTime < 0 ? 0 : lastSampleEnd - firstSampleTime,
        "writtenFrames": totalFrames,
        "paddedFrames": paddedFrames,
        // True for a silent call too; with callbacks > 0 and silent, suspect
        // the System Audio Recording permission.
        "silent": peakRms < silenceRms
      ])
    }
  }
}

// MARK: - Main

@available(macOS 14.2, *)
func run() -> Never {
  let session = TapSession()
  session.start()

  var stopped = false
  func stopAndExit() {
    if stopped { return }
    stopped = true
    session.stop()
    exit(0)
  }

  signal(SIGINT, SIG_IGN)
  signal(SIGTERM, SIG_IGN)
  let sigint = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
  let sigterm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
  sigint.setEventHandler { stopAndExit() }
  sigterm.setEventHandler { stopAndExit() }
  sigint.resume()
  sigterm.resume()

  // Parent closing stdin means it went away: stop cleanly.
  DispatchQueue.global().async {
    while let line = readLine(strippingNewline: true) {
      if line.trimmingCharacters(in: .whitespaces) == "stop" { break }
    }
    DispatchQueue.main.async { stopAndExit() }
  }

  if maxSeconds > 0 {
    DispatchQueue.main.asyncAfter(deadline: .now() + maxSeconds) { stopAndExit() }
  }

  dispatchMain()
}

if #available(macOS 14.2, *) {
  run()
} else {
  fail("System audio capture needs macOS 14.2 or later.")
}
