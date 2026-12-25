import { expect, test } from 'bun:test'
import { renderHistory } from '../../../src/features/remote/phone-history.js'
import { paintCommandNotice } from '../../../src/features/remote/phone-notice.js'
import type { RemoteMessage } from '../../../src/features/remote/protocol.js'
import { layoutCommandNotice, noticeResult } from '../../../src/ui/notice-layout.js'
import legacy from '../../fixtures/contracts/remote-command-notice-v1.json'

class Node {
  textContent = ''
  dataset: Record<string, string> = {}
  childNodes: (Node | string)[] = []
  href?: string
  target?: string
  rel?: string
  classList = new Set<string>()
  ownerDocument = { createElement: (tag: string) => new Node(tag) }
  constructor(readonly tag: string) {}
  append(node: Node | string) { this.childNodes.push(node) }
  get text(): string {
    return this.textContent + this.childNodes.map(node => typeof node === 'string' ? node : node.text).join('')
  }
}

function render(text: string, command: NonNullable<RemoteMessage['command']>) {
  const root = new Node('div')
  paintCommandNotice(root, text, command)
  const [heading, body] = root.childNodes as Node[]
  expect(root.classList.has('command-notice')).toBe(true)
  expect(heading?.text).toBe('Command result')
  return { root:body!, nodes:body!.childNodes.filter(node => node instanceof Node) }
}

test('paints the shared layout literally, including tone, labels and detail whitespace', () => {
  const spans = layoutCommandNotice({state:'error',label:'Sync',message:'<strong>Offline</strong>',details:['','Try again']})
  const text = '  ✗ Sync  <strong>Offline</strong>\n\n    Try again'
  const {root, nodes} = render(text, {styled:true,spans})
  expect(root.text).toBe(text)
  expect(nodes.map(n => [n.tag,n.dataset.tone,n.text])).toEqual([
    ['span','error','✗'], ['span','label','Sync'], ['span','body','<strong>Offline</strong>'], ['span','muted','    Try again'],
  ])
})

test('reads the legacy styled notice, while a new payload never infers meaning from the glyph', () => {
  const {root, nodes} = render(legacy.text, legacy.command as {styled:true})
  expect(root.text).toBe(legacy.text)
  expect(nodes[0]?.dataset.tone).toBe('error')
  expect(render(legacy.text, {styled:true,spans:noticeResult(legacy.text)}).nodes[0]?.dataset.tone).toBe('body')
})

test('list cards keep three rows visible, safely link the console and fold the rest in place', () => {
  const root = new Node('div'), row = {name:'<dev>', badge:'suspended', detail:'1 vCPU', meta:'Auto-suspend: off', url:'https://example.test/dev'}
  paintCommandNotice(root, 'legacy', {list:{title:'Sandboxes', rows:[row,{...row,url:'javascript:alert(1)'},row,row]}})
  const [head, first, unsafe, , more] = root.childNodes as Node[]
  expect(head?.text).toBe('Sandboxes4')
  expect((first?.childNodes.at(-1) as Node).href).toBe(row.url)
  expect((unsafe?.childNodes as Node[]).some(n => n.tag === 'a')).toBe(false)
  expect(more?.tag).toBe('details')
  expect((more?.childNodes[0] as Node).tag).toBe('summary')
  const error = new Node('div')
  paintCommandNotice(error, '', {list:{title:'Sandboxes', rows:[], error:true, note:'Sign in first'}})
  expect(error.childNodes[1]).toMatchObject({tag:'p',textContent:'Sign in first',dataset:{tone:'error'}})
})

test('both contracts only create links from visible valid destinations', () => {
  const link = 'https://example.test/team/fixture'
  const text = `Team · ${link}`
  for (const command of [{link},{spans:noticeResult(text, link)}]) {
    const a = render(text, command).nodes.find(n => n.tag === 'a')
    expect(a).toMatchObject({href:link,target:'_blank',rel:'noopener noreferrer',textContent:link})
  }
  for (const text of ['javascript:alert(1)', 'https://user:password@example.test', 'https://[']) {
    const view = render(text, {spans:[{text,link:true}]})
    expect(view.root.text).toBe(text)
    expect(view.nodes.some(n => n.tag === 'a')).toBe(false)
  }
})

test('standalone error notices render with an error tone and marked glyph in phone history', () => {
  const prevDoc = globalThis.document
  class HistoryEl extends Node {
    className = ''
    children: HistoryEl[] = []
    source: unknown = null
    photos: unknown = null
    override append(...items: (Node | string)[]) {
      for (const item of items) {
        this.childNodes.push(item)
        if (item instanceof HistoryEl) this.children.push(item)
      }
      return items.at(-1)
    }
    appendChild(child: HistoryEl) { this.append(child); return child }
    replaceChildren(...items: (Node | string)[]) { this.childNodes = []; this.children = []; this.append(...items) }
    get firstChild() { return this.children[0] ?? null }
    get lastElementChild() { return this.children.at(-1) ?? null }
    get childElementCount() { return this.children.length }
    remove() {}
  }
  const fakeDoc = { createElement: (tag: string) => { const el = new HistoryEl(tag); el.ownerDocument = fakeDoc; return el } }
  ;(globalThis as unknown as { document: unknown }).document = fakeDoc
  try {
    const root = fakeDoc.createElement('div')
    renderHistory(root, {
      messageOffset: 0,
      messages: [{ role: 'notice', text: '✗ Refusal recovery failed: could not compact the context.', tone: 'error' }],
    })
    const article = root.children[0]!
    const body = article.children[0]!
    expect(body.className).toBe('terminal-notice')
    expect(body.dataset.tone).toBe('error')
    expect(body.text).toBe('✗ Refusal recovery failed: could not compact the context.')
    const mark = body.children[0]!
    expect(mark.className).toBe('notice-mark')
    expect(mark.textContent).toBe('✗')
  } finally {
    ;(globalThis as unknown as { document: unknown }).document = prevDoc
  }
})
