/**
 * Structured-output schema: the OpenAPI subset Gemini and Vertex accept as
 * `generationConfig.responseSchema`.
 *
 * A local copy of the types from `@google/generative-ai` 0.24 (deprecated), so that only
 * the Gemini provider imports that SDK (#2384, #1763). Vertex sends these objects
 * verbatim, and `providers/gemini.ts` hands them to the SDK unchanged: TypeScript treats
 * two enums with the same name and the same members/values as compatible, so keep the
 * enum named `SchemaType` and identical to the SDK's (the provider stops compiling if
 * either drifts).
 */
export enum SchemaType {
  STRING = 'string',
  NUMBER = 'number',
  INTEGER = 'integer',
  BOOLEAN = 'boolean',
  ARRAY = 'array',
  OBJECT = 'object',
}

export type Schema = StringSchema | NumberSchema | IntegerSchema | BooleanSchema | ArraySchema | ObjectSchema

interface BaseSchema {
  description?: string
  /** If true, the value can be null. */
  nullable?: boolean
}

export interface NumberSchema extends BaseSchema {
  type: SchemaType.NUMBER
  format?: 'float' | 'double'
}

export interface IntegerSchema extends BaseSchema {
  type: SchemaType.INTEGER
  format?: 'int32' | 'int64'
}

export type StringSchema = SimpleStringSchema | EnumStringSchema

export interface SimpleStringSchema extends BaseSchema {
  type: SchemaType.STRING
  format?: 'date-time' | undefined
  enum?: never
}

export interface EnumStringSchema extends BaseSchema {
  type: SchemaType.STRING
  format: 'enum'
  enum: string[]
}

export interface BooleanSchema extends BaseSchema {
  type: SchemaType.BOOLEAN
}

export interface ArraySchema extends BaseSchema {
  type: SchemaType.ARRAY
  items: Schema
  minItems?: number
  maxItems?: number
}

export interface ObjectSchema extends BaseSchema {
  type: SchemaType.OBJECT
  /** Must not be empty. */
  properties: { [k: string]: Schema }
  required?: string[]
}
