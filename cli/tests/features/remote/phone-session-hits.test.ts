import { expect, test } from 'bun:test'
import { upgradeSessionHits } from '../../../src/features/remote/phone-history.js'
import type { RemoteSnapshot } from '../../../src/features/remote/protocol.js'

const A = '019ecf98-a948-7ee1-b28a-e352da2aee40'
const B = 'ch_cad508a39f2fcee5c9d9abadf6bc6d37'

class FakeElement {
  className = ''
  type = ''
  textContent = ''
  dataset: Record<string, string> = {}
  attrs = new Map<string, string>()
  children: FakeElement[] = []
  parentElement: FakeElement | null = null
  readonly classList = {
    classes: new Set<string>(),
    add: (...names: string[]) => { for (const n of names) this.classList.classes.add(n) },
    has: (name: string) => this.classList.classes.has(name),
  }
  readonly ownerDocument: { createElement: (tag: string) => FakeElement }

  constructor(readonly tag: string, doc?: { createElement: (tag: string) => FakeElement }) {
    this.ownerDocument = doc ?? { createElement: (t: string) => new FakeElement(t, this.ownerDocument) }
  }

  setAttribute(name: string, value: string) { this.attrs.set(name, value) }
  getAttribute(name: string) { return this.attrs.get(name) ?? null }
  append(...nodes: FakeElement[]) {
    for (const node of nodes) { node.parentElement = this; this.children.push(node) }
  }
  replaceChildren(...nodes: FakeElement[]) {
    this.children = []
    this.textContent = ''
    this.append(...nodes)
  }
  querySelectorAll(tag: string): FakeElement[] {
    const out: FakeElement[] = []
    for (const child of this.children) {
      if (child.tag === tag) out.push(child)
      out.push(...child.querySelectorAll(tag))
    }
    return out
  }
}

function buildList(items: string[]) {
  const root = new FakeElement('div')
  const ul = root.ownerDocument.createElement('ul')
  for (const text of items) {
    const li = root.ownerDocument.createElement('li')
    li.textContent = text
    ul.append(li)
  }
  root.append(ul)
  return { root, ul }
}

test('upgrades session search bullets into tappable cards with enriched title and current-session state', () => {
  const { root, ul } = buildList([
    `${A} — 2026-10-29 — <img src=x onerror=alert(1)> Reduced query scan cost.`,
    `${B} — 2026-10-27 — Investigated alert storm`,
    'Keep ordinary bullets untouched',
  ])
  const snapshot = {
    sessionId: B,
    sessionSearch: {
      id: 1,
      query: 'alerts',
      phase: 'done',
      results: [
        { session: A, title: 'Planner cost audit', summary: 'Reduced query scan cost', workspace: 'databend', model: 'Claude Opus 5.5' },
      ],
    },
  } as unknown as RemoteSnapshot

  upgradeSessionHits(root, snapshot)

  expect(ul.classList.has('session-hit-list')).toBe(true)
  const [first, second, third] = ul.children
  const btnA = first!.children[0]!
  expect(btnA.tag).toBe('button')
  expect(btnA.dataset.openSession).toBe(A)
  expect(btnA.getAttribute('aria-current')).toBeNull()
  // Distinct saved title + 2-line summary + date · workspace · model · short id; HTML stays literal textContent.
  expect(btnA.children.map(c => [c.className, c.textContent])).toEqual([
    ['session-hit-title', 'Planner cost audit'],
    ['session-hit-summary', '<img src=x onerror=alert(1)> Reduced query scan cost'],
    ['session-hit-meta', '2026-10-29 · databend · Claude Opus 5.5 · 019ecf98'],
  ])

  // Without snapshot metadata (e.g. replayed history), falls back cleanly to summary + date + short id.
  const btnB = second!.children[0]!
  expect(btnB.dataset.openSession).toBe(B)
  expect(btnB.getAttribute('aria-current')).toBe('page')
  expect(btnB.children.map(c => [c.className, c.textContent])).toEqual([
    ['session-hit-title', 'Investigated alert storm'],
    ['session-hit-meta', '2026-10-27 · ch_cad50 · Current session'],
  ])

  // Ordinary list items remain plain text.
  expect(third!.children).toHaveLength(0)
  expect(third!.textContent).toBe('Keep ordinary bullets untouched')
})
