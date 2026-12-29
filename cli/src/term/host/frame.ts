import chalk from 'chalk'
import { tabAction, tabActionHint } from '../app/composer/input-action.js'
import { pendingQueueHint } from '../app/queue/queue-manage.js'
import { currentQueueTarget, pendingEntryState, visiblePendingEntries } from '../app/queue/pending-queue.js'
import type { SuggestController } from './suggest.js'
import type { ActivityController } from './activity.js'
import type { Agent } from '../../native/index.js'
import { assistantMessageToOutputLines } from '../../render/assistant.js'
import type { UIAssistantBlock } from '../../render/message-types.js'
import { buildUserMessage, type OutputLine } from '../../render/output.js'
import type { BackgroundTerminals } from '../app/background/background-terminals.js'
import {
  createActiveItemsNavState,
  nextActiveItemsCountdownDelay,
  reconcileActiveItemsNav,
} from '../app/background/active-items.js'
import { backgroundPanel } from '../app/selector/overlay-state.js'
import { formatStepProgressLabel } from '../app/progress/step-tray.js'
import { TranscriptPager } from '../app/session/transcript-pager.js'
import { turnReview } from '../viewmodel/turn-review.js'
import { liveSlots, liveTimeline } from '../app/run/live-display.js'
import type { RunInteraction, RunInteractionInput } from '../app/run/run-interaction.js'
import type { PromptSuggestion, SuggestionTicker } from '../app/suggestion/index.js'
import type { GitInfoProvider } from '../git-info.js'
import type { CommandWindowController } from './command-window.js'
import type { ReplState } from './state.js'
import type { RenderFrame } from '../screen/render-frame.js'
import type { RenderWakeup } from '../screen/render-wakeup.js'
import type { TermRenderer } from '../screen/renderer.js'
import { buildAdSlotBlocks, nextAdSlotRenderDelay, tickAdSlot } from '../viewmodel/ad-slot.js'
import type { HistoryRenderCache } from '../viewmodel/history-cache.js'
import { type PromptVMInput, type ViewBlock, blocksToLines, buildOutputBlocks, buildPendingQuestionBlocks, buildQueuedMessageBlocks, parseQueuedMessageLabel, updateLiveHeight } from '../viewmodel/index.js'
import { promptFromSnapshot } from '../viewmodel/prompt-snapshot.js'
import { buildRunStatusBlock } from '../viewmodel/run-status.js'
import { activeItemsRowCount, hasBreathingDot } from '../viewmodel/active-items.js'
import { SPINNER_INTERVAL_MS } from '../../ui/activity-frames.js'
import { buildStepTrayBlocks } from '../viewmodel/step-tray.js'
import { buildBtwCardBlocks } from '../viewmodel/btw-card.js'
import type { BtwController } from '../app/btw/session.js'
import { buildShellFrame } from '../viewmodel/shell.js'
import { attachUpdateNotice, standaloneUpdateNotice, updateNoticeSpans } from '../viewmodel/update-notice.js'
import type { BannerCache } from '../widgets/banner-cache.js'
import type { TerminalProgressBar } from '../widgets/progress-bar.js'
import { formatSpinnerLine } from '../widgets/spinner.js'
import { isCommandSelector, SELECTOR_OWNER } from '../../ui/selector-identity.js'

/** What this controller needs from the host. Looked up lazily on every use. */
export interface FrameDeps {
  readonly frameWakeup: RenderWakeup
  readonly agent: Agent
  readonly taskIdentity: { readonly signedIn: boolean }
  readonly appVersion: string
  readonly activity: ActivityController
  readonly backgroundTerminals: BackgroundTerminals
  readonly bannerCache: BannerCache
  readonly btw?: BtwController
  readonly progressBar?: TerminalProgressBar
  readonly commandWindow: CommandWindowController
  readonly compactHistoryCache: HistoryRenderCache
  readonly compactLines: OutputLine[]
  readonly expandedHistoryCache: HistoryRenderCache
  readonly expandedLines: OutputLine[]
  readonly gitInfo: GitInfoProvider
  readonly renderer: TermRenderer
  readonly runInteraction: RunInteraction
  readonly runInteractionInput: () => RunInteractionInput
  readonly suggest: SuggestController
  readonly suggestions: PromptSuggestion
  readonly suggestionTicker: SuggestionTicker
}

