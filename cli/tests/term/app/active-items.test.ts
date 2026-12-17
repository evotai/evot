import { describe, expect, test } from 'bun:test'
import stripAnsi from 'strip-ansi'
import type { BackgroundProcess } from '../../../src/native/index.js'
import {
  activeItemsVisibleCount,
  activeItemsWindow,
  buildActiveItems,
  COUNTDOWN_TICK_PADDING_MS,
  createActiveItemsNavState,
  decideActiveItemsKey,
  focusActiveItems,
  formatCountdown,
  nextActiveItemsCountdownDelay,
  nextCountdownTickMs,
  reconcileActiveItemsNav,
} from '../../../src/term/app/background/active-items.js'
import {
  activeItemsRowCount,
  buildActiveItemsBlocks,
  formatStartedClock,
  hasBreathingDot,
} from '../../../src/term/viewmodel/active-items.js'
import { buildPromptBlocks, type PromptVMInput } from '../../../src/term/viewmodel/prompt.js'
import { buildBackgroundOutputRegionLines } from '../../../src/term/viewmodel/selector.js'
import { createBackgroundOutputState } from '../../../src/term/app/background/background-panel.js'
import { blocksToLines } from '../../../src/term/viewmodel/types.js'
import { CURSOR_MARKER } from '../../../src/term/screen/render-frame.js'

function proc(overrides: Partial<BackgroundProcess> = {}): BackgroundProcess {
  return {
    task_id: 'aaaa1111-0000',
    kind: 'shell',
    command: 'ssh db0-aws "SELECT 1"',
    cwd: '/tmp',
    output_path: '/tmp/out.txt',
    status: 'running',
    exit_code: null,
    started_at_ms: new Date(2026, 3, 17, 10, 30, 3).getTime(),
    elapsed_ms: 120_000,
    output_file_truncated: false,
    stopped_by_user: false,
    ...overrides,
  }
}

function timerProc(overrides: Partial<BackgroundProcess> = {}): BackgroundProcess {
  return proc({
    task_id: 'tmr-9a41-0000',
    kind: 'timer',
    command: '10m timer',
    cwd: '',
    output_path: '',
    started_at_ms: new Date(2026, 3, 17, 11, 32, 41).getTime(),
    elapsed_ms: 138_000,
    timer_duration_ms: 600_000,
    timer_condition: 'any',
    timer_prompt: 'Check progress on bohu-xlarge and bohu-large recluster jobs.',
    ...overrides,
  })
}

function promptInput(overrides: Partial<PromptVMInput> = {}): PromptVMInput {
  return {
    lines: ['draft message'],
    cursorLine: 0,
    cursorCol: 13,
    active: true,
    completion: null,
    ghostHint: '',
    columns: 96,
    rows: 30,
    placeholder: false,
    model: 'claude-opus-5.5',
    provider: '',
    thinkingLevel: '',
    logMode: false,
    dashboardUrl: null,
    exitHint: false,
    cwd: '/Users/test/repo',
    gitBranch: 'main',
    contextTokens: 0,
    contextWindow: 0,
    backgroundProcessCount: 0,
    backgroundPanelDownAvailable: false,
    ...overrides,
  }
}

