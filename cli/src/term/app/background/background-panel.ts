/**
 * Background task panel (`/tasks`) and Task Details view, aligned 1:1 with
 * agy CLI's `TasksModel` (`tasks_panel.go`) and `TaskDetailModel`
 * (`task_detail.go`).
 *
 * Everything here is pure so the whole interaction is testable without a
 * terminal: the controller in `background-terminals.ts` owns the side effects.
 */

import { wrapTextWithAnsi } from '../../../ui/wrap.js'
import stripAnsi from 'strip-ansi'
import type { KeyEvent } from '../../../ui/keys.js'
import type { BackgroundProcess } from '../../../native/index.js'
import { formatChord, HINT_SEPARATOR, type Hint } from '../../../ui/key-hints.js'
import type { SelectorItem, SelectorState, TaskStatusTone } from '../../../ui/selector.js'
import { createAppSelectorState } from '../../../ui/selector-identity.js'
import { clipDisplayText, formatElapsed } from '../../../ui/format.js'
import { shortTaskId } from '../../../render/task-label.js'
import type { UIToolCall } from '../../../render/message-types.js'

export function backgroundChipLabel(count: number) { return `${count} background ${count === 1 ? 'shell' : 'shells'} running` }
export function tasksBadgeLabel(count: number) { return `${count} task(s)` }
export const BACKGROUND_PANEL_TITLE = 'Tasks'
export const TASK_DETAIL_TITLE = 'Task Details'
export const TASK_GROUP_USER = 'User Backgrounded'
export const TASK_GROUP_AGENT = 'Agent Backgrounded'
export const EXITED_TASKS_MESSAGE = '  Exited /tasks command'

/** Internal sentinel inside `BackgroundOutputState.body` rendered as a full-width dim rule. */
export const DETAIL_DIVIDER_TOKEN = '\u0000__EVOT_TASK_DETAIL_DIVIDER__'

/** Body text when no tasks exist in the session (exact agy copy). */
export const PANEL_EMPTY_MESSAGE = 'No background tasks.'

/** Empty output placeholder inside Task Details (exact agy copy). */
export const NO_OUTPUT_YET = '(no output)'
export const OUTPUT_CAPPED_NOTICE = '  ⚠ output file was capped; earlier output was dropped'

/**
 * Gesture advertised at the prompt while background work is live.
 *
 * ↓ is the primary way in: the hint sits directly above the composer, so the
 * key it names should be reachable without a modifier.
 */
export const BACKGROUND_PANEL_HINT_CHORD = '↓'

/** Panel toggle key. Ctrl+T is a portable C0 control character and unbound. */
export const BACKGROUND_PANEL_SHORTCUT_HINT = 'ctrl+t'

export function isBackgroundPanelShortcut(event: KeyEvent): boolean {
  return event.type === 'ctrl' && event.key === 't'
}

/**
 * Whether ↓ should open the panel / focus active items instead of doing nothing.
 */
export function shouldDownOpenPanel(input: { editorEmpty: boolean; running: number }): boolean {
  return input.editorEmpty && input.running > 0
}

/** Statuses that are still doing work. */
export function isLiveStatus(status: BackgroundProcess['status']): boolean {
  return status === 'running' || status === 'running_foreground'
}

export { formatElapsed }

/** Concise countdown formatting (e.g. `42s`, `7m 42s`, `1h 5m`). */
export function formatCountdown(ms: number): string {
  const totalSecs = Math.max(0, Math.ceil(ms / 1000))
  if (totalSecs < 60) return `${totalSecs}s`
  const hours = Math.floor(totalSecs / 3600)
  const minutes = Math.floor((totalSecs % 3600) / 60)
  const seconds = totalSecs % 60
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
}

/** Collapse whitespace so multi-line scripts stay readable on one line. */
export function formatCommandLabel(command: string, maxChars = 96): string {
  const collapsed = sanitizeTerminalOutput(command).replace(/\s+/g, ' ').trim()
  return clipDisplayText(collapsed || '(empty)', maxChars)
}

/** Single-line sanitized command text for `/tasks` rows (exact agy concise labels). */
export function formatTaskCommandLine(process: BackgroundProcess): string {
  const rawCommand = sanitizeTerminalOutput(process.command).replace(/\s+/g, ' ').trim()
  if (process.kind === 'cron') {
    const fallback = process.cron_expression
      ? sanitizeTerminalOutput(process.cron_expression).replace(/\s+/g, ' ').trim()
      : ''
    return rawCommand || fallback || 'cron'
  }
  if (process.kind === 'timer') {
    return rawCommand || 'timer'
  }
  return rawCommand || '(empty)'
}

