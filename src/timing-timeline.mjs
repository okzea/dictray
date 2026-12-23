/**
 * The console timeline of one dictation: a table of steps, each with a bar
 * placed where it ran between the end of the recording and the inserted text.
 */

const ANSI = { green: '\u001b[32m', orange: '\u001b[33m', red: '\u001b[31m', dim: '\u001b[2m' }
const RESET = '\u001b[0m'
const LABEL_WIDTH = 24
const MS_WIDTH = 6
const SHARE_WIDTH = 5

function duration(value) {
  const ms = Number(value)
  return Number.isFinite(ms) && ms > 0 ? ms : 0
}

function severity(ms, [warnMs, badMs] = []) {
  if (badMs !== undefined && ms >= badMs) {
    return 'red'
  }
  return warnMs !== undefined && ms >= warnMs ? 'orange' : 'green'
}

/** Half-cell resolution; a step that ran always shows at least half a cell. */
function bar(startMs, ms, totalMs, width) {
  const halves = width * 2
  const start = Math.max(0, Math.min(halves - 1, Math.round((startMs / totalMs) * halves)))
  const end = Math.max(start + 1, Math.min(halves, Math.round(((startMs + ms) / totalMs) * halves)))
  let text = ''
  for (let cell = 0; cell * 2 < end; cell += 1) {
    const left = cell * 2 >= start && cell * 2 < end
    const right = cell * 2 + 1 >= start && cell * 2 + 1 < end
    text += left && right ? '█' : left ? '▌' : right ? '▐' : ' '
  }
  return text
}

function axis(totalMs, width) {
  const line = Array(width).fill(' ')
  const place = (text, column) => {
    [...text].forEach((char, index) => {
      line[column + index] = char
    })
  }
  const end = `${Math.round(totalMs)} ms`
  const middle = String(Math.round(totalMs / 2))
  place('0', 0)
  place(middle, Math.floor((width - middle.length) / 2))
  place(end, width - end.length)
  return line.join('')
}

/**
 * Lays the measured steps out in time. `marks` are performance.now() values:
 * stop (the recorder stopping, when known), submit (audio received), stt,
 * context, rewrite, focus and insert. Steps that did not run are left out.
 */
export function buildDictationSteps({ marks = {}, sttMs, sttDetail, contextMs, rewriteMs, focusMs, insertMs, insertDetail, totalMs } = {}) {
  const origin = Number.isFinite(marks.stop) ? marks.stop : marks.submit
  const handOverMs = marks.submit - origin
  const total = handOverMs + duration(totalMs)
  const at = (mark) => (Number.isFinite(mark) ? mark - origin : 0)
  const steps = []
  const add = (label, startMs, ms, limits, child = false) => {
    if (duration(ms) >= 0.5) {
      steps.push({ label, startMs, ms: duration(ms), limits, child })
    }
  }
  /** Children run one after the other; whatever they leave is their parent's rest. */
  const addChildren = (startMs, parentMs, children, restLabel) => {
    let cursor = startMs
    for (const [label, ms, limits] of children) {
      add(label, cursor, ms, limits, true)
      cursor += duration(ms)
    }
    add(restLabel, cursor, startMs + duration(parentMs) - cursor, undefined, true)
  }

  add('get the recording', 0, handOverMs, [60, 150])

  add('speech to text', at(marks.stt), sttMs, [350, 700])
  if (duration(sttDetail?.transcribe) && duration(sttDetail?.normalize)) {
    addChildren(at(marks.stt), sttMs, [
      ['prepare audio', sttDetail.normalize, [40, 100]],
      ['model', sttDetail.transcribe, [300, 600]]
    ], 'transfer')
  }

  // The target window is identified while recording; this is what was left of it.
  add('wait for window info', at(marks.context), contextMs, [40, 200])

  add('improve text', at(marks.rewrite), rewriteMs, [400, 900])
  // Long when the user was in another window: the paste waits for them.
  add('check window', at(marks.focus), focusMs, [40, 200])

  add('insert', at(marks.insert), insertMs, [100, 200])
  const helper = insertDetail?.helperDetail
  if (helper) {
    addChildren(at(marks.insert), insertMs, [
      ['find window', duration(helper.windowResolve) + duration(helper.elementResolve), [20, 60]],
      ['focus', helper.action?.focus ?? helper.action?.focusWindow, [40, 90]],
      ['set clipboard', helper.action?.clipboardSet, [40, 80]],
      ['paste', helper.action?.paste, [40, 80]],
      ['restore clipboard', helper.action?.clipboardPreserve ?? helper.action?.clipboardRestore, [50, 100]],
      ['press Enter', insertDetail.enter, [120, 200]]
    ], 'other')
  }

  return { steps, totalMs: total }
}

export function renderTimingTimeline({ steps = [], totalMs = 0, recordingMs = 0, method = 'none', note = '' } = {}, { color = false, columns = 100 } = {}) {
  const paint = (text, name) => (color && ANSI[name] ? `${ANSI[name]}${text}${RESET}` : text)
  const total = Math.max(1, totalMs)
  const width = Math.max(20, Math.min(60, columns - LABEL_WIDTH - MS_WIDTH - SHARE_WIDTH - 8))
  const lines = [
    `[dictray] ${(duration(recordingMs) / 1000).toFixed(1)} s dictation, done in ${paint(`${Math.round(total)} ms`, severity(total, [600, 1200]))} (${method})`,
    paint(`  ${'step'.padEnd(LABEL_WIDTH)}${'ms'.padStart(MS_WIDTH)}${'%'.padStart(SHARE_WIDTH)}  ${axis(total, width)}`, 'dim')
  ]
  for (const step of steps) {
    const label = `${step.child ? '  ' : ''}${step.label}`.padEnd(LABEL_WIDTH)
    const ms = String(Math.round(step.ms)).padStart(MS_WIDTH)
    const share = String(Math.round((step.ms / total) * 100)).padStart(SHARE_WIDTH)
    const level = step.limits ? severity(step.ms, step.limits) : 'dim'
    lines.push(`  ${step.child ? paint(label, 'dim') : label}${paint(ms, level)}${paint(share, 'dim')}  ${paint(bar(step.startMs, step.ms, total, width), level)}`)
  }
  if (note) {
    lines.push(`  note: ${note}`)
  }
  return lines.join('\n')
}
