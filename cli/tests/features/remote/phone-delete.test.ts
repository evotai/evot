import { expect, test } from 'bun:test'
import { inlineDelete } from '../../../src/features/remote/phone-delete.js'

function button() {
  return { title:'', innerHTML:'', attrs:new Map<string, string>(),
    toggleAttribute(key: string, on: boolean) { if (on) this.attrs.set(key, ''); else this.attrs.delete(key) },
    setAttribute(key: string, value: string) { this.attrs.set(key, value) },
  }
}

test('only the armed session can confirm, including after a catalog repaint', () => {
  const c = inlineDelete(), a = button(), b = button(), fresh = button()
  c.render(a, 'a', 'Alpha'); expect(a.title).toBe('Delete')
  expect(c.click(a, 'a', 'Alpha')).toBe(false)
  expect(a.attrs.get('aria-label')).toBe('Confirm deletion of Alpha')
  expect(c.click(b, 'b', 'Beta')).toBe(false)
  expect(a.attrs.has('data-confirm')).toBe(false)
  c.render(fresh, 'b', 'Beta'); expect(fresh.attrs.has('data-confirm')).toBe(true)
  expect(c.click(fresh, 'b', 'Beta')).toBe(true)
  expect(c.button).toBeUndefined()
})

test('cancelling restores the trash button and requires two new taps', () => {
  const c = inlineDelete(), a = button()
  expect(c.click(a, 'a', 'Alpha')).toBe(false)
  c.cancel(); expect(a.attrs.get('aria-label')).toBe('Delete Alpha')
  expect(c.click(a, 'a', 'Alpha')).toBe(false)
  expect(c.click(a, 'a', 'Alpha')).toBe(true)
})
