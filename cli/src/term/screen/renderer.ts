/**
 * TermRenderer — differential rendering engine for terminal output.
 *
 * Renders a full frame each cycle, diffs against the previous frame, and only
 * redraws changed lines. Uses synchronized output (DEC mode 2026) to eliminate
 * flicker.
 *
 * The cursor/viewport state machine follows pi-tui's renderer
 * (~/github/pi/packages/tui/src/tui.ts) with one deliberate divergence:
 *
 * Scrollback is append-only for in-place edits. pi clears the screen and
 * replays the whole frame whenever a row above the viewport changes, which yanks
 * a reader who scrolled up back to the bottom and destroys native scrollback and
 * any selection. Here an edit that leaves every row at its own index is left
 * stale instead, reported through the trace and diagnostics hooks.
 *
 * A commit is not permission to clear native history: stdout cannot tell us
 * whether someone is reading or selecting it. Leave hidden rows as painted
 * until history is explicitly invalidated. Geometry is
 * separate: a shrink that moves the caret above the physical viewport redraws
 * only the visible tail instead of replaying history to recover the editor.
 *
 * Resizing can retain native scrollback only when the terminal's physical rows
 * stay aligned with the producer frame (for example, widening short plain-text
 * lines). Once wrapping, full-width backgrounds, or viewport height can change
 * that alignment, the renderer rebuilds it with a full repaint. Repainting a
 * new logical tail over terminal-reflowed history corrupts both coordinates and
 * backgrounds, and subsequent differential frames cannot repair the result.
 */

import { CURSOR_MARKER, type RenderFrame, type RenderOverlay } from './render-frame.js'
import { performance } from 'node:perf_hooks'
import { overlaySize } from '../../ui/overlay-size.js'
import { normalizeTerminalOutput, wrapTextWithAnsi, visibleWidth } from '../../ui/wrap.js'

// --- Constants ---

const MIN_RENDER_INTERVAL_MS = 16
/**
 * Upper bounds on physical lines and UTF-8 bytes replayed into terminal
 * scrollback on a destructive `fullRender(true, ...)` (resize reflow, Ctrl+O,
 * secret erase).
 *
 * Synchronized output (DEC mode 2026) enforces a ~1s safety timeout in
 * xterm.js / VS Code Integrated Terminal, while `ptyHost` flow-controls heavy
 * truecolor diff output at ~700 KiB–1 MiB/s. Replaying 20,000 rows (10–25 MB)
 * blows past that timeout after ~1s, flashing back to early session history
 * and spending 20–30s crawling down to the latest conversation. Dual bounds of
 * 2,500 lines (~100 screens of plain diagnostic history) and 512 KiB (limiting
 * dense truecolor ANSI diffs) keep every destructive repaint inside one atomic
 * frame; full history remains accessible in `Ctrl+S` and `/log`.
 */
export const DEFAULT_MAX_FULL_RENDER_LINES = 2_500
export const DEFAULT_MAX_FULL_RENDER_BYTES = 512 * 1024
const SYNC_START = '\x1b[?2026h'
const SYNC_END = '\x1b[?2026l'
const CLEAR_LINE = '\x1b[2K'
const CLEAR_VIEWPORT = '\x1b[2J\x1b[H'
const CLEAR_SCREEN_AND_SCROLLBACK = `${CLEAR_VIEWPORT}\x1b[3J`
const SEGMENT_RESET = '\x1b[0m\x1b]8;;\x07'
const OSC133_MARKER = /\x1b\]133;[ABC]\x07/g
const HIDE_CURSOR = '\x1b[?25l'
const SHOW_CURSOR = '\x1b[?25h'
const NOWRAP = '\x1b[?7l'   // Disable auto-wrap (DECAWM off)
const WRAP = '\x1b[?7h'     // Re-enable auto-wrap

// --- Types ---

export interface RendererTraceEntry {
  schemaVersion: 1
  ts: string
  kind: 'frame'
  frame: number
  branch: string
  terminal: {
    columns: number
    rows: number
    term?: string
    program?: string
    programVersion?: string
  }
  frameState: {
    previousLines: number
    newLines: number
    maxLinesRenderedBefore: number
    maxLinesRenderedAfter: number
    previousViewportTopBefore: number
    previousViewportTopAfter: number
    hardwareCursorRowBefore: number
    hardwareCursorRowAfter: number
    cursorRow: number | null
    cursorColumn: number | null
    firstChanged: number | null
    lastChanged: number | null
    targetViewportTop: number
    maxVisibleWidth: number
    osc133Markers: number
    overwideLines: Array<{ row: number; width: number }>
    /** Changed rows above the viewport left unpainted in scrollback this frame. */
    staleScrollbackRows?: number
  }
  viewportTail?: string[]
  viewportPatch?: { start: number; lines: string[] }
  ansiWrites: string[]
}

/**
 * Always-on, cheap render events for post-hoc debugging. Destructive history
 * replays and viewport-only resize repaints are reported separately so a jump
 * can be attributed without a full trace.
 */
export type RendererDiagnostic =
  | {
    /** The screen and scrollback were cleared and the whole frame replayed. */
    kind: 'full_redraw'
    frame: number
    branch: string
    previousLines: number
    newLines: number
    viewportTop: number
    firstChanged: number | null
    columns: number
    rows: number
  }
  | {
    /** Only the visible viewport was repainted; native scrollback is retained. */
    kind: 'viewport_redraw'
    frame: number
    branch: string
    previousLines: number
    newLines: number
    viewportTop: number
    firstChanged: null
    columns: number
    rows: number
  }
  | {
    kind: 'stale_scrollback'
    frame: number
    staleRows: number
    firstChanged: number
    viewportTop: number
    previousLines: number
    newLines: number
  }

export interface TermRendererOptions {
  stdout?: NodeJS.WriteStream
  trace?: (entry: RendererTraceEntry) => void
  onDiagnostic?: (diagnostic: RendererDiagnostic) => void
  /** Maximum physical lines replayed when `fullRender` clears screen and scrollback. */
  maxFullRenderLines?: number
  /** Maximum UTF-8 bytes replayed when `fullRender` clears screen and scrollback. */
  maxFullRenderBytes?: number
}

// --- Renderer ---

