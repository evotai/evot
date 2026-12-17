import { describe, test, expect } from 'bun:test'
import {
  extractSessionTasks,
  formatCronLabel,
  formatTimerLabel,
  mergeSessionTasks,
} from '../../../src/term/app/background/session-tasks.js'
import type { BackgroundProcess, TranscriptItem } from '../../../src/native/index.js'

function liveProc(overrides: Partial<BackgroundProcess> = {}): BackgroundProcess {
  return {
    task_id: 'task-99',
    kind: 'shell',
    origin: 'agent',
    command: 'cargo test',
    cwd: '/repo',
    output_path: '/tmp/task-99.log',
    status: 'running',
    exit_code: null,
    started_at_ms: 1_700_000_500_000,
    elapsed_ms: 4000,
    output_file_truncated: false,
    stopped_by_user: false,
    ...overrides,
  }
}

describe('formatTimerLabel & formatCronLabel (Rust/agy parity)', () => {
  test('formats timer labels identically to Rust format_timer_label', () => {
    expect(formatTimerLabel(30)).toBe('30s timer')
    expect(formatTimerLabel(150)).toBe('2m 30s timer')
    expect(formatTimerLabel(360)).toBe('6m timer')
    expect(formatTimerLabel(5400)).toBe('1h 30m timer')
    expect(formatTimerLabel(3600)).toBe('1h timer')
  })

  test('formats cron labels identically to Rust format_cron_label', () => {
    expect(formatCronLabel('*/5 * * * *')).toBe('cron (every 5m)')
    expect(formatCronLabel('0 * * * *')).toBe('cron (hourly)')
    expect(formatCronLabel('0 9 * * *')).toBe('cron (daily at 09:00)')
    expect(formatCronLabel('CRON_TZ=UTC 30 8 * * *')).toBe('cron (daily at 08:30, UTC)')
  })
})

