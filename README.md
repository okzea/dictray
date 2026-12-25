<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/brand/dictray-logo-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="assets/brand/dictray-logo-light.png">
  <img alt="DicTray logo" src="assets/brand/dictray-logo-light.png" width="96">
</picture>

# DicTray

DicTray is a standalone tray/menu-bar app for fast local dictation on Linux and macOS.

It is intentionally small:

- no main UI
- tray settings only
- push-to-talk
- built-in speech to text
- provider-based rewrite selection
- focused-window-aware final text insertion

## Regular Usage

DicTray lives in the OS tray or menu bar. The app is meant to stay out of the way until you use the global dictation shortcut.

1. Launch DicTray.
2. Finish Quick Start from the tray/menu-bar menu.
3. Keep the target app focused.
4. Use the configured push-to-talk shortcut, `Ctrl+Space` by default, while speaking.
5. DicTray inserts the final text into the focused window.

Push-to-talk plays a short start chime when recording begins and an end chime when capture stops. If focused-window insertion is blocked, DicTray keeps the final text on the clipboard as a fallback.

## Developer Quick Start

These commands are for running DicTray from a source checkout.

Install dependencies:

```bash
pnpm install
```

macOS development also needs `ffmpeg` for AVFoundation microphone capture:

```bash
brew install ffmpeg
```

Launch the development tray:

```bash
pnpm start
```

This auto-prepares the local Faster-Whisper runtime when needed, exits any existing DicTray instance, and launches the tray/menu-bar process. The tray process owns local STT warmup and the managed speech daemon.

Run the tray directly:

```bash
pnpm tray
```

Run syntax checks:

```bash
pnpm check
```

## Settings

Use the tray/menu-bar menu to change the shortcut, microphone, STT device/model, volume ducking, and rewrite settings. The default rewrite provider is `none`, so DicTray does not depend on Ollama unless cleanup is enabled.

On Windows the shortcut is paused while a game is focused, so the game gets the keys. DicTray goes by the games Windows itself recognised, and by full-screen windows from the usual game stores. Turn it off with **Pause Shortcut in Games** in the tray menu.

On macOS, grant Accessibility permission so DicTray can control the focused app, and grant Microphone permission when macOS prompts for capture. If paste or the hotkey is blocked, open System Settings > Privacy & Security > Accessibility and enable DicTray.

On GNOME Linux, packaged builds install a product-managed GNOME extension payload and autostart entry on first launch. The extension provides the top-bar control, global shortcut, and fixed dictation overlay.

## Packaging

Prepare a bundle-ready private runtime:

```bash
pnpm bundle:runtime
```

That stages bundle resources under `build/bundled-runtime/`, including the local STT runtime, the Linux headless core, and the Linux Node runtime when run on Linux. When packaged resources or a local staged runtime are present, DicTray automatically prefers those bundled assets over the user's global `python`.

Build a portable Windows package (`dist/DicTray-windows-x64.zip`, extract and run `DicTray.cmd`):

```bash
pnpm dist:windows
```

Build Linux distributables:

```bash
pnpm dist:linux
```

Build a macOS `.dmg` with bundled Node, ffmpeg, Swift helpers, and the local STT runtime:

```bash
pnpm dist:mac
```

The macOS builder copies `ffmpeg` and its non-system dylibs into `DicTray.app/Contents/Resources/runtime/ffmpeg`. It resolves `ffmpeg` from `DICTATION_TRAY_BUNDLE_FFMPEG`, `DICTATION_TRAY_CAPTURE_FFMPEG_BIN`, `STT_FFMPEG_BIN`, or `ffmpeg` on `PATH`.

#### macOS code signing (keeps the Accessibility grant)

macOS ties the Accessibility permission to the app's code signature. An ad-hoc signature (the default when no identity is set) is tied to the exact build, so every rebuild loses the grant until you re-enable DicTray in System Settings > Privacy & Security > Accessibility. Signing with a stable certificate fixes that: the grant then follows the certificate and the fixed identifiers (`com.okzea.dictray`, `com.okzea.dictray.accessibility-helper`, ...), not the build.

Set `DICTRAY_MACOS_SIGN_IDENTITY` to the certificate name (or its SHA-1) and build as usual:

```bash
DICTRAY_MACOS_SIGN_IDENTITY="DicTray Local Signing" pnpm pack:mac
```

The builder signs the bundled Node, ffmpeg, every Swift helper and then the app bundle with that identity, and fails if the identity is missing or if a designated requirement still depends on the build's cdhash.

**Self-signed certificate (until okzea has a Developer ID):**

