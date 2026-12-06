import { afterEach, describe, expect, test } from 'bun:test'
import chalk from 'chalk'
import { darkTheme, lightTheme, getTheme, resetThemeCache } from '../../src/ui/theme/index.js'
import { getRgbColorLuminance } from '../../src/ui/terminal-colors.js'
import { buildOutputBlocks } from '../../src/term/viewmodel/output.js'
import { styledLineToAnsi } from '../../src/term/viewmodel/types.js'

const previousTheme = process.env.EVOT_THEME
const previousLevel = chalk.level
afterEach(() => {
  if (previousTheme === undefined) delete process.env.EVOT_THEME
  else process.env.EVOT_THEME = previousTheme
  chalk.level = previousLevel
  resetThemeCache()
})

function luminance(hex: string): number {
  return getRgbColorLuminance({
    r: parseInt(hex.slice(1, 3), 16),
    g: parseInt(hex.slice(3, 5), 16),
    b: parseInt(hex.slice(5, 7), 16),
  })
}
function contrast(a: string, b: string): number {
  const left = luminance(a)
  const right = luminance(b)
  return (Math.max(left, right) + 0.05) / (Math.min(left, right) + 0.05)
}

describe('issue #43: panel palettes and user message colours', () => {
  test('both palettes provide readable body and timestamp contrast', () => {
    for (const theme of [darkTheme(), lightTheme()]) {
      expect(contrast(theme.panelFg, theme.panelBg)).toBeGreaterThanOrEqual(7)
      expect(contrast(theme.panelMutedFg, theme.panelBg)).toBeGreaterThanOrEqual(4.5)
    }
  })

  test('user message text holds paragraph contrast on a plain page', () => {
    expect(contrast(darkTheme().userFg, '#1e1e1e')).toBeGreaterThanOrEqual(7)
    expect(contrast(lightTheme().userFg, '#ffffff')).toBeGreaterThanOrEqual(5.5)
  })

  for (const scheme of ['light', 'dark'] as const) {
    test(`${scheme} user message is unfilled brand-tinted text behind a brand prompt, including wrapped and multiline input`, () => {
      process.env.EVOT_THEME = scheme
      resetThemeCache()
      chalk.level = 3
      const theme = getTheme()
      for (const columns of [undefined, 18, 80]) {
        const blocks = buildOutputBlocks([
          { id: 'user', kind: 'user', text: 'test message\n中文换行 text\n\nlong text that wraps on narrow terminals', timestamp: 0 },
        ], { columns })
        const rows = blocks.flatMap(block => block.lines)
        expect(rows.every(row => row.bg === undefined)).toBe(true)
        const clock = rows[0]!.spans.find(span => span.text.startsWith('['))
        expect(clock?.hex).toBe(theme.panelMutedFg)
        expect(styledLineToAnsi(rows[0]!)).toContain(chalk.hex(theme.panelMutedFg)(clock!.text))
        const prompts = rows.flatMap(row => row.spans).filter(span => span.text === '❭ ')
        expect(prompts).toEqual([{ text: '❭ ', hex: theme.brandHex }])
        const text = rows.slice(1).flatMap(row => row.spans.slice(1)).filter(span => span.text.trim())
        expect(text.length).toBeGreaterThanOrEqual(3)
        for (const span of text) {
          expect(span.hex).toBe(theme.userFg)
          expect(styledLineToAnsi({ spans: [span] })).toContain(chalk.hex(theme.userFg)(span.text))
        }
      }
    })
  }

  test('unfilled assistant prose still inherits terminal foreground', () => {
    const blocks = buildOutputBlocks([{ id: 'assistant', kind: 'assistant', text: 'Hello' }])
    const row = blocks[0]?.lines[0]
    expect(row?.bg).toBeUndefined()
    expect(row?.spans.find(span => span.text === 'Hello')?.hex).toBeUndefined()
  })
})
