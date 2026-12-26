import type { LLMProvider, LLMRequest, LLMResponse } from '../../types'
import { vertexAccessToken, vertexEndpoint, type VertexEnv } from '../vertex'
import { ProviderHttpError, requireText, withDeadline } from './shared'

export interface VertexExactConfig {
  env: VertexEnv
  /** May carry the `google/` prefix; the endpoint gets the bare name. */
  modelName: string
  timeoutMs: number
  /** Sent verbatim as `generationConfig.responseSchema`. */
  responseSchema: object
}

/**
 * The answer text of a Vertex candidate: every non-thought text part, joined. Gemini 3
 * can split an answer across several parts, so `parts[0].text` is not enough (#1763).
 */
function joinVertexText(parts: ReadonlyArray<{ text?: string; thought?: boolean }> | undefined): string | undefined {
  const texts = (parts ?? []).filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text as string)
  return texts.length > 0 ? texts.join('') : undefined
}

interface VertexExactResponse {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number }
}

/** Gemini's `generateContent` with a structured answer. */
export class VertexExactProvider implements LLMProvider {
  name = 'Vertex'

  constructor(private readonly config: VertexExactConfig) {}

  modelFor(): string {
    return this.config.modelName
  }

  async generateContent(request: LLMRequest): Promise<LLMResponse> {
    const { env, modelName, responseSchema } = this.config

    return withDeadline(this.config.timeoutMs, request.signal, async (signal) => {
      const token = await vertexAccessToken(env)
      const response = await fetch(vertexEndpoint(env, modelName.replace(/^google\//, ''), 'generateContent'), {
        method: 'POST',
        signal,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: request.prompt }] }],
          generationConfig: {
            ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
            ...(request.maxTokens !== undefined ? { maxOutputTokens: request.maxTokens } : {}),
            ...(request.thinkingBudget !== undefined ? { thinkingConfig: { thinkingBudget: request.thinkingBudget } } : {}),
            responseMimeType: 'application/json',
            responseSchema,
          },
        }),
      })

      if (!response.ok) {
        const body = await response.text()
        throw new ProviderHttpError(`Vertex ${response.status} for ${modelName}: ${body.slice(0, 200)}`, response.status, body)
      }

      const data = (await response.json()) as VertexExactResponse
      return {
        text: requireText(joinVertexText(data.candidates?.[0]?.content?.parts), modelName),
        usage: {
          promptTokens: data.usageMetadata?.promptTokenCount,
          completionTokens: data.usageMetadata?.candidatesTokenCount,
          totalTokens: data.usageMetadata?.totalTokenCount,
        },
      }
    })
  }
}
