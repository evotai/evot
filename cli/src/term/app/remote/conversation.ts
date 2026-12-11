import { stripVTControlCharacters } from 'node:util'
import { commandListText, noticeHref } from '../../../ui/notice-layout.js'
import type { RemoteBlock, RemoteDiffRow, RemoteMessage } from '../../../features/remote/protocol.js'
import type { OutputLine } from '../../../render/output.js'
import { statusLineSlot } from '../status-line.js'
import { colorizeUnifiedDiffRows } from '../../../render/diff.js'
import { markdownToHtml } from '../../../markdown/render/html.js'
import type { UIAssistantBlock, UIMessage } from '../../../render/message-types.js'
import { assistantContentToOutputLines } from '../../../render/assistant.js'
import { segmentContent } from '../../../render/tool-group.js'
import { hasReasoningContent } from '../../../render/output.js'
import { isLegacyContextSummary } from '../../../session/user-input.js'

const MAX_ROWS = 32
const MAX_TEXT = 8192
function boundedText(text: string, limit = MAX_TEXT): string {
  return text.length <= limit ? text : '…' + text.slice(1 - limit)
}
export const displayText = (text: string) =>
  stripVTControlCharacters(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')

// One immutable block, two TUI layouts. Cache the bounded display projection,
// not arguments/results. Polls of unchanged blocks do no formatting work.
const cards = [
  new WeakMap<UIAssistantBlock, RemoteBlock | null>(),
  new WeakMap<UIAssistantBlock, RemoteBlock | null>(),
] as const
const MAX_DIFF_ROWS = 400
// SGR 48 opens a background (the word-level fill), 49 or a reset closes it.
function codeSegments(styled: string): RemoteDiffRow['code'] {
  const out: RemoteDiffRow['code'] = []
  let word = false
  const parts = styled.split(/\x1b\[([\d;]*)m/)
  parts.forEach((part, index) => {
    if (index % 2) {
      const codes = part.split(';')
      if (codes[0] === '48') word = true
      else if (codes.includes('49') || codes.includes('0') || part === '') word = false
      return
    }
    const text = displayText(part.replace(/\t/g, '    '))
    if (!text) return
    const last = out.at(-1)
    if (last && !!last.word === word) last.text += text
    else out.push(word ? { text, word: true } : { text })
  })
  return out
}
/** The TUI's own unified rows (no signs, as on a narrow pane), bounded for the wire. */
export function diffRows(patch: string, gutter = 0): RemoteDiffRow[] {
  const rows = colorizeUnifiedDiffRows(patch, false, gutter)
  const shown = rows.slice(0, MAX_DIFF_ROWS).map((row): RemoteDiffRow => {
    const num = row.gutter ? displayText(row.gutter).trimEnd() : undefined
    const code = codeSegments(row.code ?? row.text)
    // Header and separator rows carry the TUI's two-column indent; the phone's grid supplies its own.
    if ((row.kind === 'header' || row.kind === 'ellipsis') && code[0]) code[0].text = code[0].text.trimStart()
    return { kind: row.kind, ...(num !== undefined ? { num } : {}), code }
  })
  if (rows.length > shown.length) shown.push({ kind: 'ellipsis', code: [{ text: `… ${rows.length - shown.length} more lines in the TUI` }] })
  return shown
}
function cardFromLines(lines: readonly OutputLine[]): RemoteBlock | null {
  const state = lines[0]?.toolCard?.state
  // ask_user, for example, owns its question UI instead of a card. A Write/Edit
  // patch travels as rows, so the phone can lay it out the way the TUI does.
  const text = lines.filter((l) => l.diffText === undefined).map((l) => displayText(l.text)).join('\n')
  const diff = lines.flatMap((l) => (l.diffText !== undefined ? diffRows(l.diffText, l.diffGutter) : []))
  return state
    ? { kind: 'tool', state, text: text.length <= MAX_TEXT ? text : text.slice(0, 3072) + '\n…\n' + text.slice(-5115),
        ...(diff.length ? { diff } : {}) }
    : null
}
function toolCard(block: UIAssistantBlock, expanded: boolean): RemoteBlock | null {
  const cache = cards[expanded ? 1 : 0],
    cached = cache.get(block)
  if (cached !== undefined) return cached
  const card = cardFromLines(assistantContentToOutputLines([block], expanded))
  cache.set(block, card)
  return card
}
/** A run of calls folds into one card, exactly as the TUI's compact view shows it. */
function workCard(blocks: UIAssistantBlock[]): RemoteBlock | null {
  const last = blocks.at(-1)!
  const cached = workCards.get(last)
  // Blocks are immutable, so identical members mean an identical card.
  if (cached && cached.blocks.length === blocks.length && cached.blocks.every((b, i) => b === blocks[i])) return cached.card
  const card = cardFromLines(assistantContentToOutputLines(blocks))
  workCards.set(last, { blocks, card })
  return card
}
const workCards = new WeakMap<UIAssistantBlock, { blocks: UIAssistantBlock[]; card: RemoteBlock | null }>()

/** Display units, newest last: each block on its own when expanded; grouped work in compact. */
function displayUnits(content: readonly UIAssistantBlock[], expanded: boolean): Array<{ block: UIAssistantBlock } | { work: UIAssistantBlock[] }> {
  const ordered = [...content].sort((a, b) => a.contentIndex - b.contentIndex)
  if (expanded) return ordered.map((block) => ({ block }))
  return segmentContent(ordered).map((segment) => {
    if (segment.kind === 'block') return { block: segment.block }
    if (segment.calls.length > 1) return { work: segment.blocks }
    return { block: segment.blocks.find((b) => b.type === 'tool_call' && b.toolCall === segment.calls[0])! }
  })
}
export function assistantRow(content: readonly UIAssistantBlock[], expanded = false): RemoteMessage | null {
  const blocks: RemoteBlock[] = [],
    budget = { text: MAX_TEXT, thinking: MAX_TEXT, tool: MAX_TEXT * 2, diff: MAX_TEXT * 3 }
  for (const unit of displayUnits(content, expanded).reverse()) {
    if (blocks.length === 32) break
    const b = 'block' in unit ? unit.block : undefined
    if (!b || b.type === 'tool_call') {
      if (budget.tool <= 0) continue
      const card = b ? toolCard(b, expanded) : workCard((unit as { work: UIAssistantBlock[] }).work)
      if (card?.kind === 'tool') {
        // Patches have their own budget; past it, older cards keep their header only.
        const size = card.diff ? JSON.stringify(card.diff).length : 0
        if (size && size > budget.diff) { const { diff: _, ...bare } = card; blocks.push(bare) }
        else { blocks.push(card); budget.diff -= size }
        budget.tool -= card.text.length
      }
    } else if (budget[b.type] > 1 && (b.type === 'thinking' ? hasReasoningContent(b.text) : b.text.trim())) {
      const text = boundedText(b.text, budget[b.type])
      budget[b.type] -= text.length
      // Reasoning is Markdown too: the TUI renders it with the same renderer (renderThinkingMarkdown).
      blocks.push({ kind: b.type, text, html: markdownToHtml(text) })
    }
  }
  if (!blocks.length) return null
  blocks.reverse()
  const text = blocks.flatMap((b) => (b.kind === 'text' ? [b.text] : [])).join('\n')
  return { role: 'assistant', text, blocks }
}

/** Text blocks of a bounded row joined the way the phone copies them. */
function shownMarkdown(row: RemoteMessage): string {
  return (row.blocks ?? []).flatMap((b) => (b.kind === 'text' ? [b.text] : [])).join('\n\n')
}

/** The reply as written: every prose block, in order, separated by a blank line. */
export function assistantMarkdown(content: readonly UIAssistantBlock[]): string {
  return [...content]
    .sort((a, b) => a.contentIndex - b.contentIndex)
    .flatMap((b) => (b.type === 'text' && b.text.trim() ? [b.text] : []))
    .join('\n\n')
}

// Match the single-prompt metadata title until the first save publishes it.
function openingTitle(text: string): string {
  // At most 80 Unicode code points; don't allocate an array for an entire pasted file.
  const head = displayText(text).trim().replace(/\s+/g, ' ').slice(0, 162)
  const chars = Array.from(head)
  return chars.length > 80 ? chars.slice(0, 80).join('') + '...' : head
}

function commandNotice(lines: readonly OutputLine[]): RemoteMessage | null {
  const sanitize = (text: string) => displayText(text.replace(/\r\n?/g, '\n'))
  const text = boundedText(sanitize(lines.map(line => line.text).join('\n')))
  if (!text.trim()) return null
  const card = lines[0]?.toolCard
  if (card) return { role: 'notice', text, blocks: [{ kind: 'tool', state: card.state, text }] }
  const command: NonNullable<RemoteMessage['command']> = lines[0]?.preStyled ? { styled: true } : {}
  const list = lines.length === 1 && lines[0]?.noticeList
  // Only enrich the same bounded, public text that a legacy phone receives.
  if (list && commandListText(list) === text) {
    const {title, rows, note, error} = list
    command.list = {title, rows:rows.map(({name, badge, detail, meta, url}) => ({name, badge, detail, meta, url})),
      ...(note ? {note} : {}), ...(error ? {error:true} : {})}
  }
  const spans = lines.length === 1 ? lines[0]?.noticeSpans : undefined
  if (spans && spans.length <= 128) {
    const visible = spans.map(({ text: raw, tone, link }) => {
      const text = sanitize(raw)
      return { text, ...(tone ? { tone } : {}), ...(link && text === raw && noticeHref(text) ? { link } : {}) }
    })
    // Drop styling if the row was truncated or a control sequence straddled
    // two spans. The browser must never see anything outside the safe text.
    if (visible.map(span => span.text).join('') === text) {
      command.spans = visible
      const link = visible.find(span => span.link)?.text
      if (link) command.link = link // older browser pages
    }
  }
  return { role: 'notice', text, command }
}

export class ConversationTail {
  openingTitle = ''
  updatedAt = 0
  hasConversation = false
  outcome: 'Completed' | 'Stopped' | 'Run failed · see the TUI' | null = null
  finishedRound: number | null = null
  offset = 0
  private rows: { compact: RemoteMessage; expanded: RemoteMessage; commandId?: string; markdown?: string }[] = []
  get messages() {
    return this.view(false)
  }
  view(expanded: boolean): readonly RemoteMessage[] {
    return this.rows.map((r) => (expanded ? r.expanded : r.compact))
  }
  /**
   * Complete Markdown of the assistant row at absolute `index` (`offset + i`),
   * kept here because the wire copy is bounded. Null once the row has left the
   * tail or was replaced by `/new` or `/resume`.
   */
  markdownAt(index: number): string | null {
    const markdown = Number.isSafeInteger(index) ? this.rows[index - this.offset]?.markdown : undefined
    return markdown === undefined ? null : displayText(markdown)
  }
  private push(compact: RemoteMessage, expanded = compact, commandId?: string, markdown?: string) {
    if (compact.role === 'user' || compact.role === 'assistant') {
      this.updatedAt = Date.now()
      this.hasConversation = true
    }
    this.rows.push({ compact, expanded, commandId, ...(markdown !== undefined ? { markdown } : {}) })
    if (this.rows.length > MAX_ROWS) {
      this.rows.shift()
      this.offset++
    }
  }
  /** First line of the latest user prompt, labelling that run's change review. */
  lastUserText = ''
  append(role: RemoteMessage['role'], text: string, photoId?: string): RemoteMessage | undefined {
    if (role === 'user' && !this.openingTitle) this.openingTitle = openingTitle(text)
    if (role === 'user') this.lastUserText = openingTitle(text)
    if (!text.trim()) return undefined
    const bounded = boundedText(text)
    const message: RemoteMessage = {
      role, text: bounded, ...(photoId ? {photoId} : {}),
      ...(role === 'assistant' && bounded !== text ? { truncated: true as const } : {}),
    }
    this.push(message, message, undefined, role === 'assistant' ? text : undefined)
    return message
  }
  /** A run's changes arrive after its footer; replace that row, if it is still in the tail. */
  attachChanges(footer: RemoteMessage, changes: NonNullable<RemoteMessage['changes']>) {
    const row = this.rows.find(r => r.compact === footer)
    if (!row) return
    const message = { ...footer, changes }
    row.compact = row.expanded = message
  }
  commitCommand(lines: readonly OutputLine[], replacedStatus = false) {
    const message = commandNotice(lines)
    if (!message) return
    const commandId = lines.length === 1 ? lines[0]?.id : undefined
    const slot = commandId && statusLineSlot(commandId), last = this.rows.at(-1)
    if (replacedStatus && slot && last?.commandId && statusLineSlot(last.commandId) === slot) {
      this.rows[this.rows.length - 1] = { compact: message, expanded: message, commandId }
    } else this.push(message, message, commandId)
  }
  replaceCommand(id: string, text: string, noticeSpans?: OutputLine['noticeSpans']) {
    const row = this.rows.findLast(r => r.commandId === id)
    if (!row) return
    const message = commandNotice([{ id, text, kind: 'system', preStyled: row.compact.command?.styled, noticeSpans }])
    if (message) Object.assign(row, { compact: message, expanded: message })
  }
  appendNoticeCard(full: string, card: { state: 'error' | 'success'; summary: string }) {
    // Old phones render notice.text. New ones can fold long command/output rows
    // using the normal tool-view toggle. Never send the process object or raw args.
    const text = boundedText(displayText(full)), summary = boundedText(displayText(card.summary))
    const row = (body: string): RemoteMessage => ({role:'notice', text, blocks:[{kind:'tool', state:card.state, text:body}]})
    this.push(row(summary), row(text))
  }
  appendAssistant(content: readonly UIAssistantBlock[]) {
    const row = assistantRow(content)
    if (!row) return
    const markdown = content.some((b) => b.type === 'tool_call') ? '' : assistantMarkdown(content)
    const mark = (message: RemoteMessage): RemoteMessage =>
      markdown && shownMarkdown(message) !== markdown ? { ...message, truncated: true } : message
    const expanded = row.blocks?.some((b) => b.kind === 'tool') ? assistantRow(content, true) ?? row : row
    const compact = mark(row)
    this.push(compact, expanded === row ? compact : mark(expanded), undefined, markdown || undefined)
  }
  replace(messages: readonly UIMessage[], savedAt = 0): void {
    this.hasConversation = false
    this.offset += this.rows.length + 1
    this.rows = []
    this.outcome = null
    this.finishedRound = null
    const first = messages.find(m => m.role === 'user' && m.text.trim() && !isLegacyContextSummary(m))
    this.openingTitle = first ? openingTitle(first.text) : ''
    for (let index = messages.length - 1; index >= 0; index--) {
      const m = messages[index]!
      // Only format the visible tail, not every old tool result on /resume.
      if (m.role === 'user' && !isLegacyContextSummary(m)) this.append('user', m.text)
      else if (m.role === 'assistant' && !m.compaction) {
        if (m.content?.length) this.appendAssistant(m.content)
        else this.append('assistant', m.text)
      }
      if (this.rows.length === MAX_ROWS) break
    }
    this.rows.reverse()
    // Replaying old messages (or opening an empty window) is not new activity.
    this.updatedAt = savedAt
  }
}
