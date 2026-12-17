import { describe, test, expect } from 'bun:test'
import { buildOverlayBlocks } from '../../../src/term/viewmodel/overlays.js'
import { buildBackgroundOutputRegionLines, buildSelectorRegionLines } from '../../../src/term/viewmodel/selector.js'
import { blocksToLines } from '../../../src/term/viewmodel/types.js'
import {
  backgroundOutputRows,
  backgroundOutputViewport,
  createBackgroundOutputState,
  createBackgroundPanelState,
  formatOutputPosition,
  scrollBackgroundOutput,
} from '../../../src/term/app/background/background-panel.js'
import { selectorDown } from '../../../src/ui/selector.js'
import type { BackgroundProcess } from '../../../src/native/index.js'

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, '')
}

function proc(overrides: Partial<BackgroundProcess> = {}): BackgroundProcess {
  return {
    task_id: 'aaaaaaaa-1111',
    command: 'sleep 30',
    cwd: '/tmp',
    output_path: '/tmp/out.txt',
    status: 'running',
    exit_code: null,
    elapsed_ms: 1500,
    output_file_truncated: false,
    ...overrides,
  }
}

function render(processes: BackgroundProcess[], moves = 0, rows = 24): string[] {
  let state = createBackgroundPanelState(processes)
  for (let i = 0; i < moves; i++) state = selectorDown(state)
  return blocksToLines(buildOverlayBlocks({ kind: 'selector', state }, 100)).map(stripAnsi)
}

