import { describe, expect, test } from 'bun:test'
import type { OutputLine } from '../../../src/render/output.js'
import { createInitialState } from '../../../src/term/app/run/state.js'
import { createStreamMachineState, liveDisplayContent, reduceRunEvent, releaseHeldWork, type StreamMachineState } from '../../../src/term/app/run/stream.js'
import { Committer } from '../../../src/term/screen/committer.js'
import { createSpinnerState } from '../../../src/term/widgets/spinner.js'

const ctx = { termRows: 40 }

function turn(state: StreamMachineState, id: string, name: string, args: Record<string, unknown>, text?: string) {
  const commit: OutputLine[] = []
  const step = (kind: string, payload: Record<string, unknown>) => {
    const update = reduceRunEvent(state, { kind, payload } as never, ctx)
    state = update.state
    commit.push(...update.commitLines)
  }
  step('turn_started', {})
  step('assistant_completed', {
    content: [...(text ? [{ type: 'text', text }] : []), { type: 'tool_call', id, name, input: args }],
    stop_reason: 'tool_use',
  })
  step('tool_started', { tool_call_id: id, tool_name: name, args })
  step('tool_finished', { tool_call_id: id, tool_name: name, content: 'ok', is_error: false, duration_ms: 5 })
  return { state, commit }
}

const texts = (lines: readonly OutputLine[]) => lines.map(line => line.text).join('\n')

describe('the work between two replies stays one open card across turns', () => {
  test('calls of consecutive turns join one live card and commit with the next reply', () => {
    const first = turn(createStreamMachineState(createInitialState('model', '/tmp'), createSpinnerState()), 'r1', 'read', { activity: 'Reading config', path: 'a.ts' }, 'Let me check.')
    // The reply settles; its call stays open in the live region.
    expect(texts(first.commit)).toContain('Let me check.')
    expect(texts(first.commit)).not.toContain('Reading config')
    expect(first.state.heldWork).toHaveLength(1)

    const second = turn(first.state, 'b1', 'bash', { activity: 'Running tests', command: 'make test' })
    expect(second.commit).toEqual([])
    expect(liveDisplayContent(second.state)).toHaveLength(2)

    const final = reduceRunEvent(second.state, {
      kind: 'assistant_completed',
      payload: { content: [{ type: 'text', text: 'All green.' }], stop_reason: 'end_turn' },
    } as never, ctx)
    const committed = texts(final.commitLines)
    expect(committed).toContain('Worked  1 read, 1 command')
    expect(committed).toContain('Reading config')
    expect(committed).toContain('Running tests')
    expect(committed.indexOf('Worked')).toBeLessThan(committed.indexOf('All green.'))
    expect(final.state.heldWork).toEqual([])
    // Each turn's content still reaches the transcript tail on its own.
    expect(final.committedContent).toHaveLength(1)
  })

  test('any other commit releases the open work first, so order is kept', () => {
    const held = turn(createStreamMachineState(createInitialState('model', '/tmp'), createSpinnerState()),
      'r1', 'read', { activity: 'Reading config', path: 'a.ts' })
    let machine: StreamMachineState = held.state
    const compactLines: OutputLine[] = []
    const committer = new Committer({
      compactLines, expandedLines: [], isExpanded: () => false, columns: () => 80,
      logLines: () => {}, requestRender: () => {}, invalidateHistory: () => {},
      drainLive: () => {
        if (!machine.heldWork.length) return null
        const released = releaseHeldWork(machine)
        machine = released.state
        return { compact: released.lines, expanded: released.expandedLines ?? released.lines }
      },
    })
    committer.system('steer', 'steered message')
    const shown = texts(compactLines)
    expect(shown.indexOf('Reading config')).toBeGreaterThanOrEqual(0)
    expect(shown.indexOf('Reading config')).toBeLessThan(shown.indexOf('steered message'))
    expect(machine.heldWork).toEqual([])
  })
})
