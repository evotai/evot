import type { UIAssistantBlock } from './message-types.js'

const HIDDEN = new Set(['update_steps', 'updatesteps', 'update_focus', 'updatefocus', 'ask_user', 'askuser'])

/** Keep the same block order and meta-tool filtering on desktop and Remote. */
export function timelineBlocks(content: readonly UIAssistantBlock[], expanded: boolean): UIAssistantBlock[] {
  const ordered = [...content].sort((a, b) => a.contentIndex - b.contentIndex)
  if (expanded) return ordered
  return ordered.filter(block => block.type !== 'tool_call' || !HIDDEN.has(block.toolCall.name.toLowerCase()))
}
