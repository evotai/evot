import { BackgroundVisibility } from './background-visibility.js'
import type { BackgroundProcess, TranscriptItem } from '../../../native/index.js'
import { shortTaskId } from '../../../render/task-label.js'
import type { KeyEvent } from '../../../ui/keys.js'
import type { SelectorState } from '../../../ui/selector.js'
import type { BackgroundPanel } from '../selector/overlay-state.js'
import { selectorFocusOn, selectorPage } from '../../../ui/selector.js'
import {
  EMPTY_SESSION_TASK_HISTORY,
  extractSessionTasks,
  mergeSessionTasks,
  type SessionTaskHistory,
} from './session-tasks.js'
import {
  backgroundProcessFingerprint,
  decideSessionSwitch,
  newlySettled,
  runningBackgroundCount,
  settledNoticeCard,
  settledNoticeMessage,
  settledOutputSnapshot,
  shouldWakeForNotifications,
  stopAllMessage,
  stopOneMessage,
  triggerNowMessage,
  waitingBackgroundCount,
} from './background-processes.js'
import {
  buildActiveItems,
  type ActiveItem,
} from './active-items.js'
import {
  backgroundChipLabel,
  backgroundListPageSize,
  backgroundOutputViewport,
  scrollBackgroundOutput,
  type OutputScrollKey,
  createBackgroundOutputState,
  DETAIL_DIVIDER_TOKEN,
  EXITED_TASKS_MESSAGE,
  formatLiveOutputView,
  type BackgroundOutputState,
  createBackgroundPanelState,
  decideBackgroundPanelAction,
  focusedPanelTarget,
  formatTaskClock,
  formatTaskCommandLine,
  formatTaskStatus,
  formatTaskTimestamp,
  isLiveStatus,
  NO_OUTPUT_YET,
  refreshBackgroundOutputState,
  refreshBackgroundPanelState,
  sanitizeTerminalOutput,
  shouldDownOpenPanel,
  taskStatusTone,
} from './background-panel.js'

/** The slice of the native agent this controller needs. */
export interface BackgroundTerminalsClient {
  backgroundProcesses(sessionId: string): BackgroundProcess[]
  loadTranscript?(sessionId: string): Promise<TranscriptItem[]>
  startUserBackgroundProcess?(sessionId: string, command: string): Promise<BackgroundProcess | null>
  sendBackgroundProcessInput?(sessionId: string, taskId: string, input: string, closeStdin?: boolean): Promise<BackgroundProcess | null>
  stopBackgroundProcess(sessionId: string, taskId: string): Promise<BackgroundProcess | null>
  triggerBackgroundSchedule?(sessionId: string, taskId: string): BackgroundProcess | null
  stopAllBackgroundProcesses(sessionId: string): Promise<BackgroundProcess[]>
  backgroundForegroundProcesses(sessionId: string): number
  backgroundForegroundProcessesForMessage(sessionId: string): number
  blockingTaskWaits(sessionId: string): number
  pendingProcessWakeNotifications(sessionId: string): number
  waitForProcessWake?(sessionId: string, coalesceMs?: number, timeoutMs?: number): Promise<boolean>
  releaseBlockingTaskWaits(sessionId: string): number
  killAllBackgroundProcessesNow(): number
}

export interface BackgroundTerminalsDeps {
  client: BackgroundTerminalsClient
  /** Current session, or null while none is bound. */
  sessionId: () => string | null
  /** Commit one line of history. `slot` only labels the line's origin. */
  commit: (slot: string, text: string, card?: ReturnType<typeof settledNoticeCard>) => void
  requestRender: () => void
  /** Renders a caught error as text. */
  errorText: (err: unknown) => string
  /** Applies error styling; identity by default so tests read plain text. */
  paintError?: (text: string) => string
  /**
   * Reads the tail of a task's captured output file. Injected so tests stay off
   * disk, and so the caller decides how much of a large file to pull in.
   */
  readOutput: (path: string) => string
  columns?: () => number
  /** Terminal height; sizes the output view's body window for scrolling. */
  rows?: () => number
  /** Output-file notifications, independent of the process-status poll. */
  watchOutput?: (path: string, changed: () => void, failed: (error: Error) => void) => () => void
  /** Opens the panel as an overlay. */
  openPanel: (panel: BackgroundPanel) => void
  /** Replaces the open panel, or closes it when null. */
  updatePanel: (panel: BackgroundPanel | null) => void
  /** True while the panel is the active overlay. */
  panelOpen: () => boolean
  /** The panel's current view, or null when it is closed. */
  panelState: () => BackgroundPanel | null
  /**
   * Opens a turn to deliver queued completion notices, if the host wants that.
   *
   * Optional so a host that has no notion of turns (tests, non-interactive
   * callers) simply never wakes. The controller supplies no text: the engine
   * puts the queued notices into the turn's input, so a synthetic user prompt
   * would only duplicate what the model is about to read.
   */
  wakeForNotifications?: () => void
  /** True while a run owns the turn. Such a run drains the queue itself. */
  runInFlight?: () => boolean
  /** Pending user messages, which will carry the notices when they submit. */
  queuedMessages?: () => number
  /** True while an overlay is waiting on the user (an ask, a prompt). */
  overlayBlocking?: () => boolean
  /** Tasks a blocking `task_output` call is waiting on, marked in the panel. */
  awaitedTaskIds?: () => readonly string[]
  /** Clock for live elapsed times between polls; injectable for tests. */
  now?: () => number
}

const listPanel = (state: SelectorState): BackgroundPanel => ({ kind: 'selector', state })
const outputPanel = (state: BackgroundOutputState): BackgroundPanel => ({ kind: 'background-output', state })
const isScheduleKind = (kind: BackgroundProcess['kind']): boolean => kind === 'timer' || kind === 'cron'

export class BackgroundTerminals {
  private processes: BackgroundProcess[] = []
  /** Reconstructed historical commands & schedules from the active session's transcript. */
  private history: SessionTaskHistory = EMPTY_SESSION_TASK_HISTORY
  private historyGeneration = 0
  private readonly visibility = new BackgroundVisibility()
  private visibleSession: string | null = null
  private returnPanel: SelectorState | null = null
  /** Tasks dismissed from `/tasks` via `x` (per-session UI state; live user tasks are also killed). */
  private readonly dismissed = new Set<string>()
  /** True when the open `/tasks` panel was launched via the `/tasks` slash command. */
  private openedFromSlash = false

