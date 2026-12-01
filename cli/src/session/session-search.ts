/**
 * `/sessions <query>` answer parsing, shared by the TUI selector and Remote.
 *
 * The search itself is an ordinary agent turn: the app loads the
 * session-search skill and attaches the run-scoped `session_search` tool; the
 * model reads the time range from the request and pages through the archive.
 * This module reads the answer back — the `- <id> — …` lines — so the TUI and
 * phone surfaces can present tappable/selectable session rows.
 *
 * Browser-bundled: keep this module free of Node imports.
 */

import type { UIMessage } from '../render/message-types.js'

export interface SessionSearchResult {
  sessionId: string
  /** What the session roughly did; the line its result row shows. */
  summary: string
}

export interface SessionSearchItem extends SessionSearchResult {
  date?: string
}

const SESSION_ID_FAST_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|ch_[0-9a-f]{32}/i
const ITEM_RE = /^\s*`?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|ch_[0-9a-f]{32})`?\s+[—–-]\s+(.+)$/i
const BULLET_LINE_RE = /^\s*[-*]\s+(.+)$/

/** Fast pre-check before inspecting rendered list items. */
export function hasSessionSearchId(text: string): boolean {
  return SESSION_ID_FAST_RE.test(text)
}

/** Parse the body of one `- <id> — <date> — <summary>` bullet item. */
export function parseSessionSearchItem(itemText: string): SessionSearchItem | null {
  const match = ITEM_RE.exec(itemText)
  if (!match) return null
  const sessionId = match[1]!
  // `<date> — <summary>`. Answers from older prompts put a title before
  // the date; the summary is still what follows the date.
  const parts = match[2]!.trim().split(/\s+[—–-]\s+/)
  const dateIndex = parts.findIndex(part => /^\d{4}-\d{2}-\d{2}$/.test(part.trim()))
  const date = dateIndex >= 0 ? parts[dateIndex]!.trim() : undefined
  const tail = dateIndex >= 0 && dateIndex < parts.length - 1
    ? parts.slice(dateIndex + 1)
    : parts.filter((_, at) => at !== dateIndex)
  // A list row reads as a phrase; a closing period only takes width.
  const summary = tail.join(' — ').trim().replace(/[。.]$/, '')
  if (!summary) return null
  return date ? { sessionId, summary, date } : { sessionId, summary }
}

/** Keep the search explanation, not just the id, in the agent's ranked order. */
export function parseSessionSearchResults(text: string): SessionSearchResult[] {
  const results: SessionSearchResult[] = []
  const seen = new Set<string>()
  for (const line of text.split('\n')) {
    const bullet = BULLET_LINE_RE.exec(line)
    if (!bullet) continue
    const parsed = parseSessionSearchItem(bullet[1]!)
    if (!parsed || seen.has(parsed.sessionId)) continue
    seen.add(parsed.sessionId)
    results.push({ sessionId: parsed.sessionId, summary: parsed.summary })
  }
  return results
}

/** Text of the last assistant message, or '' when the run produced none. */
export function lastAssistantText(messages: UIMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    if (message.role !== 'assistant') continue
    if (!message.content) return message.text
    return message.content
      .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
      .map(block => block.text)
      .join('\n')
  }
  return ''
}
