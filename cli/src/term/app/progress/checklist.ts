/**
 * Checklist extraction from tool calls, compaction summaries, and transcript
 * messages (initial load, resume, manual compaction, and external sync).
 */

import type { UIMessage, UIToolCall } from '../../../render/message-types.js'
import {
  MAX_STEPS,
  isUpdateStepsToolName,
  normalizeStatus,
  normalizeStepTitle,
  parseStepsArray,
  type StepItem,
} from './types.js'

/** Extract normalized steps from an `update_steps` tool call (prefers validated details, falls back to args). */
export function extractStepsFromToolCall(call: UIToolCall): StepItem[] | null {
  if (call.status === 'error' || !isUpdateStepsToolName(call.name)) return null
  if (call.status === 'queued' && !call.argsComplete) return null
  const fromDetails = call.details && typeof call.details === 'object'
    ? parseStepsArray((call.details as Record<string, unknown>).steps)
    : null
  if (fromDetails) return fromDetails
  return parseStepsArray(call.args?.steps)
}

export function parseActiveStepsFromSummary(summary: string): StepItem[] | null {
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
    const title = normalizeStepTitle(match[2]!)
    if (!status || !title) continue
    out.push({ title, status })
    if (out.length >= MAX_STEPS) break
  }
  return out.length > 0 ? out : null
}

/**
 * Derive the latest checklist from a session transcript by scanning backward
 * for the most recent non-error `update_steps` tool call (or an `# Active Steps`
 * snapshot carried across a compaction boundary when no newer tool call exists).
 *
 * Only a run-opening prompt (or post-settlement follow-up, both `midRun !== true`)
 * bounds the search. Mid-run steering and runtime notifications continue the
 * existing checklist until a newer one replaces it.
 */
export function latestChecklistFromMessages(messages: readonly UIMessage[]): StepItem[] {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (!msg) continue
    if (msg.role === 'user' && !msg.midRun) {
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

/**
 * Incrementally fold a newly synced batch of transcript messages onto the
 * current checklist state without losing continuity across mid-run steers.
 */
export function foldMessagesIntoChecklist(current: StepItem[], batch: readonly UIMessage[]): StepItem[] {
  let steps = current
  for (const msg of batch) {
    if (msg.role === 'user' && !msg.midRun) {
      steps = []
      continue
    }
    if (msg.role === 'assistant' && msg.content?.length) {
      for (const block of msg.content) {
        if (block.type !== 'tool_call') continue
        const extracted = extractStepsFromToolCall(block.toolCall)
        if (extracted) steps = extracted
      }
    }
    if (msg.compaction?.summary) {
      const fromSummary = parseActiveStepsFromSummary(msg.compaction.summary)
      if (fromSummary) steps = fromSummary
    }
  }
  return steps
}