1. Open Keychain Access > Certificate Assistant > Create a Certificate.
2. Name `DicTray Local Signing`, Identity Type `Self-Signed Root`, Certificate Type `Code Signing`. Create it in the `login` keychain.
3. Check it is usable: `security find-identity -p codesigning` lists it (as not trusted, which is fine for local builds).
4. Build once with the variable set, then re-enable DicTray in Accessibility one last time. Later rebuilds signed with the same certificate keep the grant.

The first `codesign` run may ask for keychain access to the private key; choose Always Allow. Keep the certificate: a new one, even with the same name, is a new identity and needs a new grant.

Check a build:

```bash
codesign -dv --verbose=4 dist/DicTray-macos-arm64/DicTray.app
codesign -d -r- dist/DicTray-macos-arm64/DicTray.app/Contents/Resources/runtime/app-core/scripts/DicTray
```

The designated requirement must read like `identifier "com.okzea.dictray.accessibility-helper" and certificate root = H"..."`, never `cdhash H"..."`.

**Developer ID (later):** with an Apple Developer Program membership, create a `Developer ID Application` certificate in Xcode > Settings > Accounts and swap it in with `DICTRAY_MACOS_SIGN_IDENTITY="Developer ID Application: <Company> (<TEAMID>)"`. Keep the identity, team ID and Apple credentials in your environment or keychain, never in the repo. Switching certificates changes the designated requirement, so users re-grant Accessibility once. With a Developer ID identity the builder also signs every bundled binary with the hardened runtime and a secure timestamp (entitlements in `scripts/macos-dictray.entitlements`). To notarize, store credentials once in your keychain with `xcrun notarytool store-credentials <profile>`, then build the DMG with `DICTRAY_MACOS_NOTARY_PROFILE=<profile>`: the builder submits it, waits, staples and validates.

Regenerate the app icon assets from the SVG source:

```bash
pnpm icon:export
```

The brand mark variants live under `assets/brand/`: `dictray-logo-dark.*` is white for dark surfaces, `dictray-logo-light.*` is black for light surfaces, `dictray-logo-active.*` is green for active states, and `dictray-logo-template.png` is used where the OS handles menu-bar tinting.

### Releases

Pushing a `v*` tag runs `.github/workflows/release.yml`, which packages all three
platforms on their own runners and publishes the artifacts to a GitHub release:

```bash
git tag v0.2.0 && git push origin v0.2.0
```

The CUDA libraries (cuBLAS and cuDNN: a 1.3 GB download, 2 GB on disk) are excluded from every
package: they push the zip past the 2 GB GitHub release asset limit and are of
no use without an NVIDIA GPU. On an NVIDIA machine without them, `auto` runs on
the CPU and the tray says so: **Speech to Text Device: CPU (GPU unavailable)**.
That submenu offers **Enable GPU Acceleration**, which downloads them with the
bundled Python's pip into a per-user folder (`%LOCALAPPDATA%\DicTray\cuda12`,
`~/.local/share/dictray/cuda12`), so they survive unzipping a newer release, and
restarts the speech engine on the GPU. The same install from a shell:

```bash
node scripts/setup-gpu-acceleration.mjs
```

For a GPU machine without internet access, `node scripts/build-windows-package.mjs
--archive --with-cuda` ships the libraries inside the package instead.

Speech models download on first use rather than shipping in the package.

Builds are unsigned, so users see a SmartScreen prompt on Windows (**More info ->
Run anyway**) and must right-click-Open on macOS the first time. Signing needs an
Apple Developer Program membership and a Windows code-signing certificate; the
workflow is structured so signing can be added without rework.

### Updates

DicTray checks GitHub Releases for a newer version 15 seconds after startup and
from **Check for Updates** in the tray menu. When one is found the menu item
becomes **Update Available (x.y.z)** and a notification appears; choosing it opens
the release page.

It never downloads or installs anything by itself. Replacing a running app in
place is only safe with signed builds, so the update path stops at telling the
user. The startup check is silent unless there is genuinely something newer.

## Advanced Config

Default config path in development:

`./dictation-tray.config.json`

You can override it with:

`DICTATION_TRAY_CONFIG`

Default hotkey env override:

`DICTATION_TRAY_HOTKEY`

Current provider config shape:

- `stt.provider`: `local` is the standard app path
- `stt.local.liveTranscription`: on by default. Long dictations are transcribed at their pauses while you speak, so little is left to do when you stop; anything unexpected falls back to transcribing the whole recording. `DICTATION_TRAY_LIVE_TRANSCRIPTION=0` turns it off. Not used on Linux, or when a paired device does the transcribing
- `rewrite.provider`: currently `none` or `ollama`
- `nearbyDucking.enabled`: opt-in LAN-only ducking between DicTray devices on the same network
- legacy `speech.stt` and top-level `ollama` still load for backward compatibility

Nearby ducking can be enabled on two machines on the same LAN:

