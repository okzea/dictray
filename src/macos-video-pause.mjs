import { execFile } from 'node:child_process'

// Since macOS 15.4 only Apple's own programs may read what is playing, so this
// runs in osascript. macOS names one current player, never a list.
//   read
//   pause <bundleId> <title>             only if that is still what plays
//   play <bundleId> <title> <position>   only if it is still paused there
const PLAYER_SCRIPT = `
ObjC.import('Foundation')
function run(argv) {
  $.NSBundle.bundleWithPath('/System/Library/PrivateFrameworks/MediaRemote.framework').load
  ObjC.bindFunction('MRMediaRemoteSendCommand', ['bool', ['int', 'id']])
  const PLAY = 0, PAUSE = 1
  const request = $.NSClassFromString('MRNowPlayingRequest')
  const wait = (seconds) => $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(seconds))
  const read = () => {
    const path = request.localNowPlayingPlayerPath
    const item = request.localNowPlayingItem
    if (path.isNil() || path.client.isNil() || item.isNil() || item.nowPlayingInfo.isNil()) return null
    const info = (key) => item.nowPlayingInfo.objectForKey('kMRMediaRemoteNowPlayingInfo' + key)
    const number = (key) => info(key).isNil() ? 0 : Number(ObjC.unwrap(info(key)))
    const playing = Boolean(request.localIsPlaying)
    const since = info('Timestamp').isNil() ? 0 : Date.now() / 1000 - info('Timestamp').timeIntervalSince1970
    return {
      bundleId: String(ObjC.unwrap(path.client.bundleIdentifier) || ''),
      title: String(ObjC.unwrap(info('Title')) || ''),
      playing,
      position: number('ElapsedTime') + (playing ? since * number('PlaybackRate') : 0)
    }
  }
  const [command, bundleId, title, position] = argv
  let now = read()
  if (command === 'read') return JSON.stringify(now)
  const same = () => now && now.bundleId === bundleId && now.title === title
  if (command === 'pause') {
    if (!same() || !now.playing) return JSON.stringify({ paused: false })
    $.MRMediaRemoteSendCommand(PAUSE, $())
    for (let tries = 0; tries < 30 && same() && now.playing; tries += 1) {
      wait(0.05)
      now = read()
    }
    if (!same() || now.playing) return JSON.stringify({ paused: false })
    // Players report the final position a moment after the pause.
    wait(0.25)
    now = read()
    return JSON.stringify({ paused: Boolean(same() && !now.playing), position: now ? now.position : 0 })
  }
  const untouched = same() && !now.playing && Math.abs(now.position - Number(position)) < 0.5
  if (untouched) $.MRMediaRemoteSendCommand(PLAY, $())
  return JSON.stringify({ resumed: Boolean(untouched) })
}
`

const BROWSERS = ['com.google.Chrome', 'com.vivaldi.Vivaldi', 'com.microsoft.edgemac', 'com.brave.Browser']
// Derived from the app's web address, so it is the same on every machine.
// YouTube Music has another one.
const YOUTUBE_WEB_APP_ID = 'agimnkijcaahngcdmfeangaknmldooml'
const VIDEO_SITE_SUFFIXES = [' - YouTube', ' on Vimeo', ' | Videos & Movies on Vimeo']

const compact = (value) => String(value || '').replace(/\s+/g, ' ').trim()

/** Whether the bundle id is YouTube installed as an app from one of the browsers. */
export function isYouTubeWebApp(bundleId) {
  return BROWSERS.some((browser) => bundleId === `${browser}.app.${YOUTUBE_WEB_APP_ID}`)
}

/**
 * Whether a window shows this video on a known video site, the same rule as on
 * Windows (VideoPause.cs): the tab on screen carries the video's title.
 */
export function windowShowsVideo(windowTitle, mediaTitle) {
  const media = compact(mediaTitle)
  let window = compact(windowTitle)
  if (!window.startsWith(media)) {
    window = window.replace(/^\(\d+\+?\)\s+/, '')
  }
  if (!media || !window.startsWith(media)) {
    return false
  }
  const site = window.slice(media.length)
  return VIDEO_SITE_SUFFIXES.some((suffix) => {
    // What follows is the browser's own part (" - Google Chrome").
    const rest = site.slice(suffix.length)
    return site.startsWith(suffix) && (!rest || (rest.startsWith(' ') && !/^ music/i.test(rest)))
  })
}

function runPlayer(...args) {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', PLAYER_SCRIPT, ...args.map(String)], { timeout: 5000 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(compact(stderr) || error.message))
        return
      }
      try {
        resolve(JSON.parse(stdout))
      } catch {
        reject(new Error(`Unreadable player reply: ${compact(stdout)}`))
      }
    })
  })
}

/**
 * Pauses the playing video while other apps are ducked, and resumes it only if
 * it is still as we left it. Anything not clearly a video is left to ducking.
 */
export class MacosVideoPauser {
  constructor({ windowTitles = async () => [], player = runPlayer, logger = () => {} } = {}) {
    this.windowTitles = windowTitles
    this.player = player
    this.logger = logger
    this.active = false
    this.held = null
    this.work = Promise.resolve()
  }

  /** Once per duck: a video the user starts again while dictating plays on. */
  begin() {
    if (this.active) {
      return
    }
    this.active = true
    this.work = this.work.then(() => this.pause()).catch((error) => {
      this.logger(`[dictray] Video pausing failed: ${error?.message || error}`)
    })
  }

  async resume() {
    this.active = false
    // A pause already on its way has to land first, or the video would stop
    // after we let go of it.
    this.work = this.work.then(async () => {
      const held = this.held
      this.held = null
      if (held) {
        await this.player('play', held.bundleId, held.title, held.position)
      }
    }).catch((error) => {
      this.logger(`[dictray] Resuming a video failed: ${error?.message || error}`)
    })
    await this.work
  }

  async pause() {
    const media = await this.player('read')
    if (!media?.playing || !await this.isVideo(media) || !this.active) {
      return
    }
    const result = await this.player('pause', media.bundleId, media.title)
    if (result?.paused) {
      this.held = { bundleId: media.bundleId, title: media.title, position: result.position }
    }
  }

  async isVideo({ bundleId, title }) {
    if (isYouTubeWebApp(bundleId)) {
      return true
    }
    if (!BROWSERS.includes(bundleId)) {
      return false
    }
    const titles = await this.windowTitles(bundleId)
    return titles.some((windowTitle) => windowShowsVideo(windowTitle, title))
  }
}
