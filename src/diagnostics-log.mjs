import { mkdir, open } from 'node:fs/promises'
import path from 'node:path'

/**
 * Appends JSON lines to the diagnostics log through one handle kept open.
 *
 * Opening and closing the file for every line costs 160 ms or more on Windows
 * once the log reaches a few MB (it is likely rescanned on each close), and a
 * dictation writes several lines before its text is inserted.
 *
 * Returns append(entry): resolves once the line is written, never rejects.
 */
export function createDiagnosticsLog(filePath) {
  let handlePromise = null
  let queue = Promise.resolve()

  async function openLog() {
    await mkdir(path.dirname(filePath), { recursive: true })
    return await open(filePath, 'a')
  }

  async function write(line) {
    try {
      handlePromise ||= openLog()
      const handle = await handlePromise
      await handle.appendFile(line, 'utf8')
    } catch {
      // Diagnostics must never break a dictation; reopen on the next line.
      const failed = handlePromise
      handlePromise = null
      await failed?.then((handle) => handle.close()).catch(() => {})
    }
  }

  function append(entry) {
    const line = `${JSON.stringify(entry)}\n`
    queue = queue.then(() => write(line))
    return queue
  }

  async function close() {
    await queue
    const opened = handlePromise
    handlePromise = null
    await opened?.then((handle) => handle.close()).catch(() => {})
  }

  return { append, close }
}
