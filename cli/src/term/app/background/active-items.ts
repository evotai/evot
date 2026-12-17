/**
 * Pure state, sorting, windowing, and keyboard logic for the inline active
 * items strip rendered directly beneath the composer (agy `ActiveItemsModel`
 * parity).
 */

import type { BackgroundProcess } from '../../../native/contracts/results.js'
import type { KeyEvent } from '../../../ui/keys.js'
import { formatElapsed } from '../../../ui/format.js'
import { taskTitle } from '../../../render/task-label.js'
import { QUIET_NOTICE_MS, sanitizeTerminalOutput } from './background-panel.js'

export type ActiveItemKind = 'shell' | 'timer' | 'cron'

export interface ActiveItem {
  readonly id: string
  readonly kind: ActiveItemKind
  readonly startedAtMs: number
  readonly label: string
  readonly statusText: string
  readonly tone: 'active' | 'warn' | 'muted'
  /** Remaining ms behind `statusText` for live timers/crons; drives phase-locked ticks. */
  readonly countdownRemainingMs?: number
  readonly process: BackgroundProcess
}

export interface ActiveItemsNavState {
  readonly focused: boolean
  readonly selectedId: string | null
  readonly scrollOffset: number
}

export function createActiveItemsNavState(): ActiveItemsNavState {
  return { focused: false, selectedId: null, scrollOffset: 0 }
}

/**
 * Visible row cap matching agy's `clamp(terminalHeight / 10, 1, 5)`.
 * Never steals more than 5 rows from the transcript, and shrinks to 1 on very
 * short panes.
 */
export function activeItemsVisibleCount(rows: number): number {
  const safeRows = Number.isFinite(rows) && rows > 0 ? Math.floor(rows) : 24
  return Math.max(1, Math.min(5, Math.floor(safeRows / 10)))
}

/** Remaining milliseconds on a running timer, clamped to 0. */
export function timerRemainingMs(process: BackgroundProcess, driftMs = 0, nowMs = Date.now()): number {
  if (typeof process.next_fire_at_ms === 'number' && Number.isFinite(process.next_fire_at_ms) && process.next_fire_at_ms > 0) {
    return Math.max(0, process.next_fire_at_ms - nowMs)
  }
  const total = process.timer_duration_ms ?? 0
  if (total <= 0) return 0
  const elapsed = Math.max(0, process.elapsed_ms + Math.max(0, driftMs))
  return Math.max(0, total - elapsed)
}

/** Remaining milliseconds until a running cron's next fire, or null if unknown. */
export function cronRemainingMs(process: BackgroundProcess, nowMs = Date.now()): number | null {
  if (typeof process.next_fire_at_ms === 'number' && Number.isFinite(process.next_fire_at_ms) && process.next_fire_at_ms > 0) {
    return Math.max(0, process.next_fire_at_ms - nowMs)
  }
  return null
}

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

/** Safety margin past a countdown boundary so timer jitter never wakes 1ms early. */
export const COUNTDOWN_TICK_PADDING_MS = 16

/**
 * Milliseconds until `formatCountdown(remainingMs)` next changes text, or null
 * once at or below 0 (`firing…`).
 *
 * Wakes slightly past the exact boundary of `next_fire_at_ms` (1s cadence at or
 * below 1h; minute cadence above 1h where seconds are omitted), so each visible
 * tick stays phase-locked at a steady 1.000s with zero drift or skipped seconds.
 */
export function nextCountdownTickMs(remainingMs: number): number | null {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return null
  const totalSecs = Math.ceil(remainingMs / 1000)
  const nextThresholdMs = totalSecs <= 3600
    ? (totalSecs - 1) * 1000
    : (Math.floor(totalSecs / 60) * 60 - 1) * 1000
  return Math.max(1, Math.ceil(remainingMs - nextThresholdMs)) + COUNTDOWN_TICK_PADDING_MS
}

/**
 * Earliest wakeup delay for visible schedule countdowns in the active items
 * strip, or null when no visible item displays a live countdown.
 */
export function nextActiveItemsCountdownDelay(
  items: readonly ActiveItem[],
  nav: ActiveItemsNavState,
  rows: number,
): number | null {
  const { start, end } = activeItemsWindow(items, nav, rows)
  let best: number | null = null
  for (let i = start; i < end; i++) {
    const remainingMs = items[i]?.countdownRemainingMs
    if (remainingMs === undefined) continue
    const delay = nextCountdownTickMs(remainingMs)
    if (delay !== null && (best === null || delay < best)) best = delay
  }
  return best
}

/**
 * Sort comparator: newest-started item first so newly spawned commands or
 * timers immediately appear at the top of the strip.
 */
