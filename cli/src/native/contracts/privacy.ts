import { array, boolean, nullable, object, oneOf, optional, record, text, uint, type Schema } from './schema.js'

/** `evot::privacy::PrivacySettings` as the addon publishes it. */
export type PrivacyAction = 'mask' | 'warn' | 'block'
export interface PrivacySettings {
  schema_version: number
  enabled: boolean
  secrets: boolean
  actions: Record<string, PrivacyAction>
  terms: string[]
  terms_any_case: boolean
  allow: string[]
}
export interface PrivacyKindStats { kind: string; values: number; verified?: number; masked: number; warned: number; blocked: number }
/** A kind the rule packs define; the CLI holds no list of its own. */
export interface PrivacyKind { kind: string; category: 'secret' | 'custom' }
export interface PrivacyPack { id: string; rules: number; source?: string | null; license?: string | null }
export interface PrivacyBlockedFinding { kind: string; rule: string; n: number; lines?: number[] }
/** One place in a request that held values. `label` is a command's description
 * or head, a path: taken after masking, never a piece of a value. */
export interface PrivacyOrigin { at: string; label?: string | null; n: number; lines?: number[]; blocks?: PrivacyBlockedFinding[] }
export interface PrivacyRuleCount { rule: string; values: number }
export interface PrivacyEvent {
  time: string; target: string; session?: string | null; blocked: boolean; kinds: string[]; reason: string
  /** Absent from records older than these fields. */
  provider?: string | null; model?: string | null; rules?: PrivacyRuleCount[]; origins?: PrivacyOrigin[]
}
export interface PrivacySummary {
  days: number
  requests: number
  blocked: number
  by_target: Record<string, { requests: number; blocked: number }>
  kinds: PrivacyKindStats[]
  recent: PrivacyEvent[]
}
export interface PrivacyLiveFinding {
  tag: string; kind: string; rule: string; action: PrivacyAction
  preview?: string; at: string; label?: string; path?: string; line?: number
}
/** One record as the running process made it; `tags` are placeholders, never values. */
export interface PrivacyLiveNotice extends PrivacyEvent { seq: number; tags: string[]; findings?: PrivacyLiveFinding[] }
export interface PrivacyLive { cursor: number; notices: PrivacyLiveNotice[] }
export interface PrivacyStatus { settings: PrivacySettings; summary: PrivacySummary; kinds: PrivacyKind[]; packs: PrivacyPack[] }

const action = oneOf('mask', 'warn', 'block')
export const privacySettings: Schema<PrivacySettings> = object({
  schema_version: uint, enabled: boolean, secrets: boolean,
  actions: record(action), terms: array(text), terms_any_case: boolean, allow: array(text),
})

const sourceLines = optional(array(uint))
const blockedFinding = object({ kind: text, rule: text, n: uint, lines: sourceLines })
const origin = object({ at: text, label: optional(nullable(text)), n: uint, lines: sourceLines, blocks: optional(array(blockedFinding)) })
const ruleCount = object({ rule: text, values: uint })
const eventFields = {
  time: text, target: oneOf('llm', 'share', 'sync', 'task', 'task_report', 'delivery'), session: optional(nullable(text)),
  blocked: boolean, kinds: array(text), reason: text,
  provider: optional(nullable(text)), model: optional(nullable(text)), rules: optional(array(ruleCount)), origins: optional(array(origin)),
}
const event = object(eventFields)

const summary: Schema<PrivacySummary> = object({
  days: uint, requests: uint, blocked: uint, by_target: record(object({ requests: uint, blocked: uint })),
  kinds: array(object({ kind: text, values: uint, verified: optional(uint), masked: uint, warned: uint, blocked: uint })),
  recent: array(event),
})

const liveFinding = object({
  tag: text, kind: text, rule: text, action,
  preview: optional(text), at: text, label: optional(text), path: optional(text), line: optional(uint),
})

export interface SavedPrivacyCard { schema_version?: number; cwd: string; findings: PrivacyLiveFinding[] }
const savedPrivacyCard = object({ schema_version: optional(uint), cwd: text, findings: array(liveFinding) })

export function readSavedPrivacyCard(value: unknown): SavedPrivacyCard | undefined {
  try {
    const card = savedPrivacyCard.read(value, '$.privacy_card')
    if ((card.schema_version ?? 0) <= 1 && card.findings.length) return card
  } catch { /* Older or newer clients may omit or not understand these display data. */ }
  return undefined
}

export const privacyLive: Schema<PrivacyLive> = object({
  cursor: uint,
  notices: array(object({ seq: uint, ...eventFields, tags: array(text), findings: optional(array(liveFinding)) })),
})

const kinds = array(object({ kind: text, category: oneOf('secret', 'custom') }))
const packs = array(object({ id: text, rules: uint, source: optional(nullable(text)), license: optional(nullable(text)) }))

export const privacyStatus: Schema<PrivacyStatus> = object({ settings: privacySettings, summary, kinds, packs })

export const privacyTags: Schema<string[]> = array(text)