describe('active items sorting and projection', () => {
  test('orders newest-started tasks first across timers and shells and excludes foreground/settled', () => {
    const older = proc({ task_id: 'old', started_at_ms: 1_000, command: 'ssh host bohu-large' })
    const newer = proc({ task_id: 'new', started_at_ms: 2_000, command: 'ssh host bohu-xlarge' })
    const timer = timerProc({ task_id: 'tmr', started_at_ms: 3_000 })
    const fg = proc({ task_id: 'fg', status: 'running_foreground', started_at_ms: 4_000 })
    const done = proc({ task_id: 'done', status: 'completed', exit_code: 0, started_at_ms: 5_000 })

    const items = buildActiveItems([older, done, fg, newer, timer])
    expect(items.map(item => item.id)).toEqual(['tmr', 'new', 'old'])
    expect(items[0]!.kind).toBe('timer')
    expect(items[0]!.label).toBe('10m timer')
    expect(items[0]!.statusText).toBe('in 7m 42s')
  })

  test('the strip shows task state without repeating the agent wait', () => {
    const status = (overrides: Partial<BackgroundProcess>) =>
      buildActiveItems([proc({ task_id: 'a', ...overrides })], ['a'])[0]!.statusText
    expect(status({})).toBe('running')
    expect(status({ is_daemon: true })).toBe('daemon')
    expect(status({ waiting_for_input: true })).toBe('waiting for input')
  })

  test('quiet duration stays visible without warning for an awaited task', () => {
    const quietShell = proc({ task_id: 'q1', quiet_for_ms: 185_000, elapsed_ms: 300_000 })
    const items = buildActiveItems([quietShell], ['q1'])
    expect(items[0]!.statusText).toBe('running · quiet 3m 5s')
    expect(items[0]!.tone).toBe('active')

    const unawaitedQuiet = buildActiveItems([quietShell], [])
    expect(unawaitedQuiet[0]!.statusText).toBe('running · quiet 3m 5s')
    expect(unawaitedQuiet[0]!.tone).toBe('warn')
  })

  test('visibleCount clamps terminal height / 10 into [1, 5]', () => {
    expect(activeItemsVisibleCount(8)).toBe(1)
    expect(activeItemsVisibleCount(24)).toBe(2)
    expect(activeItemsVisibleCount(30)).toBe(3)
    expect(activeItemsVisibleCount(50)).toBe(5)
    expect(activeItemsVisibleCount(90)).toBe(5)
  })
})

describe('active items focus anchoring and keyboard flow', () => {
  test('selection stays anchored by id when a new task is inserted at the top', () => {
    const a = proc({ task_id: 'a', started_at_ms: 1_000 })
    const b = proc({ task_id: 'b', started_at_ms: 2_000 })
    const items1 = buildActiveItems([a, b])
    let nav = focusActiveItems(items1, 50)
    expect(nav.selectedId).toBe('b')

    // Move down to 'a'.
    const down = decideActiveItemsKey({ type: 'down' }, nav, items1, 50)
    expect(down.kind).toBe('move')
    if (down.kind === 'move') nav = down.nav
    expect(nav.selectedId).toBe('a')

    // Insert newer item 'c' at the top: selection remains on 'a'!
    const c = proc({ task_id: 'c', started_at_ms: 3_000 })
    const items2 = buildActiveItems([a, b, c])
    nav = reconcileActiveItemsNav(nav, items2, 50)
    expect(nav.focused).toBe(true)
    expect(nav.selectedId).toBe('a')
  })

  test('up at index 0 and escape return focus cleanly to the composer', () => {
    const items = buildActiveItems([proc({ task_id: 'a' }), proc({ task_id: 'b', started_at_ms: 2_000 })])
    const nav = focusActiveItems(items, 50)
    expect(decideActiveItemsKey({ type: 'up' }, nav, items, 50).kind).toBe('blur')
    expect(decideActiveItemsKey({ type: 'escape' }, nav, items, 50).kind).toBe('blur')
  })

  test('enter views detail, x stops one, shift+X stops all, ctrl+n/ctrl+p navigate', () => {
    const items = buildActiveItems([
      proc({ task_id: 'a', started_at_ms: 1_000 }),
      proc({ task_id: 'b', started_at_ms: 2_000 }),
    ])
    let nav = focusActiveItems(items, 50)
    const moved = decideActiveItemsKey({ type: 'ctrl', key: 'n' }, nav, items, 50)
    expect(moved.kind).toBe('move')
    if (moved.kind === 'move') nav = moved.nav
    expect(nav.selectedId).toBe('a')
    expect(decideActiveItemsKey({ type: 'enter' }, nav, items, 50)).toEqual({ kind: 'view', taskId: 'a' })
    expect(decideActiveItemsKey({ type: 'char', char: 'x' }, nav, items, 50)).toEqual({ kind: 'stop', taskId: 'a' })
    expect(decideActiveItemsKey({ type: 'shift-char', char: 'x' }, nav, items, 50)).toEqual({ kind: 'stop-all' })
  })

  test('renders ↑ more / ↓ more window indicators when items exceed visibleCount', () => {
    const many = Array.from({ length: 7 }, (_, i) =>
      proc({ task_id: `t${i}`, started_at_ms: (i + 1) * 1_000, command: `cmd-${i}` }),
    )
    const items = buildActiveItems(many)
    let nav = focusActiveItems(items, 30) // visibleCount = 3
    for (let i = 0; i < 3; i++) {
      const next = decideActiveItemsKey({ type: 'down' }, nav, items, 30)
      if (next.kind === 'move') nav = next.nav
    }
    const win = activeItemsWindow(items, nav, 30)
    expect(win.aboveCount).toBe(1)
    expect(win.belowCount).toBe(3)

    const rendered = blocksToLines(buildActiveItemsBlocks(items, nav, 90, 30)).map(stripAnsi)
    expect(rendered[0]).toContain('↑ 1 more')
    expect(rendered.some(line => line.includes('↓ 3 more'))).toBe(true)
    expect(rendered.at(-1)).toContain('Esc back to input')
    expect(activeItemsRowCount(items, nav, 30)).toBe(rendered.length)
  })
})

