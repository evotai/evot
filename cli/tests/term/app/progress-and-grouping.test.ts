import { describe, expect, test } from 'bun:test'
import stripAnsi from 'strip-ansi'
import type { UIAssistantBlock, UIMessage, UIToolCall } from '../../../src/render/message-types.js'
import { assistantContentToOutputLines } from '../../../src/render/assistant.js'
import { transcriptToMessages } from '../../../src/session/transcript.js'
import {
  advanceLiveProgress,
  countSteps,
  deriveLiveSteps,
  extractStepsFromToolCall,
  foldMessagesIntoChecklist,
  formatStepProgressLabel,
  isStepTrayOpen,
  latestChecklistFromMessages,
  normalizeStepTitle,
  parseActiveStepsFromSummary,
  stepTrayWindowRange,
  liveProgressFrom,
  type StepItem,
} from '../../../src/term/app/progress/step-tray.js'
import { createInitialState } from '../../../src/term/app/run/state.js'
import { createStreamMachineState, reduceRunEvent } from '../../../src/term/app/run/stream.js'
import { BackgroundTerminals } from '../../../src/term/app/background/background-terminals.js'
import { buildStepTrayBlocks } from '../../../src/term/viewmodel/step-tray.js'
import { blocksToLines } from '../../../src/term/viewmodel/types.js'
import { createSpinnerState, formatSpinnerLine, setSpinnerPhase } from '../../../src/term/widgets/spinner.js'
import { createBackgroundOutputState } from '../../../src/term/app/background/background-panel.js'
import { buildBackgroundOutputRegionLines } from '../../../src/term/viewmodel/selector.js'

function toolBlock(index: number, call: Partial<UIToolCall> & { id: string; name: string }): UIAssistantBlock {
  return {
    type: 'tool_call',
    contentIndex: index,
    toolCall: {
      args: {},
      status: 'done',
      ...call,
    },
  }
}

test('steering skips fold into one neutral notice without swallowing real failures', () => {
  const result = 'Not run: the user sent a new message before this call started. Re-issue it after reading that message if it is still needed.'
  const content = ['edit', 'edit', 'read', 'bash'].map((name, i) =>
    toolBlock(i, { id: `s${i}`, name, status: 'error', durationMs: 0, result }))
  const compact = assistantContentToOutputLines(content)
  expect(compact).toHaveLength(1)
  expect(compact[0]?.toolCard?.state).toBe('skipped')
  expect(compact[0]?.text).toContain('Skipped 4 tool calls')
  const expanded = assistantContentToOutputLines(content, true)
  expect(expanded.filter(line => line.toolCard?.first)).toHaveLength(4)
  expect(expanded.every(line => line.toolCard?.state === 'skipped')).toBe(true)
  const failure = toolBlock(4, { id: 'bad', name: 'edit', status: 'error', durationMs: 0, result: 'Not run: path missing' })
  const cards = assistantContentToOutputLines([...content, failure]).filter(line => line.toolCard?.first)
  expect(cards.map(line => line.toolCard?.state)).toEqual(['skipped', 'error'])
})

