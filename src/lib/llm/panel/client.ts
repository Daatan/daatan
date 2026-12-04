import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime'
import { createLogger } from '@/lib/logger'
import { getAppUrl } from '@/lib/branding'
import { vertexChatCompletionsEndpoint, vertexEndpoint, vertexAccessToken, vertexEnv } from '../providers/vertex'
import { applyQuirks } from '../quirks'
import { PANEL_PARAMS, PANEL_TIMEOUT_MS, type ModelParams } from '../registry'
import type { PanelMember } from './roster'

const log = createLogger('ai-panel-client')

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions'
const TIMEOUT_MS = PANEL_TIMEOUT_MS
const REGION = process.env.AWS_REGION || 'eu-central-1'

/** Lazily constructed, one per region, so importing this module never needs AWS
 *  credentials — unit tests and the OpenRouter-only path must not pay for an SDK client.
 *  Per region because not every panel model is served everywhere: Qwen runs in the
 *  app's own region, while DeepSeek V3.2 and Gemma 3 4B have no eu-central-1
 *  deployment and run in us-east-1 (daatan#2283). */
const bedrockClients = new Map<string, BedrockRuntimeClient>()
function getBedrockClient(region: string): BedrockRuntimeClient {
  let client = bedrockClients.get(region)
  if (!client) {
    client = new BedrockRuntimeClient({ region })
    bedrockClients.set(region, client)
  }
  return client
}

/**
 * The panel's params (registry `PANEL_PARAMS`: temperature 0, reasoning off, a 64-token
 * cap) as this member's model should receive them. The cap is a hard ceiling: the answer
 * is one integer, so anything larger means a model ignored the reasoning switch and
 * started thinking out loud on our bill — the call fails and the member abstains rather
 * than quietly costing 9× (docs/LASSO.md §5).
 */
function memberParams(member: PanelMember): ModelParams {
  return applyQuirks(member.model, PANEL_PARAMS)
}

/** Native structured output for the OpenAI-shaped routes (OpenRouter, Vertex MaaS), so
 *  the schema is enforced by the provider rather than steered by a system message the
 *  way OpenRouterProvider/OracleProvider have to. Every Vertex MaaS member honoured it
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

/**
 * Call one panel member. Returns its probability, or null for a deliberate abstention.
 *
 * Throws on transport/protocol failure. The caller records a throw as an abstention —
 * NEVER as a substituted answer. This function intentionally does not go through
 * `ResilientLLMService`, whose whole job is to fail over to the next provider: doing
 * so would write an `AiEstimate` row labelled `google/gemini-3.5-flash-lite` containing
 * Llama's output, silently corrupting the per-model comparison.
 */
export async function callPanelMember(
  member: PanelMember,
  prompt: string,
  apiKey: string,
): Promise<PanelCallResult> {
  switch (member.route) {
    case 'bedrock':
      return callBedrockMember(member, prompt)
    case 'vertex':
      return callVertexMember(member, prompt)
    case 'vertex-maas':
      return callVertexMaasMember(member, prompt)
    case 'openrouter':
      return callOpenRouterMember(member, prompt, apiKey)
  }
}

/**
 * Invoke a Bedrock-hosted member with the app's IAM role.
 *
 * Uses Converse rather than raw InvokeModel so the request shape is model-agnostic —
 * adding a second Bedrock member should not mean learning another vendor's body
 * format. Converse is authorised by `bedrock:InvokeModel`, which is what
 * terraform/bedrock_invoke.tf grants.
 *
 * Without that policy applied, this throws `AccessDeniedException` — a plain Error, so
 * the member abstains and the other four are unaffected. That is the correct
 * degradation, and it means this code can ship before the Terraform lands.
 */
function bedrockInferenceConfig(p: ModelParams): { maxTokens?: number; temperature?: number } {
  return {
    ...(p.maxTokens !== undefined ? { maxTokens: p.maxTokens } : {}),
    ...(p.temperature !== undefined ? { temperature: p.temperature } : {}),
  }
}

function vertexGenerationParams(p: ModelParams): Record<string, unknown> {
  return {
    ...(p.temperature !== undefined ? { temperature: p.temperature } : {}),
    ...(p.maxTokens !== undefined ? { maxOutputTokens: p.maxTokens } : {}),
    ...(p.reasoningBudget !== undefined ? { thinkingConfig: { thinkingBudget: p.reasoningBudget } } : {}),
  }
}

function openRouterParams(p: ModelParams): Record<string, unknown> {
  return {
    ...(p.temperature !== undefined ? { temperature: p.temperature } : {}),
    ...(p.maxTokens !== undefined ? { max_tokens: p.maxTokens } : {}),
    ...(p.reasoningBudget === 0 ? { reasoning: { enabled: false } } : {}),
    ...(p.reasoningBudget ? { reasoning: { max_tokens: p.reasoningBudget } } : {}),
  }
}

