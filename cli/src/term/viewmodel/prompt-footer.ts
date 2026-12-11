/**
 * The status line below the prompt editor.
 *
 * Everything on this line is optional except the working directory. Terminals
 * get narrow, so the footer picks the first layout in a fixed priority order
 * that fits the available columns, dropping detail rather than wrapping or
 * overflowing.
 */

import stringWidth from 'string-width'
import type { RemotePresence } from '../../features/remote/presence.js'
import { confirmationHint } from './confirmation-hint.js'
import { line, block, plain, dim, colored, type ViewBlock, type StyledLine, type StyledSpan } from './types.js'
import { finiteSize, spansWidth, truncateTailToWidth, truncateToWidth } from './width.js'
import { backgroundChipLabel, BACKGROUND_PANEL_HINT_CHORD } from '../app/background/background-panel.js'
import { createActiveItemsNavState, type ActiveItem, type ActiveItemsNavState } from '../app/background/active-items.js'
import { buildActiveItemsBlocks } from './active-items.js'
import { FORK_GLYPH, formatForkTrail } from './fork-trail.js'
import { GAUGE_CELL, effortCellHex, effortLabel } from './model-effort.js'
import { getTheme } from '../../ui/theme/index.js'

/** The subset of prompt state the footer reads. */
export interface PromptFooterVM {
  columns: number
  model: string
  provider: string
  thinkingLevel: string
  /** The active model's effort ladder; with it the footer draws a gauge. */
  thinkingLevels?: readonly string[]
  /** Marker for the next prompt's model while the server reports it
   *  temporarily unavailable; absent when usable. */
  modelAvailability?: string
  logMode: boolean
  dashboardUrl: string | null
  gatewayLabel?: string | null
  remotePresence?: RemotePresence
  cwd: string
  /** Fork ancestry titles, root → current; empty or absent for non-forks. */
  forkTrail?: string[]
  /** `☁` / `🌐` while the session is on the cloud; leads the location. */
  cloudBadge?: string
  gitBranch: string | null
  contextTokens: number
  contextWindow: number
  backgroundProcessCount: number
  /** Live active items rendered inline beneath the composer (agy ActiveItemsModel parity). */
  activeItems?: readonly ActiveItem[]
  /** Focus/selection/scroll state for the inline active items strip. */
  activeItemsNav?: ActiveItemsNavState
  /** Total running + recent tasks available in `/tasks` (for the right-side footer indicator). */
  totalBackgroundTasks?: number
  backgroundStopHint?: string
  backgroundStopPending?: boolean
  /** Terminal height for bounding the inline active items window. */
  rows?: number
  /**
   * True when ↓ at the prompt enters the active items strip or opens the panel.
   */
  backgroundPanelDownAvailable: boolean
}

export interface PromptFooterOptions {
  /**
   * True when the composer border above already names the input mode. The
   * footer then drops its `[log]` prefix rather than repeating the same word
   * two rows apart. It stays authoritative whenever nothing above it carries
   * the mode: overlays replace the composer, and short terminals drop the
   * border entirely.
   */
  modeShownAbove?: boolean
  /** True when `buildPromptBlocks` already mounted the inline active items tray right below the composer rule. */
  activeItemsRenderedAbove?: boolean
}

export function buildPromptFooterBlocks(
  input: PromptFooterVM,
  options: PromptFooterOptions = {},
): ViewBlock[] {
  const blocks: ViewBlock[] = []
  const columns = finiteSize(input.columns, 80)
  const rows = finiteSize(input.rows ?? 24, 24)
  if (!options.activeItemsRenderedAbove) {
    if (input.activeItems && input.activeItems.length > 0) {
      blocks.push(...buildActiveItemsBlocks(
        input.activeItems,
        input.activeItemsNav ?? createActiveItemsNavState(),
        columns,
        rows,
        { stopHint: input.backgroundStopHint, stopPending: input.backgroundStopPending },
      ))
    } else if (input.activeItems === undefined) {
      const chip = buildBackgroundChip(
        input.backgroundProcessCount,
        input.backgroundPanelDownAvailable,
        columns,
        input.backgroundStopHint,
        input.backgroundStopPending,
      )
      if (chip) blocks.push(block([chip]))
    }
  }
  blocks.push(buildFooter(input, columns, options.modeShownAbove ?? false))
  const trail = buildForkTrail(input.forkTrail ?? [], columns)
  if (trail) blocks.push(block([trail]))
  blocks.push(block([line(plain(''))]))
  return blocks
}

