import { test } from 'node:test'
import assert from 'node:assert/strict'
import { askSpokenLanguages, parseSystemLanguages, pickedLanguageCodes } from '../src/language-prompt.mjs'

const OPTIONS = [
  { code: 'en', label: 'English' },
  { code: 'fr', label: 'French' },
  { code: 'es', label: 'Spanish' }
]

// Answers `defaults` and `osascript`, and records the dialog's arguments.
function fakeExec({ system, picked }) {
  const dialogs = []
  const execFile = (command, args, done) => {
    if (command.endsWith('defaults')) {
      done(system === undefined ? new Error('no such key') : null, system)
      return
    }
    dialogs.push(args.slice(4))
    done(null, picked)
  }
  return { dialogs, execFile }
}

test('system languages are read with or without a region or quotes', () => {
  assert.deepEqual(parseSystemLanguages('(\n    "en-TH"\n)\n'), ['en'])
  assert.deepEqual(parseSystemLanguages('(\n    "fr-FR",\n    en,\n    "zh-Hans-CN"\n)\n'), ['fr', 'en', 'zh'])
  assert.deepEqual(parseSystemLanguages(''), [])
})

test('several languages can be picked, and cancelling picks none', () => {
  assert.deepEqual(pickedLanguageCodes('French\nEnglish\n', OPTIONS), ['en', 'fr'])
  assert.deepEqual(pickedLanguageCodes('\n', OPTIONS), [])
})

test('the dialog starts with the languages of the Mac selected', async () => {
  const { dialogs, execFile } = fakeExec({ system: '(\n "fr-FR",\n "en-GB"\n)', picked: 'English\nFrench\n' })
  assert.deepEqual(await askSpokenLanguages({ options: OPTIONS, fallback: 'en', execFile }), ['en', 'fr'])
  assert.deepEqual(dialogs[0], ['2', 'English', 'French', 'English', 'French', 'Spanish'])
})

test('the fallback is selected when the Mac languages are unknown or not offered', async () => {
  for (const system of [undefined, '(\n "th-TH"\n)']) {
    const { dialogs, execFile } = fakeExec({ system, picked: '\n' })
    assert.deepEqual(await askSpokenLanguages({ options: OPTIONS, fallback: 'en', execFile }), [])
    assert.deepEqual(dialogs[0].slice(0, 2), ['1', 'English'])
  }
})
