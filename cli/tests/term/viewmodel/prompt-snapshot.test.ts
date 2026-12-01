import { describe, expect, test } from 'bun:test'
import { promptFromSnapshot, type PromptSnapshot } from '../../../src/term/viewmodel/prompt-snapshot.js'
import { createEditorState, insertText } from '../../../src/term/input/editor.js'
import { createInitialState } from '../../../src/term/app/run/state.js'
import { applyEvent } from '../../../src/term/app/run/reducer.js'
import { buildPromptFooterBlocks } from '../../../src/term/viewmodel/prompt-footer.js'

function snapshot(): PromptSnapshot {
  return {
    editor: createEditorState(), session: createInitialState('shared', '/work'),
    active: true, logMode: false,
    dashboardUrl: null, exitHint: false, columns: 80, rows: 24, gitBranch: 'main', backgroundProcessCount: 2,
    config: {
      provider: 'second', protocol: 'openai', envPath: '', hasApiKey: true, baseUrl: null, thinkingLevel: 'high',
      availableModels: [
        { provider: 'first', model: 'shared', spec: 'first:shared' },
        { provider: 'second', model: 'shared', spec: 'second:shared', thinking_levels: ['off', 'low', 'high'] },
        { provider: 'first', model: 'target', spec: 'first:target', thinking_levels: ['medium', 'high'] },
      ],
    },
  }
}

function footerText(input: PromptSnapshot): string {
  return buildPromptFooterBlocks(promptFromSnapshot(input))
    .flatMap(block => block.lines.flatMap(line => line.spans.map(span => span.text))).join('')
}