  /** The open live output view, if that is what the panel shows. */
  private outputState(): BackgroundOutputState | null {
    const panel = this.deps.panelState()
    return panel?.kind === 'background-output' ? panel.state : null
  }
  private stopOutputWatch: (() => void) | null = null
  private watchedTask: string | null = null
  private latestOutput = ''
  private outputGeneration = 0

  dispose(): void {
    this.outputGeneration++
    this.stopOutputWatch?.()
    this.stopOutputWatch = null
    this.watchedTask = null
  }

  private subscribeOutput(process: BackgroundProcess): void {
    this.dispose()
    this.watchedTask = process.task_id
    const session = this.deps.sessionId()
    const generation = this.outputGeneration
    const active = () => generation === this.outputGeneration && session === this.deps.sessionId()
      && this.outputState()?.taskId === process.task_id
    const changed = () => {
      if (!active()) {
        if (generation === this.outputGeneration) this.dispose()
        return
      }
      this.latestOutput = this.readOutput(process)
      const state = this.outputState()
      if (state) this.refreshOutputView(state, this.allTasks())
    }
    const failed = (error: Error) => {
      if (!active()) return
      this.deps.commit('watch-error', `  Live output unavailable: ${this.deps.errorText(error)}`)
      this.dispose()
    }
    try {
      this.stopOutputWatch = this.deps.watchOutput?.(process.output_path, changed, failed) ?? null
      // Subscribe before the initial read: no gap in which a write is missed.
      changed()
    } catch (error) {
      failed(error instanceof Error ? error : new Error(String(error)))
    }
  }

  /** Live `ProcessManager` tasks excluding any dismissed by the user. */
  private visibleProcesses(): BackgroundProcess[] {
    if (this.dismissed.size === 0) return this.processes
    return this.processes.filter(process => !this.dismissed.has(process.task_id))
  }

  /** Complete session task list (live `ProcessManager` + persisted transcript history). */
  private allTasks(): BackgroundProcess[] {
    return mergeSessionTasks(this.processes, this.history)
  }

  /** Complete session task list excluding any tasks dismissed with `x`. */
  private visibleAllTasks(): BackgroundProcess[] {
    const all = this.allTasks()
    if (this.dismissed.size === 0) return all
    return all.filter(process => !this.dismissed.has(process.task_id))
  }

  private listViewportSize(): number {
    return backgroundListPageSize(this.deps.rows?.() ?? 24)
  }

  private buildListPanelState(): SelectorState {
    return {
      ...createBackgroundPanelState(this.allTasks(), this.awaited(), this.dismissed, this.now()),
      viewportSize: this.listViewportSize(),
    }
  }

  private refreshListPanelState(state: SelectorState): SelectorState {
    return {
      ...refreshBackgroundPanelState(state, this.allTasks(), this.awaited(), this.dismissed, this.now()),
      viewportSize: this.listViewportSize(),
    }
  }

  /**
   * Reload persisted session command & schedule history from the transcript.
   * Safe to call frequently (session switches, run settlement, `/tasks` open):
   * stale async loads are discarded via `historyGeneration`.
   */
  async syncHistory(): Promise<void> {
    const sessionId = this.deps.sessionId()
    const load = this.deps.client.loadTranscript
    if (!sessionId || typeof load !== 'function') return
    const generation = ++this.historyGeneration
    try {
      const items = await load.call(this.deps.client, sessionId)
      if (generation !== this.historyGeneration || sessionId !== this.deps.sessionId()) return
      const nextHistory = extractSessionTasks(items, this.now())
      const prevIds = this.history.tasks.map(t => `${t.task_id}:${t.status}:${t.exit_code ?? ''}`).join('|')
      const nextIds = nextHistory.tasks.map(t => `${t.task_id}:${t.status}:${t.exit_code ?? ''}`).join('|')
      this.history = nextHistory
      if (this.deps.panelOpen()) {
        const panel = this.deps.panelState()
        if (panel?.kind === 'background-output') {
          this.refreshOutputView(panel.state, this.allTasks())
        } else if (panel?.kind === 'selector') {
          this.showList(this.refreshListPanelState(panel.state))
        }
      }
      if (prevIds !== nextIds) {
        this.deps.requestRender()
      }
    } catch {
      // Best effort: keep live ProcessManager tasks and previous history snapshot.
    }
  }

  /** Called before starting a user run; existing live work remains visible. */
  beginRun(): void {
    // Read without invoking refresh(): its completion wake can re-enter runQuery
    // before the host marks this run loading.
    const id = this.deps.sessionId()
    if (id) {
      try {
        this.processes = this.deps.client.backgroundProcesses(id)
        this.polledAt = this.now()
      } catch { /* Keep last snapshot. */ }
      this.visibleSession = id
    }
    this.visibility.begin(this.processes)
  }

  /**
   * Park this run until live background work finishes.
   *
   * The current turn is over; leftover notices from already-finished work must
   * not open a new one. A later poll that sees a live task still running is
   * allowed to wake once that task completes — that is the natural next step.
   */
  parkUntilBackground(): void {
    this.wakeArmed = false
  }

  private panelProcesses(): BackgroundProcess[] { return this.visibility.visible(this.processes) }
  private awaited(): readonly string[] { return this.deps.awaitedTaskIds?.() ?? [] }
  /** When `processes` was read; elapsed times advance from here between polls. */
  private polledAt = 0
  private now(): number { return this.deps.now?.() ?? Date.now() }

