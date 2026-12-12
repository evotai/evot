import type { UIAssistantBlock, UIToolCall } from './message-types.js'

// runner/tool_exec.rs::skip_tool_call records an error for the model, including
// in saved transcripts where the tool duration and details are absent.
const STEERING_SKIP = 'Not run: the user sent a new message before this call started. Re-issue it after reading that message if it is still needed.'

export function skippedBySteering(call: UIToolCall): boolean {
  return call.status === 'error' && !call.durationMs && call.result?.trim() === STEERING_SKIP
}

const HIDDEN = new Set(['update_steps', 'updatesteps', 'update_focus', 'updatefocus', 'ask_user', 'askuser'])

/** Keep the same block order and meta-tool filtering on desktop and Remote. */
export function timelineBlocks(content: readonly UIAssistantBlock[], expanded: boolean): UIAssistantBlock[] {
  const ordered = [...content].sort((a, b) => a.contentIndex - b.contentIndex)
  if (expanded) return ordered
  // A single new message skips the remaining batch. Keep each original
  // operation available in the expanded view without repeating the notice.
  const result: UIAssistantBlock[] = []
  for (const block of ordered) {
    if (block.type === 'tool_call' && HIDDEN.has(block.toolCall.name.toLowerCase())) continue
    const last = result.at(-1)
    if (block.type === 'tool_call' && skippedBySteering(block.toolCall)
        && last?.type === 'tool_call' && skippedBySteering(last.toolCall)) {
      result[result.length - 1] = { ...last, toolCall: { ...last.toolCall, skippedCount: (last.toolCall.skippedCount ?? 1) + 1 } }
    } else result.push(block)
  }
  return result
}
