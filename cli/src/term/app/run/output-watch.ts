/** Filesystem-driven output updates. Idle subscriptions never schedule reads. */
import { statSync, watch, type FSWatcher } from 'node:fs'
import { basename, dirname } from 'node:path'

// Bun's fs.watch suppresses same-path, same-kind events within 1 ms. Reading
// in setImmediate can sample the first write *inside* that window and never
// hear about the last. Sample after the window, at most once per display frame.
// Keep the first deadline: continuous output must still reach the panel.
const OUTPUT_BATCH_MS = 16

export function watchOutputFile(path: string, changed: () => void, failed: (error: Error) => void): () => void {
  let closed = false
  let pending: ReturnType<typeof setTimeout> | undefined
  let file: FSWatcher | undefined
  let identity: {dev: number; ino: number} | undefined
  let dirty = false
  let trailingCheck = false
  const name = basename(path)
  function reconcile() {
    if (closed) return
    try {
      const stat = statSync(path, { throwIfNoEntry: false })
      if (stat && (!file || stat.dev !== identity?.dev || stat.ino !== identity?.ino)) {
        // A file and its parent can both signal the same write. Don't tear down
        // the inode subscription unless the directory entry actually changed.
        const next = watch(path, { persistent: false }, () => notify(true))
        next.on('error', error => { if (!closed && file === next) failed(error) })
        file?.close()
        file = next
        identity = stat
        return true
      } else if (!stat && file) {
        file.close(); file = undefined; identity = undefined
        return true
      }
    } catch (error) {
      // The file may disappear between stat and watch; the parent stays subscribed.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  function notify(targetChanged: boolean) {
    if (closed) return
    dirty ||= targetChanged
    if (pending) {
      // A new event just before this batch fires opens its own suppression
      // window. Retain one trailing sample in case its final write is silent.
      trailingCheck ||= targetChanged
      return
    }
    pending = setTimeout(() => {
      pending = undefined
      if (closed) return
      let rebound
      try { rebound = reconcile() } catch (error) { failed(error instanceof Error ? error : new Error(String(error))); return }
      const refresh = rebound || dirty
      dirty = false
      if (trailingCheck) {
        trailingCheck = false
        notify(true)
      }
      if (refresh) changed()
    }, OUTPUT_BATCH_MS)
  }
  const directory = watch(dirname(path), { persistent: false }, (_event, entry) => {
    // A coalesced rename on macOS can name only the source (a sibling).
    // Check the target inode even then; unrelated writes don't redraw it.
    notify(entry === null || entry.toString() === name)
  })
  directory.on('error', error => { if (!closed) failed(error) })
  try { reconcile() } catch (error) { directory.close(); throw error }
  return () => {
    closed = true
    if (pending) clearTimeout(pending)
    file?.close()
    directory.close()
  }
}
