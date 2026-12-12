# Call Plugins (design)

Status: the start hook, the protocol and the panel are built (macOS). Pause-cut
segments and a streaming engine are not; see Latency. Builds on
[Call Notes](call-notes.md).

## Goal

Let other programs follow a call live while DicTray records it, and show what
they have to say in a small floating panel. The first use is a call copilot:
an agent that listens to the transcript, answers the other side's questions
from the code or the docs, and suggests next steps, while the call is still
going.

DicTray stays generic. It records, transcribes, streams the lines to the
plugins and draws their cards. What a plugin does with the call, and which
tools or services it uses, is the plugin's business and lives outside this
repository.

## Overview

```
mic + system audio ─▶ segmenter ─▶ speech-to-text ─▶ transcript lines
                                                        │
                                   ┌────────────────────┤
                                   ▼                    ▼
                          segments.jsonl,        plugin stdin (JSON lines)
                          transcript.md                 │
                                                        ▼
                         floating panel ◀── plugin stdout (cards)
                               │
                               └── clicks ──▶ plugin stdin (actions)
```

1. **Start hook**: Start Call Notes launches every configured plugin.
2. **Stream**: each transcribed line goes to every plugin's stdin as it comes.
3. **Cards**: plugins print cards on stdout; DicTray shows them in the panel.
4. **Actions**: a card can offer buttons; a click goes back to the plugin.
5. **End**: Stop Call Notes sends `end`, then closes stdin.

The after-save command keeps working as it does now; it runs once the
transcript is saved, after the plugins were told the call ended.

## Configuration

In `<state dir>/dictation-tray-settings.json`, next to `afterSave`:

```json
{
  "callNotes": {
    "plugins": [
      { "name": "copilot", "command": ["/path/to/call-copilot"] }
    ]
  }
}
```

- `command` is an argv array run without a shell, with the same `PATH`
  additions as the after-save command.
- `name` labels the plugin's cards and its log lines.
- No plugins configured: nothing changes, and no panel ever shows.
- `segmentSeconds` (optional, 5 to 120) sets the segment length. Without it,
  segments last 10 s when plugins are configured and 30 s otherwise.

## Protocol, version 1

One JSON object per line, UTF-8, both ways. Unknown `type` values and unknown
fields are ignored, so either side can grow without breaking the other.

### DicTray to plugin (stdin)

`start`, once, first:

```json
{ "type": "start", "version": 1, "sessionDir": "/…/calls/2026-12-12_14-03-11",
  "startedAt": "2026-12-12T14:03:11.000Z", "speakers": ["me", "them"] }
```

`line`, for each piece of transcribed speech:

```json
{ "type": "line", "id": "them-12", "speaker": "them", "t": 61.4,
  "text": "What is the daily limit on messages?", "final": true }
```

- `t` is seconds since the call started.
- `final: false` marks a partial result from a streaming engine (see
  Latency). A later line with the same `id` replaces it, and the last one is
  `final: true`. Plugins that only want settled text skip partial lines.