export class TermRenderer {
  private stdout: NodeJS.WriteStream
  private trace: ((entry: RendererTraceEntry) => void) | null
  private onDiagnostic: ((diagnostic: RendererDiagnostic) => void) | null
  private maxFullRenderLines: number
  private maxFullRenderBytes: number
  private traceWrites: string[] | null = null
  private pendingTraceWrites: string[] = []
  private frameNumber = 0
  private previousLines: string[] = []
  /**
   * Producer lines of the painted frame, parallel to `previousLines`. A
   * committed row whose producer string is the very same object as last frame
   * reuses its finalized text: history is append-only by contract, so the
   * transcript prefix costs nothing per frame instead of a marker scan, a tab
   * normalization and a fresh string per row.
   */
  private previousSourceLines: string[] = []
  /** Producer lines of the frame being finalized, adopted with `previousLines`. */
  private pendingSourceLines: string[] = []
  private previousWidth = 0
  private previousHeight = 0
  private hardwareCursorRow = 0
  private maxLinesRendered = 0
  private previousViewportTop = 0
  /** Logical frame length retained after a bottom-anchored tail first reaches the viewport end. */
  private trailingEdgeAnchorLength = 0
  /** `committedRows` of the frame currently painted. */
  private previousCommittedRows = Number.POSITIVE_INFINITY
  private invalidatedRows = new Set<number>()
  private scrollbackInvalidated = false
  /** Lowest logical row this renderer left unpainted in scrollback, if any. */
  private scrollbackStaleFrom: number | null = null
  private forcedRepaint = false

  // Render scheduling
  private renderCallback: (() => RenderFrame | string[]) | null = null
  private renderRequested = false
  private renderTimer: ReturnType<typeof setTimeout> | undefined
  private lastRenderAt = 0
  private destroyed = false
  private suspended = false
  private resumeRepaint = false

  // --- Constructor ---

  constructor(opts?: TermRendererOptions) {
    this.stdout = opts?.stdout ?? process.stdout
    this.trace = opts?.trace ?? null
    this.onDiagnostic = opts?.onDiagnostic ?? null
    this.maxFullRenderLines = opts?.maxFullRenderLines ?? DEFAULT_MAX_FULL_RENDER_LINES
    this.maxFullRenderBytes = opts?.maxFullRenderBytes ?? DEFAULT_MAX_FULL_RENDER_BYTES
  }

  // --- Accessors ---

  get termRows(): number {
    return safeDimension(this.stdout.rows, 24)
  }

  get termCols(): number {
    return safeDimension(this.stdout.columns, 80)
  }

  get viewportTop(): number {
    return this.previousViewportTop
  }

  /** At this geometry the top of the last frame is no longer addressable. */
  get frameStartsInScrollback(): boolean {
    return this.previousViewportTop > 0 && this.previousWidth === this.termCols && this.previousHeight === this.termRows
  }

  // --- Lifecycle ---

  init(): void {
    this.destroyed = false
    this.write(NOWRAP + HIDE_CURSOR)
    this.stdout.on('resize', this.onResize)
  }

  destroy(): void {
    if (this.destroyed) return
    this.renderRequested = false
    this.renderCallback = null
    if (this.renderTimer) {
      clearTimeout(this.renderTimer)
      this.renderTimer = undefined
    }
    // Move cursor below rendered content so shell prompt appears cleanly
    if (this.previousLines.length > 0) {
      const targetRow = this.previousLines.length
      const diff = targetRow - this.hardwareCursorRow
      if (diff > 0) this.write(`\x1b[${diff}B`)
      this.write('\r\n')
    }
    this.write(WRAP + SHOW_CURSOR)
    this.destroyed = true
    this.stdout.off('resize', this.onResize)
  }

  /** Release terminal ownership without destroying the frame callback. */
  suspend(): void {
    if (this.destroyed || this.suspended) return
    this.renderRequested = false
    if (this.renderTimer) { clearTimeout(this.renderTimer); this.renderTimer = undefined }
    this.write(WRAP + SHOW_CURSOR + '\r\n')
    this.suspended = true
  }

  resume(): void {
    if (this.destroyed || !this.suspended) return
    this.suspended = false
    this.write(NOWRAP + HIDE_CURSOR)
    this.resumeRepaint = true
    this.requestRender()
  }

  // --- Public API ---

  setRenderCallback(cb: () => RenderFrame | string[]): void {
    this.renderCallback = cb
  }

  /**
   * Force a repaint of every row from `startRow` down on the next frame.
   *
   * A native terminal selection is owned by the terminal, not by us: there is
   * no escape sequence to read or clear it. Rewriting the cells under it is the
   * only way to make it go, and a drag covers a range of rows, so repainting
   * just the caret row would leave the rest of the highlight on screen.
   *
   * Callers pass the first row of the live region. Committed transcript above
   * it is left alone: repainting scrollback on every keystroke would cost more
   * than the stale highlight there is worth.
   */
  invalidateRowsFrom(startRow: number): void {
    if (this.destroyed || this.previousLines.length === 0) return
    const from = Math.max(0, Math.min(startRow, this.previousLines.length - 1))
    for (let row = from; row < this.previousLines.length; row++) {
      this.invalidatedRows.add(row)
    }
    this.requestRender()
  }

  /**
   * Declare that committed rows above the viewport changed on purpose, so the
   * next frame may clear and replay history to make scrollback match.
   *
   * This is the only way a differential frame ever repaints scrollback. It is
   * for explicit actions whose whole point is to alter committed content — a
   * Ctrl+O expand toggle, or erasing a revealed secret in place — where a
   * stale copy in scrollback would defeat the action. Streaming layout changes
   * never call this; they leave scrollback alone (see the header comment).
   */
  invalidateScrollback(): void {
    if (this.destroyed) return
    this.scrollbackInvalidated = true
    this.requestRender()
  }

