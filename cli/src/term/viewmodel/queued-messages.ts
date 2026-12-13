/**
 * Pure viewmodel for mid-stream queued user messages rendered immediately above
 * the composer's top border (agy-style pending prompt strip):
 *
 *   ▸ 这台机器上还有其他的在占cpu，你要注意
 *     └ Sending to agent...
 *
 * Each entry's status reflects its actual queue state rather than hardcoding
 * one label:
 *   - `now` (steering):       `Sending to agent...` in `theme.accentHex`
 *   - `after` (follow_up):    `Queued for next turn` (or `Queued after compaction`) in `theme.mutedHex`
 *   - `paused`:               `Paused · ctrl+g to resume` in `theme.accentHex`
 *
 * Shortcut hints (`esc pull back · ctrl+g manage`) live once on the composer's
 * bottom hint row instead of repeating here.
 */

import { getTheme } from '../../ui/theme/index.js'
import { block, dim, line, type StyledLine, type ViewBlock } from './types.js'
import { finiteSize, truncateToWidth } from './width.js'

export type QueuedMessageState = 'now' | 'after' | 'paused'

export interface QueuedMessageItem {
  readonly text: string
  readonly state: QueuedMessageState
}

export interface QueuedMessagesOptions {
  readonly maxVisible?: number
  readonly compacting?: boolean
  /** True when another live block sits directly above, avoiding an extra blank row. */
  readonly attachedAbove?: boolean
}

const LEAD_PREFIX = '▸ '
const LEAD_WIDTH = 2
const STATUS_PREFIX = '  └ '
const STATUS_PREFIX_WIDTH = 4
const LABEL_STATE_RE = /^\[(now|after|paused)\]\s*(.*)$/s

/** Parse a wire/peer label like `"[now] text"` into a structured queued item. */
export function parseQueuedMessageLabel(raw: string): QueuedMessageItem {
  const match = LABEL_STATE_RE.exec(raw)
  if (!match) return { state: 'now', text: raw }
  return { state: match[1] as QueuedMessageState, text: match[2]! }
}

/** Human-readable delivery status shown on the subordinate `└` row. */
export function queuedStatusLabel(
  state: QueuedMessageState,
  options: { compacting?: boolean } = {},
): string {
  switch (state) {
    case 'now':
      return 'Sending to agent...'
    case 'after':
      return options.compacting ? 'Queued after compaction' : 'Queued for next turn'
    case 'paused':
      return 'Paused · ctrl+g to resume'
  }
}

export function buildQueuedMessageBlocks(
  items: readonly QueuedMessageItem[],
  columns: number,
  options: QueuedMessagesOptions = {},
): ViewBlock[] {
  const maxVisible = Number.isFinite(options.maxVisible)
    ? Math.max(1, Math.floor(options.maxVisible!))
    : 3

  const normalized: QueuedMessageItem[] = []
  for (const item of items) {
    const text = item.text.replace(/\s+/g, ' ').trim()
    if (text) normalized.push({ text, state: item.state })
  }
  if (normalized.length === 0) return []

  const width = finiteSize(columns, 80)
  const theme = getTheme()
  const textBudget = Math.max(1, width - LEAD_WIDTH)
  const statusBudget = Math.max(1, width - STATUS_PREFIX_WIDTH)
  const shown = normalized.slice(0, maxVisible)
  const lines: StyledLine[] = []

  for (const entry of shown) {
    lines.push(line(
      { text: LEAD_PREFIX, hex: theme.mutedHex },
      { text: truncateToWidth(entry.text, textBudget), hex: theme.panelMutedFg },
    ))
    const statusText = truncateToWidth(
      queuedStatusLabel(entry.state, { compacting: options.compacting }),
      statusBudget,
    )
    const statusHex = entry.state === 'after' ? theme.mutedHex : theme.accentHex
    lines.push(line(
      { text: STATUS_PREFIX, hex: theme.mutedHex },
      { text: statusText, hex: statusHex },
    ))
  }

  const hidden = normalized.length - shown.length
  if (hidden > 0) {
    lines.push(line(dim(truncateToWidth(`  ↓ ${hidden} more queued`, width))))
  }

  return [block(lines, options.attachedAbove ? 0 : 1)]
}
