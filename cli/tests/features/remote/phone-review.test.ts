import { expect, test } from 'bun:test'
import { reviewNavigation } from '../../../src/features/remote/phone-review.js'

function mockNode(tag: string) {
  const listeners = new Map<string, ((e: any) => void)[]>()
  const node: any = {
    tagName: tag.toUpperCase(),
    className: '',
    textContent: '',
    innerHTML: '',
    dataset: {} as Record<string, string>,
    attrs: {} as Record<string, string>,
    children: [] as any[],
    inert: false,
    open: false,
    contentWindow: tag === 'iframe' ? { id: 'review-frame' } : undefined,
    setAttribute(k: string, v: string) { node.attrs[k] = v },
    append(...items: any[]) { node.children.push(...items) },
    replaceChildren(...items: any[]) { node.children = [...items] },
    showModal() { node.open = true },
    close() { node.open = false },
    addEventListener(type: string, fn: (e: any) => void) {
      const list = listeners.get(type) ?? []; list.push(fn); listeners.set(type, list)
    },
    emit(type: string, event: any = {}) {
      for (const fn of listeners.get(type) ?? []) fn(event)
    },
  }
  return node
}

test('review sheet shows a themed loading shell, reveals on evot-review-ready, and closes cleanly via backdrop or iframe message', () => {
  const prev = {
    document: globalThis.document,
    window: globalThis.window,
    location: globalThis.location,
    history: globalThis.history,
    matchMedia: globalThis.matchMedia,
  }
  const winListeners = new Map<string, ((e: any) => void)[]>()
  const stack: Array<{ state: any; url: string }> = [{ state: null, url: 'http://localhost/?window=term-1' }]
  const emitWin = (type: string, e: any = {}) => { for (const fn of winListeners.get(type) ?? []) fn(e) }
  const hist = {
    get state() { return stack[stack.length - 1]!.state },
    pushState(state: any, _title: string, url: string) { stack.push({ state, url }) },
    back() { if (stack.length > 1) { stack.pop(); emitWin('popstate') } },
  }
  Object.assign(globalThis, {
    document: { documentElement: { dataset: { theme: 'dark' } }, createElement: (tag: string) => mockNode(tag) },
    window: { addEventListener: (t: string, fn: (e: any) => void) => { const list = winListeners.get(t) ?? []; list.push(fn); winListeners.set(t, list) } },
    location: { origin: 'http://localhost', get href() { return stack[stack.length - 1]!.url } },
    history: hist,
    matchMedia: () => ({ matches: false }),
  })
  try {
    const dialog = mockNode('dialog'), button = mockNode('button')
    const nav = reviewNavigation(dialog, button, () => 'term-1')
    nav.open('turn-42', 'cli/src/a.ts')
    expect(dialog.open).toBe(true)
    expect(dialog.dataset.ready).toBeUndefined()
    const stage = dialog.children[1]
    const [frame, shell] = stage.children
    expect(frame.src).toContain('/changes?')
    expect(frame.src).toContain('terminal=term-1')
    expect(frame.src).toContain('theme=dark')
    expect(frame.src).toContain('turn=turn-42')
    expect(shell.className).toBe('changes-shell')
    expect(shell.inert).toBe(false)

    // Foreign origin or wrong source cannot flip readiness.
    emitWin('message', { origin: 'https://evil.example', source: frame.contentWindow, data: 'evot-review-ready' })
    expect(dialog.dataset.ready).toBeUndefined()

    // Ready message from the review iframe reveals the diff and makes the loading shell inert.
    emitWin('message', { origin: 'http://localhost', source: frame.contentWindow, data: 'evot-review-ready' })
    expect(dialog.dataset.ready).toBe('true')
    expect(shell.inert).toBe(true)
    expect(shell.attrs['aria-hidden']).toBe('true')

    // Clicking the dimmed backdrop closes via history.back().
    dialog.emit('click', { target: dialog })
    expect(dialog.open).toBe(false)
    expect(dialog.children).toEqual([])

    // Reopening from the header button and closing via iframe message works identically.
    button.onclick()
    expect(dialog.open).toBe(true)
    const frame2 = dialog.children[1].children[0]
    emitWin('message', { origin: 'http://localhost', source: frame2.contentWindow, data: 'evot-close-changes' })
    expect(dialog.open).toBe(false)
  } finally {
    Object.assign(globalThis, prev)
  }
})
