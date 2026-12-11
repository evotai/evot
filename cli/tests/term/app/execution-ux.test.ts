import { describe, expect, test } from 'bun:test'
import stripAnsi from 'strip-ansi'
import { assistantContentToOutputLines } from '../../../src/render/assistant.js'
import type { UIAssistantBlock, UIToolCall } from '../../../src/render/message-types.js'
import { buildExploreGroupCard, isExploreToolName } from '../../../src/render/tool-group.js'
import { BtwController } from '../../../src/term/app/btw/session.js'
import { TextDripBuffer, cutAtCodePointBoundary } from '../../../src/term/app/run/text-drip.js'
import { buildBtwCardBlocks } from '../../../src/term/viewmodel/btw-card.js'
import { blocksToLines } from '../../../src/term/viewmodel/types.js'
import {
  TerminalProgressBar,
  deriveProgressBar,
  detectProgressBarSupport,
  formatProgressBarEscape,
} from '../../../src/term/widgets/progress-bar.js'
import { createSpinnerState, formatSpinnerLine, setSpinnerPhase } from '../../../src/term/widgets/spinner.js'

function callBlock(index: number, call: Partial<UIToolCall> & { id: string; name: string }): UIAssistantBlock {
  return {
    type: 'tool_call',
    contentIndex: index,
    toolCall: { args: {}, status: 'done', ...call },
  }
}

describe('card-style explore tool grouping', () => {
  test('groups 2+ consecutive read/search calls into one card showing concrete targets and outcomes', () => {
    const blocks: UIAssistantBlock[] = [
      callBlock(0, { id: 'r1', name: 'read', args: { path: 'src/a.rs', offset: 1, limit: 50 }, result: 'line1\nline2', durationMs: 400 }),
      callBlock(1, { id: 'g1', name: 'grep', args: { pattern: 'ProcessManager', path: 'src/' }, details: { matches: 12 }, durationMs: 700 }),
      callBlock(2, { id: 'b1', name: 'bash', args: { command: 'cargo test' }, result: 'ok' }),
    ]

    const compact = assistantContentToOutputLines(blocks, false)
    const compactText = compact.map(l => l.text).join('\n')
    expect(compactText).toContain('Explored')
    expect(compactText).toContain('1 read, 1 search')
    expect(compactText).toContain('read src/a.rs:1-50 · 2 lines')
    expect(compactText).toContain('grep "ProcessManager" in src/ · 12 matches')
    expect(compactText).toContain('cargo test')

    // Every line in the grouped card carries toolCard membership edges.
    const groupLines = compact.filter(l => l.id.startsWith('group-r1'))
    expect(groupLines[0]?.toolCard).toEqual({ state: 'success', first: true, last: false })
    expect(groupLines.at(-1)?.toolCard).toEqual({ state: 'success', first: false, last: true })

    // Expanded mode (`ctrl+o`) restores individual full cards.
    const expandedText = assistantContentToOutputLines(blocks, true).map(l => l.text).join('\n')
    expect(expandedText).not.toContain('Explored')
    expect(expandedText).toContain('src/a.rs')
  })

  test('prioritizes failed and running items when capping compact rows and marks card state accurately', () => {
    const calls: UIToolCall[] = Array.from({ length: 8 }, (_, i) => ({
      id: `r-${i}`,
      name: 'read',
      args: { path: `file-${i}.ts` },
      status: i === 1 ? 'error' : i === 7 ? 'running' : 'done',
      result: i === 1 ? 'File not found' : 'ok',
    }))
    const lines = buildExploreGroupCard(calls)
    const text = lines.map(l => l.text).join('\n')
    expect(lines[0]?.toolCard?.state).toBe('pending')
    expect(text).toContain('file-1.ts · File not found')
    expect(text).toContain('file-7.ts · running')
    expect(text).toContain('… +2 more')
    expect(isExploreToolName('read')).toBe(true)
    expect(isExploreToolName('bash')).toBe(false)
    expect(isExploreToolName('edit')).toBe(false)
  })
})

describe('OSC 9;4 native terminal progress bar', () => {
  test('detects supported terminals and honors EVOT_PROGRESS_BAR override', () => {
    expect(detectProgressBarSupport({ TERM_PROGRAM: 'ghostty' }, true)).toBe(true)
    expect(detectProgressBarSupport({ TERM_PROGRAM: 'iTerm.app', TERM_PROGRAM_VERSION: '3.6.6' }, true)).toBe(true)
    expect(detectProgressBarSupport({ TERM_PROGRAM: 'iTerm.app', TERM_PROGRAM_VERSION: '3.5.0' }, true)).toBe(false)
    expect(detectProgressBarSupport({ TERM_PROGRAM: 'ghostty', TMUX: '/tmp/tmux' }, true)).toBe(false)
    expect(detectProgressBarSupport({ TERM_PROGRAM: 'ghostty', EVOT_PROGRESS_BAR: 'off' }, true)).toBe(false)
    expect(detectProgressBarSupport({ EVOT_PROGRESS_BAR: 'on' }, true)).toBe(true)
  })

  test('derives determinate, indeterminate, attention, error, and idle states with deduped writes', () => {
    const writes: string[] = []
    const bar = new TerminalProgressBar(true, seq => writes.push(seq))
    bar.update({ active: false, steps: [] })
    expect(writes).toEqual([]) // starts cleared

    bar.update({ active: true, steps: [] })
    bar.update({ active: true, steps: [] }) // duplicate suppressed
    expect(writes).toEqual([formatProgressBarEscape({ state: 3, percent: 0 })])

    bar.update({
      active: true,
      steps: [
        { title: 'A', status: 'done' },
        { title: 'B', status: 'in_progress' },
        { title: 'C', status: 'pending' },
        { title: 'D', status: 'pending' },
      ],
    })
    expect(writes.at(-1)).toBe('\x1b]9;4;1;25\x07')

    expect(deriveProgressBar({ active: true, steps: [], hasWaitingInputTask: true })).toEqual({ state: 4, percent: 100 })
    bar.clear()
    expect(writes.at(-1)).toBe('\x1b]9;4;0;0\x07')
  })
})

