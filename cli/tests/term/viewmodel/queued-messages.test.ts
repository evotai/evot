import { describe, expect, test } from 'bun:test'
import stripAnsi from 'strip-ansi'
import { blocksToLines } from '../../../src/term/viewmodel/types.js'
import {
  buildQueuedMessageBlocks,
  parseQueuedMessageLabel,
  queuedStatusLabel,
  type QueuedMessageItem,
} from '../../../src/term/viewmodel/queued-messages.js'
import { getTheme, resetThemeCache } from '../../../src/ui/theme/index.js'
import { visibleWidth } from '../../../src/ui/wrap.js'

const renderPlain = (items: readonly QueuedMessageItem[], columns = 80, options = {}) =>
  blocksToLines(buildQueuedMessageBlocks(items, columns, options)).map(line => stripAnsi(line))

describe('parseQueuedMessageLabel', () => {
  test('extracts known state prefixes and defaults bare strings to now', () => {
    expect(parseQueuedMessageLabel('[now] check cpu')).toEqual({ state: 'now', text: 'check cpu' })
    expect(parseQueuedMessageLabel('[after] follow up')).toEqual({ state: 'after', text: 'follow up' })
    expect(parseQueuedMessageLabel('[paused] resume me')).toEqual({ state: 'paused', text: 'resume me' })
    expect(parseQueuedMessageLabel('plain peer text')).toEqual({ state: 'now', text: 'plain peer text' })
  })
})

describe('buildQueuedMessageBlocks', () => {
  test('returns empty when there is nothing queued', () => {
    expect(buildQueuedMessageBlocks([], 80)).toEqual([])
    expect(buildQueuedMessageBlocks([{ state: 'now', text: '' }, { state: 'after', text: '   \n\t ' }], 80)).toEqual([])
  })

  test('renders steering, follow-up, compaction, and paused states with agy-style tree layout', () => {
    expect(renderPlain([
      { state: 'now', text: '这台机器上还有其他的在占cpu，你要注意' },
    ], 80, { attachedAbove: true })).toEqual([
      '▸ 这台机器上还有其他的在占cpu，你要注意',
      '  └ Sending to agent...',
    ])

    expect(renderPlain([
      { state: 'after', text: 'then summarize in PR' },
    ], 80, { attachedAbove: true })).toEqual([
      '▸ then summarize in PR',
      '  └ Queued for next turn',
    ])

    expect(renderPlain([
      { state: 'after', text: 'continue after compact' },
    ], 80, { attachedAbove: true, compacting: true })).toEqual([
      '▸ continue after compact',
      '  └ Queued after compaction',
    ])

    expect(renderPlain([
      { state: 'paused', text: 'wait for resume' },
    ], 80, { attachedAbove: true })).toEqual([
      '▸ wait for resume',
      '  └ Paused · ctrl+g to resume',
    ])
  })

  test('applies theme colors per state across dark and light schemes', () => {
    const previousTheme = process.env.EVOT_THEME
    try {
      for (const scheme of ['dark', 'light'] as const) {
        process.env.EVOT_THEME = scheme
        resetThemeCache()
        const theme = getTheme()
        const [blk] = buildQueuedMessageBlocks([
          { state: 'now', text: 'steer now' },
          { state: 'after', text: 'later' },
          { state: 'paused', text: 'held' },
        ], 80, { attachedAbove: true })
        expect(blk).toBeDefined()
        // Steering: muted caret + panelMutedFg body; muted branch + accent status
        expect(blk!.lines[0]!.spans).toEqual([
          { text: '▸ ', hex: theme.mutedHex },
          { text: 'steer now', hex: theme.panelMutedFg },
        ])
        expect(blk!.lines[1]!.spans).toEqual([
          { text: '  └ ', hex: theme.mutedHex },
          { text: 'Sending to agent...', hex: theme.accentHex },
        ])
        // Follow-up: muted status (not misleadingly highlighted as actively sending)
        expect(blk!.lines[3]!.spans[1]).toEqual({
          text: queuedStatusLabel('after'),
          hex: theme.mutedHex,
        })
        // Paused: accent status to draw attention to explicit resume
        expect(blk!.lines[5]!.spans[1]).toEqual({
          text: queuedStatusLabel('paused'),
          hex: theme.accentHex,
        })
      }
    } finally {
      if (previousTheme === undefined) delete process.env.EVOT_THEME
      else process.env.EVOT_THEME = previousTheme
      resetThemeCache()
    }
  })

  test('collapses whitespace and truncates wide CJK and long lines to terminal columns', () => {
    const longCjk = '这台机器上还有其他的进程在占cpu资源请你一定要注意一下性能波动'
    const lines = renderPlain([
      { state: 'now', text: '  multi\nline\tmsg  ' },
      { state: 'now', text: longCjk },
    ], 30, { attachedAbove: true })
    expect(lines[0]).toBe('▸ multi line msg')
    expect(lines[2]!.startsWith('▸ ')).toBe(true)
    expect(lines[2]!.endsWith('…')).toBe(true)
    expect(visibleWidth(lines[2]!)).toBeLessThanOrEqual(30)
  })

  test('shows at most three prompts and reports hidden rows', () => {
    const lines = renderPlain([
      { state: 'now', text: 'one' },
      { state: 'after', text: 'two' },
      { state: 'after', text: 'three' },
      { state: 'after', text: 'four' },
    ], 80, { attachedAbove: true })
    expect(lines).toEqual([
      '▸ one',
      '  └ Sending to agent...',
      '▸ two',
      '  └ Queued for next turn',
      '▸ three',
      '  └ Queued for next turn',
      '  ↓ 1 more queued',
    ])
  })

  test('uses marginTop=1 standalone and marginTop=0 when attached above', () => {
    const standalone = buildQueuedMessageBlocks([{ state: 'paused', text: 'held' }], 80)
    expect(standalone[0]!.marginTop).toBe(1)
    const attached = buildQueuedMessageBlocks([{ state: 'now', text: 'go' }], 80, { attachedAbove: true })
    expect(attached[0]!.marginTop).toBe(0)
  })
})
