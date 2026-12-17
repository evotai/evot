/**
 * Background task panel: an interactive list of background terminals.
 *
 * Replaces the old line dump. Rows are selectable, a task can be stopped
 * in place, and its captured output can be pulled into the transcript — so
 * managing background work never requires typing a task id.
 *
 * Everything here is pure so the whole interaction is testable without a
 * terminal: the controller in `background-terminals.ts` owns the side effects.
 */

import { wrapTextWithAnsi } from '../../../ui/wrap.js'
import stripAnsi from 'strip-ansi'
import type { KeyEvent } from '../../../ui/keys.js'
import type { BackgroundProcess } from '../../../native/index.js'
import type { Hint } from '../../../ui/key-hints.js'
import type { SelectorItem, SelectorState } from '../../../ui/selector.js'
import { createAppSelectorState } from '../../../ui/selector-identity.js'
import { clipDisplayText, formatElapsed } from '../../../ui/format.js'
import { shortTaskId, taskCommandLabel, taskDirectory, taskTitle } from '../../../render/task-label.js'
import type { UIToolCall } from '../../../render/message-types.js'

export function backgroundChipLabel(count:number) { return `${count} background ${count === 1 ? 'shell' : 'shells'} running` }
export const BACKGROUND_PANEL_TITLE = 'Tasks'

/** Maximum settled tasks kept visible in the Recent section of `/tasks`. */
export const MAX_RECENT_PANEL_TASKS = 10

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
 * Whether ↓ should open the panel instead of doing nothing.
 *
 * ↓ keeps every meaning it already had: the caller only consults this once
 * cursor movement and history navigation have both declined the key. The
 * remaining cases are gated on an empty composer, so ↓ never diverts attention
 * mid-sentence, and on live work, so the key does something only while the
 * prompt is actually advertising it.
 */
export function shouldDownOpenPanel(input: { editorEmpty: boolean; running: number }): boolean {
  return input.editorEmpty && input.running > 0
}

/** Statuses that are still doing work. */
export function isLiveStatus(status: BackgroundProcess['status']): boolean {
  return status === 'running' || status === 'running_foreground'
}

/**
 * Compact elapsed clock. Seconds below a minute, then `1m 3s` — a background
 * task often runs for minutes, where `94.0s` stops being readable.
 *
 * Defined in `render/format.ts` so the task tool cards spell a runtime exactly
 * the same way this panel does; re-exported here because the panel is where
 * callers expect to find it.
 */
export { formatElapsed }

