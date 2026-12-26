import { LLMProvider, LLMRequest, LLMResponse, type PrimaryLeg } from './types'
import { withModelQuirks } from './quirks'
import { createLogger } from '@/lib/logger'
import { notifyLlmError } from '@/lib/services/telegram'

const log = createLogger('llm-service')

export { withModelQuirks }

export class ResilientLLMService {
  private providers: LLMProvider[]

  constructor(
    providers: LLMProvider[],
    /** Builds the leg for a request that names its own `primary` (`stageLeg.ts`). */
    private readonly stageLeg?: (primary: PrimaryLeg) => LLMProvider,
  ) {
    this.providers = providers
  }

  /** The legs `request` walks: the chain, behind the stage's own leg when it names one. */
  private legs(request: LLMRequest): LLMProvider[] {
    if (!request.primary) return this.providers
    if (!this.stageLeg) {
      throw new Error(`model registry: stage ${request.stage} names a ${request.primary.provider} primary, and this LLM service can't build one`)
    }
    return [this.stageLeg(request.primary), ...this.providers]
  }

  /** Number of providers in the chain — callers size their overall deadline from it. */
  get legCount(): number {
    return this.providers.length
  }

  /**
   * Whether the first leg would send `request` with Google Search (daatan#2290): the request
   * asks for it, the leg has the tool, and its model's quirks keep it. False when the stage
   * doesn't set it (express_draft today), its model can't search, or there is no Vertex leg.
   */
  primarySearches(request: LLMRequest): boolean {
    const first = this.legs(request)[0]
    if (!request.googleSearch || !first?.supportsGoogleSearch) return false
    return withModelQuirks(first, request).googleSearch === true
  }

  async generateContent(request: LLMRequest): Promise<LLMResponse> {
    let lastError: Error | null = null

    const stage = request.stage
    const legs = this.legs(request)
    const providers = request.primaryOnly ? legs.slice(0, 1) : legs
    for (const [i, provider] of providers.entries()) {
      // The caller gave up (its overall deadline passed): starting another leg
      // would only fail instantly, and is not a provider outage worth paging.
      if (request.signal?.aborted) throw new Error('LLM call aborted by caller')

      const t0 = Date.now()
      const legSignal = request.legTimeoutMs
        ? AbortSignal.any([...(request.signal ? [request.signal] : []), AbortSignal.timeout(request.legTimeoutMs)])
        : request.signal
      try {
        log.info({ provider: provider.name, stage }, 'llm: start')
        const legRequest = withModelQuirks(provider, request)
        const response = await provider.generateContent(legSignal === request.signal ? legRequest : { ...legRequest, signal: legSignal })
        log.info(
          { provider: provider.name, stage, durationMs: Date.now() - t0, tokens: response.usage?.totalTokens, searches: response.search?.queries },
          'llm: success',
        )
        if (i > 0) {
          // #1800: a rescued call ran on a different model (usually another vendor) than
          // the stage asked for. Still not paged, but greppable per stage.
          log.warn(
            { stage, provider: provider.name, primary: legs[0].name, requestedModel: request.primary?.model ?? request.model },
            'llm: served by fallback provider',
          )
          return { ...response, fallbackProvider: provider.name }
        }
        return response
      } catch (error) {
        // A single provider failing is expected — a later one in the chain may
        // still succeed, so this is logged but NOT paged. Only a full-chain
        // failure (below) pages Telegram; a fallback that rescues the call is silent.
        log.error({ err: error, provider: provider.name, stage, durationMs: Date.now() - t0 }, 'Provider failed')
        lastError = request.legTimeoutMs && legSignal?.aborted && !request.signal?.aborted
          ? new Error(`LLM leg timeout after ${request.legTimeoutMs}ms (${provider.name})`)
          : (error as Error)
        continue // Try next provider
      }
    }

    if (request.primaryOnly && lastError) throw lastError

    // Every provider failed (or none were configured) — now it's a real outage.
    const providerChain = legs.map((p) => p.name).join(' → ') || 'none'
    notifyLlmError(providerChain, lastError?.message ?? 'no LLM providers configured')
    throw new Error(`All LLM providers failed. Last error: ${lastError?.message}`)
  }
}
