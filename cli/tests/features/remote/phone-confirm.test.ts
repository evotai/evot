import { expect, test } from 'bun:test'
import { inlineConfirmation } from '../../../src/features/remote/phone-confirm.js'

function button() {
  return { title:'', innerHTML:'', attrs:new Map<string, string>(),
    toggleAttribute(key: string, on: boolean) { if (on) this.attrs.set(key, ''); else this.attrs.delete(key) },
    setAttribute(key: string, value: string) { this.attrs.set(key, value) },
  }
}

for (const kind of ['close', 'delete'] as const) {
  test(`${kind} confirms on the same target after a catalog repaint, not another row`, () => {
    const c = inlineConfirmation(), a = button(), b = button(), fresh = button()
    c.render(a, kind, 'a', 'Alpha')
    expect(a.title).toBe(kind === 'close' ? 'Close window' : 'Delete')
    const icon = a.innerHTML
    expect(c.click(a, kind, 'a', 'Alpha')).toBe(false)
    expect(a.innerHTML).not.toBe(icon)
    expect(a.attrs.get('aria-label')).toContain(kind === 'close' ? 'Confirm closing Alpha' : 'Confirm deletion of Alpha')
    expect(c.click(b, kind, 'b', 'Beta')).toBe(false)
    expect(a.innerHTML).toBe(icon)
    c.render(fresh, kind, 'b', 'Beta'); expect(fresh.attrs.has('data-confirm')).toBe(true)
    expect(c.click(fresh, kind, 'b', 'Beta')).toBe(true)
    expect(c.button).toBeUndefined()
  })
}

test('changing action or cancelling requires two new taps', () => {
  const c = inlineConfirmation(), close = button(), remove = button()
  expect(c.click(close, 'close', 'a', 'Alpha')).toBe(false)
  expect(c.click(remove, 'delete', 'a', 'Alpha')).toBe(false)
  expect(close.attrs.has('data-confirm')).toBe(false)
  c.cancel(); expect(remove.attrs.get('aria-label')).toBe('Delete Alpha')
  expect(c.click(close, 'close', 'a', 'Alpha')).toBe(false)
  expect(c.click(close, 'close', 'a', 'Alpha')).toBe(true)
})
