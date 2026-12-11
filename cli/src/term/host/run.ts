import { sandboxGuide, type SandboxProgress } from '../../features/sandbox/guide.js'
import { HOST_TOOL_SPECS, type AskUserParams, type HostToolExtension, composeExtensions, dispatchHostToolCall } from '../../features/host-tools.js'
import { currentModelSpec, formatModelLabel, selectModelOption } from '../../features/models/options.js'
import type { LoopSession } from '../../features/loop/session.js'
import type { TaskSession } from '../../features/task/session.js'
import { isHostToolEvent } from '../../native/contracts/query-event.js'
import type { Agent, QueryStream } from '../../native/index.js'
import type { RunThinking } from '../../render/run-thinking.js'
import type { CloudSessionSync } from '../../session/cloud-sessions.js'
import type { SessionHook } from '../../session/hook.js'
import type { SessionTranscriptSync } from '../app/session/session-sync.js'
import type { PeerSessionSync } from '../app/session/peer-sync.js'
import type { ShareNotices } from '../../session/share-notices.js'
import type { BackgroundTerminals } from '../app/background/background-terminals.js'
import type { BtwController } from '../app/btw/session.js'
import { advanceLiveProgress, type LiveProgressTracker } from '../app/progress/step-tray.js'
import { assistantToolCalls } from '../app/run/assistant-content.js'
import type { PrivacyFeed } from '../app/privacy-feed.js'
import type { ManualCompaction } from '../app/run/manual-compaction.js'
import type { RunInteraction, RunInteractionInput } from '../app/run/run-interaction.js'
import type { RunOwnership } from '../app/run/run-ownership.js'
import { createStreamMachineState, finishStreaming, reduceRunEvent } from '../app/run/stream.js'
import { createDripScheduler } from '../app/run/text-drip.js'
import type { SuggestionContext } from '../app/suggestion/context.js'
import type { PromptSuggestion, TaskWaitSuggestion } from '../app/suggestion/index.js'
import type { RendererTrace } from '../diagnostics/renderer-trace.js'
import type { ScreenLog } from '../diagnostics/screen-log.js'
import type { GitInfoProvider } from '../git-info.js'
import type { AskController } from './ask.js'
import type { CloudController } from './cloud.js'
import type { IdleController } from './idle.js'
import type { ScrollbackController } from './scrollback.js'
import type { SessionController } from './session.js'
import type { ReplState } from './state.js'
import type { SuggestController } from './suggest.js'
import { SPINNER_INTERVAL_MS } from '../../ui/activity-frames.js'
import { TITLE_INTERVAL_FRAMES } from './timing.js'
import type { Committer } from '../screen/committer.js'
import type { TermRenderer } from '../screen/renderer.js'
import { triggerAdSlot } from '../viewmodel/ad-slot.js'
import { blocksToLines, buildOutputBlocks } from '../viewmodel/index.js'
import { advanceSpinner, createSpinnerState, resetStreamStats, setSpinnerPhase } from '../widgets/spinner.js'
import { errorText } from '../../ui/format.js'

/** What this controller needs from the host. Looked up lazily on every use. */
export interface RunDeps {
  readonly agent: Agent
  readonly asks: AskController
  readonly backgroundTerminals: BackgroundTerminals
  readonly btw?: BtwController
  readonly cloudCtl: CloudController
  readonly cloudSessions: CloudSessionSync
  readonly committer: Committer
  readonly gitInfo: GitInfoProvider
  readonly idle: IdleController
  readonly loopSession: LoopSession
  readonly manualCompaction: ManualCompaction
  readonly privacyFeed: PrivacyFeed
  readonly queueLifecycle: import('../app/queue/queue-lifecycle.js').QueueLifecycle
  readonly refreshConfigInfo: () => void
  readonly renderer: TermRenderer
  readonly rendererTrace: RendererTrace
  readonly runInteraction: RunInteraction
  readonly runOwnership: RunOwnership
  readonly runThinking: RunThinking
  readonly screenLog: ScreenLog
  readonly scrollback: ScrollbackController
  readonly sessionCtl: SessionController
  readonly sessionHook: SessionHook
  readonly sessionSync?: Pick<SessionTranscriptSync, 'bindOrAbsorb' | 'absorbAfterInterrupt'>
  readonly peerSync?: Pick<PeerSessionSync, 'bind'>
  readonly setTerminalTitle: (suffix?: string | undefined, force?: boolean) => void
  readonly shareNotices: ShareNotices
  readonly suggest: SuggestController
  readonly suggestionContext: SuggestionContext
  readonly suggestions: PromptSuggestion
  readonly suggestionTaskWait: TaskWaitSuggestion
  readonly taskSession: TaskSession
}

