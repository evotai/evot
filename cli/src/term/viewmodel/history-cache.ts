/**
 * HistoryRenderCache — incremental flattening cache for committed REPL history.
 *
 * The REPL re-renders a full frame on every spinner tick, streaming delta, and
 * keystroke. Re-flattening the entire committed transcript (buildOutputBlocks +
 * blocksToLines) each frame is O(total history) and grows to 5–14 ms in long
 * sessions, which visibly stalls the just-sent message and keystroke echo.
 *
 * Committed history is only ever appended to or fully cleared/replaced — never
 * mutated in place. So the flattened ANSI lines are cached and extended in
 * place: each new commit flattens only its own lines and appends them, keeping
 * per-commit cost at O(new lines). A full rebuild happens only when the prefix
 * can change: an explicit reset (clear/replace), a view-mode or width change
 * (wrapping differs), or the history shrinking below what's cached.
 *
 * The incremental path carries the trailing `prevKind` forward so assistant
 * block-start dots and marginTop spacing match a full rebuild byte-for-byte.
 */

import type { OutputLine } from '../../render/output.js'
import { buildOutputBlocks } from './output.js'
import { blocksToLines } from './types.js'

export class HistoryRenderCache {
  private lines: string[] = []
  private count = 0
  requests: { row: number; index: number; request: OutputLine }[] = []
  private prevKind: string | undefined
  private dirty = true
  private columns = -1

  /** Mark the cache stale so the next sync does a full rebuild. Call after a
   *  clear or in-place replacement of the source history. */
  reset(): void {
    this.dirty = true
  }

  /** Number of source `OutputLine` items materialized in `lines`, or 0 when dirty. */
  get syncedCount(): number {
    return this.dirty ? 0 : this.count
  }

  /** Number of flattened physical rows currently cached, or 0 when dirty. */
  get renderedRowCount(): number {
    return this.dirty ? 0 : this.lines.length
  }

  /** True when the cache holds a clean render for `columns`. */
  isCleanFor(columns: number): boolean {
    return !this.dirty && this.columns === columns
  }

  /**
   * Kind of the last committed line as buildOutputBlocks will see it. The live
   * partial message must be laid out with this same context, otherwise the
   * commit that replaces it changes its first row (block-start dot, margin) and
   * shifts the whole message — an off-screen change for any tall reply.
   */
  get trailingKind(): string | undefined {
    return this.prevKind
  }

  /**
   * Reconcile the cache against the current committed history and return the
   * flattened ANSI lines. `columns` is the terminal width; a change forces a
   * full rebuild because wrapping differs.
   */
  sync(history: OutputLine[], columns: number): string[] {
    const needFullRebuild =
      this.dirty ||
      this.columns !== columns ||
      this.count > history.length

    if (needFullRebuild) {
      this.lines = []
      this.requests = []
      this.count = 0
      this.prevKind = undefined
      this.dirty = false
      this.columns = columns
    }
    if (this.count < history.length) {
      const newLines = history.slice(this.count)
      const blocks = buildOutputBlocks(newLines, { prevKind: this.prevKind, columns })
      let cursor = this.count
      const appended = blocksToLines(blocks, (request, row) => {
        const index = history.indexOf(request, cursor)
        this.requests.push({ row: this.lines.length + row, index, request })
        cursor = index + 1
      })
      for (const line of appended) this.lines.push(line)
      this.prevKind = advancePrevKind(this.prevKind, newLines)
      this.count = history.length
    }

    return this.lines
  }
}

/**
 * Advance the `prevKind` tracking state across a run of OutputLines, applying
 * the exact rule buildOutputBlocks uses: an empty assistant line that is not a
 * continuation spacer carries the prior kind forward instead of becoming
 * 'assistant'. Keeps the incremental cache's block-start detection in lockstep
 * with a full rebuild.
 */
export function advancePrevKind(prevKind: string | undefined, lines: OutputLine[]): string | undefined {
  let kind = prevKind
  for (const ol of lines) {
    if (ol.kind === 'assistant' && !ol.text) {
      kind = ol.isContinuationSpacer ? 'assistant' : kind
      continue
    }
    kind = ol.kind
  }
  return kind
}
