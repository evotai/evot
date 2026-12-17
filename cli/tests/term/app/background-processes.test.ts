import { describe, test, expect } from 'bun:test'
import {
  backgroundProcessFingerprint,
  decideSessionSwitch,
  runningBackgroundCount,
  SETTLED_SNAPSHOT_LINE_WIDTH,
  SETTLED_SNAPSHOT_TAIL_LINES,
  settledOutputSnapshot,
  shouldWakeForNotifications,
  stopAllMessage,
  stopOneMessage,
} from '../../../src/term/app/background/background-processes.js'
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
    ...overrides,
  }
}

describe('settledOutputSnapshot', () => {
  test('keeps only the tail lines and says how many were hidden', () => {
    const output = Array.from({ length: SETTLED_SNAPSHOT_TAIL_LINES + 3 }, (_, i) => `line ${i}`).join('\n')
    const block = settledOutputSnapshot(proc({ status: 'completed', exit_code: 0 }), output)
    expect(block).toContain('… 3 earlier lines')
    expect(block).not.toContain('line 2\n')
    expect(block).toContain(`line ${SETTLED_SNAPSHOT_TAIL_LINES + 2}`)
    expect(block).toContain('/tmp/out.txt')
  })

  test('caps a single huge line so one JSON blob cannot fill the screen', () => {
    // An extracted web page arrives as one minified JSON line of several
    // thousand characters: a line budget alone would let it wrap for pages.
    const long = `{"content": "${'x'.repeat(5000)}"}`
    const block = settledOutputSnapshot(proc({ status: 'completed', exit_code: 0 }), `ok\n${long}`)
    const bodyLines = block.split('\n').filter(line => line.startsWith('    '))
    for (const line of bodyLines) {
      expect(line.length).toBeLessThanOrEqual(SETTLED_SNAPSHOT_LINE_WIDTH + 4)
    }
    expect(block).toContain(' ... ')
    expect(block).toContain('{"content"')
  })
})

describe('shouldWakeForNotifications', () => {
  const ready = {
    pending: 1,
    hasSession: true,
    runInFlight: false,
    queuedMessages: 0,
    overlayBlocking: false,
  }

  test('wakes when a queued notice has nobody else to carry it', () => {
    expect(shouldWakeForNotifications(ready)).toBe(true)
  })

  test('does not wake while a run or queued message already owns the turn', () => {
    expect(shouldWakeForNotifications({ ...ready, runInFlight: true })).toBe(false)
    expect(shouldWakeForNotifications({ ...ready, queuedMessages: 1 })).toBe(false)
  })
})

describe('runningBackgroundCount', () => {
  test('counts only backgrounded work', () => {
    // A foreground command is already visible as a running tool card, so
    // counting it in the footer would report the same command twice.
    expect(runningBackgroundCount([
      proc({ status: 'running' }),
      proc({ status: 'running_foreground' }),
      proc({ status: 'completed' }),
    ])).toBe(1)
  })

  test('is zero for an empty list', () => {
    expect(runningBackgroundCount([])).toBe(0)
  })
})

describe('backgroundProcessFingerprint', () => {
  test('ignores elapsed time so a ticking clock does not force re-renders', () => {
    const before = backgroundProcessFingerprint([proc({ elapsed_ms: 1000 })])
    const after = backgroundProcessFingerprint([proc({ elapsed_ms: 90_000 })])
    expect(after).toBe(before)
  })

  test('changes when status or exit code moves', () => {
    const running = backgroundProcessFingerprint([proc()])
    expect(backgroundProcessFingerprint([proc({ status: 'completed', exit_code: 0 })]))
      .not.toBe(running)
  })
})

describe('decideSessionSwitch', () => {
  test('unrelated commands are never gated', () => {
    expect(decideSessionSwitch({ command: '/model', running: 3, warnedFor: null }))
      .toEqual({ kind: 'proceed' })
  })

  test('switching is free when nothing runs in the background', () => {
    expect(decideSessionSwitch({ command: '/new', running: 0, warnedFor: null }))
      .toEqual({ kind: 'proceed' })
  })

  test('first attempt warns and names the escape hatch', () => {
    const decision = decideSessionSwitch({ command: '/new', running: 2, warnedFor: null })
    expect(decision.kind).toBe('warn')
    if (decision.kind !== 'warn') return
    expect(decision.running).toBe(2)
    expect(decision.message).toContain('2 background terminals still running')
    expect(decision.message).toContain('repeat /new to switch anyway')
  })

  test('repeating the same command proceeds, so a wedged task cannot trap the user', () => {
    expect(decideSessionSwitch({ command: '/new', running: 2, warnedFor: '/new' }))
      .toEqual({ kind: 'proceed' })
  })

  test('a warning for one command does not clear the gate for another', () => {
    expect(decideSessionSwitch({ command: '/resume', running: 1, warnedFor: '/new' }).kind)
      .toBe('warn')
  })

  test('singular wording for a single task', () => {
    const decision = decideSessionSwitch({ command: '/new', running: 1, warnedFor: null })
    if (decision.kind !== 'warn') throw new Error('expected a warning')
    expect(decision.message).toContain('1 background terminal still running')
  })
})

