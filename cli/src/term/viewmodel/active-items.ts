/**
 * Pure viewmodel for the inline active items strip directly beneath the
 * composer, aligned pixel-for-pixel with agy CLI's `ActiveItemsModel` +
 * `RenderBackgroundTaskRow`:
 *
 *   ────────────────────────────────────────────────────────── (composer bottom rule)
 *     ● [12:11:21] 20m timer running
 *     ● [10:30:13] ssh db0-aws 'set -uo pipefail ... running
 *   ────────────────────────────────────────────────────────── (closing rule)
 *
 * Color hierarchy (themed for both dark and light schemes):
 *   - `●` dot & `running` status word: warm theme accent (`theme.accentHex`)
 *   - `[HH:MM:SS]` timestamp: crisp default foreground (legible scan anchor)
 *   - command / timer label: calm muted gray (`theme.mutedHex`), truncated with `...`
 *   - status word sits inline right after the label with one space (never right-aligned)
 *   - focused row uses `▸ ` marker + `theme.selectionBgHex` fill
 */

import stringWidth from 'string-width'
import { getTheme } from '../../ui/theme/index.js'
import {
  activeItemsWindow,
  type ActiveItem,
  type ActiveItemsNavState,
} from '../app/background/active-items.js'
import { confirmationHint } from './confirmation-hint.js'
import { createFrame } from './frame.js'
import { block, dim, line, plain, type StyledLine, type StyledSpan, type ViewBlock } from './types.js'
import { finiteSize, spansWidth, truncateToWidth } from './width.js'

/** Format a Unix epoch ms timestamp as local `[HH:MM:SS]`. */
export function formatStartedClock(epochMs: number): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return ''
  const date = new Date(epochMs)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value: number) => String(value).padStart(2, '0')
  return `[${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}]`
}

/** Format a Unix epoch ms timestamp as local `YYYY-MM-DD HH:MM:SS`. */
export function formatStartedDateTime(epochMs: number): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return ''
  const date = new Date(epochMs)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/**
 * Truncate single-line command text using agy's exact `...` (3-dot) suffix so
 * long pipelines match `... running` cleanly within the available column budget.
 */
function truncateWithDots(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return ''
  if (stringWidth(text) <= maxWidth) return text
  if (maxWidth <= 3) return '.'.repeat(maxWidth)
  const budget = maxWidth - 3
  let width = 0
  let out = ''
  for (const ch of text) {
    const w = stringWidth(ch)
    if (width + w > budget) break
    out += ch
    width += w
  }
  return `${out}...`
}

function breathes(item: ActiveItem): boolean {
  return item.kind === 'shell' && item.tone !== 'muted' && !item.process.waiting_for_input && !item.process.is_daemon
}

/** Off-screen commands must not keep the idle terminal animating. */
export function hasBreathingDot(items: readonly ActiveItem[], nav: ActiveItemsNavState, rows: number): boolean {
  const { start, end } = activeItemsWindow(items, nav, rows)
  return items.slice(start, end).some(breathes)
}

/** Smoothly fade toward the themed background without ever losing the dot. */
function breathingAccent(nowMs: number, accent: string, background: string): string {
  const fade = 0.3 * (1 - Math.cos(2 * Math.PI * (nowMs % 2400) / 2400))
  return '#' + [1, 3, 5].map(offset => {
    const from = parseInt(accent.slice(offset, offset + 2), 16)
    const to = parseInt(background.slice(offset, offset + 2), 16)
    return Math.round(from + (to - from) * fade).toString(16).padStart(2, '0')
  }).join('')
}

export interface ActiveItemsViewOptions {
  readonly nowMs?: number
  readonly stopHint?: string
  readonly stopPending?: boolean
  /** Emit a closing full-width horizontal rule beneath the tray (agy layout). */
  readonly closingRule?: boolean
}

/** Total rows the active items strip will occupy at the current terminal height. */
export function activeItemsRowCount(
  items: readonly ActiveItem[],
  nav: ActiveItemsNavState,
  rows: number,
  options: ActiveItemsViewOptions = {},
): number {
  if (items.length === 0) return 0
  const safeRows = finiteSize(rows, 24)
  const frame = createFrame(80, { rows: safeRows })
  const win = activeItemsWindow(items, nav, safeRows)
  let count = win.end - win.start
  if (win.aboveCount > 0) count += 1
  if (win.belowCount > 0) count += 1
  if (options.closingRule !== false && frame.ruled) count += 1
  if (nav.focused || options.stopHint) count += 1
  return count
}