export function compareTasksNewestFirst(a: BackgroundProcess, b: BackgroundProcess): number {
  const aStart = a.started_at_ms ?? 0
  const bStart = b.started_at_ms ?? 0
  if (aStart !== bStart) return bStart - aStart
  // Legacy mocks without `started_at_ms`: smaller elapsed time means newer.
  if (a.elapsed_ms !== b.elapsed_ms) return a.elapsed_ms - b.elapsed_ms
  return a.task_id.localeCompare(b.task_id)
}

/**
 * Project live detached background processes and running timers into the
 * inline strip. Foreground shells stay on their running tool card so they are
 * not double-counted.
 */
export function buildActiveItems(
  processes: readonly BackgroundProcess[],
  awaitedIds: readonly string[] = [],
  driftMs = 0,
  nowMs = Date.now(),
): ActiveItem[] {
  const live = processes
    .filter(process => process.status === 'running')
    .slice()
    .sort(compareTasksNewestFirst)

  return live.map((process): ActiveItem => {
    const kind: ActiveItemKind = process.kind === 'timer'
      ? 'timer'
      : process.kind === 'cron'
        ? 'cron'
        : 'shell'
    const rawCommand = sanitizeTerminalOutput(process.command).replace(/\s+/g, ' ').trim()
    const rawPrompt = process.timer_prompt
      ? sanitizeTerminalOutput(process.timer_prompt).replace(/\s+/g, ' ').trim()
      : ''
    const label = kind === 'timer'
      ? (rawCommand || 'timer')
      : kind === 'cron'
        ? (rawPrompt ? `${rawCommand || 'cron'} · ${rawPrompt}` : (rawCommand || 'cron'))
        : (rawCommand || sanitizeTerminalOutput(taskTitle(process)))
    const startedAtMs = process.started_at_ms ?? 0

    if (kind === 'timer') {
      const hasDuration = (process.timer_duration_ms ?? 0) > 0 || (process.next_fire_at_ms ?? 0) > 0
      const rem = timerRemainingMs(process, driftMs, nowMs)
      const statusText = !hasDuration
        ? 'running'
        : rem > 0
          ? `in ${formatCountdown(rem)}`
          : 'firing…'
      return {
        id: process.task_id,
        kind,
        startedAtMs,
        label,
        statusText,
        tone: 'active',
        ...(hasDuration && rem > 0 ? { countdownRemainingMs: rem } : {}),
        process,
      }
    }
    if (kind === 'cron') {
      const nextMs = cronRemainingMs(process, nowMs)
      const prefix = process.is_daemon ? 'daemon · ' : ''
      const statusText = nextMs === null
        ? (process.is_daemon ? 'daemon' : 'running')
        : nextMs > 0
          ? `${prefix}next in ${formatCountdown(nextMs)}`
          : `${prefix}firing…`
      return {
        id: process.task_id,
        kind,
        startedAtMs,
        label,
        statusText,
        tone: 'active',
        ...(nextMs !== null && nextMs > 0 ? { countdownRemainingMs: nextMs } : {}),
        process,
      }
    }

    if (process.waiting_for_input) {
      return {
        id: process.task_id,
        kind,
        startedAtMs,
        label,
        statusText: 'waiting for input',
        tone: 'warn',
        process,
      }
    }

    if (process.is_daemon) {
      return {
        id: process.task_id,
        kind,
        startedAtMs,
        label,
        statusText: 'daemon',
        tone: 'active',
        process,
      }
    }

    const quietMs = (process.quiet_for_ms ?? 0) > 0 ? (process.quiet_for_ms ?? 0) + Math.max(0, driftMs) : 0
    const quietSuffix = quietMs >= QUIET_NOTICE_MS ? ` · quiet ${formatElapsed(quietMs)}` : ''
    return {
      id: process.task_id,
      kind,
      startedAtMs,
      label,
      statusText: `running${quietSuffix}`,
      tone: quietSuffix && !awaitedIds.includes(process.task_id) ? 'warn' : 'active',
      process,
    }
  })
}

export interface ActiveItemsWindow {
  readonly start: number
  readonly end: number
  readonly aboveCount: number
  readonly belowCount: number
  readonly selectedIndex: number
  readonly visibleLimit: number
}

/**
 * Reconcile navigation state whenever items are added, reordered, or finish.
 * Anchors selection by `selectedId` so insertions at the top never jump focus
 * away from the item the user is inspecting.
 */
export function reconcileActiveItemsNav(
  nav: ActiveItemsNavState,
  items: readonly ActiveItem[],
  rows: number,
): ActiveItemsNavState {
  if (items.length === 0) {
    return nav.focused || nav.selectedId !== null || nav.scrollOffset !== 0
      ? createActiveItemsNavState()
      : nav
  }
  const visible = activeItemsVisibleCount(rows)
  let selectedIndex = nav.selectedId ? items.findIndex(item => item.id === nav.selectedId) : -1
  if (selectedIndex < 0) {
    selectedIndex = Math.min(Math.max(0, nav.scrollOffset), items.length - 1)
  }
  const selectedId = items[selectedIndex]!.id
  const scrollOffset = adjustActiveItemsScroll(nav.scrollOffset, selectedIndex, items.length, visible)
  if (nav.selectedId === selectedId && nav.scrollOffset === scrollOffset) return nav
  return { focused: nav.focused, selectedId, scrollOffset }
}

