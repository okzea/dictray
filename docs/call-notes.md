# Call Notes

## Goal

Record both sides of a call (microphone and what the Mac plays), transcribe it
locally, and hand the transcript to a notes target. Push-to-talk dictation stays
as it is; call notes is a separate, long-running mode.

## Status

Spike done for the hardest piece: macOS system-audio capture.

- `scripts/macos-system-audio-tap.swift` records system output to a mono
  16-bit WAV through a Core Audio process tap (macOS 14.2+).
- It is compiled into the macOS bundle and the app declares
  `NSAudioCaptureUsageDescription`. Nothing in the tray uses it yet.

## Why a process tap, not ScreenCaptureKit

Both capture system audio. ScreenCaptureKit needs the Screen Recording
permission, a hard sell for a dictation app. A process tap only needs
"System Audio Recording Only", and it needs no virtual device such as
BlackHole.

## Findings

- The tap format on Apple Silicon is 48 kHz, stereo, interleaved Float32. The
  helper downmixes to mono and keeps 48 kHz; faster-whisper resamples.
- The tap calls back only while something plays. During silence the output
  device idles and no buffers arrive. The helper places each buffer by host
  time and fills gaps with silence, so the file length matches the wall clock
  and lines up with a microphone track.
- DicTray's chimes are recorded: they play from separate `afplay` processes,
  which the tap does not exclude. They carry no speech, so they add nothing
  to a transcript.
- A spoken sentence played through the speakers, recorded by the helper and
  transcribed with `tiny.en`, came back word for word.
- Missing permission gives silence, not an error. The `stopped` event reports
  `callbacks`, `peakRms` and `silent` so the tray can tell "nothing played"
  (no callbacks) from "permission denied" (callbacks, all silent).

## Helper contract

```
macos-system-audio-tap --out <file.wav> [--seconds <n>]
```

Stops on SIGINT, SIGTERM, `stop` or EOF on stdin, or after `--seconds`.
Writes one JSON object per line on stdout:

| type | fields |
|---|---|
| `ready` | `sampleRate`, `tapChannels`, `interleaved`, `outputDevice` |
| `level` | `rms`, `seconds` (once per second of audio) |
| `stopped` | `seconds`, `bytes`, `peakRms`, `silent`, `wallSeconds`, `callbacks`, `deviceFrames`, `writtenFrames`, `paddedFrames` |
| `error` | `message`, `status` (OSStatus) |

## Not verified yet

- The permission prompt and the denied path inside a signed DicTray.app: the
  spike ran from a host that already had the permission.
- Output device changes mid-call (AirPods connecting): the aggregate device is
  tied to the output device at start.

## Next steps

1. Call mode in the tray: a start/stop menu item, separate from push-to-talk,
   with a visible recording indicator. Recording a call requires telling the
   other participants.
2. Run the microphone capture and this helper side by side, each to its own
   track.
3. Rotate both tracks into ~30 s segments and transcribe them while the call
   runs, so the transcript is ready at hang-up and a crash loses at most one
   segment.
4. Merge the two transcripts by timestamp into a "Me / Them" transcript.
5. Output target: post the transcript as a note to FeedbackHive with a personal
   access token, then optionally turn it into tasks there.
6. Linux: record the default sink's `.monitor` source, which the GStreamer
   pipeline already opens for echo cancellation.