export interface FrameController {
  buildFrame(): RenderFrame
  handleHistoryTrim(view: 'compact' | 'expanded', droppedSourceLines: number): void
  invalidateTrailingStatus(): void
  refreshBannerData(): void
  resetHistoryCache(): void
}

/** Builds each terminal frame from state: prompt view-model, banner, live assistant blocks and overlays. */
export function createFrameController(st: ReplState, deps: FrameDeps): FrameController {
  function resetHistoryCache() {
    deps.compactHistoryCache.reset()
    deps.expandedHistoryCache.reset()
    // A rebuild can lay the same history out at a different height.
    st.committedPrefixMayReshape = true
    st.trailingStatusReplaced = false
  }

  function invalidateTrailingStatus() {
    deps.compactHistoryCache.reset()
    deps.expandedHistoryCache.reset()
    st.trailingStatusReplaced = true
  }

  function handleHistoryTrim(view: 'compact' | 'expanded', droppedSourceLines: number) {
    const cache = view === 'expanded' ? deps.expandedHistoryCache : deps.compactHistoryCache
    const list = view === 'expanded' ? deps.expandedLines : deps.compactLines
    const isActiveView = st.expanded === (view === 'expanded')
    const cols = deps.renderer.termCols

    if (!isActiveView || !cache.isCleanFor(cols) || st.committedBannerRows === null) {
      cache.reset()
      return
    }

    const syncedBefore = cache.syncedCount
    const oldPaintedRows = cache.renderedRowCount
    cache.reset()

    if (syncedBefore <= droppedSourceLines) {
      st.committedHistoryRows = 0
      return
    }

    // `list[0]` is the 1-line trim notice; `list[1 .. syncedBefore - droppedSourceLines]`
    // are the surviving items that were already painted on the terminal.
    const retainedSyncedCount = syncedBefore - droppedSourceLines + 1
    const rebuiltPrefix = cache.sync(list.slice(0, retainedSyncedCount), cols)
    const newPaintedRows = rebuiltPrefix.length
    const droppedPhysicalRows = oldPaintedRows - newPaintedRows
    st.committedHistoryRows = newPaintedRows
    if (droppedPhysicalRows > 0) {
      deps.renderer.dropScrollbackPrefix?.(droppedPhysicalRows, st.committedBannerRows)
    }
    if (st.commandWindowContentLines !== null && st.commandWindowContentWidth === cols && droppedPhysicalRows > 0) {
      const start = st.committedBannerRows
      if (start + droppedPhysicalRows <= st.commandWindowContentLines.length) {
        st.commandWindowContentLines = [
          ...st.commandWindowContentLines.slice(0, start),
          ...st.commandWindowContentLines.slice(start + droppedPhysicalRows),
        ]
      }
    }
  }

  function getPromptVM(nowMs: number): PromptVMInput {
    deps.suggestions.reconcile()
    deps.suggestionTicker.sync()
    const interaction = deps.runInteraction.snapshot(deps.runInteractionInput())
    const backgroundStopHint = st.overlay.kind !== 'none' || st.editor.completion ? undefined
      : interaction.kind === 'waiting-background' && interaction.backgroundStopping ? 'Stopping…'
      : interaction.interruptTarget === 'background'
        ? interaction.interruptPending ? `esc again to stop all ${interaction.backgroundTasks} task${interaction.backgroundTasks === 1 ? '' : 's'}` : 'esc twice to stop all'
        : undefined
    const activeItems = deps.backgroundTerminals.activeItems?.(nowMs)
    if (activeItems !== undefined) {
      st.activeItemsNav = reconcileActiveItemsNav(st.activeItemsNav ?? createActiveItemsNavState(), activeItems, deps.renderer.termRows)
    }
    const prompt = promptFromSnapshot({
      editor: st.editor,
      session: st.appState,
      config: st.configInfo,
      active: st.overlay.kind === 'none',
      logMode: false,
      dashboardUrl: st.serverState?.address ?? null,
      exitHint: st.exitHint,
      columns: deps.renderer.termCols,
      rows: deps.renderer.termRows,
      gitBranch: deps.gitInfo.getBranch(),
      backgroundProcessCount: deps.backgroundTerminals.runningCount(),
      ...(activeItems !== undefined ? { activeItems, activeItemsNav: st.activeItemsNav } : {}),
      backgroundStopHint,
      backgroundStopPending: interaction.interruptPending,
      busy: st.isLoading || Boolean(st.peerLive),
      interaction,
      suggestion: deps.suggestions.completing() ? '' : deps.suggestions.text(),
      suggestionPosition: deps.suggestions.position(),
      suggestionCompletion: deps.suggestions.completing() ? deps.suggestions.text() : '',
      suggestionReplacing: deps.suggestions.replacing(),
      suggestionStatus: deps.suggestions.feedback(),
      suggestionExplicit: deps.suggestions.isExplicit(),
      suggestionFrame: deps.suggestionTicker.frame,
      queuedCount: visiblePendingEntries(st.pendingQueue, currentQueueTarget(st)).length,
    })
    const pending = visiblePendingEntries(st.pendingQueue, currentQueueTarget(st))
    const action = tabAction(st.editor, { busy: st.isLoading, editing: !!st.queueEditState, skills: st.skillEntries, inventory: deps.suggest.suggestionInventory() })
    const inputHint = st.overlay.kind !== 'none' ? undefined
      : st.queueEditState ? (st.queueEditState.consumed ? 'Original sent · copy changes or Esc discard' : 'Enter save · Esc discard')
      : st.pendingEnqueue ? 'Preparing images · editing cancels enqueue'
      : tabActionHint(action) ?? (pending.length ? pendingQueueHint(pending.filter(entry => entry.paused).length) : undefined)
    return { ...prompt, inputHint, gatewayLabel: st.gatewayLabel, remotePresence: st.remoteListener?.access.onlineDevices }
  }
  function refreshBannerData(): void {
    if (deps.bannerCache.refresh(deps.agent.cwd, deps.agent.skillsDirs())) deps.renderer.requestRender()
  }

  function currentBannerText(): string {
    return deps.bannerCache.render({
      version: deps.appVersion,
      model: deps.agent.model,
      cwd: deps.agent.cwd,
      configInfo: st.configInfo,
      signedIn: deps.taskIdentity.signedIn,
      columns: deps.renderer.termCols,
      rows: deps.renderer.termRows,
      serverState: st.serverState,
      releaseNotes: st.releaseNotes,
      installDrift: st.installDrift,
    }, deps.renderer.frameStartsInScrollback)
  }

  // --- buildFrame: the single render callback for the new differential renderer ---
  // Live-partial memo: spinner ticks (10/s) and keystrokes repaint the frame
  // without changing the assistant content. The reducer replaces the content
  // array on every real change, so reference equality is an exact dirty check
  // and pure-repaint frames skip the Markdown pipeline entirely.
  const EMPTY_ASSISTANT_CONTENT: UIAssistantBlock[] = []

  function buildPartialAssistantBlocks(prevKind: string | undefined): ViewBlock[] {
    if (!st.isLoading && st.peerLive) {
      const peer = st.peerLive
      const promptKey = peer.activePrompt ? `${peer.terminal}:${peer.generation}:${peer.activePrompt.id}` : null
      const showPrompt = Boolean(peer.activePrompt && promptKey !== st.peerCommittedPromptKey)
      const lines: OutputLine[] = [
        ...(showPrompt && peer.activePrompt ? buildUserMessage(peer.activePrompt.text, peer.activePrompt.timestamp) : []),
        ...assistantMessageToOutputLines(liveTimeline(peer.partialContent, st.expanded), st.expanded, { streaming: peer.streaming }),
      ]
      return lines.length > 0 ? buildOutputBlocks(lines, { prevKind, columns: deps.renderer.termCols }) : []
    }
    const content = st.streamMachine?.pendingSwitch?.content
      ?? st.streamMachine?.appState.currentAssistantContent ?? EMPTY_ASSISTANT_CONTENT
    // Only provider deltas are provisional. The entire partial message stays in
    // the dynamic zone and is reparsed on every content delta, matching pi: a
    // growing table can update its rows and column geometry through line diffs.
    const streaming = st.spinnerState.streaming
    const columns = deps.renderer.termCols
    if (
      st.partialBlocksMemo
      && st.partialBlocksMemo.content === content
      && st.partialBlocksMemo.expanded === st.expanded
      && st.partialBlocksMemo.streaming === streaming
      && st.partialBlocksMemo.columns === columns
      && st.partialBlocksMemo.prevKind === prevKind
    ) {
      return st.partialBlocksMemo.blocks
    }
    // Lay out the visible prefix with the same margins and card renderer as history.
    const blocks = buildOutputBlocks(assistantMessageToOutputLines(liveTimeline(content, st.expanded), st.expanded, {
      streaming,
    }), {
      prevKind,
      columns,
    })
    st.partialBlocksMemo = { content, expanded: st.expanded, streaming, columns, prevKind, blocks }
    return blocks
  }

  function buildFrame(): RenderFrame {
    if (st.destroyed) return { lines: [] }

    // An overlay owns the screen, so hold the caret solid rather than
    // animating behind a modal.

    // 1. Banner
    const banner = currentBannerText()
    const bannerLines = banner ? banner.split('\n') : []

    // 2. History (committed output lines) — incrementally cached so the
    // high-frequency spinner/delta/keystroke renders skip re-flattening the
    // whole transcript. The cache extends in place on append and rebuilds only
    // on reset (clear/replace), width change, or shrink. See HistoryRenderCache.
    const cols = deps.renderer.termCols
    const widthChanged = cols !== st.liveContentWidth
    if (widthChanged) {
      st.liveContentWidth = cols
      st.liveContentMaxHeight = 0
    }
    const cache = st.expanded ? deps.expandedHistoryCache : deps.compactHistoryCache
    const cachedHistoryLines = cache.sync(st.expanded ? deps.expandedLines : deps.compactLines, cols)
    const bannerRows = bannerLines.length
    // Rows above this index are committed transcript; render diagnostics use it
    // to attribute a repaint to history, the live partial, or the live region.
    st.historyRowCount = bannerRows + cachedHistoryLines.length
    // The renderer cannot patch scrollback, so a prefix that shifts instead of
    // appending must be announced or it leaves a duplicated row and a lost one.
    if (st.committedBannerRows !== null) {
      const bannerShifted = bannerRows !== st.committedBannerRows
      const historyShrunk = cachedHistoryLines.length < st.committedHistoryRows
      const prefixReshaped = st.committedPrefixMayReshape && cachedHistoryLines.length !== st.committedHistoryRows
      const viewportTop = deps.renderer.viewportTop ?? 0
      const trailingStatusInViewport = st.trailingStatusReplaced
        && !bannerShifted
        && !st.committedPrefixMayReshape
        && bannerRows + Math.max(0, Math.min(cachedHistoryLines.length, st.committedHistoryRows) - 1) >= viewportTop
      const shifted = bannerShifted || (!trailingStatusInViewport && (historyShrunk || prefixReshaped))
      // A resize reflows the viewport without replaying history. Explicit
      // edits still take precedence, including an edit concurrent with resize.
      if (shifted && (!widthChanged || st.committedPrefixMayReshape)) deps.renderer.invalidateScrollback()
    }
    st.committedBannerRows = bannerRows
    st.committedHistoryRows = cachedHistoryLines.length
    st.committedPrefixMayReshape = false
    st.trailingStatusReplaced = false

    // 3. Ordered partial assistant message (thinking/text/tool calls). Markdown
    // prefixes can legitimately reparse into fewer rows as a fence/list/table
    // becomes complete. Track history + partial as one region: when completion
    // moves the same content from partial into history its total height remains
    // continuous, and any transient parser shrink is absorbed above the footer.
    const partialLines = blocksToLines(buildPartialAssistantBlocks(cache.trailingKind))
    const livePartialHeight = partialLines.length
    const liveContentHeight = cachedHistoryLines.length + livePartialHeight
    // The monotonic-height guard is only needed while visible partial content is
    // being reparsed. At the start of a fresh LLM call currentAssistantContent is
    // empty; retaining the previous call's peak then creates up to eight literal
    // blank rows above Thinking…. Reset immediately until the first visible block.
    const liveHeight = updateLiveHeight(
      st.liveContentMaxHeight,
      liveContentHeight,
      (st.isLoading || Boolean(st.peerLive)) && livePartialHeight > 0,
    )
    st.liveContentMaxHeight = liveHeight.maxHeight
    const paddingLines: string[] = liveHeight.padding > 0
      ? new Array<string>(liveHeight.padding).fill('')
      : []

    // The cached history is already flattened ANSI; it joins the frame as-is.
    // Re-wrapping it in spans and re-flattening every frame costs three
    // allocations and a fresh string per transcript row, which in a long
    // session is tens of milliseconds and hundreds of MB/s of garbage. The
    // renderer reuses the same string objects to skip finalizing those rows.
    const latestContentLines = bannerLines.concat(cachedHistoryLines, partialLines, paddingLines)
    const commandWindowIsMounted = deps.commandWindow.commandWindowMounted()
    if (
      commandWindowIsMounted
      && (st.commandWindowContentLines === null || st.commandWindowContentWidth !== cols)
    ) {
      // Background commits stay frozen while the command window is mounted,
      // but a resize must rebuild wrapping before the renderer repaints the
      // new viewport without replaying history.
      st.commandWindowContentLines = latestContentLines
      st.commandWindowContentWidth = cols
    }
    const contentLines = commandWindowIsMounted
      ? st.commandWindowContentLines ?? latestContentLines
      : latestContentLines
    // Everything below the committed transcript is repaintable, whichever
    // branch below builds it. A mounted command window freezes this boundary,
    // so late history/status commits cannot move its selector or composer.
    st.liveRegionStartRow = contentLines.length
    const frameNow = Date.now()
    const activity = deps.activity.current()
    const prompt = getPromptVM(frameNow)
    const activeItemsNow = prompt.activeItems ?? []
    const compacting = Boolean(deps.runInteractionInput().compacting)
    const peerMirroring = !st.isLoading && Boolean(st.peerLive?.busy)
    const effectiveSteps = peerMirroring ? (st.peerLive?.steps ?? []) : st.liveSteps
    const stepsActive = !compacting && (st.isLoading || st.backgroundWaitSince !== null || peerMirroring)
    deps.progressBar?.update({
      active: stepsActive,
      steps: effectiveSteps,
      waitingForUser: st.overlay.kind === 'ask-user',
      hasWaitingInputTask: activeItemsNow.some(item => Boolean(item.process.waiting_for_input)),
    })
    const btwState = deps.btw?.snapshot()
    const slots = liveSlots({
      active: stepsActive, steps: effectiveSteps, covered: st.overlay.kind !== 'none' || commandWindowIsMounted,
      typingCommand: Boolean(st.editor.completion), hasBtw: !!btwState, hasActivity: !!activity,
      backgroundOnly: activity?.kind === 'spinner' && activity.state.phase === 'awaiting_background',
      hasActiveItems: activeItemsNow.length > 0,
    })
    const attachStepTrayToSpinner = slots.steps && activity?.kind === 'spinner' && slots.activity
    let spinnerBlock = activity && slots.activity
      ? buildRunStatusBlock(formatSpinnerLine(activity.state, frameNow, activity.stats, {
          ...activity.options,
          columns: cols,
          ...(attachStepTrayToSpinner ? { stepPrefix: formatStepProgressLabel(effectiveSteps) } : {}),
        }), cols)
      : null

    // One lifecycle tick and one optional wakeup per frame. Static text sleeps
    // until its rotation deadline instead of repainting at animation cadence.
    const adSlotNow = frameNow
    const adSlotTick = tickAdSlot(st.adSlot, adSlotNow)
    const preEditorBlocks: ViewBlock[] = []
    // Build pending messages upfront so the height budget accounts for them,
    // then mount them last in `preEditorBlocks` (right above the composer's top
    // rule, beneath the spinner and step tray). The queue manager suppresses
    // the duplicate copy while its selector is open.
    const queueManagerOpen = st.overlay.kind === 'selector' && st.overlay.state.owner === SELECTOR_OWNER.queue
    const pendingNow = visiblePendingEntries(st.pendingQueue, currentQueueTarget(st))
    const queuedItems = queueManagerOpen
      ? []
      : pendingNow.length > 0
        ? pendingNow.map(entry => ({ text: entry.text, state: pendingEntryState(entry) }))
        : (!st.isLoading && st.peerLive?.queuedLabels?.length
            ? st.peerLive.queuedLabels.map(parseQueuedMessageLabel)
            : [])
    const queuedBlocks = buildQueuedMessageBlocks(queuedItems, cols, {
      compacting: Boolean(deps.runInteractionInput().compacting),
    })
    const queuedRows = queuedBlocks.reduce((total, b) => total + b.lines.length, 0)
    const pendingQuestionBlocks = st.pendingQuestions.length > 0 && st.overlay.kind !== 'ask-user'
      ? buildPendingQuestionBlocks(st.pendingQuestions.length, cols)
      : []
    const pendingQuestionRows = pendingQuestionBlocks.reduce(
      (total, b) => total + b.lines.length + (b.marginTop ?? 0), 0)
    const adDelay = nextAdSlotRenderDelay(st.adSlot, adSlotTick, adSlotNow,
      slots.card === 'idle' && queuedRows === 0 && pendingQuestionRows === 0 && deps.renderer.termCols >= 30)
    // During a turn the spinner already repaints the strip. While idle, share
    // one wakeup across the ad slot, breathing dots, and live schedule
    // countdowns so ticks stay phase-locked to second boundaries.
    const stripVisible = !commandWindowIsMounted
      && !backgroundPanel(st.overlay)
      && st.overlay.kind !== 'help'
      && st.overlay.kind !== 'transcript-scroll'
      && !(st.overlay.kind === 'selector' && st.focusedCommandWindowGeneration !== null && isCommandSelector(st.overlay.state))
      && !(st.overlay.kind === 'none' && st.commandWindowPreview?.kind === 'selector')
    const animate = !st.isLoading && st.overlay.kind === 'none' && chalk.level >= 2
      && hasBreathingDot(activeItemsNow, st.activeItemsNav, prompt.rows)
    const countdownDelay = !st.isLoading && stripVisible
      ? nextActiveItemsCountdownDelay(activeItemsNow, st.activeItemsNav, prompt.rows)
      : null
    let nextDelay = adDelay
    for (const candidate of [animate ? SPINNER_INTERVAL_MS : null, countdownDelay]) {
      if (candidate !== null) nextDelay = nextDelay === null ? candidate : Math.min(nextDelay, candidate)
    }
    deps.frameWakeup.replace(nextDelay)
    // Update notice: sits on the same row as the spinner so a long wait
    // never grows an extra blank line above the composer. Staged is green
    // because it wants to be seen: "restart when convenient". Downloading
    // and manual-only-available are dim background noise. Failures stay
    // silent; the manual /update reports them with full context.
    let updateNotice = updateNoticeSpans({
      status: st.updateStatus,
      version: st.updateVersion,
      availableVersion: st.updateAvailable?.version ?? null,
      visible: st.overlay.kind === 'none' && !commandWindowIsMounted,
      busy: spinnerBlock !== null,
    })
    if (spinnerBlock && updateNotice) {
      spinnerBlock = attachUpdateNotice(spinnerBlock, updateNotice, deps.renderer.termCols)
      updateNotice = null
    }
    // Reserve space once for the composer, context, queue, status and task
    // strip. The side question and checklist must share what is left.
    const stripRows = activeItemsRowCount(activeItemsNow, st.activeItemsNav, prompt.rows, {
      stopHint: prompt.backgroundStopHint, stopPending: prompt.backgroundStopPending,
    })
    const hasPreQueueBlock = Boolean(spinnerBlock || slots.steps || (btwState && slots.card === 'btw') || updateNotice)
    const queuedHeight = queuedRows > 0 ? queuedRows + (hasPreQueueBlock ? 0 : 1) : 0
    const reserved = 8 + stripRows + queuedHeight + pendingQuestionRows
      + (spinnerBlock ? 1 + (spinnerBlock.marginTop ?? 0) : 0)
    const room = Math.max(0, prompt.rows - reserved)
    const sideCard = btwState && slots.card === 'btw'
      ? buildBtwCardBlocks(btwState, cols, { rows: prompt.rows, maxRows: room }) : []
    preEditorBlocks.push(...sideCard)
    if (spinnerBlock) preEditorBlocks.push(spinnerBlock)
    if (slots.steps) {
      const sideRows = sideCard.reduce((total, b) => total + b.lines.length + (b.marginTop ?? 0), 0)
      preEditorBlocks.push(...buildStepTrayBlocks(effectiveSteps, stepsActive, cols, {
        attachToSpinner: attachStepTrayToSpinner, maxRows: Math.max(0, room - sideRows),
      }))
    }
    // The ad slot is an idle-time surface: hidden while a task, `/btw` card, or queued prompt is visible.
    if (adSlotTick.content && slots.card === 'idle' && !updateNotice && queuedRows === 0 && pendingQuestionRows === 0) {
      preEditorBlocks.push(...buildAdSlotBlocks(st.adSlot, adSlotTick, deps.renderer.termCols, adSlotNow))
    }
    if (updateNotice) {
      preEditorBlocks.push(standaloneUpdateNotice(updateNotice, deps.renderer.termCols, preEditorBlocks.length > 0))
    }
    if (queuedBlocks.length > 0) {
      const marginTop = preEditorBlocks.length > 0 ? 0 : 1
      preEditorBlocks.push(...queuedBlocks.map((b, i) => i === 0 ? { ...b, marginTop } : b))
    }
    if (pendingQuestionBlocks.length > 0) preEditorBlocks.push(...pendingQuestionBlocks)

    if (st.overlay.kind === 'transcript-scroll') {
      const pager = st.overlay.pager ??= new TranscriptPager(st.overlay.top)
      const history = st.expanded ? deps.expandedLines : deps.compactLines
      pager.sync({
        lines: contentLines, requests: cache.requests, banner: bannerRows, columns: cols, expanded: st.expanded,
        review: (start, end) => turnReview(history.slice(start, end), st.turnSummaries, cols),
      })
      st.overlay.top = pager.top
    }
    const frame = buildShellFrame({
      contentLines,
      committedRows: st.historyRowCount,
      preEditorBlocks,
      prompt,
      overlay: st.overlay,
      commandFocused: st.focusedCommandWindowGeneration !== null,
      preview: st.commandWindowPreview,
      expanded: st.expanded,
    })
    st.selectorPreviewViewport = frame.previewViewport
    return frame
  }

  return { buildFrame, handleHistoryTrim, invalidateTrailingStatus, refreshBannerData, resetHistoryCache }
}
