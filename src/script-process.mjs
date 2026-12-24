// Scripts handed to PowerShell and osascript stay constant: text that varies
// travels beside them, never inside, so it needs no escaping and arrives as
// given. Quoting it in place is easy to get wrong: PowerShell, for one, also
// takes curly quotes as string delimiters.

// Neither an environment variable nor an argument can hold a NUL, and Node
// refuses to start a process given one.
function withoutNul(value) {
  return String(value ?? '').replace(/\0/g, '')
}

export function powershellArgs(script) {
  return ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script]
}

// The script reads each value as $env:NAME.
export function powershellEnv(values = {}) {
  const env = { ...process.env }
  for (const [name, value] of Object.entries(values)) {
    env[name] = withoutNul(value)
  }
  return env
}

// The script is an "on run argv" handler. It should count the values from the
// end (item -1 of argv is the last), which holds whether or not osascript
// passes on the "--" that keeps a leading dash from being read as an option.
export function appleScriptArgs(lines, values = []) {
  const args = [lines].flat().flatMap((line) => ['-e', line])
  return values.length ? [...args, '--', ...values.map(withoutNul)] : args
}
