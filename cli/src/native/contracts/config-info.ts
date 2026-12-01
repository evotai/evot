import { array, boolean, decode, nullable, number, object, oneOf, optional, text, type Schema } from './schema.js'

export type ModelProtocol = 'anthropic' | 'openai' | 'openai_responses'

export interface ModelOption {
  provider: string
  protocol?: ModelProtocol
  model: string
  spec: string
  group_label?: string
  group_order?: number
  sort_order?: number
  /** Effort tiers this model actually supports, ascending. Absent when the
   *  model has no selectable reasoning, so absence means "no effort control". */
  thinking_levels?: string[]
  /** The tier this model starts on, always a member of `thinking_levels`. */
  thinking_level?: string
  free?: {
    display_name?: string
    tagline?: string
    is_new?: boolean
    tier?: string
  }
  /** Present only while the server reports this cloud model temporarily
   *  unavailable. Informational: the model stays selectable. */
  availability?: ModelAvailability
}

/** `quota`: this account is over a token cap on the model. `upstream`: the
 *  model is failing for everyone. Other states may appear in later servers. */
export interface ModelAvailability {
  state: string
  message?: string
}

/** Published addon JSON. No version or fields are added by the decoder. */
export interface ConfigInfo {
  provider: string
  protocol: ModelProtocol
  envPath: string
  hasApiKey: boolean
  baseUrl: string | null
  availableModels: ModelOption[]
  thinkingLevel: string
  /** Advertised context capacity of the active model. Absent from older addons. */
  contextWindow?: number
  /** Retired field, decoded only for historical addon compatibility. */
  judge?: string
  /** The account's pinned landing model (cloud wire id), set with Space in the
   *  picker or by an admin. Absent when the account follows catalog rank. */
  defaultModel?: string
  /** Resolved user-level lifecycle executable. Absent from older addons. */
  sessionHook?: string
}

const protocol = oneOf('anthropic', 'openai', 'openai_responses')
// JSON numbers must be finite; `uint` would reject legitimate negative orders.
const modelOption = object({
  provider: text, model: text, spec: text, protocol: optional(protocol),
  group_label: optional(text), group_order: optional(number), sort_order: optional(number),
  thinking_levels: optional(array(text)), thinking_level: optional(text),
  free: optional(object({
    display_name: optional(text), tagline: optional(text), tier: optional(text), is_new: optional(boolean),
  })),
  availability: optional(object({ state: text, message: optional(text) })),
})
const configInfo: Schema<ConfigInfo> = object({
  provider: text, envPath: text, thinkingLevel: text, protocol, hasApiKey: boolean,
  baseUrl: nullable(text),
  contextWindow: optional(number), judge: optional(text), defaultModel: optional(text), sessionHook: optional(text),
  availableModels: array(modelOption),
})

/** Decode at the transport boundary, not in views. Unknown fields are retained
 * for additive wire evolution; malformed known fields fail before reaching UI.
 * Absent optional model metadata remains absent (legacy payloads are not rewritten).
 * Errors never include the supplied value: config can contain secrets.
 */
export function decodeConfigInfo(json: string): ConfigInfo {
  return decode(json, configInfo, 'ConfigInfo')
}
