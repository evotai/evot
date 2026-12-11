/**
 * Compact card-style grouping for consecutive read-only exploration tool calls
 * (`read`, `grep`, `glob`, `search`, `session_search`, `web_fetch`, `task_list`).
 *
 * Groups 2+ adjacent explore calls into one scannable card that still surfaces
 * every concrete target (path, pattern, URL) and concise outcome, while leaving
 * commands (`bash`) and mutations (`edit`, `write`) as independent cards.
 */

import { formatElapsed } from '../ui/format.js'
import type { UIToolCall } from './message-types.js'
import { cardHeadline, cardStatus, type CardMark, type OutputLine, type ToolCardState } from './output.js'

const EXPLORE_TOOLS = new Set([
  'read', 'read_code', 'grep', 'glob', 'find', 'search',
  'semantic_code_search', 'session_search', 'web_fetch', 'webfetch',
  'task_list', 'tasklist',
])

const MAX_VISIBLE_ROWS = 6

export function isExploreToolName(name: string): boolean {
  return EXPLORE_TOOLS.has(name.toLowerCase())
}

function exploreCategory(name: string): 'read' | 'search' | 'fetch' | 'list' {
  switch (name.toLowerCase()) {
    case 'read': case 'read_code': return 'read'
    case 'web_fetch': case 'webfetch': return 'fetch'
    case 'task_list': case 'tasklist': return 'list'
    default: return 'search'
  }
}

function summarizeCategories(calls: readonly UIToolCall[]): string {
  const counts = { read: 0, search: 0, fetch: 0, list: 0 }
  for (const call of calls) counts[exploreCategory(call.name)]++
  const labels: Array<[keyof typeof counts, string, string]> = [
    ['read', 'read', 'reads'],
    ['search', 'search', 'searches'],
    ['fetch', 'fetch', 'fetches'],
    ['list', 'task check', 'task checks'],
  ]
  return labels
    .filter(([key]) => counts[key] > 0)
    .map(([key, singular, plural]) => `${counts[key]} ${counts[key] === 1 ? singular : plural}`)
    .join(', ')
}

function targetSummary(call: UIToolCall): string {
  const args = call.args ?? {}
  const str = (key: string) => (typeof args[key] === 'string' ? args[key].trim() : '')
  switch (call.name.toLowerCase()) {
    case 'read': case 'read_code': {
      const path = str('path') || str('file') || str('file_path')
      const offset = typeof args.offset === 'number' ? args.offset : undefined
      const limit = typeof args.limit === 'number' ? args.limit : undefined
      if (!path) return '(file)'
      if (offset && limit) return `${path}:${offset}-${offset + limit - 1}`
      if (offset) return `${path}:${offset}+`
      return path
    }
    case 'grep': case 'search': case 'semantic_code_search': case 'session_search': {
      const pattern = str('pattern') || str('query') || str('text')
      const path = str('path') || str('dir')
      const quoted = pattern ? `"${pattern.slice(0, 40)}"` : ''
      return [quoted, path ? `in ${path}` : ''].filter(Boolean).join(' ') || '(query)'
    }
    case 'glob': case 'find':
      return str('pattern') || str('path') || '(files)'
    case 'web_fetch': case 'webfetch':
      return str('url') || '(url)'
    case 'task_list': case 'tasklist':
      return args.include_recent ? 'all tasks' : 'running tasks'
    default:
      return ''
  }
}

function itemOutcome(call: UIToolCall): string {
  if (call.status === 'queued') return 'queued'
  if (call.status === 'running') return 'running'
  if (call.status === 'error') {
    const first = (call.result ?? 'failed').trim().split(/\r?\n/, 1)[0] ?? 'failed'
    return first.length > 60 ? `${first.slice(0, 57)}…` : first
  }
  const details = (call.details ?? {}) as Record<string, unknown>
  if (typeof details.lines === 'number') return `${details.lines} ${details.lines === 1 ? 'line' : 'lines'}`
  if (typeof details.matches === 'number') return `${details.matches} ${details.matches === 1 ? 'match' : 'matches'}`
  if (typeof details.count === 'number') return `${details.count} ${details.count === 1 ? 'item' : 'items'}`
  const text = (call.result ?? '').trim()
  if (!text) return 'done'
  const lineCount = text.split(/\r?\n/).length
  return `${lineCount} ${lineCount === 1 ? 'line' : 'lines'}`
}

