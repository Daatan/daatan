import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime'
import type { LLMProvider, LLMRequest, LLMResponse } from '../../types'
import { requireText, withDeadline } from '../exact/shared'

/** Lazily constructed, one per region, so importing this module never needs AWS
 *  credentials — unit tests and every other route must not pay for an SDK client.
 *  Per region because not every model is served everywhere (daatan#2283). */
const clients = new Map<string, BedrockRuntimeClient>()
function getClient(region: string): BedrockRuntimeClient {
  let client = clients.get(region)
  if (!client) {
    client = new BedrockRuntimeClient({ region })
    clients.set(region, client)
  }
  return client
}

export interface BedrockConfig {
  modelName: string
  region: string
  timeoutMs: number
}

/**
 * A Bedrock-hosted model, with the app's IAM role.
 *
 * Converse rather than raw InvokeModel, so the request shape is model-agnostic. Converse is
 * authorised by `bedrock:InvokeModel`. The app has had no such grant since the AWS exit
 * (Daatan/platform#76), and nothing uses this leg: without the grant a call throws
 * `AccessDeniedException`, a plain Error.
 */
export class BedrockProvider implements LLMProvider {
  name = 'Bedrock'

  constructor(private readonly config: BedrockConfig) {}

  modelFor(): string {
    return this.config.modelName
  }

  async generateContent(request: LLMRequest): Promise<LLMResponse> {
    const { modelName, region } = this.config
    // Converse has no generic reasoning switch, so "off" (0) is met only by choosing a model
    // that does not think by default, and a budget can't be sent at all.
    if (request.thinkingBudget) throw new Error(`Bedrock Converse has no thinking budget (${modelName} was given ${request.thinkingBudget})`)

    // The SDK's default handler has no request timeout, so without this a hung Converse call
    // stalls its caller indefinitely.
    return withDeadline(this.config.timeoutMs, request.signal, async (abortSignal) => {
      const response = await getClient(region).send(
        new ConverseCommand({
          modelId: modelName,
          messages: [{ role: 'user', content: [{ text: request.prompt }] }],
          inferenceConfig: {
            ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
            ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
          },
        }),
        { abortSignal },
      )

      // The first TEXT block, not `content[0]`: a model that emits a reasoning block
      // puts it first, and reading [0] would turn a valid answer into "empty response".
      const text = response.output?.message?.content?.find((block) => typeof block.text === 'string')?.text
      return {
        text: requireText(text, modelName),
        usage: {
          promptTokens: response.usage?.inputTokens,
          completionTokens: response.usage?.outputTokens,
        },
      }
    })
  }
}
