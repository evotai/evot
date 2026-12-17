import { describe, test, expect } from 'bun:test'
import {
  BACKGROUND_PANEL_TITLE,
  PANEL_EMPTY_MESSAGE,
  TASK_DETAIL_TITLE,
  TASK_GROUP_AGENT,
  TASK_GROUP_USER,
  backgroundPanelHints,
  createBackgroundOutputState,
  createBackgroundPanelState,
  decideBackgroundPanelAction,
  focusedPanelTarget,
  formatCommandLabel,
  formatElapsed,
  formatTaskStatus,
  sanitizeTerminalOutput,
  formatPanelItems,
  formatStatusDetail,
  isBackgroundPanelShortcut,
  refreshBackgroundPanelState,
  shouldDownOpenPanel,
  awaitedTaskIds,
  formatPanelActivity,
  taskStatusTone,
  WAITING_MARK,
} from '../../../src/term/app/background/background-panel.js'
import type { UIToolCall } from '../../../src/render/message-types.js'
import { selectorDown, selectorPage, selectorUp } from '../../../src/ui/selector.js'
import type { BackgroundProcess } from '../../../src/native/index.js'

function proc(overrides: Partial<BackgroundProcess> = {}): BackgroundProcess {
  return {
    task_id: '028deb34-db80-401f-8c65-7b13f92efb36',
    command: 'sleep 30',
    cwd: '/tmp',
    output_path: '/tmp/out.txt',
    status: 'running',
    exit_code: null,
    elapsed_ms: 1500,
    output_file_truncated: false,
    stopped_by_user: false,
    ...overrides,
  }
}

describe('formatElapsed', () => {
  test('stays in seconds below a minute', () => {
    expect(formatElapsed(1500)).toBe('2s')
    expect(formatElapsed(59_000)).toBe('59s')
  })

  test('switches to minutes so a long run stays readable', () => {
    expect(formatElapsed(94_000)).toBe('1m 34s')
    expect(formatElapsed(120_000)).toBe('2m')
  })

  test('switches to hours for very long runs', () => {
    expect(formatElapsed(3_600_000)).toBe('1h')
    expect(formatElapsed(5_400_000)).toBe('1h 30m')
  })

  test('a negative clock reads as zero rather than a minus sign', () => {
    expect(formatElapsed(-500)).toBe('0s')
  })
})

describe('formatCommandLabel', () => {
  test('keeps a single-line command verbatim', () => {
    expect(formatCommandLabel('bun run dev')).toBe('bun run dev')
  })

  test('flattens extra lines into one readable line so concurrent scripts stay distinguishable', () => {
    expect(formatCommandLabel('bun run dev\n--watch')).toBe('bun run dev --watch')
    expect(formatCommandLabel('a\nb\nc')).toBe('a b c')
  })

  test('truncates long commands to maxChars', () => {
    const label = formatCommandLabel(`${'x'.repeat(200)}\nsecond`, 40)
    expect(label.endsWith('…')).toBe(true)
    expect(label.length).toBeLessThanOrEqual(40)
  })

  test('an empty command still yields a readable label', () => {
    expect(formatCommandLabel('')).toBe('(empty)')
  })
})

