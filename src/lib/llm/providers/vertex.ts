import type { LLMProvider, LLMRequest, LLMResponse } from '../types'
import { googleAccessToken } from '@/lib/services/google-auth'

/**
 * Gemini via Vertex AI (daatan#1472).
 *
 * Same models, same request shape, different billing surface: Google is forcing
 * the Gemini *Developer* API from Postpay to Prepay by 2026-09-14, while Vertex
 * (`aiplatform.googleapis.com`) stays on Postpay as an ordinary GCP service and
 * draws the credits billing account directly — no prepaid balance to keep funded,
 * and so no balance-hits-zero outage mode.
 *
 * Deliberately REST rather than an SDK. The migration was originally scoped as
 * "swap @google/generative-ai for the Vertex SDK across ~8 call sites", but none of
 * that churn is actually necessary: Vertex accepts the very same
 * `responseMimeType`/`responseSchema` generation config the existing `Schema`
 * objects already describe, so every schema in `llm/schemas/`, `llm/gemini.ts`,
 * moderation, the bots and the temporal classifier carries over untouched. The only
 * real differences are the endpoint and Bearer auth instead of `?key=`.
 */

export const VERTEX_TIMEOUT_MS = 30_000

/** Vertex is authorised by ordinary GCP scope, not a per-API scope. */
const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform'

/** Where a Vertex call goes and who it authenticates as, without a model. */
export interface VertexEnv {
  projectId: string
  /** `global` avoids pinning a region and is what Gemini models serve from by default. */
  location: string
  clientEmail: string
  privateKey: string
}

export interface VertexConfig extends VertexEnv {
  modelName: string
}

interface VertexResponse {
  candidates?: Array<{
    content?: { parts?: Array<{ text?: string }> }
    groundingMetadata?: { webSearchQueries?: string[] }
  }>
  usageMetadata?: {
    promptTokenCount?: number
    candidatesTokenCount?: number
    totalTokenCount?: number
  }
}

/**
 * Vertex credentials from the environment, or null when the service account isn't
 * provisioned. All-or-nothing on purpose: a half-configured SA would produce calls
 * that fail every time, which callers would dutifully retry before falling through.
 * Lives here rather than in `llm/index.ts` because the embedding path needs it too.
 */
export function vertexEnv(): VertexEnv | null {
  const projectId = process.env.GOOGLE_VERTEX_PROJECT_ID
  const clientEmail = process.env.GOOGLE_VERTEX_CLIENT_EMAIL
  const privateKey = process.env.GOOGLE_VERTEX_PRIVATE_KEY
  if (!projectId || !clientEmail || !privateKey) return null
  return { projectId, clientEmail, privateKey, location: process.env.GOOGLE_VERTEX_LOCATION || 'global' }
}

/** e.g. `…/publishers/google/models/gemini-2.5-flash:generateContent`. */
export function vertexEndpoint(env: VertexEnv, modelName: string, method: string): string {
  // The regional host is required for regional locations; `global` is served from
  // the unprefixed host, and prefixing it 404s.
  const host =
    env.location === 'global'
      ? 'aiplatform.googleapis.com'
      : `${env.location}-aiplatform.googleapis.com`
  return (
    `https://${host}/v1/projects/${env.projectId}` +
    `/locations/${env.location}/publishers/google/models/${modelName}:${method}`
  )
}

/**
 * Vertex's OpenAI-compatible chat endpoint, which serves the open-weight MaaS models
 * (`deepseek-ai/…-maas`, `zai-org/…-maas`, …). Always `global`, whatever `env.location`
 * says: those models are served only there, and a regional host answers 400 "only
 * available via global endpoint" (probed 2026-12-04, daatan#2458).
 */
export function vertexChatCompletionsEndpoint(env: VertexEnv): string {
  return `https://aiplatform.googleapis.com/v1/projects/${env.projectId}/locations/global/endpoints/openapi/chat/completions`
}