describe('per-phase spinner timer and adaptive text drip', () => {
  test('spinner shows phase duration and total run duration once phases diverge', () => {
    const base = 100_000
    const spin = { ...setSpinnerPhase(createSpinnerState(), 'executing', 'bash'), phaseStartedAt: base + 10_000 }
    const line = stripAnsi(formatSpinnerLine(spin, base + 14_000, undefined, { runStartedAt: base }))
    expect(line).toContain('4.0s · total 14.0s')
  })

  test('TextDripBuffer preserves UTF-16 surrogate pairs and flushes cleanly', () => {
    expect(cutAtCodePointBoundary('hi 🚀 there', 4)).toBe(5) // never splits 🚀 surrogate pair
    const buf = new TextDripBuffer()
    buf.enqueue('Hello world, streaming smoothly 🚀 across frames!')
    const pieces: string[] = []
    while (buf.hasPending) pieces.push(buf.takeChunk())
    expect(pieces.length).toBeGreaterThan(1)
    expect(pieces.join('')).toBe('Hello world, streaming smoothly 🚀 across frames!')
  })
})

describe('/btw ephemeral side-question controller and card', () => {
  test('streams answer from forked agent with live session context and dismisses cleanly', async () => {
    const changes: number[] = []
    let capturedPrompt = ''
    let aborted = false
    const btw = new BtwController({
      contextSnapshot: () => '[user]\nFix the login bug\n\n[active steps]\n- [in_progress] Patch auth',
      fork: (systemPrompt) => {
        capturedPrompt = systemPrompt
        return {
          async query() {
            return {
              sessionId: 'fork-1',
              abort() { aborted = true },
              async *[Symbol.asyncIterator]() {
                yield { kind: 'tool_started', payload: { tool_name: 'read', args: { path: 'src/auth.rs' } } }
                yield { kind: 'tool_finished', payload: { tool_name: 'read' } }
                yield { kind: 'assistant_delta', payload: { content_index: 0, content_type: 'text', delta: 'Port 8082 by default.' } }
              },
            } as unknown as import('../../../src/native/index.js').QueryStream
          },
        } as unknown as import('../../../src/native/index.js').ForkedAgent
      },
      onChange: () => { changes.push(Date.now()) },
    })

    await btw.ask('What port does evot serve use?')
    expect(capturedPrompt).toContain('Fix the login bug')
    expect(capturedPrompt).toContain('- [in_progress] Patch auth')
    expect(btw.snapshot()).toEqual({
      question: 'What port does evot serve use?',
      status: 'done',
      answer: 'Port 8082 by default.',
    })
    const rendered = blocksToLines(buildBtwCardBlocks(btw.snapshot(), 80, { rows: 30 })).map(stripAnsi).join('\n')
    expect(rendered).toContain('┃ btw · What port does evot serve use?')
    expect(rendered).toContain('┃ Port 8082 by default.')
    expect(rendered).toContain('┃ Enter/Esc to dismiss')

    expect(btw.dismissIfSettled()).toBe(true)
    expect(btw.snapshot()).toBeNull()
    expect(aborted).toBe(false)
    expect(changes.length).toBeGreaterThanOrEqual(3)
  })

  test('Remote phoneSubmission allows /btw mid-run and parseRemoteAction validates dismiss-btw', async () => {
    const { phoneSubmission } = await import('../../../src/term/app/remote/commands.js')
    const { parseRemoteAction } = await import('../../../src/features/remote/protocol.js')
    expect(phoneSubmission('/btw what port?', [], false, false)).toEqual({ kind: 'btw', question: 'what port?' })
    expect(phoneSubmission('/btw what port?', [], true, false)).toEqual({ kind: 'btw', question: 'what port?' })
    expect(() => phoneSubmission('/btw', [], false, false)).toThrow('Usage: /btw <question>')
    expect(() => phoneSubmission('/btw hi', [], false, true)).toThrow('text only')
    expect(parseRemoteAction({ kind: 'dismiss-btw', generation: 3 })).toEqual({ kind: 'dismiss-btw', generation: 3 })
  })
})
