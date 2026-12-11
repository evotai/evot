/**
 * Pure state derivation and sliding-window logic for the live multi-step
 * checklist tray (`update_steps`) and phase focus (`update_focus`), matching
 * agy CLI's `cli/model/prompt_steps.go` (`latestChecklist`, `isOpen`, `windowRange`).
 */

import type { UIAssistantBlock, UIMessage, UIToolCall } from '../../../render/message-types.js'

const MAX_STEPS = 12

/**
 * Strip accidental leading numbering / plan labels (e.g. "1. ", "Step 2: ",
 * "0.1 ", "P0: ") so speculative `tool_started` renders match the normalized
 * title returned by Rust `UpdateStepsTool` without visual flicker.
 */
export function normalizeStepTitle(raw: string): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  if (!collapsed) return ''
  const stripped = stripLeadingLabel(collapsed).trim()
  return stripped || collapsed
}

function stripLeadingLabel(s: string): string {
  const lower = s.toLowerCase()
  for (const word of ['step ', 'phase ', 'task ']) {
    if (lower.startsWith(word)) {
      const after = stripNumericPrefix(s.slice(word.length))
      if (after !== null) return after
    }
  }
  if ((s.startsWith('P') || s.startsWith('p')) && s.length > 1 && s[1]! >= '0' && s[1]! <= '9') {
    const after = stripNumericPrefix(s.slice(1))
    if (after !== null) return after
  }
  if (s[0]! >= '0' && s[0]! <= '9') {
    const after = stripNumericPrefix(s)
    if (after !== null) return after
  }
  return s
}

function stripNumericPrefix(s: string): string | null {
  let i = 0
  while (i < s.length && ((s[i]! >= '0' && s[i]! <= '9') || s[i] === '.')) i++
  if (i === 0) return null
  const digits = s.slice(0, i)
  const after = s.slice(i)
  let rest: string
  if (after.startsWith(':')) rest = after.slice(1)
  else if (after.startsWith(')')) rest = after.slice(1)
  else if (after.startsWith(' - ')) rest = after.slice(3)
  else if (after.startsWith('-')) rest = after.slice(1)
  else if (digits.includes('.')) rest = after
  else return null
  const trimmed = rest.trimStart()
  return trimmed.length > 0 ? trimmed : null
}

export type StepStatus = 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed'

export interface StepItem {
  readonly title: string
  readonly status: StepStatus
}

export interface StepCounts {
  readonly total: number
  readonly done: number
  readonly skipped: number
  readonly inProgress: number
  readonly failed: number
}

const VALID_STATUSES = new Set<StepStatus>(['pending', 'in_progress', 'done', 'skipped', 'failed'])

function normalizeStatus(raw: unknown): StepStatus | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim() as StepStatus
  return VALID_STATUSES.has(trimmed) ? trimmed : null
}

function parseStepsArray(raw: unknown): StepItem[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_STEPS) return null
  const out: StepItem[] = []
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as Record<string, unknown>
    const title = typeof rec.title === 'string' ? normalizeStepTitle(rec.title) : ''
    const status = normalizeStatus(rec.status)
    if (!title || !status) continue
    out.push({ title, status })
  }
  return out.length > 0 ? out : null
}

export function isUpdateStepsToolName(name: string): boolean {
  const n = name.toLowerCase()
  return n === 'update_steps' || n === 'updatesteps'
}

export function isUpdateFocusToolName(name: string): boolean {
  const n = name.toLowerCase()
  return n === 'update_focus' || n === 'updatefocus'
}

export function isProgressMetaToolName(name: string): boolean {
  return isUpdateStepsToolName(name) || isUpdateFocusToolName(name)
}

/** Extract normalized steps from an `update_steps` tool call (prefers validated details, falls back to args). */
export function extractStepsFromToolCall(call: UIToolCall): StepItem[] | null {
  if (call.status === 'error' || !isUpdateStepsToolName(call.name)) return null
  const fromDetails = call.details && typeof call.details === 'object'
    ? parseStepsArray((call.details as Record<string, unknown>).steps)
    : null
  if (fromDetails) return fromDetails
  return parseStepsArray(call.args?.steps)
}

