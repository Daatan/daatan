import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'

const bedrockSend = vi.fn()
/** The region of the client each `send` went out on, in call order. */
const bedrockSendRegions: string[] = []
vi.mock('@aws-sdk/client-bedrock-runtime', () => ({
  // Classes, not vi.fn(() => ...): the client constructs these with `new`.
  BedrockRuntimeClient: class {
    constructor(private readonly config: { region: string }) {}
    send = (...args: unknown[]) => {
      bedrockSendRegions.push(this.config.region)
      return bedrockSend(...args)
    }
  },
  ConverseCommand: class {
    constructor(public input: unknown) {}
  },
}))

const vertexEnvMock = vi.fn()
const vertexAccessTokenMock = vi.fn()
vi.mock('../../providers/vertex', () => ({
  vertexEnv: () => vertexEnvMock(),
  vertexAccessToken: (...args: unknown[]) => vertexAccessTokenMock(...args),
  vertexEndpoint: (env: { projectId: string; location: string }, model: string, method: string) =>
    `https://aiplatform.googleapis.com/v1/projects/${env.projectId}/locations/${env.location}/publishers/google/models/${model}:${method}`,
  vertexChatCompletionsEndpoint: (env: { projectId: string }) =>
    `https://aiplatform.googleapis.com/v1/projects/${env.projectId}/locations/global/endpoints/openapi/chat/completions`,
}))

import { callPanelMember, PanelAuthError, PanelPaymentError } from '../client'
import { VERTEX_PANEL_MODEL, type PanelMember } from '../roster'

const MEMBER: PanelMember = {
  model: 'qwen/qwen3-235b-a22b-2507',
  mode: 'ungrounded',
  route: 'openrouter',
  providerOrder: ['deepinfra/fp8'],
}

const BEDROCK_MEMBER: PanelMember = {
  model: 'qwen.qwen3-235b-a22b-2507-v1:0',
  mode: 'ungrounded',
  route: 'bedrock',
}

const VERTEX_MEMBER: PanelMember = {
  model: VERTEX_PANEL_MODEL,
  mode: 'ungrounded',
  route: 'vertex',
}

const MAAS_MEMBER: PanelMember = {
  model: 'zai-org/glm-5.2-maas',
  mode: 'ungrounded',
  route: 'vertex-maas',
}

function respond(status: number, body: unknown, ok = status < 400) {
  return {
    ok,
    status,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as unknown as Response
}

function content(text: string, usage?: Record<string, number>) {
  return respond(200, { choices: [{ message: { content: text } }], usage })
}

const fetchMock = vi.fn()

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock)
  fetchMock.mockReset()
  bedrockSend.mockReset()
  bedrockSendRegions.length = 0
})
afterEach(() => vi.unstubAllGlobals())

function converse(text: string, usage?: { inputTokens: number; outputTokens: number }) {
  return { output: { message: { content: [{ text }] } }, usage }
}

function vertexContent(text: string, usage?: { promptTokenCount: number; candidatesTokenCount: number }) {
  return respond(200, { candidates: [{ content: { parts: [{ text }] } }], usageMetadata: usage })
}

describe('callPanelMember request shape', () => {
  it('disables reasoning, caps output, pins the provider, and pins temperature 0', async () => {
    fetchMock.mockResolvedValue(content('{"probability": 42}'))

    await callPanelMember(MEMBER, 'prompt', 'sk-test')

    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    // Hidden reasoning bills at the output rate (Gemini ~9x) and can't explain a line.
    expect(body.reasoning).toEqual({ enabled: false })
    expect(body.max_tokens).toBe(64)
    expect(body.temperature).toBe(0)
    // Unpinned, OpenRouter may serve a different quantization run-to-run.
    expect(body.provider).toEqual({ order: ['deepinfra/fp8'], allow_fallbacks: false })
    expect(body.model).toBe(MEMBER.model)
    expect(body.response_format.json_schema.strict).toBe(true)
  })

  it('sends the app URL as the HTTP-Referer header', async () => {
    fetchMock.mockResolvedValue(content('{"probability": 42}'))

    await callPanelMember(MEMBER, 'prompt', 'sk-test')

    const headers = fetchMock.mock.calls[0][1].headers
    expect(headers['HTTP-Referer']).toBe('https://daatan.com')
  })
})