describe('formatTaskStatus & taskStatusTone (agy parity)', () => {
  test('matches agy CLI status wording and tones across task states', () => {
    expect(formatTaskStatus(proc())).toBe('running')
    expect(taskStatusTone(proc())).toBe('running')

    // Shell commands ALWAYS show (exit N) in green on completion (exact agy parity).
    expect(formatTaskStatus(proc({ status: 'completed', exit_code: 0 }))).toBe('completed (exit 0)')
    expect(taskStatusTone(proc({ status: 'completed', exit_code: 0 }))).toBe('completed')

    expect(formatTaskStatus(proc({ status: 'completed', exit_code: 101 }))).toBe('completed (exit 101)')
    expect(taskStatusTone(proc({ status: 'completed', exit_code: 101 }))).toBe('completed')

    expect(formatTaskStatus(proc({ status: 'failed', exit_code: 7 }))).toBe('completed (exit 7)')
    expect(taskStatusTone(proc({ status: 'failed', exit_code: 7 }))).toBe('completed')

    // Only execution/spawn errors without a normal exit code render red `failed`.
    expect(formatTaskStatus(proc({ status: 'failed', exit_code: null }))).toBe('failed')
    expect(taskStatusTone(proc({ status: 'failed', exit_code: null }))).toBe('failed')

    // Timers and crons never display an exit code.
    expect(formatTaskStatus(proc({ kind: 'timer', command: '6m timer', status: 'completed', exit_code: null }))).toBe('completed')
    expect(taskStatusTone(proc({ kind: 'timer', command: '6m timer', status: 'completed', exit_code: null }))).toBe('completed')

    expect(formatTaskStatus(proc({ status: 'killed' }))).toBe('cancelled')
    expect(formatTaskStatus(proc({ status: 'killed', stopped_by_user: true }))).toBe('cancelled')
    expect(taskStatusTone(proc({ status: 'killed' }))).toBe('cancelled')

    expect(formatStatusDetail(proc())).toBe('running')
  })

  test('preserves live schedule countdowns and shell daemon / waiting states', () => {
    const now = 1_700_000_000_000
    expect(formatTaskStatus(proc({ is_daemon: true }), now)).toBe('daemon')
    expect(formatTaskStatus(proc({ waiting_for_input: 'Continue?' }), now)).toBe('waiting for input')
    expect(taskStatusTone(proc({ waiting_for_input: 'Continue?' }))).toBe('warn')
    expect(formatTaskStatus(proc({ kind: 'timer', next_fire_at_ms: now + 90_000 }), now)).toBe('running · in 1m 30s')
    expect(formatTaskStatus(proc({ kind: 'cron', is_daemon: true, next_fire_at_ms: now + 125_000 }), now)).toBe('daemon · next in 2m 5s')
  })
})

