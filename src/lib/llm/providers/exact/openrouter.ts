import type { LLMProvider, LLMRequest, LLMResponse } from '../../types'
import { getAppUrl } from '@/lib/branding'
import { ProviderHttpError, requireText, withDeadline } from './shared'

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions'

export interface OpenRouterExactConfig {
  apiKey: string
  modelName: string
  timeoutMs: number
  /** `X-Title`, how the call shows up in OpenRouter's activity log. */
  title: string
  /** OpenRouter's `provider` routing object. */
  routing: Record<string, unknown>
  /** `response_format` for a request, or undefined for plain text. */
  responseFormat: (request: LLMRequest) => object | undefined
  /** A system message sent ahead of the prompt. */
  system?: (request: LLMRequest) => string | undefined
}

/** OpenRouter's `reasoning` object: 0 turns it off, a budget caps it, unset sends nothing. */
function reasoningParam(budget: number | undefined): Record<string, unknown> {
  if (budget === undefined) return {}
  return { reasoning: budget === 0 ? { enabled: false } : { max_tokens: budget } }
}

export class OpenRouterExactProvider implements LLMProvider {
  name = 'OpenRouter'

  constructor(private readonly config: OpenRouterExactConfig) {}

  modelFor(): string {
    return this.config.modelName
  }

  async generateContent(request: LLMRequest): Promise<LLMResponse> {
    const { apiKey, modelName, title, routing } = this.config
    const system = this.config.system?.(request)
    const responseFormat = this.config.responseFormat(request)

    return withDeadline(this.config.timeoutMs, request.signal, async (signal) => {
      const response = await fetch(OPENROUTER_URL, {
        method: 'POST',
        signal,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': getAppUrl(),
          'X-Title': title,
        },
        body: JSON.stringify({
          model: modelName,
          messages: [
            ...(system ? [{ role: 'system', content: system }] : []),
            { role: 'user', content: request.prompt },
          ],
          ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
          ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
          ...reasoningParam(request.thinkingBudget),
          ...(responseFormat ? { response_format: responseFormat } : {}),
          provider: routing,
        }),
      })

      if (!response.ok) {
        const body = await response.text()
        throw new ProviderHttpError(`OpenRouter ${response.status} for ${modelName}: ${body.slice(0, 200)}`, response.status, body)
      }

      const data = await response.json()
      return {
        text: requireText(data?.choices?.[0]?.message?.content, modelName),
        usage: {
          promptTokens: data?.usage?.prompt_tokens,
          completionTokens: data?.usage?.completion_tokens,
          totalTokens: data?.usage?.total_tokens,
        },
      }
    })
  }
}
