import type { AskUserAnswer, AskUserParams } from '../../features/host-tools.js'
import type { OutputLine } from '../../render/output.js'
import type { SessionHook } from '../../session/hook.js'
import { prefixedAskLines } from '../app/run/ask-user.js'
import type { ScrollbackController } from './scrollback.js'
import type { PendingQuestion, ReplState } from './state.js'
import type { TermRenderer } from '../screen/renderer.js'
import { type AskQuestion, askResponses, createAskState, handleAskKeyEvent } from '../../ui/ask.js'
import type { KeyEvent } from '../../ui/keys.js'

/** What this controller needs from the host. Looked up lazily on every use. */
export interface AskDeps {
  readonly freezeTerminalTitle: (suffix?: string | undefined) => void
  readonly renderer: TermRenderer
  readonly scrollback: ScrollbackController
  readonly sessionHook: SessionHook
  readonly unfreezeTerminalTitle: () => void
}

export interface AskController {
  readonly collectAskUserAnswers: (params: AskUserParams) => Promise<AskUserAnswer[] | null>
  handleAskKey(event: KeyEvent): void
  answerRequest(id: string, answers: string[]): boolean
  readonly presentAskQuestions: (questions: AskQuestion[], resumeState?: "idle" | "working", transient?: boolean, owner?: symbol | undefined) => Promise<AskUserAnswer[] | null>
  pendingCount(): number
  hasPendingAsk(): boolean
  activeAsk(): PendingQuestion | null
  reopenPendingAsk(): boolean
  minimizePendingAsk(): boolean
  cancelActiveAsk(): boolean
  resolvePendingAsk(): void
}

/** The ask-user question queue: promise bridges for host tools and its keyboard handling. */
export function createAskController(st: ReplState, deps: AskDeps): AskController {
  function show(entry: PendingQuestion) {
    deps.sessionHook.state('blocked')
    st.overlay = { kind: 'ask-user', state: entry.state }
    deps.freezeTerminalTitle('?')
    deps.renderer.requestRender()
  }

  /** Resolve the oldest pending question (either answered or cancelled). */
  function finishActive(answers: AskUserAnswer[] | null) {
    const entry = st.pendingQuestions.shift()
    if (!entry) return
    const wasVisible = st.overlay.kind === 'ask-user'
    deps.sessionHook.state(entry.resumeState)
    entry.resolve(answers)
    if (st.pendingQuestions.length > 0) {
      if (wasVisible) show(st.pendingQuestions[0]!)
      else deps.renderer.requestRender()
      return
    }
    if (st.overlay.kind === 'ask-user') st.overlay = { kind: 'none' }
    deps.unfreezeTerminalTitle()
    deps.renderer.requestRender()
  }

  /** Resolve every awaiting ask-user question as cancelled. Safe to call on
   *  every teardown path (interrupt, cancel, cleanup) so a suspended
   *  host-tool dispatch never strands the run loop. */
  function resolvePendingAsk() {
    const pending = st.pendingQuestions.splice(0)
    if (pending.length === 0) return
    if (st.overlay.kind === 'ask-user') st.overlay = { kind: 'none' }
    deps.unfreezeTerminalTitle()
    for (const entry of pending) {
      deps.sessionHook.state(entry.resumeState)
      entry.resolve(null)
    }
    deps.renderer.requestRender()
  }

  function presentAskQuestions(
    questions: AskQuestion[],
    resumeState: 'working' | 'idle' = 'working',
    transient = false,
    owner?: symbol,
    requestId?: string,
  ): Promise<AskUserAnswer[] | null> {
    return new Promise(resolve => {
      const entry: PendingQuestion = {
        id: requestId ?? crypto.randomUUID(),
        questions,
        state: { ...createAskState(questions), transient, owner, requestId },
        transient,
        owner,
        requestId,
        resumeState,
        resolve,
      }
      const first = st.pendingQuestions.length === 0
      st.pendingQuestions.push(entry)
      // Later questions queue behind the active one instead of cancelling it.
      if (first) show(entry)
    })
  }

  const collectAskUserAnswers = (params: AskUserParams) =>
    presentAskQuestions(
      params.questions.map(q => ({
        header: q.header,
        question: q.question,
        options: q.options.map(o => ({ label: o.label, description: o.description })),
      })), 'working', false, undefined, crypto.randomUUID(),
    )

  function answerRequest(id: string, answers: string[]): boolean {
    const entry = st.pendingQuestions[0]
    if (!entry || entry.requestId !== id) return false
    if (entry.questions.length !== answers.length) return false
    submitAnswers(entry, entry.questions.map((q, i) => ({
      header: q.header,
      question: q.question,
      answer: answers[i]!,
    })))
    return true
  }

  function submitAnswers(entry: PendingQuestion, response: AskUserAnswer[]) {
    if (!entry.transient) {
      const answerLines: OutputLine[] = response.flatMap((r, i) => [
        ...prefixedAskLines(r.question, '  • ').map((text, row) => ({ id: `sys-ask-${i}-question-${row}`, kind: 'system' as const, text })),
        ...prefixedAskLines(r.answer, '    → ').map((text, row) => ({ id: `sys-ask-${i}-answer-${row}`, kind: 'system' as const, text })),
      ])
      st.conversationTail.append('notice', answerLines.map(l => l.text).join('\n'))
      deps.scrollback.commitLines(answerLines)
    }
    finishActive(response)
  }

  function handleAskKey(event: KeyEvent) {
    const entry = st.pendingQuestions[0]
    if (!entry) return

    const extra = event.type === 'char'
      ? event.char
      : event.type === 'paste'
        ? event.text
        : event.type === 'ctrl' && (event.key === 'n' || event.key === 'p')
          ? event.key
          : undefined
    const eventType = event.type === 'ctrl' && (event.key === 'n' || event.key === 'p')
      ? `ctrl+${event.key}`
      : event.type
    const result = handleAskKeyEvent(entry.state, eventType, extra)

    switch (result.action) {
      case 'cancel':
        // Resolve the awaiting host tool as cancelled; the tool maps this to a
        // tool error so the engine's run continues rather than hanging.
        if (!entry.transient) {
          const text = '  ⏺ Cancelled.'
          st.conversationTail.append('notice', text)
          deps.scrollback.commitSystem('sys-ask-cancel', text)
        }
        finishActive(null)
        return
      case 'submit':
        submitAnswers(entry, askResponses(result.state))
        return
      case 'update':
        entry.state = result.state
        st.overlay = { kind: 'ask-user', state: entry.state }
        deps.renderer.requestRender()
        return
    }
  }

  function cancelActiveAsk(): boolean {
    if (st.pendingQuestions.length === 0) return false
    finishActive(null)
    return true
  }

  function minimizePendingAsk(): boolean {
    if (st.overlay.kind !== 'ask-user' || st.pendingQuestions.length === 0) return false
    st.overlay = { kind: 'none' }
    deps.unfreezeTerminalTitle()
    deps.renderer.requestRender()
    return true
  }

  function reopenPendingAsk(): boolean {
    if (st.overlay.kind === 'ask-user' || st.pendingQuestions.length === 0) return false
    show(st.pendingQuestions[0]!)
    return true
  }

  return {
    answerRequest,
    collectAskUserAnswers,
    handleAskKey,
    presentAskQuestions,
    pendingCount: () => st.pendingQuestions.length,
    hasPendingAsk: () => st.pendingQuestions.length > 0,
    activeAsk: () => st.pendingQuestions[0] ?? null,
    reopenPendingAsk,
    minimizePendingAsk,
    cancelActiveAsk,
    resolvePendingAsk,
  }
}
