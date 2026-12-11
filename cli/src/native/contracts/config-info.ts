import { array, boolean, decode, nullable, number, object, oneOf, optional, text, type Infer } from './schema.js'

const protocol = oneOf('anthropic', 'openai', 'openai_responses', 'google_interactions')
const modelAvailability = object({ state: text, message: optional(text) })
// JSON numbers must be finite; `uint` would reject legitimate negative orders.
const modelOption = object({
  provider: text, model: text, spec: text, protocol: optional(protocol),
  group_label: optional(text), group_order: optional(number), sort_order: optional(number),
  thinking_levels: optional(array(text)), thinking_level: optional(text),
  free: optional(object({
    display_name: optional(text), tagline: optional(text), tier: optional(text), is_new: optional(boolean),
  })),
  availability: optional(modelAvailability),
  account: optional(text),
})
const configInfo = object({
  provider: text, envPath: text, thinkingLevel: text, protocol, hasApiKey: boolean,
  baseUrl: nullable(text),
  contextWindow: optional(number), judge: optional(text), defaultModel: optional(text), sessionHook: optional(text),
  availableModels: array(modelOption),
})

export type ModelProtocol = Infer<typeof protocol>
export type ModelAvailability = Infer<typeof modelAvailability>
export type ModelOption = Infer<typeof modelOption>
export type ConfigInfo = Infer<typeof configInfo>

/** Decode at the transport boundary, not in views. Unknown fields are retained
 * for additive wire evolution; malformed known fields fail before reaching UI.
 * Absent optional model metadata remains absent (legacy payloads are not rewritten).
 * Errors never include the supplied value: config can contain secrets.
 */
export function decodeConfigInfo(json: string): ConfigInfo {
  return decode(json, configInfo, 'ConfigInfo')
}
