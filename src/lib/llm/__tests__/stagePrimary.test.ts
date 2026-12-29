/**
 * daatan#2287 — a stage whose registry `primary` is not on Google: what its own leg sends,
 * what stays behind it, and what is refused. No stage does this today, so each test swaps
 * one in and puts it back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toJsonSchema } from '../jsonSchema'
import { STAGES, type StageEntry } from '../registry'
import { SchemaType } from '../schema-types'
import { ResilientLLMService } from '../service'
import { forStage, type LlmStage } from '../stageModels'
import { assertStagePrimaries, stagePrimaryProblems } from '../validateStages'

const openRouterKey = vi.hoisted(() => ({ value: 'or-test-key' }))
vi.mock('@/lib/services/google-auth', () => ({ googleAccessToken: vi.fn(async () => 'test-token') }))
vi.mock('@/lib/services/settings', () => ({
  getOpenRouterKey: () => openRouterKey.value,
  getOpenRouterModel: () => 'admin/chosen-model',
}))
vi.mock('@/lib/services/telegram', () => ({ notifyLlmError: vi.fn() }))

const stages: Record<LlmStage, StageEntry> = STAGES
const original = { ...STAGES }
const fetchMock = vi.fn()

function swap(stage: LlmStage, change: Partial<StageEntry>) {
  stages[stage] = { ...original[stage], ...change }
}

const sent = () =>
  fetchMock.mock.calls.map(([url, init]) => ({ url: String(url), body: JSON.parse(init.body as string) }))

const SCHEMA = { type: SchemaType.OBJECT as const, properties: { ok: { type: SchemaType.BOOLEAN as const } }, required: ['ok'] }

async function loadService() {
  vi.resetModules()
  return (await import('@/lib/llm')).llmService
}

beforeEach(() => {
  openRouterKey.value = 'or-test-key'
  vi.stubEnv('GOOGLE_VERTEX_PROJECT_ID', 'test-project')
  vi.stubEnv('GOOGLE_VERTEX_CLIENT_EMAIL', 'llm@test-project.iam.gserviceaccount.com')
  vi.stubEnv('GOOGLE_VERTEX_PRIVATE_KEY', 'test-private-key')
  vi.stubEnv('GEMINI_API_KEY', '')
  vi.stubEnv('OLLAMA_BASE_URL', '')
  fetchMock.mockReset()
  fetchMock.mockImplementation(async () => new Response('down', { status: 500 }))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  Object.assign(stages, original)
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('a stage with a non-Google primary', () => {
  it('forStage names the leg and sets no Google model override', () => {
    swap('translation_check', { primary: { provider: 'openrouter', model: 'vendor/model' } })
    const request = forStage('translation_check')
    expect(request.primary).toEqual({ provider: 'openrouter', model: 'vendor/model', timeoutMs: 15_000 })
    expect(request).not.toHaveProperty('model')
  })

  it('goes there first with every setting translated, then walks the whole chain on its own models', async () => {
    swap('tags', { primary: { provider: 'openrouter', model: 'vendor/model' }, params: { temperature: 0, reasoningBudget: 512, maxTokens: 900 } })
    const service = await loadService()
    await expect(service.generateContent({ ...forStage('tags'), prompt: 'p', schema: SCHEMA })).rejects.toThrow()

    const [own, vertex, openrouter] = sent()
    expect(own.url).toBe('https://openrouter.ai/api/v1/chat/completions')
    expect(own.body).toEqual({
      model: 'vendor/model',
      messages: [expect.objectContaining({ role: 'system' }), { role: 'user', content: 'p' }],
      temperature: 0,
      max_tokens: 900,
      reasoning: { max_tokens: 512 },
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'tags',
          strict: true,
          schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
        },
      },
      provider: { require_parameters: true },
    })
    expect(vertex.url).toContain('/models/gemini-3.8-flash:generateContent')
    expect(openrouter.body.model).toBe('meta-llama/llama-3.3-70b-instruct')
    expect(sent()).toHaveLength(3)
  })

  it('returns its answer, and primaryOnly tries no other leg', async () => {
    swap('tags', { primary: { provider: 'openrouter', model: 'vendor/model' } })
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'yes' } }] })))
    const service = await loadService()
    const response = await service.generateContent({ ...forStage('tags'), prompt: 'p' })
    expect(response.text).toBe('yes')
    expect(response.fallbackProvider).toBeUndefined()

    fetchMock.mockReset()
    fetchMock.mockImplementation(async () => new Response('down', { status: 500 }))
    await expect(service.generateContent({ ...forStage('tags'), prompt: 'p', primaryOnly: true })).rejects.toThrow(/OpenRouter 500/)
    expect(sent()).toHaveLength(1)
  })

  it('says why when its provider is not configured', async () => {
    openRouterKey.value = ''
    swap('tags', { primary: { provider: 'openrouter', model: 'vendor/model' } })
    const service = await loadService()
    await expect(service.generateContent({ ...forStage('tags'), prompt: 'p', primaryOnly: true })).rejects.toThrow(/no OpenRouter key/)
  })

  it('on Ollama, sends the schema as `format` and reasoning off as `think: false`', async () => {
    vi.stubEnv('OLLAMA_BASE_URL', 'http://ollama.test:11434')
    swap('search_query', { primary: { provider: 'ollama', model: 'local-model' } })
    const service = await loadService()
    await expect(
      service.generateContent({ ...forStage('search_query'), prompt: 'p', schema: SCHEMA, primaryOnly: true }),
    ).rejects.toThrow()
    expect(sent()[0]).toEqual({
      url: 'http://ollama.test:11434/api/generate',
      body: {
        model: 'local-model',
        prompt: 'p',
        format: toJsonSchema(SCHEMA).schema,
        think: false,
        stream: false,
        options: { temperature: 0 },
      },
    })
  })

  it('is not ignored by a service that cannot build the leg', async () => {
    swap('tags', { primary: { provider: 'openrouter', model: 'vendor/model' } })
    await expect(new ResilientLLMService([]).generateContent({ ...forStage('tags'), prompt: 'p' })).rejects.toThrow(/can't build/)
  })
})

describe('startup refusal', () => {
  const openrouter = { provider: 'openrouter', model: 'vendor/model' } as const

  it.each<[string, LlmStage, Partial<StageEntry>, RegExp]>([
    ['a direct Vertex stage', 'grounded_date', { primary: openrouter }, /calls Vertex directly/],
    ['Google Search', 'express_draft', { primary: openrouter, params: { googleSearch: true } }, /only Google has the googleSearch tool/],
    ['a thinking budget on Ollama', 'tags', { primary: { provider: 'ollama', model: 'm' } }, /no thinking budget/],
    ['a param the model quirk drops', 'tags', { primary: { provider: 'openrouter', model: 'xai.grok-4.7' } }, /quirk would drop/],
  ])('refuses %s', (_what, stage, change, message) => {
    swap(stage, change)
    expect(() => assertStagePrimaries()).toThrow(message)
  })

  it('refuses at LLM service load', async () => {
    vi.resetModules()
    const registry = await import('../registry')
    const fresh: Record<LlmStage, StageEntry> = registry.STAGES
    fresh.grounded_date = { ...fresh.grounded_date, primary: openrouter }
    await expect(import('@/lib/llm')).rejects.toThrow(/model registry/)
    vi.resetModules()
  })

  it('refuses a reasoningLevel where nothing would send it, and a budget the model rejects (daatan#2737)', () => {
    const helium = { provider: 'google', model: 'gemini-helium' } as const
    const problems = (stage: LlmStage, entry: StageEntry) => stagePrimaryProblems({ [stage]: entry })
    expect(problems('tags', { primary: openrouter, params: { reasoningLevel: 'LOW' } })).toHaveLength(1)
    expect(problems('grounded_date', { primary: helium, params: { reasoningLevel: 'LOW' } })).toHaveLength(1)
    expect(problems('tags', { primary: helium, params: { reasoningBudget: 512 } })).toHaveLength(1)
    expect(problems('tags', { primary: helium, params: { reasoningLevel: 'LOW' } })).toEqual([])
  })

  it('takes a swap the provider can carry', () => {
    expect(stagePrimaryProblems({ tags: { ...original.tags, primary: openrouter } })).toEqual([])
  })
})

describe('toJsonSchema', () => {
  it('translates nullable enums, drops Gemini-only formats and keeps date-time', () => {
    expect(
      toJsonSchema({
        type: SchemaType.OBJECT,
        properties: {
          side: { type: SchemaType.STRING, format: 'enum', enum: ['a', 'b'], nullable: true },
          when: { type: SchemaType.STRING, format: 'date-time', description: 'd' },
          list: { type: SchemaType.ARRAY, items: { type: SchemaType.INTEGER, format: 'int32' }, maxItems: 3 },
        },
        required: ['side'],
      }),
    ).toEqual({
      // Not strict: OpenAI's strict mode wants every property required.
      strict: false,
      schema: {
        type: 'object',
        properties: {
          side: { type: ['string', 'null'], enum: ['a', 'b', null] },
          when: { type: 'string', format: 'date-time', description: 'd' },
          list: { type: 'array', items: { type: 'integer' }, maxItems: 3 },
        },
        required: ['side'],
        additionalProperties: false,
      },
    })
  })

  it('translates every schema the app passes', async () => {
    const mods = await Promise.all([
      import('../schemas'),
      import('../gemini'),
      import('../expressPrediction'),
      import('@/lib/services/temporal-classifier'),
      import('@/lib/services/moderation'),
      import('@/lib/services/relation-typer'),
    ])
    const schemas = mods.flatMap((m) => Object.entries(m).filter(([k, v]) => /Schema$/.test(k) && v && typeof v === 'object'))
    expect(schemas.length).toBeGreaterThan(5)
    for (const [name, schema] of schemas) expect(() => toJsonSchema(schema as never), name).not.toThrow()
  })
})