describe('callPanelMember responses', () => {
  it('returns the probability and usage', async () => {
    fetchMock.mockResolvedValue(
      content('{"probability": 42}', { prompt_tokens: 250, completion_tokens: 12 }),
    )

    const r = await callPanelMember(MEMBER, 'p', 'sk-test')

    expect(r.probability).toBe(42)
    expect(r.promptTokens).toBe(250)
    expect(r.completionTokens).toBe(12)
  })

  it('treats an explicit null as an abstention, not an error', async () => {
    fetchMock.mockResolvedValue(content('{"probability": null}'))
    await expect(callPanelMember(MEMBER, 'p', 'sk-test')).resolves.toMatchObject({
      probability: null,
    })
  })

  it('rejects an out-of-range probability rather than charting it', async () => {
    fetchMock.mockResolvedValue(content('{"probability": 140}'))
    await expect(callPanelMember(MEMBER, 'p', 'sk-test')).rejects.toThrow(/out-of-range/)
  })

  it('rejects non-JSON, in case a provider ignored response_format', async () => {
    fetchMock.mockResolvedValue(content('about 42 percent'))
    await expect(callPanelMember(MEMBER, 'p', 'sk-test')).rejects.toThrow(/non-JSON/)
  })
})

describe('auth failures are their own type', () => {
  // Regression: staging returned 401 "User not found." for all five members on all 57
  // forecasts — 285 identical warnings, and the cron still reported success.
  it('throws PanelAuthError on 401', async () => {
    fetchMock.mockResolvedValue(
      respond(401, { error: { message: 'User not found.', code: 401 } }, false),
    )

    const err = await callPanelMember(MEMBER, 'p', 'sk-dead').catch((e) => e)

    expect(err).toBeInstanceOf(PanelAuthError)
    expect(err.status).toBe(401)
  })

  it('throws PanelAuthError on 403', async () => {
    fetchMock.mockResolvedValue(respond(403, 'forbidden', false))
    await expect(callPanelMember(MEMBER, 'p', 'sk-x')).rejects.toBeInstanceOf(PanelAuthError)
  })

  // Regression: 2026-08-19 05:06–05:12Z, 572 × 402 = total panel outage (daatan#1491).
  it('throws PanelPaymentError on 402 — credit exhaustion, not a credential problem', async () => {
    fetchMock.mockResolvedValue(
      respond(402, { error: { message: 'Insufficient credits', code: 402 } }, false),
    )
    const err = await callPanelMember(MEMBER, 'p', 'sk-x').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(PanelPaymentError)
    // Not an auth error: a top-up fixes it without a deploy, so the sweep must not latch.
    expect(err).not.toBeInstanceOf(PanelAuthError)
    expect((err as Error).message).toContain('402')
  })

  it('a 500 is a plain Error — retryable, not a credential problem', async () => {
    fetchMock.mockResolvedValue(respond(500, 'upstream boom', false))

    const err = await callPanelMember(MEMBER, 'p', 'sk-test').catch((e) => e)

    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(PanelAuthError)
  })

  it('never leaks the api key into the error message', async () => {
    fetchMock.mockResolvedValue(respond(401, 'nope', false))

    const err = await callPanelMember(MEMBER, 'p', 'sk-or-v1-supersecret').catch((e) => e)

    expect(err.message).not.toContain('supersecret')
  })
})