describe('extractSessionTasks (agy IsBackgroundTaskStep parity)', () => {
  test('extracts foreground bash commands with exit codes, timestamps, and inline output', () => {
    const transcript: TranscriptItem[] = [
      {
        type: 'assistant',
        timestamp: 1_700_000_010_000,
        content: [
          { type: 'tool_call', id: 'tc-1', name: 'bash', input: { command: 'bendbox ls' } },
          { type: 'tool_call', id: 'tc-2', name: 'Bash', input: { command: 'cargo clippy' } },
          { type: 'tool_call', id: 'tc-3', name: 'bash', input: { command: 'git push' } },
          { type: 'tool_call', id: 'tc-4', name: 'read', input: { path: 'Cargo.toml' } },
        ],
      },
      {
        type: 'tool_result',
        tool_call_id: 'tc-1',
        tool_name: 'bash',
        content: 'default  running\nwh1  running',
        is_error: false,
        details: { task_id: 'task-1', started_at_ms: 1_700_000_011_000, elapsed_ms: 120, exit_code: 0, success: true },
      },
      {
        type: 'tool_result',
        tool_call_id: 'tc-2',
        tool_name: 'bash',
        content: 'Exit code: 101\nerror[E0308]: mismatched types',
        is_error: false,
        details: { exit_code: 101, success: false },
      },
      {
        type: 'tool_result',
        tool_call_id: 'tc-3',
        tool_name: 'bash',
        content: 'Cancelled',
        is_error: true,
        details: null,
      },
      {
        type: 'tool_result',
        tool_call_id: 'tc-4',
        tool_name: 'read',
        content: '[package]',
        is_error: false,
        details: null,
      },
    ]

    const history = extractSessionTasks(transcript)
    expect(history.tasks).toHaveLength(3)

    expect(history.tasks[0]).toMatchObject({
      task_id: 'task-1',
      kind: 'shell',
      origin: 'agent',
      command: 'bendbox ls',
      status: 'completed',
      exit_code: 0,
      started_at_ms: 1_700_000_011_000,
      elapsed_ms: 120,
    })
    expect(history.inlineOutput.get('task-1')).toBe('default  running\nwh1  running')

    // Legacy transcript without details.started_at_ms falls back to assistant.timestamp and strips synthetic Exit code header.
    expect(history.tasks[1]).toMatchObject({
      task_id: 'tc-2',
      kind: 'shell',
      command: 'cargo clippy',
      status: 'completed',
      exit_code: 101,
      started_at_ms: 1_700_000_010_000,
    })
    expect(history.inlineOutput.get('tc-2')).toBe('error[E0308]: mismatched types')

    expect(history.tasks[2]).toMatchObject({
      task_id: 'tc-3',
      kind: 'shell',
      command: 'git push',
      status: 'killed',
      exit_code: null,
      stopped_by_user: true,
    })
  })

  test('reconciles backgrounded shells and schedules with <task-notification> and manage_task', () => {
    const now = 1_700_000_500_000
    const transcript: TranscriptItem[] = [
      {
        type: 'assistant',
        timestamp: 1_700_000_100_000,
        content: [
          { type: 'tool_call', id: 'tc-bg', name: 'bash', input: { command: 'bendbox sh wh1 -- cargo test', run_in_background: true } },
          { type: 'tool_call', id: 'tc-timer', name: 'schedule', input: { duration_seconds: 360, prompt: 'Check build status' } },
          { type: 'tool_call', id: 'tc-cron', name: 'schedule', input: { cron: '*/5 * * * *', prompt: 'Poll CI' } },
          { type: 'tool_call', id: 'tc-stale-bg', name: 'bash', input: { command: 'tail -f old.log', run_in_background: true } },
        ],
      },
      {
        type: 'tool_result',
        tool_call_id: 'tc-bg',
        tool_name: 'bash',
        content: 'Command is running in the background.',
        is_error: false,
        details: { task_id: 'task-10', status: 'running', backgrounded: true, output_path: '/tmp/task-10.log', started_at_ms: 1_700_000_101_000 },
      },
      {
        type: 'tool_result',
        tool_call_id: 'tc-timer',
        tool_name: 'schedule',
        content: 'Successfully scheduled one-shot timer.',
        is_error: false,
        details: { task_id: 'task-11', kind: 'timer', command: '6m timer', duration_seconds: 360, prompt: 'Check build status', started_at_ms: 1_700_000_102_000, status: 'running' },
      },
      {
        type: 'tool_result',
        tool_call_id: 'tc-cron',
        tool_name: 'schedule',
        content: 'Successfully scheduled cron job.',
        is_error: false,
        details: { task_id: 'task-12', kind: 'cron', command: 'cron (every 5m)', cron: '*/5 * * * *', prompt: 'Poll CI', started_at_ms: 1_700_000_103_000, status: 'running' },
      },
      {
        type: 'tool_result',
        tool_call_id: 'tc-stale-bg',
        tool_name: 'bash',
        content: 'Command is running in the background.',
        is_error: false,
        details: { task_id: 'task-13', status: 'running', backgrounded: true, output_path: '/tmp/task-13.log', started_at_ms: 1_700_000_104_000 },
      },
      {
        type: 'user',
        text: [
          '<task-notification>\n<task-id>task-10</task-id>\n<status>failed</status>\n<exit-code>101</exit-code>\n<summary>Background command failed</summary>\n<output-file>/tmp/task-10.log</output-file>\n<output>test failed: assertion</output>\n</task-notification>',
          '<task-notification>\n<task-id>task-11</task-id>\n<status>completed</status>\n<summary>Timer "6m timer" fired</summary>\n<prompt>Check build status</prompt>\n</task-notification>',
        ].join('\n'),
      },
      {
        type: 'assistant',
        timestamp: 1_700_000_200_000,
        content: [
          { type: 'tool_call', id: 'tc-kill', name: 'manage_task', input: { action: 'kill', task_id: 'task-12' } },
        ],
      },
      {
        type: 'tool_result',
        tool_call_id: 'tc-kill',
        tool_name: 'manage_task',
        content: 'Killed task-12',
        is_error: false,
        details: { action: 'kill', task_id: 'task-12', status: 'killed', stopped_by_user: true },
      },
    ]

    const history = extractSessionTasks(transcript, now)
    expect(history.tasks).toHaveLength(4)

    const bg = history.tasks.find(t => t.task_id === 'task-10')!
    expect(bg).toMatchObject({ kind: 'shell', status: 'failed', exit_code: 101, output_path: '/tmp/task-10.log' })
    expect(history.inlineOutput.get('task-10')).toBe('test failed: assertion')

    const timer = history.tasks.find(t => t.task_id === 'task-11')!
    expect(timer).toMatchObject({ kind: 'timer', command: '6m timer', status: 'completed', exit_code: null, timer_prompt: 'Check build status' })

    const cron = history.tasks.find(t => t.task_id === 'task-12')!
    expect(cron).toMatchObject({ kind: 'cron', command: 'cron (every 5m)', status: 'killed', exit_code: null })

    // A backgrounded process from an earlier session with no terminal notice is treated as cancelled, never running.
    const stale = history.tasks.find(t => t.task_id === 'task-13')!
    expect(stale).toMatchObject({ kind: 'shell', status: 'killed', exit_code: null })
  })
})

describe('mergeSessionTasks', () => {
  test('live ProcessManager entries override historical transcript entries by task_id without duplication', () => {
    const transcript: TranscriptItem[] = [
      {
        type: 'assistant',
        timestamp: 1_700_000_100_000,
        content: [
          { type: 'tool_call', id: 'tc-1', name: 'bash', input: { command: 'cargo test', run_in_background: true } },
          { type: 'tool_call', id: 'tc-2', name: 'bash', input: { command: 'bendbox ls' } },
        ],
      },
      {
        type: 'tool_result',
        tool_call_id: 'tc-1',
        tool_name: 'bash',
        content: 'Running in background',
        is_error: false,
        details: { task_id: 'task-99', status: 'running', backgrounded: true, started_at_ms: 1_700_000_101_000 },
      },
      {
        type: 'tool_result',
        tool_call_id: 'tc-2',
        tool_name: 'bash',
        content: 'default running',
        is_error: false,
        details: { task_id: 'task-100', exit_code: 0, success: true, started_at_ms: 1_700_000_102_000 },
      },
    ]

    const history = extractSessionTasks(transcript)
    const merged = mergeSessionTasks([liveProc({ task_id: 'task-99', status: 'running', command: 'cargo test' })], history)

    expect(merged.map(t => t.task_id)).toEqual(['task-99', 'task-100'])
    expect(merged[0]!.status).toBe('running')
    expect(merged[1]!.status).toBe('completed')
    expect(merged[1]!.exit_code).toBe(0)
  })
})
