import { describe, expect, test } from 'bun:test'
import stringWidth from 'string-width'
import stripAnsi from 'strip-ansi'
import { renderMarkdown } from '../../../src/render/markdown.js'
import { buildAssistantLines, buildPrivacyCard, buildToolCard, type OutputLine } from '../../../src/render/output.js'
import { assistantMessageToOutputLines } from '../../../src/render/assistant.js'
import { buildRunFooterLine } from '../../../src/render/run-footer.js'
import { buildOutputBlocks } from '../../../src/term/viewmodel/output.js'
import { buildPromptBlocks, type PromptVMInput } from '../../../src/term/viewmodel/prompt.js'
import { buildTranscriptScrollOverlay } from '../../../src/term/viewmodel/transcript-scroll.js'
import { blocksToLines } from '../../../src/term/viewmodel/types.js'
import { getTheme } from '../../../src/ui/theme/index.js'

function renderAnsi(lines: OutputLine[], columns: number): string {
  return blocksToLines(buildOutputBlocks(lines, { columns })).join('\n')
}

function renderPlain(lines: OutputLine[], columns: number): string {
  return stripAnsi(renderAnsi(lines, columns))
}

function bgOpen(hex: string): string {
  const n = parseInt(hex.slice(1), 16)
  return `\x1b[48;2;${(n >> 16) & 0xff};${(n >> 8) & 0xff};${n & 0xff}m`
}

