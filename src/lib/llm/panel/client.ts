import { createLogger } from '@/lib/logger'
import { BedrockProvider } from '../providers/adapters/bedrock'
import { OpenRouterExactProvider } from '../providers/exact/openrouter'
import { ProviderHttpError } from '../providers/exact/shared'
import { VertexExactProvider } from '../providers/exact/vertex'
import { VertexMaasProvider } from '../providers/exact/vertexMaas'
import { vertexEnv, type VertexEnv } from '../providers/vertex'
import { withModelQuirks } from '../quirks'
import { PANEL_PARAMS, PANEL_TIMEOUT_MS } from '../registry'
import type { LLMProvider, LLMRequest } from '../types'
import type { PanelMember } from './roster'

const log = createLogger('ai-panel-client')

const REGION = process.env.AWS_REGION || 'eu-central-1'

/** Native structured output for the OpenAI-shaped routes (OpenRouter, Vertex MaaS), so
 *  the schema is enforced by the provider rather than steered by a system message the
 *  way OpenRouterProvider has to. Every Vertex MaaS member honoured it
 *  on 2026-12-04 (daatan#2458); the parse below still tolerates a fence. */
const RESPONSE_FORMAT = {
  type: 'json_schema',
  json_schema: {
    name: 'panel_estimate',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['probability'],
      properties: {
        probability: {
          // null = the member abstained: the claim is too vague to estimate.
          type: ['integer', 'null'],
          minimum: 0,
          maximum: 100,
        },
      },
    },
  },
} as const

/** Same shape as RESPONSE_FORMAT above, in Vertex's OpenAPI-subset schema dialect
 *  (SchemaType enum, `nullable` flag) rather than JSON Schema's `type: [...]` union —
 *  the two providers don't share a wire format even though the JSON they enforce is
 *  identical. */
const VERTEX_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    probability: {
      type: 'INTEGER',
      nullable: true,
    },
  },
  required: ['probability'],
} as const

/**
 * The **OpenRouter** credential is bad (401) or forbidden (403).
 *
 * Distinct from every other failure because it is a property of the shared key, not of
 * the member: if one OpenRouter member gets a 401 they all will. Retrying the other
 * OpenRouter members, or the other 56 forecasts, cannot succeed — it just burns 285
 * requests to rediscover the same fact.
 *
 * SCOPED TO THE OPENROUTER ROUTE, DELIBERATELY. Bedrock members authenticate with the
 * app's IAM role, an entirely separate credential. A Bedrock `AccessDeniedException`
 * is therefore a plain per-member failure (→ abstention), never this error: aborting
 * the sweep because one route's credential is missing would silence the members that
 * do work. Conversely, a dead OpenRouter key now disables only the OpenRouter members
 * and lets the Bedrock member keep producing estimates — which is the whole reason
 * that member exists.
 */
export class PanelAuthError extends Error {
  readonly status: number
  constructor(status: number, detail: string) {
    super(`OpenRouter rejected the API key (HTTP ${status}): ${detail}`)
    this.name = 'PanelAuthError'
    this.status = status
  }
}

/**
 * OpenRouter refused payment (`402 Insufficient credits`).
 *
 * Like `PanelAuthError` this is a property of the shared account, not of the member —
 * all OpenRouter members fail together (2026-08-19: 572 × 402 in six minutes = total
 * panel outage, daatan#1491). Deliberately NOT latched the way an auth error is:
 * credits can be topped up mid-sweep and a top-up needs no deploy, so the next call
 * is allowed to try again. The type exists so the sweep can record the burst for the
 * evidence-health digest (daatan#1504); the member itself still just abstains.
 */
export class PanelPaymentError extends Error {
  constructor(detail: string) {
    super(`OpenRouter refused payment (HTTP 402): ${detail}`)
    this.name = 'PanelPaymentError'
  }
}

export interface PanelCallResult {
  /** 0–100, or null when the member abstained. */
  probability: number | null
  promptTokens: number | null
  completionTokens: number | null
  latencyMs: number
}

export interface PanelCallResult {
  /** 0–100, or null when the member abstained. */
  probability: number | null
  promptTokens: number | null
  completionTokens: number | null
  latencyMs: number
}

/**
 * Call one panel member. Returns its probability, or null for a deliberate abstention.
 *
 * Throws on transport/protocol failure. The caller records a throw as an abstention —
 * NEVER as a substituted answer. A member is one `LLMProvider` leg called on its own,
 * deliberately not through `ResilientLLMService`, whose whole job is to fail over to the
 * next provider: doing so would write an `AiEstimate` row labelled
 * `google/gemini-3.5-flash-lite` containing Llama's output, silently corrupting the
 * per-model comparison.
 *
 * Every member gets the registry's `PANEL_PARAMS` (temperature 0, reasoning off, a 64-token
 * cap) as its model's quirks leave them. The cap is a hard ceiling: the answer is one
 * integer, so anything larger means a model ignored the reasoning switch and started
 * thinking out loud on our bill — the call fails and the member abstains rather than
 * quietly costing 9× (docs/LASSO.md §5).
 */
