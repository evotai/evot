import { expect, test } from 'bun:test'
import type { RemoteMessage } from '../../../../src/features/remote/protocol.js'
import { buildError, buildEventCard } from '../../../../src/render/output.js'
import { renderNoticeSpans } from '../../../../src/ui/command-notice.js'
import { commandListText, layoutCommandNotice, noticeResult } from '../../../../src/ui/notice-layout.js'
import { ConversationTail } from '../../../../src/term/app/remote/conversation.js'
import legacyNotice from '../../../fixtures/contracts/remote-notice-legacy.json'

test('only conversation content counts: restart notices and replay do not bump recency', () => {
  const tail = new ConversationTail()
  tail.append('notice','Hosting Console and Remote')
  expect([tail.hasConversation,tail.updatedAt]).toEqual([false,0])
  tail.replace([{id:'1',role:'user',text:'Earlier prompt',timestamp:0}],1234)
  tail.append('notice','Restored')
  expect([tail.hasConversation,tail.updatedAt]).toEqual([true,1234])
  tail.append('assistant','A new reply')
  expect(tail.updatedAt).toBeGreaterThan(1234)
  tail.replace([])
  expect([tail.hasConversation,tail.updatedAt]).toEqual([false,0])
})

test('plain notices are unchanged and older phones still see a clickable result', () => {
  const history = new ConversationTail()
  const legacy = legacyNotice as RemoteMessage
  history.append(legacy.role, legacy.text)
  expect(history.messages[0]).toEqual(legacy)
  const link = 'https://example.test/team/fixture'
  const spans = noticeResult(`Team · ${link}`, link)
  history.commitCommand([{id:'share',kind:'system',preStyled:true,text:renderNoticeSpans(spans),noticeSpans:spans}])
  // The old phone only reads these fields; the structured spans are additive.
  const {role, text, command} = JSON.parse(JSON.stringify(history.messages.at(-1))) as RemoteMessage
  expect({ role, text, styled:command?.styled, link:command?.link }).toStrictEqual({role:'notice',text:`Team · ${link}`,styled:true,link})
  expect(command?.spans).toEqual(spans)
})

test('the projection carries only visible text with safe styles and links', () => {
  const history = new ConversationTail()
  const link = 'https://example.test/team/fixture'
  const hidden = 'https://private.test/hidden'
  const spans = layoutCommandNotice({state:'progress',label:'Share',message:`<b>Loading</b>\x1b]8;;${hidden}\x07…\x1b]8;;\x07`})
  history.commitCommand([{id:'progress',kind:'system',preStyled:true,text:renderNoticeSpans(spans),noticeSpans:spans}])
  expect(history.messages[0]?.command?.spans?.at(-1)).toEqual({text:'<b>Loading</b>…',tone:'muted'})
  expect(JSON.stringify(history.messages)).not.toContain(hidden)
  history.replaceCommand('progress', link, [{text:hidden,link:true}])
  expect(history.messages[0]).toEqual({role:'notice',text:link,command:{styled:true}})
  history.replaceCommand('progress', 'javascript:alert(1)', [{text:'javascript:alert(1)',link:true}])
  expect(history.messages[0]?.command).toEqual({styled:true,spans:[{text:'javascript:alert(1)'}]})
})

test('list cards are additive to the historical notice contract and never bypass text projection', () => {
  const history = new ConversationTail()
  const list = {title:'Personal sandboxes', rows:[{name:'dev', badge:'suspended', detail:'1 vCPU', meta:'Network: open', url:'https://example.test/dev'}]}
  const text = commandListText(list)
  const line = {id:'list', kind:'system' as const, text, preStyled:true, noticeList:list}
  history.commitCommand([line])
  const current = JSON.parse(JSON.stringify(history.messages[0])) as RemoteMessage
  expect(current.command?.list).toEqual(list)
  // Strictly compare the fields consumed by the historical reader (no knowledge of list).
  expect({role:current.role, text:current.text, command:{styled:current.command?.styled}}).toStrictEqual({role:'notice', text:'Personal sandboxes\ndev · suspended\n  1 vCPU\n  Network: open\n  https://example.test/dev', command:{styled:true}})
  history.commitCommand([{...line, text:'Public summary'}])
  expect(history.messages.at(-1)?.command?.list).toBeUndefined()
})