  /**
   * Drop `droppedRows` from the already-painted logical frame starting at
   * `preserveHeadRows` when an in-memory history trim removes old rows that
   * already sit strictly above the physical viewport.
   *
   * Keeps logical coordinates aligned with the untouched physical viewport so
   * trimming memory never triggers a destructive screen clear + history replay.
   */
  dropScrollbackPrefix(droppedRows: number, preserveHeadRows = 0): void {
    const drop = Math.trunc(droppedRows)
    const head = Math.max(0, Math.trunc(preserveHeadRows))
    if (this.destroyed || drop <= 0 || this.previousLines.length === 0) return
    if (head + drop > this.previousViewportTop || head + drop > this.previousLines.length) return
    this.previousLines.splice(head, drop)
    this.previousSourceLines.splice(head, drop)
    this.previousViewportTop -= drop
    this.hardwareCursorRow = Math.max(0, this.hardwareCursorRow - drop)
    this.maxLinesRendered = Math.max(this.previousLines.length, this.maxLinesRendered - drop)
    if (this.trailingEdgeAnchorLength > 0) {
      this.trailingEdgeAnchorLength = Math.max(0, this.trailingEdgeAnchorLength - drop)
    }
    if (Number.isFinite(this.previousCommittedRows)) {
      this.previousCommittedRows = Math.max(head, this.previousCommittedRows - drop)
    }
    if (this.invalidatedRows.size > 0) {
      const shifted = new Set<number>()
      for (const row of this.invalidatedRows) {
        if (row < head) shifted.add(row)
        else if (row >= head + drop) shifted.add(row - drop)
      }
      this.invalidatedRows = shifted
    }
    if (this.scrollbackStaleFrom !== null) {
      if (this.scrollbackStaleFrom >= head + drop) this.scrollbackStaleFrom -= drop
      else if (this.scrollbackStaleFrom >= head) this.scrollbackStaleFrom = head
    }
  }

  requestRender(force = false): void {
    if (this.destroyed || this.suspended) return
    if (force) {
      this.previousLines = []
      this.previousSourceLines = []
      this.previousWidth = -1
      this.previousHeight = -1
      this.hardwareCursorRow = 0
      this.maxLinesRendered = 0
      this.previousViewportTop = 0
      this.trailingEdgeAnchorLength = 0
      this.invalidatedRows.clear()
      this.scrollbackInvalidated = false
      this.scrollbackStaleFrom = null
      this.previousCommittedRows = Number.POSITIVE_INFINITY
      // Reported as its own branch: a forced repaint reaches the same code path
      // as a resize, and a log that called it `width_change` would send the
      // next person debugging a jump after the wrong cause.
      this.forcedRepaint = true
      if (this.renderTimer) {
        clearTimeout(this.renderTimer)
        this.renderTimer = undefined
      }
      this.renderRequested = true
      process.nextTick(() => {
        if (this.destroyed || !this.renderRequested) return
        this.renderRequested = false
        this.lastRenderAt = performance.now()
        this.doRender()
      })
      return
    }
    if (this.renderRequested) return
    this.renderRequested = true
    process.nextTick(() => this.scheduleRender())
  }

  /**
   * Clear the viewport and scrollback. Used for /clear command.
   */
  clearScreen(): void {
    this.write(SYNC_START + CLEAR_SCREEN_AND_SCROLLBACK + SYNC_END)
    this.previousLines = []
    this.previousSourceLines = []
    this.hardwareCursorRow = 0
    this.maxLinesRendered = 0
    this.previousViewportTop = 0
    this.trailingEdgeAnchorLength = 0
    this.invalidatedRows.clear()
    this.scrollbackInvalidated = false
    this.scrollbackStaleFrom = null
    this.previousCommittedRows = Number.POSITIVE_INFINITY
    this.previousWidth = this.termCols
    this.previousHeight = this.termRows
  }

  // --- Private: scheduling ---

