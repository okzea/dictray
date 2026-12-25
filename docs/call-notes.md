# Call Notes

## Goal

Record both sides of a call (microphone and what the Mac plays), transcribe it
locally, and hand the transcript to a notes target. Push-to-talk dictation stays
as it is; call notes is a separate, long-running mode.

## Status

Call mode works on macOS from the tray menu.

- **Start Call Notes** records two tracks: the microphone ("Me") with ffmpeg
  and system output ("Them") with `scripts/macos-system-audio-tap.swift`, a
  Core Audio process tap (macOS 14.2+).
- While a call records, the menu bar icon carries a red dot on the D's
  top-right corner, on top of the dictating and linked looks.
- Both tracks are cut into 30 s WAV segments (10 s with call plugins). Each
  segment is transcribed as soon as it closes, with the same speech-to-text
  as dictation (this device's model or a paired host), then deleted unless
  call audio is kept.
- **Stop Call Notes** waits for the last segments, writes `transcript.md` in
  the call's folder (`<state dir>/calls/<date_time>/`), copies it to the
  clipboard and opens it, or runs the after-save command when one is set
  (see below).
- Each transcribed segment is appended to `segments.jsonl` in the call's
  folder before its audio is deleted, so a crash keeps what was already
  transcribed. Segments that fail to transcribe stay on disk.
- Quitting during a call, or while it is still transcribing, finishes it and
  waits up to 30 s for the last segments.
- If a recorder fails to start or dies, a notification says which side is no
  longer recorded and the menu item says so. With both gone, the call is
  finished and saved.
- With several languages ticked under **Languages You Speak**, each segment is
  written in the one it is spoken in. A segment whose language is unclear, such
  as a mumbled "ok", keeps the language of the line before it. Paired devices
  sharing a speech model share this choice too: the latest one applies to both.
- A side with no speech for 2 minutes from the start, or for 5 minutes after
  it was last heard, is reported by a notification and in the menu item. The
  recorders can run fine and pick up nothing: the call is on another device,
  the wrong mic is selected, or a permission is missing. When the call is
  saved, the notification names a side that was never heard.
- The debug log's `call-notes-saved` line has each track's segment counts
  (`quiet`: under the speech level, `empty`: the model returned nothing,
  `lines`: transcribed) and the system audio helper's summary.
- **Call Notes Options > Open Call Notes Folder** opens the folder of saved
  calls.
- **Call Notes Options > Keep Call Audio** (`callNotes.keepAudio` in the
  settings, off by default) keeps each side's audio as `me.m4a` and
  `them.m4a` in the call's folder. It applies from the next call. If joining
  the segments fails, they stay there as WAV files.
- Programs can follow the call live and show cards in a floating panel: see
  [Call Plugins](call-plugins.md).
- The logic is in `src/call-recorder.mjs`, tested in
  `tests/call-recorder.test.mjs`; the tray only adds the menu item.

## After-save command

Set `callNotes.afterSave` in `<state dir>/dictation-tray-settings.json` to send
each transcript somewhere else (a notes app, a ticket, an email):

```json
{ "callNotes": { "afterSave": ["/path/to/notes-tool", "import"] } }
```

- It is an argv array, run without a shell, with `/opt/homebrew/bin` and
  `/usr/local/bin` added to `PATH`. It runs after the call is saved, so a new
  call can start meanwhile, and is skipped when DicTray quits.
- stdin gets one JSON object: `version` (1), `transcriptPath`, `sessionDir`,
  `startedAt` (ISO), `durationSeconds`, `entries` and `markdown`.
- Exit 0 is success: the last non-empty stdout line, if any, is shown as a
  notification. Anything else, or running over 10 minutes, is a failure: the
  last stderr line is shown and the transcript opens instead.
- The code is in `src/call-notes-hook.mjs`, tested in
  `tests/call-notes-hook.test.mjs`.

## Transcript rules

- Lines are stamped with their segment's start time. Inside one segment the
  order of the two speakers is unknown, so Me comes first.
- Segments under about -50 dBFS are skipped: Whisper invents text on
  near-silence.
- Without headphones the microphone hears the other side through the
  speakers. A Me line is dropped when 80% of its words (3 words or more)
  appear in Them's text from the same or a neighbouring segment.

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
macos-system-audio-tap --out-dir <dir> --segment-seconds <n> [--prefix <name>]
```

The second form rotates `<dir>/<prefix>-000000.wav`, `-000001.wav`, and so on,
every `<n>` seconds of audio, each exactly that long except the last.

Stops on SIGINT, SIGTERM, `stop` or EOF on stdin, or after `--seconds`.
Writes one JSON object per line on stdout:

| type | fields |
|---|---|
| `ready` | `sampleRate`, `tapChannels`, `interleaved`, `outputDevice` |
| `level` | `rms`, `seconds` (once per second of audio) |
| `segment` | `index`, `path`, `startSeconds`, `seconds` (a segment closed) |
| `stopped` | `seconds`, `bytes`, `peakRms`, `silent`, `wallSeconds`, `callbacks`, `deviceFrames`, `writtenFrames`, `paddedFrames` |
| `error` | `message`, `status` (OSStatus) |

## Known limits

- Room noise on the microphone can still make Whisper invent a sentence,
  mostly with small models. Voice activity detection per segment would help.
- During a long silence the tap sends nothing, so a Them segment closes only
  when sound resumes or the call stops. It is transcribed late, never lost.
- In a dev checkout the helper runs through `swift` as a script and starts a
  few seconds after the microphone; the packaged build runs it compiled.

## Not verified yet

- The permission prompt and the denied path inside a signed DicTray.app: the
  spike ran from a host that already had the permission.
- Output device changes mid-call (AirPods connecting): the aggregate device is
  tied to the output device at start.
- A duplex output device (a USB interface with inputs): the helper takes the
  tap's buffers from the end of the list, which is untested on real hardware.

- The full flow inside the tray app: it was run through `src/call-recorder.mjs`
  with the real ffmpeg, helper and faster-whisper, not by clicking the menu.

## Next steps

1. A settings UI for the after-save command; today it is edited by hand.
2. Voice activity detection per segment, to stop invented text on noise.
3. Linux: record the default sink's `.monitor` source, which the GStreamer
   pipeline already opens for echo cancellation.