  /**
   * A task of the visible session with its runtime as of now, not of the last
   * poll, so a status row that repaints every frame keeps counting.
   */
  liveTask(taskId: string): BackgroundProcess | undefined {
    if (this.visibleSession !== this.deps.sessionId()) return undefined
    const process = this.processes.find(candidate => candidate.task_id === taskId)
    if (!process || !isLiveStatus(process.status)) return process
    const drift = Math.max(0, this.now() - this.polledAt)
    return { ...process, elapsed_ms: process.elapsed_ms + drift }
  }
  /**
   * Blocking waits as of the last poll.
   *
   * Cached rather than read live because the spinner asks every frame (~100ms)
   * to decide whether to advertise ctrl+b, and each read crosses the native
   * boundary. Polled alongside the process list so both halves of
   * `canReclaimTurn()` come from one moment rather than two.
   */
  private blockingWaits = 0
  private warnedFor: string | null = null
  /**
   * Task ids whose settled outcome has already been reported.
   *
   * Prevents the 500ms poll from re-announcing the same transition, and lets a
   * panel-initiated stop claim its own id so the poll stays quiet about it.
   * Pruned against the live list, so it tracks the engine rather than growing
   * for the life of the session.
   */
  private readonly announced = new Set<string>()
  /**
   * Whether a wake may fire.
   *
   * Disarmed the moment one is requested and re-armed only when the queue is
   * observed empty. Without this, anything that makes `wakeForNotifications`
   * return without opening a turn — a signed-out cloud session, a run the host
   * declines to start — would leave the queue pending and the 500ms poll would
   * retry forever. It also means a wake is requested at most once per batch, so
   * the turn that drains the queue cannot race a second one.
   */
  private wakeArmed = true
  private readonly deps: BackgroundTerminalsDeps
  /**
   * The stop currently in flight, if any.
   *
   * Panel keypresses cannot await, so a stop is started as fire-and-forget.
   * Keeping the promise lets callers (and tests) wait for it to settle instead
   * of guessing at microtask counts.
   */
  private pending: Promise<void> = Promise.resolve()
  private readonly stoppingSessions = new Set<string>()

  isStopping(): boolean {
    const id = this.deps.sessionId()
    return id !== null && this.stoppingSessions.has(id)
  }

  stopTarget(): string | null {
    const id = this.deps.sessionId()
    if (!id || this.visibleSession !== id || this.runningCount() === 0) return null
    return JSON.stringify([id, this.processes.filter(process => process.status === 'running')
      .map(process => process.task_id).sort()])
  }

  stopAll(confirmedTarget?: string | null): void {
    if (confirmedTarget !== undefined && (!confirmedTarget || confirmedTarget !== this.stopTarget())) return
    const taskIds = confirmedTarget === undefined ? undefined
      : this.processes.filter(process => process.status === 'running').map(process => process.task_id)
    this.track(this.stopBackgroundTasks(taskIds))
  }

  constructor(deps: BackgroundTerminalsDeps) {
    this.deps = deps
  }

  /** Resolves once any in-flight stop has settled and the list was refreshed. */
  async settled(): Promise<void> {
    await this.pending
  }

  /** Footer count: visible backgrounded work (detached shells + active timers/crons). */
  runningCount(): number {
    return this.visibleSession === this.deps.sessionId() ? runningBackgroundCount(this.visibleProcesses()) : 0
  }

  /** Non-daemon running tasks that hold the session in an idle `bg` wait state. */
  waitingCount(): number {
    return this.visibleSession === this.deps.sessionId() ? waitingBackgroundCount(this.visibleProcesses()) : 0
  }

  /** Live active items projected for the inline strip beneath the composer. */
  activeItems(nowMs?: number): ActiveItem[] {
    if (this.visibleSession !== this.deps.sessionId()) return []
    const now = nowMs ?? this.now()
    const drift = this.polledAt > 0 ? Math.max(0, now - this.polledAt) : 0
    return buildActiveItems(this.visibleProcesses(), this.awaited(), drift, now)
  }

  /** Launch a user-initiated `!command` locally in the background (origin = user). */
  async startUserCommand(command: string): Promise<BackgroundProcess | null> {
    const sessionId = this.deps.sessionId()
    if (!sessionId || !this.deps.client.startUserBackgroundProcess) return null
    const started = await this.deps.client.startUserBackgroundProcess(sessionId, command)
    if (started) {
      this.refresh(false)
      this.deps.requestRender()
    }
    return started
  }

  /** Stop or cancel a single task by id (e.g. from the inline active items strip or `k`). */
  stopTask(taskId: string): void {
    const process = this.processes.find(candidate => candidate.task_id === taskId)
    if (!process || !isLiveStatus(process.status)) return
    this.track(this.stopFromPanel(taskId))
  }

  /**
   * Remove a task from the `/tasks` list (`x` in `/tasks` or Remote).
   *
   * Matches agy's `TaskManager.RemoveBackgroundTask`:
   *   - Live User-backgrounded tasks are stopped and removed.
   *   - Agent tasks and settled tasks are hidden from the session's task views
   *     without killing a still-running agent task (`k` kills).
   */
  removeTask(taskId: string): void {
    const process = this.allTasks().find(candidate => candidate.task_id === taskId)
    if (!process) return
    this.dismissed.add(taskId)
    if (process.origin === 'user' && isLiveStatus(process.status)) {
      this.announced.add(taskId)
      this.track(this.stopFromPanel(taskId, true))
    }
    if (this.deps.panelOpen()) {
      const panel = this.deps.panelState()
      if (panel?.kind === 'background-output' && panel.state.taskId === taskId) {
        this.dispose()
        if (panel.state.returnToPrompt) {
          this.deps.updatePanel(null)
        } else {
          this.showList(this.buildListPanelState())
        }
      } else if (panel?.kind === 'selector') {
        this.showList(this.refreshListPanelState(panel.state))
      }
    }
    this.deps.requestRender()
  }

  /** Trigger a live timer or cron immediately (`r` shortcut in strip, detail view, or `/tasks`). */
  runScheduleNow(taskId: string): boolean {
    const sessionId = this.deps.sessionId()
    const trigger = this.deps.client.triggerBackgroundSchedule
    if (!sessionId || typeof trigger !== 'function' || this.isStopping()) return false
    const process = this.processes.find(candidate => candidate.task_id === taskId)
    if (!process || !isScheduleKind(process.kind) || !isLiveStatus(process.status)) return false
    try {
      const triggered = trigger.call(this.deps.client, sessionId, taskId)
      if (!triggered) return false
      if (!isLiveStatus(triggered.status)) {
        this.announced.add(triggered.task_id)
      }
      this.deps.commit('trigger', triggerNowMessage(triggered, Boolean(this.deps.runInFlight?.())))
      this.wakeArmed = true
      this.refresh(true)
      this.deps.requestRender()
      return true
    } catch (err) {
      if (sessionId === this.deps.sessionId()) {
        this.deps.commit('error', this.paint(`  Could not trigger ${shortTaskId(taskId)}: ${this.deps.errorText(err)}`))
      }
      return false
    }
  }