export async function callPanelMember(
  member: PanelMember,
  prompt: string,
  apiKey: string,
): Promise<PanelCallResult> {
  const provider = memberProvider(member, apiKey)
  const request: LLMRequest = {
    prompt,
    temperature: PANEL_PARAMS.temperature,
    maxTokens: PANEL_PARAMS.maxTokens,
    thinkingBudget: PANEL_PARAMS.reasoningBudget,
  }

  const startedAt = Date.now()
  try {
    const response = await provider.generateContent(withModelQuirks(provider, request))
    return {
      probability: parseProbability(response.text, member.model),
      promptTokens: response.usage?.promptTokens ?? null,
      completionTokens: response.usage?.completionTokens ?? null,
      latencyMs: Date.now() - startedAt,
    }
  } catch (err) {
    if (member.route === 'openrouter' && err instanceof ProviderHttpError) {
      // An auth failure is global, not per-member — surface it as its own type so the
      // sweep can stop instead of retrying it once per member per forecast.
      if (err.status === 401 || err.status === 403) throw new PanelAuthError(err.status, err.body.slice(0, 200))
      // Credit exhaustion is account-wide too, but recoverable without a deploy —
      // its own type so the caller can record it for the evidence-health digest.
      if (err.status === 402) throw new PanelPaymentError(err.body.slice(0, 200))
    }
    throw err
  }
}

/** A missing service account is a plain Error: that member abstains and the others go on. */
function requireVertexEnv(): VertexEnv {
  const env = vertexEnv()
  if (!env) throw new Error('Vertex service account is not configured')
  return env
}

/** The adapter for a member's route. */
function memberProvider(member: PanelMember, apiKey: string): LLMProvider {
  const shared = { modelName: member.model, timeoutMs: PANEL_TIMEOUT_MS }
  switch (member.route) {
    case 'bedrock':
      return new BedrockProvider({ ...shared, region: member.region ?? REGION })
    case 'vertex':
      // The roster keeps the OpenRouter-style `google/` prefix on the model id so a member
      // that moves routes doesn't fork its Brier series (see roster.ts). No hidden thinking
      // (docs/LASSO.md §5): on Vertex, thought tokens count against maxOutputTokens, so a
      // thinking model spends the whole cap thinking and returns no text. Measured 2026-10-03
      // (daatan#1763): gemini-3.x *Flash* ignores budget 0 and rejects thinkingLevel MINIMAL,
      // hence the Flash-Lite member in the registry.
      return new VertexExactProvider({ ...shared, env: requireVertexEnv(), responseSchema: VERTEX_RESPONSE_SCHEMA })
    case 'vertex-maas':
      return new VertexMaasProvider({ ...shared, env: requireVertexEnv(), responseFormat: RESPONSE_FORMAT })
    case 'openrouter':
      // Temperature 0 with a date-gated prompt means an unchanged input yields an unchanged
      // number, so the chart's step-function carry-forward is exact. Pinned providers, no
      // fallbacks: see `PanelMember.providerOrder`.
      return new OpenRouterExactProvider({
        ...shared,
        apiKey,
        title: 'Daatan AI Panel',
        routing: { order: member.providerOrder ?? [], allow_fallbacks: false },
        responseFormat: () => RESPONSE_FORMAT,
      })
  }
}

/**
 * Parse `{"probability": 0-100 | null}`. Strict structured output should guarantee
 * the shape, but a provider that silently ignores `response_format` would otherwise
 * poison the series with a plausible-looking number — so validate rather than trust.
 */
function parseProbability(content: string, model: string): number | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(extractJsonObject(content))
  } catch {
    throw new Error(`${model} returned non-JSON: ${content.slice(0, 120)}`)
  }

  const value = (parsed as { probability?: unknown })?.probability
  if (value === null || value === undefined) return null

  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100) {
    throw new Error(`${model} returned an out-of-range probability: ${String(value)}`)
  }
  return value
}

/**
 * Pull the JSON object out of a model reply.
 *
 * The OpenRouter path enforces a strict `response_format` schema, so its content is
 * already bare JSON and this is a no-op. Bedrock's Converse API has no equivalent, so a
 * member there may wrap the object in a ```json fence or a sentence. Extracting the
 * outermost braces is enough; the VALUE is still validated strictly afterwards, so a
 * model that emits prose and no object still fails (→ abstention) rather than being
 * coerced into a number we invented.
 */
function extractJsonObject(content: string): string {
  const text = content.trim()
  if (text.startsWith('{')) return text

  const first = text.indexOf('{')
  const last = text.lastIndexOf('}')
  if (first === -1 || last <= first) return text // let JSON.parse throw
  return text.slice(first, last + 1)
}

/** Log a member failure at a level that won't page anyone — an abstention is expected. */
export function logMemberFailure(model: string, predictionId: string, err: unknown): void {
  log.warn({ err, model, predictionId }, 'Panel member failed — recording abstention')
}
