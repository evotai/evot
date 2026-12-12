import { expect, test } from 'bun:test'
import stripAnsi from 'strip-ansi'
import { buildToolCard, buildUserMessage, type OutputLine } from '../../../src/render/output.js'
import { TranscriptPager } from '../../../src/term/app/session/transcript-pager.js'
import { HistoryRenderCache } from '../../../src/term/viewmodel/history-cache.js'
import { turnReview } from '../../../src/term/viewmodel/turn-review.js'

function pagerFixture() {
  const history: OutputLine[] = []
  const cache = new HistoryRenderCache()
  const pager = new TranscriptPager(0)
  const sync = (columns: number) => {
    const lines = ['banner', ...cache.sync(history, columns)]
    pager.sync({ lines, requests: cache.requests, columns, expanded: false, banner: 1,
      review: (start, end) => turnReview(history.slice(start, end), new WeakMap(), columns) })
  }
  for (const name of ['first', 'second']) {
    history.push(...buildUserMessage(`${name} request ${'测试'.repeat(80)}`), ...buildToolCard({
      id: name, name: 'edit', args: { path: name + '.ts' }, status: 'done', details: { diff: `@@ -1 +1 @@\n-old\n+${name} patch` },
    }, false))
    sync(80)
  }
  const key = (char: string) => pager.handle({ type: 'char', char })
  return { cache, history, pager, sync, key }
}

test('incremental prompt anchors survive reflow and each review stays within one request', () => {
  const { cache, pager, sync, key } = pagerFixture()
  key(']'); key(']')
  expect(pager.top).toBe(cache.requests[1]!.row + 1)
  const old = pager.top
  sync(32)
  expect(pager.top).toBeGreaterThan(old)
  expect(pager.top).toBe(cache.requests[1]!.row + 1)
  const saved = pager.top
  key('r')
  const review = stripAnsi(pager.lines.join('\n'))
  expect(review).toContain('second patch')
  expect(review).not.toContain('first patch')
  pager.handle({ type: 'escape' })
  expect(pager.top).toBe(saved)
  key('['); key('r')
  expect(stripAnsi(pager.lines.join('\n'))).not.toContain('second patch')
})

test('a captured Git summary includes shell changes without manufacturing a tool patch', () => {
  const footer: OutputLine = { id: 'run-footer', kind: 'system', text: 'completed' }
  const summaries = new WeakMap([[footer, { id: 'run-1', files: 1, added: 3, deleted: 2,
    list: [{ name: 'shell-generated.ts', added: 3, deleted: 2 }] }]])
  const lines = turnReview([...buildUserMessage('Generate a file'), footer], summaries, 80)
  expect(lines.join('\n')).toContain('+3 −2  shell-generated.ts')
  expect(lines.at(-1)).toContain('No recorded tool patches')
  expect(turnReview([{ ...footer }], summaries, 80).join('\n')).not.toContain('shell-generated.ts')
})

test('search bypasses ANSI, cycles in both directions and restores the reading position', () => {
  const { pager, key } = pagerFixture()
  key('/'); pager.handle({ type: 'paste', text: 'REQUEST' }); pager.handle({ type: 'enter' })
  expect(pager.status).toContain('1/2')
  const first = pager.top
  key('N'); expect(pager.top).toBeGreaterThan(first)
  key('n'); expect(pager.top).toBe(first)
  pager.handle({ type: 'escape' })
  expect(pager.top).toBe(0)
  expect(pager.status).toBeUndefined()
})