  /** Deliver stdin text (and optional EOF) to a running shell task (e.g. from remote web UI). */
  sendTaskInput(taskId: string, input: string, closeStdin = false): void {
    const sessionId = this.deps.sessionId()
    if (!sessionId || !this.deps.client.sendBackgroundProcessInput) return
    const process = this.processes.find(candidate => candidate.task_id === taskId)
    if (!process || isScheduleKind(process.kind) || !isLiveStatus(process.status)) return
    const send = this.deps.client.sendBackgroundProcessInput.bind(this.deps.client)
    this.track((async () => {
      try {
        await send(sessionId, taskId, input, closeStdin)
      } catch {
        // Task may have finished concurrently; the refresh below reconciles state.
      } finally {
        this.refresh(false)
      }
    })())
  }

  /** Open the L2 Task Details view directly (1-hop from the inline strip or from `/tasks`). */
  openTaskDetail(taskId: string, returnToPrompt = true): boolean {
    const process = this.allTasks().find(candidate => candidate.task_id === taskId)
    if (!process) return false
    const panel = this.deps.panelState()
    this.returnPanel = returnToPrompt ? null : (panel?.kind === 'selector' ? panel.state : null)
    const output = isScheduleKind(process.kind) ? '' : this.readOutput(process)
    this.latestOutput = output
    this.deps.openPanel(outputPanel(createBackgroundOutputState(process, output, returnToPrompt, this.now())))
    if (!isScheduleKind(process.kind) && isLiveStatus(process.status) && process.output_path) {
      this.subscribeOutput(process)
    } else {
      this.dispose()
    }
    return true
  }

  /**
   * Open the `/tasks` panel (User Backgrounded + Agent Backgrounded).
   *
   * Matches agy CLI 1:1: ALWAYS opens the `Tasks` panel even when empty
   * (showing `No background tasks.` until dismissed with Esc) and includes
   * full session command & schedule history from the transcript.
   */
  openTasksPanel(fromSlash = false): void {
    if (this.deps.sessionId()) {
      this.refresh()
      void this.syncHistory()
    }
    this.returnPanel = null
    this.openedFromSlash = fromSlash
    this.deps.openPanel(listPanel(this.buildListPanelState()))
  }

  /** Read-only projection of the very same `/tasks` panel for Remote Web UI.
   * Opening a phone view never steals focus on the Mac. Read output only on
   * explicit inspection, and only for a process owned by the visible session. */
  presentation(view?: string) {
    if (!this.visibleSession || this.visibleSession !== this.deps.sessionId()) return undefined
    const processes = this.visibleAllTasks()
    if (!processes.length) return undefined
    const running = this.runningCount()
    const awaited = this.awaited()
    const now = this.now()
    const drift = this.polledAt > 0 ? Math.max(0, now - this.polledAt) : 0
    const activeById = new Map(buildActiveItems(this.visibleProcesses(), awaited, drift, now).map(item => [item.id, item]))
    const panel = createBackgroundPanelState(processes, awaited, undefined, now)
    const byId = new Map(processes.map(p => [p.task_id, p]))
    const tasks = panel.items.filter(i => !i.header && i.id).slice(0, 200).map(i => {
      const p = byId.get(i.id!)
      const active = activeById.get(i.id!)
      const live = p ? isLiveStatus(p.status) : false
      const kind: 'shell' | 'timer' | 'cron' = p?.kind === 'timer'
        ? 'timer'
        : p?.kind === 'cron'
          ? 'cron'
          : 'shell'
      const origin: 'user' | 'agent' = p?.origin === 'user' ? 'user' : 'agent'
      const startedAtMs = p?.started_at_ms
      const clock = startedAtMs ? formatTaskClock(startedAtMs) : undefined
      const startedAt = startedAtMs ? formatTaskTimestamp(startedAtMs) : undefined
      const statusTone = p ? taskStatusTone(p) : 'cancelled'
      return {
        id: i.id!,
        kind,
        origin,
        live,
        ...(p?.is_daemon ? { isDaemon: true } : {}),
        ...(p?.waiting_for_input ? { waitingForInput: p.waiting_for_input } : {}),
        ...(startedAtMs ? { startedAtMs } : {}),
        ...(startedAt ? { startedAt } : {}),
        ...(clock ? { clock } : {}),
        title: p ? formatTaskCommandLine(p) : (active?.label ?? i.label),
        status: i.taskRow?.statusText ?? (p ? formatTaskStatus(p, now) : i.status?.text),
        statusTone,
        ...(active?.tone ? { tone: active.tone } : {}),
      }
    })
    const selected = view && view !== 'list' ? processes.find(p => p.task_id === view) : undefined
    const rawShellOutput = selected && !isScheduleKind(selected.kind) ? this.readOutput(selected) : ''
    const detailState = selected
      ? createBackgroundOutputState(selected, rawShellOutput, false, now)
      : undefined
    const rawOutput = detailState ? formatLiveOutputView(detailState).join('\n') : undefined
    const bodyOutput = detailState
      ? (() => {
          const dividerIdx = detailState.body.indexOf(DETAIL_DIVIDER_TOKEN)
          // Skip divider + sectionTitle + blank line to get pure output/prompt text
          const contentLines = dividerIdx >= 0 ? detailState.body.slice(dividerIdx + 3) : []
          const joined = contentLines.join('\n')
          if (!joined) return NO_OUTPUT_YET
          return joined.length < 16384 ? joined : joined.slice(0, 1024) + '\n…\n' + joined.slice(-15350)
        })()
      : undefined
    return {
      chip: running ? backgroundChipLabel(running) : '',
      runningCount: running,
      tasks,
      output: selected && detailState && rawOutput ? {
        id: selected.task_id,
        kind: detailState.kind,
        origin: detailState.origin,
        typeLabel: detailState.typeLabel,
        command: detailState.command,
        status: detailState.statusDetail,
        statusTone: detailState.statusTone,
        ...(detailState.startedAt ? { startedAt: detailState.startedAt } : {}),
        live: isLiveStatus(selected.status),
        sectionTitle: detailState.sectionTitle,
        ...(detailState.metaLines.length ? { meta: detailState.metaLines } : {}),
        outputText: bodyOutput ?? NO_OUTPUT_YET,
        text: rawOutput.length < 16384 ? rawOutput : rawOutput.slice(0, 1024) + '\n…\n' + rawOutput.slice(-15350),
      } : undefined,
    }
  }