/** `reasoningBudget: 0` is the chat-template switch on Vertex MaaS. `"thinking": {"type":
 *  "disabled"}` is accepted and ignored there (GLM 5.2 kept thinking, 2026-12-04). */
function vertexMaasParams(p: ModelParams): Record<string, unknown> {
  return {
    ...(p.temperature !== undefined ? { temperature: p.temperature } : {}),
    ...(p.maxTokens !== undefined ? { max_tokens: p.maxTokens } : {}),
    ...(p.reasoningBudget === 0 ? { chat_template_kwargs: { enable_thinking: false } } : {}),
  }
}

async function callBedrockMember(member: PanelMember, prompt: string): Promise<PanelCallResult> {
  const startedAt = Date.now()
  // Same 30s bound as the OpenRouter path. The SDK's default handler has no request
  // timeout, so without this a hung Converse call stalls a sweep worker indefinitely —
  // and the self-hosted deployment has no server-side wall clock to catch it.
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS)

  try {
    const response = await getBedrockClient(member.region ?? REGION).send(
      new ConverseCommand({
        modelId: member.model,
        messages: [{ role: 'user', content: [{ text: prompt }] }],
        // Same ceiling and determinism as the OpenRouter path. Converse has no
        // `reasoning: {enabled:false}` switch, so every Bedrock member must be a model
        // that does not think by default (Qwen 2507-instruct, DeepSeek V3.2, Gemma 3) —
        // and maxTokens still bounds a surprise.
        // reasoningBudget has no Converse field, so it is not sent.
        inferenceConfig: bedrockInferenceConfig(memberParams(member)),
      }),
      { abortSignal: controller.signal },
    )

    // The first TEXT block, not `content[0]`: a model that emits a reasoning block
    // puts it first, and reading [0] would turn a valid answer into "empty response".
    const text = response.output?.message?.content?.find((block) => typeof block.text === 'string')?.text
    if (typeof text !== 'string' || text.trim() === '') {
      throw new Error(`Empty response from ${member.model}`)
    }

    return {
      probability: parseProbability(text, member.model),
      promptTokens: response.usage?.inputTokens ?? null,
      completionTokens: response.usage?.outputTokens ?? null,
      latencyMs: Date.now() - startedAt,
    }
  } finally {
    clearTimeout(timeout)
  }
}

/**
 * The answer text of a Vertex candidate: every non-thought text part, joined. Gemini 3
 * can split an answer across several parts, so `parts[0].text` is not enough (#1763).
 */
function joinVertexText(parts: ReadonlyArray<{ text?: string; thought?: boolean }> | undefined): string | undefined {
  const texts = (parts ?? []).filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text as string)
  return texts.length > 0 ? texts.join('') : undefined
}

interface VertexPanelResponse {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number }
}

/**
 * Invoke Gemini directly via Vertex, with the app's Google service account
 * (daatan#1513) — same backend the OpenRouter `google-vertex/eu` pin used to reach,
 * but authenticated and billed without OpenRouter as an intermediary.
 *
 * A missing/unprovisioned service account (`vertexEnv()` returns null) throws a
 * plain Error here, exactly like a missing Bedrock policy above: the member
 * abstains and the other four are unaffected, rather than aborting the sweep.
 */
async function callVertexMember(member: PanelMember, prompt: string): Promise<PanelCallResult> {
  const env = vertexEnv()
  if (!env) throw new Error('Vertex service account is not configured')

  const startedAt = Date.now()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS)

  try {
    // The roster keeps the OpenRouter-style `google/` prefix on the model id so a
    // member that moves routes doesn't fork its Brier series (see roster.ts) — but
    // the actual Vertex endpoint takes the bare model name.
    const modelName = member.model.replace(/^google\//, '')
    const token = await vertexAccessToken(env)
    const response = await fetch(vertexEndpoint(env, modelName, 'generateContent'), {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          ...vertexGenerationParams(memberParams(member)),
          // The panel is no-hidden-thinking by construction (docs/LASSO.md §5), and on
          // Vertex thought tokens count against maxOutputTokens: a thinking model spends
          // the whole 64-token cap thinking and returns no text (finishReason MAX_TOKENS).
          // Measured 2026-10-03 (daatan#1763): gemini-2.5-flash honours budget 0;
          // gemini-3.x *Flash* ignores it and rejects thinkingLevel MINIMAL (HTTP 400),
          // so it can't sit on this panel — hence the Flash-Lite member in the registry.
          responseMimeType: 'application/json',
          responseSchema: VERTEX_RESPONSE_SCHEMA,
        },
      }),
    })

    if (!response.ok) {
      const body = await response.text()
      throw new Error(`Vertex ${response.status} for ${member.model}: ${body.slice(0, 200)}`)
    }

    const data = (await response.json()) as VertexPanelResponse
    const text = joinVertexText(data.candidates?.[0]?.content?.parts)
    if (typeof text !== 'string' || text.trim() === '') {
      throw new Error(`Empty response from ${member.model}`)
    }

    return {
      probability: parseProbability(text, member.model),
      promptTokens: data.usageMetadata?.promptTokenCount ?? null,
      completionTokens: data.usageMetadata?.candidatesTokenCount ?? null,
      latencyMs: Date.now() - startedAt,
    }
  } finally {
    clearTimeout(timeout)
  }
}

