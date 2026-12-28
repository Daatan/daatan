import type { ModelParam, ThinkingLevel } from './registry'
import type { LlmStage } from './stageModels'
import type { Schema } from './schema-types'

/** A provider a stage can name for itself besides Google (registry `primary`). */
export type NonGoogleProvider = 'openrouter' | 'ollama'

/** A stage's own first leg on a non-Google provider, tried ahead of the chain. */
export interface PrimaryLeg {
  provider: NonGoogleProvider
  model: string
  /** This leg's own limit; unset = 30 s. */
  timeoutMs?: number
}

export interface LLMRequest {
  prompt: string
  schema?: Schema
  temperature?: number
  /** Lets a caller (e.g. bots/shared.ts's retry wrapper) cancel an in-flight
   *  provider call. Each provider also applies its own default timeout — this
   *  narrows that further when the caller has a tighter deadline. */
  signal?: AbortSignal
  /** Per-provider budget. When set, ResilientLLMService gives every leg of the
   *  chain its own timeout instead of letting a slow first leg spend the whole
   *  shared `signal` and start the fallbacks already aborted (#1947). */
  legTimeoutMs?: number
  /** Replaces the Vertex and Gemini legs' default timeout, for a model known to be slower
   *  (#2096). `signal` and `legTimeoutMs` can still end the call sooner. */
  googleTimeoutMs?: number
  /** Use the first leg only. A failure throws and does not page: for a call where an
   *  answer from another vendor's model is worse than an error the caller can retry. */
  primaryOnly?: boolean
  /** Per-call Google model override (e.g. 'gemini-2.5-pro' for the
   *  resolution-research verdict). Honored by the Vertex and Gemini legs only;
   *  the non-Google fallback legs keep their own pinned models, so the chain's
   *  degradation behavior is unchanged. */
  model?: string
  /** Set by `forStage` when the stage's registry `primary` is not Google: that leg goes
   *  first and the whole chain stays behind it, each leg on its own chain model. */
  primary?: PrimaryLeg
  /** Which call site this is (#1800) — logged, and what the registry keys on. */
  stage?: LlmStage
  /** Gemini `thinkingConfig.thinkingBudget` in tokens (0 = off). Unset keeps the
   *  model's default dynamic thinking. Vertex and Gemini legs only. */
  thinkingBudget?: number
  /** Gemini `thinkingConfig.thinkingLevel`, for models that take no budget. Vertex and Gemini legs only. */
  thinkingLevel?: ThinkingLevel
  /** Cap on the answer's length in tokens. Every leg sends it; unset keeps the model's default. */
  maxTokens?: number
  /** Params sent even where the leg's model quirk says otherwise (registry `force`). */
  forceParams?: ModelParam[]
  /** Ground the call with Google Search (daatan#2290). Honored by the Vertex leg only, and
   *  dropped there for a model whose quirk says it can't search with this request. */
  googleSearch?: boolean
  /** The prompt to send instead of `prompt` when the leg does attach Google Search — e.g.
   *  with a note that it may search. Legs without search never see it. */
  searchPrompt?: string
}

export interface LLMResponse {
  text: string
  /** Set when a later leg answered, so the model is not the one the stage asked for. */
  fallbackProvider?: string
  /** Set only when the answering leg sent Google Search: how many queries the model ran. */
  search?: { queries: number }
  /** A count is unset when the provider didn't report it. */
  usage?: {
    promptTokens?: number
    completionTokens?: number
    totalTokens?: number
  }
}

export interface LLMProvider {
  name: string
  /** The model this leg would call for `request`; its registry quirks apply to the request.
   *  Every real provider has it — only test doubles leave it out. */
  modelFor?(request: LLMRequest): string
  /** Whether this leg attaches Google Search when a request asks for it (Vertex only). */
  supportsGoogleSearch?: boolean
  generateContent(request: LLMRequest): Promise<LLMResponse>
}

export interface LLMConfig {
  apiKey?: string
  baseUrl?: string
  modelName: string
}
