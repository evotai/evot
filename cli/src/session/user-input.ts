import { replayUserText, type ReplayTextPart } from './task-notification.js'

/** Legacy compaction envelope; explicit authored projections always win. */
export const COMPACT_SUMMARY_PREFIX = 'The conversation history before this'
export function isLegacyContextSummary(item: { text?: unknown; display_parts?: unknown }): boolean {
  return typeof item.text === 'string' && item.text.startsWith(COMPACT_SUMMARY_PREFIX)
    && !(Array.isArray(item.display_parts) && item.display_parts.some(part => part?.kind === 'user'))
}

/** The application publishes one shared display projection for CLI, browser
 * and recognition. Do not inspect runtime wording or strip XML here. */
export function replayUserInput(item: {
  text?: unknown
  display_parts?: unknown
  content?: unknown
  provenance?: unknown
}): ReplayTextPart[] {
  if (Array.isArray(item.display_parts)) return fromDisplayParts(item.display_parts)
  // Raw transcript.jsonl lines carry provenance but no computed display_parts.
  // Project them the same way Rust does so runtime-only inputs stay hidden.
  const projected = fromProvenance(item.content, item.provenance)
  if (projected) return projected
  return replayUserText(typeof item.text === 'string' ? item.text : '')
}

function fromDisplayParts(parts: unknown[]): ReplayTextPart[] {
  const result: ReplayTextPart[] = []
  for (const part of parts) {
    if (!part || typeof part !== 'object' || typeof (part as { text?: unknown }).text !== 'string') {
      throw new Error('Invalid transcript display part')
    }
    const { kind, text } = part as { kind?: unknown; text: string }
    switch (kind) {
      case 'user': result.push({ kind: 'user', text }); break
      case 'notice': result.push({ kind: 'command-notice', text }); break
      case 'legacy': result.push(...replayUserText(text)); break
      default: throw new Error(`Unsupported transcript display part: ${String(kind)}`)
    }
  }
  return result
}

interface ProvenanceSource {
  source?: unknown
  display?: unknown
}

/** Raw transcript provenance v1 → display parts; `null` when absent or legacy. */
function fromProvenance(content: unknown, provenance: unknown): ReplayTextPart[] | null {
  if (!provenance || typeof provenance !== 'object') return null
  const { schema_version: schemaVersion, sources } = provenance as {
    schema_version?: unknown
    sources?: unknown
  }
  if (schemaVersion !== 1 || !Array.isArray(sources) || !Array.isArray(content)) return null
  if (sources.length !== content.length) return null
  const result: ReplayTextPart[] = []
  for (let i = 0; i < content.length; i++) {
    const block = content[i] as { type?: unknown; text?: unknown } | null
    if (!block || block.type !== 'text' || typeof block.text !== 'string') continue
    const source = sources[i] as ProvenanceSource | null
    if (!source || typeof source !== 'object') continue
    if (source.source === 'user') {
      const last = result.at(-1)
      if (last?.kind === 'user') last.text += `\n${block.text}`
      else result.push({ kind: 'user', text: block.text })
    } else if (source.source === 'runtime' && typeof source.display === 'string') {
      result.push({ kind: 'command-notice', text: source.display })
    }
  }
  return result
}
