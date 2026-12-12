import { buildDiffLines } from './diff.js'
import type { OutputLine, ToolCardMembership, ToolCardState } from '../../render/output.js'
import { renderMarkdown } from '../../render/markdown.js'
import stringWidth from 'string-width'
import { line, block, plain, dim, bold, colored, ansi, type ViewBlock, type StyledLine, type StyledSpan } from './types.js'
import { spansWidth, wrapTextByWidth, truncateToWidth, truncateTailToWidth } from './width.js'
import { wrapTextWithAnsi } from '../../ui/wrap.js'
import { clipDisplayText, formatWallClock } from '../../ui/format.js'
import { isCompactWidth } from '../../ui/compact-width.js'
import { SECTION_MUTED } from '../../ui/section.js'
import { BOX_DRAWING_RE } from '../../markdown/primitives.js'
import { getTheme } from '../../ui/theme/index.js'
import stripAnsi from 'strip-ansi'
import { buildSystemBlock } from './system.js'
import { PROMPT_CARET } from './frame.js'

export interface OutputContext {
  prevKind?: string
  columns?: number
}

/**
 * Height of the compact reasoning window, in visual rows. Short blocks stay
 * in full; longer blocks show a hidden-row count and the newest rows. The
 * same window is retained when another block follows or the message commits.
 * ctrl+o shows the full block without a row limit.
 */
export const THINKING_FOLD_ROWS = 3

// Transcript panels: a full-width filled slab with a blank padded row above
// and below — pi's Box(paddingY=1, bg). The fill is what separates
// tool activity from the model's prose, which stays on the bare page. Tool
// cards keep the border cell blank and say their state through the fill
// (pi's pending/success/error); a notice card paints a rail in that cell.
// The rail is a block element (`▎`), not box drawing (`┃`): terminals size
// block elements to the cell, flush with its left edge, so the bar stays
// inside the fill and joins seamlessly across rows.
const PANEL_RAIL = '\u258e'
// User messages are not panels. A sent message keeps the composer's caret,
// so it looks as it did when typed; continuation rows hang under the text.
// Both leads are two cells, the column tool-card content starts on.
const USER_PROMPT = `${PROMPT_CARET} `
const USER_INDENT = '  '
// Rail (or blank) + gap on the left, one cell of fill on the right.
const PANEL_PAD_LEFT = 2
const PANEL_PAD_RIGHT = 1

/**
 * Lay a row out as part of a panel filled with `bg`. `rail` paints the
 * border-left cell. Without a known width the fill covers only the content
 * (the renderer still gets a well-formed line — it just cannot reach the
 * margin).
 */
function panelRow(
  spans: StyledSpan[],
  columns: number | undefined,
  bg: string,
  rail?: string,
): StyledLine {
  const used = PANEL_PAD_LEFT + spansWidth(spans)
  const fill = ' '.repeat(columns ? Math.max(PANEL_PAD_RIGHT, columns - used) : PANEL_PAD_RIGHT)
  const lead: StyledSpan = rail ? { text: PANEL_RAIL, hex: rail } : plain(' ')
  return { spans: [lead, plain(' '), ...spans, plain(fill)], bg }
}

/** Content width inside a panel. 0 means "unknown, do not wrap". */
function panelInnerWidth(columns: number | undefined): number {
  return columns ? Math.max(1, columns - PANEL_PAD_LEFT - PANEL_PAD_RIGHT) : 0
}

/** Card fill for a tool call. One fill for every state; status is shown on the glyph row. */
function toolCardBg(_state: ToolCardState): string {
  return getTheme().toolCardBg
}

/** Row fill for a diff row inside a card; context rows keep the card fill. */
function diffRowBg(kind: OutputLine['diffRow']): string | undefined {
  const theme = getTheme()
  if (kind === 'add') return theme.diffAddedBg
  if (kind === 'remove') return theme.diffRemovedBg
  if (kind === 'header') return theme.diffHeaderBg
  return undefined
}

/**
 * Wall-clock header shown above a user message, e.g. `[06:11 PM]`.
 *
 * Formatted from the timestamp captured when the message was built, so a
 * re-render (or the incremental history cache) reproduces the original time
 * instead of drifting to "now".
 */
export function formatClock(timestamp: number): string {
  return `[${formatWallClock(timestamp)}]`
}