  /** The backgrounded shells of the visible session, for prompts that must
   *  state what is actually still running. Same filter as `runningCount`. */
  runningProcesses(): BackgroundProcess[] {
    if (this.visibleSession !== this.deps.sessionId()) return []
    return this.processes.filter(process => process.status === 'running')
  }

  /** Shells still being waited on in the foreground. */
  foregroundCount(): number {
    return this.processes.filter(process => process.status === 'running_foreground').length
  }

  /**
   * Blocking `task_output` waits as of the last poll.
   *
   * Such a wait holds the turn while the task it watches is already
   * backgrounded, so `foregroundCount()` is zero and there is no shell to
   * detach. Counted separately so ctrl+b still has something to release when no
   * foreground shell exists.
   */
  blockingWaitCount(): number {
    return this.blockingWaits
  }

  /**
   * True while ctrl+b has something to move aside: either a shell is being
   * watched, or a blocking wait is holding the turn.
   *
   * Also gates the spinner hint, so the key is only advertised when it would do
   * something.
   */
  canReclaimTurn(): boolean {
    return this.foregroundCount() > 0 || this.blockingWaitCount() > 0
  }

  /**
   * End the waiting without touching the work.
   *
   * Detaches any foreground shell and releases any blocking `task_output` wait.
   * Both keep their processes alive, which is what lets ctrl+b promise never to
   * kill. Returns how many things stopped waiting.
   */
  reclaimTurn(): number {
    return this.backgroundForeground() + this.releaseBlockingWaits()
  }

  /**
   * Same release, so a queued message can reach the model.
   *
   * Steering is only inspected between tool calls, so anything holding the turn
   * holds the message with it — a foreground shell or a blocking `task_output`
   * call alike. Both are freed; the work keeps running.
   */
  reclaimTurnForMessage(): number {
    return this.backgroundForegroundForMessage() + this.releaseBlockingWaits()
  }

  private releaseBlockingWaits(): number {
    const sessionId = this.deps.sessionId()
    if (!sessionId) return 0
    try {
      const released = this.deps.client.releaseBlockingTaskWaits(sessionId)
      if (released > 0) {
        // Clear the cache now rather than waiting up to 500ms for the next poll:
        // otherwise a second ctrl+b within that window reads a stale non-zero
        // count, decides there is still something to release, and does nothing
        // visible.
        this.blockingWaits = 0
        this.deps.requestRender()
      }
      return released
    } catch {
      // A session can disappear mid-gesture; any detach still counts.
      return 0
    }
  }

  /**
   * Hand every foreground shell back as a background task.
   *
   * The processes keep running and their output files stay put; only the waiting
   * ends. This is what lets ctrl+b reclaim the turn non-destructively while a
   * long command is being watched — previously the only way out was to kill the
   * work.
   *
   * Returns how many moved, so the caller can tell whether the gesture applied.
   */
  backgroundForeground(): number {
    return this.detachForeground(sessionId =>
      this.deps.client.backgroundForegroundProcesses(sessionId),
    )
  }

  /**
   * Detach foreground shells so a queued message can reach the model.
   *
   * Steering is only inspected between tool calls, so a shell being watched in
   * the foreground holds a typed message until it finishes. Detaching lets the
   * message land while the command keeps running.
   */
  backgroundForegroundForMessage(): number {
    return this.detachForeground(sessionId =>
      this.deps.client.backgroundForegroundProcessesForMessage(sessionId),
    )
  }

  private detachForeground(detach: (sessionId: string) => number): number {
    const sessionId = this.deps.sessionId()
    if (!sessionId) return 0
    try {
      const moved = detach(sessionId)
      if (moved > 0) this.refresh()
      return moved
    } catch {
      // A session can disappear mid-gesture; treat it as nothing to move rather
      // than surfacing an error over a keypress.
      return 0
    }
  }

  /**
   * Re-read the task list, requesting a render only when something visible
   * moved. Elapsed time is excluded from the change key, so a ticking clock
   * alone never forces a repaint.
   */
  refresh(allowWake = true): void {
    if (this.watchedTask && (!this.deps.panelOpen() || !this.outputState())) this.dispose()
    const previous = this.processes
    const previousWaits = this.blockingWaits
    const sessionId = this.deps.sessionId()
    if (!sessionId) {
      this.processes = []
      this.history = EMPTY_SESSION_TASK_HISTORY
      this.historyGeneration++
      this.visibleSession = null
      this.announced.clear()
      this.dismissed.clear()
      this.blockingWaits = 0
      if (previous.length > 0 || previousWaits > 0) this.deps.requestRender()
      return
    }
    const sessionChanged = this.visibleSession !== sessionId
    try {
      const next = this.deps.client.backgroundProcesses(sessionId)
      if (sessionChanged) {
        this.visibleSession = sessionId
        this.history = EMPTY_SESSION_TASK_HISTORY
        this.historyGeneration++
        this.visibility.begin(next)
        this.announced.clear()
        this.dismissed.clear()
        this.wakeArmed = true
        void this.syncHistory()
      }
      this.processes = next
      this.polledAt = this.now()
      // Read in the same poll as the list so both halves of `canReclaimTurn()`
      // describe one moment. A live read per frame would cross the native
      // boundary at spinner rate for a value that changes rarely.
      //
      // Guarded separately: a failing probe must not abandon the rest of the
      // poll, or the panel and footer would freeze over a number that only
      // decides whether the ctrl+b hint is offered.
      try {
        this.blockingWaits = this.deps.client.blockingTaskWaits(sessionId)
      } catch {
        this.blockingWaits = 0
      }
      // Open list and output views are live: the list tracks status changes,
      // while the output view also re-reads the captured tail on every poll.
      if (this.deps.panelOpen()) {
        const panel = this.deps.panelState()
        if (panel?.kind === 'background-output') {
          this.refreshOutputView(panel.state, this.allTasks(), sessionChanged ? [] : previous)
        } else if (panel) {
          this.showList(this.refreshListPanelState(panel.state))
        }
      }
      this.announceSettled(sessionChanged ? [] : previous, next)
      if (
        backgroundProcessFingerprint(previous) !== backgroundProcessFingerprint(next)
        // The ctrl+b hint is derived from this, so a change has to repaint even
        // when the task list itself is unmoved.
        || previousWaits !== this.blockingWaits
      ) {
        this.deps.requestRender()
      }
      // Last in the poll: opening a turn re-enters the REPL, so every field
      // above is already settled before control leaves this method. Even on
      // non-waking refreshes (e.g. right after a run settles), re-arm if the
      // wake queue is now empty so rapid back-to-back triggers never stall.
      if (allowWake) {
        this.maybeWake(sessionId)
      } else if (!this.wakeArmed && !this.isStopping()) {
        try {
          if (this.deps.client.pendingProcessWakeNotifications(sessionId) === 0) {
            this.wakeArmed = true
          }
        } catch { /* best effort */ }
      }
    } catch {
      if (!allowWake || sessionChanged) {
        this.visibleSession = null
        this.processes = []
        this.history = EMPTY_SESSION_TASK_HISTORY
        this.historyGeneration++
        this.blockingWaits = 0
        this.announced.clear()
        this.dismissed.clear()
        this.deps.requestRender()
      }
    }
  }

