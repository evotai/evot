/** Data-only boundary between layout producers and terminal backends. */
export interface RenderOverlay {
  lines: string[]
  /** Paint across the full physical viewport without modal margins or centering. */
  fullScreen?: boolean
  /** Flow directly below base content, clamping to the bottom edge of the
   *  current physical viewport without scrolling history into scrollback. */
  bottomDocked?: boolean
}

export interface RenderFrame {
  lines: string[]
  /**
   * Leading rows that are append-only by index: a later frame may rewrite row
   * `i`'s text but must never insert or delete rows before it. Reshaping this
   * prefix requires an explicit `invalidateScrollback()`. Rows at or after this
   * index are the live region. Committing them does not rewrite native
   * scrollback. Defaults to the whole frame.
   */
  committedRows?: number
  /** Preserve the trailing edge only after durable content naturally reaches
   * the viewport bottom; this never initially pins a short conversation. */
  bottomAnchor?: boolean
  /** Boundary between committed content and the repaintable live region.
   * Anchored shrinkage is absorbed here rather than above all history. */
  bottomAnchorStart?: number
  /** Transient selector/ask rows can borrow space but cannot establish an
   * anchor. Closing a window must not leave a blank hole behind. */
  transientRows?: number
  overlay?: RenderOverlay
}

/** Zero-width native cursor/IME position. Interpreted and stripped by the backend. */
export const CURSOR_MARKER = '\x1b_pi:c\x07'
