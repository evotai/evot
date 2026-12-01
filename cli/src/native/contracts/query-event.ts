import { isKnownRunKind, validateRunPayload, type RunPayloads } from './run-payload.js'
import { decode, nonEmptyText, object, oneOf, SchemaError, text, uint, type Schema } from './schema.js'

export interface RunEvent {
  event_id: string
  run_id: string
  session_id: string
  turn: number
  kind: string
  payload: Record<string, unknown>
  created_at: string
}

export type KnownRunEvent = {
  [K in keyof RunPayloads]: Omit<RunEvent, 'kind' | 'payload'> & { kind: K; payload: RunPayloads[K] }
}[keyof RunPayloads]

/** Narrows decoded events without closing the envelope to future event kinds. */
export function isKnownRunEvent(event: RunEvent): event is KnownRunEvent {
  return isKnownRunKind(event.kind)
}

/** Host bridge messages intentionally have no synthetic run/session envelope. */
export interface HostToolEvent {
  kind: 'host_tool_call'
  payload: {
    tool_name: string
    tool_call_id: string
    arguments: Record<string, unknown>
  }
}

export type QueryEvent = RunEvent | HostToolEvent

export function isHostToolEvent(event: QueryEvent): event is HostToolEvent {
  return event.kind === 'host_tool_call'
}

const hostToolEvent = object({
  kind: oneOf('host_tool_call'),
  payload: object({ tool_name: nonEmptyText, tool_call_id: nonEmptyText, arguments: object({}) }),
})
// `turn` is a Rust u32.
const turn: Schema<number> = { read(value, path) {
  const n = uint.read(value, path)
  if (n > 0xffff_ffff) throw new SchemaError(path)
  return n
} }
const runEnvelope = object({
  kind: text, payload: object({}), event_id: text, run_id: text, session_id: text, created_at: text, turn,
})
const queryEvent: Schema<QueryEvent> = { read(value, path) {
  const kind = object({ kind: text, payload: object({}) }).read(value, path).kind
  if (kind === 'host_tool_call') return hostToolEvent.read(value, path)
  const event = runEnvelope.read(value, path)
  validateRunPayload(event.kind, event.payload)
  return event as RunEvent
} }

/** Validate known payloads as well as the envelope. Unknown kinds stay
 * forward-readable. Diagnostics never echo tool arguments or credentials. */
export function decodeQueryEvent(json: string): QueryEvent {
  return decode(json, queryEvent, 'query event')
}
