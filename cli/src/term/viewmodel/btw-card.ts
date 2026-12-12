/**
 * Pure viewmodel for the ephemeral `/btw` side-question card rendered above
 * the composer with a calm accent left rail (matching agy CLI's `btw.go`).
 */

import { getTheme } from '../../ui/theme/index.js'
import type { BtwState } from '../app/btw/session.js'
import { block, dim, line, plain, type StyledLine, type StyledSpan, type ViewBlock } from './types.js'
import { finiteSize, truncateToWidth } from './width.js'

const DEFAULT_COLLAPSED_LINES = 8
const RAIL_PREFIX = '  ┃ '
const RAIL_WIDTH = 4

export interface BtwCardOptions {
  /** Terminal height used to cap the card so expanding never pushes the composer off screen. */
  readonly rows?: number
  readonly maxRows?: number
}

function wrapPlainLines(text: string, width: number): string[] {
  const safeWidth = Math.max(8, width)
  const out: string[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    if (!rawLine) {
      out.push('')
      continue
    }
    let rest = rawLine
    while (rest.length > safeWidth) {
      let cut = rest.lastIndexOf(' ', safeWidth)
      if (cut < Math.floor(safeWidth / 2)) cut = safeWidth
      out.push(rest.slice(0, cut).trimEnd())
      rest = rest.slice(cut).trimStart()
    }
    if (rest) out.push(rest)
  }
  return out
}

export function buildBtwCardBlocks(
  state: BtwState | null,
  columns: number,
  options: BtwCardOptions = {},
): ViewBlock[] {
  if (!state) return []
  const width = finiteSize(columns, 80)
  const termRows = finiteSize(options.rows ?? 24, 24)
  const collapsedMax = Math.max(3, Math.min(DEFAULT_COLLAPSED_LINES, Math.floor(termRows * 0.3)))
  const expandedMax = Math.max(collapsedMax, Math.floor(termRows * 0.55))
  const contentWidth = Math.max(12, width - RAIL_WIDTH)
  const theme = getTheme()
  const railHex = state.status === 'error' ? theme.errorHex : theme.accentHex
  const rail = (): StyledSpan => ({ text: RAIL_PREFIX, hex: railHex })

  const lines: StyledLine[] = []
  const headerQuestion = truncateToWidth(state.question.replace(/\s+/g, ' ').trim(), Math.max(1, contentWidth - 6))
  lines.push(line(
    rail(),
    { text: 'btw', hex: railHex, bold: true },
    dim(` · ${headerQuestion}`),
  ))

  let canToggleExpand = false
  if (state.status === 'loading' && !state.answer.trim()) {
    lines.push(line(rail(), dim(truncateToWidth(state.activity ?? 'Thinking…', contentWidth))))
  } else if (state.status === 'error') {
    const errText = state.error || 'Side question failed'
    for (const row of wrapPlainLines(errText, contentWidth).slice(0, 4)) {
      lines.push(line(rail(), { text: truncateToWidth(row, contentWidth), hex: theme.errorHex }))
    }
  } else {
    const wrapped = wrapPlainLines(state.answer.trim(), contentWidth)
    canToggleExpand = wrapped.length > collapsedMax
    const budget = state.expanded ? expandedMax : collapsedMax
    const visible = wrapped.length > budget ? wrapped.slice(0, budget) : wrapped
    const overflow = wrapped.length - visible.length
    for (const row of visible) {
      lines.push(line(rail(), plain(truncateToWidth(row, contentWidth))))
    }
    if (overflow > 0) {
      lines.push(line(rail(), dim(`… +${overflow} more ${overflow === 1 ? 'line' : 'lines'}`)))
    }
  }

  const footerParts: string[] = []
  if (canToggleExpand) footerParts.push(state.expanded ? 'Tab to collapse' : 'Tab to expand')
  footerParts.push(state.status === 'loading' ? 'Esc to cancel' : 'Enter/Esc to dismiss')
  lines.push(line(rail(), dim(footerParts.join(' · '))))

  const limit = options.maxRows
  if (limit === undefined || limit >= lines.length + 1) return [block(lines, 1)]
  // The side question owns Esc even on a very short screen. Keep its header
  // visible; sacrifice padding and optional answer rows before the controls.
  if (limit <= 1) return [block([lines[0]!])]
  return [block([...lines.slice(0, limit - 1), lines.at(-1)!])]
}