  /** Open the panel, or close either background view when already active. */
  togglePanel(): void {
    if (this.deps.panelOpen()) {
      this.openedFromSlash = false
      this.dispose()
      this.deps.updatePanel(null)
      return
    }
    this.openTasksPanel(false)
  }

  /**
   * Show the `/tasks` list in place (stays open showing `No background tasks.`
   * even when empty, matching agy CLI).
   */
  private showList(panel: SelectorState): void {
    this.deps.updatePanel(listPanel(panel))
  }

  /**
   * Handle ↓ at the prompt: open the panel when the hint above the composer is
   * advertising it, otherwise decline so the key keeps its normal meaning.
   *
   * Returns true when the key was consumed. The caller must first give cursor
   * movement and history navigation their chance; only the leftover ↓ presses
   * reach here.
   */
  handlePromptDown(editorEmpty: boolean): boolean {
    if (!shouldDownOpenPanel({ editorEmpty, running: this.runningCount() })) return false
    this.togglePanel()
    return true
  }

  /** True when the prompt should advertise the panel gesture. */
  hintVisible(editorEmpty: boolean): boolean {
    return shouldDownOpenPanel({ editorEmpty, running: this.runningCount() })
  }

  /**
   * Handle a keypress while the panel is open.
   *
   * Returns true when the key was consumed. Navigation keys are left to the
   * generic selector handling; only the panel's own gestures are claimed here.
   */
  handlePanelKey(event: KeyEvent): boolean {
    const panel = this.deps.panelState()
    if (!panel) return false
    if (panel.kind === 'background-output') {
      const state = panel.state
      if (event.type === 'escape') {
        this.leaveOutputView(state)
        return true
      }
      if (event.type === 'char' && event.char === 'r') {
        const process = this.processes.find(candidate => candidate.task_id === state.taskId)
        if (process && isScheduleKind(process.kind) && isLiveStatus(process.status)) {
          this.openedFromSlash = false
          this.dispose()
          this.deps.updatePanel(null)
          this.runScheduleNow(state.taskId)
        }
        return true
      }
      if (event.type === 'char' && event.char === 'k') {
        const process = this.processes.find(candidate => candidate.task_id === state.taskId)
        if (process && isLiveStatus(process.status)) this.track(this.stopFromPanel(state.taskId))
        return true
      }
      const scrollKey = outputScrollKey(event)
      if (scrollKey) {
        this.scrollOutputView(state, scrollKey)
        return true
      }
      // Keep editor/navigation input out of the hidden composer, but let global
      // control chords (Ctrl+C, Ctrl+B, Ctrl+O, …) retain their REPL meaning.
      return event.type !== 'ctrl'
    }
    const action = decideBackgroundPanelAction(event, focusedPanelTarget(panel.state, this.allTasks()))
    switch (action.kind) {
      case 'none':
        return false
      case 'close': {
        const fromSlash = this.openedFromSlash
        this.openedFromSlash = false
        this.deps.updatePanel(null)
        if (fromSlash) {
          this.deps.commit('tasks-exit', EXITED_TASKS_MESSAGE)
        }
        return true
      }
      case 'view':
        this.openOutputView(action.taskId)
        return true
      case 'run-now':
        this.openedFromSlash = false
        this.dispose()
        this.deps.updatePanel(null)
        this.runScheduleNow(action.taskId)
        return true
      case 'kill':
        this.track(this.stopFromPanel(action.taskId))
        return true
      case 'remove':
        this.removeTask(action.taskId)
        return true
      case 'page': {
        const next = selectorPage(
          panel.state,
          action.direction,
          backgroundListPageSize(this.deps.rows?.() ?? 24),
        )
        if (next !== panel.state) this.deps.updatePanel(listPanel(next))
        return true
      }
      case 'stop-all':
        this.stopAll()
        return true
    }
  }

  /** Record fire-and-forget work so `settled()` can await it. */
  private track(work: Promise<void>): void {
    // Chained rather than replaced: two quick stops must both be awaited.
    // Failures are already reported to the user inside the workers, so the
    // chain absorbs them here rather than staying permanently rejected.
    this.pending = this.pending.then(() => work).catch(() => {})
  }

  /**
   * Move the output window. Leaving the tail freezes the body (see
   * `refreshBackgroundOutputState`); reaching it again resumes following and
   * pulls in whatever arrived while the user was reading.
   */
  private scrollOutputView(state: BackgroundOutputState, key: OutputScrollKey): void {
    const viewport = backgroundOutputViewport(state, this.deps.columns?.() ?? 80, this.deps.rows?.() ?? 24)
    const scrollOffset = scrollBackgroundOutput(viewport, key)
    const wasFollowing = state.scrollOffset === undefined
    const following = scrollOffset === undefined
    if (wasFollowing && following) return
    const next = { ...state, scrollOffset }
    this.deps.updatePanel(outputPanel(next))
    if (following) this.refreshOutputView(next, this.allTasks())
  }