export interface RunController {
  abandonRun(): void
  readonly beginRun: (newPrompt: boolean) => number
  interruptStream(id: string, text: string): void
  readonly ownsRun: (generation: number) => boolean
  runInteractionInput(): RunInteractionInput
  requestModelHandoff(spec: string, effort?: string): boolean
  readonly runQuery: (text: string, contentJson?: string | undefined, prebuiltStream?: QueryStream | undefined, hostToolExtension?: HostToolExtension | undefined) => Promise<boolean>
  startSpinner(): void
  stopSpinner(): void
}

/** One agent run from submit to footer: ownership, the query stream, the spinner and interrupts. */
export function createRunController(st: ReplState, deps: RunDeps): RunController {
  function runInteractionInput(): RunInteractionInput {
    const peerOwner = !st.isLoading && st.peerLive ? `peer:${st.peerLive.terminal}:${st.peerLive.generation}` : null
    return {
      active: st.isLoading || Boolean(st.peerLive),
      owner: deps.manualCompaction.active
        ? deps.manualCompaction
        : st.isLoading
          ? deps.runOwnership.owner
          : peerOwner,
      phase: st.isLoading ? st.spinnerState.phase : (st.peerLive?.spinner?.phase ?? st.spinnerState.phase),
      compacting: deps.manualCompaction.active,
      localOperation: st.foregroundCommand !== null,
      foregroundTasks: deps.backgroundTerminals.foregroundCount(),
      blockingWaits: deps.backgroundTerminals.blockingWaitCount(),
      backgroundTasks: deps.backgroundTerminals.runningCount(),
      backgroundOwner: deps.backgroundTerminals.stopTarget(),
      backgroundStopping: deps.backgroundTerminals.isStopping(),
      loopParked: !st.isLoading && deps.loopSession.waiting,
      // The start timestamp identifies one loop: `/loop` again, or a stop and
      // restart, must not inherit an armed confirmation from the previous one.
      loopOwner: deps.loopSession.snapshot?.startedAt ?? null,
    }
  }
  const beginRun = (newPrompt: boolean): number => {
    deps.suggestionContext.begin()
    if (newPrompt) deps.suggestions.cancel()
    else deps.suggestions.cancelAutomatic()
    return deps.runOwnership.begin()
  }
  const ownsRun = (generation: number): boolean => deps.runOwnership.owns(generation)
  const revokeRun = (): void => {
    deps.suggestions.cancelAutomatic()
    deps.runOwnership.revoke()
    deps.taskSession.cancelSetup()
  }

  /** A host tool runs locally once the model has finished its call. Leaving the
   *  spinner in `responding` timed the user's answers and the host's requests
   *  from the last token and reported them as a stalled stream. */
  function showHostStep(generation: number, toolName: string): void {
    if (st.destroyed || !ownsRun(generation)) return
    st.spinnerState = setSpinnerPhase(resetStreamStats(st.spinnerState), 'executing', toolName)
    if (st.streamMachine) st.streamMachine = { ...st.streamMachine, spinnerState: st.spinnerState }
    deps.renderer.requestRender()
  }

  /** Creation can take minutes: name the wait on the spinner, and keep the
   *  milestone in scrollback. A machine that exists is reported even if the
   *  turn was interrupted meanwhile. */
  function sandboxProgress(generation: number): SandboxProgress {
    return {
      step(step) { showHostStep(generation, step) },
      note(text) {
        if (st.destroyed) return
        deps.scrollback.commitSystem('sys-sandbox', `  ${text}`)
        deps.renderer.requestRender()
      },
    }
  }

  function startSpinner() {
    if (st.spinnerTimer) return
    st.titleFrame = 0
    st.spinnerTimer = setInterval(() => {
      st.spinnerState = advanceSpinner(st.spinnerState)
      if (deps.manualCompaction.active) {
        st.manualCompactionPhase = deps.manualCompaction.phase
        st.manualCompactionActivity = deps.manualCompaction.activity
      }
      if (st.streamMachine) {
        st.streamMachine = { ...st.streamMachine, spinnerState: st.spinnerState }
      }
      deps.renderer.requestRender()
      // Terminal title animation — update at ~960ms like Claude Code.
      if (st.spinnerState.frame % TITLE_INTERVAL_FRAMES === 0) {
        const glyphs = ['⠂', '⠐']
        const idx = st.titleFrame % glyphs.length
        st.titleFrame++
        deps.setTerminalTitle(glyphs[idx])
      }
    }, SPINNER_INTERVAL_MS)
  }

  function stopSpinner() {
    deps.runInteraction.clear()
    if (st.spinnerTimer) {
      clearInterval(st.spinnerTimer)
      st.spinnerTimer = null
    }
    // Always replace the final animated glyph. An ask overlay can keep the
    // title frozen while the run settles; normal title writes are correctly
    // blocked then, but the completed state must not remain stuck on ·/⠂/⠐.
    deps.setTerminalTitle(deps.idle.idleWaitTitle(), true)
  }

  function requestModelHandoff(spec: string, effort?: string): boolean {
    if (!st.isLoading) return false
    const stream = st.streamRef
    if (!stream) {
      // Starting the query is asynchronous. Bind the choice to the stream
      // once this same run acquires it, never to a different session's run.
      st.pendingModelHandoff = { spec, effort, submitted: false }
      return true
    }
    try {
      const target = stream.requestModelHandoff(spec, effort)
      st.pendingModelHandoff = { spec: target, effort, submitted: true }
      const selected = selectModelOption(st.configInfo, target)
      const label = selected ? formatModelLabel(selected.model, selected.provider, selected.group_label) : target
      const text = `  Model queued → ${label}${effort ? ` · thinking ${effort}` : ''} · next request`
      deps.scrollback.commitStatusLine({ id: 'sys-model', kind: 'system', text,
        remoteStatusText: selected ? text : '  Model queued · next request' })
      // Release only the wait. The existing shell/task and its output keep running.
      deps.backgroundTerminals.reclaimTurn()
    } catch (err) {
      deps.scrollback.commitSystem('sys-model-err', `  Model switch failed: ${errorText(err)}`, 'error')
      return false
    } finally { deps.renderer.requestRender() }
    return true
  }

  async function runQuery(
    text: string,
    contentJson?: string,
    prebuiltStream?: QueryStream,
    hostToolExtension?: HostToolExtension,
  ): Promise<boolean> {
    if (deps.cloudCtl.queryBlockedByCloudLogin()) return false
    if (st.pendingQueue.blocked) {
      prebuiltStream?.abort()
      deps.scrollback.commitSystem('sys-queue-blocked', '  Queue ownership unresolved; Ctrl+G to reconcile before starting work.')
      return false
    }
    const startupTarget = st.sessionId ?? st.queueStartupTarget
    const queueChain = deps.queueLifecycle.begin(startupTarget)
    // Only a turn the loop itself launched is a loop run. A message the user
    // types while the loop is parked runs as an ordinary turn: the wakeup
    // timer keeps counting and the loop's reschedule contract does not apply.
    // The tool is still offered, so "make it hourly" or "stop the loop" said
    // in plain words takes effect now instead of at the next wakeup.
    const loopRun = deps.loopSession.runInFlight
    // Notification-only wakeups continue the same user task; don't hide its
    // newly completed background work when the engine reads the result.
    const newPrompt = Boolean(text || contentJson || prebuiltStream)
    if (newPrompt) {
      // Match agy's `latestChecklist`: a fresh user message always starts a
      // clean step slate instead of resurrecting an old/unfinished checklist
      // from an earlier request. Notification-only wakeups (`newPrompt === false`)
      // continue the same request and keep its checklist intact.
      st.liveSteps = []
      st.liveFocus = null
      deps.btw?.dismissIfSettled()
      deps.backgroundTerminals.beginRun()
    }
    let progressTracker: LiveProgressTracker = {
      baseSteps: st.liveSteps,
      baseFocus: st.liveFocus,
      steps: st.liveSteps,
      focus: st.liveFocus,
    }
    st.composerRevision++
    const generation = beginRun(newPrompt)
    // Ordinary interactive turns can create a sandbox; an interrupted turn
    // must not open a late confirmation.
    if (!hostToolExtension && !loopRun && text && !prebuiltStream) {
      const askStep = async (params: AskUserParams) => {
        showHostStep(generation, 'ask_user')
        try { return await deps.asks.collectAskUserAnswers(params) } finally { showHostStep(generation, 'sandbox_propose') }
      }
      hostToolExtension = sandboxGuide(askStep, undefined, () => !st.destroyed && ownsRun(generation), sandboxProgress(generation))
    }
    if (deps.loopSession.active) hostToolExtension = composeExtensions(hostToolExtension, deps.loopSession.extension)
    st.runStartedAt = Date.now()
    st.runTurnCount = 0
    st.activePrompt = text ? { id: generation, text, timestamp: st.runStartedAt } : null
    st.peerLive = null
    st.peerCommittedPromptKey = null
    deps.runThinking.reset()
    st.liveContentMaxHeight = 0
    st.isLoading = true
    st.spinnerState = createSpinnerState()
    st.appState = { ...st.appState, lastCallModel: undefined }
    st.streamMachine = createStreamMachineState(st.appState, st.spinnerState)
    startSpinner()
    deps.renderer.requestRender()

    let completed = false
    let terminalError = false
    let finished = false
    try {
      // A paired window records the tree before the agent can touch it, so the
      // phone can review exactly what this run changed.
      if (st.terminalBus) {
        await st.turnChanges.begin(deps.agent.cwd)
        if (!ownsRun(generation)) { prebuiltStream?.abort(); return false }
      }
      const stream = prebuiltStream
        ?? await deps.agent.query(text, st.sessionId ?? undefined, 'interactive', contentJson, JSON.stringify(hostToolExtension?.specs ?? HOST_TOOL_SPECS))
      if (!ownsRun(generation)) {
        stream.abort()
        return false
      }
      st.streamRef = stream
      st.sessionId = stream.sessionId ?? st.sessionId
      const pending = st.pendingModelHandoff
      if (pending && !pending.submitted) {
        st.pendingModelHandoff = null
        requestModelHandoff(pending.spec, pending.effort)
      }
      deps.queueLifecycle.started(stream, st.sessionId ?? undefined)
      if (st.pendingEnqueue?.target === startupTarget && st.pendingEnqueue.chain === queueChain) st.pendingEnqueue.target = st.sessionId
      if (st.sessionId) {
        deps.taskSession.bindFlowSession(st.sessionId, hostToolExtension)
        deps.sessionHook.startSession(st.sessionId, deps.agent.cwd)
        // The query may have just persisted a formerly unbound first session,
        // and every run can change its title, turn count, and recency.
        deps.sessionCtl.invalidateResumeSessionCache()
      }
      st.appState = { ...st.appState, sessionId: st.sessionId }
      deps.screenLog.bind(stream.sessionId)
      deps.rendererTrace.bind(stream.sessionId)

      // Smooth bursty assistant text deltas across frames while flushing
      // synchronously on every tool call, phase change, or turn boundary.
      let dripTemplate: Record<string, unknown> | null = null
      const textDrip = createDripScheduler((chunk) => {
        if (st.destroyed || !ownsRun(generation) || !st.streamMachine || !dripTemplate) return
        const synthetic = {
          ...dripTemplate,
          payload: { ...(dripTemplate.payload as Record<string, unknown>), delta: chunk },
        } as unknown as Parameters<typeof reduceRunEvent>[1]
        const update = reduceRunEvent(st.streamMachine, synthetic, {
          termRows: deps.renderer.termRows,
          cloudProvider: deps.cloudCtl.activeProviderIsCloud(),
          privacyDetail: () => deps.privacyFeed.lastBlocked(st.sessionId),
        })
        st.streamMachine = update.state
        st.appState = update.state.appState
        st.spinnerState = update.state.spinnerState
        deps.renderer.requestRender()
      })

      try {
        for await (const event of stream) {
          if (st.destroyed || !ownsRun(generation)) break
          if (!st.streamMachine) break
          st.conversationTail.updatedAt = Date.now()

          if (
            !isHostToolEvent(event)
            && event.kind === 'assistant_delta'
            && event.payload?.content_type === 'text'
            && typeof event.payload?.delta === 'string'
          ) {
            const prevIdx = (dripTemplate?.payload as Record<string, unknown> | undefined)?.content_index
            if (dripTemplate && prevIdx !== event.payload.content_index) textDrip.flush()
            dripTemplate = event as unknown as Record<string, unknown>
            deps.runThinking.observe(event)
            deps.suggestionContext.observe(event)
            textDrip.enqueue(event.payload.delta)
            continue
          }
          textDrip.flush()

          if (isHostToolEvent(event)) {
          deps.suggestions.cancelAutomatic()
          showHostStep(generation, event.payload.tool_name)
          const response = await dispatchHostToolCall(
            event.payload,
            deps.asks.collectAskUserAnswers,
            hostToolExtension,
          )
          // A cancelled ask_user aborts an in-progress edit. Do not route the
          // next ordinary prompt back into a flow the user dismissed.
          if (hostToolExtension && /^(ask_user|AskUser)$/i.test(event.payload.tool_name)
              && response.content.some(part =>
            (response.is_error && part.text === 'User cancelled the question.')
            || /→ Cancel(?:\n|$)/.test(part.text))) {
            deps.taskSession.cancelFlow()
          }
          if (ownsRun(generation)) await stream.respondHostTool(JSON.stringify(response))
          continue
        }

        if (event.kind === 'run_started') {
          deps.sessionHook.startSession(event.session_id, deps.agent.cwd)
          deps.sessionHook.runStarted(event.run_id)
        } else if (event.kind === 'run_finished') {
          finished = true
          deps.sessionHook.runFinished(event.run_id)
        } else if (event.kind === 'error') {
          terminalError = true
          deps.sessionHook.runFailed(event.run_id, String(event.payload?.message ?? ''))
        }

        const pendingSwitch = st.streamMachine.pendingSwitch
        const requested = st.pendingModelHandoff
        if (requested?.submitted && (event.kind === 'llm_call_started' || event.kind === 'run_finished')) {
          syncActiveModel()
          const selectedSpec = currentModelSpec(st.configInfo, st.appState.model)
          const effort = st.configInfo?.thinkingLevel
          const callSpec = event.kind === 'llm_call_started' && `${event.payload?.provider}:${event.payload?.model}`
          if (requested.spec === selectedSpec && (requested.effort === undefined || effort === requested.effort)
              && (event.kind === 'run_finished' || callSpec === selectedSpec)) {
            st.pendingModelHandoff = null
            const selected = selectModelOption(st.configInfo, selectedSpec)
            const label = formatModelLabel(st.appState.model, st.configInfo?.provider ?? '', selected?.group_label)
            const text = `  Model → ${label}${effort ? ` · thinking ${effort}` : ''}`
            deps.scrollback.commitStatusLine({ id: 'sys-model', kind: 'system', text, remoteStatusText: text })
            deps.suggestions.credentialsChanged()
          } else if (event.kind === 'run_finished') {
            st.pendingModelHandoff = null
            deps.scrollback.commitStatusLine({ id: 'sys-model', kind: 'system', text: `  Model switch not applied → ${requested.spec}`,
              remoteStatusText: '  Model switch not applied' })
          }
        } else if (pendingSwitch && pendingSwitch.turn === undefined
            && ['llm_call_started', 'run_finished', 'error'].includes(event.kind)) {
          syncActiveModel()
        }
        deps.runThinking.observe(event)
        const update = reduceRunEvent(st.streamMachine, event, {
          termRows: deps.renderer.termRows,
          cloudProvider: deps.cloudCtl.activeProviderIsCloud(),
          privacyDetail: () => deps.privacyFeed.lastBlocked(st.sessionId),
        })

        st.streamMachine = update.state
        st.appState = update.state.appState
        for (const content of update.committedContent) st.conversationTail.appendAssistant(content)
        deps.suggestionContext.observe(event)
        st.spinnerState = update.state.spinnerState
        if (['turn_started', 'error', 'llm_call_retry', 'quota_waiting', 'outage_waiting', 'context_compaction_started'].includes(event.kind)) deps.suggestions.cancelAutomatic()
        // The server marks the model unavailable in its catalog; fetch it now
        // instead of on the next poll so the footer and /model show it while
        // this call waits. Recovery is picked up by the regular poll.
        if ((event.kind === 'quota_waiting' || event.kind === 'outage_waiting' || event.kind === 'error') && deps.cloudCtl.activeProviderIsCloud()) {
          void deps.cloudCtl.syncCloudNow(true)
        }
        if (update.sessionRevoked) deps.cloudCtl.handleCloudSessionRevoked()
        deps.shareNotices.record(st.sessionId, update.noticeLines)

        // Sync live stepTray checklist & focus summary across both flushed
        // turns (`committedContent`) and the active streaming assistant block.
        if (update.committedContent.length > 0 || event.kind === 'tool_started' || event.kind === 'tool_finished') {
          const next = advanceLiveProgress(
            progressTracker,
            update.committedContent,
            st.streamMachine?.appState.currentAssistantContent ?? [],
          )
          if (next !== progressTracker) {
            progressTracker = next
            const changed = next.steps !== st.liveSteps || next.focus !== st.liveFocus
            st.liveSteps = next.steps
            st.liveFocus = next.focus
            if (changed) deps.renderer.requestRender()
          }
        }

        // Git commands and background tasks can change inside tool subprocesses.
        // Refresh synchronously when any tool settles so the git branch and
        // inline active items strip appear in the same frame with zero pop-in flash.
        if (event.kind === 'tool_finished') {
          deps.gitInfo.refresh()
          deps.idle.syncBackgroundNow?.()
        }

        // Request re-render on each delta so streaming text appears
        if (event.kind === 'assistant_delta') {
          deps.renderer.requestRender()
        }

        if (update.commitLines.length > 0) {
          if (update.expandedCommitLines) {
            // Dual-commit: compact in compactLines, expanded in expandedLines
            const compact = update.commitLines
            const exp = update.expandedCommitLines
            deps.committer.commitDual(compact, exp)
          } else {
            deps.committer.commitDual(update.commitLines, update.commitLines)
          }
        }
        // After this step's own lines, so a masked request's card follows the
        // text it produced rather than splitting it.
        if (['llm_call_completed', 'tool_finished', 'run_finished', 'error'].includes(event.kind)) deps.scrollback.commitPrivacyHappenings()

        // Reconcile against the native queue instead of draining the visible
        // copy wholesale: OneAtATime mode may consume only the first of several
        // queued prompts at this boundary.
        if (event.kind === 'turn_started') {
          st.runTurnCount++
          if (st.runTurnCount > 1) st.activePrompt = null
          deps.queueLifecycle.reconcile()
        }

        // writeLines are log-only: LLM/COMPACT/SPILL stats that don't render in
        // the TUI. Run them through the same formatting pipeline so screen.log
        // still captures the observability detail for post-hoc debug.
        if (update.writeLines.length > 0) {
          const blocks = buildOutputBlocks(update.writeLines, { columns: deps.renderer.termCols })
          const rendered = blocksToLines(blocks)
          deps.screenLog.logLines(rendered)
        }

          if (update.rerenderStatus) deps.renderer.requestRender()
        }
        textDrip.flush()
      } finally {
        textDrip.dispose()
      }

      if (!ownsRun(generation)) return false
      flushStreamContent()
      // Safety net: commit only prompts the engine actually consumed. A prompt
      // queued during the final poll can still be pending when the run settles.
      deps.queueLifecycle.reconcile()
      completed = finished && !terminalError
    } catch (err) {
      // An interrupted run is expected to reject after its ownership has been
      // revoked. Its interruption notice was already committed synchronously;
      // touching shared state here could flush or clear a newer run.
      if (!ownsRun(generation)) return false
      flushStreamContent()
      const message = errorText(err)
      deps.suggestionContext.fail()
      deps.scrollback.commitSystem('sys-err', message, 'error')
      deps.sessionHook.runFailed(undefined, message)
      deps.queueLifecycle.reconcile()
    } finally {
      if (ownsRun(generation)) {
        // Safety net for a run that ended without run_finished/error (e.g. the
        // stream just stopped). No-op when the run already settled above.
        deps.sessionHook.settleRun()
        // Sync background tasks & wait state BEFORE flipping `isLoading` off
        // and rendering the post-run frame, so there is never an intermediate
        // empty frame that collapses then pops back 500ms later.
        deps.idle.syncBackgroundNow?.()
        deps.idle.unfreezeTerminalTitle()
        deps.queueLifecycle.settled(st.streamRef, queueChain, completed)
        st.streamRef = null
        st.pendingModelHandoff = null
        st.isLoading = false
        st.liveFocus = null
        st.activePrompt = null
        st.conversationTail.outcome = completed ? 'Completed' : 'Run failed · see the TUI'
        st.conversationTail.finishedRound = generation + st.remoteEpoch
        st.appState = { ...st.appState, lastCallModel: undefined }
        st.streamMachine = null
        stopSpinner()
        // The run no longer holds a wait; do not leave its suggestion until the next poll.
        deps.suggestionTaskWait.sync(false)
        if (!completed) deps.suggestions.cancelAutomatic()
        if (loopRun) deps.loopSession.endRun(completed ? 'ok' : 'error')
        else if (completed && deps.suggestionContext.hasAnswer) deps.suggest.requestProductSuggestion('answer')
        deps.scrollback.commitRunFooter()
        deps.sessionSync?.bindOrAbsorb(st.sessionId)
        if (st.sessionId) deps.peerSync?.bind(st.sessionId)
        if (deps.taskSession.unfinishedFlow(hostToolExtension)) {
          deps.scrollback.commitSystem('sys-task-incomplete', '  Task change not saved yet · reply to continue editing, or /task cancel')
        }
        // Fresh ads/models belong in the background: awaiting the catalog here
        // stalled the prompt for the whole HTTP round-trip after every turn.
        void deps.cloudCtl.syncCloudNow(true)
        if (st.sessionId) deps.cloudSessions.schedulePush(st.sessionId)
        triggerAdSlot(st.adSlot, Date.now())
        deps.renderer.requestRender()
        deps.queueLifecycle.dispatchNext()
      }
    }

    if (!ownsRun(generation) || !completed) return false

    // Final metadata is saved as the stream settles. Force the next /resume to
    // observe those values even if some background consumer repopulated a
    // snapshot while the run was active.
    deps.sessionCtl.invalidateResumeSessionCache()
    return true
  }

  /** Stop the current run before leaving its session (`/new`, `/clear`).
   *  A run may still be waiting for `agent.query` to return its stream, e.g.
   *  a background-task wake on a long session. Revoking it is what keeps that
   *  stream, once it arrives, from rebinding the old session and writing its
   *  snapshot of the old state (title, share badge) back over the new one. */
  function abandonRun() {
    st.pendingEnqueue = null
    st.pendingModelHandoff = null
    if (!st.isLoading) return
    revokeRun()
    deps.manualCompaction.abort()
    const interruptedStream = st.streamRef
    interruptedStream?.abort()
    deps.queueLifecycle.pause(interruptedStream)
    st.streamRef = null
    st.isLoading = false
    st.liveFocus = null
    st.activePrompt = null
    flushStreamContent(true)
    st.appState = { ...st.appState, lastCallModel: undefined }
    st.streamMachine = null
    stopSpinner()
    st.runStartedAt = null
  }

  /** The addon owns the live selection. Call identity alone is not a selection. */
  function syncActiveModel() {
    deps.refreshConfigInfo()
    st.appState = { ...st.appState, model: deps.agent.model }
    if (st.streamMachine) {
      st.streamMachine = {
        ...st.streamMachine,
        appState: { ...st.streamMachine.appState, model: st.appState.model },
      }
    }
  }

  /** Flush pending output before retiring the stream, including on cancellation. */
  function flushStreamContent(interrupted = false) {
    if (!st.streamMachine) return
    if (st.streamMachine.pendingSwitch) syncActiveModel()
    const flushed = finishStreaming(st.streamMachine, interrupted)
    st.streamMachine = flushed.state
    st.appState = flushed.state.appState
    for (const content of flushed.committedContent) st.conversationTail.appendAssistant(content)
    if (flushed.committedContent.length > 0) {
      const next = advanceLiveProgress(
        { baseSteps: st.liveSteps, baseFocus: st.liveFocus, steps: st.liveSteps, focus: st.liveFocus },
        flushed.committedContent,
        [],
      )
      st.liveSteps = next.steps
    }
    deps.scrollback.commitFlushResult(flushed)
  }

  function interruptStream(id: string, text: string) {
    deps.suggestionContext.interrupt()
    deps.idle.unfreezeTerminalTitle()
    // Revoke ownership before aborting: native abort settles asynchronously,
    // and its rejected Promise must not later emit a second Interrupted/error
    // or clear a newer query that the user starts immediately afterward.
    revokeRun()
    // Esc cancels this turn, not the recurring task. Only an explicit loop
    // stop (or confirmed Esc while parked) should cancel future wakeups.
    deps.loopSession.endRun('interrupted')
    if (deps.loopSession.active) text += ' Loop remains active; /loop stop to stop.'
    // If an interactive host-tool overlay is awaiting, resolve it as cancelled
    // so the suspended dispatch in runQuery unblocks instead of hanging the
    // run loop forever.
    deps.asks.resolvePendingAsk()
    deps.asks.resolvePendingTaskModel()
    const interruptedStream = st.streamRef
    interruptedStream?.abort()
    deps.queueLifecycle.pause(interruptedStream)
    st.streamRef = null
    st.pendingModelHandoff = null
    st.isLoading = false
    st.liveFocus = null
    st.activePrompt = null
    flushStreamContent(true)
    st.appState = { ...st.appState, lastCallModel: undefined }
    st.streamMachine = null
    stopSpinner()
    // Unconsumed work stays paused and individually recoverable with Esc.
    // The transcript has no record of a user-side interrupt, so this line is
    // captured as a client notice and survives into a shared session.
    st.conversationTail.outcome = 'Stopped'
    st.conversationTail.append('notice', text)
    deps.committer.commitNotice([{ id, kind: 'cancelled', text }])
    deps.scrollback.commitRunFooter()
    deps.sessionSync?.absorbAfterInterrupt(st.sessionId)
    if (st.sessionId) deps.peerSync?.bind(st.sessionId)
    deps.idle.syncBackgroundNow?.()
    deps.backgroundTerminals.parkUntilBackground()
    deps.sessionHook.settleRun()
  }

  return { abandonRun, beginRun, interruptStream, ownsRun, requestModelHandoff, runInteractionInput, runQuery, startSpinner, stopSpinner }
}
