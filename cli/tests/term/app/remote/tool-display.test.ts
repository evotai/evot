import { expect, test } from 'bun:test'
import { stripVTControlCharacters } from 'node:util'
import { buildToolCard } from '../../../../src/render/output.js'
import { buildToolGroupCard } from '../../../../src/render/tool-group.js'
import type { UIToolCall } from '../../../../src/render/message-types.js'
import { ConversationTail, assistantRow, diffRows } from '../../../../src/term/app/remote/conversation.js'
import chalk from 'chalk'

// The oracle is the real TUI presenter, not a list of phone-specific labels.
const calls: UIToolCall[] = [
  { id: '1', name: 'bash', status: 'queued', argsComplete: true, args: { command: 'ls -l' } },
  { id: '2', name: 'bash', status: 'running', args: { command: 'make check' }, progress: 'compiling\ntesting' },
  {
    id: '3',
    name: 'bash',
    status: 'done',
    args: { command: 'false' },
    details: { exit_code: 1 },
    result: 'failure preview',
    durationMs: 456,
  },
  { id: '4', name: 'task_output', status: 'running', args: { task_id: 'a' }, previewCommand: 'make check' },
  {
    id: '5',
    name: 'task_output',
    status: 'done',
    args: { task_id: 'a', block: false },
    details: { status: 'failed', exit_code: 66, elapsed_ms: 1234 },
  },
  { id: '6', name: 'task_stop', status: 'error', args: { task_id: 'a' }, result: 'task not found' },
  { id: '7', name: 'edit', status: 'done', args: { path: 'a.ts' }, details: { diff: '@@ -1 +1 @@\n-old\n+new' } },
  { id: '8', name: 'ask_user', status: 'done', args: { questions: [] } },
]
/** The phone's card for a run of TUI lines. */
function remoteCard(rows: ReturnType<typeof buildToolCard>) {
  const diff = rows.flatMap((r) => (r.diffText !== undefined ? diffRows(r.diffText, r.diffGutter) : []))
  return rows.length
    ? [{
        kind: 'tool',
        state: rows[0]!.toolCard!.state,
        // A patch travels as rows, not as card text.
        text: rows.filter((r) => r.diffText === undefined).map((r) => stripVTControlCharacters(r.text)).join('\n'),
        ...(diff.length ? { diff } : {}),
      }]
    : []
}
test('live, committed and resumed tools reuse compact and expanded TUI display and suppression rules', () => {
  const content = calls.map((toolCall, contentIndex) => ({ type: 'tool_call' as const, contentIndex, toolCall }))
  const history = new ConversationTail(),
    resumed = new ConversationTail()
  history.appendAssistant(content)
  resumed.replace([{ id: 'a', timestamp: 1, role: 'assistant', text: '', content }])
  for (const expanded of [false, true]) {
    // Compact: the run of calls folds into one card; the edit keeps its diff card; ask_user has none.
    const expected = expanded
      ? calls.flatMap((call) => remoteCard(buildToolCard(call, true)))
      : [...remoteCard(buildToolGroupCard(calls.slice(0, 6))), ...remoteCard(buildToolCard(calls[6]!, false))]
    expect(assistantRow(content, expanded)?.blocks).toEqual(expected)
    // A failed poll's own card is an error; inside a run it is an ✗ row of a card still running.
    const failedPoll = expected.find(block => block.text.includes('failed · exit 66'))
    expect(failedPoll?.state).toBe(expanded ? 'error' : 'pending')
    expect(history.view(expanded)[0]?.blocks).toEqual(expected)
    expect(resumed.view(expanded)[0]?.blocks).toEqual(expected)
  }
})

test('a long mixed group keeps every call in one phone card', () => {
  const content = Array.from({ length: 20 }, (_, i) => ({
    type: 'tool_call' as const, contentIndex: i,
    toolCall: { id: String(i), status: 'done' as const, ...(i % 4 === 3
      ? { name: 'bash', args: { command: `echo ${i}` } }
      : { name: 'read', args: { path: `file-${i}.ts` } }) },
  }))
  const blocks = assistantRow(content)?.blocks
  expect(blocks).toHaveLength(1)
  expect(blocks?.[0]?.text).toContain('Worked  15 reads, 5 commands')
  const rows = blocks?.[0]?.text.split('\n').slice(1)
  expect(rows).toHaveLength(20)
  content.forEach((_, i) => expect(rows?.[i]).toContain(i % 4 === 3 ? `echo ${i}` : `file-${i}.ts`))
  expect(assistantRow(content, true)?.blocks).toHaveLength(20)
})