describe('prompt snapshot projection', () => {
  test('provider follows the active pair, not the first same-named model', () => {
    const input = snapshot()
    const output = promptFromSnapshot(input)
    expect(output.provider).toBe('second')
    expect(output.model).toBe('shared')
    expect(output.thinkingLevel).toBe('high')
    expect(output.lines).toBe(input.editor.lines)
  })

  test('shows the receiving model while busy and the live selection with its own effort when idle', () => {
    const input = snapshot()
    input.columns = 140
    input.session.lastCallModel = { model: 'target', provider: 'first', thinkingLevel: 'medium' }
    const running = promptFromSnapshot({ ...input, busy: true })
    expect(running).toMatchObject({ model: 'target', provider: 'first', thinkingLevel: 'medium' })
    const idle = promptFromSnapshot({ ...input, busy: false })
    expect(idle).toMatchObject({ model: 'shared', provider: 'second', thinkingLevel: 'high', thinkingLevels: ['off', 'low', 'high'] })
    const footer = footerText({ ...input, busy: false })
    expect(footer).not.toContain('last:')
    expect(footer).not.toContain('next:')
    expect(footer).toContain('shared • ')
    expect(footer).toContain(' high')
    input.config!.thinkingLevel = 'low'
    expect(footerText({ ...input, busy: false })).toContain(' low')
  })

  test('manual selection after a run shows the newly selected model and effort without last/next', () => {
    const input = snapshot()
    input.columns = 140
    const event = { event_id: 'e', run_id: 'r', session_id: 's', turn: 1, created_at: '' }
    const started = applyEvent(createInitialState('shared', '/work'), {
      ...event, kind: 'llm_call_started', payload: {
        turn: 1, attempt: 0, injected_count: 0, model: 'shared', provider: 'second', thinking_level: 'low',
        message_count: 1, message_bytes: 10, system_prompt_tokens: 0, tool_count: 0,
      },
    })
    const switched = applyEvent(started, {
      ...event, kind: 'llm_call_started', payload: {
        turn: 2, attempt: 0, injected_count: 0, model: 'target', provider: 'first', thinking_level: 'medium',
        message_count: 2, message_bytes: 20, system_prompt_tokens: 0, tool_count: 0,
      },
    })
    const finished = applyEvent(switched, {
      ...event, kind: 'run_finished', payload: {
        text: '', usage: { input: 0, output: 0 }, turn_count: 2, duration_ms: 1, transcript_count: 0,
      },
    })
    input.session = { ...finished, model: 'shared' }
    input.config = { ...input.config!, provider: 'second', thinkingLevel: 'high' }
    expect(promptFromSnapshot(input)).toMatchObject({ model: 'shared', thinkingLevel: 'high', thinkingLevels: ['off', 'low', 'high'] })
    const footer = footerText(input)
    expect(footer).not.toContain('last:')
    expect(footer).not.toContain('next:')
    expect(footer).toContain('shared • ')
    expect(footer).toContain(' high')
  })

  test('shows the changed effort immediately while an older request is streaming', () => {
    const input = { ...snapshot(), columns: 140, busy: true }
    input.session.lastCallModel = { model: 'shared', provider: 'second', thinkingLevel: 'low' }
    expect(promptFromSnapshot(input).thinkingLevel).toBe('high')
    expect(footerText(input)).toContain(' high')
    input.config!.thinkingLevel = 'off'
    expect(footerText(input)).toContain(' off')
    expect(promptFromSnapshot({ ...input, logMode: true }).thinkingLevel).toBe('low')
  })

  test('hides effort for a different route without selectable levels', () => {
    const input = { ...snapshot(), columns: 140, busy: true }
    input.session.lastCallModel = { model: 'shared', provider: 'first', thinkingLevel: 'off' }
    expect(promptFromSnapshot(input).thinkingLevel).toBe('')
    expect(footerText(input)).not.toContain('thinking off')
  })

  test('background hint and placeholder use the same editor snapshot', () => {
    const input = snapshot()
    expect(promptFromSnapshot(input).backgroundPanelDownAvailable).toBe(true)
    input.editor = insertText(input.editor, 'draft')
    const output = promptFromSnapshot(input)
    expect(output.placeholder).toBe(false)
    expect(output.backgroundPanelDownAvailable).toBe(false)
    expect(output.backgroundProcessCount).toBe(2)
  })

  test('idle footer uses the synced window with the last context usage', () => {
    const input = { ...snapshot(), columns: 140 }
    input.session.sessionTokens = { ...input.session.sessionTokens, contextTokens: 88_600, contextWindow: 1_000_000 }
    input.config!.contextWindow = 500_000
    expect(footerText(input)).toContain('context: 17.7% (88.6k/500k)')
    expect(footerText({ ...input, busy: true })).toContain('context: 8.9% (88.6k/1M)')
    expect(footerText({ ...input, logMode: true })).toContain('context: 8.9% (88.6k/1M)')
    input.session.lastCallModel = { model: 'shared', provider: 'first' }
    expect(promptFromSnapshot(input).contextWindow).toBe(500_000)
    expect(promptFromSnapshot({ ...input, busy: true }).contextWindow).toBe(1_000_000)
  })

  test('context uses session stats and missing configuration stays explicit', () => {
    const input = snapshot()
    input.config = undefined
    input.session.sessionTokens.contextTokens = 123
    input.session.sessionTokens.contextWindow = 456
    input.active = false
    const output = promptFromSnapshot(input)
    expect(output.contextTokens).toBe(123)
    expect(output.contextWindow).toBe(456)
    expect(output.provider).toBe('')
    expect(output.thinkingLevel).toBe('')
    expect(output.active).toBe(false)
  })
})

describe('prompt footer model availability', () => {
  test('marks the next prompt\'s model while the server reports it unavailable', () => {
    const input = snapshot()
    expect(footerText(input)).not.toContain('⚠')
    input.config!.availableModels[1] = { ...input.config!.availableModels[1]!, availability: { state: 'upstream' } }
    expect(promptFromSnapshot(input).modelAvailability).toBe('unavailable')
    expect(footerText(input)).toContain('shared')
    expect(footerText(input)).toContain('shared • ')
    expect(footerText(input)).toContain(' ⚠ unavailable')
  })

  test('a same-named model under another provider does not leak its state', () => {
    const input = snapshot()
    input.config!.availableModels[0] = { ...input.config!.availableModels[0]!, availability: { state: 'quota' } }
    expect(promptFromSnapshot(input).modelAvailability).toBeUndefined()
    expect(footerText(input)).not.toContain('⚠')
  })
})
