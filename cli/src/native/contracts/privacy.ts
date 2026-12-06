import { array, boolean, nullable, object, oneOf, optional, record, text, uint, type Infer, type Schema } from './schema.js'

const action = oneOf('mask', 'warn', 'block')
export const privacySettings = object({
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
const kindStats = object({ kind: text, values: uint, verified: optional(uint), masked: uint, warned: uint, blocked: uint })
const summary = object({
  days: uint, requests: uint, blocked: uint, by_target: record(object({ requests: uint, blocked: uint })),
  kinds: array(kindStats),
  recent: array(event),
})

const liveFinding = object({
  tag: text, kind: text, rule: text, action,
  preview: optional(text), at: text, label: optional(text), path: optional(text), line: optional(uint),
})
const savedPrivacyCard = object({ schema_version: optional(uint), cwd: text, findings: array(liveFinding) })
const liveNotice = object({ seq: uint, ...eventFields, tags: array(text), findings: optional(array(liveFinding)) })
export const privacyLive = object({ cursor: uint, notices: array(liveNotice) })

const privacyKind = object({ kind: text, category: oneOf('secret', 'custom') })
const privacyPack = object({ id: text, rules: uint, source: optional(nullable(text)), license: optional(nullable(text)) })
const kinds = array(privacyKind)
const packs = array(privacyPack)

export const privacyStatus = object({ settings: privacySettings, summary, kinds, packs })
export const privacyTags: Schema<string[]> = array(text)

export type PrivacyAction = Infer<typeof action>
export type PrivacySettings = Infer<typeof privacySettings>
export type PrivacyKindStats = Infer<typeof kindStats>
export type PrivacyKind = Infer<typeof privacyKind>
export type PrivacyPack = Infer<typeof privacyPack>
export type PrivacyBlockedFinding = Infer<typeof blockedFinding>
export type PrivacyOrigin = Infer<typeof origin>
export type PrivacyRuleCount = Infer<typeof ruleCount>
export type PrivacyEvent = Infer<typeof event>
export type PrivacySummary = Infer<typeof summary>
export type PrivacyLiveFinding = Infer<typeof liveFinding>
export type PrivacyLiveNotice = Infer<typeof liveNotice>
export type PrivacyLive = Infer<typeof privacyLive>
export type PrivacyStatus = Infer<typeof privacyStatus>
export type SavedPrivacyCard = Infer<typeof savedPrivacyCard>

export function readSavedPrivacyCard(value: unknown): SavedPrivacyCard | undefined {
  try {
    const card = savedPrivacyCard.read(value, '$.privacy_card')
    if ((card.schema_version ?? 0) <= 1 && card.findings.length) return card
  } catch { /* Older or newer clients may omit or not understand these display data. */ }
  return undefined
}
