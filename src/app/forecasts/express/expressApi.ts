// The Express create flow's requests (daatan#2388). Every function returns a typed
// result and never rejects; the component turns errors into messages and owns the
// i18n, the state and the cancellation policy. A `request` error carries whatever was
// thrown (a network failure, an abort, a body that was not JSON), because the flow
// shows that message as is.
import type { DateConflictBody } from '@/lib/api-error'
import { createClientLogger } from '@/lib/client-logger'
import { normalizeForecastTags } from '@/lib/forecast-tags'
import type { MarketMatch } from '@/components/forecasts/MarketSuggestionCard'
import type { GeneratedPrediction, NoArticlesDetails, PredictionPreview } from './expressFlow'

const log = createClientLogger('ExpressForecast')

/** The route answered with a non-2xx status. */
export interface HttpError<B = undefined> {
  kind: 'http'
  status: number
  /** The parsed error body, for the routes whose errors the flow shows. */
  body: B
}
/** fetch rejected (network, abort), or the response body could not be read or parsed. */
export interface RequestError {
  kind: 'request'
  cause: unknown
}
export type ApiResult<T, E = HttpError | RequestError> = { ok: true; data: T } | { ok: false; error: E }

/** handleRouteError / apiError body; `details` are ZodError issues (#1787). */
export interface RouteErrorBody {
  error?: string
  details?: Array<{ path?: unknown[] }>
  dateConflict?: DateConflictBody
}
export type PublishError = HttpError<RouteErrorBody> | RequestError

export type Definedness = GeneratedPrediction['definedness']

/** One line of the generate stream (see api/forecasts/express/generate). */
export type DraftStreamEvent =
  | { stage: 'checking' | 'searching' | 'analyzing' | 'finalizing'; data?: { message?: string } }
  | { stage: 'found_articles'; data?: { message?: string; count?: number; sources?: string } }
  | { stage: 'prediction_formed'; data?: { message?: string; preview?: PredictionPreview | null } }
  // The draft as generated; `localized` holds the author-language fields, if any.
  | { stage: 'complete'; data: GeneratedPrediction }
  | { stage: 'error'; error: string; message: string; details?: NoArticlesDetails }

export type DraftStreamError = HttpError | { kind: 'no_body' } | RequestError

const fail = <E>(error: E) => ({ ok: false as const, error })
const httpError = (res: Response) => fail<HttpError>({ kind: 'http', status: res.status, body: undefined })
const requestError = (cause: unknown) => fail<RequestError>({ kind: 'request', cause })

const postJson = (url: string, body: unknown, signal?: AbortSignal) =>
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    ...(signal && { signal }),
  })

/**
 * Streams a draft from the user's input. `onEvent` runs for each line as it arrives
 * (the flow starts the market lookup from `complete`). A line split across chunks is
 * held until its newline arrives (#2427), and the bytes are decoded as a stream, so a
 * character split between chunks survives too. A line that is not JSON is logged and
 * skipped; a throw from `onEvent` is logged the same way. The route closes the stream
 * after `complete` or `error`.
 */
export async function streamExpressDraft(
  input: { userInput: string; skipSources: boolean },
  onEvent: (event: DraftStreamEvent) => void,
  signal?: AbortSignal,
): Promise<ApiResult<null, DraftStreamError>> {
  try {
    const response = await postJson('/api/forecasts/express/generate', { userInput: input.userInput, skipSources: input.skipSources }, signal)
    if (!response.ok) return httpError(response)

    const reader = response.body?.getReader()
    const decoder = new TextDecoder()
    if (!reader) return fail({ kind: 'no_body' as const })

    const emit = (line: string) => {
      if (!line.trim()) return
      try {
        onEvent(JSON.parse(line))
      } catch (e) {
        log.error({ err: e }, 'Failed to parse stream data')
      }
    }
    let pending = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break

      const lines = (pending + decoder.decode(value, { stream: true })).split('\n')
      pending = lines.pop() ?? ''
      lines.forEach(emit)
    }
    emit(pending + decoder.decode())
    return { ok: true, data: null }
  } catch (cause) {
    return requestError(cause)
  }
}

/** daatan#2069: a high-similarity external market for the claim, or null. */
export async function suggestMarket(
  input: { claimText: string; resolveBy: string | undefined },
  signal?: AbortSignal,
): Promise<ApiResult<MarketMatch | null>> {
  try {
    const { claimText, resolveBy } = input
    const deadline = resolveBy && !Number.isNaN(new Date(resolveBy).getTime())
      ? new Date(resolveBy).toISOString()
      : undefined
    const res = await postJson('/api/forecasts/suggest-market', { claimText, ...(deadline ? { deadline } : {}) }, signal)
    if (!res.ok) return httpError(res)
    const data = await res.json()
    return { ok: true, data: data.match || null }
  } catch (cause) {
    return requestError(cause)
  }
}