describe('formatPanelItems', () => {
  test('groups tasks into User Backgrounded and Agent Backgrounded, newest first', () => {
    const items = formatPanelItems([
      proc({ task_id: 'a-old', origin: 'agent', started_at_ms: 1_700_000_001_000, command: 'agent old' }),
      proc({ task_id: 'u-old', origin: 'user', started_at_ms: 1_700_000_002_000, command: 'user old' }),
      proc({ task_id: 'a-new', origin: 'agent', started_at_ms: 1_700_000_005_000, command: 'agent new', status: 'completed', exit_code: 0 }),
      proc({ task_id: 'u-new', origin: 'user', started_at_ms: 1_700_000_004_000, command: 'user new' }),
    ])
    expect(items.filter(item => item.header).map(item => item.label)).toEqual([TASK_GROUP_USER, TASK_GROUP_AGENT])
    expect(items.filter(item => !item.header).map(item => item.id)).toEqual(['u-new', 'u-old', 'a-new', 'a-old'])
  })

  test('emits only non-empty group headers and populates structured taskRow fields', () => {
    const items = formatPanelItems([proc({ command: 'bun run dev', origin: 'agent' })])
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({ label: TASK_GROUP_AGENT, header: true, focusable: false })
    expect(items[1]!.id).toBe('028deb34-db80-401f-8c65-7b13f92efb36')
    expect(items[1]!.taskRow).toMatchObject({
      command: 'bun run dev',
      statusText: 'running',
      statusTone: 'running',
      running: true,
      origin: 'agent',
    })
  })

  test('aligns missing clocks to 10 spaces when any row has a timestamp', () => {
    const items = formatPanelItems([
      proc({ task_id: 'with-clock', started_at_ms: new Date(2026, 3, 17, 14, 32, 5).getTime() }),
      proc({ task_id: 'no-clock' }),
    ])
    const rows = items.filter(item => !item.header)
    expect(rows[0]!.taskRow?.clock).toBe('[14:32:05]')
    expect(rows[1]!.taskRow?.clock).toBe('          ')
  })

  test('dismissed ids are excluded from the listing', () => {
    const items = formatPanelItems(
      [proc({ task_id: 'a' }), proc({ task_id: 'b' })],
      [],
      new Set(['a']),
    )
    expect(items.filter(item => !item.header).map(item => item.id)).toEqual(['b'])
  })

  test('the full command stays searchable even when the row label is clipped', () => {
    const long = `bun run dev ${'arg '.repeat(40)}--hot`
    const items = formatPanelItems([proc({ command: long })])
    const row = items.find(item => !item.header)!
    expect(row.label).not.toContain('--hot')
    expect(row.searchText).toContain('--hot')
    expect(row.taskRow?.command).toContain('--hot')
  })

  test('foreground tasks are listed too, since the panel is the whole picture', () => {
    const items = formatPanelItems([proc({ status: 'running_foreground' })])
    expect(items.filter(item => !item.header)).toHaveLength(1)
  })

  test('both live and finished rows carry the static agy Tasks hint set', () => {
    const items = formatPanelItems([
      proc({ task_id: 'a' }),
      proc({ task_id: 'b', status: 'completed', exit_code: 0 }),
    ])
    const hintFor = (id: string) =>
      (items.find(item => item.id === id)?.hints ?? []).map(hint => hint.action)
    expect(hintFor('a')).toEqual(['Navigate', 'Page', 'View output', 'Kill Task', 'Remove Task From List'])
    expect(hintFor('b')).toEqual(['Navigate', 'Page', 'View output', 'Kill Task', 'Remove Task From List'])
  })
})

describe('backgroundPanelHints', () => {
  test('an empty panel offers only Cancel', () => {
    expect(backgroundPanelHints(null, 0).map(hint => hint.action)).toEqual(['Cancel'])
  })

  test('a focused task offers exact agy TasksModel.KeyboardHints actions', () => {
    expect(backgroundPanelHints({ id: 'a', live: true }, 1).map(hint => hint.action))
      .toEqual(['Navigate', 'Page', 'View output', 'Kill Task', 'Remove Task From List'])
    expect(backgroundPanelHints({ id: 'a', live: false }, 0).map(hint => hint.action))
      .toEqual(['Navigate', 'Page', 'View output', 'Kill Task', 'Remove Task From List'])
  })

  test('a live schedule task adds Run now alongside agy hints', () => {
    expect(backgroundPanelHints({ id: 't', live: true, kind: 'timer' }, 1).map(hint => hint.action))
      .toEqual(['Navigate', 'Page', 'View output', 'Run now', 'Kill Task', 'Remove Task From List'])
  })
})

describe('shouldDownOpenPanel', () => {
  test('↓ opens the panel on an empty composer with live work', () => {
    expect(shouldDownOpenPanel({ editorEmpty: true, running: 1 })).toBe(true)
  })

  test('↓ is left alone while there is text, so it still moves the caret', () => {
    expect(shouldDownOpenPanel({ editorEmpty: false, running: 1 })).toBe(false)
  })

  test('↓ does nothing when no background work is running', () => {
    expect(shouldDownOpenPanel({ editorEmpty: true, running: 0 })).toBe(false)
  })
})