function adjustActiveItemsScroll(
  currentOffset: number,
  selectedIndex: number,
  total: number,
  visible: number,
): number {
  const maxStart = Math.max(0, total - visible)
  let offset = Math.max(0, Math.min(currentOffset, maxStart))
  if (selectedIndex < offset) offset = selectedIndex
  else if (selectedIndex >= offset + visible) offset = selectedIndex - visible + 1
  return Math.max(0, Math.min(offset, maxStart))
}

export function activeItemsWindow(
  items: readonly ActiveItem[],
  nav: ActiveItemsNavState,
  rows: number,
): ActiveItemsWindow {
  const visibleLimit = activeItemsVisibleCount(rows)
  if (items.length === 0) {
    return { start: 0, end: 0, aboveCount: 0, belowCount: 0, selectedIndex: -1, visibleLimit }
  }
  const reconciled = reconcileActiveItemsNav(nav, items, rows)
  const selectedIndex = reconciled.selectedId
    ? Math.max(0, items.findIndex(item => item.id === reconciled.selectedId))
    : 0
  const start = reconciled.focused ? reconciled.scrollOffset : 0
  const end = Math.min(items.length, start + visibleLimit)
  return {
    start,
    end,
    aboveCount: start,
    belowCount: Math.max(0, items.length - end),
    selectedIndex,
    visibleLimit,
  }
}

export function focusActiveItems(items: readonly ActiveItem[], rows: number): ActiveItemsNavState {
  if (items.length === 0) return createActiveItemsNavState()
  return reconcileActiveItemsNav({ focused: true, selectedId: items[0]!.id, scrollOffset: 0 }, items, rows)
}

export function blurActiveItems(nav: ActiveItemsNavState): ActiveItemsNavState {
  if (!nav.focused) return nav
  return { ...nav, focused: false }
}

export type ActiveItemsKeyAction =
  | { kind: 'move'; nav: ActiveItemsNavState }
  | { kind: 'blur'; nav: ActiveItemsNavState }
  | { kind: 'view'; taskId: string }
  | { kind: 'run-now'; taskId: string }
  | { kind: 'stop'; taskId: string }
  | { kind: 'stop-all' }
  | { kind: 'none' }

/** Map a keypress while the inline active items strip owns keyboard focus. */
export function decideActiveItemsKey(
  event: KeyEvent,
  nav: ActiveItemsNavState,
  items: readonly ActiveItem[],
  rows: number,
): ActiveItemsKeyAction {
  if (!nav.focused || items.length === 0) return { kind: 'none' }
  const reconciled = reconcileActiveItemsNav(nav, items, rows)
  const currentIndex = Math.max(0, items.findIndex(item => item.id === reconciled.selectedId))
  const current = items[currentIndex]
  const visible = activeItemsVisibleCount(rows)

  if (event.type === 'escape') {
    return { kind: 'blur', nav: blurActiveItems(reconciled) }
  }
  if (event.type === 'up' || (event.type === 'ctrl' && event.key === 'p') || event.type === 'scroll-up') {
    if (currentIndex <= 0) {
      return { kind: 'blur', nav: blurActiveItems(reconciled) }
    }
    const nextIndex = currentIndex - 1
    const nextOffset = adjustActiveItemsScroll(reconciled.scrollOffset, nextIndex, items.length, visible)
    return {
      kind: 'move',
      nav: { focused: true, selectedId: items[nextIndex]!.id, scrollOffset: nextOffset },
    }
  }
  if (event.type === 'down' || (event.type === 'ctrl' && event.key === 'n') || event.type === 'scroll-down') {
    const nextIndex = Math.min(items.length - 1, currentIndex + 1)
    const nextOffset = adjustActiveItemsScroll(reconciled.scrollOffset, nextIndex, items.length, visible)
    return {
      kind: 'move',
      nav: { focused: true, selectedId: items[nextIndex]!.id, scrollOffset: nextOffset },
    }
  }
  if (event.type === 'enter') {
    return current ? { kind: 'view', taskId: current.id } : { kind: 'none' }
  }
  if (event.type === 'shift-char' && event.char.toLowerCase() === 'x') {
    return { kind: 'stop-all' }
  }
  if (event.type === 'char' && event.char === 'X') {
    return { kind: 'stop-all' }
  }
  if (event.type === 'char' && event.char === 'r') {
    return current && (current.kind === 'timer' || current.kind === 'cron')
      ? { kind: 'run-now', taskId: current.id }
      : { kind: 'none' }
  }
  if (event.type === 'char' && event.char === 'x') {
    return current ? { kind: 'stop', taskId: current.id } : { kind: 'none' }
  }
  return { kind: 'none' }
}