/** Local `[HH:MM:SS]` wall-clock prefix for a Unix epoch ms timestamp, if present. */
export function formatTaskClock(startedAtMs: number | undefined): string {
  if (!startedAtMs || !Number.isFinite(startedAtMs) || startedAtMs <= 0) return ''
  const date = new Date(startedAtMs)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value: number) => String(value).padStart(2, '0')
  return `[${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}]`
}

/** Local `YYYY-MM-DD HH:MM:SS` timestamp, or empty when unavailable. */
export function formatTaskTimestamp(epochMs: number | undefined): string {
  if (!epochMs || !Number.isFinite(epochMs) || epochMs <= 0) return ''
  const date = new Date(epochMs)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** Remaining ms for a running timer process. */
function timerRemaining(process: BackgroundProcess, nowMs = Date.now()): number {
  if (typeof process.next_fire_at_ms === 'number' && Number.isFinite(process.next_fire_at_ms) && process.next_fire_at_ms > 0) {
    return Math.max(0, process.next_fire_at_ms - nowMs)
  }
  const total = process.timer_duration_ms ?? 0
  if (total <= 0) return 0
  return Math.max(0, total - Math.max(0, process.elapsed_ms))
}

/**
 * Semantic status tone shared by the `●` dot and status word (exact agy mapping).
 *
 * In agy CLI (`agentTaskInfo` + `TasksModel.View`), a shell command that ran to
 * completion and returned an exit code (including exit 1 or exit 101) renders
 * green `completed (exit N)`; only execution/spawn errors without a normal exit
 * code or timeouts render red `failed` / `timed out`.
 */
export function taskStatusTone(process: BackgroundProcess): TaskStatusTone {
  switch (process.status) {
    case 'running':
    case 'running_foreground':
      return process.waiting_for_input ? 'warn' : 'running'
    case 'completed':
      return 'completed'
    case 'failed':
      return (process.kind ?? 'shell') === 'shell' && process.exit_code !== null
        ? 'completed'
        : 'failed'
    case 'timed_out':
      return 'failed'
    case 'killed':
      return 'cancelled'
  }
}

/**
 * Canonical status label matching agy CLI's `TasksModel.View` / `taskStatus`:
 *   - Shell: `running` (or `daemon` / `waiting for input`),
 *     `completed (exit N)` (ALWAYS includes `(exit 0)` as well as non-zero codes),
 *     `failed` (on execution error without an exit code), `timed out`, `cancelled`
 *   - Timer: `running · in <countdown>`, `completed`, `failed`, `timed out`, `cancelled` (no exit code)
 *   - Cron: `running · next in <countdown>` (or `daemon · next in <countdown>`),
 *     `completed`, `failed`, `timed out`, `cancelled` (no exit code)
 */
export function formatTaskStatus(process: BackgroundProcess, nowMs = Date.now()): string {
  if (process.kind === 'timer') {
    switch (process.status) {
      case 'running':
      case 'running_foreground': {
        const remaining = timerRemaining(process, nowMs)
        return remaining > 0 ? `running · in ${formatCountdown(remaining)}` : 'running'
      }
      case 'completed':
        return 'completed'
      case 'failed':
        return 'failed'
      case 'timed_out':
        return 'timed out'
      case 'killed':
        return 'cancelled'
    }
  }
  if (process.kind === 'cron') {
    const nextIn = process.next_fire_at_ms ? Math.max(0, process.next_fire_at_ms - nowMs) : 0
    switch (process.status) {
      case 'running':
      case 'running_foreground': {
        const role = process.is_daemon ? 'daemon' : 'running'
        return nextIn > 0 ? `${role} · next in ${formatCountdown(nextIn)}` : role
      }
      case 'completed':
        return 'completed'
      case 'failed':
        return 'failed'
      case 'timed_out':
        return 'timed out'
      case 'killed':
        return 'cancelled'
    }
  }
  const exitSuffix = process.exit_code !== null ? ` (exit ${process.exit_code})` : ''
  switch (process.status) {
    case 'running':
    case 'running_foreground':
      if (process.waiting_for_input) return 'waiting for input'
      if (process.is_daemon) return 'daemon'
      return 'running'
    case 'completed':
      return `completed${exitSuffix}`
    case 'failed':
      return process.exit_code !== null ? `completed (exit ${process.exit_code})` : 'failed'
    case 'timed_out':
      return `timed out${exitSuffix}`
    case 'killed':
      return 'cancelled'
  }
}

/** Alias retained for callers expecting the status string helper. */
export function formatStatusDetail(process: BackgroundProcess, nowMs = Date.now()): string {
  return formatTaskStatus(process, nowMs)
}

/** Sort tasks newest-started first (tie-breaking by step order, then elapsed). */
function comparePanelTasks(a: BackgroundProcess, b: BackgroundProcess): number {
  const aStart = a.started_at_ms ?? 0
  const bStart = b.started_at_ms ?? 0
  if (aStart !== bStart) return bStart - aStart
  const aStep = a.step_index ?? 0
  const bStep = b.step_index ?? 0
  if (aStep !== bStep) return bStep - aStep
  if (a.elapsed_ms !== b.elapsed_ms) return a.elapsed_ms - b.elapsed_ms
  return a.task_id.localeCompare(b.task_id)
}

/** Marker on the row of a task the agent is blocked on right now. */
export const WAITING_MARK = '◷ waiting'

/** Activity rows report silence from this long on: a stuck task looks idle. */
export const QUIET_NOTICE_MS = 60_000

/**
 * Tasks a running blocking `task_output` call is waiting on. The engine only
 * counts such waits, so the ids come from the live tool calls; `block`
 * defaults to true, matching the engine.
 */
export function awaitedTaskIds(calls: readonly UIToolCall[]): string[] {
  return calls
    .filter(call => {
      if (call.status !== 'running' || typeof call.args?.task_id !== 'string') return false
      const n = call.name.toLowerCase()
      if (n === 'manage_task' || n === 'managetask') return call.args?.action === 'wait'
      return (n === 'task_output' || n === 'taskoutput') && call.args?.block !== false
    })
    .map(call => call.args.task_id as string)
}

/** The last output line under a row, plus how long the task has been silent. */
export function formatPanelActivity(lastLine: string | undefined, process: BackgroundProcess): string | undefined {
  if (process.kind === 'timer' || process.kind === 'cron') {
    const prompt = process.timer_prompt?.replace(/\s+/g, ' ').trim()
    return prompt || undefined
  }
  if (process.waiting_for_input) {
    return `Prompt: ${process.waiting_for_input}`
  }
  const quiet = !process.is_daemon && (process.quiet_for_ms ?? 0) >= QUIET_NOTICE_MS
    ? `quiet ${formatElapsed(process.quiet_for_ms ?? 0)}` : ''
  const text = [lastLine?.trim(), quiet].filter(Boolean).join(' · ')
  return text || undefined
}

function buildPanelRowItem(
  process: BackgroundProcess,
  awaited: readonly string[],
  liveCount: number,
  alignClock: boolean,
  nowMs: number,
): SelectorItem {
  const live = isLiveStatus(process.status)
  const rawClock = formatTaskClock(process.started_at_ms)
  const clock = rawClock || (alignClock ? '          ' : '')
  const command = formatTaskCommandLine(process)
  const baseStatus = formatTaskStatus(process, nowMs)
  const isAwaited = live && awaited.includes(process.task_id)
  const statusText = isAwaited ? `${baseStatus}  ${WAITING_MARK}` : baseStatus
  const statusTone = taskStatusTone(process)
  const origin: 'user' | 'agent' = process.origin === 'user' ? 'user' : 'agent'
  return {
    label: clipDisplayText(command, 96),
    status: {
      text: statusText,
      tone: statusTone === 'failed' || statusTone === 'warn'
        ? 'attention'
        : statusTone === 'completed'
          ? 'success'
          : statusTone === 'running'
            ? 'active'
            : 'muted',
    },
    taskRow: {
      clock,
      command,
      statusText,
      statusTone,
      running: live,
      origin,
    },
    id: process.task_id,
    hints: backgroundPanelHints({ id: process.task_id, live, kind: process.kind ?? 'shell' }, liveCount),
    // The full command and id stay searchable even though the row is truncated.
    searchText: `${process.description ?? ''} ${process.command} ${process.timer_prompt ?? ''} ${process.task_id}`,
  }
}

/**
 * Full `/tasks` listing matching agy CLI's `TasksModel.rebuildFlatList`:
 *   1. `User Backgrounded` (`origin === 'user'`), newest first
 *   2. `Agent Backgrounded` (`origin !== 'user'`), newest first
 *
 * Only non-empty groups emit headers; dismissed task ids are excluded.
 */
export function formatPanelItems(
  processes: BackgroundProcess[],
  awaited: readonly string[] = [],
  dismissedIds?: ReadonlySet<string>,
  nowMs = Date.now(),
): SelectorItem[] {
  const visible = dismissedIds && dismissedIds.size > 0
    ? processes.filter(process => !dismissedIds.has(process.task_id))
    : processes
  const liveCount = visible.filter(process => isLiveStatus(process.status)).length
  const alignClock = visible.some(process => formatTaskClock(process.started_at_ms).length > 0)

  const userTasks = visible
    .filter(process => process.origin === 'user')
    .slice()
    .sort(comparePanelTasks)
  const agentTasks = visible
    .filter(process => process.origin !== 'user')
    .slice()
    .sort(comparePanelTasks)

  const items: SelectorItem[] = []
  if (userTasks.length > 0) {
    items.push({ label: TASK_GROUP_USER, focusable: false, header: true })
    for (const process of userTasks) {
      items.push(buildPanelRowItem(process, awaited, liveCount, alignClock, nowMs))
    }
  }
  if (agentTasks.length > 0) {
    items.push({ label: TASK_GROUP_AGENT, focusable: false, header: true })
    for (const process of agentTasks) {
      items.push(buildPanelRowItem(process, awaited, liveCount, alignClock, nowMs))
    }
  }
  return items
}

/** Open the `/tasks` panel over the current task list (even when empty). */
export function createBackgroundPanelState(
  processes: BackgroundProcess[],
  awaited: readonly string[] = [],
  dismissedIds?: ReadonlySet<string>,
  nowMs = Date.now(),
): SelectorState {
  const items = formatPanelItems(processes, awaited, dismissedIds, nowMs)
  const base = createAppSelectorState('background', BACKGROUND_PANEL_TITLE, items)
  return {
    ...base,
    focusIndex: nearestFocusable(items, 0),
    presentation: 'background-list',
    circularNavigation: true,
    noFilter: true,
    emptyMessage: PANEL_EMPTY_MESSAGE,
    // Fallback for an empty list, where no row can carry hints.
    hints: backgroundPanelHints(null, 0),
  }
}

/**
 * Refresh an open `/tasks` panel in place.
 *
 * Preserves a surviving task's focus by id; when the focused task is removed,
 * clamps onto the nearest focusable row without landing on a group header.
 */
export function refreshBackgroundPanelState(
  state: SelectorState,
  processes: BackgroundProcess[],
  awaited: readonly string[] = [],
  dismissedIds?: ReadonlySet<string>,
  nowMs = Date.now(),
): SelectorState {
  const focusedId = state.items[state.focusIndex]?.id
  const items = formatPanelItems(processes, awaited, dismissedIds, nowMs)
  const next: SelectorState = {
    ...state,
    items,
    allItems: items,
    circularNavigation: true,
    scrollOffset: Math.min(state.scrollOffset, Math.max(0, items.length - 1)),
  }
  const focusIndex = focusedId ? items.findIndex(item => item.id === focusedId) : -1
  if (focusIndex >= 0) return { ...next, focusIndex }
  return { ...next, focusIndex: nearestFocusable(items, state.focusIndex) }
}

/** The closest focusable row at or before `index`, else the first one. */
function nearestFocusable(items: SelectorItem[], index: number): number {
  const clamped = Math.min(index, Math.max(0, items.length - 1))
  for (let i = clamped; i >= 0; i--) {
    if (items[i] && items[i]!.focusable !== false) return i
  }
  const forward = items.findIndex(item => item.focusable !== false)
  return forward >= 0 ? forward : 0
}

/**
 * Max display lines allocated to the `/tasks` list body at a given terminal height.
 * Matches agy CLI's `TasksModel.maxLines`: `min(availableHeight, termHeight / 2)`
 * (~31 rows = 30 items + 1 pagination line on a 62-row terminal).
 */
export function backgroundListBudget(rows: number): number {
  const safeRows = Number.isFinite(rows) && rows > 0 ? Math.floor(rows) : 24
  return Math.max(2, Math.min(safeRows - 6, Math.floor(safeRows / 2)))
}

/** Focusable item step when paging `/tasks` with `←`/`→`/`PgUp`/`PgDn`. */
export function backgroundListPageSize(rows: number): number {
  return Math.max(1, backgroundListBudget(rows) - 1)
}

export type BackgroundPanelAction =
  | { kind: 'view'; taskId: string }
  | { kind: 'run-now'; taskId: string }
  | { kind: 'kill'; taskId: string }
  | { kind: 'remove'; taskId: string }
  | { kind: 'page'; direction: -1 | 1 }
  | { kind: 'stop-all' }
  | { kind: 'close' }
  | { kind: 'none' }

/**
 * Map a keypress inside `/tasks` onto an action (exact agy `tasks` keybinding scope):
 *   - `enter`: view task details & output
 *   - `k`: kill focused live task (no-op if finished)
 *   - `x`: remove focused task from list (also kills live user tasks)
 *   - `r`: run focused live timer/cron immediately
 *   - `left` / `page-up` / `right` / `page-down`: page list
 *   - `X` (`shift+x`): stop all running tasks
 *   - `esc`: close panel
 */
export function decideBackgroundPanelAction(
  event: KeyEvent,
  focused: { id: string; live: boolean; kind?: 'shell' | 'timer' | 'cron' } | null,
): BackgroundPanelAction {
  if (event.type === 'escape') return { kind: 'close' }
  if (event.type === 'enter') {
    return focused ? { kind: 'view', taskId: focused.id } : { kind: 'none' }
  }
  if (event.type === 'left' || event.type === 'page-up') {
    return focused ? { kind: 'page', direction: -1 } : { kind: 'none' }
  }
  if (event.type === 'right' || event.type === 'page-down') {
    return focused ? { kind: 'page', direction: 1 } : { kind: 'none' }
  }
  // Shift+X arrives as `shift-char` under the kitty protocol (already
  // lowercased) and as a bare uppercase `char` on legacy terminals.
  if (event.type === 'shift-char' && event.char.toLowerCase() === 'x') return { kind: 'stop-all' }
  if (event.type === 'char' && event.char === 'X') return { kind: 'stop-all' }
  if (event.type === 'char' && event.char === 'r') {
    if (!focused || !focused.live || (focused.kind !== 'timer' && focused.kind !== 'cron')) return { kind: 'none' }
    return { kind: 'run-now', taskId: focused.id }
  }
  if (event.type === 'char' && event.char === 'k') {
    if (!focused || !focused.live) return { kind: 'none' }
    return { kind: 'kill', taskId: focused.id }
  }
  if (event.type === 'char' && event.char === 'x') {
    if (!focused) return { kind: 'none' }
    return { kind: 'remove', taskId: focused.id }
  }
  return { kind: 'none' }
}

/** The focused row as an action target, or null when the list is empty. */
export function focusedPanelTarget(
  state: SelectorState,
  processes: BackgroundProcess[],
): { id: string; live: boolean; kind?: 'shell' | 'timer' | 'cron' } | null {
  const id = state.items[state.focusIndex]?.id
  if (!id) return null
  const process = processes.find(candidate => candidate.task_id === id)
  return { id, live: process ? isLiveStatus(process.status) : false, kind: process?.kind ?? 'shell' }
}

/**
 * Keyboard hints for `/tasks`, matching agy CLI's `TasksModel.KeyboardHints`:
 * `Keyboard: ↑/↓ Navigate  ←/→ Page  enter View output  k Kill Task  x Remove Task From List`
 */
export function backgroundPanelHints(
  focused: { id: string; live: boolean; kind?: 'shell' | 'timer' | 'cron' } | null,
  _runningCount: number,
): Hint[] {
  if (!focused) {
    return [{ keys: 'escape', action: 'Cancel' }]
  }
  const isSchedule = focused.kind === 'timer' || focused.kind === 'cron'
  return [
    { keys: ['up', 'down'], action: 'Navigate' },
    { keys: ['left', 'right'], action: 'Page' },
    { keys: 'enter', action: 'View output' },
    ...(focused.live && isSchedule ? [{ keys: 'r', action: 'Run now' } satisfies Hint] : []),
    { keys: 'k', action: 'Kill Task' },
    { keys: 'x', action: 'Remove Task From List' },
  ]
}

/** Output lines shown in the live tail view. */
export const OUTPUT_TAIL_LINES = 200

/** The dedicated, full-width live Task Details view of one task, timer, or cron. */
export interface BackgroundOutputState {
  taskId: string
  kind: 'shell' | 'timer' | 'cron'
  origin: 'user' | 'agent'
  command: string
  status: BackgroundProcess['status']
  /** Status label shown after the `●` dot (`running`, `completed`, `failed (exit 1)`, …). */
  statusDetail: string
  statusTone: TaskStatusTone
  typeLabel: 'User' | 'Agent'
  startedAt: string
  /** Structured metadata rows (`Command:`, `Status:`, `Type:`, `Started:`, schedule fields). */
  metaLines: string[]
  /** Pinned notices (output path, capped file, hidden lines). */
  notices: string[]
  /** Section heading under the horizontal rule (`Output` or `Wakeup prompt`). */
  sectionTitle: 'Output' | 'Wakeup prompt'
  /** Full scrollable Task Details body; frozen while scrolled back. */
  body: string[]
  hints: Hint[]
  /** Opened straight from the prompt/strip, so leaving closes instead of returning to `/tasks`. */
  returnToPrompt: boolean
  /** First visible body row; undefined follows the tail (or shows top when body fits). */
  scrollOffset?: number
}

function describeTimerCondition(condition: string | null | undefined): string {
  if (!condition || condition === 'never') return 'never (always fires unless cancelled)'
  if (condition === 'any') return 'any background task completion'
  return `task ${shortTaskId(condition)} completion`
}

/** Build the dedicated, full-width Task Details view matching agy's `TaskDetailModel`. */
export function createBackgroundOutputState(
  process: BackgroundProcess,
  output: string,
  returnToPrompt = false,
  nowMs = Date.now(),
): BackgroundOutputState {
  const kind: 'shell' | 'timer' | 'cron' = process.kind === 'timer'
    ? 'timer'
    : process.kind === 'cron'
      ? 'cron'
      : 'shell'
  const origin: 'user' | 'agent' = process.origin === 'user' ? 'user' : 'agent'
  const typeLabel: 'User' | 'Agent' = origin === 'user' ? 'User' : 'Agent'
  const startedAt = formatTaskTimestamp(process.started_at_ms)
  const sanitizedCommand = sanitizeTerminalOutput(process.command)
  const commandLines = sanitizedCommand.split('\n')
  const firstCommandLine = commandLines[0] ?? ''
  const extraCommandLines = commandLines.slice(1)
  const statusDetail = formatTaskStatus(process, nowMs)
  const statusTone = taskStatusTone(process)

  const headerMeta: string[] = [
    `Command: ${firstCommandLine}`,
    ...extraCommandLines.map(line => `         ${line}`),
    `Status:  ● ${statusDetail}`,
    `Type:    ${typeLabel}`,
    ...(startedAt ? [`Started: ${startedAt}`] : []),
  ]

  if (kind === 'timer') {
    const firesAt = process.started_at_ms && process.timer_duration_ms
      ? formatTaskClock(process.started_at_ms + process.timer_duration_ms).replace(/^\[|\]$/g, '')
      : ''
    const extraMeta: string[] = [
      ...(firesAt && isLiveStatus(process.status) ? [`Fires:   ${firesAt}`] : []),
      `Cancel:  ${describeTimerCondition(process.timer_condition)}`,
    ]
    const metaLines = [...headerMeta, ...extraMeta]
    const promptLines = sanitizeTerminalOutput(process.timer_prompt ?? '(no prompt)').split('\n')
    return {
      taskId: process.task_id,
      kind,
      origin,
      command: sanitizedCommand,
      status: process.status,
      statusDetail,
      statusTone,
      typeLabel,
      startedAt,
      metaLines,
      notices: [],
      sectionTitle: 'Wakeup prompt',
      body: [
        ...metaLines,
        '',
        DETAIL_DIVIDER_TOKEN,
        'Wakeup prompt',
        '',
        ...promptLines,
      ],
      hints: backgroundOutputHints(process, returnToPrompt),
      returnToPrompt,
    }
  }

  if (kind === 'cron') {
    const nextAt = process.next_fire_at_ms
      ? formatTaskClock(process.next_fire_at_ms).replace(/^\[|\]$/g, '')
      : ''
    const iters = process.cron_iterations ?? 0
    const iterText = process.cron_max_iterations ? `${iters}/${process.cron_max_iterations}` : `${iters}`
    const extraMeta: string[] = [
      ...(process.cron_expression ? [`Cron:    ${process.cron_expression} (${process.is_daemon ? 'daemon' : 'active'})`] : []),
      ...(nextAt && isLiveStatus(process.status) ? [`Next:    ${nextAt}`] : []),
      `Runs:    ${iterText}`,
    ]
    const metaLines = [...headerMeta, ...extraMeta]
    const promptLines = sanitizeTerminalOutput(process.timer_prompt ?? '(no prompt)').split('\n')
    return {
      taskId: process.task_id,
      kind,
      origin,
      command: sanitizedCommand,
      status: process.status,
      statusDetail,
      statusTone,
      typeLabel,
      startedAt,
      metaLines,
      notices: [],
      sectionTitle: 'Wakeup prompt',
      body: [
        ...metaLines,
        '',
        DETAIL_DIVIDER_TOKEN,
        'Wakeup prompt',
        '',
        ...promptLines,
      ],
      hints: backgroundOutputHints(process, returnToPrompt),
      returnToPrompt,
    }
  }

  const quietNote = isLiveStatus(process.status) && (process.quiet_for_ms ?? 0) >= QUIET_NOTICE_MS
    ? ` (quiet ${formatElapsed(process.quiet_for_ms ?? 0)})`
    : ''
  const displayStatus = `${statusDetail}${quietNote}`
  const shellMeta: string[] = [
    `Command: ${firstCommandLine}`,
    ...extraCommandLines.map(line => `         ${line}`),
    `Status:  ● ${displayStatus}`,
    `Type:    ${typeLabel}`,
    ...(startedAt ? [`Started: ${startedAt}`] : []),
  ]
  const parts = liveOutputParts(process, sanitizeTerminalOutput(output))
  return {
    taskId: process.task_id,
    kind,
    origin,
    command: sanitizedCommand,
    status: process.status,
    statusDetail: displayStatus,
    statusTone,
    typeLabel,
    startedAt,
    metaLines: shellMeta,
    notices: parts.notices,
    sectionTitle: 'Output',
    body: [
      ...shellMeta,
      '',
      DETAIL_DIVIDER_TOKEN,
      'Output',
      '',
      ...parts.outputLines,
    ],
    hints: backgroundOutputHints(process, returnToPrompt),
    returnToPrompt,
  }
}

/** Hints for `Task Details` matching agy CLI's `TaskDetailModel.KeyboardHints`. */
export function backgroundOutputHints(process: BackgroundProcess, returnToPrompt = false): Hint[] {
  const isSchedule = process.kind === 'timer' || process.kind === 'cron'
  return [
    { keys: ['up', 'down'], action: 'Scroll' },
    { keys: ['left', 'right'], action: 'Page' },
    ...(isLiveStatus(process.status) && isSchedule
      ? [{ keys: 'r', action: 'Run now' } satisfies Hint]
      : []),
    ...(isLiveStatus(process.status)
      ? [{ keys: 'k', action: 'Kill Task' } satisfies Hint]
      : []),
    { keys: 'escape', action: returnToPrompt ? 'Close' : 'Go Back' },
  ]
}

/** Strip terminal control sequences before command output enters the renderer. */
export function sanitizeTerminalOutput(output: string): string {
  return stripAnsi(output)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
}

function liveOutputParts(
  process: BackgroundProcess,
  output: string,
): { notices: string[]; outputLines: string[] } {
  const normalized = output.endsWith('\n') ? output.slice(0, -1) : output
  const all = normalized.length === 0 ? [] : normalized.split('\n')
  const visible = all.slice(-OUTPUT_TAIL_LINES)
  const hidden = all.length - visible.length
  return {
    notices: [
      `  Output: ${sanitizeTerminalOutput(process.output_path)}`,
      ...(process.output_file_truncated ? [OUTPUT_CAPPED_NOTICE] : []),
      ...(hidden > 0 ? [`  … ${hidden} earlier ${hidden === 1 ? 'line' : 'lines'}`] : []),
    ],
    outputLines: visible.length === 0 ? [NO_OUTPUT_YET] : visible,
  }
}

/** The status dot glyph used by agy tasks & detail views. */
export function backgroundStatusMark(_status: BackgroundProcess['status']): string {
  return '●'
}

/** Plain text representation of the Task Details view (used by diff checks & Remote fallback). */
export function formatLiveOutputView(state: BackgroundOutputState): string[] {
  return [
    TASK_DETAIL_TITLE,
    '',
    ...state.body.map(entry => entry === DETAIL_DIVIDER_TOKEN ? '─'.repeat(40) : entry),
  ]
}

export function backgroundOutputRows(state: BackgroundOutputState, columns: number): string[] {
  const width = Number.isFinite(columns) ? Math.max(1, Math.floor(columns)) : 80
  const inner = Math.max(1, width - 2)
  return state.body.flatMap(entry => {
    if (entry === DETAIL_DIVIDER_TOKEN) return [DETAIL_DIVIDER_TOKEN]
    return wrapTextWithAnsi(entry, inner)
  })
}

/** The capped-file warning, the one notice pinned in the TUI header. */
export function backgroundOutputWarnings(state: BackgroundOutputState): string[] {
  return state.notices.filter(text => text === OUTPUT_CAPPED_NOTICE)
}

/**
 * Rows the output overlay may occupy in total, excluding the outer renderer's
 * leading blank and borders. Matches agy's `Column.AvailableHeight` (~75% of terminal).
 */
export function backgroundOutputBudget(rows: number): number {
  const safeRows = Number.isFinite(rows) && rows > 0 ? Math.floor(rows) : 24
  return Math.max(4, Math.min(safeRows - 4, Math.floor(safeRows * 0.75)))
}

/** Format a hint key label using agy's `Keyboard:` convention (`↑/↓`, `←/→`, `enter`, `esc`). */
export function formatKeyboardHintKey(keys: Hint['keys']): string {
  if (Array.isArray(keys)) {
    if (keys.length === 2 && keys[0] === 'up' && keys[1] === 'down') return '↑/↓'
    if (keys.length === 2 && keys[0] === 'left' && keys[1] === 'right') return '←/→'
    return keys.map(key => formatKeyboardHintKey(key)).join('/')
  }
  switch (keys) {
    case 'enter':
      return 'enter'
    case 'escape':
      return 'esc'
    case 'up':
      return '↑'
    case 'down':
      return '↓'
    case 'left':
      return '←'
    case 'right':
      return '→'
    default:
      return formatChord(keys)
  }
}

/** Count how many rows `keyboardHintsBar` occupies at `width` so narrow terminals never overflow. */
function wrappedHintRows(hints: readonly Hint[], width: number): number {
  if (hints.length === 0) return 0
  const prefixWidth = 'Keyboard: '.length
  const indentWidth = 2
  const sep = 2 // agy separates hints with two spaces ("  ")
  let rows = 1
  let used = prefixWidth
  let onLine = 0
  for (const hint of hints) {
    const entry = Math.min(width, `${formatKeyboardHintKey(hint.keys)} ${hint.action}`.length)
    const gap = onLine > 0 ? sep : 0
    if (onLine > 0 && used + gap + entry > width) {
      rows++
      used = indentWidth + entry
      onLine = 1
    } else {
      used += gap + entry
      onLine++
    }
  }
  return rows
}

/** Pinned header rows: `Task Details` title + optional capped warning. */
function outputHeaderHeight(state: BackgroundOutputState): number {
  return 1 + backgroundOutputWarnings(state).length
}

export interface BackgroundOutputViewport {
  /** Every wrapped body row (metadata, divider, output). */
  body: string[]
  /** Rows the body viewport can show at once. */
  height: number
  /** First visible body row. */
  start: number
  /** One past the last visible body row. */
  end: number
  /** True while the view is pinned to the tail. */
  following: boolean
}

/**
 * Body window for the Task Details overlay.
 *
 * `scrollOffset` is the first visible body row; undefined follows the tail
 * (which equals index 0 whenever the entire view fits). The window is always
 * `height` rows when the body is that long, so scrolling never resizes the
 * overlay or shifts the composer/footer underneath.
 */
export function backgroundOutputViewport(
  state: BackgroundOutputState,
  columns: number,
  rows: number,
): BackgroundOutputViewport {
  const width = Number.isFinite(columns) ? Math.max(1, Math.floor(columns)) : 80
  const body = backgroundOutputRows(state, width)
  const footerLines = 2 + wrappedHintRows(state.hints, width) // position + blank + Keyboard: bar
  const height = Math.max(1, backgroundOutputBudget(rows) - outputHeaderHeight(state) - footerLines)
  const maxStart = Math.max(0, body.length - height)
  const offset = state.scrollOffset
  const following = offset === undefined || offset >= maxStart
  const start = following ? maxStart : Math.max(0, offset)
  return { body, height, start, end: Math.min(body.length, start + height), following }
}

export type OutputScrollKey = 'up' | 'down' | 'page-up' | 'page-down' | 'home' | 'end' | 'command'

/**
 * The scroll offset after one navigation key, or undefined to follow the tail.
 */
export function scrollBackgroundOutput(
  viewport: BackgroundOutputViewport,
  key: OutputScrollKey,
): number | undefined {
  const maxStart = Math.max(0, viewport.body.length - viewport.height)
  if (maxStart === 0) return undefined
  const page = Math.max(1, viewport.height - 1)
  let next: number
  switch (key) {
    case 'home':
    case 'command':
      next = 0
      break
    case 'end':
      return undefined
    case 'up':
      next = viewport.start - 1
      break
    case 'down':
      next = viewport.start + 1
      break
    case 'page-up':
      next = viewport.start - page
      break
    case 'page-down':
      next = viewport.start + page
      break
  }
  const clamped = Math.max(0, Math.min(maxStart, next))
  return clamped >= maxStart ? undefined : clamped
}

/**
 * One line describing where the window sits. Always present (possibly empty)
 * so the overlay keeps a constant height whether or not the view is paused.
 */
export function formatOutputPosition(viewport: BackgroundOutputViewport): string {
  const total = viewport.body.length
  if (!viewport.following) {
    return `Paused · (${viewport.start + 1}–${viewport.end} of ${total} lines) · ↓ or End to follow latest`
  }
  if (viewport.start > 0) {
    return `Following latest · (${viewport.start + 1}–${viewport.end} of ${total} lines) · ↑ to scroll back`
  }
  return ''
}

/** Replace status and tail while preserving the open Task Details view. */
export function refreshBackgroundOutputState(
  state: BackgroundOutputState,
  process: BackgroundProcess,
  output: string,
  nowMs = Date.now(),
): BackgroundOutputState {
  const next = createBackgroundOutputState(process, output, state.returnToPrompt, nowMs)
  // Freeze the captured body while reading older output. A moving file tail
  // must not move the user's reading position (even when lines repeat).
  if (state.scrollOffset !== undefined) return { ...next, body: state.body, scrollOffset: state.scrollOffset }
  return next
}
