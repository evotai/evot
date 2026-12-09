/**
 * Presentation for `/skill`.
 *
 * Kept apart from the filesystem walk and the install machinery so every layout
 * decision is a pure function of a model plus a terminal width. The grid math is
 * the part worth testing, and it should not need a real skills directory to run.
 *
 * Output here is already styled, so the lines it produces must be committed with
 * `preStyled: true` — the REPL's default `system` treatment paints whole lines
 * one flat gray, which is what made this command unreadable.
 */

import chalk from 'chalk'
import { homedir } from 'os'
import stringWidth from 'string-width'

import { getTheme } from '../../ui/theme/index.js'
import { inlineItemLines, sectionHeaderLines, SECTION_MUTED } from '../../ui/section.js'
import { renderCommandNotice } from '../../ui/command-notice.js'
import { OFFICIAL_URL } from './source.js'
import type { SkillDisplayResult } from './display.js'
import { wrapTextWithAnsi } from '../../ui/wrap.js'

const INDENT = 2
const MEMBER_INDENT = 4
const COLUMN_GAP = 2

/** Matches the `dim: true` span the viewmodel paints, so `/skill` sits in the
 *  same visual register as every other system line. */
function muted(text: string): string {
  return chalk.hex(SECTION_MUTED)(text)
}