test('large outputs fall back to bounded plain text without hidden spans', () => {
  const history = new ConversationTail()
  const spans = noticeResult('not-in-tail ' + 'x'.repeat(10_000))
  history.commitCommand([{id:'progress',kind:'system',preStyled:true,text:renderNoticeSpans(spans),noticeSpans:spans}])
  expect(history.messages[0]?.text).toHaveLength(8192)
  expect(history.messages[0]?.command?.spans).toBeUndefined()
  expect(JSON.stringify(history.messages)).not.toContain('not-in-tail')
})

test('a bounded assistant reply keeps its complete Markdown on the computer for Copy', () => {
  const tail = new ConversationTail()
  const short = [{ type: 'text' as const, contentIndex: 0, text: '# Done\n\n- one' }, { type: 'text' as const, contentIndex: 1, text: '`two`' }]
  tail.appendAssistant(short)
  const long = 'x'.repeat(9000) + '\n\n**end**'
  tail.appendAssistant([{ type: 'thinking', contentIndex: 0, text: 'plan' }, { type: 'text', contentIndex: 1, text: long }])
  tail.append('assistant', 'y'.repeat(9000))
  const [first, second, third] = tail.messages
  // Whatever the phone already holds is the whole reply: copy it without a round-trip.
  expect(first!.truncated).toBeUndefined()
  expect(first!.blocks!.filter(b => b.kind === 'text').map(b => b.text).join('\n\n')).toBe(tail.markdownAt(tail.offset)!)
  expect(tail.markdownAt(tail.offset)).toBe('# Done\n\n- one\n\n`two`')
  // The wire keeps only the tail of a long reply; the computer still has all of it.
  expect(second!.truncated).toBe(true)
  expect(tail.markdownAt(tail.offset + 1)).toBe(long)
  expect(third!.truncated).toBe(true)
  expect(tail.markdownAt(tail.offset + 2)).toBe('y'.repeat(9000))
  // Only assistant rows, and only while the row is still in this tail.
  tail.append('user', 'next')
  expect(tail.markdownAt(tail.offset + 3)).toBeNull()
  // A step that went on to call a tool is not a reply: nothing to copy.
  tail.appendAssistant([{ type: 'text', contentIndex: 0, text: 'x'.repeat(9000) }, { type: 'tool_call', contentIndex: 1,
    toolCall: { id: 't', name: 'bash', args: { command: 'ls' }, status: 'done' } }])
  expect(tail.messages.at(-1)!.truncated).toBeUndefined()
  expect(tail.markdownAt(tail.offset + 4)).toBeNull()
  const stale = tail.offset + 1
  tail.replace([])
  expect(tail.markdownAt(stale)).toBeNull()
})

test('run error cards and standalone errors mirror into Remote UI notices', () => {
  const tail = new ConversationTail()
  const card = buildEventCard({
    kind: 'llm',
    mark: '✗',
    title: 'claude-opus-5.5',
    meta: ['turn 6', '2.9s'],
    error: "Provider ended the response with stop reason 'refusal' (safety filter / refusal)",
  })
  expect(tail.commitRunNotice(card)).toBe(true)
  expect(tail.messages[0]).toMatchObject({
    role: 'notice',
    blocks: [{ kind: 'tool', state: 'error' }],
  })
  expect(tail.messages[0]?.text).toContain('✦ llm  claude-opus-5.5')
  expect(tail.messages[0]?.text).toContain('Request refused by safety filter')

  const standalone = buildError('Refusal recovery failed: could not compact the context.')
  expect(tail.commitRunNotice(standalone)).toBe(true)
  expect(tail.messages[1]).toEqual({
    role: 'notice',
    text: '✗ Refusal recovery failed: could not compact the context.',
    tone: 'error',
  })

  expect(tail.appendError('Error: Transport disconnected')).toBe(true)
  expect(tail.messages[2]).toEqual({
    role: 'notice',
    text: '✗ Transport disconnected',
    tone: 'error',
  })
  // Error notices do not masquerade as conversation turns for recency sorting.
  expect([tail.hasConversation, tail.updatedAt]).toEqual([false, 0])
})
