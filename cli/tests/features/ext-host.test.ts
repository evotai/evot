import { describe, expect, test } from 'bun:test'
import {
  dispatchHostToolCall,
  HOST_TOOL_SPECS,
  type AskUserAnswer,
  type AskUserParams,
  type HostToolCall,
} from '../../src/features/host-tools.js'

const answers: AskUserAnswer[] = [
  { header: 'Choice', question: 'Which option?', answer: 'First' },
]

async function collect(_params: AskUserParams): Promise<AskUserAnswer[]> {
  return answers
}

describe('host tool dispatch', () => {
  test('registers ask_user as the built-in host tool and rejects unknown host tools', async () => {
    expect(HOST_TOOL_SPECS.map(spec => spec.name)).toEqual(['ask_user'])
    const unknown: HostToolCall = {
      tool_name: 'unknown_host_tool',
      tool_call_id: 'unknown-1',
      arguments: {},
    }
    const response = await dispatchHostToolCall(unknown, collect)
    expect(response.is_error).toBe(true)
    expect(response.content[0]?.text).toContain('Unknown host tool')
  })

  test('dispatches ask_user and handles aliases, cancellation, and errors', async () => {
    const response = await dispatchHostToolCall({
      tool_name: 'ask_user', tool_call_id: 'c1', arguments: { questions: [] },
    }, collect)
    expect(response.is_error).toBe(false)
    expect(response.content[0]?.text).toContain('Which option? → First')

    const alias = await dispatchHostToolCall({
      tool_name: 'AskUser', tool_call_id: 'c2', arguments: { questions: [] },
    }, collect)
    expect(alias.is_error).toBe(false)

    const cancelled = await dispatchHostToolCall({
      tool_name: 'ask_user', tool_call_id: 'c3', arguments: { questions: [] },
    }, async () => null)
    expect(cancelled.is_error).toBe(true)

    const failed = await dispatchHostToolCall({
      tool_name: 'ask_user', tool_call_id: 'c4', arguments: { questions: [] },
    }, async () => { throw new Error('kaboom') })
    expect(failed.content[0]?.text).toBe('kaboom')
  })
})
