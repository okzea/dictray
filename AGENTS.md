# DicTray — agent rules

## Floating widget text

The dictation widget (`scripts/windows-voice-overlay`, `scripts/macos-voice-overlay.swift`)
shows one short status label, never a sentence:

- **No full stop at the end.** "Listening", "Inserting to Notepad", "Dictation was
  cancelled", "No speech detected". The helpers strip a trailing period from the
  notices and errors the tray sends, so keep new widget strings without one too.
- Never ellipsize the status itself; only an app name is shortened (28 characters).