/** Extract focus phrase from an `update_focus` tool call. */
export function extractFocusFromToolCall(call: UIToolCall): string | null {
  if (call.status === 'error' || !isUpdateFocusToolName(call.name)) return null
  const fromDetails = call.details && typeof call.details === 'object'
    ? (call.details as Record<string, unknown>).focus
    : undefined
  const raw = typeof fromDetails === 'string' ? fromDetails : call.args?.focus
  if (typeof raw !== 'string') return null
  const trimmed = raw.replace(/\s+/g, ' ').trim()
  return trimmed || null
}

/**
 * Derive the latest checklist from a session transcript by scanning backward
 * for the most recent non-error `update_steps` tool call (or an `# Active Steps`
 * snapshot carried across a compaction boundary when no newer tool call exists).
 *
 * Matches agy CLI's `model.latestChecklist`: scanning stops at the most recent
 * user prompt (`msg.role === 'user'`), so checklists from earlier user requests
 * never bleed into a new request even if they had unfinished or failed items.
 */
export function latestChecklistFromMessages(messages: readonly UIMessage[]): StepItem[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (!msg) continue
    if (msg.role === 'user') {
      return []
    }
    if (msg.role === 'assistant' && msg.content?.length) {
      for (let j = msg.content.length - 1; j >= 0; j--) {
        const block = msg.content[j]
        if (block?.type !== 'tool_call') continue
        const steps = extractStepsFromToolCall(block.toolCall)
        if (steps) return steps
      }
    }
    if (msg.compaction?.summary) {
      const fromSummary = parseActiveStepsFromSummary(msg.compaction.summary)
      if (fromSummary) return fromSummary
    }
  }
  return []
}

function parseActiveStepsFromSummary(summary: string): StepItem[] | null {
  const lines = summary.split(/\r?\n/)
  const headingIdx = lines.findIndex(entry => entry.trim() === '# Active Steps')
  if (headingIdx < 0) return null
  const out: StepItem[] = []
  for (let i = headingIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (!trimmed) {
      if (out.length > 0) break
      continue
    }
    if (trimmed.startsWith('#')) break
    const match = /^- \[([a-z_]+)\]\s+(.+)$/.exec(trimmed)
    if (!match) break
    const status = normalizeStatus(match[1])
    const title = match[2]!.replace(/\s+/g, ' ').trim()
    if (!status || !title) continue
    out.push({ title, status })
    if (out.length >= MAX_STEPS) break
  }
  return out.length > 0 ? out : null
}

/**
 * Recompute live checklist and focus phrase for the active assistant turn from
 * the turn-start baseline plus non-error tool calls seen so far. Rolling from
 * the baseline prevents a speculative `tool_started` payload that later fails
 * validation from leaving stale/invalid steps displayed.
 */
export function deriveLiveProgress(
  baseSteps: readonly StepItem[],
  baseFocus: string | null,
  calls: readonly UIToolCall[],
): { steps: StepItem[]; focus: string | null } {
  let steps: StepItem[] = baseSteps as StepItem[]
  let focus = baseFocus
  for (const call of calls) {
    const nextSteps = extractStepsFromToolCall(call)
    if (nextSteps) steps = nextSteps
    const nextFocus = extractFocusFromToolCall(call)
    if (nextFocus) focus = nextFocus
  }
  return { steps, focus }
}

export interface LiveProgressTracker {
  readonly baseSteps: StepItem[]
  readonly baseFocus: string | null
  readonly steps: StepItem[]
  readonly focus: string | null
}

function toolCallsFromBlocks(blocks: readonly UIAssistantBlock[]): UIToolCall[] {
  const out: UIToolCall[] = []
  for (const block of blocks) {
    if (block.type === 'tool_call') out.push(block.toolCall)
  }
  return out
}

/**
 * Advance committed and speculative checklist/focus state from one reducer
 * output. Folding `committedContent` before reading `liveContent` ensures that
 * when `reduceRunEvent` flushes the final settled tool call of a turn out of
 * `currentAssistantContent`, the accepted `update_steps` / `update_focus` state
 * stays latched instead of reverting to the pre-turn baseline, while a failed
 * speculative call still rolls back cleanly.
 */