describe('stop messages', () => {
  test('stopAllMessage pluralizes and reports an empty stop', () => {
    expect(stopAllMessage(0)).toBe('  No background terminals running.')
    expect(stopAllMessage(1)).toBe('  ■ Stopped 1 background terminal.')
    expect(stopAllMessage(3)).toBe('  ■ Stopped 3 background terminals.')
  })

  test('stopOneMessage confirms a terminated task', () => {
    expect(stopOneMessage(proc({ status: 'killed' })))
      .toBe('  ■ Stopped 028deb34  sleep 30')
  })

  test('a task that outlived the stop timeout is not reported as stopped', () => {
    // The engine keeps such a task's notification pending, so the UI must not
    // claim success either.
    expect(stopOneMessage(proc({ status: 'running' })))
      .toBe('  ● 028deb34 did not stop within the timeout and is still running  sleep 30')
  })

  test('step-linked short task IDs and cron schedules render cleanly without 8-char truncation', async () => {
    const { settledNoticeCard } = await import('../../../src/term/app/background/background-processes.js')
    const { formatTimerConditionBrief, shortTaskId } = await import('../../../src/render/task-label.js')
    const { createBackgroundOutputState } = await import('../../../src/term/app/background/background-panel.js')
    const { buildActiveItems } = await import('../../../src/term/app/background/active-items.js')
    const { buildBackgroundOutputRegionLines } = await import('../../../src/term/viewmodel/selector.js')
    const stripAnsi = (await import('strip-ansi')).default

    expect(shortTaskId('task-5385')).toBe('task-5385')
    expect(shortTaskId('sess-a/task-12345')).toBe('task-12345')
    expect(stopOneMessage(proc({ task_id: 'task-5385', status: 'killed' }))).toBe('  ■ Stopped task-5385  sleep 30')
    expect(settledNoticeCard(proc({ task_id: 'task-12345', status: 'completed', exit_code: 0 })).summary)
      .toBe('  ✓ completed in background · exit 0 · task-12345')
    expect(settledNoticeCard(proc({ task_id: 'task-12345', kind: 'cron', status: 'killed', stopped_by_user: true })).summary)
      .toBe('  ■ cron task-12345 was cancelled by the user')
    expect(formatTimerConditionBrief('task-12345')).toBe('cancels on task-12345')
    const cronProc = proc({
      task_id: 'task-12345',
      kind: 'cron',
      command: 'cron (every 5m)',
      cron_expression: '*/5 * * * *',
      cron_iterations: 2,
      cron_max_iterations: 5,
      timer_prompt: 'Check CI',
      is_daemon: true,
    })
    expect(buildActiveItems([cronProc])[0]).toMatchObject({ id: 'task-12345', kind: 'cron', label: 'cron (every 5m) · Check CI', statusText: 'daemon' })
    const detail = buildBackgroundOutputRegionLines(createBackgroundOutputState(cronProc, ''), 90, 20)
      .map(stripAnsi).join('\n')
    expect(detail).toContain('Scheduled cron · task-12345')
    expect(detail).toContain('*/5 * * * * (daemon)')
    expect(detail).toContain('Iterations: 2/5')
  })

  test('timed_out tasks decode cleanly alongside running crons and cron detail skips output file watching', async () => {
    const { decodeResult, backgroundProcesses } = await import('../../../src/native/contracts/results.js')
    const { BackgroundTerminals } = await import('../../../src/term/app/background/background-terminals.js')

    const decoded = decodeResult(JSON.stringify([
      proc({ task_id: 'task-1', status: 'timed_out', exit_code: null, stopped_by_user: false }),
      proc({
        task_id: 'task-2',
        kind: 'cron',
        command: 'cron (hourly)',
        cwd: '',
        output_path: '',
        status: 'running',
        stopped_by_user: false,
        cron_expression: '0 * * * *',
        timer_prompt: 'Inspect production',
        is_daemon: true,
      }),
    ]), backgroundProcesses)
    expect(decoded).toHaveLength(2)

    let readCalls = 0
    let watchCalls = 0
    let panel: unknown = null
    const ctrl = new BackgroundTerminals({
      client: {
        backgroundProcesses: () => decoded,
        stopBackgroundProcess: async () => null,
        stopAllBackgroundProcesses: async () => [],
        backgroundForegroundProcesses: () => 0,
        backgroundForegroundProcessesForMessage: () => 0,
        blockingTaskWaits: () => 0,
        pendingProcessWakeNotifications: () => 0,
        releaseBlockingTaskWaits: () => 0,
        killAllBackgroundProcessesNow: () => 0,
      },
      sessionId: () => 'sess-1',
      commit: () => {},
      requestRender: () => {},
      errorText: err => String(err),
      readOutput: () => { readCalls++; return '' },
      watchOutput: () => { watchCalls++; return () => {} },
      openPanel: next => { panel = next },
      updatePanel: next => { panel = next },
      panelOpen: () => panel !== null,
      panelState: () => panel as never,
    })

    ctrl.refresh(false)
    expect(ctrl.activeItems().map(i => i.id)).toEqual(['task-2'])
    expect(ctrl.runningCount()).toBe(1)
    expect(ctrl.waitingCount()).toBe(0)
    expect(ctrl.openTaskDetail('task-2', true)).toBe(true)
    expect(readCalls).toBe(0)
    expect(watchCalls).toBe(0)
  })

  test('pressing r in cron detail view or /tasks triggers immediate execution and wakes the session', async () => {
    const { BackgroundTerminals } = await import('../../../src/term/app/background/background-terminals.js')
    const { backgroundPanelHints, createBackgroundOutputState, decideBackgroundPanelAction } = await import('../../../src/term/app/background/background-panel.js')

    const cron = proc({
      task_id: 'task-7',
      kind: 'cron',
      command: 'cron (every 30m)',
      cwd: '',
      output_path: '',
      status: 'running',
      stopped_by_user: false,
      cron_expression: '*/30 * * * *',
      timer_prompt: 'Scan production logs',
      is_daemon: true,
    })

    expect(decideBackgroundPanelAction({ type: 'char', char: 'r' }, { id: 'task-7', live: true, kind: 'cron' })).toEqual({
      kind: 'run-now',
      taskId: 'task-7',
    })
    expect(decideBackgroundPanelAction({ type: 'char', char: 'r' }, { id: 'sh-1', live: true, kind: 'shell' })).toEqual({
      kind: 'none',
    })
    expect(backgroundPanelHints({ id: 'task-7', live: true, kind: 'cron' }, 1).map(h => h.action)).toContain('run now')
    expect(createBackgroundOutputState(cron, '', true).hints.map(h => h.action)).toContain('run now')

    let pendingWake = 0
    let wakeCalls = 0
    let triggerCalls = 0
    const committed: string[] = []
    let panel: unknown = null
    const ctrl = new BackgroundTerminals({
      client: {
        backgroundProcesses: () => [cron],
        stopBackgroundProcess: async () => null,
        triggerBackgroundSchedule: (_sid, id) => {
          triggerCalls++
          pendingWake = 1
          return id === 'task-7' ? cron : null
        },
        stopAllBackgroundProcesses: async () => [],
        backgroundForegroundProcesses: () => 0,
        backgroundForegroundProcessesForMessage: () => 0,
        blockingTaskWaits: () => 0,
        pendingProcessWakeNotifications: () => pendingWake,
        releaseBlockingTaskWaits: () => 0,
        killAllBackgroundProcessesNow: () => 0,
      },
      sessionId: () => 'sess-1',
      commit: (_slot, text) => { committed.push(text) },
      requestRender: () => {},
      errorText: err => String(err),
      readOutput: () => '',
      openPanel: next => { panel = next },
      updatePanel: next => { panel = next },
      panelOpen: () => panel !== null,
      panelState: () => panel as never,
      wakeForNotifications: () => { wakeCalls++ },
      runInFlight: () => false,
      queuedMessages: () => 0,
      overlayBlocking: () => false,
    })

    ctrl.refresh(false)
    expect(ctrl.openTaskDetail('task-7', true)).toBe(true)
    expect(panel).not.toBeNull()
    expect(ctrl.handlePanelKey({ type: 'char', char: 'r' })).toBe(true)
    expect(panel).toBeNull()
    expect(triggerCalls).toBe(1)
    expect(wakeCalls).toBe(1)
    expect(committed[0]).toContain('Triggered task-7 now')
  })
})
