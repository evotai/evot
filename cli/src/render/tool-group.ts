/**
 * Compact layout of the work between two replies (agy `render.GroupSteps`).
 *
 * In the compact view, consecutive tool calls fold into one card, and the
 * reasoning that led to them folds with them: the status line already showed
 * it live, and ctrl+o brings it back. Prose, file changes (whose diffs are the
 * result) and calls with their own interactive cards stay standalone.
 *
 * The same segmentation drives the live region, scrollback commits, session
 * replay and the Remote view, so every surface groups a run identically.
 */

import { formatElapsed } from '../ui/format.js'
import type { UIAssistantBlock, UIToolCall } from './message-types.js'
import { MODEL_SWITCH_TOOL } from './model-switch.js'
import { buildToolCard, cardHeadline, cardStatus, type CardMark, type OutputLine, type ToolCardState } from './output.js'

/** How one block takes part in the compact layout. */
type Role = 'text' | 'thinking' | 'hidden' | 'standalone' | 'grouped'

/** A run of compact output: one block as itself, or folded work. */
export type ContentSegment =
  | { kind: 'block'; block: UIAssistantBlock }
  | { kind: 'work'; blocks: UIAssistantBlock[]; calls: UIToolCall[] }

const HIDDEN_TOOLS = new Set(['update_steps', 'updatesteps', 'update_focus', 'updatefocus', 'ask_user', 'askuser'])
const STANDALONE_TOOLS = new Set([
  'edit', 'file_edit', 'write', 'file_write',
  'schedule_wakeup', 'schedulewakeup', 'loop_plan', 'loopplan',
  'sandbox_propose', 'sandbox_delete', MODEL_SWITCH_TOOL.toLowerCase(),
])
const EXPLORE_TOOLS = new Set([
  'read', 'read_code', 'grep', 'glob', 'find', 'search',
  'semantic_code_search', 'session_search', 'web_fetch', 'webfetch', 'task_list', 'tasklist',
])
const MAX_VISIBLE_ROWS = 6
const MAX_TARGET_CHARS = 56

function roleOf(block: UIAssistantBlock): Role {
  if (block.type === 'text') return block.text.trim() ? 'text' : 'hidden'
  if (block.type === 'thinking') return block.text.trim() ? 'thinking' : 'hidden'
  const name = block.toolCall.name.toLowerCase()
  if (HIDDEN_TOOLS.has(name)) return 'hidden'
  return STANDALONE_TOOLS.has(name) ? 'standalone' : 'grouped'
}

/**
 * Split ordered blocks into compact segments. Reasoning stays visible when it
 * leads to prose or is still the newest output; reasoning that led to a tool
 * call folds into that call's work.
 */
export function segmentContent(ordered: readonly UIAssistantBlock[]): ContentSegment[] {
  const roles = ordered.map(roleOf)
  // What the reasoning led to: the next block that is neither hidden nor more reasoning.
  const nextVisible = (from: number) => roles.slice(from + 1).find(role => role !== 'hidden' && role !== 'thinking')
  const segments: ContentSegment[] = []
  let work: Extract<ContentSegment, { kind: 'work' }> | null = null
  let folded: UIAssistantBlock[] = []
  const close = () => {
    if (work) segments.push(work)
    work = null
  }
  ordered.forEach((block, index) => {
    const role = roles[index]!
    if (role === 'hidden') {
      work?.blocks.push(block)
      return
    }
    if (role === 'thinking') {
      const next = nextVisible(index)
      if (next === undefined || next === 'text') {
        close()
        segments.push({ kind: 'block', block })
      } else if (work) work.blocks.push(block)
      else folded.push(block)
      return
    }
    if (role === 'grouped' && block.type === 'tool_call') {
      work ??= { kind: 'work', blocks: folded, calls: [] }
      folded = []
      work.blocks.push(block)
      work.calls.push(block.toolCall)
      return
    }
    close()
    folded = []
    segments.push({ kind: 'block', block })
  })
  close()
  return segments
}

/**
 * Split ordered blocks before their trailing work: the calls (and reasoning)
 * after the last reply or standalone card. The live region keeps that tail
 * open so the next turn's calls join the same card instead of stacking.
 */
export function splitTrailingWork(ordered: readonly UIAssistantBlock[]): { settled: UIAssistantBlock[]; work: UIAssistantBlock[] } {
  let start = ordered.length
  let grouped = false
  while (start > 0) {
    const role = roleOf(ordered[start - 1]!)
    if (role === 'text' || role === 'standalone') break
    grouped ||= role === 'grouped'
    start--
  }
  if (!grouped) return { settled: [...ordered], work: [] }
  return { settled: ordered.slice(0, start), work: ordered.slice(start) }
}

type Category = 'read' | 'search' | 'fetch' | 'command' | 'task' | 'tool'

function categoryOf(name: string): Category {
  const n = name.toLowerCase()
  if (n === 'read' || n === 'read_code') return 'read'
  if (n === 'web_fetch' || n === 'webfetch') return 'fetch'
  if (n === 'bash') return 'command'
  if (n.startsWith('task_') || n.startsWith('task') || n === 'schedule_timer') return 'task'
  return EXPLORE_TOOLS.has(n) ? 'search' : 'tool'
}

const CATEGORY_LABELS: ReadonlyArray<[Category, string, string]> = [
  ['read', 'read', 'reads'],
  ['search', 'search', 'searches'],
  ['fetch', 'fetch', 'fetches'],
  ['command', 'command', 'commands'],
  ['task', 'task check', 'task checks'],
  ['tool', 'tool call', 'tool calls'],
]