1. On the music computer, open Nearby Ducking and choose **Show Pairing Code**.
2. On the speaking computer, choose **Connect with Code** and enter the short code.
3. DicTray exchanges a real shared secret locally and stores it in local state for future signed messages.

When one DicTray device starts push-to-talk, it broadcasts a small signed local-network event so paired peers can duck their own output. Heartbeats keep the remote ducking alive during recording, and receivers restore automatically if heartbeats stop. The short pairing code is temporary; it is not the long-term secret.

Compatibility note:

The config filename, state filenames, and `DICTATION_TRAY_*` env vars still use `dictation-tray` for backward compatibility.

## Control pipe & CLI

Another local app can drive a dictation and get the text back instead of having
it pasted. This exists for apps DicTray cannot reach: an elevated window (such as
Superview, which runs elevated) blocks DicTray's keyboard hook and its paste,
because a normal-integrity process cannot hook or inject into it. Such an app
mirrors DicTray's shortcut itself, asks DicTray to listen, and shows its own
listening UI.

### Endpoint

- Windows: named pipe `\\.\pipe\dictray-control-<username>`, username in lower
  case (`%USERNAME%`).
- Linux/macOS: Unix socket `$XDG_RUNTIME_DIR/dictray-control.sock` (mode `0600`),
  or `<tmpdir>/dictray-control-<uid>.sock` without `XDG_RUNTIME_DIR`.
- `DICTRAY_CONTROL_PIPE` replaces the whole name or path, e.g. to run a dev
  instance beside the installed one. The tray and `dictray-ctl` both honour it.

On Windows the pipe is owned by a small helper, `scripts/windows-control-pipe`
(built by `pnpm build:helpers` and packaged with the others), because Node cannot
set a named pipe's security descriptor. The helper gives the pipe an explicit,
protected DACL: full access for the current user's SID, nothing else, plus a deny
entry for `NETWORK` so remote clients are refused. Elevated processes of the same
user carry the same SID and connect normally. If the helper has not been built
the tray logs `Control pipe unavailable` and runs without it.

### Messages

UTF-8 JSON, one object per line (`\n`). One request per connection: the client
writes one line, the server answers with one or more lines and closes the
connection. A connection that sends no complete line within 10 s gets
`{"ok":false,"error":"request timeout"}`. Lines are limited to 64 KiB.

**`config`**, DicTray's live settings (read from memory on every request, so a
change in the tray menu shows up on the next one):

```text
→ {"cmd":"config"}
← {"ok":true,"version":1,"hotkey":"CommandOrControl+Space","mode":"hold","promptHotkey":"Alt+Shift+Space","ready":true}
```

- `hotkey`, `promptHotkey`: accelerator strings as shown in the tray menu.
- `mode`: `hold` (record while the shortcut is held) or `toggle` (press to start,
  press again to stop). This is what the shortcut actually does: `hold` falls
  back to `toggle` when the shortcut helper cannot report key releases.
- `ready`: the speech engine is loaded and a `listen` would start.

**`listen`**, start a capture now, as the shortcut would, with the text returned
on this connection:

```text
→ {"cmd":"listen","overlay":false,"partials":true,"levels":true,"refine":true}
← {"event":"started","id":"0b0f5f9e-…"}
← {"event":"level","value":0.31}
← …
← {"event":"final","text":"Hello world."}
```

Options, all optional booleans:

- `overlay` (default `true`): `false` keeps DicTray's own voice overlay hidden for
  the whole turn, including the closing "No speech detected" or "cancelled" note.
- `levels` (default `true`): stream `{"event":"level","value":0..1}` microphone
  levels while recording, about 11 per second on Windows.
- `partials` (default `true`): stream `{"event":"partial","text":"…"}` interim text.
  The faster-whisper engine transcribes once the recording ends, so no partials
  are sent today; clients must not depend on them.