describe('stepTray (`update_steps`)', () => {
  test('auto-opens while running with incomplete steps and collapses when all done/skipped or idle', () => {
    const running: StepItem[] = [
      { title: 'Inspect schema', status: 'done' },
      { title: 'Run migration', status: 'in_progress' },
      { title: 'Verify rows', status: 'pending' },
    ]
    expect(isStepTrayOpen(running, true)).toBe(true)
    expect(isStepTrayOpen(running, false)).toBe(false)

    const allDone: StepItem[] = [
      { title: 'Inspect schema', status: 'done' },
      { title: 'Run migration', status: 'done' },
      { title: 'Skip optional bench', status: 'skipped' },
    ]
    expect(isStepTrayOpen(allDone, true)).toBe(false)
    expect(countSteps(allDone)).toEqual({ total: 3, done: 2, skipped: 1, inProgress: 0, failed: 0 })
  })

  test('sliding window shows all <= 7 steps and windows around in_progress when > 7', () => {
    const seven = Array.from({ length: 7 }, (_, i): StepItem => ({
      title: `Step ${i + 1}`,
      status: i === 3 ? 'in_progress' : i < 3 ? 'done' : 'pending',
    }))
    expect(stepTrayWindowRange(seven)).toEqual({ start: 0, end: 7, earlier: 0, more: 0 })

    const ten = Array.from({ length: 10 }, (_, i): StepItem => ({
      title: `Step ${i + 1}`,
      status: i === 5 ? 'in_progress' : i < 5 ? 'done' : 'pending',
    }))
    expect(stepTrayWindowRange(ten)).toEqual({ start: 0, end: 10, earlier: 0, more: 0 })

    const rendered = blocksToLines(buildStepTrayBlocks(ten, true, 80)).map(stripAnsi).join('\n')
    expect(rendered).toContain('5/10 steps')
    expect(rendered).toContain('✓ Step 1')
    expect(rendered).toContain('● Step 6')
    expect(rendered).toContain('○ Step 10')
    expect(rendered).not.toContain('more')
    expect(rendered).not.toContain('earlier')
  })

  test('renders agy step glyphs (✓ ● ○ – ✗) and skipped/failed counts', () => {
    const steps: StepItem[] = [
      { title: 'A', status: 'done' },
      { title: 'B', status: 'in_progress' },
      { title: 'C', status: 'pending' },
      { title: 'D', status: 'skipped' },
      { title: 'E', status: 'failed' },
    ]
    const rendered = blocksToLines(buildStepTrayBlocks(steps, true, 80)).map(stripAnsi).join('\n')
    expect(rendered).toContain('   1/5 steps · 1 skipped · 1 failed')
    expect(rendered).toContain('  ⎿  ✓ A')
    expect(rendered).toContain('     ● B')
    expect(rendered).toContain('     ○ C')
    expect(rendered).toContain('     – D')
    expect(rendered).toContain('     ✗ E')
  })

  test('attaches tree rows directly beneath unified spinner header when attachToSpinner is true', () => {
    const steps: StepItem[] = [
      { title: 'Run baseline benchmark', status: 'in_progress' },
      { title: 'Implement fix', status: 'pending' },
      { title: 'Verify tests', status: 'pending' },
    ]
    const prefix = formatStepProgressLabel(steps)
    expect(prefix).toBe('0/3 steps')

    const spin = setSpinnerPhase(createSpinnerState(), 'executing', 'read')
    const spinnerRow = stripAnsi(formatSpinnerLine(spin, spin.phaseStartedAt + 1200, undefined, { stepPrefix: prefix }))
    expect(spinnerRow).toContain('0/3 steps · Reading…')
    expect(spinnerRow).not.toContain('⡇')

    const blocks = buildStepTrayBlocks(steps, true, 80, { attachToSpinner: true })
    expect(blocks).toHaveLength(1)
    expect(blocks[0]!.marginTop).toBe(0)
    const rows = blocksToLines(blocks).map(stripAnsi)
    expect(rows).toEqual([
      '  ⎿  ● Run baseline benchmark',
      '     ○ Implement fix',
      '     ○ Verify tests',
    ])

    // Windowed tray anchors the tree corner on the leading `earlier` marker.
    const ten = Array.from({ length: 10 }, (_, i): StepItem => ({
      title: `Step ${i + 1}`,
      status: i === 5 ? 'in_progress' : i < 5 ? 'done' : 'pending',
    }))
    const fullRows = blocksToLines(buildStepTrayBlocks(ten, true, 80, { attachToSpinner: true })).map(stripAnsi)
    expect(fullRows).toHaveLength(10)
    expect(fullRows[0]).toBe('  ⎿  ✓ Step 1')
    expect(fullRows[5]).toBe('     ● Step 6')
    expect(fullRows[9]).toBe('     ○ Step 10')
    const small = (maxRows: number) => blocksToLines(buildStepTrayBlocks(ten, true, 40, { attachToSpinner: true, maxRows })).map(stripAnsi)
    expect(small(1)).toEqual(['  ⎿  ● Step 6'])
    expect(small(0)).toEqual([])
  })

  test('restores latest checklist on resume, ignores errors, shadows completed plans, and reads compaction snapshot', () => {
    const asst = (id: string, blocks: UIAssistantBlock[]): UIMessage => ({
      id, role: 'assistant', text: '', timestamp: 1, content: blocks,
    })
    const initial: StepItem[] = [
      { title: 'Inspect code', status: 'done' },
      { title: 'Patch runner', status: 'in_progress' },
    ]
    const revised: StepItem[] = [
      { title: 'Inspect code', status: 'done' },
      { title: 'Patch runner', status: 'done' },
      { title: 'Add regression test', status: 'in_progress' },
    ]
    const history: UIMessage[] = [
      asst('m1', [toolBlock(0, { id: 'c1', name: 'update_steps', details: { steps: initial } })]),
      asst('m2', [toolBlock(0, { id: 'c2', name: 'update_steps', details: { steps: revised } })]),
      asst('m3', [toolBlock(0, { id: 'c3', name: 'update_steps', status: 'error', args: { steps: [{ title: 'Bad', status: 'pending' }] } })]),
    ]
    expect(latestChecklistFromMessages(history)).toEqual(revised)

    // A newer fully done/skipped checklist shadows the older incomplete one so the tray stays closed.
    const finished: StepItem[] = [
      { title: 'Inspect code', status: 'done' },
      { title: 'Skip optional bench', status: 'skipped' },
    ]
    expect(latestChecklistFromMessages([
      ...history,
      asst('m4', [toolBlock(0, { id: 'c4', name: 'update_steps', details: { steps: finished } })]),
    ])).toEqual(finished)

    // Falls back to `# Active Steps` emitted in a compaction summary when prior calls were compacted away.
    const compacted: UIMessage[] = [{
      id: 'cmp-1',
      role: 'system',
      text: '',
      timestamp: 2,
      compaction: {
        reason: 'threshold',
        summary: '## Goal\nShip fix.\n\n# Active Steps\n\n- [done] Inspect code\n- [in_progress] Patch runner\n- [pending] Run checks',
        tokensBefore: 1000,
        tokensAfter: 200,
        messagesBefore: 10,
        messagesAfter: 2,
      },
    }]
    expect(latestChecklistFromMessages(compacted)).toEqual([
      { title: 'Inspect code', status: 'done' },
      { title: 'Patch runner', status: 'in_progress' },
      { title: 'Run checks', status: 'pending' },
    ])

    // A fresh prompt must not resurrect a previous request's unfinished checklist.
    const nextRequest: UIMessage[] = [
      ...history,
      { id: 'u-next', role: 'user', text: 'Push to main now', timestamp: 3 },
      asst('m5', []),
    ]
    expect(latestChecklistFromMessages(nextRequest)).toEqual([])
  })

  test('deriveLiveSteps rolls back to turn baseline when a speculative update_steps call fails validation', () => {
    const baseline: StepItem[] = [{ title: 'Existing step', status: 'in_progress' }]
    const tooMany = Array.from({ length: 13 }, (_, i) => ({ title: `S${i}`, status: 'pending' }))
    expect(deriveLiveSteps(baseline, [
      { id: 'c1', name: 'update_steps', args: { steps: tooMany }, status: 'running' },
    ])).toBe(baseline)

    expect(deriveLiveSteps(baseline, [
      { id: 'c2', name: 'update_steps', args: { steps: [{ title: 'Temp', status: 'pending' }] }, status: 'error' },
    ])).toBe(baseline)
  })

  test('mid-run messages keep the accepted checklist until a revision replaces it', () => {
    const steps: StepItem[] = [{ title: 'Audit code', status: 'done' }, { title: 'Patch bug', status: 'in_progress' }]
    const history = transcriptToMessages([
      { type: 'user', text: 'Fix bug' },
      { type: 'assistant', content: [{ type: 'tool_call', id: 's1', name: 'update_steps', input: { steps } }] },
      { type: 'tool_result', tool_call_id: 's1', content: 'OK' },
      { type: 'user', text: 'Any news?', provenance: { mid_run: true } },
      { type: 'user', text: 'Also test it', provenance: { mid_run: true } },
    ])
    expect(history.slice(-2).map(m => m.role)).toEqual(['user', 'user'])
    const tracker = liveProgressFrom(latestChecklistFromMessages(history))
    const reply = advanceLiveProgress(tracker, [], [{ type: 'text', contentIndex: 0, text: 'Answering' }])
    expect(reply.steps).toEqual(steps)
    expect(isStepTrayOpen(reply.steps, true)).toBe(true)
    const revised = [...steps, { title: 'Test fix', status: 'pending' }]
    const update = toolBlock(0, { id: 's2', name: 'update_steps', details: { steps: revised } })
    expect(advanceLiveProgress(reply, [[update]], []).steps).toEqual(revised)
  })

  test('normalizeStepTitle strips leading numbering/labels for speculative tool_started updates', () => {
    expect(normalizeStepTitle('1. Inspect schema')).toBe('Inspect schema')
    expect(normalizeStepTitle('Step 2: Run migration')).toBe('Run migration')
    expect(normalizeStepTitle('0.1 Verify rows')).toBe('Verify rows')
    expect(normalizeStepTitle('P0 - Ship fix')).toBe('Ship fix')
  })

  test('advanceLiveProgress latches committed steps when turn flush clears liveContent and supports dynamic re-planning', () => {
    const initial = liveProgressFrom([])
    const v1Block = toolBlock(0, {
      id: 's1',
      name: 'update_steps',
      status: 'running',
      args: { steps: [{ title: '1. Audit code', status: 'in_progress' }, { title: '2. Patch bug', status: 'pending' }] },
    })
    // Speculative tool_started renders normalized titles immediately without changing baseSteps.
    const started = advanceLiveProgress(initial, [], [v1Block])
    expect(started.baseSteps).toEqual([])
    expect(started.steps).toEqual([
      { title: 'Audit code', status: 'in_progress' },
      { title: 'Patch bug', status: 'pending' },
    ])

    // Once the final tool of the turn settles and flushes to committedContent (leaving liveContent empty),
    // accepted steps stay latched instead of reverting to [].
    const v1Committed = toolBlock(0, {
      id: 's1',
      name: 'update_steps',
      status: 'done',
      details: { steps: started.steps },
    })
    const flushed = advanceLiveProgress(started, [[v1Committed]], [])
    expect(flushed.steps).toEqual(started.steps)
    expect(flushed.baseSteps).toEqual(started.steps)

    // Mid-run steering inserts a new step dynamically; a failed update_steps rolls back cleanly.
    const revised: StepItem[] = [
      { title: 'Audit code', status: 'done' },
      { title: 'Add guard for empty input', status: 'in_progress' },
      { title: 'Patch bug', status: 'pending' },
    ]
    const v2Committed = toolBlock(0, { id: 's2', name: 'update_steps', status: 'done', details: { steps: revised } })
    const replanned = advanceLiveProgress(flushed, [[v2Committed]], [])
    expect(replanned.steps).toEqual(revised)

    const failedBlock = toolBlock(0, {
      id: 's3',
      name: 'update_steps',
      status: 'error',
      args: { steps: [{ title: 'Broken', status: 'pending' }] },
    })
    expect(advanceLiveProgress(replanned, [[failedBlock]], []).steps).toEqual(revised)

    // Final call marking every step done latches cleanly and collapses the tray.
    const doneSteps = revised.map(step => ({ ...step, status: 'done' as const }))
    const doneCommitted = toolBlock(0, { id: 's4', name: 'update_steps', status: 'done', details: { steps: doneSteps } })
    const completed = advanceLiveProgress(replanned, [[doneCommitted]], [])
    expect(isStepTrayOpen(completed.steps, true)).toBe(false)
  })

  test('only complete calls preview a plan; retraction or interruption restores the accepted list', () => {
    const baseline = liveProgressFrom([{ title: 'Read', status: 'in_progress' }])
    const steps = [{ title: 'Read', status: 'done' }, { title: 'Test', status: 'in_progress' }]
    const call = { id: 'plan', name: 'update_steps', status: 'queued' as const, args: { steps } }
    const partial = toolBlock(0, call)
    const decoded = toolBlock(0, { ...call, argsComplete: true })
    expect(advanceLiveProgress(baseline, [], [partial])).toBe(baseline)
    const preview = advanceLiveProgress(baseline, [], [decoded])
    expect(preview.steps).toEqual(steps)
    expect(preview.baseSteps).toBe(baseline.steps)
    expect(advanceLiveProgress(preview, [], []).steps).toBe(baseline.steps)
    expect(advanceLiveProgress(preview, [[decoded]], []).steps).toBe(baseline.steps)
    // Interrupting while a preview is shown must roll back to baseSteps when flushed.
    const interrupted = toolBlock(0, { ...call, argsComplete: true, status: 'error', result: 'Interrupted' })
    expect(advanceLiveProgress(preview, [[interrupted]], []).steps).toBe(baseline.steps)
  })

  test('parseActiveStepsFromSummary normalizes step labels and foldMessagesIntoChecklist tracks external batches', () => {
    expect(parseActiveStepsFromSummary('# Active Steps\n\n- [done] 1. Inspect code\n- [in_progress] Step 2: Patch bug')).toEqual([
      { title: 'Inspect code', status: 'done' },
      { title: 'Patch bug', status: 'in_progress' },
    ])

    const initial: StepItem[] = [{ title: 'Inspect code', status: 'in_progress' }]
    const revised: StepItem[] = [
      { title: 'Inspect code', status: 'done' },
      { title: 'Patch bug', status: 'in_progress' },
    ]
    const midRunBatch: UIMessage[] = [
      { id: 'u1', role: 'user', midRun: true, text: 'also check tests', timestamp: 1 },
      { id: 'a1', role: 'assistant', text: '', timestamp: 2, content: [toolBlock(0, { id: 'c2', name: 'update_steps', details: { steps: revised } })] },
    ]
    expect(foldMessagesIntoChecklist(initial, midRunBatch)).toEqual(revised)

    const freshBatch: UIMessage[] = [
      { id: 'u2', role: 'user', text: 'start a completely new task', timestamp: 3 },
    ]
    expect(foldMessagesIntoChecklist(revised, freshBatch)).toEqual([])
  })

  test('progress meta-tool start does not clobber sibling tool label on the spinner', () => {
    let state = createStreamMachineState(createInitialState('model', '/tmp'), createSpinnerState())
    state = reduceRunEvent(state, {
      kind: 'tool_started',
      payload: { tool_call_id: 't1', tool_name: 'read', args: { path: 'a.ts' } },
    }, { termRows: 24 }).state
    expect(state.spinnerState.toolName).toBe('read')

    state = reduceRunEvent(state, {
      kind: 'tool_started',
      payload: { tool_call_id: 't2', tool_name: 'update_steps', args: { steps: [{ title: 'Read file', status: 'in_progress' }] } },
    }, { termRows: 24 }).state
    expect(state.spinnerState.toolName).toBe('read')
  })

  test('BackgroundTerminals.startWakeLoop refreshes immediately when waitForProcessWake signals readiness', async () => {
    let resolveWake: ((value: boolean) => void) | null = null
    let woken = 0
    let pending = 0
    const bg = new BackgroundTerminals({
      client: {
        backgroundProcesses: () => [],
        stopBackgroundProcess: async () => null,
        stopAllBackgroundProcesses: async () => [],
        backgroundForegroundProcesses: () => 0,
        backgroundForegroundProcessesForMessage: () => 0,
        blockingTaskWaits: () => 0,
        pendingProcessWakeNotifications: () => pending,
        releaseBlockingTaskWaits: () => 0,
        killAllBackgroundProcessesNow: () => 0,
        waitForProcessWake: () => new Promise<boolean>(resolve => { resolveWake = resolve }),
      },
      sessionId: () => 'sess-1',
      commit: () => {},
      requestRender: () => {},
      errorText: err => String(err),
      readOutput: () => '',
      openPanel: () => {},
      updatePanel: () => {},
      panelOpen: () => false,
      panelState: () => null,
      runInFlight: () => false,
      queuedMessages: () => 0,
      overlayBlocking: () => false,
      wakeForNotifications: () => { woken++; pending = 0 },
    })

    const stop = bg.startWakeLoop(10, 1000)
    await new Promise(resolve => setTimeout(resolve, 10))
    pending = 1
    resolveWake?.(true)
    await new Promise(resolve => setTimeout(resolve, 20))
    stop()
    expect(woken).toBe(1)
  })

  test('extracts steps from validated details; the status line shows the action, never update_focus', () => {
    const stepsCall: UIToolCall = {
      id: 'c1', name: 'update_steps', args: {}, status: 'done',
      result: 'OK', details: { steps: [{ title: 'Merge branch', status: 'in_progress' }] },
    }
    expect(extractStepsFromToolCall(stepsCall)).toEqual([{ title: 'Merge branch', status: 'in_progress' }])

    const spin = setSpinnerPhase(createSpinnerState(), 'executing', 'bash')
    const line = stripAnsi(formatSpinnerLine(spin, spin.phaseStartedAt + 3000, undefined, { stepPrefix: '1/3 steps' }))
    expect(line).toContain('1/3 steps · ')
    expect(line).not.toContain('Inspecting')
  })

  test('thinking phase keeps the concise Thinking label on the spinner', () => {
    const spin = setSpinnerPhase(createSpinnerState(), 'thinking')
    const at = spin.phaseStartedAt + 1000
    expect(stripAnsi(formatSpinnerLine(spin, at))).toContain('Thinking…')
  })
})