function summarizeCategories(calls: readonly UIToolCall[]): string {
  const counts = new Map<Category, number>()
  for (const call of calls) counts.set(categoryOf(call.name), (counts.get(categoryOf(call.name)) ?? 0) + 1)
  return CATEGORY_LABELS
    .filter(([key]) => counts.has(key))
    .map(([key, singular, plural]) => {
      const count = counts.get(key)!
      return `${count} ${count === 1 ? singular : plural}`
    })
    .join(', ')
}

/** What an exploration call looked at, more precisely than its card headline. */
function exploreTarget(call: UIToolCall): string | undefined {
  const args = call.args ?? {}
  const str = (key: string) => (typeof args[key] === 'string' ? args[key].trim() : '')
  switch (call.name.toLowerCase()) {
    case 'read': case 'read_code': {
      const path = str('path') || str('file') || str('file_path')
      const offset = typeof args.offset === 'number' ? args.offset : undefined
      const limit = typeof args.limit === 'number' ? args.limit : undefined
      if (!path) return undefined
      if (offset && limit) return `${path}:${offset}-${offset + limit - 1}`
      return offset ? `${path}:${offset}+` : path
    }
    case 'grep': case 'search': case 'semantic_code_search': {
      const pattern = str('pattern') || str('query') || str('text')
      const path = str('path') || str('dir')
      return [pattern ? `"${pattern}"` : '', path ? `in ${path}` : ''].filter(Boolean).join(' ') || undefined
    }
    case 'glob': case 'find':
      return str('pattern') || str('path') || undefined
    default:
      return undefined
  }
}

/** One call as a card row, reusing its own card's title and status. */
function callRow(call: UIToolCall): { mark: CardMark; text: string; failed: boolean } {
  const card = buildToolCard(call, false)
  const head = card.find(line => line.cardRow?.role === 'headline')?.cardRow
  const status = card.find(line => line.cardRow?.role === 'status')?.cardRow
  const title = head?.role === 'headline' ? head.name : call.name
  const rawTarget = (exploreTarget(call) ?? (head?.role === 'headline' ? head.arg : '')).replace(/\s+/g, ' ').trim()
  const target = rawTarget.length > MAX_TARGET_CHARS ? `${rawTarget.slice(0, MAX_TARGET_CHARS - 1)}…` : rawTarget
  const mark: CardMark = status?.role === 'status' ? status.mark : call.status === 'error' ? '✗' : '✓'
  // Card hints belong to the group's own status row.
  const tail = status?.role === 'status' ? status.tail.replace(/\s*\(ctrl\+o[^)]*\)/g, '').trimEnd() : ''
  return { mark, text: `${mark} ${title}${target ? `  ${target}` : ''}${tail}`, failed: mark === '✗' }
}

/** Pick up to MAX_VISIBLE_ROWS rows, keeping failures and running calls. */
function selectVisible<T>(rows: readonly T[], important: (row: T) => boolean): { visible: T[]; hidden: number } {
  if (rows.length <= MAX_VISIBLE_ROWS) return { visible: [...rows], hidden: 0 }
  const keep = new Set<number>()
  rows.forEach((row, index) => { if (keep.size < MAX_VISIBLE_ROWS && important(row)) keep.add(index) })
  for (let index = rows.length - 1; index >= 0 && keep.size < MAX_VISIBLE_ROWS; index--) keep.add(index)
  const indices = [...keep].sort((a, b) => a - b)
  return { visible: indices.map(index => rows[index]!), hidden: rows.length - indices.length }
}

/** Render 2+ calls of one run as a single card: what was done, then a row per call. */
export function buildToolGroupCard(calls: readonly UIToolCall[]): OutputLine[] {
  const running = calls.filter(call => call.status === 'running' || call.status === 'queued').length
  const rows = calls.map(callRow)
  const failed = rows.filter(row => row.failed).length
  const done = calls.length - running - failed
  const totalMs = calls.reduce((sum, call) => sum + (call.durationMs ?? 0), 0)
  const state: ToolCardState = running > 0 ? 'pending' : failed > 0 ? 'error' : 'success'
  const idPrefix = `group-${calls[0]!.id}`
  const exploring = calls.every(call => EXPLORE_TOOLS.has(call.name.toLowerCase()))

  const headline = cardHeadline(
    `${idPrefix}-head`,
    exploring ? '◫' : '⌘',
    exploring ? (running > 0 ? 'Exploring' : 'Explored') : (running > 0 ? 'Working' : 'Worked'),
    summarizeCategories(calls),
  )
  const mark: CardMark = running > 0 ? '●' : failed > 0 ? '✗' : '✓'
  const statusParts = running > 0
    ? [`${done + failed}/${calls.length} done`]
    : failed > 0
      ? [`${failed} failed`, ...(done > 0 ? [`${done} ok`] : [])]
      : [`${calls.length} calls`]
  if (running === 0 && totalMs >= 1000) statusParts.push(formatElapsed(totalMs))
  const hint = running === 0 ? ' (ctrl+o to expand)' : ''
  const status = cardStatus(`${idPrefix}-status`, mark, ` · ${statusParts.join(' · ')}${hint}`)

  const indexed = rows.map((row, index) => ({ row, running: calls[index]!.status === 'running' }))
  const { visible, hidden } = selectVisible(indexed, item => item.row.failed || item.running)
  const detailRows: OutputLine[] = visible.map(({ row }, index) => ({
    id: `${idPrefix}-item-${index}`,
    kind: row.failed ? 'error' : 'tool_result',
    text: `  ${row.text}`,
  }))
  if (hidden > 0) detailRows.push({ id: `${idPrefix}-more`, kind: 'tool_result', text: `  … +${hidden} more` })

  const lines = [headline, status, ...detailRows]
  const last = lines.length - 1
  return lines.map((line, index) => ({ ...line, toolCard: { state, first: index === 0, last: index === last } }))
}
