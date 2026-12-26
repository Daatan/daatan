import type { LLMProvider, LLMRequest, LLMResponse } from '../../types'
import { toJsonSchema } from '../../jsonSchema'
import { ProviderHttpError, requireText, withDeadline } from './shared'

export interface OllamaExactConfig {
  baseUrl: string
  modelName: string
  timeoutMs: number
}

export class OllamaExactProvider implements LLMProvider {
  name = 'Ollama'

  constructor(private readonly config: OllamaExactConfig) {}

  modelFor(): string {
    return this.config.modelName
  }

  async generateContent(request: LLMRequest): Promise<LLMResponse> {
    const { baseUrl, modelName } = this.config
    // Ollama can only switch thinking off or leave it to the model. The registry check
    // refuses a budget at startup; this covers a request built by hand.
    if (request.thinkingBudget) throw new Error(`Ollama has no thinking budget (${modelName} was given ${request.thinkingBudget})`)

    return withDeadline(this.config.timeoutMs, request.signal, async (signal) => {
      const response = await fetch(`${baseUrl}/api/generate`, {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: modelName,
          prompt: request.prompt,
          ...(request.schema ? { format: toJsonSchema(request.schema).schema } : {}),
          ...(request.thinkingBudget === 0 ? { think: false } : {}),
          stream: false,
          options: {
            temperature: request.temperature,
            num_predict: request.maxTokens,
          },
        }),
      })

      if (!response.ok) {
        const body = await response.text()
        throw new ProviderHttpError(`Ollama ${response.status} for ${modelName}: ${body.slice(0, 200)}`, response.status, body)
      }

      const data = await response.json()
      return {
        text: requireText(data?.response, modelName),
        usage: { promptTokens: data?.prompt_eval_count, completionTokens: data?.eval_count },
      }
    })
  }
}