describe('progress meta-tool filtering', () => {
  test('keeps independent commands while hiding progress meta-tools in compact mode', () => {
    const blocks: UIAssistantBlock[] = [
      toolBlock(0, { id: 'u1', name: 'update_focus', args: { focus: 'Checking cluster' } }),
      toolBlock(1, { id: 'b1', name: 'bash', args: { command: 'echo first' } }),
      toolBlock(2, { id: 'b2', name: 'bash', args: { command: 'echo second' } }),
    ]

    const compact = assistantContentToOutputLines(blocks, false)
    const compactText = compact.map(l => l.text).join('\n')
    expect(compact.filter(line => line.toolCard?.first)).toHaveLength(2)
    expect(compactText).toContain('echo first')
    expect(compactText).toContain('echo second')
    expect(compactText).not.toContain('update focus')

    // Expanded view (`ctrl+o`) reveals progress meta-tools as well.
    const expanded = assistantContentToOutputLines(blocks, true)
    expect(expanded.map(l => l.text).join('\n')).toContain('update focus')
  })

  test('user-origin background task shows Type: User in detail view', () => {
    const state = createBackgroundOutputState({
      task_id: 'usr-1234-5678',
      kind: 'shell',
      origin: 'user',
      command: 'cargo test',
      cwd: '/repo',
      output_path: '/tmp/u.log',
      status: 'running',
      exit_code: null,
      started_at_ms: new Date(2026, 3, 17, 10, 30, 3).getTime(),
      elapsed_ms: 5000,
      output_file_truncated: false,
      stopped_by_user: false,
    }, 'running tests…', true)
    const rendered = buildBackgroundOutputRegionLines(state, 90, 24).map(stripAnsi).join('\n')
    expect(rendered).toContain('Type:    User')
    expect(rendered).toContain('cargo test')
  })
})
