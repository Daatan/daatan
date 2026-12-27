import { GoogleGenerativeAI, SchemaType, type GenerationConfig } from '@google/generative-ai'
import { LLMProvider, LLMRequest, LLMResponse, LLMConfig } from '../types'

/** Same order of magnitude as the other fallback legs (oracle.ts 60s, panel/client.ts
 *  30s) — without this, a hung Gemini connection stalls the whole fallback chain
 *  indefinitely instead of failing over to the next provider. */
const GEMINI_TIMEOUT_MS = 30_000

export class GeminiProvider implements LLMProvider {
  name = 'Gemini'

  modelFor(request: LLMRequest): string {
    return request.model ?? this.modelName
  }
  private genAI: GoogleGenerativeAI
  private modelName: string

  constructor(config: LLMConfig) {
    if (!config.apiKey) {
      throw new Error('Gemini API key is required')
    }
    this.genAI = new GoogleGenerativeAI(config.apiKey)
    this.modelName = config.modelName
  }

  async generateContent(request: LLMRequest): Promise<LLMResponse> {
    // thinkingConfig is accepted by the API but missing from this SDK's GenerationConfig type.
    const generationConfig: GenerationConfig & { thinkingConfig?: { thinkingBudget: number } | { thinkingLevel: string } } = {
      responseMimeType: request.schema ? 'application/json' : 'text/plain',
      responseSchema: request.schema,
      temperature: request.temperature,
      ...(request.maxTokens !== undefined ? { maxOutputTokens: request.maxTokens } : {}),
      ...(request.thinkingBudget !== undefined ? { thinkingConfig: { thinkingBudget: request.thinkingBudget } } : {}),
      ...(request.thinkingLevel !== undefined ? { thinkingConfig: { thinkingLevel: request.thinkingLevel } } : {}),
    }
    const model = this.genAI.getGenerativeModel({
      model: request.model ?? this.modelName,
      generationConfig,
    })

    const result = await model.generateContent(request.prompt, {
      timeout: request.googleTimeoutMs ?? GEMINI_TIMEOUT_MS,
      signal: request.signal,
    })
    const response = result.response
    
    return {
      text: response.text(),
      usage: result.response.usageMetadata ? {
        promptTokens: result.response.usageMetadata.promptTokenCount,
        completionTokens: result.response.usageMetadata.candidatesTokenCount,
        totalTokens: result.response.usageMetadata.totalTokenCount
      } : undefined
    }
  }
}