describe('createBackgroundPanelState & navigation', () => {
  test('opens on the Tasks title, skips leading group header, and enables circular navigation', () => {
    const state = createBackgroundPanelState([proc({ task_id: 'a' }), proc({ task_id: 'b' })])
    expect(state.title).toBe(BACKGROUND_PANEL_TITLE)
    expect(state.focusIndex).toBe(1) // index 0 is Agent Backgrounded header
    expect(state.circularNavigation).toBe(true)
    expect(state.noFilter).toBe(true)

    // Circular wrap around skipping headers.
    const second = selectorDown(state)
    expect(second.items[second.focusIndex]?.id).toBe('b')
    const wrappedDown = selectorDown(second)
    expect(wrappedDown.items[wrappedDown.focusIndex]?.id).toBe('a')
    const wrappedUp = selectorUp(wrappedDown)
    expect(wrappedUp.items[wrappedUp.focusIndex]?.id).toBe('b')
  })

  test('selectorPage jumps across groups while skipping section headers', () => {
    const tasks = Array.from({ length: 6 }, (_, i) => proc({
      task_id: `t-${i}`,
      origin: i < 3 ? 'user' : 'agent',
      started_at_ms: 1_700_000_000_000 + (10 - i) * 1000,
    }))
    const state = createBackgroundPanelState(tasks)
    expect(state.items[state.focusIndex]?.id).toBe('t-0')
    const pagedDown = selectorPage(state, 1, 3)
    expect(pagedDown.items[pagedDown.focusIndex]?.id).toBe('t-3')
    const pagedEnd = selectorPage(pagedDown, 1, 10)
    expect(pagedEnd.items[pagedEnd.focusIndex]?.id).toBe('t-5')
    const pagedTop = selectorPage(pagedEnd, -1, 10)
    expect(pagedTop.items[pagedTop.focusIndex]?.id).toBe('t-0')
  })

  test('an empty list opens cleanly with agy empty message', () => {
    const state = createBackgroundPanelState([])
    expect(state.items).toHaveLength(0)
    expect(state.emptyMessage).toBe(PANEL_EMPTY_MESSAGE)
    expect(state.emptyMessage).toBe('No background tasks.')
  })
})

describe('refreshBackgroundPanelState', () => {
  test('focus follows the task id rather than the row index', () => {
    const first = proc({ task_id: 'a', command: 'first', started_at_ms: 2000 })
    const second = proc({ task_id: 'b', command: 'second', started_at_ms: 1000 })
    const opened = selectorDown(createBackgroundPanelState([first, second]))
    expect(opened.items[opened.focusIndex]!.id).toBe('b')

    const refreshed = refreshBackgroundPanelState(opened, [second])
    expect(refreshed.items[refreshed.focusIndex]!.id).toBe('b')
  })

  test('a finishing task stays in its origin group with updated status and preserves focus', () => {
    const a = proc({ task_id: 'a', started_at_ms: 2000 })
    const b = proc({ task_id: 'b', started_at_ms: 1000 })
    const opened = selectorDown(createBackgroundPanelState([a, b]))
    const refreshed = refreshBackgroundPanelState(opened, [{ ...a, status: 'completed', exit_code: 0 }, b])
    expect(refreshed.items.filter(item => !item.header).map(item => item.id)).toEqual(['a', 'b'])
    expect(refreshed.items[refreshed.focusIndex]?.id).toBe('b')
    expect(refreshed.items.find(item => item.id === 'a')?.taskRow?.statusText).toBe('completed (exit 0)')
  })

  test('losing the focused task clamps onto a surviving focusable row, never a header', () => {
    const opened = selectorDown(createBackgroundPanelState([
      proc({ task_id: 'a', started_at_ms: 2000 }),
      proc({ task_id: 'b', started_at_ms: 1000 }),
    ]))
    const refreshed = refreshBackgroundPanelState(opened, [proc({ task_id: 'a', started_at_ms: 2000 })])
    expect(refreshed.items[refreshed.focusIndex]?.id).toBe('a')
  })

  test('an emptied list leaves focus in range', () => {
    const opened = createBackgroundPanelState([proc({ task_id: 'a' })])
    const refreshed = refreshBackgroundPanelState(opened, [])
    expect(refreshed.items).toHaveLength(0)
    expect(refreshed.focusIndex).toBe(0)
  })
})

