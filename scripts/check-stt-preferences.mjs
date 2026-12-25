// Regression checks for how stored Speech to Text preferences become the
// runtime the tray starts with. Run by scripts/check.mjs.
import assert from 'node:assert/strict'
import {
  SPEECH_EFFORT_HIGH,
  SPEECH_EFFORT_LOW,
  SPEECH_EFFORT_MID,
  STT_MODEL_ADVANCED,
  STT_MODEL_MIDDLE,
  STT_MODEL_PRECISE,
  STT_MODEL_TINY,
  DECLINED_LANGUAGE_CHOICE,
  newerLanguageChoice,
  onboardingSttModelPreference,
  startupSttRuntimePatch,
  sttLanguageChoice,
  sttLanguagesChangedAt,
  sttModelIsEnglishOnly,
  sttModelNameForPreference,
  sttModelPreferenceOptions
} from '../src/stt-preferences.mjs'

const checks = []
function check(name, run) {
  checks.push({ name, run })
}

// The 0.3.0 report: Precise stored with English and French, the config on
// small.en, and the tray came up on Advanced.
check('a stored multilingual Precise model wins over the configured model', () => {
  const patch = startupSttRuntimePatch({
    sttDevice: 'gpu',
    sttModel: 'precise',
    sttLanguages: ['en', 'fr']
  }, 'small.en')
  assert.deepEqual(patch, { device: 'cuda', computeType: 'float16', model: 'large-v3-turbo' })
})

check('a stored English-only model uses the English checkpoint', () => {
  assert.equal(startupSttRuntimePatch({ sttModel: 'precise', sttLanguages: ['en'] }, 'small.en').model, 'distil-large-v3.5')
  assert.equal(startupSttRuntimePatch({ sttModel: 'tiny', sttLanguages: [] }, 'small.en').model, 'tiny.en')
})

check('stored languages alone switch the configured tier to its multilingual checkpoint', () => {
  assert.deepEqual(startupSttRuntimePatch({ sttLanguages: ['fr'] }, 'small.en'), { model: 'small' })
  assert.deepEqual(startupSttRuntimePatch({ sttLanguages: ['fr'] }, ''), { model: 'base' })
})

check('nothing stored leaves the configured runtime alone', () => {
  assert.deepEqual(startupSttRuntimePatch({}, 'small.en'), {})
  assert.deepEqual(startupSttRuntimePatch({ sttDevice: 'cpu' }, 'small.en'), { device: 'cpu', computeType: 'int8' })
})

check('Quick Start keeps a stored model that matches the chosen effort', () => {
  assert.equal(onboardingSttModelPreference(SPEECH_EFFORT_HIGH, STT_MODEL_PRECISE), STT_MODEL_PRECISE)
  assert.equal(onboardingSttModelPreference(SPEECH_EFFORT_HIGH, STT_MODEL_ADVANCED), STT_MODEL_ADVANCED)
  assert.equal(onboardingSttModelPreference(SPEECH_EFFORT_LOW, STT_MODEL_TINY), STT_MODEL_TINY)
})

check('Quick Start falls back to the effort default otherwise', () => {
  assert.equal(onboardingSttModelPreference(SPEECH_EFFORT_HIGH, ''), STT_MODEL_ADVANCED)
  assert.equal(onboardingSttModelPreference(SPEECH_EFFORT_LOW, STT_MODEL_PRECISE), STT_MODEL_TINY)
  assert.equal(onboardingSttModelPreference(SPEECH_EFFORT_MID, STT_MODEL_PRECISE), STT_MODEL_MIDDLE)
  assert.equal(onboardingSttModelPreference('', ''), STT_MODEL_MIDDLE)
})

check('an English-only model is told apart from its multilingual counterpart', () => {
  for (const tier of sttModelPreferenceOptions()) {
    assert.equal(sttModelIsEnglishOnly(sttModelNameForPreference(tier, ['en'])), true, tier)
    assert.equal(sttModelIsEnglishOnly(sttModelNameForPreference(tier, ['en', 'fr'])), false, tier)
  }
  assert.equal(sttModelIsEnglishOnly(''), false)
})

check('the default English is not a choice, other undated languages are an old one', () => {
  assert.equal(sttLanguageChoice({}).changedAt, 0)
  assert.equal(sttLanguageChoice({ sttLanguages: ['en'] }).changedAt, 0)
  const undated = sttLanguageChoice({ sttLanguages: ['en', 'fr'] })
  const declined = sttLanguageChoice({ sttLanguages: ['en'], sttLanguagesChangedAt: DECLINED_LANGUAGE_CHOICE })
  assert.deepEqual(newerLanguageChoice(declined, undated), undated)
  assert.equal(newerLanguageChoice(undated, declined), null)
})

check('the latest language choice wins on both paired devices', () => {
  const older = { languages: ['en', 'fr'], changedAt: 100 }
  const newer = { languages: ['en'], changedAt: 200 }
  assert.deepEqual(newerLanguageChoice(older, newer), newer)
  assert.equal(newerLanguageChoice(newer, older), null)
  assert.equal(newerLanguageChoice(newer, { ...newer }), null)
  for (const bad of [null, {}, { languages: ['xx'], changedAt: 300 }, { languages: ['fr'], changedAt: 'soon' }]) {
    assert.equal(newerLanguageChoice(newer, bad), null)
  }
})

check('saving languages dates them only when they change, always forwards', () => {
  const stored = { sttLanguages: ['en', 'fr'], sttLanguagesChangedAt: 500 }
  assert.equal(sttLanguagesChangedAt(stored, ['fr', 'en'], 900), 500)
  assert.equal(sttLanguagesChangedAt(stored, ['fr'], 900), 900)
  assert.equal(sttLanguagesChangedAt(stored, ['fr'], 400), 501)
  assert.equal(sttLanguagesChangedAt({}, ['en'], 900), 900)
})

let failed = 0
for (const { name, run } of checks) {
  try {
    run()
  } catch (error) {
    failed += 1
    console.error(`[check] FAIL ${name}\n${error?.message || error}`)
  }
}
if (failed) {
  process.exitCode = 1
} else {
  console.log(`[check] Speech to Text preferences: ${checks.length} checks passed.`)
}
