/**
 * daatan#2287 — `maxTokens` on the main chain: every provider leg sends it under its own
 * name, and a request without it sends nothing (the request goldens pin that side too).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GeminiProvider } from '../providers/gemini'
import { OllamaProvider } from '../providers/ollama'
import { OpenRouterProvider } from '../providers/openrouter'
import { VertexProvider } from '../providers/vertex'
import { withModelQuirks } from '../service'
import type { LLMProvider } from '../types'

vi.mock('@/lib/services/google-auth', () => ({ googleAccessToken: vi.fn(async () => 'test-token') }))
vi.mock('@/lib/services/telegram', () => ({ notifyLlmError: vi.fn() }))

const legs: [string, LLMProvider, (body: Record<string, Record<string, unknown>>) => unknown][] = [
  [
    'Vertex',
    new VertexProvider({ projectId: 'p', clientEmail: 'e', privateKey: 'k', location: 'global', modelName: 'gemini-3.8-flash' }),
    (b) => b.generationConfig.maxOutputTokens,
  ],
  ['Gemini', new GeminiProvider({ apiKey: 'k', modelName: 'gemini-3.8-flash' }), (b) => b.generationConfig.maxOutputTokens],
  ['OpenRouter', new OpenRouterProvider({ apiKey: 'k', modelName: 'vendor/model' }), (b) => b.max_tokens],
  ['Ollama', new OllamaProvider({ modelName: 'llama' }), (b) => b.options.num_predict],
]

afterEach(() => vi.unstubAllGlobals())

async function sentBody(provider: LLMProvider, maxTokens?: number) {
  const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) => new Response('down', { status: 500 }))
  vi.stubGlobal('fetch', fetchMock)
  const request = withModelQuirks(provider, { prompt: 'x', ...(maxTokens !== undefined ? { maxTokens } : {}) })
  await expect(provider.generateContent(request)).rejects.toThrow()
  return JSON.parse(fetchMock.mock.calls[0][1]?.body as string)
}

describe.each(legs)('%s leg', (_name, provider, read) => {
  it('sends maxTokens', async () => {
    expect(read(await sentBody(provider, 321))).toBe(321)
  })

  it('sends no cap when the request has none', async () => {
    expect(read(await sentBody(provider))).toBeUndefined()
  })
})