describe('isBackgroundPanelShortcut', () => {
  test('ctrl+t opens the panel', () => {
    expect(isBackgroundPanelShortcut({ type: 'ctrl', key: 't' })).toBe(true)
  })

  test('other control keys are left alone', () => {
    expect(isBackgroundPanelShortcut({ type: 'ctrl', key: 'b' })).toBe(false)
    expect(isBackgroundPanelShortcut({ type: 'char', char: 't' })).toBe(false)
  })
})

describe('focusedPanelTarget', () => {
  test('reports whether the focused task is still live', () => {
    const state = createBackgroundPanelState([proc({ task_id: 'a' })])
    expect(focusedPanelTarget(state, [proc({ task_id: 'a' })]))
      .toEqual({ id: 'a', live: true, kind: 'shell' })
  })

  test('a finished task is inspectable and removable but not a live kill target', () => {
    const done = proc({ task_id: 'a', status: 'completed', exit_code: 0 })
    const state = createBackgroundPanelState([done])
    expect(focusedPanelTarget(state, [done])).toEqual({ id: 'a', live: false, kind: 'shell' })
  })

  test('an empty list has no target', () => {
    expect(focusedPanelTarget(createBackgroundPanelState([]), [])).toBeNull()
  })
})

describe('decideBackgroundPanelAction (agy keybinding parity)', () => {
  const live = { id: 'a', live: true }
  const done = { id: 'a', live: false }

  test('esc closes the panel', () => {
    expect(decideBackgroundPanelAction({ type: 'escape' }, live)).toEqual({ kind: 'close' })
  })

  test('enter views the focused task output', () => {
    expect(decideBackgroundPanelAction({ type: 'enter' }, done))
      .toEqual({ kind: 'view', taskId: 'a' })
  })

  test('k kills a live task and is a no-op on a finished task', () => {
    expect(decideBackgroundPanelAction({ type: 'char', char: 'k' }, live))
      .toEqual({ kind: 'kill', taskId: 'a' })
    expect(decideBackgroundPanelAction({ type: 'char', char: 'k' }, done))
      .toEqual({ kind: 'none' })
  })

  test('x removes any focused task (live or finished)', () => {
    expect(decideBackgroundPanelAction({ type: 'char', char: 'x' }, live))
      .toEqual({ kind: 'remove', taskId: 'a' })
    expect(decideBackgroundPanelAction({ type: 'char', char: 'x' }, done))
      .toEqual({ kind: 'remove', taskId: 'a' })
    expect(decideBackgroundPanelAction({ type: 'char', char: 'x' }, null))
      .toEqual({ kind: 'none' })
  })

  test('left/right and page-up/page-down page the list', () => {
    expect(decideBackgroundPanelAction({ type: 'left' }, live)).toEqual({ kind: 'page', direction: -1 })
    expect(decideBackgroundPanelAction({ type: 'page-up' }, live)).toEqual({ kind: 'page', direction: -1 })
    expect(decideBackgroundPanelAction({ type: 'right' }, live)).toEqual({ kind: 'page', direction: 1 })
    expect(decideBackgroundPanelAction({ type: 'page-down' }, live)).toEqual({ kind: 'page', direction: 1 })
  })

  test('shift+X stops everything in both terminal encodings', () => {
    expect(decideBackgroundPanelAction({ type: 'shift-char', char: 'x' }, live))
      .toEqual({ kind: 'stop-all' })
    expect(decideBackgroundPanelAction({ type: 'char', char: 'X' }, live))
      .toEqual({ kind: 'stop-all' })
  })

  test('up/down navigation is left to the shared selector logic', () => {
    expect(decideBackgroundPanelAction({ type: 'up' }, live)).toEqual({ kind: 'none' })
    expect(decideBackgroundPanelAction({ type: 'down' }, live)).toEqual({ kind: 'none' })
  })

  test('unrelated letters do not trigger actions', () => {
    expect(decideBackgroundPanelAction({ type: 'char', char: 'd' }, live))
      .toEqual({ kind: 'none' })
  })
})

