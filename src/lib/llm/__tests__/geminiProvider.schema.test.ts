import { describe, it, expect, vi, beforeEach } from 'vitest'

// The provider's only network edge is the SDK model; capture the config it is built with.
const getGenerativeModel = vi.hoisted(() => vi.fn())
vi.mock('@google/generative-ai', async (orig) => ({
  ...(await orig<typeof import('@google/generative-ai')>()),
  GoogleGenerativeAI: class {
    getGenerativeModel = getGenerativeModel
  },
}))

import { GeminiProvider } from '../providers/gemini'
import { SchemaType } from '../schema-types'
import { PROMPT_SCHEMAS } from '../promptPairs'

describe('local SchemaType (#2384)', () => {
  it('has exactly the SDK enum members and values', async () => {
    const sdk = await vi.importActual<typeof import('@google/generative-ai')>('@google/generative-ai')
    expect(Object.entries(SchemaType)).toEqual(Object.entries(sdk.SchemaType))
  })
})

describe('GeminiProvider responseSchema', () => {
  beforeEach(() => {
    getGenerativeModel.mockReset().mockReturnValue({
      generateContent: vi.fn().mockResolvedValue({ response: { text: () => '{}', usageMetadata: undefined } }),
    })
  })

  it('passes the request schema object through untouched', async () => {
    const schema = PROMPT_SCHEMAS['express-prediction']!
    await new GeminiProvider({ apiKey: 'k', modelName: 'm' }).generateContent({ prompt: 'p', schema })
    const { generationConfig } = getGenerativeModel.mock.calls[0][0]
    expect(generationConfig.responseMimeType).toBe('application/json')
    expect(generationConfig.responseSchema).toBe(schema)
  })

  it('sends no schema for a text request', async () => {
    await new GeminiProvider({ apiKey: 'k', modelName: 'm' }).generateContent({ prompt: 'p' })
    const { generationConfig } = getGenerativeModel.mock.calls[0][0]
    expect(generationConfig.responseMimeType).toBe('text/plain')
    expect(generationConfig.responseSchema).toBeUndefined()
  })
})