export function advanceLiveProgress(
  tracker: LiveProgressTracker,
  committedContent: readonly (readonly UIAssistantBlock[])[],
  liveContent: readonly UIAssistantBlock[],
): LiveProgressTracker {
  let baseSteps = tracker.baseSteps
  let baseFocus = tracker.baseFocus
  for (const blocks of committedContent) {
    const calls = toolCallsFromBlocks(blocks)
    if (calls.length === 0) continue
    const next = deriveLiveProgress(baseSteps, baseFocus, calls)
    baseSteps = next.steps
    baseFocus = next.focus
  }
  const liveCalls = toolCallsFromBlocks(liveContent)
  const live = liveCalls.length > 0
    ? deriveLiveProgress(baseSteps, baseFocus, liveCalls)
    : { steps: baseSteps, focus: baseFocus }
  if (
    baseSteps === tracker.baseSteps
    && baseFocus === tracker.baseFocus
    && live.steps === tracker.steps
    && live.focus === tracker.focus
  ) {
    return tracker
  }
  return { baseSteps, baseFocus, steps: live.steps, focus: live.focus }
}

/** Format compact inline counter shared by the merged spinner row and standalone tray header. */
export function formatStepProgressLabel(steps: readonly StepItem[]): string {
  const counts = countSteps(steps)
  const parts = [`${counts.done}/${counts.total} steps`]
  if (counts.skipped > 0) parts.push(`${counts.skipped} skipped`)
  if (counts.failed > 0) parts.push(`${counts.failed} failed`)
  return parts.join(' · ')
}

export function countSteps(steps: readonly StepItem[]): StepCounts {
  let done = 0
  let skipped = 0
  let inProgress = 0
  let failed = 0
  for (const step of steps) {
    if (step.status === 'done') done++
    else if (step.status === 'skipped') skipped++
    else if (step.status === 'in_progress') inProgress++
    else if (step.status === 'failed') failed++
  }
  return { total: steps.length, done, skipped, inProgress, failed }
}

/**
 * Exact agy `(*stepTray).isOpen`: visible only while running, non-empty, and
 * at least one step is still neither `done` nor `skipped`. Once the final call
 * marks all steps done/skipped (or the run ends), the tray collapses cleanly.
 */
export function isStepTrayOpen(steps: readonly StepItem[], active: boolean): boolean {
  if (!active || steps.length === 0) return false
  const { total, done, skipped } = countSteps(steps)
  return total > done + skipped
}

export interface StepTrayWindow {
  readonly start: number
  readonly end: number
  readonly earlier: number
  readonly more: number
}

/**
 * Exact agy `(*stepTray).windowRange`:
 * - <= 7 steps: display all `[0, len)`.
 * - > 7 steps (up to 12): center a ~6-row sliding window around the first
 *   `in_progress` step index `cur`:
 *     - `cur - 2 < 2`      -> `[0, 6)`
 *     - `cur + 3 > len - 2` -> `[len - 6, len)`
 *     - otherwise           -> `[cur - 2, cur + 3)`
 */
export function stepTrayWindowRange(steps: readonly StepItem[]): StepTrayWindow {
  const len = steps.length
  if (len <= 7) {
    return { start: 0, end: len, earlier: 0, more: 0 }
  }
  let cur = steps.findIndex(step => step.status === 'in_progress')
  if (cur < 0) {
    // No step currently in_progress: anchor on the first pending/failed step, else tail.
    cur = steps.findIndex(step => step.status === 'pending' || step.status === 'failed')
    if (cur < 0) cur = len - 1
  }
  let start: number
  let end: number
  if (cur - 2 < 2) {
    start = 0
    end = Math.min(6, len)
  } else if (cur + 3 > len - 2) {
    start = Math.max(0, len - 6)
    end = len
  } else {
    start = cur - 2
    end = Math.min(len, cur + 3)
  }
  return {
    start,
    end,
    earlier: start,
    more: Math.max(0, len - end),
  }
}
