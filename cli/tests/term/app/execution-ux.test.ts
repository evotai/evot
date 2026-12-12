import { describe, expect, test } from 'bun:test'
import stripAnsi from 'strip-ansi'
import { assistantContentToOutputLines } from '../../../src/render/assistant.js'
import type { UIAssistantBlock, UIToolCall } from '../../../src/render/message-types.js'
import { BtwController } from '../../../src/term/app/btw/session.js'
import { TextDripBuffer, cutAtCodePointBoundary } from '../../../src/term/app/run/text-drip.js'
import { buildBtwCardBlocks } from '../../../src/term/viewmodel/btw-card.js'
import { buildOutputBlocks } from '../../../src/term/viewmodel/output.js'
import { blocksToLines } from '../../../src/term/viewmodel/types.js'
import { spansWidth } from '../../../src/term/viewmodel/width.js'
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

describe('independent timeline cards', () => {
  test('renders the tool, target and result without a changing group header', () => {
    const blocks: UIAssistantBlock[] = [
      { type: 'thinking', contentIndex: 0, text: 'Let me look around' },
      callBlock(1, { id: 'r1', name: 'read', args: { activity: 'Reading runner', path: 'src/a.rs', offset: 1, limit: 50 }, result: 'line1\nline2', durationMs: 400 }),
      callBlock(2, { id: 'g1', name: 'grep', args: { pattern: 'ProcessManager', path: 'src/' }, durationMs: 700 }),
      callBlock(3, { id: 'b1', name: 'bash', args: { activity: 'Running unit tests', command: 'cargo test' }, result: 'ok', details: { exit_code: 0 } }),
      callBlock(4, { id: 'e1', name: 'edit', args: { path: 'src/a.rs' }, details: { diff: '@@ -1 +1 @@\n-old\n+new' } }),
      { type: 'text', contentIndex: 5, text: 'Done.' },
    ]

    const compact = assistantContentToOutputLines(blocks, false)
    const compactText = compact.map(l => l.text).join('\n')
    expect(compactText).not.toContain('Worked')
    expect(compactText).toContain('◫ read  src/a.rs\n  ✓ · 2 lines (ctrl+o)')
    expect(compactText).toContain('⌕ grep  src/')
    expect(compactText).toContain('⌘ bash  cargo test\n  ✓ · exit 0')
    expect(compactText).not.toMatch(/Reading runner|Running unit tests/)
    // Reasoning stays in place before the tool cards; the edit keeps its own diff card.
    expect(compactText).toContain('Let me look around')
    expect(compact.some(l => l.diffText !== undefined)).toBe(true)

    const cards = compact.filter(l => l.toolCard?.first)
    expect(cards).toHaveLength(4)
    for (const line of cards) {
      expect(line.cardRow?.role).toBe('headline')
      expect(line.toolCard).toEqual({ state: 'success', first: true, last: false })
    }
    expect(compact.filter(l => l.cardRow?.role === 'status')).toHaveLength(4)

    // Expanded mode (`ctrl+o`) restores the reasoning and individual full cards.
    const expandedText = assistantContentToOutputLines(blocks, true).map(l => l.text).join('\n')
    expect(expandedText).not.toMatch(/Worked|Reading runner|Running unit tests/)
    expect(expandedText).toContain('⌘ bash  cargo test')
    expect(expandedText).toContain('Let me look around')
  })

  test('a lone shell command has a padded body and distinct result row on desktop', () => {
    const lines = assistantContentToOutputLines([
      callBlock(0, { id: 'b1', name: 'bash', args: { activity: 'Checking git status', command: 'git status' }, result: 'clean', details: { exit_code: 0 } }),
    ])
    const body = buildOutputBlocks(lines, { columns: 180 }).flatMap(b => b.lines)
    expect(body).toHaveLength(4)
    expect(body.every(row => row.bg && row.bg === body[0]!.bg)).toBe(true)
    expect(body.map(row => row.spans.map(s => s.text).join('').trimEnd())).toEqual([
      '', '  ⌘ bash  git status', '    ✓ · exit 0 · 1 line (ctrl+o)', '',
    ])
  })

  test('wraps long paths and folds shell commands within the screen width', () => {
    const path = 'src/' + '目录/'.repeat(25) + 'runner.ts'
    const command = `cd cli && bun -e 'import { render } from "./render"; render("${path}")'`
    const content = [
      callBlock(0, { id: 'r', name: 'read', args: { activity: '读取配置', path, offset: 50, limit: 24 } }),
      callBlock(1, { id: 'b', name: 'bash', args: { activity: 'Previewing terminal layout', command }, details: { exit_code: 0 } }),
      callBlock(2, { id: 'c', name: 'bash', args: { command: `rg 'a;b' src\necho finished` } }),
    ]
    const lines = assistantContentToOutputLines(content)
    expect(lines.filter(l => l.toolCard?.first)).toHaveLength(3)
    const expanded = assistantContentToOutputLines(content, true).map(l => l.text).join('\n')
    expect(expanded).toContain(command)
    expect(expanded).toContain('echo finished')
    for (const columns of [38, 80, 132, 220]) {
      const view = buildOutputBlocks(lines, { columns })
      expect(view.flatMap(b => b.lines).every(l => spansWidth(l.spans) <= columns)).toBe(true)
      const rows = blocksToLines(view).map(l => stripAnsi(l).trimEnd()).filter(Boolean)
      expect(rows.filter(row => row.includes('bash  '))).toHaveLength(2)
      expect(rows.join('\n')).not.toMatch(/读取配置|Previewing terminal layout/)
      if (columns >= 80) expect(rows.join('\n')).toContain('runner.ts')
    }
  })

  test('resizing wraps only the argument and keeps a separate status per tool', () => {
    const activity = 'Checking agent and storage interfaces'
    const command = 'agy agent --help; agy conversations --help; agy conversations compact --help; agy acp --help'
    const lines = assistantContentToOutputLines([
      callBlock(0, { id: 'a', name: 'bash', args: { activity, command } }),
      callBlock(1, { id: 'b', name: 'bash', args: { activity: 'Checking status', command: 'git status' } }),
    ])
    for (const columns of [80, 170, 80]) {
      const rows = blocksToLines(buildOutputBlocks(lines, { columns })).map(l => stripAnsi(l).trimEnd()).filter(Boolean)
      expect(rows).toHaveLength(columns === 170 ? 4 : 5)
      expect(rows[0]).toStartWith('  ⌘ bash  agy agent')
      expect(rows.slice(-3)).toEqual(['    ✓', '  ⌘ bash  git status', '    ✓'])
      expect(rows.join('\n')).not.toContain(activity)
      if (columns === 170) expect(rows[0]).toEndWith(command)
    }
  })

  test('retains every call in order including failures and running items', () => {
    const calls: UIToolCall[] = Array.from({ length: 20 }, (_, i) => ({
      id: `r-${i}`,
      name: 'read',
      args: { path: `file-${i}.ts` },
      status: i === 4 ? 'error' : i === 7 ? 'running' : 'done',
      result: i === 4 ? 'File not found' : 'ok',
    }))
    const lines = assistantContentToOutputLines(calls.map((call, i) => callBlock(i, call)))
    const text = lines.map(l => l.text).join('\n')
    const heads = lines.filter(line => line.toolCard?.first)
    expect(heads[0]?.toolCard?.state).toBe('success')
    expect(heads[4]?.toolCard?.state).toBe('error')
    expect(heads[7]?.toolCard?.state).toBe('pending')
    expect(text).toContain('◫ read  file-4.ts\n  ✗ · failed · File not found')
    expect(text).toContain('◫ read  file-7.ts\n  ● · running')
    expect(heads.map(head => head.text)).toEqual(calls.map(call => `◫ read  ${call.args.path}`))
    expect(text).not.toContain('… +')
  })

  test('Edit and Write expose the whole patch between runs in both layouts', () => {
    const edit = '@@ -1 +1 @@\n-old value\n+new value'
    const write = '@@ -0,0 +1,500 @@\n' + Array.from({ length: 500 }, (_, i) => `+row ${i}`).join('\n')
    const blocks = [
      callBlock(0, { id: 'r', name: 'read', args: { path: 'a.ts' } }),
      callBlock(1, { id: 'g', name: 'grep', args: { pattern: 'old' } }),
      callBlock(2, { id: 'e', name: 'edit', args: { path: 'a.ts' }, details: { diff: edit } }),
      callBlock(3, { id: 'w', name: 'write', args: { path: 'b.ts', content: 'draft' }, details: { diff: write } }),
      callBlock(4, { id: 'b', name: 'bash', args: { command: 'make check' } }),
      callBlock(5, { id: 'c', name: 'bash', args: { command: 'git diff' } }),
    ]
    for (const expanded of [false, true]) {
      const lines = assistantContentToOutputLines(blocks, expanded)
      expect(lines.filter(l => l.diffText).map(l => l.diffText)).toEqual([edit, write])
      expect(lines.filter(l => l.toolCard?.first)).toHaveLength(6)
      for (const columns of [60, 144]) {
        const output = stripAnsi(blocksToLines(buildOutputBlocks(lines, { columns })).join('\n'))
        expect(output).toMatch(/old value.*new value.*row 0\s.*row 499.*make check/s)
      }
    }
  })

  test('appending a sibling does not change a painted operation', () => {
    const read = callBlock(1, { id: 'r1', name: 'read', args: { path: 'a' } })
    const first = assistantContentToOutputLines([read])[0]!
    const next = assistantContentToOutputLines([read, callBlock(2, { id: 'r2', name: 'grep', status: 'running' })])
    expect(next[0]).toBe(first)
    expect(next[0]?.toolCard?.state).toBe('success')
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
    const crowded = blocksToLines(buildBtwCardBlocks(btw.snapshot(), 80, { rows: 12, maxRows: 2 })).map(stripAnsi)
    expect(crowded).toHaveLength(2)
    expect(crowded[0]).toContain('┃ btw')
    expect(crowded[1]).toContain('Enter/Esc to dismiss')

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
