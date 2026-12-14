/**
 * Rollback-safe live checklist tracker for an active streaming run.
 *
 * Separates committed steps (`baseSteps`, updated only from settled
 * `status === 'done'` `update_steps` calls) from live preview steps (`steps`),
 * ensuring retries, steering skips, and Esc interrupts roll back cleanly to
 * the last accepted checklist.
 */

import type { UIAssistantBlock, UIToolCall } from '../../../render/message-types.js'
import { extractStepsFromToolCall } from './checklist.js'
import type { StepItem } from './types.js'

/**
 * Recompute the live checklist for the active assistant turn from the
 * turn-start baseline plus non-error tool calls seen so far. Rolling from the
 * baseline prevents a speculative `tool_started` payload that later fails
 * validation from leaving stale/invalid steps displayed.
 */
export function deriveLiveSteps(baseSteps: readonly StepItem[], calls: readonly UIToolCall[]): StepItem[] {
  let steps = baseSteps as StepItem[]
  for (const call of calls) steps = extractStepsFromToolCall(call) ?? steps
  return steps
}

export interface LiveProgressTracker {
  readonly baseSteps: StepItem[]
  readonly steps: StepItem[]
}

/** Start tracking from the current run's accepted checklist. */
export function liveProgressFrom(steps: StepItem[]): LiveProgressTracker {
  return { baseSteps: steps, steps }
}

function toolCallsFromBlocks(blocks: readonly UIAssistantBlock[]): UIToolCall[] {
  const out: UIToolCall[] = []
  for (const block of blocks) {
    if (block.type === 'tool_call') out.push(block.toolCall)
  }
  return out
}

/**
 * Advance committed and speculative checklist state from one reducer output.
 * Folding `committedContent` before reading `liveContent` ensures that when
 * `reduceRunEvent` flushes the final settled tool call of a turn out of
 * `currentAssistantContent`, the accepted `update_steps` state stays latched
 * instead of reverting to the pre-turn baseline, while a failed or interrupted
 * speculative call still rolls back cleanly to `baseSteps`.
 */
export function advanceLiveProgress(
  tracker: LiveProgressTracker,
  committedContent: readonly (readonly UIAssistantBlock[])[],
  liveContent: readonly UIAssistantBlock[],
): LiveProgressTracker {
  let baseSteps = tracker.baseSteps
  // A retry or interruption may flush a decoded call that never ran.
  for (const blocks of committedContent) {
    baseSteps = deriveLiveSteps(baseSteps, toolCallsFromBlocks(blocks).filter(call => call.status === 'done'))
  }
  const steps = deriveLiveSteps(baseSteps, toolCallsFromBlocks(liveContent))
  if (baseSteps === tracker.baseSteps && steps === tracker.steps) return tracker
  return { baseSteps, steps }
}