// OSC 133 semantic zone markers (the shell-integration protocol). Wrapping each
// committed user/assistant message in a zone lets supporting terminals (iTerm2,
// WezTerm, Kitty, Ghostty, VSCode) jump between messages and select/copy a whole
// message as one block instead of hand-dragging across wrapped lines.
// Unsupported terminals ignore the sequences, and strip-ansi removes them, so
// line-width math is unaffected. Mirrors pi's user/assistant message components:
// first line gets 133;A (zone start), last line gets 133;B + 133;C (zone end).
//
// Boundaries come from per-line flags (zoneStart/zoneEnd) set by the message
// builders, not from inspecting neighbor lines. This keeps marker placement
// purely local so the incremental history cache (which flattens one commit at a
// time) produces byte-identical output to a full rebuild.
const OSC133_ZONE_START = '\x1b]133;A\x07'
const OSC133_ZONE_END = '\x1b]133;B\x07\x1b]133;C\x07'

function prependZoneMarker(b: ViewBlock): void {
  const first = b.lines[0]
  if (first) first.spans.unshift(plain(OSC133_ZONE_START))
}

function appendZoneMarker(b: ViewBlock): void {
  const last = b.lines[b.lines.length - 1]
  if (last) last.spans.push(plain(OSC133_ZONE_END))
}

const GFM_TABLE_SEP_RE = /^\|?[\s:]*-{3,}/m

function statusMarkColor(mark: string): 'red' | 'yellow' | 'green' | 'cyan' {
  return mark === '✗'
    ? 'red'
    : mark === '↻'
      ? 'yellow'
      : mark === '✓'
        ? 'green'
        : 'cyan'
}

/** Trim desktop-only noise (`exit 0`, `(ctrl+o)`) for phone-width tool rows. */
function compactToolMeta(mark: string, tail: string): string {
  const cleaned = tail
    .replace(/\s*\(ctrl\+o(?:\s+to\s+(?:expand|collapse))?\)/gi, '')
    .trim()
  if (!cleaned) return ''
  const parts = cleaned
    .split(' · ')
    .map(p => p.replace(/^·\s*/, '').trim())
    .filter(Boolean)
    .filter(p => !(mark === '✓' && p === 'exit 0'))
    .map(p => p.replace(/^(\d+)\s+lines?$/, '$1L'))
  return parts.join(' · ')
}

/**
 * Compact 1-line (or 2-line on detailed errors) tool row for narrow/mobile
 * screens (< 60 cols), replacing desktop's 5-row padded dark-blue slabs.
 */
function buildCompactToolPair(
  headline: Extract<NonNullable<OutputLine['cardRow']>, { role: 'headline' }>,
  status: Extract<NonNullable<OutputLine['cardRow']>, { role: 'status' }>,
  columns: number,
  prevKind: string | undefined,
): ViewBlock {
  const { name } = headline
  const arg = headline.arg.trimEnd()
  const { mark, tail } = status
  const color = statusMarkColor(mark)
  const meta = compactToolMeta(mark, tail)
  const marginTop = prevKind === 'tool' ? 0 : 1
  const markSpan = colored(mark, color, { bold: true })
  const nameSpan = bold(` ${name}`)
  const headWidth = stringWidth(`${mark} ${name}`)

  // Failed tools with descriptive reasons keep line 1 for command and line 2
  // for the full wrapped error reason so nothing important gets truncated away.
  if (mark === '✗' && meta && headWidth + (arg ? 2 + Math.min(12, stringWidth(arg)) : 0) + 3 + stringWidth(meta) > columns) {
    const argBudget = Math.max(0, columns - headWidth - 2)
    const headSpans: StyledSpan[] = [markSpan, nameSpan]
    if (arg && argBudget > 0) headSpans.push(dim(`  ${truncateToWidth(arg, argBudget)}`))
    const errAvail = Math.max(1, columns - 2)
    const errLines = wrapTextByWidth(meta, errAvail).map(c => line(dim(`  ${meta.slice(c.start, c.end)}`)))
    return block([line(...headSpans), ...errLines], marginTop)
  }

  const metaSuffix = meta ? ` · ${meta}` : ''
  const metaWidth = stringWidth(metaSuffix)
  const spans: StyledSpan[] = [markSpan, nameSpan]

  if (arg) {
    const argBudgetWithMeta = columns - headWidth - 2 - metaWidth
    if (argBudgetWithMeta >= 8) {
      spans.push(dim(`  ${truncateToWidth(arg, argBudgetWithMeta)}`))
      if (metaSuffix) spans.push(dim(metaSuffix))
    } else if (metaSuffix && columns - headWidth - metaWidth >= 0) {
      const argBudget = columns - headWidth - 2 - metaWidth
      if (argBudget >= 4) spans.push(dim(`  ${truncateToWidth(arg, argBudget)}`))
      spans.push(dim(metaSuffix))
    } else {
      const avail = Math.max(0, columns - headWidth - 2)
      if (avail > 0) spans.push(dim(`  ${truncateToWidth(arg, avail)}`))
    }
  } else if (metaSuffix) {
    const metaBudget = Math.max(0, columns - headWidth)
    if (metaBudget > 0) spans.push(dim(truncateToWidth(metaSuffix, metaBudget)))
  }

  return block([line(...spans)], marginTop)
}

