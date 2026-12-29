import type { TerminalBus } from '../../features/remote/discovery.js'
import type { SharedEnvironment } from '../../features/remote/environment.js'
import type { RemoteSessionSearch } from '../../features/remote/protocol.js'
import type { PeerPrompt, PeerSessionSnapshot } from '../../features/remote/peer-session.js'
import { ConversationTail } from '../app/remote/conversation.js'
import type { OutputLine } from '../../render/output.js'
import { TurnChanges, type TurnChangeSummary } from '../../features/remote/turn-changes.js'
import { createInitialState } from '../app/run/state.js'
import { createPendingQueueState } from '../app/queue/pending-queue.js'
import { createSpinnerState, setSpinnerPhase } from '../widgets/spinner.js'
import { createEditorState, createHistoryState } from '../input/editor.js'
import { createAdSlotState } from '../viewmodel/ad-slot.js'
import { createActiveItemsNavState, type ActiveItemsNavState } from '../app/background/active-items.js'
import { liveProgressFrom, type LiveProgressTracker, type StepItem } from '../app/progress/step-tray.js'
import type { AskUserAnswer } from '../../features/host-tools.js'
import type { AskQuestion, AskState } from '../../ui/ask.js'
import type { ServiceHost } from '../../features/remote/service-host.js'
import type { ConfigInfo, ForkedAgent, QueryStream, SessionMeta } from '../../native/index.js'
import type { UIAssistantBlock } from '../../render/message-types.js'
import type { AuthWatcher } from '../app/auth/auth-watch.js'
import type { SuggestionTrigger } from '../app/composer/composer-guidance.js'
import type { SkillEntry } from '../../commands/skill/scan.js'
import type { PendingQueueState, QueueTarget, StartupQueueTarget } from '../app/queue/pending-queue.js'
import type { ComposerSnapshot } from '../app/composer/snapshot.js'
import type { ManagedQueuedPrompt } from '../app/queue/queue-manage.js'
import type { AppState } from '../app/run/state.js'
import type { StreamMachineState } from '../app/run/stream.js'
import type { OverlayState } from '../app/selector/overlay-state.js'
import type { ServerState } from '../app/server.js'
import type { ShareSelector } from '../app/session/share-selector.js'
import type { TerminalInputBuffer } from '../input/buffer.js'
import type { EditorState, HistoryState } from '../input/editor.js'
import type { AdSlotState } from '../viewmodel/ad-slot.js'
import type { ViewBlock } from '../viewmodel/index.js'
import type { SpinnerState } from '../widgets/spinner.js'
import type { EnhancedKeyboardSession } from '../../ui/keys.js'
import type { PreviewViewport } from '../../ui/preview-scroll.js'
import type { SelectorState } from '../../ui/selector.js'

export interface PendingQuestion {
  id: string
  questions: AskQuestion[]
  /** The editable question UI state (answers, tabs, cursor), preserved while hidden. */
  state: AskState
  transient: boolean
  owner?: symbol
  requestId?: string
  resumeState: 'idle' | 'working'
  resolve: (answers: AskUserAnswer[] | null) => void
}

export type CommandWindowPreview =
  | { kind: 'selector'; trigger: 'model' | 'resume' | 'skill' | 'sandbox' | 'share'; sourceText: string; generation: number; state: SelectorState }
  | { kind: 'help'; trigger: 'help'; sourceText: string; generation: number }

/**
 * Mutable state of the interactive REPL host.
 *
 * One object shared by `startRepl` and the host controllers, so every writer
 * is visible as `st.<field> =`. The state is complete before controllers attach.
 */