/** Bearer token for any Vertex call. Cached per service account by google-auth. */
export function vertexAccessToken(env: VertexEnv): Promise<string> {
  return googleAccessToken(env.clientEmail, env.privateKey, CLOUD_PLATFORM_SCOPE)
}

export class VertexProvider implements LLMProvider {
  name = 'Vertex'
  supportsGoogleSearch = true

  modelFor(request: LLMRequest): string {
    return request.model ?? this.config.modelName
  }
  private config: VertexConfig

  constructor(config: VertexConfig) {
    if (!config.projectId || !config.clientEmail || !config.privateKey) {
      throw new Error('Vertex requires projectId, clientEmail and privateKey')
    }
    this.config = config
  }

  async generateContent(request: LLMRequest): Promise<LLMResponse> {
    // Wired up BEFORE the token exchange, and covering it. The exchange is itself
    // two network round-trips, so a caller that gives up during it would otherwise
    // be ignored and the request issued anyway — and a listener attached to an
    // already-aborted signal never fires, so registering afterwards silently loses
    // the abort. Same 30s budget as the Gemini leg: without it a hung connection
    // stalls the whole fallback chain instead of failing over.
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), request.googleTimeoutMs ?? VERTEX_TIMEOUT_MS)
    const onCallerAbort = () => controller.abort()
    if (request.signal?.aborted) controller.abort()
    else request.signal?.addEventListener('abort', onCallerAbort)

    // daatan#2290: by the time a request gets here its model's quirks have run, so
    // `googleSearch` is only still set where the model takes it.
    const search = request.googleSearch === true
    try {
      const token = await vertexAccessToken(this.config)
      // fetch rejects on an already-aborted signal, so an abort landing during the
      // exchange fails here rather than reaching Vertex.
      const res = await fetch(vertexEndpoint(this.config, request.model ?? this.config.modelName, 'generateContent'), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: search ? (request.searchPrompt ?? request.prompt) : request.prompt }] }],
          ...(search ? { tools: [{ googleSearch: {} }] } : {}),
          generationConfig: {
            responseMimeType: request.schema ? 'application/json' : 'text/plain',
            ...(request.schema ? { responseSchema: request.schema } : {}),
            ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
            ...(request.maxTokens !== undefined ? { maxOutputTokens: request.maxTokens } : {}),
            ...(request.thinkingBudget !== undefined ? { thinkingConfig: { thinkingBudget: request.thinkingBudget } } : {}),
            ...(request.thinkingLevel !== undefined ? { thinkingConfig: { thinkingLevel: request.thinkingLevel } } : {}),
          },
        }),
        signal: controller.signal,
      })

      if (!res.ok) {
        // Body first: Vertex puts the actionable part (quota, disabled API, bad
        // model id, SA missing aiplatform.user) in the payload, not the status.
        const body = await res.text()
        throw new Error(`Vertex ${res.status}: ${body.slice(0, 300)}`)
      }

      const data = (await res.json()) as VertexResponse
      const candidate = data.candidates?.[0]
      const parts = candidate?.content?.parts
      // A grounded answer can arrive split across parts.
      const text = search && parts?.some((p) => p.text !== undefined)
        ? parts.map((p) => p.text ?? '').join('')
        : parts?.[0]?.text
      // Throw rather than return '': the service treats a provider error as
      // "fall through to the next leg", and an empty string would instead be
      // handed to a JSON.parse downstream as if it were a real answer.
      if (text === undefined) throw new Error('Vertex returned no candidate text')

      return {
        text,
        ...(search ? { search: { queries: candidate?.groundingMetadata?.webSearchQueries?.length ?? 0 } } : {}),
        usage: data.usageMetadata
          ? {
              promptTokens: data.usageMetadata.promptTokenCount ?? 0,
              completionTokens: data.usageMetadata.candidatesTokenCount ?? 0,
              totalTokens: data.usageMetadata.totalTokenCount ?? 0,
            }
          : undefined,
      }
    } finally {
      clearTimeout(timer)
      request.signal?.removeEventListener('abort', onCallerAbort)
    }
  }
}