describe('bedrock route', () => {
  it('invokes Converse with maxTokens and temperature 0, never touching fetch', async () => {
    bedrockSend.mockResolvedValue(
      converse('{"probability": 37}', { inputTokens: 210, outputTokens: 9 }),
    )

    const r = await callPanelMember(BEDROCK_MEMBER, 'prompt', '')

    expect(fetchMock).not.toHaveBeenCalled()
    const { input } = bedrockSend.mock.calls[0][0]
    expect(input.modelId).toBe('qwen.qwen3-235b-a22b-2507-v1:0')
    expect(input.inferenceConfig).toEqual({ maxTokens: 64, temperature: 0 })
    expect(r).toMatchObject({ probability: 37, promptTokens: 210, completionTokens: 9 })
  })

  it('passes an abort signal so a hung Converse call cannot stall a sweep worker', async () => {
    bedrockSend.mockResolvedValue(converse('{"probability": 37}'))

    await callPanelMember(BEDROCK_MEMBER, 'p', '')

    const opts = bedrockSend.mock.calls[0][1] as { abortSignal?: AbortSignal }
    expect(opts?.abortSignal).toBeInstanceOf(AbortSignal)
    expect(opts?.abortSignal?.aborted).toBe(false)
  })

  it('needs no OpenRouter key — that is the entire point of this route', async () => {
    bedrockSend.mockResolvedValue(converse('{"probability": 50}'))
    await expect(callPanelMember(BEDROCK_MEMBER, 'p', '')).resolves.toMatchObject({
      probability: 50,
    })
  })

  // daatan#2283: DeepSeek V3.2 and Gemma 3 4B have no eu-central-1 deployment.
  it('calls each member in its own region, and in the app region by default', async () => {
    bedrockSend.mockResolvedValue(converse('{"probability": 50}'))

    await callPanelMember(BEDROCK_MEMBER, 'p', '')
    await callPanelMember({ ...BEDROCK_MEMBER, model: 'deepseek.v3.2', region: 'us-east-1' }, 'p', '')
    await callPanelMember(BEDROCK_MEMBER, 'p', '')

    const appRegion = process.env.AWS_REGION || 'eu-central-1'
    expect(bedrockSendRegions).toEqual([appRegion, 'us-east-1', appRegion])
  })

  // A model that emits a reasoning block puts it before the answer.
  it('reads the first text block, not content[0]', async () => {
    bedrockSend.mockResolvedValue({
      output: {
        message: {
          content: [{ reasoningContent: { reasoningText: { text: 'thinking' } } }, { text: '{"probability": 61}' }],
        },
      },
    })
    await expect(callPanelMember(BEDROCK_MEMBER, 'p', '')).resolves.toMatchObject({ probability: 61 })
  })

  // Bedrock's Converse has no `response_format`, so the model may wrap its object.
  it('tolerates a ```json fence, since Converse cannot enforce a schema', async () => {
    bedrockSend.mockResolvedValue(converse('```json\n{"probability": 12}\n```'))
    await expect(callPanelMember(BEDROCK_MEMBER, 'p', '')).resolves.toMatchObject({
      probability: 12,
    })
  })

  it('tolerates a leading sentence', async () => {
    bedrockSend.mockResolvedValue(converse('Here is my estimate: {"probability": 88}'))
    await expect(callPanelMember(BEDROCK_MEMBER, 'p', '')).resolves.toMatchObject({
      probability: 88,
    })
  })

  it('still rejects prose with no object — never invents a number', async () => {
    bedrockSend.mockResolvedValue(converse('I would say roughly forty percent.'))
    await expect(callPanelMember(BEDROCK_MEMBER, 'p', '')).rejects.toThrow(/non-JSON/)
  })

  it('still validates the value strictly after extraction', async () => {
    bedrockSend.mockResolvedValue(converse('```json\n{"probability": 999}\n```'))
    await expect(callPanelMember(BEDROCK_MEMBER, 'p', '')).rejects.toThrow(/out-of-range/)
  })

  // The IAM grant may not be applied yet. That must degrade to an abstention for THIS
  // member, never to a PanelAuthError — which would disable the OpenRouter members too.
  it('an AccessDeniedException is a plain Error, not a PanelAuthError', async () => {
    const denied = Object.assign(new Error('User is not authorized to perform bedrock:InvokeModel'), {
      name: 'AccessDeniedException',
    })
    bedrockSend.mockRejectedValue(denied)

    const err = await callPanelMember(BEDROCK_MEMBER, 'p', '').catch((e) => e)

    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(PanelAuthError)
  })
})

