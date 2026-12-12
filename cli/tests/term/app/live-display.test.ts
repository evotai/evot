import { expect, test } from 'bun:test'
import type { UIAssistantBlock } from '../../../src/render/message-types.js'
import { ActivityLabel, liveSlots, liveTimeline } from '../../../src/term/app/run/live-display.js'
import { completedAssistantContent } from '../../../src/term/app/run/assistant-content.js'
import { createInitialState } from '../../../src/term/app/run/state.js'
import { createStreamMachineState, reduceRunEvent } from '../../../src/term/app/run/stream.js'
import { createSpinnerState } from '../../../src/term/widgets/spinner.js'

const request = { type: 'text', text: 'starting', contentIndex: 0 } as const
const thought = { type: 'thinking', text: 'partial', contentIndex: 1 } as const
const tool = { type: 'tool_call', contentIndex: 2, toolCall: { id: 't', name: 'read', status: 'queued', args: { path: 'a' } } } as const

test('compact mode keeps live reasoning visible and hides only incomplete tool drafts', () => {
  const draft = [request, thought, tool]
  expect(liveTimeline(draft, false)).toEqual([request, thought])
  expect(liveTimeline([request, thought], false)).toEqual([request, thought])
  expect(liveTimeline(draft, true)).toBe(draft)
  const calls: UIAssistantBlock[] = [request, { ...tool, toolCall: { ...tool.toolCall, status: 'running' } },
    { ...tool, contentIndex: 3, toolCall: { ...tool.toolCall, id: 'second', status: 'done' } }]
  expect(liveTimeline(calls, false)).toEqual(calls.slice(0, 2))
  calls[1] = { ...tool, toolCall: { ...tool.toolCall, status: 'error' } }
  expect(liveTimeline(calls, false)).toBe(calls)
})

test('stable labels never outlive their owner, phase or running tool', () => {
  const label = new ActivityLabel()
  expect(label.select(1, 'thinking', 'Read', 0)).toBe('Read')
  expect(label.select(1, 'thinking', 'Reading', 1499)).toBe('Read')
  expect(label.select(1, 'thinking', 'Reading files', 1500)).toBe('Reading files')
  expect(label.select(1, 'executing', 'Checking', 1510)).toBe('Checking')
  expect(label.select(1, 'executing', 'New tool', 1520, false)).toBe('New tool')
  expect(label.select(2, 'executing', 'New run', 1530)).toBe('New run')
  expect(label.select(2, 'retrying', undefined, 1540)).toBeUndefined()
})

test('the ask, btw, idle and passive background surfaces do not stack duplicate cards', () => {
  const input = { active: false, steps: [], covered: false, typingCommand: false, hasBtw: false, hasActivity: false, backgroundOnly: false, hasActiveItems: false }
  expect(liveSlots(input).card).toBe('idle')
  expect(liveSlots({ ...input, hasBtw: true }).card).toBe('btw')
  expect(liveSlots({ ...input, hasBtw: true, covered: true }).card).toBeNull()
  expect(liveSlots({ ...input, typingCommand: true }).card).toBeNull()
  expect(liveSlots({ ...input, hasActiveItems: true, hasActivity: true, backgroundOnly: true })).toMatchObject({ card: null, activity: false })
})

test('the final snapshot corrects the text and tool arguments, reuses stable blocks and removes drafts', () => {
  const fixed = completedAssistantContent([request, { type: 'tool_call', id: 't', name: 'read', input: { path: 'b' } },
    { type: 'text', text: 'corrected' }], [request, thought, tool, { ...request, contentIndex: 3, text: 'discarded suffix' }])
  expect(fixed[0]).toBe(request)
  expect(fixed[1]).toMatchObject({ contentIndex: 1, toolCall: { args: { path: 'b' }, argsComplete: true } })
  expect(fixed[2]).toEqual({ contentIndex: 2, type: 'text', text: 'corrected' })
  expect(fixed).toHaveLength(3)
})

test('late heartbeats and duplicate finishes cannot repaint or count a settled sibling twice', () => {
  let state = createStreamMachineState(createInitialState('model', '/tmp'), createSpinnerState())
  const emit = (kind: string, payload: Record<string, unknown>) => {
    const update = reduceRunEvent(state, { kind, payload, event_id: 'e', run_id: 'r', session_id: 's', turn: 1, created_at: '' }, { termRows: 24 })
    state = update.state
    return update
  }
  emit('assistant_completed', { content: ['a', 'b'].map(id => ({ type: 'tool_call', id, name: 'read', input: { path: id } })) })
  const done = { tool_call_id: 'b', tool_name: 'read', content: 'done', is_error: false }
  emit('tool_finished', done)
  const prior = state.appState
  expect(emit('tool_progress', { ...done, text: 'late' }).rerenderStatus).toBe(false)
  expect(emit('tool_finished', done).rerenderStatus).toBe(false)
  expect(state.appState).toBe(prior)
  const committed = emit('tool_finished', { ...done, tool_call_id: 'a' }).commitLines
  expect(committed.filter(l => l.toolCard?.first).map(l => l.text)).toEqual(['◫ read  a', '◫ read  b'])
  expect(committed.filter(l => l.cardRow?.role === 'status').map(l => l.text)).toEqual(['  ✓ · 1 line', '  ✓ · 1 line'])
  expect(state.appState.currentRunStats.toolCallCount).toBe(2)
})