- Echo filtering (a Me line made of Them's words) applies before the line is
  sent, against the Them lines already transcribed. A Me echo transcribed
  before its Them segment still gets through live; the saved transcript drops
  it.

`action`, when the user clicks a card button:

```json
{ "type": "action", "card": "q-3", "action": "create-task" }
```

`end`, once, last; stdin closes right after:

```json
{ "type": "end", "durationSeconds": 1834, "transcriptPath": "/…/transcript.md" }
```

### Plugin to DicTray (stdout)

`card` adds a card, or replaces the one with the same `id`:

```json
{ "type": "card", "id": "q-3", "title": "Daily messaging limit",
  "body": "- Answer in one or two lines\n- **Key figure** in bold",
  "sources": [{ "label": "Provider docs", "url": "https://…" }],
  "actions": [{ "id": "create-task", "label": "Create task" }] }
```

- `body` is a small Markdown subset: paragraphs, lists, bold, inline code.
- `sources` show as links under the body. `url` must be `http` or `https`.
  A `path` instead of `url` opens the file in its default app; give it as an
  absolute path. A `:line` suffix is shown but not used yet.
- Limits: 50 cards per plugin (the oldest goes), 4 actions and 8 sources per
  card.
- `actions` are optional buttons. A click sends `action` and greys the
  buttons until the plugin replaces or removes the card.

`remove` drops a card:

```json
{ "type": "remove", "id": "q-3" }
```

`status` sets a one-line status under the plugin's name, such as
`Searching the code…`; an empty `text` clears it:

```json
{ "type": "status", "text": "Searching the code…" }
```

Anything on stdout that is not a JSON object, and all of stderr, goes to the
DicTray log, never to the panel.

## Lifecycle

- Plugins start right after the recorders, so the first line is never missed.
- A plugin that fails to start or exits during the call gets one notification
  ("Copilot stopped"); the call goes on, and it is not restarted.
- After `end`, a plugin has 30 s to exit before it is terminated, so it can
  wrap up (save a summary, post a note). Quitting DicTray during a call sends
  `end` and gives plugins 5 s, including the ones still wrapping up after a
  call that already stopped. Processes a plugin started are ended with it,
  SIGKILL included after 2 s, even when the plugin itself exited first.
- Each plugin gets its own process and pipes; a slow plugin never holds up the
  recording, the transcript or another plugin. Writes to a plugin whose pipe is
  full are buffered, and lines are dropped past 1 MB, with one log entry.

## The panel

- A floating, non-activating window, so it never takes focus from the call
  app.
- Hidden from screen sharing and recording (`NSWindow.sharingType = .none`):
  sharing your screen during the call never shows it to the other side.
- Top-right of the screen under the menu bar, about 360 pt wide, newest card
  on top, scrolls past a screen's height. Draggable; it remembers where it
  was put.
- Appears on the first card, not at call start. Each card has a dismiss
  button (the plugin is not told; sending the same `id` again brings the card
  back). Closing the panel hides it until a new card arrives.
- At call end the cards stay until the panel is closed, so the last answer is
  not lost mid-sentence. Buttons are greyed and the panel says the call ended.
- Its own helper, `scripts/macos-call-panel.swift`, started on the first card.
  DicTray writes the whole panel state as one JSON line on its stdin at each
  change; clicks come back as JSON lines on its stdout. Closing stdin quits it.
- To screenshot the panel while working on it, start the helper with
  `DICTRAY_CALL_PANEL_CAPTURABLE=1`.

macOS first, like call mode itself. Linux and Windows get the protocol (it is
plain Node) when call mode reaches them.

## Latency

Today each track is cut into 30 s segments, so a line reaches a plugin 30 to
40 s after it was said. Too slow to answer a question while the person waits.

1. **Shorter segments** (built): with plugins configured, segments last 10 s,
   so a line arrives 10 to 15 s after it was said. Fixed cuts can split a
   word; a shorter length is possible with `segmentSeconds`, at the cost of
   accuracy.
2. **Pause-cut segments** (next): cut a segment at the first pause after 3 s,
   and at 8 s at the latest. Lines arrive a few seconds after they are said,
   with no word split, and the same speech-to-text as today. Shorter segments
   give Whisper less context, so this needs a check on accuracy, in French and
   English, before it becomes the default.
3. **Streaming engine** (later): Apple's on-device `SpeechAnalyzer` (macOS 26
   and up) transcribes as audio arrives, gives partial results, handles French
   and English, and needs no model download. It would be a second engine next
   to Whisper, behind a setting, and the reason `final: false` exists in the
   protocol.

## The first plugin: a call copilot

Not part of this repository; described here to check the protocol fits it.

- At `start`, it asks which project the call is about and works in that
  project's code and docs.
- It keeps one agent session open for the whole call, read-only: it can read
  and search files and the web, never write, run commands or send anything.
- It batches lines and sends them to the agent at pauses in the conversation,
  not on every line, with one standing instruction: stay silent unless the
  other side asked something worth answering, or something was agreed that is
  worth acting on; then reply with a short card and its sources.
- Suggestions that would change something (create a task, send a recap) are
  card buttons. Nothing happens until the user clicks.

If the agent is a CLI tied to the user's own subscription (Claude Code, for
example), the plugin runs the official CLI itself, under the user's own login,
for the user's own use. It never reads, stores or forwards the CLI's
credentials. Batching at pauses keeps the usage close to an ordinary session.

## Privacy

- With no plugin configured, nothing leaves the machine that does not today.
- A plugin gets the full live transcript of both sides. Whatever service the
  plugin sends it to receives what the other person said, so the other side
  should know the call is transcribed and assisted.
- The panel never appears in screen shares (see above).

## Build order

1. Start hook, protocol, panel and 10 s segments, with tests for the
   protocol. Done.
2. The copilot plugin, outside this repository.
3. Pause-cut segments.
4. `SpeechAnalyzer` as a streaming engine, behind a setting.

## Open questions

- Should DicTray offer a project or context picker at call start and pass the
  choice in `start`, so several plugins share one answer, or leave that to
  each plugin?
- Should plugins see the raw audio too (a path per segment), for plugins that
  do their own speech-to-text? Leaving it out until one needs it.
- A keyboard shortcut to ask the copilot directly ("answer the last
  question now") would be a `type: "ask"` message to plugins. Worth adding
  with the first plugin if waiting for a pause proves too slow.

## Code

- `src/call-plugins.mjs`: settings, message validation, the plugin processes
  and the panel state. Tested in `tests/call-plugins.test.mjs`.
- `src/call-recorder.mjs`: `onEntry` passes each transcribed line on.
- `tray/main.mjs`: starts the plugins with the call and runs the panel.
- `scripts/macos-call-panel.swift`: the panel.