test('a background failure is a compact card; only expanding it shows the terminal detail, old phones still get text', () => {
  const tail = new ConversationTail(), summary = '  ✗ failed in background · exit 66 · 93043e9e', text = `${summary}  command-preview`
  tail.appendNoticeCard(text,{state:'error',summary}); tail.append('notice','Ordinary notice')
  for (const expanded of [false,true]) {
    expect(tail.view(expanded)).toEqual([{role:'notice',text,blocks:[{kind:'tool',state:'error',text:expanded ? text : summary}]},
      {role:'notice',text:'Ordinary notice'}])
  }
})

test('large Edit and Write diffs remain independent of long command cards, live and on resume', () => {
  const diff = '@@ -1 +1,500 @@\n-old\n' + Array.from({ length: 500 }, (_, i) => `+changed ${i}`).join('\n')
  const group = Array.from({ length: 100 }, (_, i): UIToolCall => ({
    id: `b${i}`, name: 'bash', status: 'done', args: { command: `echo ${i} ${'abc'.repeat(45)}` },
  }))
  const content = [
    { id: 'e', name: 'edit', status: 'done', args: { path: 'a.ts' }, details: { diff } } as const,
    ...group,
    { id: 'w', name: 'write', status: 'done', args: { path: 'b.ts', content: 'replacement' }, details: { diff } } as const,
  ].map((toolCall, contentIndex) => ({ type: 'tool_call' as const, contentIndex, toolCall }))
  const resumed = new ConversationTail()
  resumed.replace([{ id: 'row', role: 'assistant', text: '', content, timestamp: 1 }])
  for (const expanded of [false, true]) {
    for (const row of [assistantRow(content, expanded), resumed.view(expanded)[0]]) {
      const patches = row?.blocks?.flatMap(b => b.kind === 'tool' && b.diff ? [b.diff] : [])
      expect(patches).toHaveLength(2)
      for (const patch of patches!) {
        expect(patch).toHaveLength(501)
        expect(patch.at(-1)?.code[0]?.text).toBe('changed 499')
      }
      expect(row?.blocks?.map(b => b.text).join('\n')).toContain('echo 50 ')
    }
  }
})

test('a Write/Edit patch reaches the phone as the TUI unified rows, with changed words marked', () => {
  const level = chalk.level
  chalk.level = 3
  try {
    const rows = diffRows('@@ -10,3 +10,3 @@ function f()\n keep\n-const a = 1\n+const a = 10\n tail')
    expect(rows.map((r) => [r.kind, r.num ?? null, r.code.map((c) => c.text).join('')])).toEqual([
      ['header', null, '@@ -10,3 +10,3 @@ function f()'],
      ['context', '10', 'keep'], ['remove', '11', 'const a = 1'], ['add', '11', 'const a = 10'], ['context', '12', 'tail']])
    // Only the changed token carries the word fill; no escape bytes reach the phone.
    expect(rows[3]!.code.filter((c) => c.word).map((c) => c.text)).toEqual(['10'])
    expect(JSON.stringify(rows)).not.toContain('\\u001b')
    const tabs = diffRows('@@ -1 +1 @@\n-\told\n+\tnew')
    expect(tabs[1]!.code.map((c) => c.text).join('')).toBe('    new')
    const long = diffRows('@@ -0,0 +1,500 @@\n' + Array.from({ length: 500 }, (_, i) => '+line ' + i).join('\n'), 4)
    expect(long).toHaveLength(500)
    expect(long.at(-1)).toMatchObject({ kind: 'add', code: [{ text: 'line 499' }] })
    expect(long[0]!.num).toBe('   1')
  } finally { chalk.level = level }
})