  private scheduleRender(): void {
    if (this.destroyed || this.suspended || this.renderTimer || !this.renderRequested) return
    const elapsed = performance.now() - this.lastRenderAt
    const delay = Math.max(0, MIN_RENDER_INTERVAL_MS - elapsed)
    this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined
      if (this.destroyed || !this.renderRequested) return
      this.renderRequested = false
      this.lastRenderAt = performance.now()
      this.doRender()
      if (this.renderRequested) this.scheduleRender()
    }, delay)
  }

  private onResize = (): void => {
    // Compare actual dimensions in doRender. A drag can emit many events, and
    // terminals also emit redundant events on focus/layout changes.
    this.requestRender()
  }

  /**
   * A viewport-only resize is safe only while physical row i still represents
   * logical row i. Native reflow is not observable through stdout, so anything
   * that could change the row mapping must establish a fresh full-render base.
   */
  private canPreserveScrollbackOnResize(
    newLines: string[],
    width: number,
    height: number,
    widthChanged: boolean,
    heightChanged: boolean,
  ): boolean {
    // With a scrollback buffer, height changes alter the terminal's physical
    // viewport origin independently of our logical `lines.length - height`.
    // If both frames fit on screen there is no off-screen history to misalign.
    if (heightChanged && (this.previousLines.length > this.previousHeight || newLines.length > height)) {
      return false
    }
    if (!widthChanged) return true

    // Rewrapped text and resized background padding must replace the old
    // physical rows, not coexist with terminal-reflowed copies of them.
    if (newLines.length !== this.previousLines.length) return false
    for (let row = 0; row < newLines.length; row++) {
      if (newLines[row] !== this.previousLines[row]) return false
      // On shrink, xterm and compatible terminals reflow rows whose content
      // exceeds the new width. On grow, our full-render/differential invariant
      // guarantees there are no native wrapped rows to join.
      if (width < this.previousWidth && visibleWidth(this.previousLines[row]!) > width) return false
    }
    return true
  }

  // --- Private: core render ---

  private doRender(): void {
    if (this.destroyed || this.suspended || !this.renderCallback) return

    const width = this.termCols
    const height = this.termRows
    const widthChanged = this.previousWidth !== 0 && this.previousWidth !== width
    const heightChanged = this.previousHeight !== 0 && this.previousHeight !== height
    if (this.trace) {
      this.traceWrites = this.pendingTraceWrites
      this.pendingTraceWrites = []
    }
    const frame = ++this.frameNumber
    const forced = this.forcedRepaint
    this.forcedRepaint = false
    const previousLineCount = this.previousLines.length
    const maxLinesRenderedBefore = this.maxLinesRendered
    const previousViewportTopBefore = this.previousViewportTop
    const hardwareCursorRowBefore = this.hardwareCursorRow

    // Get new frame from callback
    const raw = this.renderCallback()
    const rendered = Array.isArray(raw) ? { lines: raw } : raw
    // Read after the callback: layout may only discover mid-build that its
    // committed prefix reshaped, and that must apply to this frame.
    const repaintHistory = this.scrollbackInvalidated
    this.scrollbackInvalidated = false
    let baseLines = rendered.lines
    // Absent means the producer only appends, so the whole frame qualifies.
    const committedRows = rendered.committedRows === undefined
      ? Number.POSITIVE_INFINITY
      : Math.max(0, Math.trunc(rendered.committedRows))
    const previousCommittedRows = this.previousCommittedRows
    const sameGeometry = !widthChanged && !heightChanged && this.previousLines.length > 0 && !forced && !this.resumeRepaint
    const anchorStart = rendered.bottomAnchorStart
    const hasPinToBottom = Boolean(rendered.pinToViewportBottom)
      && !rendered.overlay?.bottomDocked
      && !rendered.overlay?.fullScreen
      && anchorStart !== undefined
      && Number.isFinite(anchorStart)
    const hasTailAnchor = !hasPinToBottom
      && Boolean(rendered.bottomAnchor)
      && anchorStart !== undefined
      && Number.isFinite(anchorStart)
    let pinInsertion = 0
    let pinPadding = 0
    let pinUnpaddedLength = baseLines.length
    let needsViewportRecovery = false
    let effectiveCommittedRows = committedRows
    if (hasPinToBottom) {
      const viewportTop = sameGeometry ? this.previousViewportTop : 0
      const insertion = Math.max(0, Math.min(Math.trunc(anchorStart), baseLines.length))
      needsViewportRecovery = sameGeometry && viewportTop > 0 && insertion <= viewportTop
      const targetLength = sameGeometry && !needsViewportRecovery
        ? Math.max(height, viewportTop + height)
        : height
      if (targetLength > baseLines.length) {
        pinInsertion = insertion
        pinPadding = targetLength - baseLines.length
        pinUnpaddedLength = baseLines.length
        const padding = Array.from({ length: pinPadding }, () => '')
        baseLines = [
          ...baseLines.slice(0, insertion),
          ...padding,
          ...baseLines.slice(insertion),
        ]
        effectiveCommittedRows = Math.min(effectiveCommittedRows, insertion)
      }
    } else if (hasTailAnchor) {
      // A resize establishes a new natural layout. Do not carry an anchor from
      // a differently-sized viewport unless the rebuilt frame reaches bottom.
      if (widthChanged || heightChanged) this.trailingEdgeAnchorLength = 0
      // Only durable rows may reach the bottom. A command window that scrolls
      // the frame past the viewport end is not the composer earning its place
      // there; when the window closes the composer must return to the content.
      const transientRows = Math.max(0, Math.trunc(rendered.transientRows ?? 0))
      const durableLength = Math.max(0, baseLines.length - transientRows)
      if (durableLength >= height) {
        this.trailingEdgeAnchorLength = Math.max(this.trailingEdgeAnchorLength, durableLength)
      } else if (this.trailingEdgeAnchorLength > baseLines.length) {
        // Keep committed content in place and absorb transient live-region
        // shrinkage immediately before that region. Padding the frame's top
        // would move history; padding its end would leave the composer high.
        const insertion = Math.max(0, Math.min(Math.trunc(anchorStart), baseLines.length))
        const padding = Array.from(
          { length: this.trailingEdgeAnchorLength - baseLines.length },
          () => '',
        )
        baseLines = [
          ...baseLines.slice(0, insertion),
          ...padding,
          ...baseLines.slice(insertion),
        ]
      }
    }
    // Rows committed in both frames may reuse last frame's finalized text.
    // Under an overlay, rows above the overlay's viewport origin remain reusable.
    let finalized: { lines: string[]; cursor: { row: number; col: number } | null }
    if (rendered.overlay) {
      const composited = this.compositeOverlay(baseLines, rendered.overlay, width, height, sameGeometry)
      const reusableRows = sameGeometry
        ? Math.min(effectiveCommittedRows, previousCommittedRows, composited.viewportStart, this.previousViewportTop, baseLines.length, this.previousLines.length)
        : 0
      this.previousCommittedRows = Math.min(effectiveCommittedRows, composited.viewportStart)
      finalized = this.finalizeLines(composited.lines, reusableRows, height)
    } else {
      const reusableRows = Math.min(effectiveCommittedRows, previousCommittedRows, baseLines.length, this.previousLines.length)
      this.previousCommittedRows = effectiveCommittedRows
      finalized = this.finalizeLines(baseLines, reusableRows, height)
    }
    let newLines = finalized.lines
    let cursorPos = finalized.cursor

    // Soft overwide-line guard: DECAWM is off, so overflows are silent. When
    // tracing or EVOT_DEBUG=1, surface them so layout bugs are not invisible.
    if (this.trace || process.env.EVOT_DEBUG === '1') {
      for (let row = 0; row < newLines.length; row++) {
        const lineWidth = visibleWidth(newLines[row]!)
        if (lineWidth > width && process.env.EVOT_DEBUG === '1') {
          process.stderr.write(
            `[evot] overwide render line row=${row} width=${lineWidth} > terminal=${width}\n`,
          )
        }
      }
    }

    let staleScrollbackRows = 0
    const traceFrame = (
      branch: string,
      firstChanged: number | null = null,
      lastChanged: number | null = null,
    ): void => {
      if (!this.trace) return
      const viewportTop = Math.max(0, newLines.length - height)
      const viewportTail = newLines.slice(viewportTop)
      const maxVisibleWidth = viewportTail.reduce(
        (max, line) => Math.max(max, visibleWidth(line)),
        0,
      )
      const osc133Markers = viewportTail.reduce(
        (count, line) => count + (line.match(OSC133_MARKER)?.length ?? 0),
        0,
      )
      const overwideLines: Array<{ row: number; width: number }> = []
      for (let row = 0; row < newLines.length; row++) {
        const lineWidth = visibleWidth(newLines[row]!)
        if (lineWidth > width) overwideLines.push({ row, width: lineWidth })
      }
      const differential = branch === 'differential_update'
        || branch === 'deleted_lines_diff'
        || branch === 'no_change'
      const patchStart = firstChanged ?? newLines.length
      const patchEnd = lastChanged === null
        ? patchStart
        : Math.min(lastChanged + 1, newLines.length)
      const entry: RendererTraceEntry = {
        schemaVersion: 1,
        ts: new Date().toISOString(),
        kind: 'frame',
        frame,
        branch,
        terminal: {
          columns: width,
          rows: height,
          term: process.env.TERM,
          program: process.env.TERM_PROGRAM,
          programVersion: process.env.TERM_PROGRAM_VERSION,
        },
        frameState: {
          previousLines: previousLineCount,
          newLines: newLines.length,
          maxLinesRenderedBefore,
          maxLinesRenderedAfter: this.maxLinesRendered,
          previousViewportTopBefore,
          previousViewportTopAfter: this.previousViewportTop,
          hardwareCursorRowBefore,
          hardwareCursorRowAfter: this.hardwareCursorRow,
          cursorRow: cursorPos?.row ?? null,
          cursorColumn: cursorPos?.col ?? null,
          firstChanged,
          lastChanged,
          targetViewportTop: viewportTop,
          maxVisibleWidth,
          osc133Markers,
          overwideLines,
          staleScrollbackRows,
        },
        ...(differential
          ? { viewportPatch: { start: patchStart, lines: newLines.slice(patchStart, patchEnd) } }
          : { viewportTail }),
        ansiWrites: this.traceWrites ?? [],
      }
      this.traceWrites = null
      try {
        this.trace(entry)
      } catch {
        // Diagnostics must never break rendering.
      }
    }

    // --- Full render helper (kept in lockstep with pi-tui) ---
    const fullRender = (clear: boolean, branch: string, firstChanged: number | null = null): void => {
      if (clear) this.diagnose({
        kind: 'full_redraw',
        frame,
        branch,
        previousLines: previousLineCount,
        newLines: newLines.length,
        viewportTop: previousViewportTopBefore,
        firstChanged,
        columns: width,
        rows: height,
      })
      let buffer = SYNC_START + HIDE_CURSOR
      if (clear) buffer += CLEAR_SCREEN_AND_SCROLLBACK
      let startRow = 0
      if (clear && newLines.length > height) {
        const minRow = Math.max(0, newLines.length - Math.max(height, this.maxFullRenderLines))
        let bytes = 0
        startRow = newLines.length
        while (startRow > minRow) {
          const nextBytes = bytes + Buffer.byteLength(newLines[startRow - 1]!) + 2
          if (nextBytes > this.maxFullRenderBytes && newLines.length - startRow >= height) break
          bytes = nextBytes
          startRow--
        }
      }
      for (let i = startRow; i < newLines.length; i++) {
        if (i > startRow) buffer += '\r\n'
        buffer += newLines[i]
      }
      this.hardwareCursorRow = Math.max(0, newLines.length - 1)
      this.maxLinesRendered = clear ? newLines.length : Math.max(this.maxLinesRendered, newLines.length)
      const bufferLength = Math.max(height, newLines.length)
      this.previousViewportTop = Math.max(0, bufferLength - height)
      this.adoptFrame(newLines)
      this.previousWidth = width
      this.previousHeight = height
      this.scrollbackStaleFrom = null
      buffer += this.hardwareCursorSequence(cursorPos, newLines.length) + SYNC_END
      this.write(buffer)
      traceFrame(branch)
    }

    const viewportRender = (branch: string, firstChanged: number | null = null): void => {
      this.diagnose({
        kind: 'viewport_redraw', frame, branch, previousLines: previousLineCount,
        newLines: newLines.length, viewportTop: previousViewportTopBefore,
        firstChanged: null, columns: width, rows: height,
      })
      const viewportTop = Math.max(0, newLines.length - height)
      // ED 2 can promote the old visible screen into tmux history. Repaint
      // addressable rows in place instead: CSI B clamps rather than scrolling,
      // and EL removes old tails without touching native history.
      let buffer = SYNC_START + HIDE_CURSOR + '\x1b[H'
      for (let row = 0; row < height; row++) {
        if (row > 0) buffer += '\x1b[1B'
        buffer += `\r${CLEAR_LINE}${newLines[viewportTop + row] ?? ''}`
      }
      const trailingRows = height - Math.max(1, Math.min(newLines.length, height))
      if (trailingRows > 0) buffer += `\x1b[${trailingRows}A`
      this.hardwareCursorRow = Math.max(0, newLines.length - 1)
      this.maxLinesRendered = newLines.length
      this.previousViewportTop = viewportTop
      this.previousWidth = width
      this.previousHeight = height
      this.adoptFrame(newLines)
      this.invalidatedRows.clear()
      // Repainting the visible screen does not repair retained history.
      buffer += this.hardwareCursorSequence(cursorPos, newLines.length) + SYNC_END
      this.write(buffer)
      traceFrame(branch, firstChanged)
    }

    // Shell output may have moved the cursor or changed the viewport while
    // suspended. Repaint addressable rows without deleting shell scrollback.
    if (this.resumeRepaint) {
      this.resumeRepaint = false
      viewportRender('resume')
      return
    }

    // First render
    if (this.previousLines.length === 0 && !widthChanged && !heightChanged) {
      fullRender(false, 'first_render')
      return
    }

    if (forced) {
      fullRender(true, 'forced_repaint')
      return
    }

    // Geometry changes may invalidate physical cursor coordinates as well as
    // the row mapping in native scrollback. Preserve the viewport-only path
    // only when that mapping is provably unchanged; otherwise rebuild a clean
    // physical base before resuming differential rendering.
    // Termux retains its differential height-only path for keyboard toggles.
    if (widthChanged || (heightChanged && !isTermuxSession())) {
      // An explicit history edit (for example erasing a revealed secret)
      // must still reach off-screen rows when it coincides with a resize.
      if (repaintHistory) {
        fullRender(true, 'history_invalidated')
        return
      }
      const branch = widthChanged ? 'width_change' : 'height_change'
      if (!this.canPreserveScrollbackOnResize(newLines, width, height, widthChanged, heightChanged)) {
        fullRender(true, branch)
        return
      }
      viewportRender(branch)
      return
    }

    // --- Differential render ---
    const previousBufferLength = this.previousHeight > 0
      ? this.previousViewportTop + this.previousHeight
      : height
    let prevViewportTop = heightChanged ? Math.max(0, previousBufferLength - height) : this.previousViewportTop
    let viewportTop = prevViewportTop
    let hardwareCursorRow = this.hardwareCursorRow

    // A visible shrink may lift the composer. Preserve physical scrollback
    // rather than clearing/replaying history just to put the footer at bottom.
    // The off-viewport/deletion guards below still handle unaddressable edits.

    const computeLineDiff = (targetRow: number): number => {
      const currentScreenRow = hardwareCursorRow - prevViewportTop
      const targetScreenRow = targetRow - viewportTop
      return targetScreenRow - currentScreenRow
    }

    // Consume explicit row invalidations with this frame. They force a repaint
    // even when the rendered bytes are unchanged (for example, to release a
    // native terminal selection covering the active input row).
    const invalidatedRows = this.invalidatedRows

    // Find first and last changed lines, tracking the addressable subrange in
    // the same pass. Rows above the viewport sit in terminal scrollback and
    // cannot be addressed, so their changes are counted but never painted.
    let firstChanged = -1
    let lastChanged = -1
    let firstVisibleChanged = -1
    let lastVisibleChanged = -1
    const dirtyRows = new Set<number>()
    const maxLines = Math.max(newLines.length, this.previousLines.length)
    for (let i = 0; i < maxLines; i++) {
      const oldLine = i < this.previousLines.length ? this.previousLines[i]! : ''
      const newLine = i < newLines.length ? newLines[i]! : ''
      const changed = cellsChanged(oldLine, newLine)
      if (!changed && !invalidatedRows.has(i)) continue
      if (firstChanged === -1) firstChanged = i
      lastChanged = i
      if (i < prevViewportTop) {
        staleScrollbackRows++
        continue
      }
      if (i < newLines.length) dirtyRows.add(i)
      if (firstVisibleChanged === -1) firstVisibleChanged = i
      lastVisibleChanged = i
    }
    invalidatedRows.clear()

    // Treat scrollback as append-only: leave unaddressable rows with their last
    // painted content and patch only the addressable ones. A streaming table
    // widening a column, or a finished thinking header, must never scroll a
    // reader back to the bottom or clear the terminal's history.
    //
    // An explicit invalidation is the exception. It must also repair rows this
    // renderer knowingly left behind on earlier frames: those rows have already
    // been adopted into previousLines, so they no longer show up as a diff and
    // would otherwise stay wrong for the rest of the session.
    if (repaintHistory && (staleScrollbackRows > 0 || this.scrollbackStaleFrom !== null)) {
      if (pinPadding > 0) {
        const needed = Math.max(0, height - pinUnpaddedLength)
        const excess = pinPadding - needed
        if (excess > 0) {
          newLines = [
            ...newLines.slice(0, pinInsertion),
            ...newLines.slice(pinInsertion + excess),
          ]
          this.pendingSourceLines = [
            ...this.pendingSourceLines.slice(0, pinInsertion),
            ...this.pendingSourceLines.slice(pinInsertion + excess),
          ]
          if (cursorPos && cursorPos.row >= pinInsertion + excess) {
            cursorPos = { row: cursorPos.row - excess, col: cursorPos.col }
          }
        }
      }
      fullRender(true, 'history_invalidated', Math.min(
        firstChanged === -1 ? maxLines : firstChanged,
        this.scrollbackStaleFrom ?? maxLines,
      ))
      return
    }
    if (staleScrollbackRows > 0) {
      this.scrollbackStaleFrom = Math.min(this.scrollbackStaleFrom ?? firstChanged, firstChanged)
      this.diagnose({
        kind: 'stale_scrollback',
        frame,
        staleRows: staleScrollbackRows,
        firstChanged,
        viewportTop: prevViewportTop,
        previousLines: this.previousLines.length,
        newLines: newLines.length,
      })
      firstChanged = firstVisibleChanged
      lastChanged = lastVisibleChanged
    }

    // Relative cursor-up clamps at the terminal top if a transient window
    // collapses past the caret. Recover the visible tail before adopting such
    // coordinates, independently from repairing off-screen history.
    if (cursorPos && cursorPos.row < prevViewportTop) {
      viewportRender('cursor_recovery', firstChanged === -1 ? null : firstChanged)
      return
    }
    if (Math.max(0, newLines.length - 1) < prevViewportTop) {
      viewportRender('deleted_lines_above_viewport', firstChanged === -1 ? null : firstChanged)
      return
    }
    if (needsViewportRecovery) {
      viewportRender('bottom_pin_recovery', firstChanged === -1 ? null : firstChanged)
      return
    }

    const appendedLines = newLines.length > this.previousLines.length
    if (appendedLines) {
      if (firstChanged === -1) firstChanged = this.previousLines.length
      lastChanged = newLines.length - 1
    }
    const appendStart = appendedLines && firstChanged === this.previousLines.length && firstChanged > 0

    // No addressable changes. Adopt the new logical frame even when only
    // scrollback rows differ, so later diffs compare against what layout
    // currently produces rather than re-reporting the same stale rows.
    if (firstChanged === -1) {
      this.positionHardwareCursor(cursorPos, newLines.length)
      this.adoptFrame(newLines)
      this.previousWidth = width
      this.previousViewportTop = prevViewportTop
      this.previousHeight = height
      traceFrame('no_change')
      return
    }

    // All changes are in deleted lines (content shrunk)
    if (firstChanged >= newLines.length) {
      if (this.previousLines.length > newLines.length) {
        let buffer = SYNC_START + HIDE_CURSOR
        // Move to end of new content (clamp to 0 for empty content)
        const targetRow = Math.max(0, newLines.length - 1)
        if (targetRow < prevViewportTop) {
          viewportRender('deleted_lines_above_viewport', firstChanged)
          return
        }
        const lineDiff = computeLineDiff(targetRow)
        if (lineDiff > 0) buffer += `\x1b[${lineDiff}B`
        else if (lineDiff < 0) buffer += `\x1b[${-lineDiff}A`
        buffer += '\r'
        // Clear extra lines without scrolling
        const extraLines = this.previousLines.length - newLines.length
        if (extraLines > height) {
          viewportRender('deleted_lines_exceed_height', firstChanged)
          return
        }
        const clearStartOffset = newLines.length === 0 ? 0 : 1
        if (extraLines > 0 && clearStartOffset > 0) buffer += `\x1b[${clearStartOffset}B`
        for (let i = 0; i < extraLines; i++) {
          buffer += `\r${CLEAR_LINE}`
          if (i < extraLines - 1) buffer += '\x1b[1B'
        }
        const moveBack = Math.max(0, extraLines - 1 + clearStartOffset)
        if (moveBack > 0) buffer += `\x1b[${moveBack}A`
        this.hardwareCursorRow = targetRow
        buffer += this.hardwareCursorSequence(cursorPos, newLines.length) + SYNC_END
        this.write(buffer)
      }
      this.adoptFrame(newLines)
      this.previousWidth = width
      this.previousHeight = height
      this.previousViewportTop = prevViewportTop
      traceFrame('deleted_lines_diff', firstChanged, lastChanged)
      return
    }

    // --- Build differential update buffer ---
    let buffer = SYNC_START + HIDE_CURSOR
    const prevViewportBottom = prevViewportTop + height - 1
    const moveTargetRow = appendStart ? firstChanged - 1 : firstChanged

    // If target is below visible viewport, scroll down. Use a normal hardware
    // scroll (CRLF) so completed output settles into the terminal's real
    // scrollback — selection and scrollback stay consistent. This matches pi's
    // renderer; an in-place repaint here would desync the on-screen window from
    // the terminal's scrollback and make a selection jump on scroll.
    if (moveTargetRow > prevViewportBottom) {
      const currentScreenRow = Math.max(0, Math.min(height - 1, hardwareCursorRow - prevViewportTop))
      const moveToBottom = height - 1 - currentScreenRow
      if (moveToBottom > 0) buffer += `\x1b[${moveToBottom}B`
      const scroll = moveTargetRow - prevViewportBottom
      buffer += '\r\n'.repeat(scroll)
      prevViewportTop += scroll
      viewportTop += scroll
      hardwareCursorRow = moveTargetRow
    }

    // Move cursor to first changed line
    const lineDiff = computeLineDiff(moveTargetRow)
    if (lineDiff > 0) buffer += `\x1b[${lineDiff}B`
    else if (lineDiff < 0) buffer += `\x1b[${-lineDiff}A`

    buffer += appendStart ? '\r\n' : '\r'

    // Paint only rows that actually changed (or were explicitly invalidated).
    // Rewriting unchanged rows in between with EL 2 clears any native mouse
    // selection sitting on them whenever both an upper row and the bottom
    // spinner update in the same frame.
    const renderEnd = Math.min(lastChanged, newLines.length - 1)
    let activeViewportBottom = Math.max(prevViewportTop + height - 1, firstChanged)
    let cursorRow = firstChanged
    buffer += CLEAR_LINE + newLines[firstChanged]
    for (let i = firstChanged + 1; i <= renderEnd; i++) {
      if (i <= activeViewportBottom) {
        if (i < this.previousLines.length && !dirtyRows.has(i)) continue
        const step = i - cursorRow
        buffer += `\x1b[${step}B\r${CLEAR_LINE}${newLines[i]}`
        cursorRow = i
      } else {
        if (cursorRow < activeViewportBottom) {
          buffer += `\x1b[${activeViewportBottom - cursorRow}B`
          cursorRow = activeViewportBottom
        }
        buffer += `\r\n${CLEAR_LINE}${newLines[i]}`
        activeViewportBottom = i
        cursorRow = i
      }
    }

    // Track where cursor ended up
    let finalCursorRow = cursorRow

    // If content shrunk, clear extra lines
    if (this.previousLines.length > newLines.length) {
      if (finalCursorRow < newLines.length - 1) {
        const moveDown = newLines.length - 1 - finalCursorRow
        buffer += `\x1b[${moveDown}B`
        finalCursorRow = newLines.length - 1
      }
      const extraLines = this.previousLines.length - newLines.length
      // These rows were already addressable in the previous frame. Moving
      // down clears them in place; CRLF at its last row would scroll history
      // unnecessarily and shift the reading position even without a full clear.
      const clearStartOffset = newLines.length === 0 ? 0 : 1
      if (clearStartOffset > 0) buffer += '\x1b[1B'
      for (let i = 0; i < extraLines; i++) {
        buffer += `\r${CLEAR_LINE}`
        if (i < extraLines - 1) buffer += '\x1b[1B'
      }
      const moveBack = extraLines - 1 + clearStartOffset
      if (moveBack > 0) buffer += `\x1b[${moveBack}A`
    }

    // Update state before encoding the final cursor move into the same frame.
    this.hardwareCursorRow = finalCursorRow
    this.maxLinesRendered = Math.max(this.maxLinesRendered, newLines.length)
    this.previousViewportTop = activeViewportBottom - height + 1
    this.adoptFrame(newLines)
    this.previousWidth = width
    this.previousHeight = height
    buffer += this.hardwareCursorSequence(cursorPos, newLines.length) + SYNC_END
    this.write(buffer)
    traceFrame('differential_update', firstChanged, lastChanged)
  }

  // --- Private: viewport overlays and cursor positioning ---

  /**
   * Composite modal content into the visible viewport without changing the
   * transcript's logical height. This follows pi's screen-relative overlay
   * model: long transcripts keep their length, while short frames are padded to
   * one terminal height only while the overlay is visible.
   */
  private compositeOverlay(
    baseLines: string[],
    overlay: RenderOverlay,
    width: number,
    height: number,
    sameGeometry: boolean,
  ): { lines: string[]; viewportStart: number } {
    const result = [...baseLines]
    // A prior in-place shrink leaves spare rows *below* the editor. The
    // physical viewport still starts at its old origin, not lines.length - height.
    const origin = sameGeometry ? this.previousViewportTop : 0
    const workingHeight = Math.max(result.length, origin + height)
    while (result.length < workingHeight) result.push('')

    const viewportStart = Math.max(0, workingHeight - height)
    for (let row = viewportStart; row < workingHeight; row++) {
      const line = result[row]!
      if (line.includes(CURSOR_MARKER)) result[row] = line.replaceAll(CURSOR_MARKER, '')
    }

    if (overlay.fullScreen) {
      for (let index = 0; index < height; index++) {
        result[viewportStart + index] = overlay.lines[index] ?? ''
      }
      return { lines: result, viewportStart }
    }

    if (overlay.bottomDocked) {
      const visibleOverlay = overlay.lines.length > height
        ? overlay.lines.slice(-height)
        : overlay.lines
      const startRow = viewportStart + Math.max(0, height - visibleOverlay.length)
      for (let index = 0; index < visibleOverlay.length; index++) {
        result[startRow + index] = visibleOverlay[index]!
      }
      return { lines: result, viewportStart }
    }

    const size = overlaySize(width, height)
    const wrapped = overlay.lines.flatMap(line => wrapTextWithAnsi(line, size.width))
    const visibleOverlay = wrapped.slice(0, size.height)
    const row = Math.max(0, Math.floor((height - visibleOverlay.length) / 2))

    // Centre the block, not each row. Per-line centring gives every row its own
    // left edge, which shifts rows against each other and destroys any column
    // alignment the overlay content built with padding.
    const blockWidth = visibleOverlay.reduce(
      (max, line) => Math.max(max, visibleWidth(line)),
      0,
    )
    const col = Math.max(0, Math.floor((width - Math.min(blockWidth, width)) / 2))
    for (let index = 0; index < visibleOverlay.length; index++) {
      result[viewportStart + row + index] = `${' '.repeat(col)}${visibleOverlay[index]!}`
    }
    return { lines: result, viewportStart }
  }

  /** Record the painted frame together with the producer lines it came from. */
  private adoptFrame(newLines: string[]): void {
    this.previousLines = newLines
    this.previousSourceLines = this.pendingSourceLines
  }

  /**
   * Turn producer lines into terminal rows: take the cursor position from the
   * last visible marker, strip every marker, normalize tabs and close each row
   * with a reset. Rows below `reusableRows` whose producer string is the same
   * object as in the painted frame keep their finalized text.
   */
  private finalizeLines(
    source: string[],
    reusableRows: number,
    height: number,
  ): { lines: string[]; cursor: { row: number; col: number } | null } {
    const lines = new Array<string>(source.length)
    const viewportTop = Math.max(0, source.length - height)
    let cursor: { row: number; col: number } | null = null
    for (let row = source.length - 1; row >= 0; row--) {
      const line = source[row]!
      if (row < reusableRows && line === this.previousSourceLines[row]) {
        lines[row] = this.previousLines[row]!
        continue
      }
      let text = line
      const markerIndex = text.indexOf(CURSOR_MARKER)
      if (markerIndex !== -1) {
        if (!cursor && row >= viewportTop) {
          const col = visibleWidth(text.slice(0, markerIndex))
          // Do not let CHA clamp an off-row marker onto unrelated text at the
          // terminal edge. Layout must provide an addressable cursor cell.
          if (col < this.termCols) cursor = { row, col }
        }
        // Internal hints must never escape, including hidden history markers
        // or multiple markers left by a composite frame. Last visible owner wins.
        text = text.replaceAll(CURSOR_MARKER, '')
      }
      lines[row] = normalizeTerminalOutput(text) + SEGMENT_RESET
    }
    // A copy: producers may edit their array in place between frames, and an
    // aliased reference would then agree with itself and hide the change.
    this.pendingSourceLines = source.slice()
    return { lines, cursor }
  }

  /** Position the terminal-owned cursor, also anchoring IME composition. */
  private positionHardwareCursor(cursorPos: { row: number; col: number } | null, totalLines: number): void {
    this.write(this.hardwareCursorSequence(cursorPos, totalLines))
  }

  /** Encode cursor placement inside the frame, before synchronized output ends. */
  private hardwareCursorSequence(cursorPos: { row: number; col: number } | null, totalLines: number): string {
    if (!cursorPos || totalLines <= 0) return HIDE_CURSOR
    const targetRow = Math.max(0, Math.min(cursorPos.row, totalLines - 1))
    const targetCol = Math.max(0, cursorPos.col)
    const rowDelta = targetRow - this.hardwareCursorRow
    let buffer = ''
    if (rowDelta > 0) buffer += `\x1b[${rowDelta}B`
    else if (rowDelta < 0) buffer += `\x1b[${-rowDelta}A`
    buffer += `\x1b[${targetCol + 1}G`
    buffer += SHOW_CURSOR
    this.hardwareCursorRow = targetRow
    return buffer
  }

  // --- Private: output ---

  private diagnose(diagnostic: RendererDiagnostic): void {
    if (!this.onDiagnostic) return
    try {
      this.onDiagnostic(diagnostic)
    } catch {
      // Diagnostics must never break rendering.
    }
  }

  private write(data: string): void {
    if (this.destroyed || this.suspended) return
    if (this.trace) {
      if (this.traceWrites) this.traceWrites.push(data)
      else this.pendingTraceWrites.push(data)
    }
    this.stdout.write(data)
  }
}

// --- Helpers ---

const OSC133_MARKERS = ['\x1b]133;A\x07', '\x1b]133;B\x07', '\x1b]133;C\x07'] as const

/**
 * True when `newLine` requires repainting `oldLine` on the terminal grid.
 *
 * While an assistant reply streams, the trailing line carries `133;B` + `133;C`
 * so committing a finished reply never diffs a row. Once a later line arrives,
 * the earlier line drops those zero-width markers without changing any visible
 * cell or style; rewriting it with EL 2 cannot un-send an OSC 133 mark and
 * would only wipe out a native mouse selection on the settled row.
 */
function cellsChanged(oldLine: string, newLine: string): boolean {
  if (oldLine === newLine) return false
  if (!oldLine.includes('\x1b]133;') && !newLine.includes('\x1b]133;')) return true
  if (oldLine.replace(OSC133_MARKER, '') !== newLine.replace(OSC133_MARKER, '')) return true
  for (const marker of OSC133_MARKERS) {
    if (newLine.includes(marker) && !oldLine.includes(marker)) return true
  }
  return false
}

function isTermuxSession(): boolean {
  return Boolean(process.env.TERMUX_VERSION)
}

function safeDimension(n: number | undefined, fallback: number): number {
  return n != null && Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}