/**
 * The fork row under the status line: `└─ fork of <parent>`.
 *
 * It only exists for forked sessions and says just two things: this is a
 * fork, and what it hangs off. The edge glyph is the one the `/sessions`
 * graph uses, so the row reads in the same language as the tree there.
 */
function buildForkTrail(trail: readonly string[], columns: number): StyledLine | null {
  const prefix = `${FORK_GLYPH} `
  const text = formatForkTrail(trail, Math.max(1, columns - stringWidth(prefix)))
  if (!text) return null
  return line(colored(FORK_GLYPH, 'cyan'), dim(` ${text}`))
}

/**
 * The footer speaks in three tones and nothing else:
 *
 *   dim      facts that rarely change: cwd, model, context figures, dashboard
 *   runtime  things evot itself is doing right now: loop wait, background
 *            shells, connected Remote devices. One hue, the brand, so they
 *            read as one family
 *   warn     what needs the user: context pressure (yellow/red), loop about to
 *            wake (yellow), the next model reported unavailable (yellow)
 *
 * Anything else would be a fourth colour competing for the eye on a line that
 * is meant to be glanced at, not read.
 */
function runtime(text: string): StyledSpan {
  return { text, hex: getTheme().brandHex }
}

/**
 * The background-work chip above the footer.
 *
 * The count is the actionable part, so it carries the colour while the gesture
 * stays dim: the line is a pointer to the panel, not a status report.
 *
 * The label names the background because that is what the count means: it comes
 * from `runningCount()`, which counts only `RunningBackground` shells. A bare
 * "1 shell running" left the user to guess whether it referred to the command
 * they were watching in the foreground.
 *
 * ↓ is advertised whenever it is live, because it sits one key away from the
 * cursor. With text in the composer ↓ still moves the caret, so the chip falls
 * back to the count alone. Ctrl+T remains an unadvertised alternate shortcut.
 *
 * Narrowing sheds words in order of expendability: the gesture first, then the
 * word "background", and only then characters. Truncating the long label
 * directly produced "…ound shells running", which drops the count — the one
 * part of the line that is actionable.
 */
function buildBackgroundChip(
  count: number,
  downAvailable: boolean,
  columns: number,
  stopHint?: string,
  stopPending = false,
): StyledLine | null {
  if (count <= 0) return null
  const noun = count === 1 ? 'shell' : 'shells'
  const label = backgroundChipLabel(count)
  const shortLabel = `${count} ${noun} running`
  const hint = `${BACKGROUND_PANEL_HINT_CHORD} to manage`
  if (stopHint) {
    const manage = downAvailable ? ` · ${hint}` : ''
    const full = `${label} · ${stopHint}${manage}`
    const compact = `${count} bg · ${stopHint}`
    const text = stringWidth(full) <= columns ? full : stringWidth(`${label} · ${stopHint}`) <= columns
      ? `${label} · ${stopHint}` : compact
    const clipped = truncateToWidth(text, columns)
    const start = clipped.indexOf(stopHint)
    if (start < 0) return line(confirmationHint(truncateToWidth(stopHint, columns), stopPending))
    return line(
      runtime(clipped.slice(0, start)),
      confirmationHint(stopHint, stopPending),
      dim(clipped.slice(start + stopHint.length)),
    )
  }
  if (downAvailable && stringWidth(`${label} · ${hint}`) <= columns) {
    return line(runtime(label), dim(' · '), dim(hint))
  }
  if (stringWidth(label) <= columns) return line(runtime(label))
  if (stringWidth(shortLabel) <= columns) return line(runtime(shortLabel))
  return line(runtime(truncateTailToWidth(shortLabel, columns)))
}


function remoteStatus(presence: RemotePresence | undefined, columns: number): StyledSpan[] {
  if (!presence) return []
  const { phone, tablet, desktop, unknown } = presence
  const total = phone + tablet + desktop + unknown
  if (!total) return []
  const label = `Remote · ${total} online`
  const breakdown = [
    phone ? `${phone} phone${phone === 1 ? '' : 's'}` : '',
    tablet ? `${tablet} tablet${tablet === 1 ? '' : 's'}` : '',
    desktop ? `${desktop} PC${desktop === 1 ? '' : 's'}` : '',
    unknown ? `${unknown} unknown` : '',
  ].filter(Boolean).join(' · ')
  const detail = ` · ${breakdown}`
  const room = columns - 3 // one cell for the location and two for separation
  if (stringWidth(label + detail) <= room) return [runtime(label), dim(detail)]
  if (stringWidth(label) <= room) return [runtime(label)]
  const compact = `Remote ${total}`
  return stringWidth(compact) <= room ? [runtime(compact)] : []
}