  /** Open a full-width live detail/output view without writing snapshots into history. */
  private openOutputView(taskId: string): void {
    this.openTaskDetail(taskId, false)
  }

  /**
   * Leave the live tail the way the user came in: back to the prompt when the
   * view was opened directly, otherwise back to `/tasks` with the task focused.
   */
  private leaveOutputView(state: BackgroundOutputState): void {
    this.dispose()
    if (state.returnToPrompt) {
      this.deps.updatePanel(null)
      return
    }
    const taskId = state.taskId
    const panel = this.returnPanel
      ? this.refreshListPanelState(this.returnPanel)
      : this.buildListPanelState()
    this.showList(taskId ? selectorFocusOn(panel, item => item.id === taskId) : panel)
  }

  /**
   * Refresh an open live detail/output view from the latest process snapshot.
   *
   * When the watched task transitions from live to terminal while the user is
   * viewing it, the view stays open and flips its status header in place so
   * output never vanishes mid-read. The settled notice is still committed to
   * the transcript and completion wake is still armed as normal.
   */
  private refreshOutputView(
    state: BackgroundOutputState,
    processes: BackgroundProcess[],
    previous: BackgroundProcess[] = [],
  ): void {
    const taskId = state.taskId
    const process = processes.find(candidate => candidate.task_id === taskId)
    if (!process) {
      this.dispose()
      if (state.returnToPrompt) {
        this.deps.updatePanel(null)
      } else {
        this.showList(this.buildListPanelState())
      }
      return
    }
    const wasLive = previous.some(candidate => candidate.task_id === taskId && isLiveStatus(candidate.status))
    if (wasLive && !isLiveStatus(process.status)) {
      this.dispose()
      if (!isScheduleKind(process.kind)) {
        this.latestOutput = this.readOutput(process)
      }
      if (!this.announced.has(process.task_id)) {
        this.announced.add(process.task_id)
        this.deps.commit('settled', settledNoticeMessage(process), settledNoticeCard(process))
        if (!process.stopped_by_user) this.wakeArmed = true
      }
    }
    const next = refreshBackgroundOutputState(state, process, isScheduleKind(process.kind) ? '' : this.latestOutput, this.now())
    const previousText = formatLiveOutputView(state), nextText = formatLiveOutputView(next)
    const unchanged = state.hints.length === next.hints.length
      && state.metaLines.length === next.metaLines.length
      && state.metaLines.every((line, index) => line === next.metaLines[index])
      && previousText.length === nextText.length
      && previousText.every((line, index) => line === nextText[index])
    if (!unchanged) this.deps.updatePanel(outputPanel(next))
  }

  private readOutput(process: BackgroundProcess): string {
    const inline = this.history.inlineOutput.get(process.task_id)
    if (!process.output_path) return inline ?? ''
    try {
      const text = this.deps.readOutput(process.output_path)
      if (text.length > 0 || inline === undefined) return text
      return inline
    } catch (err) {
      if (inline !== undefined) return inline
      return `(could not read output: ${this.deps.errorText(err)})`
    }
  }

  /** Stop one task from the panel, reporting the outcome in the transcript. */
  private async stopFromPanel(taskId: string, silent = false): Promise<void> {
    const sessionId = this.deps.sessionId()
    if (!sessionId || this.isStopping()) return
    this.stoppingSessions.add(sessionId)
    this.deps.requestRender()
    try {
      const stopped = await this.deps.client.stopBackgroundProcess(sessionId, taskId)
      if (sessionId !== this.deps.sessionId()) return
      if (stopped) {
        const alreadyAnnounced = this.announced.has(stopped.task_id)
        if (!isLiveStatus(stopped.status)) this.announced.add(stopped.task_id)
        const finishedNaturally = !stopped.stopped_by_user && (stopped.status === 'completed' || stopped.status === 'failed')
        if (finishedNaturally) this.wakeArmed = true
        if (!silent && !alreadyAnnounced) {
          this.deps.commit('stop', finishedNaturally ? settledNoticeMessage(stopped) : stopOneMessage(stopped), finishedNaturally ? settledNoticeCard(stopped) : undefined)
        }
      }
    } catch (err) {
      if (!silent && sessionId === this.deps.sessionId()) {
        this.deps.commit('error', this.paint(`  Could not stop ${shortTaskId(taskId)}: ${this.deps.errorText(err)}`))
      }
    } finally {
      this.stoppingSessions.delete(sessionId)
      if (sessionId === this.deps.sessionId()) {
        this.refresh()
        this.deps.requestRender()
      }
    }
  }

  private async stopBackgroundTasks(taskIds?: string[]): Promise<void> {
    const sessionId = this.deps.sessionId()
    if (!sessionId || this.isStopping()) return
    this.stoppingSessions.add(sessionId)
    this.deps.requestRender()
    try {
      const stopped: BackgroundProcess[] = []
      let failed = 0
      if (taskIds) {
        const results = await Promise.allSettled(taskIds.map(id => this.deps.client.stopBackgroundProcess(sessionId, id)))
        if (sessionId !== this.deps.sessionId()) return
        for (const [index, result] of results.entries()) {
          if (result.status === 'fulfilled') {
            if (result.value) stopped.push(result.value)
          } else {
            failed++
            this.deps.commit('error', this.paint(`  Could not stop ${taskIds[index]}: ${this.deps.errorText(result.reason)}`))
          }
        }
      } else {
        stopped.push(...await this.deps.client.stopAllBackgroundProcesses(sessionId))
      }
      if (sessionId !== this.deps.sessionId()) return
      for (const process of stopped) {
        if (!isLiveStatus(process.status)) this.announced.add(process.task_id)
        if (!process.stopped_by_user && (process.status === 'completed' || process.status === 'failed')) this.wakeArmed = true
      }
      const stillRunning = stopped.filter(process => isLiveStatus(process.status)).length
      const killed = stopped.filter(process => process.status === 'killed').length
      this.deps.commit('stop-all', failed > 0
        ? `  ■ Stopped ${killed} background terminal${killed === 1 ? '' : 's'} · ${failed} stop requests failed · ${stillRunning} still running.`
        : stillRunning > 0
        ? `  ■ Stopped ${killed} background terminal${killed === 1 ? '' : 's'} · ${stillRunning} still running.`
        : killed === 0 && stopped.length > 0
          ? '  Background terminals already finished.'
          : stopAllMessage(killed))
    } catch (err) {
      if (sessionId === this.deps.sessionId()) {
        this.deps.commit('error', this.paint(`  Could not stop background terminals: ${this.deps.errorText(err)}`))
      }
    } finally {
      this.stoppingSessions.delete(sessionId)
      if (sessionId === this.deps.sessionId()) {
        this.refresh()
        this.deps.requestRender()
      }
    }
  }

