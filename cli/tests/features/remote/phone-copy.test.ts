import { expect, test } from 'bun:test'
import { copyMessageMarkdown, replyMarkdown } from '../../../src/features/remote/phone-history.js'

function copyButton(bar: { markdown: string; truncated: boolean }, index = '7') {
  const row = { dataset: { index } }
  const actions = { ...bar, parentElement: row }
  return { closest: (selector: string) => (selector === '.message-actions' ? actions : null) }
}

function recorder() {
  const notices: string[] = [], written: string[] = [], items: Promise<Blob>[] = []
  const clipboard = {
    writeText: async (text: string) => { written.push(text) },
    write: async ([item]: { data: Record<string, Promise<Blob>> }[]) => {
      const blob = item!.data['text/plain']!
      items.push(blob)
      written.push(await (await blob).text())
    },
  }
  class Item { constructor(readonly data: Record<string, Promise<Blob>>) {} }
  return { notices, written, items, clipboard, Item, notice: (text: string) => { notices.push(text) } }
}

test('only the reply that ends a run copies, as its prose blocks separated by a blank line', () => {
  expect(replyMarkdown({ role: 'assistant', text: 'a\nb', blocks: [
    { kind: 'thinking', text: 'plan' }, { kind: 'text', text: '# A' }, { kind: 'text', text: '- b' },
  ] })).toBe('# A\n\n- b')
  expect(replyMarkdown({ role: 'assistant', text: 'plain **reply**' })).toBe('plain **reply**')
  // Steps of the run: narration before a tool call, thinking alone, the streaming tail.
  expect(replyMarkdown({ role: 'assistant', text: 'Let me check.', blocks: [
    { kind: 'text', text: 'Let me check.' }, { kind: 'tool', text: '⌘ ls', state: 'success' },
  ] })).toBe('')
  expect(replyMarkdown({ role: 'assistant', text: '', blocks: [{ kind: 'thinking', text: 'plan' }] })).toBe('')
  expect(replyMarkdown({ role: 'assistant', text: 'so far', blocks: [{ kind: 'text', text: 'so far' }], live: true })).toBe('')
  expect(replyMarkdown({ role: 'notice', text: 'Unknown command' })).toBe('')
})

test('a reply the phone holds in full is copied without asking the computer', async () => {
  const r = recorder()
  let fetched = 0
  await copyMessageMarkdown(copyButton({ markdown: '# Done', truncated: false }), {
    fetchFull: async () => { fetched++; return {} }, notice: r.notice, clipboard: r.clipboard, Item: r.Item,
  })
  expect([r.written, fetched, r.notices]).toEqual([['# Done'], 0, ['Copied as Markdown.']])
})

test('a bounded reply starts the clipboard write in the tap and fills it with the full Markdown', async () => {
  const r = recorder()
  const requested: string[] = []
  const pending = copyMessageMarkdown(copyButton({ markdown: '…tail', truncated: true }), {
    fetchFull: async (index: string) => { requested.push(index); return { markdown: '# Full\n\nwhole reply' } },
    notice: r.notice, clipboard: r.clipboard, Item: r.Item,
  })
  // The write is already in flight before the fetch resolves: Safari's gesture rule.
  expect(r.items).toHaveLength(1)
  await pending
  expect([requested, r.written, r.notices]).toEqual([['7'], ['# Full\n\nwhole reply'], ['Copied as Markdown.']])
})

test('when the computer no longer has the reply, Copy says it took only the shown part', async () => {
  const r = recorder()
  await copyMessageMarkdown(copyButton({ markdown: '…tail', truncated: true }), {
    fetchFull: async () => { throw new Error('404') }, notice: r.notice, clipboard: r.clipboard, Item: r.Item,
  })
  expect(r.written).toEqual(['…tail'])
  expect(r.notices).toEqual(['Copied only the part shown here · the full reply could not be loaded.'])
})

test('without pending clipboard items the full text is written once it arrives', async () => {
  const r = recorder()
  await copyMessageMarkdown(copyButton({ markdown: '…tail', truncated: true }), {
    fetchFull: async () => ({ markdown: 'full' }), notice: r.notice, clipboard: { writeText: r.clipboard.writeText }, Item: undefined,
  })
  expect([r.written, r.notices]).toEqual([['full'], ['Copied as Markdown.']])
  const denied = recorder()
  await copyMessageMarkdown(copyButton({ markdown: 'x', truncated: false }), {
    fetchFull: async () => ({}), notice: denied.notice, clipboard: { writeText: async () => { throw new Error('denied') } },
  })
  expect(denied.notices).toEqual(['Copy failed · long-press the text to select it.'])
})