/**
 * Compact 1-line run footer on narrow/mobile screens (`✳ 3s · 1 turn · 19:13`)
 * so it never wraps awkwardly onto column 0.
 */
function buildCompactRunFooter(rawText: string, columns: number, prevKind: string | undefined): ViewBlock | null {
  const plainText = stripAnsi(rawText).trim()
  if (!plainText.startsWith('✳ Ran for ')) return null
  const needsGap = prevKind !== undefined && prevKind !== 'system'
  const avail = Math.max(1, columns - 2)

  // Candidate 1: drop verbose words + seconds (`✳ 3s · 1 turn · thought <1s · 19:13`)
  let compact = plainText
    .replace(/^✳ Ran for /, '✳ ')
    .replace(/ · done (\d{2}:\d{2}):\d{2}$/, ' · $1')
    .replace(/ · done /, ' · ')
  if (stringWidth(compact) > avail) {
    // Candidate 2: drop thinking sub-duration before truncating
    compact = compact.replace(/ · thought [^·]+/, '')
  }
  if (stringWidth(compact) > avail) {
    compact = truncateToWidth(compact, avail)
  }
  return block([line(plain('  '), { text: compact, hex: SECTION_MUTED })], needsGap ? 1 : 0)
}

export function buildOutputBlocks(lines: OutputLine[], context: OutputContext | string = {}): ViewBlock[] {
  const blocks: ViewBlock[] = []
  const initialContext: OutputContext = typeof context === 'string' ? { prevKind: context } : context
  let prevKind: string | undefined = initialContext.prevKind
  const compact = isCompactWidth(initialContext.columns)

  for (let index = 0; index < lines.length; index++) {
    const ol = lines[index]!
    // Track which blocks this line produces so zone markers attach to its
    // first/last rendered line without disturbing the rest.
    const blockStart = blocks.length
    let nextPrevKind: string | undefined = ol.kind
    let zoneEndLine = ol
    let skipToolCardPaint = false
    // Lines inside a panel wrap to its inner width so the side padding
    // survives; everything else wraps to the full terminal.
    const wrapColumns = ol.toolCard
      ? (initialContext.columns ? panelInnerWidth(initialContext.columns) : undefined)
      : initialContext.columns
    switch (ol.kind) {
      case 'user': {
        // A shell-style prompt on the bare page: the brand caret leads the first
        // row and every other row hangs under the text, so a long or pasted
        // message reads as one unit without a fill or border around it. The
        // text wears the brand tint; assistant prose keeps the terminal ink.
        const cols = initialContext.columns
        const { panelMutedFg, brandHex, userFg } = getTheme()
        const availWidth = cols ? Math.max(1, cols - USER_INDENT.length) : 0
        const userLines: StyledLine[] = []
        if (ol.timestamp !== undefined) {
          userLines.push(line(plain(USER_INDENT), { text: formatClock(ol.timestamp), hex: panelMutedFg }))
        }
        let first = true
        const row = (text: string) => {
          // A blank continuation row stays empty, so a selection copies no indent.
          if (!first && !text) { userLines.push(line(plain(''))); return }
          const lead: StyledSpan = first ? { text: USER_PROMPT, hex: brandHex } : plain(USER_INDENT)
          first = false
          userLines.push(text ? line(lead, { text, hex: userFg }) : line(lead))
        }
        // Shift+Enter and pasted input carry hard newlines. Each logical line is
        // wrapped on its own so continuation rows keep the hanging indent.
        // Box-drawing rows (a pasted table) are never reflowed, as for
        // assistant prose: wrapping a border mid-cell shatters the grid.
        for (const segment of ol.text.split('\n')) {
          if (availWidth > 0 && segment && !BOX_DRAWING_RE.test(segment)) {
            for (const c of wrapTextByWidth(segment, availWidth)) row(segment.slice(c.start, c.end))
          } else {
            row(segment)
          }
        }
        blocks.push(block(userLines, 1))
        break
      }

      case 'assistant': {
        // Empty-text assistant lines are block-spacing separators inserted by
        // the stream machine. Continuation spacers keep the next rendered
        // assistant line in the same message, so headings in later streamed
        // chunks don't get another leading dot.
        if (!ol.text) {
          blocks.push(block([line(plain(''))]))
          nextPrevKind = ol.isContinuationSpacer ? 'assistant' : prevKind
          break   // intentionally skip normal prevKind update
        }
        const cols = initialContext.columns
        const avail = cols ? Math.max(1, cols - 2) : 0

        // When a terminal narrows after an assistant reply containing a GFM
        // table was already built wide, re-render that markdown chunk at the
        // narrow width so the table switches to the mobile card-list layout.
        if (compact && cols && ol.rawMarkdown && GFM_TABLE_SEP_RE.test(ol.rawMarkdown)) {
          let runEnd = index + 1
          while (
            runEnd < lines.length
            && lines[runEnd]!.kind === 'assistant'
            && lines[runEnd]!.rawMarkdown === ol.rawMarkdown
          ) runEnd++
          const run = lines.slice(index, runEnd)
          const hasOverwideTable = run.some(
            l => l.text && BOX_DRAWING_RE.test(stripAnsi(l.text)) && stringWidth(l.text) > avail,
          )
          if (hasOverwideTable) {
            const rerendered = renderMarkdown(ol.rawMarkdown, { columns: cols })
              .replace(/^\n+/, '')
              .replace(/\n+$/, '')
              .split('\n')
            let runPrevKind = prevKind
            for (const part of rerendered) {
              if (!part) {
                blocks.push(block([line(plain(''))]))
                continue
              }
              const isStart = runPrevKind !== 'assistant'
              const partDot = isStart ? colored('⏺ ', 'cyan') : plain('  ')
              const isPartBox = BOX_DRAWING_RE.test(stripAnsi(part))
              if (avail > 0 && !isPartBox && stringWidth(part) > avail) {
                const wrapped = wrapTextWithAnsi(part, avail)
                blocks.push(block(wrapped.map((w, k) => k === 0 ? line(partDot, plain(w)) : line(plain('  '), plain(w))), isStart ? 1 : 0))
              } else {
                blocks.push(block([line(partDot, plain(part))], isStart ? 1 : 0))
              }
              runPrevKind = 'assistant'
            }
            zoneEndLine = lines[runEnd - 1]!
            nextPrevKind = 'assistant'
            index = runEnd - 1
            break
          }
        }

        const isBlockStart = prevKind !== 'assistant'
        const dot = isBlockStart ? colored('⏺ ', 'cyan') : plain('  ')
        // Wrap at render-time width (prefix is 2 cols) so committed assistant
        // text reflows on resize instead of being truncated by the renderer.
        // Never reflow box-drawing rows (rendered tables, tree/diagram art):
        // wrapping a border line mid-cell shatters the grid. Those lines are
        // left intact and the renderer clips them if the terminal is narrower
        // — same rule as the markdown wrapper. Matches pi, which never re-wraps
        // structural block art.
        const isBoxArt = BOX_DRAWING_RE.test(stripAnsi(ol.text))
        if (avail > 0 && !isBoxArt && stringWidth(ol.text) > avail) {
          const wrapped = wrapTextWithAnsi(ol.text, avail)
          const asstLines = wrapped.map((w, k) =>
            k === 0 ? line(dot, plain(w)) : line(plain('  '), plain(w)),
          )
          blocks.push(block(asstLines, isBlockStart ? 1 : 0))
        } else {
          blocks.push(block([line(dot, plain(ol.text))], isBlockStart ? 1 : 0))
        }
        break
      }

      case 'thinking': {
        // Wrap each reasoning block as a unit before folding visual rows.
        // Adjacent blocks must not share a window: otherwise the later tail
        // would hide the earlier thought, including on a history rebuild.
        let end = index + 1
        while (
          end < lines.length
          && lines[end]!.kind === 'thinking'
          && lines[end]!.thinkingBlockId === ol.thinkingBlockId
          && lines[end]!.thinkingFold === ol.thinkingFold
        ) end++
        const isBlockStart = prevKind !== 'thinking'
          || (ol.thinkingBlockId !== undefined && ol.thinkingBlockId !== lines[index - 1]?.thinkingBlockId)
        blocks.push(buildThinkingBlock(lines.slice(index, end), isBlockStart, initialContext.columns))
        index = end - 1
        break
      }

      case 'tool': {
        // Compact mobile mode: collapse a simple 2-line tool card
        // (`headline` + `status`, no diff/body, non-notice) into one sleek row.
        if (
          compact
          && initialContext.columns
          && ol.toolCard?.first
          && !ol.toolCard.last
          && ol.toolCard.tone !== 'notice'
          && ol.cardRow?.role === 'headline'
        ) {
          const next = lines[index + 1]
          if (
            next?.kind === 'tool'
            && next.toolCard?.last
            && next.cardRow?.role === 'status'
            && next.cardRow.mark !== '⚠'
          ) {
            blocks.push(buildCompactToolPair(ol.cardRow, next.cardRow, initialContext.columns, prevKind))
            zoneEndLine = next
            skipToolCardPaint = true
            index++
            break
          }
        }
        if (ol.diffText !== undefined) {
          blocks.push(block(buildDiffLines(ol.diffText, wrapColumns, ol.diffGutter)))
          break
        }
        if (ol.diffRow) {
          // Diff rows are fully styled by the diff renderer; bypass the
          // headline/status heuristics so a `  5 + code` row is not re-dimmed.
          blocks.push(block(wrapToolLines(ol.text, wrapColumns).map(part => line(ansi(part)))))
          break
        }
        blocks.push(buildToolBlock(ol, wrapColumns, compact))
        break
      }

      case 'tool_result': {
        const rows = ol.toolCard?.tone === 'notice' && wrapColumns
          ? wrapTextWithAnsi(ol.text, wrapColumns) : [ol.text]
        blocks.push(block(rows.map(row => line(colored(row, 'gray')))))
        break
      }

      case 'verbose':
        blocks.push(buildVerboseBlock(ol.text, initialContext.columns))
        break

      case 'error': {
        // Failure ink goes on the mark, never the message: a standalone
        // `Error: <msg>` row becomes `✗ <msg>` with only the glyph in error
        // colour, and body rows inside a card (tool stderr, an LLM failure
        // reason) stay in the terminal's default ink. The reader spots the
        // failure by the single mark and reads the text as text.
        const cols = wrapColumns
        const standalone = ol.text.match(/^Error: (.*)$/s)
        // Preserve the 2-space indent used by LLM-error body lines so wrapped
        // continuations align under the first line. A standalone row hangs
        // its continuations under the message, past the mark.
        const indentMatch = ol.text.match(/^(\s*)/)
        const indent = standalone ? '  ' : indentMatch ? indentMatch[1]! : ''
        const body = standalone ? standalone[1]! : ol.text.slice(indent.length)
        const avail = cols ? Math.max(1, cols - indent.length) : 0
        const lead = (first: boolean): StyledSpan => (standalone && first ? colored('✗ ', 'red') : plain(indent))
        if (avail > 0 && stringWidth(body) > avail) {
          const chunks = wrapTextByWidth(body, avail)
          const errLines = chunks.map((c, i) => line(lead(i === 0), plain(body.slice(c.start, c.end))))
          blocks.push(block(errLines))
        } else {
          blocks.push(block([line(lead(true), plain(body))]))
        }
        break
      }

      case 'cancelled': {
        const cols = initialContext.columns
        const cancelledLines = cols
          ? wrapTextWithAnsi(ol.text, Math.max(1, cols))
          : ol.text.split(/\r\n|\r|\n/)
        blocks.push(block(cancelledLines.map(l => line(colored(l, 'yellow')))))
        break
      }

      case 'system': {
        if (compact && initialContext.columns && ol.preStyled) {
          const footer = buildCompactRunFooter(ol.text, initialContext.columns, prevKind)
          if (footer) {
            blocks.push(footer)
            break
          }
        }
        blocks.push(buildSystemBlock(ol.text, {
          columns: initialContext.columns, prevKind, preStyled: ol.preStyled,
        }))
        break
      }

      default:
        break
    }
    prevKind = nextPrevKind

    // A tool card lays every row it produced on its lifecycle fill and adds
    // the padded rows at its edges. Done per line from the line's own stamp,
    // so the incremental history cache stays byte-identical.
    if (ol.toolCard && !skipToolCardPaint && blocks.length > blockStart) {
      paintToolCard(blocks, blockStart, ol.toolCard, initialContext.columns, diffRowBg(ol.diffRow), compact)
    }

    // Attach OSC 133 zone markers from this line's own flags. Purely local, so
    // it is invariant to how the history is sliced across cache appends.
    if (blocks.length > blockStart) {
      if (ol.zoneStart) prependZoneMarker(blocks[blockStart]!)
      if (zoneEndLine.zoneEnd) appendZoneMarker(blocks[blocks.length - 1]!)
    }
  }

  return blocks
}