describe('vertex route', () => {
  beforeEach(() => {
    vertexEnvMock.mockReset().mockReturnValue({
      projectId: 'proj',
      location: 'global',
      clientEmail: 'sa@x.iam.gserviceaccount.com',
      privateKey: 'key',
    })
    vertexAccessTokenMock.mockReset().mockResolvedValue('fake-token')
  })

  it('calls Vertex generateContent with temperature 0, capped tokens, and a schema — never touching OpenRouter', async () => {
    fetchMock.mockResolvedValue(
      vertexContent('{"probability": 61}', { promptTokenCount: 100, candidatesTokenCount: 5 }),
    )

    const r = await callPanelMember(VERTEX_MEMBER, 'prompt', '')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    // The roster keeps the `google/` prefix for Brier continuity (roster.ts); the
    // wire call must strip it back to the bare Vertex model name.
    const url = fetchMock.mock.calls[0][0] as string
    expect(url).toContain(`/models/${VERTEX_PANEL_MODEL.replace(/^google\//, '')}:generateContent`)
    expect(url).not.toContain('google/gemini')
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.generationConfig.temperature).toBe(0)
    expect(body.generationConfig.maxOutputTokens).toBe(64)
    // Thought tokens count against that cap on Vertex — thinking must be off (#1763).
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 })
    expect(body.generationConfig.responseSchema).toBeDefined()
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer fake-token')
    expect(r).toMatchObject({ probability: 61, promptTokens: 100, completionTokens: 5 })
  })

  // Gemini 3 can split one answer across several text parts, and a thought-summary part
  // is never answer text (#1763): read every non-thought part, not parts[0].
  it('joins every non-thought text part of the candidate', async () => {
    fetchMock.mockResolvedValue(
      respond(200, {
        candidates: [
          {
            content: {
              parts: [
                { text: 'reasoning summary, not the answer', thought: true },
                { text: '{"probabil' },
                { text: 'ity": 33}' },
              ],
            },
          },
        ],
      }),
    )
    await expect(callPanelMember(VERTEX_MEMBER, 'p', '')).resolves.toMatchObject({
      probability: 33,
    })
  })

  it('needs no OpenRouter key — that is the entire point of this route', async () => {
    fetchMock.mockResolvedValue(vertexContent('{"probability": 50}'))
    await expect(callPanelMember(VERTEX_MEMBER, 'p', '')).resolves.toMatchObject({
      probability: 50,
    })
  })

  // An unprovisioned service account must degrade to an abstention for THIS member
  // alone, never a PanelAuthError — which would disable the OpenRouter members too.
  it('an unconfigured service account is a plain Error, not a PanelAuthError', async () => {
    vertexEnvMock.mockReturnValue(null)

    const err = await callPanelMember(VERTEX_MEMBER, 'p', '').catch((e) => e)

    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(PanelAuthError)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects an out-of-range probability rather than charting it', async () => {
    fetchMock.mockResolvedValue(vertexContent('{"probability": 140}'))
    await expect(callPanelMember(VERTEX_MEMBER, 'p', '')).rejects.toThrow(/out-of-range/)
  })

  it('treats an explicit null as an abstention, not an error', async () => {
    fetchMock.mockResolvedValue(vertexContent('{"probability": null}'))
    await expect(callPanelMember(VERTEX_MEMBER, 'p', '')).resolves.toMatchObject({
      probability: null,
    })
  })
})

