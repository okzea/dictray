// Asks once, on macOS, which languages someone speaks. Quick Start asks too,
// but installs set up before it did were left on English without a word.
import { execFile as nodeExecFile } from 'node:child_process'

const DIALOG_TITLE = 'DicTray'
const DIALOG_PROMPT = 'Which languages do you speak? DicTray writes each dictation and call in the one it hears. Hold ⌘ to select several.'

// Labels are passed as arguments, never spliced into the script. The defaults
// come first, counted by the third argument.
const CHOOSE_LANGUAGES_SCRIPT = `
on run argv
  set defaultCount to (item 3 of argv) as integer
  set defaults to items 4 thru (3 + defaultCount) of argv
  set choices to items (4 + defaultCount) thru -1 of argv
  activate
  set picked to choose from list choices with title (item 1 of argv) with prompt (item 2 of argv) default items defaults with multiple selections allowed
  if picked is false then return ""
  set AppleScript's text item delimiters to linefeed
  return picked as text
end run
`

// `defaults read -g AppleLanguages` prints a plist list: ("fr-FR", "en-TH").
export function parseSystemLanguages(output) {
  return [...String(output || '').matchAll(/"?\b([a-z]{2,3})(?:[-_][A-Za-z0-9-]+)?"?\s*[,)\n]/g)].map((match) => match[1])
}

export function languagePickerArgs(options, selectedCodes) {
  const defaults = options.filter((option) => selectedCodes.includes(option.code)).map((option) => option.label)
  return ['-e', CHOOSE_LANGUAGES_SCRIPT, DIALOG_TITLE, DIALOG_PROMPT, String(defaults.length), ...defaults, ...options.map((option) => option.label)]
}

export function pickedLanguageCodes(output, options) {
  const labels = new Set(String(output || '').split(/\r?\n/).map((line) => line.trim()))
  return options.filter((option) => labels.has(option.label)).map((option) => option.code)
}

function run(execFile, command, args) {
  return new Promise((resolve, reject) => {
    execFile(command, args, (error, stdout) => (error ? reject(error) : resolve(String(stdout))))
  })
}

// The chosen codes, or an empty list when the dialog was cancelled.
// `fallback` is selected when none of the Mac's own languages is offered.
export async function askSpokenLanguages({ options, fallback, execFile = nodeExecFile }) {
  const system = await run(execFile, '/usr/bin/defaults', ['read', '-g', 'AppleLanguages'])
    .then(parseSystemLanguages, () => [])
  const offered = options.map((option) => option.code).filter((code) => system.includes(code))
  const output = await run(execFile, '/usr/bin/osascript', languagePickerArgs(options, offered.length ? offered : [fallback]))
  return pickedLanguageCodes(output, options)
}
