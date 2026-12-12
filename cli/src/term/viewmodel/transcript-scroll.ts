/**
 * Full-viewport in-app transcript scrollback viewer.
 *
 * Mosh only synchronizes the visible viewport (no native terminal scrollback),
 * so users cannot swipe or scroll back through earlier turns natively. This
 * pure viewmodel slices `contentLines` to the physical viewport and draws a
 * compact 1-line status/hint bar at the bottom without disturbing scrollback.
 */

import { getTheme } from '../../ui/theme/index.js'
import { styledLineToAnsi, type StyledSpan } from './types.js'
import { finiteSize, spansWidth, truncateSpansToWidth } from './width.js'

export interface TranscriptScrollView {
  lines: string[]
  top: number
  maxTop: number
  bodyHeight: number
}

export function transcriptScrollGeometry(totalLines: number, rows: number): { bodyHeight: number; maxTop: number } {
  const height = Math.max(1, finiteSize(rows, 24))
  const bodyHeight = Math.max(1, height - 1)
  const maxTop = Math.max(0, totalLines - bodyHeight)
  return { bodyHeight, maxTop }
}

export function buildTranscriptScrollOverlay(
  contentLines: readonly string[],
  requestedTop: number,
  columns: number,
  rows: number,
  expanded: boolean,
  status?: string,
): TranscriptScrollView {
  const width = Math.max(1, finiteSize(columns, 80))
  const height = Math.max(1, finiteSize(rows, 24))
  const { bodyHeight, maxTop } = transcriptScrollGeometry(contentLines.length, height)
  const top = Math.max(0, Math.min(Math.floor(requestedTop), maxTop))
  const visible = contentLines.slice(top, top + bodyHeight)
  while (visible.length < bodyHeight) visible.push('')

  const total = contentLines.length
  const firstRow = total > 0 ? top + 1 : 0
  const lastRow = Math.min(total, top + bodyHeight)
  const below = Math.max(0, maxTop - top)
  const { brandHex, selectionBgHex, selectionMutedHex } = getTheme()

  const left: StyledSpan[] = status ? [{ text: ` ${status}`, hex: brandHex, bg: selectionBgHex }] : [
    { text: ' Scroll ', hex: brandHex, bold: true, bg: selectionBgHex },
    { text: `${firstRow}–${lastRow}/${total}`, hex: selectionMutedHex, bg: selectionBgHex },
    ...(below > 0 ? [{ text: ` · ↓${below}`, hex: brandHex, bg: selectionBgHex }] : []),
  ]
  const rightCandidates = status ? [] : width >= 68
    ? [`[ ] requests · / search · r review · Ctrl+O ${expanded ? 'compact' : 'expand'} · Esc live `, '[ ] requests · / search · r review · Esc live ', '[ ] · / · r · Esc ']
    : width >= 46
      ? ['↑↓/PgUp/PgDn · Esc live ', '↑↓ · Esc live ', 'Esc ']
      : ['↑↓ · Esc live ', 'Esc ']

  const leftWidth = spansWidth(left)
  let barSpans: StyledSpan[] | null = null
  for (const candidate of rightCandidates) {
    const right: StyledSpan[] = [{ text: candidate, hex: selectionMutedHex, bg: selectionBgHex }]
    const rightWidth = spansWidth(right)
    if (leftWidth + 2 + rightWidth <= width) {
      barSpans = [
        ...left,
        { text: ' '.repeat(width - leftWidth - rightWidth), bg: selectionBgHex },
        ...right,
      ]
      break
    }
  }
  if (!barSpans) {
    const trimmed = truncateSpansToWidth(left, width)
    const pad = Math.max(0, width - spansWidth(trimmed))
    barSpans = [...trimmed, ...(pad > 0 ? [{ text: ' '.repeat(pad), bg: selectionBgHex }] : [])]
  }

  const bar = styledLineToAnsi({ spans: barSpans, bg: selectionBgHex })
  return {
    lines: height === 1 ? [bar] : [...visible, bar],
    top,
    maxTop,
    bodyHeight,
  }
}
