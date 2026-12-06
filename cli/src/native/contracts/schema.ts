/** Small JSON contract readers. Diagnostics contain schema paths only, never
 * values from tool output, credentials or model responses. Unknown keys survive. */
export interface Schema<T> {
  read(value: unknown, path: string): T
}
export type Infer<S> = S extends Schema<infer T> ? T : never

/** A value that does not match its schema. `path` is a JSON path, never data. */
export class SchemaError extends Error {
  constructor(readonly path: string, label = 'query event') {
    super(`Invalid ${label} at ${path}`)
  }
}

function invalid(path: string): never {
  throw new SchemaError(path)
}

/**
 * Parse and read one published payload, labelling failures for its boundary
 * (`Invalid ConfigInfo at $.protocol`). Parser messages are dropped: they can
 * quote private payload bytes.
 */
export function decode<T>(json: string, schema: Schema<T>, label: string): T {
  let value: unknown
  try { value = JSON.parse(json) } catch { throw new SchemaError('$ (JSON)', label) }
  return read(value, schema, label)
}

/** Read an already parsed value, labelling failures for its boundary. */
export function read<T>(value: unknown, schema: Schema<T>, label: string): T {
  try {
    return schema.read(value, '$')
  } catch (error) {
    if (error instanceof SchemaError) throw new SchemaError(error.path, label)
    throw error
  }
}

export const text: Schema<string> = { read(value, path) {
  if (typeof value !== 'string') invalid(path)
  return value
} }
/** A string that must not be empty. */
export const nonEmptyText: Schema<string> = { read(value, path) {
  if (typeof value !== 'string' || value === '') invalid(path)
  return value
} }
export const boolean: Schema<boolean> = { read(value, path) {
  if (typeof value !== 'boolean') invalid(path)
  return value
} }
// Rust unsigned counters may exceed JS safe precision in existing wire JSON.
// Reject negative/fractional/non-finite values, not otherwise readable u64s.
export const uint: Schema<number> = { read(value, path) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) invalid(path)
  return value
} }
/** A JSON integer of either sign (exit codes, timestamps). */
export const integer: Schema<number> = { read(value, path) {
  if (typeof value !== 'number' || !Number.isInteger(value)) invalid(path)
  return value
} }
/** A finite JSON number, fractions included (probabilities, ratios). */
export const number: Schema<number> = { read(value, path) {
  if (typeof value !== 'number' || !Number.isFinite(value)) invalid(path)
  return value
} }

export const json: Schema<unknown> = { read(value, path) {
  if (value === undefined) invalid(path)
  return value
} }
export function optional<T>(schema: Schema<T>): Schema<T | undefined> {
  return { read: (value, path) => value === undefined ? undefined : schema.read(value, path) }
}
export function nullable<T>(schema: Schema<T>): Schema<T | null> {
  return { read: (value, path) => value === null ? null : schema.read(value, path) }
}
export function oneOf<const T extends readonly string[]>(...values: T): Schema<T[number]> {
  return { read(value, path) {
    if (typeof value !== 'string' || !values.includes(value)) invalid(path)
    return value as T[number]
  } }
}
export function array<T>(schema: Schema<T>): Schema<T[]> {
  return { read(value, path) {
    if (!Array.isArray(value)) invalid(path)
    value.forEach((entry, index) => schema.read(entry, `${path}[${index}]`))
    return value as T[]
  } }
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
type Prettify<T> = { [K in keyof T]: T[K] } & {}
type ObjectShape<S extends Record<string, Schema<unknown>>> = Prettify<
  { [K in keyof S as undefined extends Infer<S[K]> ? never : K]: Infer<S[K]> } &
  { [K in keyof S as undefined extends Infer<S[K]> ? K : never]?: Exclude<Infer<S[K]>, undefined> }
>

export function object<const S extends Record<string, Schema<unknown>>>(fields: S): Schema<ObjectShape<S>> {
  return { read(value, path) {
    if (!isRecord(value)) invalid(path)
    for (const [key, schema] of Object.entries(fields)) schema.read(value[key], `${path}.${key}`)
    return value as ObjectShape<S>
  } }
}
/** A JSON object used as a map: every value matches `schema`. */
export function record<T>(schema: Schema<T>): Schema<Record<string, T>> {
  return { read(value, path) {
    if (!isRecord(value)) invalid(path)
    for (const [key, entry] of Object.entries(value)) schema.read(entry, `${path}.${key}`)
    return value as Record<string, T>
  } }
}
export function tagged<const S extends Record<string, Schema<unknown>>>(key: string, variants: S): Schema<Infer<S[keyof S]>> {
  return { read(value, path) {
    if (!isRecord(value)) invalid(path)
    const tag = value[key]
    if (typeof tag !== 'string' || !Object.hasOwn(variants, tag)) invalid(`${path}.${key}`)
    return variants[tag]!.read(value, path) as Infer<S[keyof S]>
  } }
}
export const toolDetail: Schema<[string, number]> = { read(value, path) {
  if (!Array.isArray(value) || value.length !== 2) invalid(path)
  text.read(value[0], `${path}[0]`)
  uint.read(value[1], `${path}[1]`)
  return value as [string, number]
} }