export interface ReplState {
  historyRowCount: number
  appState: AppState
  spinnerState: SpinnerState
  /**
   * Spinner state for the idle wait on a detached task.
   *
   * Separate from `spinnerState` so the two never overwrite each other: a run
   * starting mid-wait resets its own animation, and the wait keeps its own
   * elapsed clock rather than inheriting the last run's.
   */
  backgroundWaitSpinner: SpinnerState
  backgroundWaitSince: number | null
  manualCompactionPhase: string | null
  manualCompactionActivity: string | null
  editor: EditorState
  historyState: HistoryState
  isLoading: boolean
  loginInFlight: boolean
  // Local foreground commands reuse the animated status row without pretending
  // they are abortable agent streams or showing stale LLM usage.
  foregroundCommand: 'log-shot' | 'share' | 'remote-command' | null
  streamRef: QueryStream | null
  pendingModelHandoff: { spec: string; effort: string | undefined; submitted: boolean } | null
  runStartedAt: number | null
  runTurnCount: number
  queueStartupTarget: StartupQueueTarget
  pendingQueue: PendingQueueState
  queueEditState: { entry: ManagedQueuedPrompt; stash: ComposerSnapshot; consumed: boolean } | null
  draftEpoch: number
  draftImageEpoch: number
  pendingEnqueue: { epoch: number; target: QueueTarget; chain: number; sequence: number } | null
  queueDispatchId: string | null
  spinnerTimer: ReturnType<typeof setInterval> | null
  shareSelector: ShareSelector | null
  // Sessions on the cloud follow the user across machines: pushed after each
  // run, listed beside local rows, pulled before resume. Never blocks input.
  refreshOpenSessionList: (() => void) | undefined
  destroyed: boolean
  composerRevision: number
  suggestionContextId: number
  suggestionsReady: boolean
  startupSuggestion: SuggestionTrigger | null
  terminalSuspended: boolean
  disableRaw: (() => void) | null
  enhancedKeyboard: EnhancedKeyboardSession | null
  inputBuffer: TerminalInputBuffer | null
  inputFlushTimer: ReturnType<typeof setTimeout> | undefined
  onInputData: ((data: Buffer | string) => void) | null
  sessionId: string | null
  /** Active user prompt while Turn 1 has not yet flushed to disk (mirrored to sibling windows). */
  activePrompt: PeerPrompt | null
  /** Live streaming snapshot mirrored from a busy sibling window on the same session. */
  peerLive: PeerSessionSnapshot | null
  /** Key `terminal:generation:promptId` once Turn 1's user prompt has landed in scrollback. */
  peerCommittedPromptKey: string | null
  /** Fork ancestry of the current session, root → current; for exit hints. */
  lastLineage: SessionMeta[]
  nextBackgroundLineId: number
  exitHint: boolean
  exitHintTimer: ReturnType<typeof setTimeout> | null
  activeItemsNav: ActiveItemsNavState
  /** Live multi-step checklist from `update_steps` for the current turn. */
  liveSteps: StepItem[]
  /** Committed vs. preview progress tracker so interrupts roll back cleanly. */
  progressTracker: LiveProgressTracker
  overlay: OverlayState
  commandWindowPreview: CommandWindowPreview | null
  commandWindowPreviewGeneration: number
  focusedCommandWindowGeneration: number | null
  commandWindowContentLines: string[] | null
  commandWindowContentWidth: number | null
  selectorPreviewViewport: PreviewViewport | undefined
  deferredCloudModelNotice: string | null
  /** Live model last announced as no longer available; one notice per model. */
  announcedUnavailableModel: string | null
  deferredCloudCampaignId: string | null
  deferredSkillNotice: string | null
  enrichedResumeMetadataGeneration: number | null
  enrichedResumeTextGeneration: number | null
  resumeCommandLoadTimer: ReturnType<typeof setTimeout> | undefined
  resumeSearchEnrichmentTimer: ReturnType<typeof setTimeout> | undefined
  /** Cancels the in-progress search-text warm-up, if one is running. */
  cancelSearchTextWarmup: (() => void) | null
  preloadedSessions: SessionMeta[]
  /** Invalidates callbacks belonging to an explicitly submitted `/resume`. */
  explicitResumeSelectorGeneration: number
  // Assigned after configInfo below, which decides the premium intake filter.
  adSlot: AdSlotState
  /** Questions waiting for the user, oldest first. The front entry is the
   * active question; it may be hidden while another view owns the screen. */
  pendingQuestions: PendingQuestion[]
  streamMachine: StreamMachineState | null
  /** Installed skill inventory shared by completion, dispatch and the skill window. */
  skillEntries: SkillEntry[]
  expanded: boolean
  /**
   * Height of the committed prefix's two parts as last painted. The renderer
   * treats that prefix as append-only by index, so a reshape must be announced.
   * Tracked separately because only history may grow: a banner gaining a row
   * pushes history down, which is a shift, not an append.
   */
  committedBannerRows: number | null
  committedHistoryRows: number
  committedPrefixMayReshape: boolean
  trailingStatusReplaced: boolean
  unmountSandboxPreview: (() => void) | null
  liveContentMaxHeight: number
  liveContentWidth: number
  /**
   * First row of the redrawable region: everything above it is committed
   * transcript. Recorded by `buildFrame` so a keypress can release a native
   * terminal selection across the whole composer, not just the caret row.
   */
  liveRegionStartRow: number
  terminalBus: TerminalBus | null
  remoteTitle: { session: string; title: string; refreshAfter: number } | null
  nextSessionSearchId: number
  remoteSessionSearch: RemoteSessionSearch | null
  remoteChild: boolean
  /** Phone-opened window only: last time a phone followed it or it was busy. */
  remoteWatchedAt: number
  remoteParkTimer: ReturnType<typeof setInterval> | null
  remoteEpoch: number
  remoteAttempt: number
  remoteOpening: boolean
  remoteRetryAt: number
  remoteListener: SharedEnvironment | null
  gatewayLabel: 'Gateway' | 'Gateway · reconnecting' | null
  /** Scope of the phone that opened this window; kept so a restart reopens it the same way. */
  remotePhoneScope: string | null
  /** A safe /restart is waiting for its moment; `restartPoll` re-checks it. */
  restartPending: boolean
  restartPoll: ReturnType<typeof setInterval> | null
  /** The checkpoint is written and the process is handing over. */
  restarting: boolean
  readonly conversationTail: ConversationTail
  /** Per-run Git snapshots behind the phone's "files changed" cards. */
  readonly turnChanges: TurnChanges
  readonly turnSummaries: WeakMap<OutputLine, TurnChangeSummary>
  // Dashboard state
  serviceHost: { scope: string; port: number; controller: ServiceHost } | null
  /** Last service-host failure shown, so a fault that repeats every tick is reported once. */
  serviceHostError: string | null
  serverState: ServerState | null
  // Update info
  updateAvailable: { version: string } | null
  updateStatus: 'idle' | 'downloading' | 'staged'
  updateVersion: string | null
  // Install bookkeeping. bin/evot reports its own version but the napi bindings
  // report nothing, so a half-finished install is otherwise silent until a
  // binding fails to load. Checked once at startup; never blocks.
  installDrift: string | null
  configInfo: ConfigInfo | undefined
  cloudLoginRequired: boolean
  revocationCleanup: Promise<void> | null
  authWatcher: AuthWatcher | null
  // Release notes (shown once after update)
  releaseNotes: string[] | null
  partialBlocksMemo: {
    content: UIAssistantBlock[]
    expanded: boolean
    streaming: boolean
    columns: number
    prevKind: string | undefined
    blocks: ViewBlock[]
  } | null
  titleFrame: number
  // Live sync: re-fetch the cloud catalog so new notices, ads and models
  // appear in-session without a restart. Silent when nothing changed.
  inflightSync: Promise<void> | null
}

