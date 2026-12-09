import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { HeadlessGlobalShortcut } from '../src/host-runtime.mjs'

test('the headless shortcut shim survives the macOS Accessibility retry path', () => {
  const shortcut = new HeadlessGlobalShortcut()
  // On macOS and Windows register() is a no-op that returns false.
  shortcut.register('CommandOrControl+Space', () => {})
  // The retry timer unregisters the press-only fallback before restarting
  // the bridge; this threw "unregister is not a function" on macOS.
  assert.doesNotThrow(() => shortcut.unregister('CommandOrControl+Space'))
  assert.doesNotThrow(() => shortcut.unregister('never-registered'))
  assert.equal(shortcut.isRegistered('never-registered'), false)
  assert.doesNotThrow(() => shortcut.unregisterAll())
})

test('every globalShortcut method the tray calls exists on the headless shim', () => {
  const source = readFileSync(new URL('../tray/main.mjs', import.meta.url), 'utf8')
  const called = new Set([...source.matchAll(/globalShortcut\.(\w+)\(/g)].map((match) => match[1]))
  assert.ok(called.size > 0)
  const shortcut = new HeadlessGlobalShortcut()
  for (const method of called) {
    assert.equal(typeof shortcut[method], 'function', `HeadlessGlobalShortcut lacks ${method}()`)
  }
})
