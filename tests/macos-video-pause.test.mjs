import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { AppDuckCoordinator } from '../src/app-ducking.mjs'
import { MacosVideoPauser, isYouTubeWebApp, windowShowsVideo } from '../src/macos-video-pause.mjs'

const YOUTUBE_APP = 'com.google.Chrome.app.agimnkijcaahngcdmfeangaknmldooml'

function fakePlayer(media) {
  const calls = []
  const player = async (command, ...args) => {
    await sleep(2)
    if (command === 'read') {
      return media
    }
    calls.push([command, ...args])
    return command === 'pause' ? { paused: true, position: 12.5 } : { resumed: true }
  }
  return { calls, player }
}

const settle = () => sleep(20)

test('pauses YouTube as an app and resumes it where it was', async () => {
  const { calls, player } = fakePlayer({ bundleId: YOUTUBE_APP, title: 'Cats', playing: true })
  const videos = new MacosVideoPauser({ player })
  videos.begin()
  videos.begin()
  await settle()
  await videos.resume()
  await videos.resume()
  assert.deepEqual(calls, [['pause', YOUTUBE_APP, 'Cats'], ['play', YOUTUBE_APP, 'Cats', 12.5]])
})

test('a browser tab counts only when a window shows the video', async () => {
  for (const [titles, expected] of [[['Cats - YouTube - Google Chrome'], 1], [['Inbox - Google Chrome'], 0]]) {
    const { calls, player } = fakePlayer({ bundleId: 'com.google.Chrome', title: 'Cats', playing: true })
    const videos = new MacosVideoPauser({ player, windowTitles: async () => titles })
    videos.begin()
    await settle()
    assert.equal(calls.length, expected, titles[0])
  }
})

test('leaves music, paused videos and unknown apps alone', async () => {
  for (const media of [
    null,
    { bundleId: 'com.spotify.client', title: 'Song', playing: true },
    { bundleId: YOUTUBE_APP, title: 'Cats', playing: false }
  ]) {
    const { calls, player } = fakePlayer(media)
    const videos = new MacosVideoPauser({ player })
    videos.begin()
    await settle()
    await videos.resume()
    assert.deepEqual(calls, [])
  }
})

test('a dictation that ends at once pauses nothing, or resumes what it paused', async () => {
  const early = fakePlayer({ bundleId: YOUTUBE_APP, title: 'Cats', playing: true })
  const videos = new MacosVideoPauser({ player: early.player })
  videos.begin()
  await videos.resume()
  assert.deepEqual(early.calls, [])

  videos.begin()
  while (!early.calls.length) {
    await sleep(1)
  }
  await videos.resume()
  assert.deepEqual(early.calls.map(([command]) => command), ['pause', 'play'])
})

test('a failing player never breaks ducking', async () => {
  const bridge = { calls: [], async duck() { this.calls.push('duck') }, async restore() { this.calls.push('restore') } }
  const videos = new MacosVideoPauser({ player: async () => { throw new Error('blocked') } })
  const duck = new AppDuckCoordinator({ bridge, videos })
  await duck.acquire('remote:pc', 0.3)
  await duck.release('remote:pc')
  assert.deepEqual(bridge.calls, ['duck', 'restore'])
})

test('a nearby dictation pauses once and resumes when the last one ends', async () => {
  const events = []
  const bridge = { async duck() { events.push('duck') }, async restore() { events.push('restore') } }
  const videos = { begin() { events.push('begin') }, async resume() { events.push('resume') } }
  const duck = new AppDuckCoordinator({ bridge, videos })
  await duck.acquire('remote:pc', 0.3)
  await duck.acquire('local', 0.3)
  await duck.release('local')
  assert.ok(!events.includes('resume'))
  await duck.release('remote:pc')
  assert.deepEqual(events.slice(0, 2), ['duck', 'begin'])
  assert.deepEqual(events.slice(-2), ['resume', 'restore'])
})

test('recognises the video sites and the YouTube app', () => {
  assert.ok(windowShowsVideo('(3) Cats - YouTube - Vivaldi', 'Cats'))
  assert.ok(windowShowsVideo('Cats on Vimeo', 'Cats'))
  assert.ok(!windowShowsVideo('Cats - YouTube Music', 'Cats'))
  assert.ok(!windowShowsVideo('Cats - YouTube', ''))
  assert.ok(isYouTubeWebApp('com.vivaldi.Vivaldi.app.agimnkijcaahngcdmfeangaknmldooml'))
  assert.ok(!isYouTubeWebApp('com.vivaldi.Vivaldi.app.ompifgpmddkgmclendfeacglnodjjndh'))
})
