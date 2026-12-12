import stripAnsi from 'strip-ansi'
import type { OutputLine } from '../../render/output.js'
import type { TurnChangeSummary } from '../../features/remote/turn-changes.js'
import { buildOutputBlocks } from './output.js'
import { blocksToLines } from './types.js'
import { truncateAnsiToWidth } from '../../ui/wrap.js'

/** Git reports the net change when available. The recorded tool patches are
 * independently useful on replay and outside Git, and never require a rescan. */
export function turnReview(lines: OutputLine[], summaries: WeakMap<OutputLine, TurnChangeSummary>, columns: number): string[] {
  const clean = (text: string) => truncateAnsiToWidth(stripAnsi(text).replace(/[\x00-\x1f\x7f-\x9f]/g, ' '), columns)
  const result = [clean(`› ${lines[0]?.text ?? ''}`)]
  const patches: OutputLine[] = []
  let headline: OutputLine | undefined
  for (const line of lines) {
    const summary = summaries.get(line)
    if (summary) {
      result.push(clean(`Git · ${summary.files} files · +${summary.added} −${summary.deleted}`))
      for (const f of summary.list) result.push(clean(`  ${f.binary ? 'binary' : `+${f.added} −${f.deleted}`}  ${f.name}`))
      if (summary.files > summary.list.length) result.push(`… ${summary.files - summary.list.length} more`)
    }
    if (line.cardRow?.role === 'headline') headline = line
    if (line.diffText) {
      if (headline) patches.push(headline)
      patches.push(line)
      headline = undefined
    }
    if (line.toolCard?.last) headline = undefined
  }
  if (patches.length) result.push(...blocksToLines(buildOutputBlocks(patches, { columns })))
  else result.push(clean('No recorded tool patches for this request.'))
  return result
}