describe('createBackgroundOutputState (Task Details parity)', () => {
  test('builds aligned Command, Status, Type, Started metadata and Output section', () => {
    const state = createBackgroundOutputState(
      proc({ origin: 'user', command: 'cargo test', started_at_ms: new Date(2026, 3, 17, 10, 30, 5).getTime() }),
      '',
      false,
    )
    expect(TASK_DETAIL_TITLE).toBe('Task Details')
    expect(state.typeLabel).toBe('User')
    expect(state.metaLines).toEqual([
      'Command: cargo test',
      'Status:  ● running',
      'Type:    User',
      'Started: 2026-04-17 10:30:05',
    ])
    expect(state.body).toContain('Output')
    expect(state.body).toContain('(no output)')
    expect(state.hints.map(h => h.action)).toEqual(['Scroll', 'Page', 'Kill Task', 'Go Back'])
  })
})

describe('sanitizeTerminalOutput', () => {
  test('removes ANSI, OSC and unsafe controls from shell output', () => {
    const raw = '\x1b[31mred\x1b[0m\x1b]0;owned\x07\rprogress\u0000done'
    const safe = sanitizeTerminalOutput(raw)
    expect(safe).toBe('red\nprogressdone')
    expect(safe).not.toContain('\x1b')
    expect(safe).not.toContain('\u0000')
  })
})

describe('awaited marker in /tasks', () => {
  test('the awaited task carries the waiting marker in its status and follows refresh', () => {
    const a = proc({ task_id: 'a', started_at_ms: 2000 })
    const b = proc({ task_id: 'b', started_at_ms: 1000 })
    const items = formatPanelItems([a, b], ['b'])
    const rows = items.filter(item => !item.header)
    expect(rows[0]!.taskRow?.statusText).toBe('running')
    expect(rows[1]!.taskRow?.statusText).toBe(`running  ${WAITING_MARK}`)

    const state = createBackgroundPanelState([a])
    expect(state.items[1]!.taskRow?.statusText).not.toContain(WAITING_MARK)
    const next = refreshBackgroundPanelState(state, [a], ['a'])
    expect(next.items[1]!.taskRow?.statusText).toContain(WAITING_MARK)
  })
})

describe('awaitedTaskIds', () => {
  const call = (overrides: Partial<UIToolCall>): UIToolCall => ({
    id: 'c', name: 'task_output', args: { task_id: 't1' }, status: 'running', ...overrides,
  })

  test('running blocking task_output calls name their task', () => {
    expect(awaitedTaskIds([call({}), call({ args: { task_id: 't2', block: true } })])).toEqual(['t1', 't2'])
  })

  test('a non-blocking poll, a finished call or another tool waits on nothing', () => {
    expect(awaitedTaskIds([
      call({ args: { task_id: 't1', block: false } }),
      call({ status: 'done' }),
      call({ name: 'task_stop' }),
      call({ args: {} }),
    ])).toEqual([])
  })
})

describe('formatPanelActivity', () => {
  test('a recently active task shows only its last line', () => {
    expect(formatPanelActivity('  Compiling cache v0.1.0 ', proc({ quiet_for_ms: 2_000 }))).toBe('Compiling cache v0.1.0')
  })

  test('silence of a minute or more is reported', () => {
    expect(formatPanelActivity('q72 finished in 41.2s', proc({ quiet_for_ms: 185_000 }))).toBe('q72 finished in 41.2s · quiet 3m 5s')
    expect(formatPanelActivity(undefined, proc({ quiet_for_ms: 60_000 }))).toBe('quiet 1m')
  })

  test('no output and no silence leaves no activity row', () => {
    expect(formatPanelActivity(undefined, proc({}))).toBeUndefined()
  })
})