/**
 * Lay out one reasoning block. `✻` in the accent hue marks the block start
 * (assistant prose uses `⏺`), and the body is muted grey rather than dim
 * italic — dim italic on a dark terminal was barely legible, especially for
 * CJK. Continuations indent under the marker.
 *
 * The compact tail fold applies after wrapping: a header counts the hidden
 * rows, followed by the newest rows. It scrolls like `tail -f` while streaming
 * and stays in place when finished, so subsequent output never pulls those
 * rows away from the reader. Expanded blocks bypass the row budget.
 */
function buildThinkingBlock(run: OutputLine[], isBlockStart: boolean, columns?: number): ViewBlock {
  const theme = getTheme()
  const avail = columns ? Math.max(1, columns - 2) : 0
  const rows: StyledSpan[] = []
  for (const ol of run) {
    const wrapped = avail > 0 ? wrapTextWithAnsi(ol.text, avail) : [ol.text]
    for (const text of wrapped) rows.push(ol.thinkingStyle ? ansi(theme.thinkText.paint(text)) : dim(text))
  }
  const marker = isBlockStart ? ansi(theme.thinkHeader.paint('✻ ')) : plain('  ')
  const indent = plain('  ')
  const row = (body: StyledSpan, first: boolean): StyledLine => line(first ? marker : indent, body)
  // Hint rows are the one thing here not produced by the wrapper, so they are
  // clipped to the same content width the body rows wrapped to.
  const hint = (text: string): StyledSpan => dim(avail > 0 ? clipDisplayText(text, avail) : text)
  const marginTop = isBlockStart ? 1 : 0

  const fold = run[0]?.thinkingFold
  if (fold === undefined) {
    return block(rows.map((body, k) => row(body, k === 0)), marginTop)
  }

  // Narrow/mobile screens: condense multi-row collapsed thinking into one
  // sleek line (`✻ 21 rows · Let me check.`) instead of spending 3 rows + air
  // on every intermediate thought. Live and finished paths use the exact same
  // rule so height never jumps when reasoning settles.
  if (isCompactWidth(columns) && rows.length > 1) {
    let lastSnippet = ''
    for (let i = rows.length - 1; i >= 0; i--) {
      const plainRow = stripAnsi(rows[i]!.text).trim()
      if (plainRow) { lastSnippet = plainRow; break }
    }
    const countLabel = `${rows.length} rows`
    const countWidth = stringWidth(countLabel)
    const snippetBudget = avail > 0 ? avail - countWidth - 3 : 0
    const spans: StyledSpan[] = [marker, dim(countLabel)]
    if (lastSnippet && snippetBudget >= 6) {
      const clipped = clipDisplayText(lastSnippet, snippetBudget)
      spans.push(dim(' · '), ansi(theme.thinkText.paint(clipped)))
    }
    return block([line(...spans)], marginTop)
  }

  if (rows.length <= THINKING_FOLD_ROWS) {
    return block(rows.map((body, k) => row(body, k === 0)), marginTop)
  }
  const visible = rows.slice(rows.length - (THINKING_FOLD_ROWS - 1))
  const hidden = rows.length - visible.length
  return block([
    row(hint(`↑ ${hidden} rows (ctrl+o)`), true),
    ...visible.map(body => row(body, false)),
  ], marginTop)
}