describe('background panel rendering (agy Tasks parity)', () => {
  test('leads with a clean Tasks title and groups by User Backgrounded and Agent Backgrounded', () => {
    const lines = render([
      proc({ task_id: 'u1', origin: 'user', command: 'npm run dev' }),
      proc({ task_id: 'a1', origin: 'agent', command: 'cargo test', status: 'completed', exit_code: 0 }),
    ])
    expect(lines[1]).toBe('Tasks')
    const text = lines.join('\n')
    expect(text).toContain('  User Backgrounded')
    expect(text).toContain('  Agent Backgrounded')
    expect(text.indexOf('User Backgrounded')).toBeLessThan(text.indexOf('Agent Backgrounded'))
  })

  test('no filter line is offered, since bare letters are actions', () => {
    const text = render([proc()]).join('\n')
    expect(text).not.toContain('Filter')
    expect(text).not.toContain('type to search')
  })

  test('hints match agy Keyboard: bar format with two-space separation and exact labels', () => {
    const lines = render([proc()])
    expect(lines[lines.length - 1])
      .toBe('Keyboard: ↑/↓ Navigate  ←/→ Page  enter View output  k Kill Task  x Remove Task From List')
  })

  test('navigation onto a finished task keeps agy static Keyboard: hint bar and renders completed (exit 0)', () => {
    const processes = [
      proc({ task_id: 'a', started_at_ms: 2000 }),
      proc({ task_id: 'b', started_at_ms: 1000, command: 'finished command', status: 'completed', exit_code: 0 }),
    ]
    const onLive = render(processes, 0)
    expect(onLive[onLive.length - 1])
      .toBe('Keyboard: ↑/↓ Navigate  ←/→ Page  enter View output  k Kill Task  x Remove Task From List')
    expect(onLive.join('\n')).toContain('finished command')
    expect(onLive.join('\n')).toContain('completed (exit 0)')
    const onFinished = render(processes, 1)
    expect(onFinished[onFinished.length - 1])
      .toBe('Keyboard: ↑/↓ Navigate  ←/→ Page  enter View output  k Kill Task  x Remove Task From List')
  })

  test('selected row uses accent > marker and plain command without full-row highlight background fill', () => {
    const state = createBackgroundPanelState([
      proc({ task_id: 'a', command: 'bendbox ls', status: 'completed', exit_code: 0, started_at_ms: new Date(2026, 3, 17, 11, 25, 48).getTime() }),
    ])
    const rawLines = buildSelectorRegionLines(state, 100, 24)
    const row = rawLines.find(line => stripAnsi(line).includes('bendbox ls'))!
    // Must not apply any ANSI background escape (48;2;... or 48;5;...)
    expect(row).not.toMatch(/\x1b\[[0-9;]*48;/)
    expect(stripAnsi(row).startsWith('> ● [11:25:48] bendbox ls')).toBe(true)
    expect(stripAnsi(row).trimEnd()).toEndWith('completed (exit 0)')
  })

  test('the focused row uses > ● [HH:MM:SS] <cmd> with right-aligned status', () => {
    const started = new Date(2026, 3, 17, 14, 32, 5).getTime()
    const lines = render([proc({ command: 'bun run dev', started_at_ms: started })])
    const row = lines.find(l => l.includes('bun run dev'))
    expect(row).toBeDefined()
    expect(row!.startsWith('> ● [14:32:05] bun run dev')).toBe(true)
    expect(row!.trimEnd()).toEndWith('running')
  })

  test('an empty panel renders No background tasks. and offers Keyboard: esc Cancel', () => {
    const lines = render([])
    expect(lines[1]).toBe('Tasks')
    expect(lines).toContain('  No background tasks.')
    expect(lines[lines.length - 1]).toBe('Keyboard: esc Cancel')
  })

  test('overflowing task lists show agy pagination indicator [start-end of total items] and scale to half terminal height', () => {
    const tasks = Array.from({ length: 89 }, (_, i) => proc({
      task_id: `t-${i}`,
      command: `task ${i}`,
      status: 'completed',
      exit_code: 0,
      started_at_ms: 1_700_000_000_000 + (100 - i) * 1000,
    }))
    const state = createBackgroundPanelState(tasks)
    // On a 62-row terminal, agy allocates 31 lines (30 visible rows + pagination line).
    const lines = buildSelectorRegionLines(state, 120, 62).map(stripAnsi)
    expect(lines.some(l => l === '  [1-29 of 89 items]')).toBe(true)
    expect(lines.some(l => l === 'Keyboard: ↑/↓ Navigate  ←/→ Page  enter View output  k Kill Task  x Remove Task From List')).toBe(true)
  })

  test('Task Details uses agy structured header, divider, Output section, and Go Back hint', () => {
    const output = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join('\n')
    const state = createBackgroundOutputState(proc(), output)
    const lines = buildBackgroundOutputRegionLines(state, 100, 24).map(stripAnsi)

    expect(lines.some(l => l.startsWith('Task Details'))).toBe(true)
    expect(lines.some(line => line.trim() === 'line 30')).toBe(true)
    expect(lines.some(line => line.trim() === 'line 1')).toBe(false)
    expect(lines.join('\n')).toContain('esc Go Back')
    expect(lines.every(line => line.length <= 100)).toBe(true)

    const short = buildBackgroundOutputRegionLines(state, 100, 12).map(stripAnsi)
    expect(short.length).toBeLessThan(lines.length)
    expect(short.some(line => line.trim() === 'line 30')).toBe(true)
  })

  test('Task Details footer uses agy Keyboard: bar with Scroll, Page, and Kill Task only when live', () => {
    for (const status of ['running', 'completed'] as const) {
      const state = createBackgroundOutputState(proc({ status }), 'hello')
      const lines = buildBackgroundOutputRegionLines(state, 120, 30).map(stripAnsi)
      const footer = lines.find(line => line.includes('esc Go Back'))
      expect(footer).toBeDefined()
      expect(footer).toContain('Keyboard: ↑/↓ Scroll  ←/→ Page')
      if (status === 'running') expect(footer).toContain('k Kill Task')
      else expect(footer).not.toContain('Kill Task')
    }
  })

  test('Task Details shows one complete Command, Status, Type, Started, divider, and Output', () => {
    const command = 'cd /repo && pytest -q tests/ > /tmp/test.log 2>&1; tail -3 /tmp/test.log; git diff --check'
    const started = new Date(2026, 3, 17, 9, 15, 22).getTime()
    const state = createBackgroundOutputState(
      proc({ command, origin: 'user', status: 'completed', exit_code: 0, started_at_ms: started }),
      '2619 passed\ndiff-ok',
    )
    const lines = buildBackgroundOutputRegionLines(state, 120, 30).map(stripAnsi)
    const text = lines.join('\n')
    expect(text).toContain('Task Details')
    expect(text.split('cd /repo').length - 1).toBe(1)
    expect(text).toContain(`Command: ${command}`)
    expect(text).toContain('Status:  ● completed')
    expect(text).toContain('Type:    User')
    expect(text).toContain('Started: 2026-04-17 09:15:22')
    expect(text).toContain('Output')
    expect(text).toContain('2619 passed')
    expect(text).toContain('diff-ok')
  })

  test('Task Details renders (no output) when stdout/stderr is empty', () => {
    const state = createBackgroundOutputState(proc({ command: 'sleep 10' }), '')
    const lines = buildBackgroundOutputRegionLines(state, 80, 24).map(stripAnsi)
    expect(lines).toContain('  Output')
    expect(lines).toContain('  (no output)')
  })

  test('Task Details includes multi-line commands aligned under Command: before Output', () => {
    const process = proc({ command: 'printf hello\nprintf world' })
    const state = createBackgroundOutputState(process, 'hello\nworld')
    const plain = buildBackgroundOutputRegionLines(state, 80, 30).map(stripAnsi)
    expect(plain).toContain('  Command: printf hello')
    expect(plain).toContain('           printf world')
    expect(plain).toContain('  Status:  ● running')
    expect(plain).toContain('  Type:    Agent')
    expect(plain).toContain('  Output')
    expect(plain).toContain('  hello')
    expect(plain).toContain('  world')
  })

  test('huge command metadata never pushes activity or navigation off screen', () => {
    const command = 'echo ' + 'long-argument '.repeat(1200)
    for (const rows of [10, 12, 24, 40]) {
      const state = createBackgroundOutputState(proc({ command }), 'latest output')
      const lines = buildBackgroundOutputRegionLines(state, 60, rows).map(stripAnsi)
      expect(lines.length).toBeLessThanOrEqual(rows)
      expect(lines.every(text => text.length <= 60)).toBe(true)
      expect(lines).toContain('  latest output')
      expect(lines.join('\n')).toContain('esc')
      const commandView = { ...state, scrollOffset: 0 }
      expect(buildBackgroundOutputRegionLines(commandView, 60, rows).length).toBeLessThanOrEqual(rows)
    }
  })

  test('scrolling reaches every wrapped command row including later commands', () => {
    const command = "python3 - <<'PY'\nprint('fixture')\n\nPY\nchrome --screenshot=" + 'x'.repeat(160)
    const state = createBackgroundOutputState(proc({ command }), 'fixture created')
    const rows = backgroundOutputRows(state, 40)
    expect(rows.some(r => r.includes('chrome'))).toBe(true)
    expect(rows.join('\n')).toContain('--screenshot=')
    for (let offset = 0; offset < rows.length; offset++) {
      const view = { ...state, scrollOffset: offset }
      const lines = buildBackgroundOutputRegionLines(view, 40, 12).map(stripAnsi)
      expect(lines.length).toBeLessThanOrEqual(12)
      expect(lines.some(l => l.startsWith('Task Details'))).toBe(true)
    }
  })

  test('the overlay keeps one height at every scroll position', () => {
    const output = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`).join('\n')
    const state = createBackgroundOutputState(proc(), output)
    const following = buildBackgroundOutputRegionLines(state, 100, 24).map(stripAnsi)
    const viewport = backgroundOutputViewport(state, 100, 24)
    expect(viewport.height).toBe(14)
    expect(following.some(line => line.trim() === 'line 60')).toBe(true)
    expect(following.join('\n')).toContain(`(${viewport.start + 1}–${viewport.end} of ${viewport.body.length} lines) · ↑ to scroll back`)

    for (const offset of [0, 1, 5, viewport.body.length - viewport.height - 1]) {
      const lines = buildBackgroundOutputRegionLines({ ...state, scrollOffset: offset }, 100, 24).map(stripAnsi)
      expect(lines).toHaveLength(following.length)
      expect(lines.join('\n')).toContain(`Paused · (${offset + 1}–${offset + viewport.height} of ${viewport.body.length} lines)`)
    }
    const top = buildBackgroundOutputRegionLines({ ...state, scrollOffset: 0 }, 100, 24).map(stripAnsi)
    expect(top).toContain('  Command: sleep 30')
    const bottom = buildBackgroundOutputRegionLines({ ...state, scrollOffset: 10_000 }, 100, 24).map(stripAnsi)
    expect(bottom).toEqual(following)
  })

  test('a short body has no scroll range and reports no position', () => {
    const state = createBackgroundOutputState(proc(), 'hello\nworld')
    const viewport = backgroundOutputViewport(state, 100, 24)
    expect(scrollBackgroundOutput(viewport, 'up')).toBeUndefined()
    expect(scrollBackgroundOutput(viewport, 'home')).toBeUndefined()
    expect(formatOutputPosition(viewport)).toBe('')
    const lines = buildBackgroundOutputRegionLines(state, 100, 24).map(stripAnsi)
    expect(lines.join('\n')).not.toContain('Paused')
  })

  test('scroll keys are clamped to the body and hand back to the tail at the bottom', () => {
    const output = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`).join('\n')
    const state = createBackgroundOutputState(proc(), output)
    const following = backgroundOutputViewport(state, 100, 24)
    const maxStart = following.body.length - following.height
    expect(following.start).toBe(maxStart)

    expect(scrollBackgroundOutput(following, 'up')).toBe(maxStart - 1)
    expect(scrollBackgroundOutput(following, 'page-up')).toBe(maxStart - (following.height - 1))
    expect(scrollBackgroundOutput(following, 'home')).toBe(0)
    expect(scrollBackgroundOutput(following, 'command')).toBe(0)
    expect(scrollBackgroundOutput(following, 'down')).toBeUndefined()

    const top = backgroundOutputViewport({ ...state, scrollOffset: 0 }, 100, 24)
    expect(scrollBackgroundOutput(top, 'up')).toBe(0)
    expect(scrollBackgroundOutput(top, 'page-up')).toBe(0)
    expect(scrollBackgroundOutput(top, 'down')).toBe(1)
    expect(scrollBackgroundOutput(top, 'end')).toBeUndefined()

    const nearBottom = backgroundOutputViewport({ ...state, scrollOffset: maxStart - 1 }, 100, 24)
    expect(scrollBackgroundOutput(nearBottom, 'down')).toBeUndefined()
    expect(scrollBackgroundOutput(nearBottom, 'page-down')).toBeUndefined()
  })

  test('capped-output warning stays pinned above a noisy tail', () => {
    const output = Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join('\n')
    const state = createBackgroundOutputState(proc({ output_file_truncated: true }), output)
    const lines = buildBackgroundOutputRegionLines(state, 100, 12).map(stripAnsi)

    expect(lines.some(line => line.includes('output file was capped'))).toBe(true)
    expect(lines.some(line => line.trim() === 'line 30')).toBe(true)
  })

  test('a narrow terminal cuts the command, never the status', () => {
    const processes = [
      proc({
        task_id: 'a',
        started_at_ms: 2000,
        command: 'cd /tmp && cargo fmt --all && cargo clippy -p databend-storages-common-cache -- -D warnings 2>&1 | head',
      }),
      proc({
        task_id: 'b',
        started_at_ms: 1000,
        status: 'failed',
        exit_code: 2,
        command: `S="-o BatchMode=yes -o IdentityAgent=none -o ServerAliveInterval=60"; ssh $S db0 'cd bench && ./run.sh sf100'`,
      }),
    ]
    for (const columns of [110, 72, 48]) {
      const state = createBackgroundPanelState(processes, ['a'])
      const lines = buildSelectorRegionLines(state, columns, 24).map(stripAnsi)
      const first = lines.find(l => l.includes('cd /tmp'))
      const second = lines.find(l => l.includes('S="-o'))
      expect(first?.trimEnd()).toEndWith('running  ◷ waiting')
      expect(second?.trimEnd()).toEndWith('completed (exit 2)')
      expect(second).toContain('...')
      expect(lines.every(l => l.length <= columns)).toBe(true)
    }
  })

  test('a multi-line command stays on one row with flattened command text', () => {
    const lines = render([proc({ command: 'tail -f log\n| grep err' })])
    const row = lines.find(l => l.includes('tail -f log | grep err'))
    expect(row).toBeDefined()
  })
})
