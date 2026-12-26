/**
 * The leg a stage gets when its registry `primary` is on a provider other than Google
 * (daatan#2287). It sends the stage's params translated for that provider; the chain's own
 * legs stay behind it, unchanged.
 */
import { getOpenRouterKey } from '@/lib/services/settings'
import { toJsonSchema } from './jsonSchema'
import { OllamaExactProvider } from './providers/exact/ollama'
import { OpenRouterExactProvider } from './providers/exact/openrouter'
import type { LLMProvider, LLMRequest, PrimaryLeg } from './types'

const DEFAULT_TIMEOUT_MS = 30_000

/** A leg whose provider isn't configured: it fails with the reason, so the call is logged as
 *  a failed provider and falls through (or throws, for `primaryOnly`). */
function unconfigured(name: string, primary: PrimaryLeg, missing: string): LLMProvider {
  return {
    name,
    generateContent: async () => {
      throw new Error(`stage primary ${primary.provider}/${primary.model} can't run: ${missing}`)
    },
  }
}

export function stageLeg(primary: PrimaryLeg): LLMProvider {
  const timeoutMs = primary.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (primary.provider === 'ollama') {
    const baseUrl = process.env.OLLAMA_BASE_URL
    if (!baseUrl) return unconfigured('Ollama', primary, 'OLLAMA_BASE_URL is not set')
    return new OllamaExactProvider({ baseUrl, modelName: primary.model, timeoutMs })
  }
  const apiKey = getOpenRouterKey()
  if (!apiKey) return unconfigured('OpenRouter', primary, 'no OpenRouter key (admin setting or OPENROUTER_API_KEY)')
  return new OpenRouterExactProvider({
    apiKey,
    modelName: primary.model,
    timeoutMs,
    title: 'Daatan Bot',
    // Without this OpenRouter may route to a backend that drops a param it doesn't support.
    routing: { require_parameters: true },
    system: (request: LLMRequest) =>
      request.schema ? 'You must respond with valid JSON only. No markdown, no explanation — only the JSON object.' : undefined,
    responseFormat: (request: LLMRequest) => {
      if (!request.schema) return undefined
      const { schema, strict } = toJsonSchema(request.schema)
      return { type: 'json_schema', json_schema: { name: request.stage ?? 'response', strict, schema } }
    },
  })
}