/** Collapse whitespace so multi-line scripts stay readable on one line. */
export function formatCommandLabel(command: string, maxChars = 96): string {
  const collapsed = sanitizeTerminalOutput(command).replace(/\s+/g, ' ').trim()
  return clipDisplayText(collapsed || '(empty)', maxChars)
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

/** Parenthesised status shown after a row's command. */
export function formatStatusDetail(process: BackgroundProcess): string {
  const elapsed = formatElapsed(process.elapsed_ms)
  if (process.kind === 'timer') {
    switch (process.status) {
      case 'running':
      case 'running_foreground': {
        const remaining = timerRemaining(process)
        return remaining > 0 ? `running · ${formatElapsed(remaining)}` : `running · ${elapsed}`
      }
      case 'completed':
        return `fired · ${elapsed}`
      case 'failed':
        return `failed · ${elapsed}`
      case 'timed_out':
        return `timed out · ${elapsed}`
      case 'killed':
        return process.stopped_by_user
          ? `cancelled by user · ${elapsed}`
          : `cancelled · ${elapsed}`
    }
  }
  if (process.kind === 'cron') {
    const nextIn = process.next_fire_at_ms ? Math.max(0, process.next_fire_at_ms - Date.now()) : 0
    switch (process.status) {
      case 'running':
      case 'running_foreground': {
        const role = process.is_daemon ? 'daemon' : 'running'
        return nextIn > 0 ? `${role} · next ${formatElapsed(nextIn)}` : `${role} · ${elapsed}`
      }
      case 'completed':
        return `completed · ${elapsed}`
      case 'failed':
        return `failed · ${elapsed}`
      case 'timed_out':
        return `timed out · ${elapsed}`
      case 'killed':
        return process.stopped_by_user
          ? `cancelled by user · ${elapsed}`
          : `cancelled · ${elapsed}`
    }
  }
  const exit = process.exit_code === null ? '' : `exit ${process.exit_code} · `
  switch (process.status) {
    case 'running':
    case 'running_foreground':
      if (process.waiting_for_input) return `waiting for input · ${elapsed}`
      if (process.is_daemon) return `daemon · ${elapsed}`
      return `running · ${elapsed}`
    case 'completed':
      return `${exit}${elapsed}`
    case 'failed':
      return `failed · ${exit}${elapsed}`
    case 'timed_out':
      return `timed out · ${exit}${elapsed}`
    case 'killed':
      // "cancelled" when the user asked for it, matching the task tool cards:
      // the same task must not read as `stopped` here and `cancelled by user`
      // there.
      return process.stopped_by_user
        ? `cancelled by user · ${elapsed}`
        : `stopped · ${elapsed}`
  }
}

/** Body text when no live or recent tasks exist in the session. */
export const PANEL_EMPTY_MESSAGE = 'No background tasks'

/** Sort tasks newest-started first (falling back to shortest elapsed). */
function comparePanelTasks(a: BackgroundProcess, b: BackgroundProcess): number {
  const aStart = a.started_at_ms ?? 0
  const bStart = b.started_at_ms ?? 0
  if (aStart !== bStart) return bStart - aStart
  if (a.elapsed_ms !== b.elapsed_ms) return a.elapsed_ms - b.elapsed_ms
  return a.task_id.localeCompare(b.task_id)
}

/**
 * Count line under the title: running and recent task tallies.
 *
 * An empty list has no subtitle: the body already says there is nothing to show,
 * and repeating it two rows apart reads like two different statements.
 */
export function formatPanelSubtitle(processes: BackgroundProcess[]): string | undefined {
  const live = processes.filter(process => isLiveStatus(process.status)).length
  const recent = Math.min(MAX_RECENT_PANEL_TASKS, processes.filter(process => !isLiveStatus(process.status)).length)
  if (live === 0 && recent === 0) return undefined
  if (live > 0 && recent > 0) return `${live} running · ${recent} recent`
  if (live > 0) return `${live} running`
  return `${recent} recent`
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

function panelCommandDetail(process: BackgroundProcess): string | undefined {
  if (process.kind === 'timer' || process.kind === 'cron') return undefined
  const dir = taskDirectory(process.command, process.cwd)
  const where = dir ? `in ${dir}` : ''
  if (!process.description?.trim()) return where || undefined
  const command = sanitizeTerminalOutput(taskCommandLabel(process.command))
  return [command, where].filter(Boolean).join('  ')
}

/** Status column: never truncated, so the runtime survives a narrow terminal. */
function panelStatus(process: BackgroundProcess, awaited: boolean): SelectorItem['status'] {
  const text = formatStatusDetail(process)
  return awaited ? { text: `${text}  ${WAITING_MARK}`, tone: 'active' } : { text, tone: 'muted' }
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
): SelectorItem {
  const live = isLiveStatus(process.status)
  const clock = formatTaskClock(process.started_at_ms)
  const prefix = clock ? `${clock} ` : ''
  const mark = live ? '' : `${STATUS_MARK[process.status]} `
  return {
    label: clipDisplayText(`${mark}${prefix}${sanitizeTerminalOutput(taskTitle(process))}`, 96),
    detail: panelCommandDetail(process),
    status: panelStatus(process, live && awaited.includes(process.task_id)),
    id: process.task_id,
    hints: backgroundPanelHints({ id: process.task_id, live, kind: process.kind ?? 'shell' }, liveCount),
    // The full command and id stay searchable even though the row is truncated.
    searchText: `${process.description ?? ''} ${process.command} ${process.timer_prompt ?? ''} ${process.task_id}`,
  }
}

/** Full `/tasks` listing: running tasks first (newest first), then recent settled tasks. */
export function formatPanelItems(processes: BackgroundProcess[], awaited: readonly string[] = []): SelectorItem[] {
  const live = processes.filter(process => isLiveStatus(process.status)).slice().sort(comparePanelTasks)
  const recent = processes
    .filter(process => !isLiveStatus(process.status))
    .slice()
    .sort(comparePanelTasks)
    .slice(0, MAX_RECENT_PANEL_TASKS)
  const items: SelectorItem[] = []
  if (live.length > 0 && recent.length > 0) {
    items.push({ label: 'Running', focusable: false, header: true, headerCount: live.length })
  }
  for (const process of live) items.push(buildPanelRowItem(process, awaited, live.length))
  if (recent.length > 0) {
    items.push({ label: 'Recent', focusable: false, header: true, headerCount: recent.length })
    for (const process of recent) items.push(buildPanelRowItem(process, awaited, live.length))
  }
  return items
}

/** Open the panel over the current task list. */
export function createBackgroundPanelState(
  processes: BackgroundProcess[],
  awaited: readonly string[] = [],
): SelectorState {
  const items = formatPanelItems(processes, awaited)
  const base = createAppSelectorState('background', BACKGROUND_PANEL_TITLE, items)
  return {
    ...base,
    focusIndex: nearestFocusable(items, 0),
    presentation: 'background-list',
    subtitle: formatPanelSubtitle(processes),
    noFilter: true,
    emptyMessage: PANEL_EMPTY_MESSAGE,
    // Fallback for an empty list, where no row can carry hints.
    hints: backgroundPanelHints(null, 0),
  }
}

/**
 * Refresh an open panel in place.
 *
 * Preserve a surviving task's focus by id; when it finishes, focus the nearest
 * remaining live row.
 */
export function refreshBackgroundPanelState(
  state: SelectorState,
  processes: BackgroundProcess[],
  awaited: readonly string[] = [],
): SelectorState {
  const focusedId = state.items[state.focusIndex]?.id
  const items = formatPanelItems(processes, awaited)
  const next: SelectorState = {
    ...state,
    items,
    allItems: items,
    subtitle: formatPanelSubtitle(processes),
    scrollOffset: Math.min(state.scrollOffset, Math.max(0, items.length - 1)),
  }
  const focusIndex = focusedId ? items.findIndex(item => item.id === focusedId) : -1
  if (focusIndex >= 0) return { ...next, focusIndex }
  // The focused task disappeared. Clamp onto the nearest surviving row, skipping
  // group headings: they are not focusable, and landing on one would leave the
  // panel with no actionable selection.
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

export type BackgroundPanelAction =
  | { kind: 'view'; taskId: string }
  | { kind: 'run-now'; taskId: string }
  | { kind: 'stop'; taskId: string }
  | { kind: 'stop-all' }
  | { kind: 'close' }
  | { kind: 'none' }

/**
 * Map a keypress inside the panel onto an action.
 *
 * `enter` views output, `r` runs a live schedule now, `x` stops the focused
 * task, `X` stops every task, and `esc` closes. Stopping an already-finished
 * task is a no-op rather than an error: its process is gone, so there is
 * nothing to signal.
 *
 * The panel deliberately has no type-to-filter: a session holds at most a
 * handful of shells, and reserving bare letters for actions keeps `r`/`x` free
 * for direct actions instead of hiding them behind a modifier.
 */
export function decideBackgroundPanelAction(
  event: KeyEvent,
  focused: { id: string; live: boolean; kind?: 'shell' | 'timer' | 'cron' } | null,
): BackgroundPanelAction {
  if (event.type === 'escape') return { kind: 'close' }
  if (event.type === 'enter') {
    return focused ? { kind: 'view', taskId: focused.id } : { kind: 'none' }
  }
  // Shift+X arrives as `shift-char` under the kitty protocol (already
  // lowercased) and as a bare uppercase `char` on legacy terminals. Both mean
  // stop-all, so both are accepted.
  if (event.type === 'shift-char' && event.char.toLowerCase() === 'x') return { kind: 'stop-all' }
  if (event.type === 'char' && event.char === 'X') return { kind: 'stop-all' }
  if (event.type === 'char' && event.char === 'r') {
    if (!focused || !focused.live || (focused.kind !== 'timer' && focused.kind !== 'cron')) return { kind: 'none' }
    return { kind: 'run-now', taskId: focused.id }
  }
  if (event.type === 'char' && event.char === 'x') {
    if (!focused || !focused.live) return { kind: 'none' }
    return { kind: 'stop', taskId: focused.id }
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

export function backgroundPanelHints(
  focused: { id: string; live: boolean; kind?: 'shell' | 'timer' | 'cron' } | null,
  runningCount: number,
): Hint[] {
  const isSchedule = focused?.kind === 'timer' || focused?.kind === 'cron'
  return [
    ...(focused ? [{ keys: ['up', 'down'], action: 'select' } satisfies Hint] : []),
    ...(focused ? [{ keys: 'enter', action: isSchedule ? 'view details' : 'view output' } satisfies Hint] : []),
    ...(focused?.live && isSchedule ? [{ keys: 'r', action: 'run now' } satisfies Hint] : []),
    ...(focused?.live ? [{ keys: 'x', action: isSchedule ? 'cancel' : 'stop' } satisfies Hint] : []),
    ...(runningCount > 1 ? [{ keys: 'X', action: 'stop all' } satisfies Hint] : []),
    { keys: 'escape', action: 'close' },
  ]
}

/** Output lines shown in the live tail view. */
export const OUTPUT_TAIL_LINES = 200

/** The dedicated, full-width live detail/output view of one task, timer, or cron. */
export interface BackgroundOutputState {
  taskId: string
  kind: 'shell' | 'timer' | 'cron'
  status: BackgroundProcess['status']
  /** Status row text after the mark: `running · 3s`. */
  statusDetail: string
  /** Structured metadata rows pinned above the body (Type/Started/Output/Cancel on). */
  metaLines: string[]
  /** Pinned notices (output path, capped file, hidden lines). */
  notices: string[]
  /** `Command` + `Output` (for shells) or `Wakeup prompt` (for timers); frozen while scrolled back. */
  body: string[]
  hints: Hint[]
  /** Opened straight from the prompt/strip, so leaving closes instead of returning to `/tasks`. */
  returnToPrompt: boolean
  /** First visible body row; undefined follows the tail. */
  scrollOffset?: number
}

function describeTimerCondition(condition: string | null | undefined): string {
  if (!condition || condition === 'never') return 'never (always fires unless cancelled)'
  if (condition === 'any') return 'any background task completion'
  return `task ${shortTaskId(condition)} completion`
}

/** Build the dedicated, full-width detail/output view for one task or timer. */
export function createBackgroundOutputState(
  process: BackgroundProcess,
  output: string,
  returnToPrompt = false,
): BackgroundOutputState {
  const kind: 'shell' | 'timer' | 'cron' = process.kind === 'timer'
    ? 'timer'
    : process.kind === 'cron'
      ? 'cron'
      : 'shell'
  if (kind === 'timer') {
    const started = formatTaskTimestamp(process.started_at_ms)
    const firesAt = process.started_at_ms && process.timer_duration_ms
      ? formatTaskClock(process.started_at_ms + process.timer_duration_ms).replace(/^\[|\]$/g, '')
      : ''
    const remaining = timerRemaining(process)
    const statusDetail = isLiveStatus(process.status) && remaining > 0
      ? `running · ${formatElapsed(remaining)} remaining`
      : formatStatusDetail(process)
    const metaLines: string[] = [
      ...(started ? [`Started:    ${started}${firesAt && isLiveStatus(process.status) ? ` (fires at ${firesAt})` : ''}`] : []),
      `Cancel on:  ${describeTimerCondition(process.timer_condition)}`,
    ]
    const promptLines = sanitizeTerminalOutput(process.timer_prompt ?? '(no prompt)').split('\n')
    return {
      taskId: process.task_id,
      kind,
      status: process.status,
      statusDetail,
      metaLines,
      notices: [],
      body: ['Wakeup prompt', ...promptLines],
      hints: backgroundOutputHints(process, returnToPrompt),
      returnToPrompt,
    }
  }
  if (kind === 'cron') {
    const started = formatTaskTimestamp(process.started_at_ms)
    const nextAt = process.next_fire_at_ms
      ? formatTaskClock(process.next_fire_at_ms).replace(/^\[|\]$/g, '')
      : ''
    const iters = process.cron_iterations ?? 0
    const iterText = process.cron_max_iterations ? `${iters}/${process.cron_max_iterations}` : `${iters}`
    const metaLines: string[] = [
      ...(process.cron_expression ? [`Schedule:   ${process.cron_expression} (${process.is_daemon ? 'daemon' : 'active'})`] : []),
      ...(started ? [`Started:    ${started}${nextAt && isLiveStatus(process.status) ? ` (next at ${nextAt})` : ''}`] : []),
      `Iterations: ${iterText}`,
    ]
    const promptLines = sanitizeTerminalOutput(process.timer_prompt ?? '(no prompt)').split('\n')
    return {
      taskId: process.task_id,
      kind,
      status: process.status,
      statusDetail: formatStatusDetail(process),
      metaLines,
      notices: [],
      body: ['Wakeup prompt', ...promptLines],
      hints: backgroundOutputHints(process, returnToPrompt),
      returnToPrompt,
    }
  }

  const started = formatTaskTimestamp(process.started_at_ms)
  const originLabel = process.origin === 'user' ? 'User' : 'Agent'
  const quietNote = isLiveStatus(process.status) && (process.quiet_for_ms ?? 0) >= QUIET_NOTICE_MS
    ? ` (quiet ${formatElapsed(process.quiet_for_ms ?? 0)})`
    : ''
  // Pin one compact metadata row when a launch timestamp or user origin is present
  // so short terminals keep their full body budget while real sessions show Type + Started.
  const metaLines: string[] = started
    ? [`Type: ${originLabel} · Started ${started}`]
    : process.origin === 'user'
      ? ['Type: User']
      : []
  return {
    taskId: process.task_id,
    kind,
    status: process.status,
    statusDetail: `${formatStatusDetail(process)}${quietNote}`,
    metaLines,
    ...liveOutputParts(process, sanitizeTerminalOutput(output)),
    hints: backgroundOutputHints(process, returnToPrompt),
    returnToPrompt,
  }
}

/** Hints describe only actions available on this task. */
export function backgroundOutputHints(process: BackgroundProcess, returnToPrompt = false): Hint[] {
  const isSchedule = process.kind === 'timer' || process.kind === 'cron'
  return [
    ...(!isSchedule ? [
      { keys: ['up', 'down'], action: 'scroll' } satisfies Hint,
      { keys: ['pgup', 'pgdn'], action: 'page' } satisfies Hint,
      { keys: ['home', 'end'], action: 'top/end' } satisfies Hint,
    ] : []),
    ...(isLiveStatus(process.status) && isSchedule
      ? [{ keys: 'r', action: 'run now' } satisfies Hint]
      : []),
    ...(isLiveStatus(process.status)
      ? [{ keys: 'x', action: process.kind === 'cron' ? 'cancel cron' : process.kind === 'timer' ? 'cancel timer' : 'stop' } satisfies Hint]
      : []),
    { keys: 'escape', action: returnToPrompt ? 'close' : 'back' },
  ]
}

/** Strip terminal control sequences before command output enters the renderer. */
export function sanitizeTerminalOutput(output: string): string {
  return stripAnsi(output)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
}

function liveOutputParts(process: BackgroundProcess, output: string): Pick<BackgroundOutputState, 'notices' | 'body'> {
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
    body: [
      'Command',
      ...sanitizeTerminalOutput(process.command).split('\n'),
      '',
      'Output',
      ...(visible.length === 0 ? [NO_OUTPUT_YET] : visible),
    ],
  }
}

export const NO_OUTPUT_YET = '(no output yet)'
export const OUTPUT_CAPPED_NOTICE = '  ⚠ output file was capped; earlier output was dropped'

/** The status mark of a task, as its rows show it. */
export function backgroundStatusMark(status: BackgroundProcess['status']): string {
  return STATUS_MARK[status]
}

/** Pinned metadata, a blank separator, then the body, as plain text. */
export function formatLiveOutputView(state: BackgroundOutputState): string[] {
  return [`  ${STATUS_MARK[state.status]} · ${state.statusDetail}`, ...state.notices, '', ...state.body]
}

export function backgroundOutputRows(state: BackgroundOutputState, columns: number): string[] {
  const width = Number.isFinite(columns) ? Math.max(1, Math.floor(columns)) : 80
  return state.body.flatMap(entry => wrapTextWithAnsi(entry, Math.max(1, width - 2)))
}

/** The capped-file warning, the one notice pinned in the TUI header. */
export function backgroundOutputWarnings(state: BackgroundOutputState): string[] {
  return state.notices.filter(text => text === OUTPUT_CAPPED_NOTICE)
}

/**
 * Rows the output overlay may occupy in total, excluding the outer renderer's
 * leading blank and two borders. Capped so a tall terminal does not turn the
 * overlay into a second screen; floored so short terminals still show activity.
 */
export function backgroundOutputBudget(rows: number): number {
  return Math.max(4, Math.min(24, Math.floor(rows) - 4))
}

/** Rows below the body: the position line and the key hints. */
const OUTPUT_FOOTER_LINES = 2

/** Header rows: title, status, structured metadata, plus one per warning. */
function outputHeaderHeight(state: BackgroundOutputState): number {
  return 2 + state.metaLines.length + backgroundOutputWarnings(state).length
}

export interface BackgroundOutputViewport {
  /** Every wrapped body row (command, output, markers). */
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
 * Body window for the output overlay.
 *
 * `scrollOffset` is the first visible body row; undefined follows
 * the tail. The window is always `height` rows when the body is that long, and
 * the whole body otherwise, so scrolling never changes the overlay's height:
 * the composer and footer below it stay exactly where they are.
 */
export function backgroundOutputViewport(
  state: BackgroundOutputState,
  columns: number,
  rows: number,
): BackgroundOutputViewport {
  const body = backgroundOutputRows(state, columns)
  const height = Math.max(1, backgroundOutputBudget(rows) - outputHeaderHeight(state) - OUTPUT_FOOTER_LINES)
  const maxStart = Math.max(0, body.length - height)
  const offset = state.scrollOffset
  const following = offset === undefined || offset >= maxStart
  const start = following ? maxStart : Math.max(0, offset)
  return { body, height, start, end: Math.min(body.length, start + height), following }
}

export type OutputScrollKey = 'up' | 'down' | 'page-up' | 'page-down' | 'home' | 'end' | 'command'

/**
 * The scroll offset after one navigation key, or undefined to follow the tail.
 *
 * Scrolling is clamped to the body: a body that already fits cannot be scrolled
 * at all, so ↑ on a short output is inert rather than pausing an empty window.
 * Reaching the bottom by any route resumes following, so the tail picks up
 * again without a dedicated key.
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

/** Replace status and tail while preserving the open output view. */
export function refreshBackgroundOutputState(
  state: BackgroundOutputState,
  process: BackgroundProcess,
  output: string,
): BackgroundOutputState {
  const next = createBackgroundOutputState(process, output, state.returnToPrompt)
  // Freeze the captured body while reading older output. A moving file tail
  // must not move the user's reading position (even when lines repeat).
  if (state.scrollOffset !== undefined) return { ...next, body: state.body, scrollOffset: state.scrollOffset }
  return next
}

const STATUS_MARK: Record<BackgroundProcess['status'], string> = {
  running_foreground: '●',
  running: '●',
  completed: '✓',
  failed: '✗',
  timed_out: '✗',
  killed: '■',
}
