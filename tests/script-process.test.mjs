import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { windowsNotificationProcess } from '../src/host-runtime.mjs'
import { appleScriptArgs, powershellArgs, powershellEnv } from '../src/script-process.mjs'

const execFileAsync = promisify(execFile)
const onWindows = { skip: process.platform !== 'win32' && 'needs Windows PowerShell' }
const onMacos = { skip: process.platform !== 'darwin' && 'needs osascript' }

const SAMPLES = {
  'single quotes': "' '' \u2018 \u2019 \u201A \u201B '\u2019 end",
  'double quotes': '" "" \u201C \u201D \u201E \\" end',
  'a name with a curly quote': 'Nearby ducking paired with Zo\u00E9\u2019s PC.',
  'script syntax': '$() $(1 + 1) $env:PATH ${x} `n `" @( ) { } ; | & # <# #> %PATH% \\',
  newlines: 'first line\nsecond line\r\n\tthird line',
  'accents and emoji': '\u00E9\u00E8\u00EA\u00E7\u00F1\u00FC\u00DF \u0152 \u20AC \u0E2A\u0E27\u0E31\u0E2A\u0E14\u0E35 \u65E5\u672C\u8A9E \u{1F399}\uFE0F \u{1F469}\u200D\u{1F4BB}',
  'a leading dash': '-e --version'
}

// Base64 keeps the console's code page out of the comparison.
const decode = (stdout) => Buffer.from(stdout.trim(), 'base64').toString('utf8')

async function runPowershell(args, env) {
  const { stdout } = await execFileAsync('powershell.exe', args, { env, windowsHide: true, timeout: 60000 })
  return stdout
}

test('text reaches PowerShell unchanged', onWindows, async () => {
  const names = Object.keys(SAMPLES)
  const values = Object.fromEntries(names.map((name, index) => [`DICTRAY_TEST_${index}`, SAMPLES[name]]))
  const script = `foreach ($i in 0..${names.length - 1}) { `
    + '[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([Environment]::GetEnvironmentVariable("DICTRAY_TEST_$i"))) }'
  const lines = (await runPowershell(powershellArgs(script), powershellEnv(values))).trim().split(/\r?\n/)
  assert.equal(lines.length, names.length)
  names.forEach((name, index) => assert.equal(decode(lines[index]), SAMPLES[name], name))
})

// Stands in for the tray icon, so the notification script runs as it is
// but prints what it would have shown.
const PRINT_INSTEAD_OF_SHOWING = `
function Start-Sleep {}
function New-Object {
  $icon = [pscustomobject]@{ Icon = $null; Visible = $false }
  $icon | Add-Member ScriptMethod Dispose {}
  $icon | Add-Member -PassThru ScriptMethod ShowBalloonTip {
    param($timeout, $title, $body, $kind)
    [Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("$title|$body")))
  }
}
`

test('a Windows notification shows its title and body as given', onWindows, async () => {
  const text = Object.values(SAMPLES).join('\n')
  const { args, env } = windowsNotificationProcess({ title: 'Zo\u00E9\u2019s DicTray', body: text })
  const stdout = await runPowershell([...args.slice(0, -1), PRINT_INSTEAD_OF_SHOWING + args.at(-1)], env)
  assert.equal(decode(stdout), `Zo\u00E9\u2019s DicTray|${text}`)
})

test('the Windows notification script does not depend on the text', () => {
  const plain = windowsNotificationProcess({ title: 'a', body: 'b' })
  for (const text of Object.values(SAMPLES)) {
    assert.deepEqual(windowsNotificationProcess({ title: text, body: text }).args, plain.args)
  }
})

test('a NUL is dropped, since no process can be given one', () => {
  assert.equal(powershellEnv({ DICTRAY_TEST: 'a\0b' }).DICTRAY_TEST, 'ab')
  assert.equal(powershellEnv({ DICTRAY_TEST: undefined }).DICTRAY_TEST, '')
  assert.equal(appleScriptArgs('return 1', ['a\0b']).at(-1), 'ab')
})

test('AppleScript values follow the script instead of joining it', () => {
  assert.deepEqual(appleScriptArgs(['on run argv', 'end run'], ['-e', '"']), [
    '-e', 'on run argv', '-e', 'end run', '--', '-e', '"'
  ])
  assert.deepEqual(appleScriptArgs('return 1'), ['-e', 'return 1'])
})

test('text reaches osascript unchanged', onMacos, async () => {
  const script = ['on run argv', 'return (item -2 of argv) & "|" & (item -1 of argv)', 'end run']
  for (const [name, text] of Object.entries(SAMPLES)) {
    const { stdout } = await execFileAsync('osascript', appleScriptArgs(script, [text, text]), { timeout: 60000 })
    assert.equal(stdout.replace(/\n$/, ''), `${text}|${text}`, name)
  }
})