/**
 * Invoke an open-weight model that Vertex hosts as a service (daatan#2458), through
 * Vertex's OpenAI-compatible endpoint with the same service account as `vertex`. Same
 * degradation: no service account, or a 4xx/5xx, is a plain Error and only this member
 * abstains — never a PanelAuthError, which belongs to the shared OpenRouter key.
 */
async function callVertexMaasMember(member: PanelMember, prompt: string): Promise<PanelCallResult> {
  const env = vertexEnv()
  if (!env) throw new Error('Vertex service account is not configured')

  const startedAt = Date.now()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS)

  try {
    const token = await vertexAccessToken(env)
    const response = await fetch(vertexChatCompletionsEndpoint(env), {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: member.model,
        messages: [{ role: 'user', content: prompt }],
        ...vertexMaasParams(memberParams(member)),
        response_format: RESPONSE_FORMAT,
      }),
    })

    if (!response.ok) {
      const body = await response.text()
      throw new Error(`Vertex MaaS ${response.status} for ${member.model}: ${body.slice(0, 200)}`)
    }

    const data = await response.json()
    const content: unknown = data?.choices?.[0]?.message?.content
    if (typeof content !== 'string' || content.trim() === '') {
      throw new Error(`Empty response from ${member.model}`)
    }

    return {
      probability: parseProbability(content, member.model),
      promptTokens: data?.usage?.prompt_tokens ?? null,
      completionTokens: data?.usage?.completion_tokens ?? null,
      latencyMs: Date.now() - startedAt,
    }
  } finally {
    clearTimeout(timeout)
  }
}

async function callOpenRouterMember(
  member: PanelMember,
  prompt: string,
  apiKey: string,
): Promise<PanelCallResult> {
  const startedAt = Date.now()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS)

  try {
    const response = await fetch(OPENROUTER_URL, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'HTTP-Referer': getAppUrl(),
        'X-Title': 'Daatan AI Panel',
      },
      body: JSON.stringify({
        model: member.model,
        messages: [{ role: 'user', content: prompt }],
        // Determinism: with a date-gated prompt, temperature 0 means an unchanged
        // input yields an unchanged number, so the chart's step-function carry-forward
        // is exactly right rather than an approximation of resampling noise.
        // Hidden chain-of-thought (reasoningBudget 0 → `reasoning: {enabled: false}`)
        // bills at the output rate, can't explain why a member's line moved (it isn't
        // stored), and breaks determinism at temp 0. A 250-token base-rate question is
        // not a reasoning task.
        ...openRouterParams(memberParams(member)),
        response_format: RESPONSE_FORMAT,
        provider: { order: member.providerOrder ?? [], allow_fallbacks: false },
      }),
    })

    if (!response.ok) {
      const body = await response.text()
      // An auth failure is global, not per-member — surface it as its own type so the
      // sweep can stop instead of retrying it once per member per forecast.
      if (response.status === 401 || response.status === 403) {
        throw new PanelAuthError(response.status, body.slice(0, 200))
      }
      // Credit exhaustion is account-wide too, but recoverable without a deploy —
      // its own type so the caller can record it for the evidence-health digest.
      if (response.status === 402) {
        throw new PanelPaymentError(body.slice(0, 200))
      }
      throw new Error(`OpenRouter ${response.status} for ${member.model}: ${body.slice(0, 200)}`)
    }

    const data = await response.json()
    const content: unknown = data?.choices?.[0]?.message?.content
    if (typeof content !== 'string' || content.trim() === '') {
      throw new Error(`Empty response from ${member.model}`)
    }

    return {
      probability: parseProbability(content, member.model),
      promptTokens: data?.usage?.prompt_tokens ?? null,
      completionTokens: data?.usage?.completion_tokens ?? null,
      latencyMs: Date.now() - startedAt,
    }
  } finally {
    clearTimeout(timeout)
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
