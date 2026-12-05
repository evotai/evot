import type { TranscriptItem } from '../../native/index.js'
import { isLegacyContextSummary, replayUserInput } from '../../session/user-input.js'

/** An exclusive cursor into authored prompts (oldest first). Appending turns
 * while the phone reads doesn't move any of the older page boundaries. */
export function promptHistoryPage(items: readonly TranscriptItem[], before: number | null) {
  const prompts: string[] = []
  for (const item of items) {
    if (item.type === 'marker' && item.kind === 'clear') { prompts.length = 0; continue }
    if (item.type !== 'user' || isLegacyContextSummary(item)) continue
    const text = replayUserInput(item).filter(p => p.kind === 'user').map(p => p.text).join('\n')
    if (text.trim()) prompts.push(text)
  }
  const end = Math.min(before ?? prompts.length, prompts.length), start = Math.max(0,end-32)
  return {before:start, prompts:prompts.slice(start,end).map(s => s.length <= 8192 ? s : '…'+s.slice(-8191))}
}
