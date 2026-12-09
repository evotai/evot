/**
 * Breakpoint for narrow/mobile terminals (e.g., phone SSH/Mosh at 36–55 cols).
 *
 * Below this width, desktop TUI chrome (full-width padded tool slabs, boxed
 * Markdown tables, 3-row thinking windows, filler composer rows) crowds the
 * screen and breaks words mid-cell. Callers switch to a sleek compact layout
 * while keeping desktop terminals (>= 60 cols) unchanged.
 */
export const COMPACT_WIDTH_COLUMNS = 60

export function isCompactWidth(columns: number | undefined): boolean {
  return columns !== undefined && Number.isFinite(columns) && columns > 0 && columns < COMPACT_WIDTH_COLUMNS
}