function itemMark(call: UIToolCall): CardMark {
  if (call.status === 'error') return '✗'
  if (call.status === 'running') return '●'
  if (call.status === 'queued') return '○'
  return '✓'
}

/** Pick up to MAX_VISIBLE_ROWS calls, prioritizing errors and running items. */
function selectVisibleCalls(calls: readonly UIToolCall[]): { visible: UIToolCall[]; hidden: number } {
  if (calls.length <= MAX_VISIBLE_ROWS) return { visible: [...calls], hidden: 0 }
  const priority = new Set<number>()
  for (let i = 0; i < calls.length && priority.size < MAX_VISIBLE_ROWS; i++) {
    if (calls[i]!.status === 'error' || calls[i]!.status === 'running') priority.add(i)
  }
  for (let i = calls.length - 1; i >= 0 && priority.size < MAX_VISIBLE_ROWS; i--) {
    priority.add(i)
  }
  const indices = [...priority].sort((a, b) => a - b)
  return { visible: indices.map(i => calls[i]!), hidden: calls.length - indices.length }
}

/** Render 2+ consecutive read-only explore tool calls as one structured card. */
export function buildExploreGroupCard(calls: readonly UIToolCall[]): OutputLine[] {
  const running = calls.filter(c => c.status === 'running' || c.status === 'queued').length
  const failed = calls.filter(c => c.status === 'error').length
  const done = calls.length - running - failed
  const totalMs = calls.reduce((sum, c) => sum + (c.durationMs ?? 0), 0)
  const state: ToolCardState = running > 0 ? 'pending' : failed > 0 ? 'error' : 'success'
  const idPrefix = `group-${calls[0]!.id}`

  const headline = cardHeadline(
    `${idPrefix}-head`,
    '◫',
    running > 0 ? 'Exploring' : 'Explored',
    summarizeCategories(calls),
  )

  const mark: CardMark = running > 0 ? '●' : failed > 0 ? '✗' : '✓'
  const statusParts: string[] = running > 0
    ? ['running', `${done + failed}/${calls.length} done`]
    : failed > 0
      ? [`${failed} failed`, ...(done > 0 ? [`${done} ok`] : [])]
      : [`${calls.length} calls`]
  if (running === 0 && totalMs >= 1000) statusParts.push(formatElapsed(totalMs))
  const hint = running === 0 ? ' (ctrl+o to expand)' : ''
  const status = cardStatus(`${idPrefix}-status`, mark, ` · ${statusParts.join(' · ')}${hint}`)

  const { visible, hidden } = selectVisibleCalls(calls)
  const detailRows: OutputLine[] = visible.map((call, idx) => {
    const verb = call.name.toLowerCase().replace(/_code$/, '')
    const target = targetSummary(call)
    const outcome = itemOutcome(call)
    const label = target ? `${verb} ${target}` : verb
    return {
      id: `${idPrefix}-item-${idx}`,
      kind: call.status === 'error' ? 'error' : 'tool_result',
      text: `  ${itemMark(call)} ${label} · ${outcome}`,
    }
  })
  if (hidden > 0) {
    detailRows.push({
      id: `${idPrefix}-more`,
      kind: 'tool_result',
      text: `  … +${hidden} more`,
    })
  }

  const lines = [headline, status, ...detailRows]
  const last = lines.length - 1
  return lines.map((line, index) => ({
    ...line,
    toolCard: { state, first: index === 0, last: index === last },
  }))
}
