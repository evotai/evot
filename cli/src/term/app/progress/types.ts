/**
 * Progress checklist domain types, title normalization, counts, and display
 * visibility predicates shared across TUI, Peer Sync, Remote, and Suggestion.
 */

import type { StepItem, StepStatus } from '../../../render/message-types.js'
export type { StepItem, StepStatus } from '../../../render/message-types.js'

export const MAX_STEPS = 12

export interface StepCounts {
  readonly total: number
  readonly done: number
  readonly skipped: number
  readonly inProgress: number
  readonly failed: number
}

export interface StepTrayWindow {
  readonly start: number
  readonly end: number
  readonly earlier: number
  readonly more: number
}

const VALID_STATUSES = new Set<StepStatus>(['pending', 'in_progress', 'done', 'skipped', 'failed'])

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

export function normalizeStatus(raw: unknown): StepStatus | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim() as StepStatus
  return VALID_STATUSES.has(trimmed) ? trimmed : null
}

export function parseStepsArray(raw: unknown): StepItem[] | null {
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
 * Exact agy `(*stepTray).isOpen`: visible only while active, non-empty, and
 * at least one step is still neither `done` nor `skipped`. Once the final call
 * marks all steps done/skipped (or the run ends), the tray collapses cleanly.
 */
export function isStepTrayOpen(steps: readonly StepItem[], active: boolean): boolean {
  if (!active || steps.length === 0) return false
  const { total, done, skipped } = countSteps(steps)
  return total > done + skipped
}

/**
 * Display every step in the checklist without folding behind `⋮ N more` so the
 * user always has full visibility into all tasks (capped at `MAX_STEPS = 12`).
 */
export function stepTrayWindowRange(steps: readonly StepItem[]): StepTrayWindow {
  return { start: 0, end: steps.length, earlier: 0, more: 0 }
}
