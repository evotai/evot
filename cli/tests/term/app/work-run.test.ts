import { expect, test } from 'bun:test'
import { createInitialState } from '../../../src/term/app/run/state.js'
import { createStreamMachineState, reduceRunEvent } from '../../../src/term/app/run/stream.js'
import { createSpinnerState } from '../../../src/term/widgets/spinner.js'
import { messagesToOutputLines } from '../../../src/render/history.js'
import type { UIMessage } from '../../../src/render/message-types.js'

test('finished tools commit before the next turn and never reappear in later commits', () => {
  let state = createStreamMachineState(createInitialState('model', '/tmp'), createSpinnerState())
  const history: UIMessage[] = []
  const step = (kind: string, payload: Record<string, unknown>) => {
    const update = reduceRunEvent(state, { kind, payload } as never, { termRows: 40 })
    state = update.state
    for (const content of update.committedContent) history.push({ role: 'assistant', text: '', content, id: String(history.length), timestamp: 1 })
    return update.commitLines.map(line => line.text)
  }
  const lines: string[] = []
  for (const id of ['first', 'second']) {
    expect(step('turn_started', {})).toEqual([])
    const args = { activity: 'Checking sources', path: `${id}.ts` }
    step('assistant_completed', { content: [{ type: 'tool_call', id, name: 'read', input: args }], stop_reason: 'tool_use' })
    step('tool_started', { tool_call_id: id, tool_name: 'read', args })
    const committed = step('tool_finished', { tool_call_id: id, tool_name: 'read', content: 'ok', is_error: false })
    expect(committed).toEqual([`◫ read  ${id}.ts`, '  ✓ · 1 line', '  ok'])
    lines.push(...committed)
    expect(state.appState.currentAssistantContent).toEqual([])
  }
  expect(messagesToOutputLines(history).map(line => line.text)).toEqual(lines)
  expect(step('assistant_completed', { content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' }).join('')).not.toContain('.ts')
})