function compactRailColor(card: ToolCardMembership): string {
  const theme = getTheme()
  if (card.tone === 'notice') return theme.accentHex
  if (card.state === 'error') return theme.errorHex
  if (card.state === 'pending') return theme.brandHex
  return theme.subtleHex
}

/**
 * Lay the blocks a tool-card line produced onto the card's lifecycle fill,
 * pi's ToolExecutionComponent: a Spacer above, then a Box whose background is
 * pending / success / error. The card's first line keeps its top margin and
 * gains the blank padded row that opens the slab; the last line gains the one
 * that closes it. `rowBg` swaps the fill for this line's rows only (diff
 * add/remove rows); the padding rows always use the card fill.
 *
 * On narrow/mobile screens (< 60 cols), multi-row cards (diffs, expanded
 * output, detailed failures) drop the heavy dark-blue slab and blank padding
 * rows in favour of a clean left rail, keeping diff row tints and privacy
 * notice fills intact.
 */
function paintToolCard(
  blocks: ViewBlock[],
  from: number,
  card: ToolCardMembership,
  columns: number | undefined,
  rowBg?: string,
  compact = false,
): void {
  const bg = toolCardBg(card.state)
  if (compact) {
    const rail = compactRailColor(card)
    const noticeBg = card.tone === 'notice' ? bg : undefined
    for (let index = from; index < blocks.length; index++) {
      const b = blocks[index]!
      b.lines = b.lines.map(l => {
        const fillBg = rowBg ?? l.bg ?? noticeBg
        if (fillBg) return panelRow(l.spans, columns, fillBg, rail)
        return { spans: [{ text: PANEL_RAIL, hex: rail }, plain(' '), ...l.spans] }
      })
      b.marginTop = index === from && card.first ? 1 : 0
    }
    return
  }
  // A notice (privacy) wears the accent rail on every row, padding included:
  // the same device that says "you said this" on the user message says "evot
  // is telling you this" here, and the rail column is what the eye scans.
  const rail = card.tone === 'notice' ? getTheme().accentHex : undefined
  for (let index = from; index < blocks.length; index++) {
    const b = blocks[index]!
    b.lines = b.lines.map(l => panelRow(l.spans, columns, rowBg ?? l.bg ?? bg, rail))
    b.marginTop = index === from && card.first ? 1 : 0
  }
  if (card.first) blocks[from]!.lines.unshift(panelRow([], columns, bg, rail))
  if (card.last) blocks[blocks.length - 1]!.lines.push(panelRow([], columns, bg, rail))
}