function buildFooter(input: PromptFooterVM, columns: number, modeShownAbove: boolean): ViewBlock {
  const cloud = input.cloudBadge ? `${input.cloudBadge} ` : ''
  const modeWords = !modeShownAbove && input.logMode ? '[log] ' : ''
  const mode = `${cloud}${modeWords}`
  const cwd = compactCwd(input.cwd)
  const contextPercent = input.contextWindow > 0
    ? input.contextTokens / input.contextWindow * 100
    : 0
  const remote = remoteStatus(input.remotePresence, columns)

  for (const layout of FOOTER_LAYOUTS) {
    const candidate = buildFooterCandidate(input, mode, cwd, contextPercent, layout, columns, remote)
    if (footerCandidateWidth(candidate) <= columns) return block([renderFooterCandidate(candidate, columns)])
  }

  return block([line(dim(truncateTailToWidth(`${mode}${cwd}`, columns)))])
}

type FooterContextDetail = 'full' | 'compact' | 'hidden'

interface FooterLayout {
  dashboard: 'full' | 'port' | false
  context: FooterContextDetail
  branch: boolean
  thinking: boolean
  model: boolean
  truncateCwd: boolean
}

/** Widest first: the first entry that fits wins, so detail sheds in this order. */
const FOOTER_LAYOUTS: FooterLayout[] = [
  { dashboard: 'full', context: 'full', branch: true, thinking: true, model: true, truncateCwd: false },
  { dashboard: 'port', context: 'full', branch: true, thinking: true, model: true, truncateCwd: false },
  { dashboard: 'port', context: 'compact', branch: true, thinking: true, model: true, truncateCwd: false },
  { dashboard: 'port', context: 'compact', branch: false, thinking: true, model: true, truncateCwd: true },
  { dashboard: 'port', context: 'hidden', branch: false, thinking: true, model: true, truncateCwd: true },
  { dashboard: 'port', context: 'hidden', branch: false, thinking: false, model: true, truncateCwd: true },
  { dashboard: 'port', context: 'hidden', branch: false, thinking: false, model: false, truncateCwd: true },
  { dashboard: false, context: 'hidden', branch: false, thinking: false, model: false, truncateCwd: true },
]

interface FooterCandidate {
  left: StyledSpan[]
  right: StyledSpan[]
}

function buildFooterCandidate(
  input: PromptFooterVM,
  mode: string,
  cwd: string,
  contextPercent: number,
  layout: FooterLayout,
  columns: number,
  remote: StyledSpan[],
): FooterCandidate {
  const dashboard: StyledSpan[] = []
  if (layout.dashboard) {
    if (input.gatewayLabel) dashboard.push({ text: input.gatewayLabel, dim: true, link: input.dashboardUrl ?? undefined })
    if (input.dashboardUrl) {
      dashboard.push(dim(input.gatewayLabel ? ' │ Console ' : 'dashboard '))
      // On the host this is the configuration entry point. Prefer a copyable
      // URL even after cwd/model details shrink; abbreviate only as a last resort.
      const fullUrl = layout.dashboard === 'full' || (input.gatewayLabel && layout.model)
      const text = fullUrl ? input.dashboardUrl : dashboardPort(input.dashboardUrl)
      dashboard.push({ text, dim: true, link: input.dashboardUrl })
    }
  }
  const taskBadge = tasksFooterBadge(input)
  const rightGroups = [dashboard, remote, taskBadge].filter(group => group.length > 0)
  const right = rightGroups.flatMap((group, index) => index === 0 ? group : [dim(' │ '), ...group])

  const buildLeft = (location: string): StyledSpan[] => {
    const groups: StyledSpan[][] = [[dim(location)]]
    if (layout.model && input.model) {
      const identity: StyledSpan[] = [dim(input.model)]
      if (layout.thinking && input.thinkingLevel) {
        identity.push(dim(' • '), ...thinkingBadge(input.thinkingLevel, input.thinkingLevels))
      }
      if (input.modelAvailability) {
        identity.push(colored(` ⚠ ${input.modelAvailability}`, 'yellow'))
      }
      groups.push(identity)
    }
    if (layout.context !== 'hidden' && contextPercent > 0) {
      const warning = contextPercent > 90 ? ' ⚠' : ''
      const detail = layout.context === 'full'
        ? ` (${formatContextTokens(input.contextTokens)}/${formatContextTokens(input.contextWindow)})`
        : ''
      const text = `context: ${contextPercent.toFixed(1)}%${detail}${warning}`
      groups.push([
        contextPercent > 90
          ? colored(text, 'red')
          : contextPercent > 70
            ? colored(text, 'yellow')
            : dim(text),
      ])
    }
    return groups.flatMap((group, index) => index === 0 ? group : [dim(' │ '), ...group])
  }

  const branch = layout.branch && input.gitBranch ? ` (${input.gitBranch})` : ''
  const fullLocation = `${mode}${cwd}${branch}`
  const candidate = { left: buildLeft(fullLocation), right }
  if (!layout.truncateCwd || footerCandidateWidth(candidate) <= columns) return candidate

  const fixedWidth = footerCandidateWidth(candidate) - stringWidth(fullLocation)
  const availableLocationWidth = Math.max(1, columns - fixedWidth)
  return { left: buildLeft(truncateTailToWidth(`${mode}${cwd}`, availableLocationWidth)), right }
}