export function tildify(dir: string): string {
  const home = homedir()
  if (dir === home) return '~'
  return dir.startsWith(`${home}/`) ? `~${dir.slice(home.length)}` : dir
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

export interface SkillUnitView extends SkillDisplayResult {
  /** Unit label: the group directory name, or a lone skill's own name. */
  name: string
  /** Display form of `name`. Directory groups carry a trailing `/`. */
  label: string
  /** Short source label: `@40b5130`, `acme/pack@1a2b3c4`, or `~/.evotai/skills`. */
  origin: string
  /** Last installed/updated date (`YYYY-MM-DD`), when known. */
  updatedAt?: string
  /** Whether this unit belongs to the auto-managed official catalog. */
  official?: boolean
  /** Skills inside a group, with the group's own name prefix stripped. Empty for a lone skill. */
  members: string[]
}

export interface SkillListView {
  units: SkillUnitView[]
  /** Total skills across every unit. */
  total: number
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

const CUSTOM_HINT = '/skill install <source> · update [name] · remove <name>'

interface Row {
  marker: string
  label: string
  origin: string
  updatedAt: string
  official: boolean
  count: string
}

function toRow(unit: SkillUnitView): Row {
  const grouped = unit.members.length > 0
  return {
    marker: grouped ? '●' : '○',
    label: unit.label,
    origin: unit.origin,
    updatedAt: unit.updatedAt ?? '',
    official: unit.official === true,
    count: grouped ? String(unit.members.length) : '',
  }
}

function rowLabelWidth(row: Row): number {
  return stringWidth(row.label)
}

function sectionTrailingWidths(section: Row[]): { originWidth: number; updatedWidth: number } {
  // Only rows carrying a trailing column (updated date or group count) size the
  // origin column, so a long local path on an undated row cannot push counts right.
  const trailing = section.filter((row) => row.updatedAt !== '' || row.count !== '')
  const originWidth = trailing.length ? Math.max(...trailing.map((row) => stringWidth(row.origin))) : 0
  const dated = section.filter((row) => row.updatedAt !== '')
  const updatedWidth = dated.length ? Math.max(...dated.map((row) => stringWidth(row.updatedAt))) : 0
  return { originWidth, updatedWidth }
}

function renderRow(
  row: Row,
  labelWidth: number,
  originWidth: number,
  updatedWidth = 0,
  showMarker = true,
): string {
  const theme = getTheme()
  const prefix = showMarker ? `${theme.accent.paint(row.marker)} ` : '  '
  const head = `${' '.repeat(INDENT)}${prefix}${theme.brandBold.paint(row.label)}`
  if (!row.origin && !row.updatedAt && !row.count) return head
  const labelPad = ' '.repeat(labelWidth - rowLabelWidth(row) + COLUMN_GAP)
  let out = `${head}${labelPad}${muted(row.origin)}`
  if (!row.updatedAt && !row.count) return out
  const originPad = ' '.repeat(Math.max(0, originWidth - stringWidth(row.origin)) + COLUMN_GAP)
  if (row.updatedAt) {
    out += `${originPad}${muted(row.updatedAt)}`
    if (!row.count) return out
    const updatedPad = ' '.repeat(Math.max(0, updatedWidth - stringWidth(row.updatedAt)) + COLUMN_GAP)
    return `${out}${updatedPad}${muted(row.count)}`
  }
  const dateSkip = updatedWidth > 0 ? updatedWidth + COLUMN_GAP : 0
  return `${out}${originPad}${' '.repeat(dateSkip)}${muted(row.count)}`
}

function renderSectionRows(
  section: Row[],
  columns: number,
  labelWidth: number,
  originWidth: number,
  updatedWidth: number,
  showMarker = true,
  stackWhenOverflow = true,
): string[] {
  const wide = section.map(row => renderRow(row, labelWidth, originWidth, updatedWidth, showMarker))
  if (!stackWhenOverflow || wide.every(line => stringWidth(line) <= columns)) return wide
  const theme = getTheme()
  const metaIndent = Math.min(MEMBER_INDENT + COLUMN_GAP, Math.max(0, columns - 1))
  const lines: string[] = []
  for (const row of section) {
    const prefix = showMarker ? `${theme.accent.paint(row.marker)} ` : '  '
    lines.push(`${' '.repeat(INDENT)}${prefix}${theme.brandBold.paint(row.label)}`)
    const meta = [row.origin, row.updatedAt, row.count].filter(Boolean).map(muted)
    if (meta.length > 0) {
      lines.push(...inlineItemLines(meta, columns, metaIndent, muted(' · ')))
    }
  }
  return lines
}

/** Detailed categorized inventory for `/skill list`. */
export function renderSkillInventoryLines(view: SkillListView, width: number): string[] {
  if (view.units.length === 0) return []

  const columns = Math.max(1, width)
  const rows = view.units.map(toRow)
  const official = rows.filter((row) => row.official)
  const custom = rows.filter((row) => !row.official)
  const labelWidth = Math.max(...rows.map(rowLabelWidth))

  const unitWord = view.units.length === 1 ? 'unit' : 'units'
  const lines = sectionHeaderLines('Skills', columns, `${view.total} · ${view.units.length} ${unitWord}`)
  lines.push('')

  const stackInventory = columns < 65
  const appendRows = (section: Row[]): void => {
    const { originWidth, updatedWidth } = sectionTrailingWidths(section)
    lines.push(...renderSectionRows(section, columns, labelWidth, originWidth, updatedWidth, true, stackInventory))
  }

  if (official.length > 0) {
    lines.push(...sectionHeaderLines('Official', columns, `auto-updated · ${OFFICIAL_URL}`))
    appendRows(official)
    if (custom.length > 0) lines.push('')
  }

  if (custom.length > 0) {
    lines.push(...sectionHeaderLines('Custom', columns))
    appendRows(custom)
  }

  return lines
}

/** Startup is a usage guide; `/skill list` remains the detailed inventory. */
export function renderSkillStartupLines(view: SkillListView, width: number): string[] {
  if (view.units.length === 0) return []
  const columns = Math.max(1, width)
  const theme = getTheme()
  const official = view.units.filter(unit => unit.official)
  const custom = view.units.filter(unit => !unit.official)
  const lines = [...sectionHeaderLines('Skills', columns), '']
  const labelWidth = Math.max(0, ...official.map(unit => stringWidth(unit.label)))
  const textColumn = MEMBER_INDENT + labelWidth + COLUMN_GAP
  // Stack on narrow terminals instead of leaving a tiny description column.
  const inline = columns - textColumn >= 40
  const appendText = (text: string, indent: number, paint: (text: string) => string): void => {
    const padding = ' '.repeat(Math.min(indent, columns - 1))
    for (const line of wrapTextWithAnsi(text, columns - padding.length)) {
      lines.push(padding + paint(line))
    }
  }

  if (official.length) {
    lines.push(`  ${theme.accent.paint('Official')} ${muted('· auto-updated')}`)
    for (const [index, unit] of official.entries()) {
      if (index > 0) lines.push('')
      const head = `${' '.repeat(MEMBER_INDENT)}${theme.brandBold.paint(unit.label)}`
      const indent = inline ? textColumn : MEMBER_INDENT + COLUMN_GAP
      if (unit.display) {
        if (inline) {
          const summary = wrapTextWithAnsi(unit.display.summary, columns - textColumn)
          lines.push(head + ' '.repeat(labelWidth - stringWidth(unit.label) + COLUMN_GAP) +
            theme.text.paint(summary[0] ?? ''))
          for (const line of summary.slice(1)) lines.push(' '.repeat(textColumn) + theme.text.paint(line))
        } else {
          lines.push(head)
          appendText(unit.display.summary, indent, theme.text.paint)
        }
        appendText(`"${unit.display.example}"`, indent, text => chalk.hex(theme.mutedHex)(text))
      } else {
        lines.push(head)
      }
      if (unit.warning) appendText(unit.warning, indent, text => theme.accent.paint(text))
    }
    if (custom.length) lines.push('')
  }

  if (custom.length) {
    // Startup rows omit markers, retaining alignment, origin, date, and group count
    // on wide terminals and stacking cleanly when narrow.
    const rows = view.units.map(toRow)
    const customRows = custom.map(toRow)
    const customLabelWidth = Math.max(...rows.map(rowLabelWidth))
    const { originWidth, updatedWidth } = sectionTrailingWidths(customRows)
    lines.push(...sectionHeaderLines('Custom', columns))
    lines.push(...renderSectionRows(customRows, columns, customLabelWidth, originWidth, updatedWidth, false))
  }
  return lines.flatMap(line => wrapTextWithAnsi(line, columns))
}

/** The `/skill list` block: shared inventory plus its management hint. */
export function renderSkillList(view: SkillListView, width: number): string {
  if (view.units.length === 0) return renderNotice('no skills installed')

  const lines = ['', ...renderSkillInventoryLines(view, width)]
  lines.push('', `${' '.repeat(INDENT)}${muted(CUSTOM_HINT)}`)
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Install / update / remove
// ---------------------------------------------------------------------------

export type UnitOutcome = 'new' | 'updated' | 'unchanged' | 'failed' | 'skipped' | 'removed'

export interface UnitNote {
  /** `warn` for something the user must act on, `info` for what we did for them. */
  kind: 'warn' | 'info'
  text: string
}

export interface UnitResult {
  name: string
  /** Skills the unit contains. `> 1` marks it as a group. */
  skills: number
  outcome: UnitOutcome
  /** Version transition, reason, or error message for the trailing column. */
  detail: string
  /** Requirement gaps and superseded removals, shown under the unit. */
  notes: UnitNote[]
}

export interface OperationView {
  title: string
  /** Only set when one source explains the whole operation (install). */
  source?: string
  units: UnitResult[]
  /** Skills present in the managed root afterwards, or undefined to omit. */
  total?: number
}

/** Either a one-line refusal/notice, or a full operation report. */
export type SkillOutcome = { notice: string } | { view: OperationView }

function marker(outcome: UnitOutcome): string {
  switch (outcome) {
    case 'new': return chalk.green('✓')
    case 'updated': return chalk.green('↑')
    case 'unchanged': return muted('=')
    case 'failed': return chalk.hex(getTheme().errorHex)('✗')
    case 'skipped': return muted('-')
    case 'removed': return chalk.yellow('✕')
  }
}

function unitLabel(unit: UnitResult): string {
  return unit.skills > 1 ? `${unit.name}/` : unit.name
}

function unitSize(unit: UnitResult): string {
  return unit.skills > 1 ? `${unit.skills} skills` : ''
}

export function renderOperation(view: OperationView): string {
  const theme = getTheme()
  const head = view.source
    ? `${' '.repeat(INDENT)}${theme.brandBold.paint(view.title)}  ${muted(view.source)}`
    : `${' '.repeat(INDENT)}${theme.brandBold.paint(view.title)}`
  if (view.units.length === 0) return head

  const labelWidth = Math.max(...view.units.map((unit) => stringWidth(unitLabel(unit))))
  const sizeWidth = Math.max(...view.units.map((unit) => stringWidth(unitSize(unit))))

  const lines: string[] = [head, '']
  for (const unit of view.units) {
    const label = unitLabel(unit)
    const size = unitSize(unit)
    let text = `${' '.repeat(INDENT)}${marker(unit.outcome)} ${theme.brandBold.paint(label)}`
    if (size || unit.detail) {
      text += ' '.repeat(labelWidth - stringWidth(label) + COLUMN_GAP)
      text += muted(size)
    }
    if (unit.detail) {
      text += ' '.repeat(sizeWidth - stringWidth(size) + COLUMN_GAP)
      // A failure reason reads in default ink; the `✗` already flags the row.
      text += unit.outcome === 'failed' ? unit.detail : muted(unit.detail)
    }
    lines.push(text)
    for (const note of unit.notes) {
      const glyph = note.kind === 'warn' ? chalk.yellow('!') : muted('·')
      lines.push(`${' '.repeat(MEMBER_INDENT)}${glyph} ${muted(note.text)}`)
    }
  }
  if (view.total !== undefined) {
    lines.push('', `${' '.repeat(INDENT)}${muted(`${view.total} skills installed`)}`)
  }
  return lines.join('\n')
}

/** A single-line result, for `/skill remove` and every refusal path. */
export function renderNotice(text: string): string {
  return renderCommandNotice({ message: text })
}

export function renderRemoved(text: string): string {
  return renderCommandNotice({ state: 'success', message: text })
}

/** The in-progress status line, replaced in place as the phases advance. */
export function renderProgress(phase: string): string {
  return renderCommandNotice({ state: 'progress', label: 'skill', message: phase })
}
