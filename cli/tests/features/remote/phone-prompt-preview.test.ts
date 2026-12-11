import { expect, test } from 'bun:test'
import { promptPreview } from '../../../src/features/remote/phone-prompt-preview.js'

type FakeEl = {
  tag: string
  className: string
  textContent: string
  hidden: boolean
  disabled: boolean
  scrollTop: number
  scrollHeight: number
  clientHeight: number
  attrs: Record<string, string>
  children: FakeEl[]
  listeners: Record<string, Array<(e: unknown) => void>>
  ownerDocument?: FakeDoc
  onclick?: () => void
  onpointerdown?: (e: { preventDefault(): void }) => void
  setAttribute(k: string, v: string): void
  contains(target: unknown): boolean
  replaceChildren(...nodes: FakeEl[]): void
  append(...nodes: FakeEl[]): void
  addEventListener(type: string, fn: (e: unknown) => void): void
}

type FakeDoc = {
  listeners: Record<string, Array<(e: unknown) => void>>
  createElement(tag: string): FakeEl
  addEventListener(type: string, fn: (e: unknown) => void): void
  fire(type: string, event: unknown): void
}

function setup(load?: (session: string, before: number | null) => Promise<{ before: number; prompts: string[] }>) {
  const doc: FakeDoc = {
    listeners: {},
    createElement(tag) {
      return {
        tag,
        className: '',
        textContent: '',
        hidden: false,
        disabled: false,
        scrollTop: 0,
        scrollHeight: 100,
        clientHeight: 100,
        attrs: {},
        children: [],
        listeners: {},
        ownerDocument: doc,
        setAttribute(k, v) { this.attrs[k] = v },
        contains(target) { return target === this || this.children.some(c => c.contains(target)) },
        replaceChildren(...nodes) { this.children = [...nodes] },
        append(...nodes) { this.children.push(...nodes) },
        addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn) },
      }
    },
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn) },
    fire(type, event) { for (const fn of this.listeners[type] ?? []) fn(event) },
  }
  const applied: string[] = []
  const previous = doc.createElement('button')
  previous.hidden = true
  const panel = doc.createElement('aside')
  panel.hidden = true
  const list = doc.createElement('div')
  panel.append(list)
  const preview = promptPreview({
    previous,
    panel,
    list,
    load,
    apply: (t: string) => applied.push(t),
  })
  const view = {
    sessionId: 'one',
    messages: [
      { role: 'user', text: 'first' },
      { role: 'assistant', text: 'reply' },
      { role: 'user', text: 'latest\nquestion' },
    ],
  }
  preview.update(view)
  return { doc, preview, view, previous, panel, list, applied }
}

test('scrollable prompt history lists newest first with zero nav buttons and inserts on tap', () => {
  const { previous, panel, list, applied } = setup()
  expect(previous.hidden).toBe(false)
  expect(panel.hidden).toBe(true)

  previous.onclick!()
  expect(panel.hidden).toBe(false)
  expect(previous.attrs['aria-expanded']).toBe('true')
  expect(list.children.map(c => c.textContent)).toEqual(['latest\nquestion', 'first'])

  // Tapping any item inserts it into the composer and closes the list.
  list.children[1]!.onclick!()
  expect(applied).toEqual(['first'])
  expect(panel.hidden).toBe(true)
  expect(previous.attrs['aria-expanded']).toBe('false')
})

test('scrolling near bottom lazily appends archived prompts without duplicates', async () => {
  const cursors: Array<number | null> = []
  const { previous, list } = setup(async (_, before) => {
    cursors.push(before)
    return before === null
      ? { before: 2, prompts: ['old', 'first', 'latest\nquestion'] }
      : { before: 0, prompts: ['earliest'] }
  })

  previous.onclick!()
  await Bun.sleep(10)
  expect(cursors).toEqual([null])
  expect(list.children.map(c => c.textContent)).toEqual(['latest\nquestion', 'first', 'old'])

  // Scroll near bottom loads next archive page.
  list.scrollTop = 70
  list.scrollHeight = 100
  list.clientHeight = 30
  for (const fn of list.listeners.scroll ?? []) fn({})
  await Bun.sleep(10)
  expect(cursors).toEqual([null, 2])
  expect(list.children.map(c => c.textContent)).toEqual(['latest\nquestion', 'first', 'old', 'earliest'])
})

test('tapping outside, Escape, compacting, or switching sessions closes the list', () => {
  const { doc, preview, view, previous, panel } = setup()
  previous.onclick!()
  expect(panel.hidden).toBe(false)

  doc.fire('pointerdown', { target: doc.createElement('div') })
  expect(panel.hidden).toBe(true)

  previous.onclick!()
  doc.fire('keydown', { key: 'Escape', preventDefault() {} })
  expect(panel.hidden).toBe(true)

  previous.onclick!()
  preview.setCompact(true)
  expect(panel.hidden).toBe(true)

  preview.setCompact(false)
  preview.update(view)
  previous.onclick!()
  preview.update({ sessionId: 'two', messages: [] })
  expect(panel.hidden).toBe(true)
})