  /**
   * Report tasks that settled since the last poll, once each.
   *
   * The engine already queues an equivalent notification for the model, so this
   * is the user's half of the same event: a task finishing while the agent is
   * idle otherwise changes nothing on screen but the footer count.
   */
  private announceSettled(previous: BackgroundProcess[], next: BackgroundProcess[]): void {
    for (const process of newlySettled(previous, next)) {
      if (this.announced.has(process.task_id)) continue
      this.announced.add(process.task_id)
      // Conditional timers cancelled silently (early-cancelled when a matching
      // task finished, or cancelled by the model) leave the strip without
      // printing a noise line into the transcript (exact agy behavior).
      if (
        process.kind === 'timer'
        && process.status === 'killed'
        && !process.stopped_by_user
      ) {
        continue
      }
      this.deps.commit('settled', settledNoticeMessage(process), settledNoticeCard(process))
      if (!process.stopped_by_user && process.origin !== 'user') this.wakeArmed = true
    }
    // Forget ids the engine has reclaimed so the set cannot grow without bound
    // over a long session. A reclaimed task can never transition again.
    if (this.announced.size > 0) {
      const live = new Set(next.map(process => process.task_id))
      for (const id of this.announced) {
        if (!live.has(id)) this.announced.delete(id)
      }
    }
  }

  private paint(text: string): string {
    return (this.deps.paintError ?? ((value: string) => value))(text)
  }

  private maybeWake(sessionId: string): void {
    const wake = this.deps.wakeForNotifications
    if (!wake || this.isStopping()) return
    // Guarded like the blocking-wait probe: a failing count must not abandon
    // the poll, and must not be read as "something is pending".
    let pending = 0
    try {
      pending = this.deps.client.pendingProcessWakeNotifications(sessionId)
    } catch {
      return
    }
    // Re-arm only once the engine confirms the queue is empty, which is the one
    // signal that a turn actually took delivery.
    if (pending === 0) {
      this.wakeArmed = true
      return
    }
    if (!this.wakeArmed) return
    const ready = shouldWakeForNotifications({
      pending,
      hasSession: true,
      runInFlight: this.deps.runInFlight?.() ?? false,
      queuedMessages: this.deps.queuedMessages?.() ?? 0,
      overlayBlocking: this.deps.overlayBlocking?.() ?? false,
    })
    if (!ready) return
    // Disarmed before the call, not after: opening a turn re-enters the REPL
    // synchronously, so a later assignment could be reached after a nested poll.
    this.wakeArmed = false
    wake()
  }

  /**
   * Gate a command that would leave the current session behind.
   *
   * Returns true when the command must not run. The first attempt warns and the
   * next identical command proceeds, so a task that ignores SIGKILL can never
   * trap the user in the session.
   */
  guardSessionSwitch(command: string): boolean {
    if (!this.deps.sessionId()) return false
    this.refresh()
    const decision = decideSessionSwitch({
      command,
      running: this.runningCount(),
      warnedFor: this.warnedFor,
    })
    if (decision.kind === 'warn') {
      this.warnedFor = command
      this.deps.commit('session-switch', decision.message)
      this.deps.requestRender()
      return true
    }
    this.warnedFor = null
    return false
  }

  /**
   * Event-driven idle completion watcher backed by Rust's coalesced `Notify`.
   * Supplements the 500ms refresh job so idle sessions wake right after a task
   * settles (grouping burst exits within 100ms) instead of waiting for the next
   * poll tick. No-op when the host port does not implement `waitForProcessWake`.
   */
  startWakeLoop(coalesceMs = 100, timeoutMs = 5000): () => void {
    const wait = this.deps.client.waitForProcessWake
    if (typeof wait !== 'function') return () => {}
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const pause = (ms: number) => new Promise<void>(resolve => {
      timer = setTimeout(() => {
        timer = null
        resolve()
      }, ms)
      ;(timer as unknown as { unref?: () => void }).unref?.()
    })
    const loop = async () => {
      while (!stopped) {
        const sessionId = this.deps.sessionId()
        if (!sessionId || this.deps.runInFlight?.() || this.isStopping()) {
          await pause(150)
          continue
        }
        let woke = false
        try {
          woke = await wait.call(this.deps.client, sessionId, coalesceMs, timeoutMs)
        } catch {
          await pause(250)
          continue
        }
        if (stopped) break
        if (woke && this.deps.sessionId() === sessionId) {
          this.refresh(true)
          // Yield briefly so a blocked wakeup (e.g. active overlay or disarmed
          // post-interrupt queue) cannot tight-loop while notices stay queued.
          await pause(100)
        }
      }
    }
    void loop()
    return () => {
      stopped = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    }
  }

  /**
   * Kill every background process synchronously. Used on exit paths that call
   * `fastExit`, which skips the async teardown that would otherwise stop them.
   */
  killAllNow(): number {
    this.dispose()
    try {
      return this.deps.client.killAllBackgroundProcessesNow()
    } catch {
      // Never block shutdown on cleanup of processes we are abandoning anyway.
      return 0
    }
  }
}

/**
 * Navigation keys the Task Details view claims (exact agy `DetailView` parity):
 * `↑`/`↓` scroll, `←`/`→`/`PgUp`/`PgDn` page, `Home`/`g`/`c` top, `End`/`G` bottom.
 */
function outputScrollKey(event: KeyEvent): OutputScrollKey | null {
  switch (event.type) {
    case 'up':
    case 'down':
    case 'page-up':
    case 'page-down':
    case 'home':
    case 'end':
      return event.type
    case 'left':
      return 'page-up'
    case 'right':
      return 'page-down'
    case 'shift-char':
      return event.char.toLowerCase() === 'g' ? 'end' : null
    case 'char':
      if (event.char === 'c' || event.char === 'g') return 'command'
      if (event.char === 'G') return 'end'
      return null
    default:
      return null
  }
}