/** #2166: re-judges a hand-edited claim. null = no longer unclear (or no verdict). */
export async function recheckClaimDefinedness(
  input: { userInput: string; claimText: string; resolutionRules: string },
  signal?: AbortSignal,
): Promise<ApiResult<Definedness>> {
  try {
    const res = await postJson('/api/forecasts/express/definedness', {
      kind: 'recheck', userInput: input.userInput, claimText: input.claimText, resolutionRules: input.resolutionRules,
    }, signal)
    if (!res.ok) return httpError(res)
    const data = await res.json()
    return { ok: true, data: data?.definedness ?? null }
  } catch (cause) {
    return requestError(cause)
  }
}

/** #2166: records a publish over a claim the judge still calls unclear. The response is not read. */
export async function logDefinednessOverride(
  input: { userInput: string; claimText: string; resolutionRules: string; term: string; fault?: string },
  signal?: AbortSignal,
): Promise<ApiResult<null>> {
  try {
    const res = await postJson('/api/forecasts/express/definedness', {
      kind: 'override', userInput: input.userInput, claimText: input.claimText, resolutionRules: input.resolutionRules, term: input.term, fault: input.fault,
    }, signal)
    return res.ok ? { ok: true, data: null } : httpError(res)
  } catch (cause) {
    return requestError(cause)
  }
}

export type GuessDraft = Pick<GeneratedPrediction, 'claimText' | 'detailsText' | 'newsAnchor' | 'additionalLinks' | 'market'>

/** A probability estimate for the draft, from its anchor and links (and its market's price). */
export async function guessChances(
  draft: GuessDraft,
  signal?: AbortSignal,
): Promise<ApiResult<{ probability: number; reasoning: string }>> {
  try {
    const articles = [
      ...(draft.newsAnchor ? [{ title: draft.newsAnchor.title, source: draft.newsAnchor.source || 'News', snippet: draft.newsAnchor.snippet }] : []),
      ...draft.additionalLinks.map(l => ({ title: l.title, source: 'Related', snippet: '' })),
    ]
    const res = await postJson('/api/forecasts/express/guess', {
      claimText: draft.claimText,
      detailsText: draft.detailsText,
      articles,
      marketProbability: draft.market?.probability ?? undefined,
    }, signal)
    if (!res.ok) return httpError(res)
    const result = await res.json()
    return { ok: true, data: { probability: result.probability, reasoning: result.reasoning } }
  } catch (cause) {
    return requestError(cause)
  }
}

/** daatan#2768: headline and source of an article the author linked. */
export async function lookUpArticle(
  url: string,
  signal?: AbortSignal,
): Promise<ApiResult<NonNullable<GeneratedPrediction['newsAnchor']>>> {
  try {
    const res = await postJson('/api/forecasts/express/article', { url }, signal)
    if (!res.ok) return httpError(res)
    return { ok: true, data: (await res.json()).article }
  } catch (cause) {
    return requestError(cause)
  }
}

/** Creates the forecast as a DRAFT. */
export async function createDraftForecast(
  draft: GeneratedPrediction,
  options: { isPublic: boolean; asDaatan: boolean },
  signal?: AbortSignal,
): Promise<ApiResult<{ id: string }, PublishError>> {
  try {
    const res = await postJson('/api/forecasts', {
      claimText: draft.claimText,
      detailsText: draft.detailsText,
      resolutionRules: draft.resolutionRules,
      resolveByDatetime: draft.resolveByDatetime,
      outcomeType: draft.outcomeType,
      outcomePayload: draft.outcomeType === 'MULTIPLE_CHOICE' ? { options: draft.options } : undefined,
      tags: normalizeForecastTags(draft.tags),
      newsAnchorUrl: draft.newsAnchor?.url || undefined,
      newsAnchorTitle: draft.newsAnchor?.title || undefined,
      source: (draft.newsAnchor || draft.externalMarketId) ? undefined : 'manual',
      externalMarketId: draft.externalMarketId || undefined,
      isPublic: options.isPublic,
      asDaatan: options.asDaatan ? true : undefined,
      // A legitimate 0% suggestion is falsy but valid — only null/undefined
      // (no suggestion, or the model abstained per #1657) means "no estimate".
      confidence: draft.probabilitySuggestion ?? undefined,
    }, signal)
    if (!res.ok) return fail({ kind: 'http' as const, status: res.status, body: await res.json() })
    return { ok: true, data: await res.json() }
  } catch (cause) {
    return requestError(cause)
  }
}

/** DRAFT → ACTIVE. */
export async function publishForecast(id: string, signal?: AbortSignal): Promise<ApiResult<null, PublishError>> {
  try {
    const res = await fetch(`/api/forecasts/${id}/publish`, { method: 'POST', ...(signal && { signal }) })
    if (!res.ok) return fail({ kind: 'http' as const, status: res.status, body: await res.json() })
    return { ok: true, data: null }
  } catch (cause) {
    return requestError(cause)
  }
}