function buildToolBlock(ol: OutputLine, columns?: number, compact = false): ViewBlock {
  const text = ol.text
  const row = ol.cardRow
  if (row?.role === 'operation') {
    // Keep the columns stable as the run grows. Preserve file names and
    // line ranges at the end, but commands and patterns at the beginning.
    const { mark, title, target, tail } = row
    const lead = colored(`  ${mark} `, statusMarkColor(mark), { bold: true })
    const width = Math.max(0, (columns ?? 120) - 4)
    if (!target || width < 10) return block([line(lead, plain(clipDisplayText(title + tail, width)))])
    const titleWidth = Math.min(34, Math.floor(width * 0.4))
    const label = clipDisplayText(title, titleWidth)
    const gap = ' '.repeat(Math.max(2, titleWidth - stringWidth(label) + 2))
    const available = width - titleWidth - 2
    const status = clipDisplayText(tail, Math.floor(available / 2))
    const room = available - stringWidth(status)
    const subject = row.file ? truncateTailToWidth(target, room) : clipDisplayText(target, room)
    return block([line(lead, plain(label), dim(gap + subject), mark === '✗' ? plain(status) : dim(status))])
  }
  // Tool call line: `<glyph> <name>  <arg>` (no status mark — status lives on
  // the subordinate line below). Paint glyph cyan, name bold, arg dim. When the
  // line exceeds the terminal width, wrap the arg with aligned continuations.
  // Compact shell headings have a row budget; expanded headings show it all.
  if (row?.role === 'headline') {
    const { glyph, name } = row
    if (row.singleLine) {
      const prefix = `${glyph} ${name}`
      const room = (columns ?? 120) - stringWidth(prefix) - 2
      return block([line(colored(glyph, 'cyan', { bold: true }), bold(` ${name}`),
        dim(room > 0 ? `  ${clipDisplayText(row.arg, room)}` : ''))], 1)
    }
    const arg = row.arg.trimEnd()
    const maxRows = ol.commandMaxRows
    if (!arg) {
      return block([line(colored(glyph, 'cyan', { bold: true }), bold(` ${name}`))], 1)
    }
    // Prefix is `<glyph> <name>  ` — continuation lines indent to align under arg
    // on desktop, or use a tight 2-space indent on narrow screens so long
    // commands keep usable width.
    const prefixWidth = stringWidth(`${glyph} ${name}  `)
    const avail = columns ? Math.max(1, columns - prefixWidth) : 0
    if (avail > 0 && stringWidth(arg) > avail) {
      if (compact && columns) {
        const firstChunk = wrapTextByWidth(arg, avail)[0]
        const firstText = firstChunk ? arg.slice(firstChunk.start, firstChunk.end) : ''
        const rest = firstChunk ? arg.slice(firstChunk.end).trimStart() : arg
        const contAvail = Math.max(1, columns - 2)
        const contChunks = rest ? wrapTextByWidth(rest, contAvail) : []
        const totalRows = 1 + contChunks.length
        const allowedRows = maxRows ? Math.min(maxRows, totalRows) : totalRows
        const out: StyledLine[] = []
        const firstTruncated = allowedRows === 1 && totalRows > 1
        out.push(line(
          colored(glyph, 'cyan', { bold: true }),
          bold(` ${name}`),
          dim(`  ${firstTruncated ? `${truncateToWidth(firstText, Math.max(0, avail - 1))}…` : firstText}`),
        ))
        for (let k = 0; k < allowedRows - 1; k++) {
          const c = contChunks[k]!
          const fragment = rest.slice(c.start, c.end)
          const isLastClipped = k === allowedRows - 2 && allowedRows < totalRows
          const shown = isLastClipped ? `${truncateToWidth(fragment, Math.max(0, contAvail - 1))}…` : fragment
          out.push(line(dim(`  ${shown}`)))
        }
        return block(out, 1)
      }
      const chunks = wrapTextByWidth(arg, avail)
      const pad = ' '.repeat(prefixWidth)
      const visible = maxRows ? chunks.slice(0, maxRows) : chunks
      const lines: StyledLine[] = visible.map((c, k) => {
        const fragment = arg.slice(c.start, c.end)
        const shown = k === visible.length - 1 && visible.length < chunks.length
          ? `${truncateToWidth(fragment, Math.max(0, avail - 1))}…` : fragment
        return k === 0
          ? line(colored(glyph, 'cyan', { bold: true }), bold(` ${name}`), dim(`  ${shown}`))
          : line(dim(`${pad}${shown}`))
      })
      return block(lines, 1)
    }
    return block([line(colored(glyph, 'cyan', { bold: true }), bold(` ${name}`), dim(`  ${arg}`))], 1)
  }

  // Stable lifecycle row under a tool headline. Queued/running are cyan,
  // success is green, failure red, and retry yellow; metadata stays dim. A
  // `⚠` notice row stays wholly dim, like any detail row.
  if (row?.role === 'status' && row.mark !== '⚠') {
    const { mark, tail } = row
    const color = statusMarkColor(mark)
    const displayTail = compact ? (() => {
      const m = compactToolMeta(mark, tail)
      return m ? ` · ${m}` : ''
    })() : tail
    const spans = [colored(`  ${mark}`, color, { bold: true })]
    if (displayTail) {
      if (compact && columns) {
        const tailAvail = Math.max(1, columns - stringWidth(`  ${mark}`))
        if (stringWidth(displayTail) > tailAvail) {
          const chunks = wrapTextByWidth(displayTail.trimStart(), Math.max(1, columns - 4))
          const out: StyledLine[] = []
          chunks.forEach((c, idx) => {
            const frag = displayTail.trimStart().slice(c.start, c.end)
            if (idx === 0) out.push(line(colored(`  ${mark}`, color, { bold: true }), dim(` ${frag}`)))
            else out.push(line(dim(`    ${frag}`)))
          })
          return block(out)
        }
      }
      spans.push(dim(displayTail))
    }
    return block([line(...spans)])
  }

  if (text.startsWith('  ')) {
    const trimmed = text.trimStart()
    if (/^[{}\[\],]/.test(trimmed) || /^"[^"\\]*(?:\\.[^"\\]*)*"\s*:/.test(trimmed)) {
      return block(wrapToolLines(text, columns).map(l => line(plain(l))))
    }
    return block(wrapToolLines(text, columns).map(l => line(dim(l))))
  }
  return block(wrapToolLines(text, columns).map(l => line(plain(l))))
}

/**
 * Split a tool-output blob into physical lines and soft-wrap each to the
 * terminal width via the shared ANSI-aware primitive. This is what keeps
 * multi-line diffs and JSON output from being hard-truncated by the renderer
 * (which runs with auto-wrap off).
 */
function wrapToolLines(text: string, columns?: number): string[] {
  const width = columns ? Math.max(1, columns) : 0
  const out: string[] = []
  for (const physical of text.split(/\r\n|\r|\n/)) {
    if (width <= 0 || stringWidth(physical) <= width) {
      out.push(physical)
      continue
    }
    for (const wrapped of wrapTextWithAnsi(physical, width)) out.push(wrapped)
  }
  return out
}

function buildVerboseBlock(text: string, columns?: number): ViewBlock {
  const width = columns ? Math.max(1, columns) : 0
  if (width > 0 && stringWidth(stripAnsi(text)) > width) {
    return block(wrapTextWithAnsi(text, width).map(part => line(dim(part))), 1)
  }

  const naturalMatch = text.match(/^([●✓✗↻])\s+(LLM|COMPACT|SPILL)\s*(.*)$/)
  if (naturalMatch) {
    const status = naturalMatch[1]!
    const badge = naturalMatch[2]!
    const rest = naturalMatch[3] ?? ''
    const color = verboseStatusColor()
    const spans = [colored(status, color, { bold: true }), colored(` ${badge}`, color, { bold: true })]
    if (rest) spans.push(dim(` ${rest}`))
    return block([line(...spans)], 1)
  }

  const badgeMatch = text.match(/^\[(\w+)\]\s*(.*)$/)
  if (badgeMatch) {
    const badge = badgeMatch[1]!
    const rest = badgeMatch[2] ?? ''
    const statusMatch = rest.match(/^([●✓✗↻])\s*(.*)$/)
    const color = verboseStatusColor()
    const spans = [colored(`[${badge}]`, color, { bold: true })]
    if (statusMatch) {
      spans.push(colored(` ${statusMatch[1]}`, color, { bold: true }))
      const tail = statusMatch[2] ?? ''
      if (tail) spans.push(dim(` ${tail}`))
    } else if (rest) {
      spans.push(dim(` ${rest}`))
    }
    return block([line(...spans)], 1)
  }
  return block((width > 0 ? wrapTextWithAnsi(text, width) : [text]).map(part => line(dim(part))))
}

function verboseStatusColor(): 'cyan' {
  return 'cyan'
}