export function createReplState(model: string, cwd: string): ReplState {
  return {
    historyRowCount: 0,
    appState: createInitialState(model, cwd),
    spinnerState: createSpinnerState(),
    backgroundWaitSpinner: setSpinnerPhase(createSpinnerState(), 'awaiting_background'),
    backgroundWaitSince: null,
    manualCompactionPhase: null,
    manualCompactionActivity: null,
    editor: createEditorState(),
    historyState: createHistoryState([]),
    isLoading: false,
    loginInFlight: false,
    foregroundCommand: null,
    streamRef: null,
    pendingModelHandoff: null,
    runStartedAt: null,
    runTurnCount: 0,
    queueStartupTarget: { startup: 0 },
    pendingQueue: createPendingQueueState(),
    queueEditState: null,
    draftEpoch: 0,
    draftImageEpoch: 0,
    pendingEnqueue: null,
    queueDispatchId: null,
    spinnerTimer: null,
    shareSelector: null,
    refreshOpenSessionList: undefined,
    destroyed: false,
    composerRevision: 0,
    suggestionContextId: 0,
    suggestionsReady: false,
    startupSuggestion: null,
    terminalSuspended: false,
    disableRaw: null,
    enhancedKeyboard: null,
    inputBuffer: null,
    inputFlushTimer: undefined,
    onInputData: null,
    sessionId: null,
    activePrompt: null,
    peerLive: null,
    peerCommittedPromptKey: null,
    lastLineage: [],
    nextBackgroundLineId: 1,
    exitHint: false,
    exitHintTimer: null,
    activeItemsNav: createActiveItemsNavState(),
    liveSteps: [],
    progressTracker: liveProgressFrom([]),
    overlay: { kind: 'none' },
    commandWindowPreview: null,
    commandWindowPreviewGeneration: 0,
    focusedCommandWindowGeneration: null,
    commandWindowContentLines: null,
    commandWindowContentWidth: null,
    selectorPreviewViewport: undefined,
    deferredCloudModelNotice: null,
    announcedUnavailableModel: null,
    deferredCloudCampaignId: null,
    deferredSkillNotice: null,
    enrichedResumeMetadataGeneration: null,
    enrichedResumeTextGeneration: null,
    resumeCommandLoadTimer: undefined,
    resumeSearchEnrichmentTimer: undefined,
    cancelSearchTextWarmup: null,
    preloadedSessions: [],
    explicitResumeSelectorGeneration: 0,
    adSlot: createAdSlotState([]),
    pendingQuestions: [],
    streamMachine: null,
    skillEntries: [],
    expanded: false,
    committedBannerRows: null,
    committedHistoryRows: 0,
    committedPrefixMayReshape: false,
    trailingStatusReplaced: false,
    unmountSandboxPreview: null,
    liveContentMaxHeight: 0,
    liveContentWidth: 0,
    liveRegionStartRow: 0,
    terminalBus:null, remoteChild:false, remoteWatchedAt:0, remoteParkTimer:null, remoteAttempt:0, remoteOpening:false, remoteRetryAt:0, remoteEpoch:0, remoteListener: null,
    gatewayLabel: null, remotePhoneScope: null, restartPending: false, restartPoll: null, restarting: false,
    remoteTitle: null,
    nextSessionSearchId: 0,
    remoteSessionSearch: null,
    conversationTail: new ConversationTail(),
    turnChanges: new TurnChanges(),
    turnSummaries: new WeakMap(),
    serviceHost: null, serviceHostError: null, serverState: null,
    updateAvailable: null,
    updateStatus: 'idle',
    updateVersion: null,
    installDrift: null,
    configInfo: undefined,
    cloudLoginRequired: false,
    revocationCleanup: null,
    authWatcher: null,
    releaseNotes: null,
    partialBlocksMemo: null,
    titleFrame: 0,
    inflightSync: null,
  }
}
