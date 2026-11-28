import { expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { watchOutputFile } from '../../../src/term/app/run/output-watch.js'
import { readOutputTail } from '../../../src/term/app/run/output-tail.js'

test('output subscription receives writes and replacement without a polling timer', async () => {
  const root = mkdtempSync(join(tmpdir(), 'evot-output-watch-'))
  const path = join(root, 'output')
  writeFileSync(path, '')
  let resolveChange: (() => void) | undefined
  let rejectChange: ((error: Error) => void) | undefined
  let latest = ''
  let notifications = 0
  const close = watchOutputFile(path, () => {
    notifications++
    latest = readOutputTail(path)
    resolveChange?.()
  }, error => rejectChange?.(error))
  const change = async (expected: string, write: () => void) => {
    let timeout: ReturnType<typeof setTimeout> | undefined
    try {
      await new Promise<void>((resolve, reject) => {
        resolveChange = () => { if (latest === expected) resolve() }
        rejectChange = reject
        timeout = setTimeout(() => reject(new Error(`waiting for ${expected}; last notification read ${JSON.stringify(latest)}`)), 1500)
        write()
      })
    } finally { clearTimeout(timeout); resolveChange = undefined; rejectChange = undefined }
  }
  try {
    // fs.watch has no ready event. On macOS its first notification may be
    // missed during startup. Establish readiness through the watcher itself;
    // none of the writes under test are repeated or read by a polling loop.
    const prime = () => writeFileSync(path, 'ready')
    const priming = setInterval(prime, 25)
    try { await change('ready', prime) } finally { clearInterval(priming) }
    await change('ready hello', () => appendFileSync(path, ' hello'))
    expect(latest).toBe('ready hello')
    await change('replacement', () => { writeFileSync(join(root, 'new'), 'replacement'); renameSync(join(root, 'new'), path) })
    expect(latest).toBe('replacement')
    await change('truncated', () => writeFileSync(path, 'truncated'))
    expect(latest).toBe('truncated')
    // Each write starts as soon as the previous content was observed, including
    // on the replacement inode. Do not sleep between writes to dodge fs.watch coalescing.
    let expected = latest
    for (let i = 0; i < 8; i++) {
      expected += '.'
      await change(expected, () => appendFileSync(path, '.'))
    }
    // Allow the last event batch to drain; an idle subscription must not poll.
    await Bun.sleep(80)
    const idle = notifications
    await Bun.sleep(80)
    expect(notifications).toBe(idle)
    appendFileSync(path, 'closed')
    close()
    await Bun.sleep(40)
    expect(notifications).toBe(idle)
  } finally { close(); rmSync(root, { recursive: true, force: true }) }
})