export function buildActiveItemsBlocks(
  items: readonly ActiveItem[],
  nav: ActiveItemsNavState,
  columns: number,
  rows: number,
  options: ActiveItemsViewOptions = {},
): ViewBlock[] {
  if (items.length === 0) return []
  const width = finiteSize(columns, 80)
  const safeRows = finiteSize(rows, 24)
  const frame = createFrame(width, { rows: safeRows })
  const win = activeItemsWindow(items, nav, safeRows)
  const lines: StyledLine[] = []
  const nowMs = options.nowMs ?? Date.now()

  if (win.aboveCount > 0) {
    lines.push(line(dim(`  ↑ ${win.aboveCount} more`)))
  }

  for (let i = win.start; i < win.end; i++) {
    const item = items[i]!
    const highlighted = nav.focused && i === win.selectedIndex
    lines.push(renderActiveItemRow(item, highlighted, width, nowMs))
  }

  if (win.belowCount > 0) {
    lines.push(line(dim(`  ↓ ${win.belowCount} more`)))
  }

  if (options.closingRule !== false && frame.ruled) {
    lines.push(frame.bottom())
  }

  if (nav.focused) {
    const selected = items[win.selectedIndex]
    const isSchedule = selected?.kind === 'timer' || selected?.kind === 'cron'
    const stopVerb = isSchedule ? 'cancel' : 'stop'
    const parts = [
      '↑/↓ select',
      isSchedule ? 'Enter view details' : 'Enter view output',
      ...(isSchedule ? ['r run now'] : []),
      `x ${stopVerb}`,
      ...(items.length > 1 ? ['X stop all'] : []),
      'Esc back to input',
    ]
    lines.push(line(dim(truncateToWidth(`  ${parts.join(' · ')}`, width))))
  } else if (options.stopHint) {
    lines.push(line(confirmationHint(truncateToWidth(`  ${options.stopHint}`, width), Boolean(options.stopPending))))
  }

  return [block(lines)]
}

function renderActiveItemRow(item: ActiveItem, highlighted: boolean, columns: number, nowMs: number): StyledLine {
  const theme = getTheme()
  const bg = highlighted ? theme.selectionBgHex : undefined
  const withBg = (span: StyledSpan): StyledSpan => (bg ? { ...span, bg } : span)

  const marker: StyledSpan = highlighted
    ? withBg({ text: '▸ ', hex: theme.brandHex, bold: true })
    : plain('  ')
  // agy renders both the running dot and status word in accent, escalating to
  // error/warning accent when the task is blocked waiting for stdin input.
  const statusHex = item.tone === 'warn' && item.process.waiting_for_input
    ? theme.errorHex
    : item.tone === 'muted'
      ? theme.mutedHex
      : theme.accentHex
  const dotHex = breathes(item) ? breathingAccent(nowMs, statusHex, bg ?? theme.panelBg) : statusHex
  const dot: StyledSpan = withBg({ text: '● ', hex: dotHex })
  const clock = formatStartedClock(item.startedAtMs)
  const clockSpans: StyledSpan[] = clock
    ? [withBg(highlighted ? { text: `${clock} `, hex: theme.panelFg } : plain(`${clock} `))]
    : []

  const suffixText = ` ${item.statusText}`
  const statusSpan: StyledSpan = withBg({ text: suffixText, hex: statusHex })

  const prefixSpans: StyledSpan[] = [marker, dot, ...clockSpans]
  const prefixWidth = spansWidth(prefixSpans)
  const suffixWidth = stringWidth(suffixText)
  const availableForLabel = columns - prefixWidth - suffixWidth

  let rowSpans: StyledSpan[]
  if (availableForLabel <= 0) {
    const room = Math.max(1, columns - prefixWidth)
    const fallback = truncateWithDots(item.label, room)
    const labelSpan = withBg({ text: fallback, hex: highlighted ? theme.selectionMutedHex : theme.mutedHex })
    rowSpans = [...prefixSpans, labelSpan]
  } else {
    const labelText = truncateWithDots(item.label, availableForLabel)
    const labelSpan = withBg({
      text: labelText,
      hex: highlighted ? theme.selectionMutedHex : theme.mutedHex,
    })
    rowSpans = [...prefixSpans, labelSpan, statusSpan]
  }

  if (bg) {
    const used = spansWidth(rowSpans)
    if (used < columns) {
      rowSpans.push({ text: ' '.repeat(columns - used), bg })
    }
    return { spans: rowSpans, bg }
  }
  return { spans: rowSpans }
}