describe('narrow/mobile adaptive layout (< 60 cols)', () => {
  test('renders 2-column Markdown tables as clean bulleted key/value entries instead of crushed box grids', () => {
    const md = [
      '| 项 | 状态 |',
      '| --- | --- |',
      '| Xcode | **27.2 (27B52)** — 正好卡在 OpenScreens 的最低要求上 |',
      '| Provisioning Profile | **0 个** |',
      '| 配对的真机 | 只有两个模拟器（iPhone 17 / 17e），你的 SE 3 没连过 |',
      '| 磁盘 | 剩 20GB，够 |',
    ].join('\n')

    const narrow = stripAnsi(renderMarkdown(md, { columns: 42 }))
    expect(narrow).not.toContain('┌')
    expect(narrow).not.toContain('│')
    expect(narrow).toContain('· Xcode')
    expect(narrow).toContain('· Provisioning Profile  0 个')
    expect(narrow).toContain('· 配对的真机')
    expect(narrow).toContain('· 磁盘  剩 20GB，够')
    for (const row of narrow.split('\n')) {
      expect(stringWidth(row)).toBeLessThanOrEqual(40)
    }

    // Desktop terminals keep the horizontal Unicode box table intact.
    const desktop = stripAnsi(renderMarkdown(md, { columns: 80 }))
    expect(desktop).toContain('┌')
    expect(desktop).toContain('│')
  })

  test('renders 3-column Markdown tables as stacked cards on phone widths', () => {
    const md = [
      '| 事件 | 触发点 | 行为 |',
      '| --- | --- | --- |',
      '| TurnStarted | tasks/mod.rs:332 | 快照 turn_id 和当前 TokenUsage |',
      '| ToolCompleted | registry.rs:490 | 调用 account_thread_goal_progress |',
    ].join('\n')

    const narrow = stripAnsi(renderMarkdown(md, { columns: 42 }))
    expect(narrow).not.toContain('┌')
    expect(narrow).not.toContain('│')
    expect(narrow).toContain('· TurnStarted')
    expect(narrow).toContain('  触发点: tasks/mod.rs:332')
    expect(narrow).toContain('· ToolCompleted')
    expect(narrow).toContain('  触发点: registry.rs:490')
    for (const row of narrow.split('\n')) {
      expect(stringWidth(row)).toBeLessThanOrEqual(40)
    }
  })

  test('keeps genuinely tiny unwrapped tables as compact grids even on narrow widths', () => {
    const md = '| A | B |\n|---|---|\n| 1 | 2 |'
    const narrow = stripAnsi(renderMarkdown(md, { columns: 42 }))
    expect(narrow).toContain('┌')
    expect(narrow).toContain('│')
  })

  test('reflows pre-rendered wide tables with rawMarkdown into mobile card-list when viewed at 42 cols', () => {
    const md = [
      '## 本机实测结果',
      '',
      '| 项 | 状态 |',
      '| --- | --- |',
      '| Xcode | **27.2 (27B52)** — 正好卡在 OpenScreens 的最低要求上 |',
      '| Provisioning Profile | **0 个** |',
    ].join('\n')

    // Build initially at desktop width (100 cols), producing a wide Unicode table.
    const orig = Object.getOwnPropertyDescriptor(process.stdout, 'columns')
    Object.defineProperty(process.stdout, 'columns', { value: 100, configurable: true })
    let lines: OutputLine[]
    try {
      lines = buildAssistantLines(md)
    } finally {
      if (orig) Object.defineProperty(process.stdout, 'columns', orig)
      else Reflect.deleteProperty(process.stdout, 'columns')
    }
    expect(lines.some(l => l.text.includes('┌'))).toBe(true)

    // Viewing/resizing to 42 cols switches the table cleanly to compact card-list.
    const narrow = renderPlain(lines, 42)
    expect(narrow).not.toContain('┌')
    expect(narrow).toContain('· Provisioning Profile  0 个')
    for (const row of narrow.split('\n')) {
      expect(stringWidth(row)).toBeLessThanOrEqual(42)
    }
  })

  test('condenses simple collapsed tool calls into single compact grouped rows without heavy slab padding', () => {
    const t1 = buildToolCard({
      id: 't1',
      name: 'bash',
      args: { command: 'echo "=== codesigning identities ==="; security find-identity -v' },
      status: 'done',
      result: Array.from({ length: 8 }, (_, i) => `row ${i}`).join('\n'),
      details: { exit_code: 0 },
    })
    const t2 = buildToolCard({
      id: 't2',
      name: 'bash',
      args: { command: 'echo "=== paired devices ==="; xcrun devicectl list devices' },
      status: 'done',
      result: Array.from({ length: 19 }, (_, i) => `row ${i}`).join('\n'),
      details: { exit_code: 0 },
    })

    const ansi = renderAnsi([...t1, ...t2], 42)
    expect(ansi).not.toContain(bgOpen(getTheme().toolCardBg))

    const rows = stripAnsi(ansi).split('\n')
    // Leading margin + 2 compact tool rows right next to each other (no slab padding).
    expect(rows).toHaveLength(3)
    expect(rows[0]).toBe('')
    expect(rows[1]).toMatch(/^✓ bash\s+.*· 8L$/)
    expect(rows[2]).toMatch(/^✓ bash\s+.*· 19L$/)
    expect(rows[1]).not.toContain('exit 0')
    expect(rows[1]).not.toContain('ctrl+o')
    for (const row of rows) expect(stringWidth(row)).toBeLessThanOrEqual(42)
  })

  test('keeps detailed error messages readable on narrow failed tool calls', () => {
    const failed = buildToolCard({
      id: 't-err',
      name: 'bash',
      args: { command: 'xcodebuild -scheme OpenScreens' },
      status: 'error',
      result: 'xcodebuild: error: No signing certificate found',
      details: { exit_code: 65 },
    })
    const rows = renderPlain(failed, 42).split('\n').filter(Boolean)
    expect(rows.length).toBeGreaterThanOrEqual(2)
    expect(rows[0]).toStartWith('✗ bash')
    expect(rows.join(' ')).toContain('No signing certificate found')
    for (const row of rows) expect(stringWidth(row)).toBeLessThanOrEqual(42)
  })

  test('drops blank top/bottom slab padding on multi-row diff and notice cards while keeping tints and rail', () => {
    const theme = getTheme()
    const edit = buildToolCard({
      id: 'e1',
      name: 'edit',
      args: { path: 'cli/src/foo.ts' },
      status: 'done',
      result: 'ok',
      details: { diff: '@@ -1,2 +1,2 @@\n-old\n+new' },
    })
    const editRows = renderAnsi(edit, 42).split('\n').slice(1)
    // No blank padding row at top or bottom; rail leads every row.
    expect(stripAnsi(editRows[0]!).trim()).not.toBe('')
    expect(stripAnsi(editRows[editRows.length - 1]!).trim()).not.toBe('')
    expect(editRows.every(r => stripAnsi(r).startsWith('▎'))).toBe(true)
    expect(editRows.some(r => r.startsWith(bgOpen(theme.diffAddedBg)))).toBe(true)
    expect(editRows.some(r => r.startsWith(bgOpen(theme.diffRemovedBg)))).toBe(true)

    const notice = buildPrivacyCard({ kind: 'unavailable', reason: 'rule failed' })
    const noticeRows = renderAnsi(notice, 42).split('\n').slice(1)
    expect(stripAnsi(noticeRows[0]!).trim()).not.toBe('')
    expect(stripAnsi(noticeRows[noticeRows.length - 1]!).trim()).not.toBe('')
    expect(noticeRows.every(r => r.startsWith(bgOpen(theme.toolCardBg)))).toBe(true)
  })

  test('condenses collapsed multi-row thinking into one line consistently for live and finished views', () => {
    const text = Array.from({ length: 19 }, (_, i) => (i === 18 ? 'Let me check.' : `Step ${i + 1}`)).join('\n')
    const blocks = [{ type: 'thinking' as const, contentIndex: 0, text }]

    const live = renderPlain(assistantMessageToOutputLines(blocks, false, { streaming: true }), 42).trim()
    const done = renderPlain(assistantMessageToOutputLines(blocks, false, { streaming: false }), 42).trim()
    expect(done).toBe(live)
    expect(live.split('\n')).toHaveLength(1)
    expect(live).toContain('✻ 19 rows · Let me check.')
    expect(stringWidth(live)).toBeLessThanOrEqual(42)

    // Expanded (Ctrl+O) lifts the compact fold and shows every row.
    const expanded = renderPlain(assistantMessageToOutputLines(blocks, true), 42).trim().split('\n')
    expect(expanded.length).toBeGreaterThan(5)
  })

  test('keeps the run footer on one crisp indented line at 42 cols', () => {
    const footer = buildRunFooterLine(0, 3000, 1, 500)!
    const rows = renderPlain([footer], 42).split('\n').filter(Boolean)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatch(/^  ✳ 3s · 1 turn/)
    expect(stringWidth(rows[0]!)).toBeLessThanOrEqual(42)
  })

  test('drops decorative composer filler rows on phone widths and shows compact Esc hint in scroll overlay', () => {
    const base: PromptVMInput = {
      columns: 42,
      rows: 28,
      lines: [''],
      cursorLine: 0,
      cursorCol: 0,
      active: true,
      completion: null,
      ghostHint: '',
      placeholder: true,
      exitHint: false,
      model: 'evot-fast',
      provider: 'anthropic',
      thinkingLevel: 'max',
      logMode: false,
      dashboardUrl: null,
      cwd: '/tmp',
      gitBranch: null,
      contextTokens: 0,
      contextWindow: 0,
      backgroundProcessCount: 0,
      backgroundPanelDownAvailable: false,
    }
    const narrowHeight = blocksToLines(buildPromptBlocks(base)).length
    const desktopHeight = blocksToLines(buildPromptBlocks({ ...base, columns: 80 })).length
    // 2 fewer vertical rows on narrow terminals because blank filler rows drop.
    expect(narrowHeight).toBe(desktopHeight - 2)

    const scroll = buildTranscriptScrollOverlay(
      Array.from({ length: 1661 }, (_, i) => `line ${i}`),
      1510,
      42,
      28,
      false,
    )
    const bar = stripAnsi(scroll.lines[scroll.lines.length - 1]!)
    expect(stringWidth(bar)).toBe(42)
    expect(bar).toContain('Scroll 1511–1537/1661')
    expect(bar).toContain('Esc')
  })
})
