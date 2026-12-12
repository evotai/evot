/**
 * Pure viewmodel for the live multi-step checklist tray (`stepTray`) rendered
 * directly beneath the merged spinner line during multi-step runs:
 *
 *   ✻ 0/4 steps · Running command…
 *     ⎿  ✓ Completed step title       (green check + dim text)
 *        ● Active step title          (solid accent dot + accent text; several may be active)
 *        ○ Pending step title         (hollow muted circle + default text)
 *        – Skipped step title         (muted dash + dim text)
 *        ✗ Failed step title          (red cross + default text)
 *
 * Glyph set matches agy CLI's `stepTray.renderTreeRows` (✓ ● ○ – ✗).
 */

import { getTheme } from '../../ui/theme/index.js'
import {
  formatStepProgressLabel,
  isStepTrayOpen,
  stepTrayWindowRange,
  type StepItem,
} from '../app/progress/step-tray.js'
import { block, dim, line, plain, type StyledLine, type StyledSpan, type ViewBlock } from './types.js'
import { finiteSize, truncateToWidth } from './width.js'

export interface StepTrayRenderOptions {
  /**
   * When true, the caller merged `formatStepProgressLabel(steps)` onto the
   * spinner line directly above, so omit the duplicate header and blank gap.
   */
  readonly attachToSpinner?: boolean
  readonly maxRows?: number
}

const FIRST_ROW_PREFIX = '  ⎿  '
const CONTINUATION_PREFIX = '     '
const STANDALONE_HEADER_INDENT = '   '
const PREFIX_WIDTH = 5

export function buildStepTrayBlocks(
  steps: readonly StepItem[],
  active: boolean,
  columns: number,
  options: StepTrayRenderOptions = {},
): ViewBlock[] {
  if (!isStepTrayOpen(steps, active)) return []
  const width = finiteSize(columns, 80)
  const theme = getTheme()
  const win = stepTrayWindowRange(steps)
  const lines: StyledLine[] = []
  const attach = options.attachToSpinner === true

  if (!attach) {
    const header = formatStepProgressLabel(steps)
    lines.push(line(dim(`${STANDALONE_HEADER_INDENT}${truncateToWidth(header, Math.max(1, width - STANDALONE_HEADER_INDENT.length))}`)))
  }

  let firstRow = true
  const nextPrefix = (): StyledSpan => {
    if (firstRow) {
      firstRow = false
      return dim(FIRST_ROW_PREFIX)
    }
    return plain(CONTINUATION_PREFIX)
  }

  const rowTextBudget = Math.max(1, width - PREFIX_WIDTH)
  if (win.earlier > 0) {
    lines.push(line(nextPrefix(), dim(truncateToWidth(`⋮ ${win.earlier} earlier`, rowTextBudget))))
  }

  const titleBudget = Math.max(1, width - PREFIX_WIDTH - 2)
  for (let i = win.start; i < win.end; i++) {
    const step = steps[i]!
    lines.push(renderStepRow(step, nextPrefix(), titleBudget, theme))
  }

  if (win.more > 0) {
    lines.push(line(nextPrefix(), dim(truncateToWidth(`⋮ ${win.more} more`, rowTextBudget))))
  }

  const limit = options.maxRows
  if (limit !== undefined && limit < lines.length + (attach ? 0 : 1)) {
    // The progress counter already lives on the status row. Keep the
    // in-progress titles ahead of context or overflow indicators.
    if (limit <= 0) return []
    const current = steps.filter(s => s.status === 'in_progress')
    const focus = current.length ? current : steps.filter(s => s.status === 'failed' || s.status === 'pending')
    firstRow = true
    return [block(focus.slice(0, limit).map(step => renderStepRow(step, nextPrefix(), titleBudget, theme)))]
  }
  return [block(lines, attach ? 0 : 1)]
}

function renderStepRow(
  step: StepItem,
  prefix: StyledSpan,
  titleBudget: number,
  theme: ReturnType<typeof getTheme>,
): StyledLine {
  const title = truncateToWidth(step.title, titleBudget)
  let glyph: StyledSpan
  let text: StyledSpan
  switch (step.status) {
    case 'in_progress':
      glyph = { text: '● ', hex: theme.accentHex }
      text = { text: title, hex: theme.accentHex }
      break
    case 'done':
      glyph = { text: '✓ ', hex: theme.diffAddedFg }
      text = dim(title)
      break
    case 'skipped':
      glyph = { text: '– ', hex: theme.mutedHex }
      text = dim(title)
      break
    case 'failed':
      glyph = { text: '✗ ', hex: theme.errorHex }
      text = plain(title)
      break
    case 'pending':
    default:
      glyph = { text: '○ ', hex: theme.mutedHex }
      text = plain(title)
      break
  }
  return line(prefix, glyph, text)
}