/** `◼◼◼◼ medium`: the same ramp-lit ladder as the /model picker, so shift+tab
 *  shows its effect at a glance. The ladder keeps the ramp because it is the
 *  picker's signature; the tier word is a fact like the model name beside it
 *  and stays dim, so the only saturated ink on the left is the few gauge
 *  cells. Without a ladder, just the tier name. */
function thinkingBadge(level: string, levels: readonly string[] | undefined): StyledSpan[] {
  const index = levels?.indexOf(level) ?? -1
  if (!levels || index < 0) return [dim(level === 'off' ? 'thinking off' : level)]
  const { subtleHex } = getTheme()
  const lit: StyledSpan[] = Array.from({ length: index + 1 }, (_, at) =>
    ({ text: GAUGE_CELL, hex: effortCellHex(at, levels.length) }))
  const empty = GAUGE_CELL.repeat(levels.length - lit.length)
  return [
    ...lit,
    ...(empty ? [{ text: empty, hex: subtleHex }] : []),
    dim(` ${effortLabel(level).toLowerCase()}`),
  ]
}

function tasksFooterBadge(input: PromptFooterVM): StyledSpan[] {
  const running = input.activeItems ? input.activeItems.length : input.backgroundProcessCount
  const total = Math.max(running, input.totalBackgroundTasks ?? 0)
  if (total <= 0) return []
  // Only advertise `/tasks` when the inline strip or recent task tracking is active.
  if (input.activeItems === undefined && input.totalBackgroundTasks === undefined) return []
  const count = running > 0 ? running : total
  const noun = count === 1 ? 'task' : 'tasks'
  return running > 0
    ? [runtime(`${count} ${noun}`), dim(' · /tasks')]
    : [dim(`${count} ${noun} · /tasks`)]
}

function footerCandidateWidth(candidate: FooterCandidate): number {
  const left = spansWidth(candidate.left)
  return candidate.right.length ? left + 2 + spansWidth(candidate.right) : left
}

function renderFooterCandidate(candidate: FooterCandidate, columns: number): StyledLine {
  if (!candidate.right.length) return line(...candidate.left)
  const padding = columns - spansWidth(candidate.left) - spansWidth(candidate.right)
  return line(...candidate.left, plain(' '.repeat(Math.max(2, padding))), ...candidate.right)
}

function dashboardPort(address: string): string {
  try {
    const url = new URL(address)
    return `:${url.port || (url.protocol === 'https:' ? '443' : '80')}`
  } catch {
    return address
  }
}

function compactCwd(cwd: string): string {
  const home = process.env.HOME || process.env.USERPROFILE || ''
  return home && cwd.startsWith(home) ? `~${cwd.slice(home.length)}` : cwd
}

function formatContextTokens(count: number): string {
  if (count < 1000) return `${count}`
  if (count < 1000000) {
    const k = count / 1000
    return `${Number.isInteger(k) ? k : k.toFixed(1)}k`
  }
  const m = count / 1000000
  return `${Number.isInteger(m) ? m : m.toFixed(1)}M`
}
