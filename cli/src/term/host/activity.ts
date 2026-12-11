import type { LoopSession } from '../../features/loop/session.js'
import type { UIToolCall } from '../../render/message-types.js'
import { assistantToolCalls, thinkingStatusSnippet } from '../app/run/assistant-content.js'
import { isProgressMetaToolName } from '../app/progress/step-tray.js'
import { toolActivity } from '../../render/tool-activity.js'
import type { ManualCompaction } from '../app/run/manual-compaction.js'
import type { RunInteraction, RunInteractionInput } from '../app/run/run-interaction.js'
import type { AwaitedTasks } from '../viewmodel/run-status.js'
import { compactionToolName, spinnerStatsFromLastUsage } from '../widgets/spinner.js'
import type { ReplState } from './state.js'

export interface ActivityDeps {
  readonly awaitedTaskSummary: (calls: UIToolCall[]) => AwaitedTasks | undefined
  readonly loopSession: LoopSession
  readonly manualCompaction: ManualCompaction
  readonly runInteraction: RunInteraction
  readonly runInteractionInput: () => RunInteractionInput
}

/** One source for both status bars. Gating editing, stopping or answering is a
 * different concern: a selector on the Mac must not turn Thinking into Busy. */
export function createActivityController(st: ReplState, deps: ActivityDeps) {
  function current() {
    if (st.overlay.kind === 'ask-user') return null
    const interaction = () => deps.runInteraction.snapshot(deps.runInteractionInput())
    if (st.isLoading) {
      const content = st.streamMachine?.appState.currentAssistantContent ?? []
      const calls = assistantToolCalls(content)
      const thinkingLabel = st.spinnerState.phase === 'thinking' ? thinkingStatusSnippet(content) : undefined
      const usagePending = st.streamMachine?.activeLlmCall ?? false
      const state = deps.manualCompaction.active ? {...st.spinnerState, toolName:compactionToolName(st.manualCompactionPhase,st.manualCompactionActivity)} : st.spinnerState
      // The newest running call names the work, as agy's status row does. Only
      // while the spinner shows that call: host steps and ask_user keep their own label.
      const running = calls.findLast(call => call.status === 'running' && !isProgressMetaToolName(call.name))
      const actionLabel = state.phase === 'executing' && running && running.name === state.toolName && !/^ask_?user$/i.test(running.name)
        ? toolActivity(running) : undefined
      const stats = deps.manualCompaction.active || st.foregroundCommand ? undefined : spinnerStatsFromLastUsage(st.appState.currentRunStats.lastLlmUsage,
        usagePending && !calls.length ? state.tokenCount : 0, usagePending)
      return {kind:'spinner' as const,state,stats, options:{interaction:interaction(),awaitedTasks:deps.awaitedTaskSummary(calls), ...(thinkingLabel ? {thinkingLabel} : {}), ...(actionLabel ? {actionLabel} : {})}}
    }
    if (st.peerLive?.spinner) {
      return {
        kind: 'spinner' as const,
        state: st.peerLive.spinner,
        stats: st.peerLive.spinnerStats,
        options: { interaction: interaction() },
      }
    }
    if (deps.loopSession.waiting) {
      const wait = deps.loopSession.waitRemaining()
      return wait ? {kind:'loop' as const,wait:{...wait,stopPending:interaction().interruptPending}} : null
    }
    if (st.backgroundWaitSince !== null) return {kind:'spinner' as const, state:{...st.backgroundWaitSpinner,phaseStartedAt:st.backgroundWaitSince}, stats:undefined, options:{interaction:interaction(),hideInteractionHint:true}}
    return null
  }
  return { current }
}
export type ActivityController = ReturnType<typeof createActivityController>