describe('prompt + active items strip + timer detail rendering', () => {
  test('empty activeItems occupies 0 rows and shows no strip', () => {
    expect(buildActiveItemsBlocks([], createActiveItemsNavState(), 96, 30)).toEqual([])
    expect(activeItemsRowCount([], createActiveItemsNavState(), 30)).toBe(0)
  })

  test('inline strip shows task status, closing rule, and agy right-aligned status line badge', () => {
    const items = buildActiveItems([timerProc(), proc()])
    const lines = blocksToLines(buildPromptBlocks(promptInput({
      backgroundProcessCount: 2,
      activeItems: items,
      activeItemsNav: createActiveItemsNavState(),
    }))).map(stripAnsi)
    const clock = formatStartedClock(timerProc().started_at_ms!)
    // Countdown status "in 7m 42s" sits immediately after "10m timer" with one space (not pushed to far right).
    expect(lines.some(line => line === `  ● ${clock} 10m timer in 7m 42s`)).toBe(true)
    // Tray sits between composer bottom rule and its own closing full-width rule.
    const ruleRows = lines.filter(line => /^─{40,}$/.test(line))
    expect(ruleRows.length).toBeGreaterThanOrEqual(3)
    // Status line displays agy's `%d task(s) · /tasks` badge on the right.
    expect(lines.join('\n')).toContain('2 task(s) · /tasks')
  })

  test('running commands breathe smoothly without changing the label, status or layout', () => {
    const items = buildActiveItems([proc()])
    for (const nav of [createActiveItemsNavState(), focusActiveItems(items, 30)]) {
      const row = (nowMs: number) => buildActiveItemsBlocks(items, nav, 96, 30, { nowMs })[0]!.lines[0]!.spans
      const bright = row(0)
      const dim = row(1200)
      expect(bright[1]!.text).toBe('● ')
      expect(new Set([bright[1]!.hex, row(600)[1]!.hex, dim[1]!.hex]).size).toBe(3)
      expect(row(1800)).toEqual(row(600))
      expect(row(2400)).toEqual(bright)
      expect(dim.map((span, i) => i === 1 ? { ...span, hex: bright[1]!.hex } : span)).toEqual(bright)
    }
  })

  test('only visible running commands request animation; prompts and schedules stay steady', () => {
    const nav = createActiveItemsNavState()
    const fixed = [timerProc(), proc({ task_id: 'input', waiting_for_input: 'name?' }),
      proc({ task_id: 'daemon', is_daemon: true }), proc({ task_id: 'cron', kind: 'cron' })]
    const items = buildActiveItems(fixed)
    expect(hasBreathingDot(items, nav, 50)).toBe(false)
    expect(buildActiveItemsBlocks(items, nav, 96, 50, { nowMs: 0 }))
      .toEqual(buildActiveItemsBlocks(items, nav, 96, 50, { nowMs: 1200 }))
    const more = buildActiveItems([...fixed, proc({ started_at_ms: 1 })])
    expect(hasBreathingDot(more, nav, 40)).toBe(false)
    expect(hasBreathingDot(more, nav, 50)).toBe(true)
    expect(hasBreathingDot(buildActiveItems([proc({ status: 'completed' })]), nav, 50)).toBe(false)
  })

  test('renders live countdown for recurring cron schedules (active and daemon)', () => {
    const now = 1_700_000_000_000
    const activeCron = proc({
      task_id: 'cron-1',
      kind: 'cron',
      command: 'cron (every 5m)',
      next_fire_at_ms: now + 125_000,
    })
    const daemonCron = proc({
      task_id: 'cron-2',
      kind: 'cron',
      command: 'cron (daily at 09:00)',
      is_daemon: true,
      next_fire_at_ms: now + 3_900_000,
    })
    const items = buildActiveItems([activeCron, daemonCron], [], 0, now)
    const byId = new Map(items.map(i => [i.id, i]))
    expect(byId.get('cron-1')?.statusText).toBe('next in 2m 5s')
    expect(byId.get('cron-2')?.statusText).toBe('daemon · next in 1h 5m')
  })

  test('long commands truncate with three ASCII dots immediately before inline running status', () => {
    const longCmd = proc({
      command: `ssh db0-aws 'set -uo pipefail source ~/common.sh ${'long-arg '.repeat(20)}'`,
    })
    const items = buildActiveItems([longCmd])
    const lines = blocksToLines(buildActiveItemsBlocks(items, createActiveItemsNavState(), 80, 30)).map(stripAnsi)
    const row = lines[0]!
    expect(row).toContain('... running')
    expect(row.length).toBeLessThanOrEqual(80)
  })

  test('focusing the inline strip hides the composer caret while keeping the draft visible', () => {
    const items = buildActiveItems([timerProc(), proc()])
    const nav = focusActiveItems(items, 30)
    const raw = blocksToLines(buildPromptBlocks(promptInput({
      backgroundProcessCount: 2,
      activeItems: items,
      activeItemsNav: nav,
    }))).join('\n')
    expect(raw).not.toContain(CURSOR_MARKER)
    const plain = stripAnsi(raw)
    expect(plain).toContain('draft message')
    expect(plain).toContain('▸')
    expect(plain).toContain('x cancel')
  })

  test('timer detail view displays Task Details metadata, cancel condition, and wakeup prompt', () => {
    const state = createBackgroundOutputState(timerProc(), '', true)
    const lines = buildBackgroundOutputRegionLines(state, 96, 24).map(stripAnsi).join('\n')
    expect(lines).toContain('Task Details')
    expect(lines).toContain('in 7m 42s')
    expect(lines).toContain('any background task completion')
    expect(lines).toContain('Wakeup prompt')
    expect(lines).toContain('Check progress on bohu-xlarge')
    expect(lines).toContain('k Kill Task')
  })

  test('renders daemon badge and waiting-for-input prompt status in active items', () => {
    const daemon = proc({ task_id: 'daemon-1', command: 'npm run dev', is_daemon: true, quiet_for_ms: 120_000 })
    const prompting = proc({
      task_id: 'prompt-1',
      command: 'npm init',
      waiting_for_input: 'package name: (evot)',
    })
    const items = buildActiveItems([daemon, prompting])
    const byId = new Map(items.map(i => [i.id, i]))
    expect(byId.get('daemon-1')?.statusText).toBe('daemon')
    expect(byId.get('daemon-1')?.tone).toBe('active')
    expect(byId.get('prompt-1')?.statusText).toBe('waiting for input')
    expect(byId.get('prompt-1')?.tone).toBe('warn')

    const rendered = blocksToLines(buildActiveItemsBlocks(items, createActiveItemsNavState(), 80, 30))
      .map(stripAnsi)
      .join('\n')
    expect(rendered).toContain('daemon')
    expect(rendered).toContain('waiting for input')
  })

  test('renders cron label with prompt snippet and uses cancel/details hints when focused', () => {
    const now = Date.now()
    const cron = proc({
      task_id: 'task-42',
      kind: 'cron',
      command: 'cron (hourly)',
      cwd: '',
      output_path: '',
      cron_expression: '0 * * * *',
      timer_prompt: '巡检线上 Bendbox 异常并自动修复',
      next_fire_at_ms: now + 45 * 60_000,
      is_daemon: true,
    })
    const items = buildActiveItems([cron], [], 0, now)
    expect(items).toHaveLength(1)
    expect(items[0]!.label).toBe('cron (hourly) · 巡检线上 Bendbox 异常并自动修复')
    expect(items[0]!.statusText).toBe('daemon · next in 45m')

    const nav = focusActiveItems(items, 30)
    const rendered = stripAnsi(blocksToLines(buildPromptBlocks(promptInput({
      backgroundProcessCount: 1,
      activeItems: items,
      activeItemsNav: nav,
    }))).join('\n'))
    expect(rendered).toContain('cron (hourly) · 巡检线上 Bendbox')
    expect(rendered).toContain('daemon · next in 45m')
    expect(rendered).toContain('Enter view details')
    expect(rendered).toContain('r run now')
    expect(rendered).toContain('x cancel')
    expect(rendered).not.toContain('Enter view output')

    expect(decideActiveItemsKey({ type: 'char', char: 'r' }, nav, items, 30)).toEqual({
      kind: 'run-now',
      taskId: 'task-42',
    })

    const shellItems = buildActiveItems([proc({ task_id: 'sh-1' })])
    const shellNav = focusActiveItems(shellItems, 30)
    expect(decideActiveItemsKey({ type: 'char', char: 'r' }, shellNav, shellItems, 30)).toEqual({
      kind: 'none',
    })
    const shellRendered = stripAnsi(blocksToLines(buildPromptBlocks(promptInput({
      backgroundProcessCount: 1,
      activeItems: shellItems,
      activeItemsNav: shellNav,
    }))).join('\n'))
    expect(shellRendered).not.toContain('r run now')
  })

  test('countdown ticks phase-lock to exact wall-clock second boundaries without drift or skipped seconds', () => {
    // 54m 19.350s displays as "54m 20s"; first tick lands 16ms past the boundary,
    // and every subsequent tick fires at an exact 1000ms cadence.
    let remaining = 54 * 60_000 + 19_350
    const labels: string[] = [formatCountdown(remaining)]
    const delays: number[] = []
    for (let i = 0; i < 5; i++) {
      const delay = nextCountdownTickMs(remaining)!
      delays.push(delay)
      remaining -= delay
      labels.push(formatCountdown(remaining))
    }
    expect(delays).toEqual([350 + COUNTDOWN_TICK_PADDING_MS, 1000, 1000, 1000, 1000])
    expect(labels).toEqual(['54m 20s', '54m 19s', '54m 18s', '54m 17s', '54m 16s', '54m 15s'])

    // Over 1 hour (seconds omitted), wait until the minute boundary instead of ticking every second.
    expect(formatCountdown(3_659_500)).toBe('1h 1m')
    const overHourDelay = nextCountdownTickMs(3_659_500)!
    expect(overHourDelay).toBe(500 + COUNTDOWN_TICK_PADDING_MS)
    expect(formatCountdown(3_659_500 - overHourDelay)).toBe('1h')
    expect(formatCountdown(3_719_000)).toBe('1h 1m')
    expect(nextCountdownTickMs(3_719_000)).toBe(60_000 + COUNTDOWN_TICK_PADDING_MS)

    // At or below 0 ("firing…"), stop ticking.
    expect(nextCountdownTickMs(0)).toBeNull()
    expect(nextCountdownTickMs(-50)).toBeNull()

    // Picks earliest visible schedule boundary and ignores off-screen schedules.
    const now = 1_700_000_000_000
    const nav = createActiveItemsNavState()
    const visibleCron = proc({
      task_id: 'cron-a',
      kind: 'cron',
      is_daemon: true,
      started_at_ms: now - 1_000,
      next_fire_at_ms: now + 54 * 60_000 + 19_200,
    })
    const visibleTimer = timerProc({
      task_id: 'tmr-b',
      started_at_ms: now - 2_000,
      next_fire_at_ms: now + 42_700,
    })
    const hiddenCron = proc({
      task_id: 'cron-c',
      kind: 'cron',
      started_at_ms: now - 3_000,
      next_fire_at_ms: now + 10_050,
    })
    const items = buildActiveItems([visibleCron, visibleTimer, hiddenCron], [], 0, now)
    // At rows=20, only 2 items fit (`cron-a`, `tmr-b`), so `cron-c` (50ms) is ignored.
    expect(nextActiveItemsCountdownDelay(items, nav, 20)).toBe(200 + COUNTDOWN_TICK_PADDING_MS)
    // At rows=30, all 3 fit, so `cron-c` (50ms) wins.
    expect(nextActiveItemsCountdownDelay(items, nav, 30)).toBe(50 + COUNTDOWN_TICK_PADDING_MS)
  })
})