- `refine` (default: DicTray's current Text Improvement setting): `true` or
  `false` forces the rewrite step on or off for this turn. `true` has no effect
  when no rewrite provider is configured.

The stream ends with exactly one of these, then the server closes:

- `{"event":"final","text":"…"}`: exactly the text a dictation would have
  inserted (same normalization and rewrite). Empty when no speech was detected.
- `{"event":"cancelled"}`
- `{"event":"error","message":"…"}`: `busy` when DicTray is already dictating
  (its own shortcut or another listen), `not ready` while the speech engine is
  still loading (DicTray starts loading it), or a capture or transcription error.

A pipe-driven capture never pastes, never touches the clipboard and never sends
keystrokes, and DicTray shows no notification for it; failures go to the client.
It otherwise behaves like a shortcut capture: start and end earcons, volume
ducking, nearby ducking, the output history and the time-saved counter.

The capture ends when:

- a `stop` request names its id: the audio is transcribed and `final` follows;
- a `cancel` request names its id, or the client disconnects: `cancelled` (not
  sent when the client is gone);
- DicTray's own shortcut or tray click stops it: `final`, as with `stop`;
- it has run for 5 minutes: stopped, `final` follows.

Do not half-close the connection after writing the request; that reads as a
disconnect and cancels the capture.

**`stop`** / **`cancel`**, on a second connection:

```text
→ {"cmd":"stop","id":"0b0f5f9e-…"}
← {"ok":true}
```

```text
→ {"cmd":"cancel","id":"0b0f5f9e-…"}
← {"ok":true}
```

**Errors.** A request that is not valid JSON, has an unknown `cmd`, a non-boolean
option, or names an unknown or finished id gets `{"ok":false,"error":"…"}` and
the connection closes.

### CLI

`scripts/dictray-ctl.mjs` (`pnpm ctl`, or the `dictray-ctl` bin) speaks the same
protocol, for testing and scripting:

```bash
pnpm ctl config                 # prints the config JSON
pnpm ctl listen                 # prints events as JSON lines; Enter stops, Ctrl+C cancels
pnpm ctl listen --no-partials --no-levels --overlay --refine
pnpm ctl stop <id>
pnpm ctl cancel <id>
```

Exit status: `0` after `final` or `ok:true`, `130` after `cancelled`, `1` on
errors.

## Platform Notes

- While push-to-talk is actively recording, output volume can be ducked and then restored to the exact prior level when capture stops.
- Ducking defaults to enabled at `30%`, and you can change or disable it from the tray or via `dictation.duckingEnabled` / `dictation.duckingLevel` in config.
- On Windows, a video that is playing fades out and pauses instead of being ducked, then resumes and fades back up when capture stops. This covers YouTube and Vimeo in Chrome or Edge when the video's tab is the one showing in its window, YouTube installed as an app from those browsers, and native apps that report video to Windows, such as Media Player. Music, calls and anything not clearly identified as video are ducked as usual. A video you touched while it was paused is left as you put it. It follows the ducking setting.
- On macOS, the same goes for YouTube and Vimeo in Chrome, Vivaldi, Edge or Brave, and for YouTube installed as an app from them. Only the player macOS shows as Now Playing can be paused; anything else is ducked. Linux only ducks.
- A paired device pauses its video too when you dictate on another one.
- Nearby ducking is disabled by default and only sends start, heartbeat, and stop events; no audio, transcript, clipboard, or app content is sent.
- The default config uses `stt.provider = local` with `scripts/faster_whisper_cli.py`.
- Legacy `local-http` / `http` STT configs are treated as `local` during config loading so existing installations keep working.
- Direct local STT currently expects a working local Python environment with `faster-whisper` installed. When `stt.local.device = auto`, it will choose CUDA automatically if it is available and otherwise fall back to CPU.
- `pnpm bundle:runtime` will try to auto-create a private bundled Python runtime and install `faster-whisper` into it. If you already have a private runtime you want to reuse, point `DICTATION_TRAY_BUNDLED_PYTHON_DIR` or `DICTATION_TRAY_BUNDLED_PYTHON` at it instead. Use `DICTATION_TRAY_BUNDLED_PYTHON_BOOTSTRAP` to choose the bootstrap interpreter, and `DICTATION_TRAY_BUNDLED_STT_MODEL_DIR` to stage a local model cache into the bundle.
- Packaged builds that include a bundled STT runtime automatically prefer `stt.provider = local` unless you explicitly override `DICTATION_TRAY_STT_PROVIDER`.
- STT now sends a background keep-warm ping every `900000` ms by default (`15` minutes). Set `stt.keepWarmIntervalMs` to change it, or `0` to disable it.
- This repo does not include TTS at all.
- STT device/model changes can be changed live from the tray, macOS menu bar, or GNOME panel when the active STT provider supports runtime preferences.
- For local STT, the tray reports the active device/model in the status line.
- Rewrite model selection is currently available for the optional Ollama provider only.
- macOS uses small native Swift helpers for the menu bar, Quick Start window, floating voice overlay, and focused-app paste, plus `pbcopy` for clipboard staging and `ffmpeg -f avfoundation` for microphone capture. Packaged builds use a DicTray-branded accessibility helper for global hotkeys and paste automation.
- On GNOME Linux, DicTray now defaults to the native capture backend, uses the Shell extension for the fixed dictation overlay, and opens microphone setup / Quick Start as native GTK utilities.
- Packaged Linux builds are pure Node bundles under `dist/DicTray-linux-x64/` and let the GNOME extension launch DicTray if the app is not already running.
- For GNOME extension development, copy `gnome-panel-extension/` to `~/.local/share/gnome-shell/extensions/dictray-gnome-panel@okzea`, enable it with `gnome-extensions`, restart GNOME Shell, and run `pnpm gnome:reload` after local extension edits.
