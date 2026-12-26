/**
 * The app's structured-output schemas are written in Gemini's dialect (`schema-types.ts`).
 * This turns one into JSON Schema for the providers that take that instead.
 */
import type { Schema } from './schema-types'

export interface JsonSchemaResult {
  schema: Record<string, unknown>
  /** Whether OpenAI's strict mode takes it: an object at the root, every property required. */
  strict: boolean
}

const KNOWN_KEYS = new Set(['type', 'description', 'nullable', 'format', 'enum', 'items', 'minItems', 'maxItems', 'properties', 'required'])
/** `enum` is Gemini's marker (the `enum` list carries the constraint); the number widths
 *  are annotations that JSON Schema has no keyword for. */
const DROPPED_FORMATS = new Set(['enum', 'float', 'double', 'int32', 'int64'])

export function toJsonSchema(schema: Schema): JsonSchemaResult {
  let allRequired = true
  const convert = (node: Schema): Record<string, unknown> => {
    const source: Record<string, unknown> = { ...node }
    // A key this function doesn't know would be lost without a word.
    const unknown = Object.keys(source).filter((k) => !KNOWN_KEYS.has(k))
    if (unknown.length) throw new Error(`schema keyword ${unknown.join(', ')} has no JSON Schema translation`)

    const { type, nullable, format, enum: values, items, properties, required, ...rest } = source
    const out: Record<string, unknown> = { ...rest, type: nullable ? [type, 'null'] : type }
    if (typeof format === 'string' && !DROPPED_FORMATS.has(format)) out.format = format
    if (values) out.enum = nullable ? [...(values as string[]), null] : values
    if (items) out.items = convert(items as Schema)
    if (properties) {
      const entries = Object.entries(properties as Record<string, Schema>)
      out.properties = Object.fromEntries(entries.map(([k, v]) => [k, convert(v)]))
      if (required) out.required = required
      out.additionalProperties = false
      if (entries.some(([k]) => !(required as string[] | undefined)?.includes(k))) allRequired = false
    }
    return out
  }
  const out = convert(schema)
  return { schema: out, strict: allRequired && out.type === 'object' }
}
