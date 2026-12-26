import type { LLMProvider, LLMRequest, LLMResponse } from '../../types'
import { vertexAccessToken, vertexChatCompletionsEndpoint, type VertexEnv } from '../vertex'
import { ProviderHttpError, requireText, withDeadline } from './shared'

export interface VertexMaasConfig {
  env: VertexEnv
  /** `publisher/model-maas`. */
  modelName: string
  timeoutMs: number
  responseFormat: object
}

/** An open-weight model Vertex hosts as a service, through its OpenAI-compatible endpoint. */
export class VertexMaasProvider implements LLMProvider {
  name = 'Vertex MaaS'

  constructor(private readonly config: VertexMaasConfig) {}

  modelFor(): string {
    return this.config.modelName
  }

  async generateContent(request: LLMRequest): Promise<LLMResponse> {
    const { env, modelName, responseFormat } = this.config
    // MaaS has an on/off switch only, no budget.
    if (request.thinkingBudget) throw new Error(`Vertex MaaS has no thinking budget (${modelName} was given ${request.thinkingBudget})`)

    return withDeadline(this.config.timeoutMs, request.signal, async (signal) => {
      const token = await vertexAccessToken(env)
      const response = await fetch(vertexChatCompletionsEndpoint(env), {
        method: 'POST',
        signal,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: modelName,
          messages: [{ role: 'user', content: request.prompt }],
          ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
          ...(request.maxTokens !== undefined ? { max_tokens: request.maxTokens } : {}),
          // The chat-template switch. `"thinking": {"type": "disabled"}` is accepted and
          // ignored there (GLM 5.2 kept thinking, 2026-12-04).
          ...(request.thinkingBudget === 0 ? { chat_template_kwargs: { enable_thinking: false } } : {}),
          response_format: responseFormat,
        }),
      })

      if (!response.ok) {
        const body = await response.text()
        throw new ProviderHttpError(`Vertex MaaS ${response.status} for ${modelName}: ${body.slice(0, 200)}`, response.status, body)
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
