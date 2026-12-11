/**
 * Ephemeral side-question controller (`/btw <question>`), aligned with agy CLI's
 * `cli/store/btw_manager.go`.
 *
 * Uses `agent.fork(...)` (read-only, non-persisted) seeded with a bounded
 * snapshot of the active conversation context so the user can ask contextual
 * side questions while a main run is still executing — without interrupting,
 * steering, or polluting the main session transcript.
 */

import type { ForkedAgent, QueryStream } from '../../../native/index.js'

const BTW_SYSTEM_BASE = [
  'You are answering a quick, read-only side question (/btw) from the user while their main task may still be running.',
  'Use the conversation context below (and read-only tools if needed) to answer directly and concisely.',
  'Aim for 1-6 lines unless the user explicitly asks for more. Do not modify files or run side-effecting actions.',
].join('\n')

const MAX_CONTEXT_CHARS = 12_000

export interface BtwState {
  readonly question: string
  readonly status: 'loading' | 'done' | 'error'
  readonly answer: string
  readonly expanded?: boolean
  readonly activity?: string
  readonly error?: string
}

export interface BtwDeps {
  readonly fork: (systemPrompt: string) => ForkedAgent
  readonly contextSnapshot?: () => string
  readonly onChange: () => void
}

function buildBtwSystemPrompt(context?: string): string {
  const trimmed = context?.trim()
  if (!trimmed) return BTW_SYSTEM_BASE
  const bounded = trimmed.length > MAX_CONTEXT_CHARS
    ? `…\n${trimmed.slice(-MAX_CONTEXT_CHARS)}`
    : trimmed
  return `${BTW_SYSTEM_BASE}\n\n<active-conversation-context>\n${bounded}\n</active-conversation-context>`
}

function toolActivityLabel(payload: Record<string, unknown> | undefined): string {
  const name = typeof payload?.tool_name === 'string' ? payload.tool_name : ''
  const args = (payload?.args && typeof payload.args === 'object')
    ? payload.args as Record<string, unknown>
    : {}
  const target = typeof args.path === 'string' ? args.path
    : typeof args.pattern === 'string' ? `"${args.pattern}"`
      : typeof args.query === 'string' ? `"${args.query}"` : ''
  switch (name.toLowerCase()) {
    case 'read': case 'read_code': return target ? `Reading ${target}…` : 'Reading file…'
    case 'grep': case 'glob': case 'search': return target ? `Searching ${target}…` : 'Searching…'
    default: return name ? `Running ${name}…` : 'Working…'
  }
}

export class BtwController {
  private state: BtwState | null = null
  private activeStream: QueryStream | null = null
  private generation = 0

  constructor(private readonly deps: BtwDeps) {}

  snapshot(): BtwState | null {
    return this.state
  }

  dismiss(): boolean {
    if (!this.state && !this.activeStream) return false
    this.generation++
    this.activeStream?.abort()
    this.activeStream = null
    this.state = null
    this.deps.onChange()
    return true
  }

  /** Dismiss only when finished/errored (used when starting a fresh normal turn). */
  dismissIfSettled(): boolean {
    if (!this.state || this.state.status === 'loading') return false
    return this.dismiss()
  }

  toggleExpanded(): boolean {
    if (!this.state) return false
    this.state = { ...this.state, expanded: !this.state.expanded }
    this.deps.onChange()
    return true
  }

  async ask(question: string): Promise<void> {
    const trimmed = question.trim()
    if (!trimmed) return
    const gen = ++this.generation
    this.activeStream?.abort()
    this.activeStream = null
    this.state = { question: trimmed, status: 'loading', answer: '' }
    this.deps.onChange()

    try {
      const systemPrompt = buildBtwSystemPrompt(this.deps.contextSnapshot?.())
      const forked = this.deps.fork(systemPrompt)
      const stream = await forked.query(trimmed)
      if (this.generation !== gen) {
        stream.abort()
        return
      }
      this.activeStream = stream
      let answer = ''
      let activity: string | undefined
      for await (const event of stream) {
        if (this.generation !== gen) break
        if (
          event.kind === 'assistant_delta'
          && event.payload?.content_type === 'text'
          && typeof event.payload?.delta === 'string'
        ) {
          answer += event.payload.delta
          activity = undefined
          this.state = { question: trimmed, status: 'loading', answer }
          this.deps.onChange()
        } else if (event.kind === 'tool_started') {
          activity = toolActivityLabel(event.payload as Record<string, unknown> | undefined)
          this.state = { question: trimmed, status: 'loading', answer, activity }
          this.deps.onChange()
        } else if (event.kind === 'tool_finished') {
          activity = undefined
          this.state = { question: trimmed, status: 'loading', answer }
          this.deps.onChange()
        } else if (event.kind === 'error') {
          const msg = String(event.payload?.message ?? 'Side question failed')
          this.state = { question: trimmed, status: 'error', answer, error: msg }
          this.deps.onChange()
          return
        }
      }
      if (this.generation !== gen) return
      this.activeStream = null
      this.state = {
        question: trimmed,
        status: 'done',
        answer: answer.trim() || '(no response)',
        ...(activity ? { activity } : {}),
      }
      this.deps.onChange()
    } catch (err) {
      if (this.generation !== gen) return
      this.activeStream = null
      const message = err instanceof Error ? err.message : String(err)
      this.state = {
        question: trimmed,
        status: 'error',
        answer: this.state?.answer ?? '',
        error: message,
      }
      this.deps.onChange()
    }
  }
}