describe('vertex-maas route', () => {
  beforeEach(() => {
    vertexEnvMock.mockReset().mockReturnValue({
      projectId: 'proj',
      location: 'europe-west4',
      clientEmail: 'sa@x.iam.gserviceaccount.com',
      privateKey: 'key',
    })
    vertexAccessTokenMock.mockReset().mockResolvedValue('fake-token')
  })

  it('calls the global OpenAI-compatible endpoint with thinking off, temperature 0, the cap and the schema', async () => {
    fetchMock.mockResolvedValue(content('{"probability": 27}', { prompt_tokens: 120, completion_tokens: 7 }))

    const r = await callPanelMember(MAAS_MEMBER, 'prompt', '')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    // MaaS models are served only from `global`, whatever region the app's Vertex env names.
    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://aiplatform.googleapis.com/v1/projects/proj/locations/global/endpoints/openapi/chat/completions',
    )
    const init = fetchMock.mock.calls[0][1]
    expect(init.headers.Authorization).toBe('Bearer fake-token')
    const body = JSON.parse(init.body)
    // The MaaS id goes on the wire verbatim, publisher prefix and all.
    expect(body.model).toBe('zai-org/glm-5.2-maas')
    expect(body.messages).toEqual([{ role: 'user', content: 'prompt' }])
    expect(body.temperature).toBe(0)
    expect(body.max_tokens).toBe(64)
    // GLM thinks by default and would spend the 64 tokens doing it (daatan#2458).
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false })
    expect(body.response_format.type).toBe('json_schema')
    // OpenRouter-only fields would be rejected or ignored here.
    expect(body.provider).toBeUndefined()
    expect(body.reasoning).toBeUndefined()
    expect(r).toMatchObject({ probability: 27, promptTokens: 120, completionTokens: 7 })
  })

  it('needs no OpenRouter key', async () => {
    fetchMock.mockResolvedValue(content('{"probability": 50}'))
    await expect(callPanelMember(MAAS_MEMBER, 'p', '')).resolves.toMatchObject({ probability: 50 })
  })

  it('tolerates a ```json fence', async () => {
    fetchMock.mockResolvedValue(content('```json\n{"probability": 12}\n```'))
    await expect(callPanelMember(MAAS_MEMBER, 'p', '')).resolves.toMatchObject({ probability: 12 })
  })

  it('treats an explicit null as an abstention, not an error', async () => {
    fetchMock.mockResolvedValue(content('{"probability": null}'))
    await expect(callPanelMember(MAAS_MEMBER, 'p', '')).resolves.toMatchObject({ probability: null })
  })

  it('rejects an out-of-range probability rather than charting it', async () => {
    fetchMock.mockResolvedValue(content('{"probability": 140}'))
    await expect(callPanelMember(MAAS_MEMBER, 'p', '')).rejects.toThrow(/out-of-range/)
  })

  // A model that reasons past the cap returns null content with finish_reason "length".
  it('an empty answer is an error, never a guessed number', async () => {
    fetchMock.mockResolvedValue(respond(200, { choices: [{ message: { content: null }, finish_reason: 'length' }] }))
    await expect(callPanelMember(MAAS_MEMBER, 'p', '')).rejects.toThrow(/Empty response/)
  })

  // Same rule as `vertex`: only this member abstains. A PanelAuthError would also
  // disable every OpenRouter member, whose key has nothing to do with this.
  it.each([401, 403, 404, 429, 500])('a %i is a plain Error, not a PanelAuthError', async (status) => {
    fetchMock.mockResolvedValue(respond(status, 'nope', false))

    const err = await callPanelMember(MAAS_MEMBER, 'p', '').catch((e) => e)

    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(PanelAuthError)
    expect(err).not.toBeInstanceOf(PanelPaymentError)
    expect(err.message).toContain(String(status))
  })

  it('an unconfigured service account is a plain Error, and nothing is sent', async () => {
    vertexEnvMock.mockReturnValue(null)

    const err = await callPanelMember(MAAS_MEMBER, 'p', '').catch((e) => e)

    expect(err).toBeInstanceOf(Error)
    expect(err).not.toBeInstanceOf(PanelAuthError)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('passes an abort signal so a hung call cannot stall a sweep worker', async () => {
    fetchMock.mockResolvedValue(content('{"probability": 5}'))
    await callPanelMember(MAAS_MEMBER, 'p', '')
    expect(fetchMock.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal)
  })
})
