import { NextRequest, NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { apiError, handleRouteError } from '@/lib/api-error'
import { withAuth, type RouteContext } from '@/lib/api-middleware'
import { getPromptTemplate, fillPrompt } from '@/lib/llm/bedrock-prompts'
import { llmService } from '@/lib/llm'
import { oracleSearch, type SearchResult } from '@/lib/services/oracleSearch'
import { guessChances } from '@/lib/llm/expressPrediction'
import { buildSearchQuery } from '@/lib/llm/searchQuery'
import { getOraculForecast, recordOraculFallback, DEFAULT_MAX_ARTICLES, INTERACTIVE_FORECAST_TIMEOUT_MS } from '@/lib/services/oracle'
import { getArticleMetaByUrl } from '@/lib/services/forecast-sources'
import { enrichOracleSources, stanceToPercent, stanceStdToPercent } from '@/lib/services/oracle-snapshot'
import { addArticlesToPool, articleIdsByUrl, claimArticlesForExtraction, failClaimedArticles } from '@/lib/services/evidence-pool'
import { resolvePooledEstimate, type ResolvedPoolEstimate, type SingleRunEstimate } from '@/lib/services/pooled-estimate'
import { isSelfReferentialContext } from '@/lib/forecast-seo'
import { createLogger } from '@/lib/logger'
import { prisma } from '@/lib/prisma'
import { aiResearchEnabled } from '@/lib/capabilities'
import { acceptsEvidence } from '@/lib/services/evidence-eligibility'
import {
  getContextTimeline,
  getForecastForContextUpdate,
  countUserContextUpdates,
  saveContextUpdate,
  listContextSnapshots,
  getForecastVisibility,
  getLatestEvidenceEstimate,
} from '@/lib/services/context'
import { isForecastViewableByVisitor } from '@/lib/forecast-visibility'
import { isForecastViewableByCurrentVisitor } from '@/lib/forecast-visitor'
import { forStage } from '@/lib/llm/stageModels'
import { slimTimelineRows } from '@/lib/slim-context-snapshots'
import { takeLlmBudget, budgetCallerForUser } from '@/lib/llm-budget'

const log = createLogger('forecast-context')

/** Per-forecast cooldown between context updates (hours). */
const CONTEXT_UPDATE_COOLDOWN_HOURS = 1

/**
 * How far back the context-update search may reach (days). "Update Context" means
 * "what happened lately", so the search is bounded rather than left to whichever
 * provider answers first: news-indexer's monitored tier is already fresh, but the
 * moment it is under its min-hits bar the Oracul falls through to GDELT/SERP with
 * no bound at all and can pool a years-old page (daatan#1754). Undated hits still
 * pass the Oracul's post-filter; the claim step excludes those downstream.
 */
export const CONTEXT_SEARCH_WINDOW_DAYS = 2
/**
 * daatan#2210: a topic covered rarely (a monthly index, a scheduled release) has nothing in
 * the 2-day window, so the Oracul abstains on an empty set. Below this many hits, one more
 * search runs over CONTEXT_SEARCH_WIDE_WINDOW_DAYS — still bounded, so #1754's years-old
 * pages stay out — and its new URLs are appended after the narrow-window ones.
 */
export const CONTEXT_SEARCH_WIDEN_BELOW = 3
export const CONTEXT_SEARCH_WIDE_WINDOW_DAYS = 30
// Ask the Oracul to fill the set from paid providers whenever the news-indexer alone can't
// (daatan#1757): the point of Update Context is sources the index does *not* already hold.
// Lower this to trade non-indexed sources for latency — every top-up is a SERP round trip.
export const CONTEXT_SEARCH_MIN_RESULTS = DEFAULT_MAX_ARTICLES


/**
 * The summary to store, or '' when this run found nothing to say about the claim: the model
 * answered with the prompt's marker, or described its inputs instead of the world. An empty
 * summary leaves the text on the page as it was (daatan#2243).
 */
function usableSummary(text: string): string {
    const summary = text.trim()
    return summary.includes('NO_RELEVANT_FACTS') || isSelfReferentialContext(summary) ? '' : summary
}

/** Raw Next.js 15 context where params is a Promise. Used for direct exports. */
type RawRouteContext = {
    params: Promise<{ id: string }>
}

// GET — public endpoint returning context timeline (direct export, must use Promise params)
export async function GET(request: NextRequest, { params }: RawRouteContext) {
    try {
        const { id } = await params
        const forecast = await getForecastVisibility(id)
        if (!forecast || !(await isForecastViewableByCurrentVisitor(forecast))) {
            return apiError('Prediction not found', 404)
        }
        const prediction = await getContextTimeline(forecast.id)

        if (!prediction) {
            return apiError('Prediction not found', 404)
        }

        return NextResponse.json({
            currentContext: prediction.detailsText,
            contextUpdatedAt: prediction.contextUpdatedAt,
            snapshots: slimTimelineRows(prediction.contextSnapshots),
        })
    } catch (error) {
        return handleRouteError(error, 'Failed to fetch context timeline')
    }
}

// POST — protected endpoint (wrapped by withAuth, params already awaited)
export const POST = withAuth(async (request: NextRequest, user, { params }: RouteContext) => {
    try {
        // Context analysis needs web search + Oracul + LLM — gated on aiResearch
        // (an LLM-only self-host hides this). Read-only GET timeline stays available.
        if (!aiResearchEnabled()) {
            return apiError('AI features are not enabled on this instance', 404)
        }

        const { id } = params
        const prediction = await getForecastForContextUpdate(id)

        if (!prediction || !isForecastViewableByVisitor(prediction, { userId: user.id, role: user.role })) {
            return apiError('Prediction not found', 404)
        }

        // Any logged-in user can trigger a context analysis

        // Same rule as the automatic evidence path: a forecast closed for stakes and
        // awaiting resolution still takes evidence (daatan#2122, daatan#2534).
        if (!acceptsEvidence(prediction)) {
            return apiError('Context can only be updated for forecasts that are active or awaiting resolution', 400)
        }

        // Rate Limiting: per-forecast cooldown
        if (prediction.contextUpdatedAt) {
            const now = new Date()
            const timeDiffHours = (now.getTime() - new Date(prediction.contextUpdatedAt).getTime()) / (1000 * 60 * 60)
            if (timeDiffHours < CONTEXT_UPDATE_COOLDOWN_HOURS) {
                const label = CONTEXT_UPDATE_COOLDOWN_HOURS === 1
                    ? 'an hour'
                    : `${CONTEXT_UPDATE_COOLDOWN_HOURS} hours`
                return apiError(`Context was updated recently. Please wait ${label} between updates.`, 429)
            }
        }

        // Rate Limiting: max 10 context updates per user per day across all forecasts
        const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000)
        const dailyUserCount = await countUserContextUpdates(user.id, cutoff)
        if (dailyUserCount >= 10) {
            return apiError('Daily context update limit reached (10 per day). Please try again tomorrow.', 429)
        }

        const budget = takeLlmBudget('context', budgetCallerForUser(user))
        if (!budget.allowed) return budget.response

        // 1. Search for recent articles.
        // Use the forecast's own claim as the search basis; the newsAnchor is the article
        // that triggered the forecast, not the topic itself — using its title returns wrong results.
        // buildSearchQuery extracts focused keywords from the claim (sentence-style claims
        // retrieve poorly) and strips any leading emoji, with a timeout fallback to the claim.
        const rawQuery = prediction.claimText || prediction.newsAnchor?.title || ''
        const searchQuery = await buildSearchQuery(rawQuery)
        let searchResults: SearchResult[]
        const t0 = Date.now()
        const searchDateFrom = new Date(t0 - CONTEXT_SEARCH_WINDOW_DAYS * 24 * 60 * 60 * 1000)
        try {
            searchResults = (await oracleSearch(
                searchQuery,
                DEFAULT_MAX_ARTICLES,
                { dateFrom: searchDateFrom, minResults: CONTEXT_SEARCH_MIN_RESULTS },
                { source: 'context-update', userId: user.id, predictionId: prediction.id },
            )) ?? []
        } catch (err) {
            log.warn(
                { predictionId: prediction.id, searchQuery, err },
                'context.search_failed',
            )
            return apiError('No recent articles found for this forecast. Try again later.', 503)
        }
        let widened = false
        if (searchResults.length < CONTEXT_SEARCH_WIDEN_BELOW) {
            widened = true
            const wideDateFrom = new Date(t0 - CONTEXT_SEARCH_WIDE_WINDOW_DAYS * 24 * 60 * 60 * 1000)
            try {
                const wide = (await oracleSearch(
                    searchQuery,
                    DEFAULT_MAX_ARTICLES,
                    { dateFrom: wideDateFrom, minResults: CONTEXT_SEARCH_MIN_RESULTS },
                    { source: 'context-update', userId: user.id, predictionId: prediction.id },
                )) ?? []
                const seen = new Set(searchResults.map((r) => r.url))
                searchResults = [...searchResults, ...wide.filter((r) => !seen.has(r.url))].slice(0, DEFAULT_MAX_ARTICLES)
            } catch (err) {
                log.warn({ predictionId: prediction.id, searchQuery, err }, 'context.widened_search_failed')
            }
        }
        const searchMs = Date.now() - t0

        log.info(
            {
                predictionId: prediction.id,
                searchQuery,
                dateFrom: searchDateFrom.toISOString().slice(0, 10),
                minResults: CONTEXT_SEARCH_MIN_RESULTS,
                widened,
                resultCount: searchResults.length,
                resultDomains: searchResults.map((r) => {
                    try { return new URL(r.url).hostname } catch { return r.url }
                }),
            },
            'context.search_done',
        )

        if (searchResults.length === 0) {
            return apiError('No recent articles found for this forecast. Try again later.', 503)
        }

        // Build sources array
        const sources = searchResults.map((article: SearchResult) => ({
            title: article.title,
            url: article.url,
            source: article.source || null,
            publishedDate: article.publishedDate || null,
        }))

        const articlesText = searchResults
            .map((article: SearchResult, i: number) => {
                return `[Article ${i + 1}]\nTitle: ${article.title}\nSource: ${article.source || 'Unknown'}\nPublished: ${article.publishedDate || 'Unknown'}\nSnippet: ${article.snippet}\n`
            })
            .join('\n')

        // 2. Query LLM to summarize new context
        const currentYear = new Date().getFullYear()
        const template = await getPromptTemplate('update-context')
        const changeInstruction = prediction.detailsText
            ? `\nText now on the page:\n"${prediction.detailsText}"\n\nKeep what is still true in it and add the new developments.\n`
            : ''
        const prompt = fillPrompt(template, {
            claimText: prediction.claimText,
            articlesText,
            currentYear,
            changeInstruction,
        })

        // 3. AI probability + LLM summary — run concurrently (both need only searchResults)
        // llmMs and oracleMs are both measured from t1 (same start), not sequentially.
        const t1 = Date.now()
        // Must exceed INTERACTIVE_FORECAST_TIMEOUT_MS (19s) — the Oracul call runs inside
        // this race. 15s -> 23s with it (daatan#2033).
        const ESTIMATION_TIMEOUT_MS = 23_000

        type EstimationResult = {
            externalProbability: number | null
            externalReasoning: string | null
            predictionCiLow: number | null
            predictionCiHigh: number | null
            oracleSnapshotData: Prisma.InputJsonValue | null
            insufficientData?: boolean
            /** Why this run abstained — persisted by recordEstimate, and the switch that
             *  decides whether the abstention clears the published estimate (daatan#1473). */
            insufficientReason?: string | null
            poolSize?: number | null
            settled?: boolean
            evidenceMass?: number | null
            nEff?: number | null
            ageAdjustedMass?: number | null
            meanEvidenceAgeDays?: number | null
            /** Provenance passthrough (daatan#1617); see `RecordEstimateInput.engine`/`.schemaVersion`. */
            engine?: string | null
            schemaVersion?: string | null
        }

        // Same atomic claim gate as the news-indexer push / backfill paths
        // (evidence-pool.ts) — this route previously had none at all, so every
        // analyze call unconditionally re-extracted every search hit even when
        // content was byte-identical to what's already pooled. That's the
        // daatan#1172 stance-jitter mechanism: repeated extraction of unchanged
        // text isn't stable run-to-run. The 1h cooldown above rate-limits how
        // OFTEN this fires, not whether re-extracting unchanged content is ever
        // worth it — it isn't.
        const claimableResults = searchResults.map((r) => ({
            url: r.url,
            title: r.title,
            snippet: r.snippet,
            source: r.source ?? null,
            publishedAt: r.publishedDate ?? null,
            // Oracul search results carry a date but never say where it came from, so this lane
            // genuinely has no provenance to record (daatan#1679 item 2). Null, not a guess.
            publishedAtSource: null,
        }))
        const claimResults = await claimArticlesForExtraction(prediction.id, claimableResults, 'analyze', {
          claimCreatedAt: prediction.createdAt,
        })
        const claimedArticleIdByUrl = articleIdsByUrl(claimableResults, claimResults)
        const articlesToScore = searchResults.filter((_, i) => claimResults[i].result === 'claimed')

        // Shared mapping from a resolved pool/single-run estimate to the route's
        // response shape — used both when this run extracted new articles and
        // when it didn't (nothing changed, read the existing pool directly).
        // `provenance` is the triggering `/forecast` run's envelope (daatan#1617) — undefined
        // when this estimate came from re-reading an unchanged pool with no fresh run behind
        // it (the `articlesToScore.length === 0` branch below never has one to pass).
        const toEstimationResult = (
            resolved: ResolvedPoolEstimate,
            provenance?: { engine?: string | null; schema_version?: string | null } | null,
        ): EstimationResult => {
            if (resolved.insufficientData) {
                return {
                    externalProbability: null,
                    externalReasoning: 'Insufficient evidence — the gathered coverage does not bear on this claim',
                    predictionCiLow: null,
                    predictionCiHigh: null,
                    oracleSnapshotData: null,
                    insufficientData: true,
                    insufficientReason: resolved.reason,
                    poolSize: resolved.poolSize,
                    engine: provenance?.engine ?? undefined,
                    schemaVersion: provenance?.schema_version ?? undefined,
                }
            }
            const prob = stanceToPercent(resolved.mean)
            const ciLow = stanceToPercent(resolved.ciLow)
            const ciHigh = stanceToPercent(resolved.ciHigh)
            return {
                externalProbability: prob,
                externalReasoning: 'TruthMachine Oracle (calibrated multi-source estimate)',
                predictionCiLow: ciLow,
                predictionCiHigh: ciHigh,
                oracleSnapshotData: {
                    mean: prob,
                    std: stanceStdToPercent(resolved.std),
                    ciLow,
                    ciHigh,
                    articlesUsed: resolved.articlesUsed,
                    settled: resolved.settled,
                    sources: resolved.snapshotSources,
                },
                settled: resolved.settled,
                evidenceMass: resolved.evidenceMass,
                nEff: resolved.nEff,
                ageAdjustedMass: resolved.ageAdjustedMass,
                meanEvidenceAgeDays: resolved.meanEvidenceAgeDays,
                engine: provenance?.engine ?? undefined,
                schemaVersion: provenance?.schema_version ?? undefined,
            }
        }

        // Oracul estimation starts immediately; LLM runs concurrently below
        const estimationWork: Promise<EstimationResult> = (async () => {
            if (articlesToScore.length === 0) {
                // Every searched article is already pooled with unchanged content —
                // nothing to extract. Read the existing pool aggregate directly
                // rather than either calling getOraculForecast with an empty
                // articles list (which makes retro fall back to its OWN internal
                // search instead of what daatan already found — a silent
                // divergence) or falling through to the ungrounded guessChances
                // LLM fallback, which would reintroduce exactly the kind of noisy,
                // unrelated estimate this gate exists to prevent.
                const noNewRun: SingleRunEstimate = { mean: 0, std: 0, ciLow: 0, ciHigh: 0, settled: false, articlesUsed: 0 }
                const resolved = await resolvePooledEstimate(
                    prediction.id, noNewRun, [],
                    prediction.claimDirection, prediction.claimDeadline,
                    new Map(), prediction.createdAt, prediction.claimArchetype,
                    prediction.claimText,
                )
                if (resolved.estimateSource === 'single-run' || resolved.estimateSource === 'pool-unavailable') {
                    // The pool itself couldn't be read either (not configured / empty) or the
                    // aggregate call failed (timeout / non-2xx — daatan#1693), and there's no
                    // fresh run to fall back to since we deliberately skipped one. Report
                    // nothing this round rather than the placeholder zero-value noNewRun above.
                    log.info({ predictionId: prediction.id, path: 'unchanged_pool_unreadable' }, 'context.ai_estimate')
                    return {
                        externalProbability: null,
                        externalReasoning: null,
                        predictionCiLow: null,
                        predictionCiHigh: null,
                        oracleSnapshotData: null,
                    }
                }
                log.info(
                    {
                        predictionId: prediction.id,
                        path: 'unchanged_pool',
                        estimateSource: resolved.estimateSource,
                        poolSize: resolved.poolSize,
                        articlesUsed: resolved.articlesUsed,
                    },
                    'context.ai_estimate',
                )
                return toEstimationResult(resolved)
            }

            const { forecast: oracleForecast, logId: oracleLogId, insufficientData, failureClass, outcomeCounts } = await getOraculForecast(prediction.claimText, {
                articles: articlesToScore.map(r => ({
                    url: r.url,
                    title: r.title,
                    snippet: r.snippet,
                    source: r.source,
                    publishedDate: r.publishedDate,
                })),
                claimDirection: prediction.claimDirection,
                claimDeadline: prediction.claimDeadline,
                claimCreatedAt: prediction.createdAt,
                claimArchetype: prediction.claimArchetype,
                resolutionRules: prediction.resolutionRules,
                // Must stay under ESTIMATION_TIMEOUT_MS: this whole block is raced
                // against it below, so a longer Oracul budget would just be abandoned
                // 23s in — with the call still running, uncancelled. The default (40s)
                // is for the background push/sweep paths. See daatan#1254.
                timeoutMs: INTERACTIVE_FORECAST_TIMEOUT_MS,
            }, { source: 'context-update', userId: user.id, predictionId: prediction.id })
            // The Oracul abstained — the evidence doesn't bear on the claim. Record
            // the abstention and do NOT fall back to an LLM guess, which would just
            // re-introduce an ungrounded number from the same off-topic articles.
            if (insufficientData) {
                // An abstention still returns `forecast: null` — release this run's claims
                // here too, or they never reach the null-path release below (daatan#1754).
                await failClaimedArticles(prediction.id, articlesToScore.map((r) => r.url), failureClass ?? 'oracle_abstain', outcomeCounts)
                log.info(
                    { predictionId: prediction.id, path: 'abstain' },
                    'context.ai_estimate',
                )
                return {
                    externalProbability: null,
                    externalReasoning: 'Insufficient evidence — recent coverage does not bear on this claim',
                    predictionCiLow: null,
                    predictionCiHigh: null,
                    oracleSnapshotData: null,
                    insufficientData: true,
                    // No pool was read on this leg — the Oracul itself declined, which is the
                    // `oracle_abstain` failure class it reports on its own call log.
                    insufficientReason: 'oracle_abstain',
                    poolSize: null,
                }
            }
            if (oracleForecast !== null) {
                // Attach authors to the Oracul's sources (it omits them); best-effort,
                // never blocks the estimate. Title/date come from the input articles below.
                const articleMeta = await getArticleMetaByUrl(oracleForecast.sources.map(s => s.url))
                const authorByUrl = new Map(
                    [...articleMeta.entries()].map(([url, m]) => [url, m.author]),
                )
                const identityByUrl = new Map(
                    [...articleMeta.entries()].map(([url, m]) => [url, {
                        personId: m.personId ?? null, personName: m.personName ?? null,
                        outletId: m.outletId ?? null, outletName: m.outletName ?? null,
                    }]),
                )
                const enrichedSources = enrichOracleSources(
                  oracleForecast.sources,
                  searchResults,
                  authorByUrl,
                  identityByUrl,
                  oracleForecast.relevance_bar ?? null,
                )

                // Pool this run's articles, then let the WHOLE-pool aggregate be the estimate —
                // the same cutover the news-indexer push path got in v1.60.0 (#1121), previously
                // only shadow-logged here. Awaited (not fire-and-forget) so the recompute reads a
                // pool that already includes this run's articles and its result actually drives the
                // persisted estimate + snapshot sources. `/pool/aggregate` is compute-only (no
                // search, no LLM), so awaiting it inside the ESTIMATION_TIMEOUT_MS budget is cheap;
                // on any failure resolvePooledEstimate falls back to this single run.
                await addArticlesToPool(prediction.id, enrichedSources, 'analyze', claimedArticleIdByUrl)
                // Whatever this run claimed but the Oracul's gatekeeper dropped would otherwise sit
                // PENDING forever (the backfill path has released these since day one; this one
                // never did — daatan#1754). `oracle_omitted` is terminal, so the retry sweep skips it;
                // a run that also reports an unfinished article stamps them retryable (daatan#2485).
                await failClaimedArticles(prediction.id, articlesToScore.map((r) => r.url), 'oracle_omitted', outcomeCounts)
                const resolved = await resolvePooledEstimate(
                    prediction.id,
                    {
                        mean: oracleForecast.mean,
                        std: oracleForecast.std,
                        ciLow: oracleForecast.ci_low,
                        ciHigh: oracleForecast.ci_high,
                        settled: oracleForecast.settled ?? false,
                        articlesUsed: oracleForecast.articles_used,
                    },
                    enrichedSources,
                    prediction.claimDirection,
                    prediction.claimDeadline,
                    authorByUrl,
                    prediction.createdAt,
                    prediction.claimArchetype,
                    prediction.claimText,
                )

                // The whole pool is off-topic — abstain, exactly as the single-run abstain
                // above does, rather than persist a number built from irrelevant articles.
                log.info(
                    resolved.insufficientData
                        ? { predictionId: prediction.id, path: 'abstain', estimateSource: 'pool-insufficient', reason: resolved.reason, poolSize: resolved.poolSize }
                        : {
                            predictionId: prediction.id,
                            path: 'oracle',
                            probability: stanceToPercent(resolved.mean),
                            estimateSource: resolved.estimateSource,
                            poolSize: resolved.poolSize,
                            articlesUsed: resolved.articlesUsed,
                            singleRunMean: resolved.singleRunMean,
                            sourceCount: resolved.snapshotSources.length,
                        },
                    'context.ai_estimate',
                )
                return toEstimationResult(resolved, oracleForecast.provenance)
            }

            // The Oracul returned nothing (timeout, transport, placeholder) — release this run's
            // claims with the failure class so the weekly sweep can retry them, rather than
            // leaving them PENDING with no owner (daatan#1754).
            await failClaimedArticles(prediction.id, articlesToScore.map((r) => r.url), failureClass ?? 'oracle_null', outcomeCounts)

            // daatan#2151 (option B): the ungrounded guess may only be a forecast's FIRST estimate.
            // Where an estimate already exists, this run stores no number (as the timeout does), so
            // the published one stands — on prod the guess was 20–92 points off the pool every time.
            // `prediction` was read before the ~19 s Oracul wait, so a "none" there is re-checked:
            // a push may have published the first pool number meanwhile.
            if (prediction.confidence !== null || (await getLatestEvidenceEstimate(prediction.id)) !== null) {
                log.info(
                    { predictionId: prediction.id, path: 'kept_existing', failureClass: failureClass ?? 'oracle_null' },
                    'context.ai_estimate',
                )
                return {
                    externalProbability: null,
                    externalReasoning: null,
                    predictionCiLow: null,
                    predictionCiHigh: null,
                    oracleSnapshotData: null,
                }
            }

            const articlesMapped = searchResults.map((r: SearchResult) => ({
                title: r.title,
                source: r.source || 'Unknown',
                snippet: r.snippet,
            }))
            try {
                const chances = await guessChances(
                    prediction.claimText,
                    prediction.detailsText ?? '',
                    articlesMapped
                )
                void recordOraculFallback(oracleLogId, chances.probability)
                log.info(
                    {
                        predictionId: prediction.id,
                        path: 'llm_fallback',
                        probability: chances.probability,
                        reason: 'oracle_returned_null',
                    },
                    'context.ai_estimate',
                )
                return {
                    externalProbability: chances.probability,
                    externalReasoning: chances.reasoning,
                    predictionCiLow: null,
                    predictionCiHigh: null,
                    oracleSnapshotData: null,
                }
            } catch (err) {
                log.warn(
                    { predictionId: prediction.id, err, path: 'llm_fallback' },
                    'context.ai_estimate_failed',
                )
                return {
                    externalProbability: null,
                    externalReasoning: null,
                    predictionCiLow: null,
                    predictionCiHigh: null,
                    oracleSnapshotData: null,
                }
            }
        })()

        const estimationRace = Promise.race([
            estimationWork,
            new Promise<null>(resolve => setTimeout(() => resolve(null), ESTIMATION_TIMEOUT_MS)),
        ])

        // Stream the response so the client sees the summary as soon as the LLM
        // finishes, without waiting for the oracle to complete. X-Accel-Buffering: no
        // disables nginx proxy buffering for this response so events arrive in real-time.
        const encoder = new TextEncoder()
        const stream = new ReadableStream({
            async start(controller) {
                const send = (obj: object) =>
                    controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`))
                try {
                    // LLM runs concurrently with oracle (estimationRace already started above)
                    const result = await llmService.generateContent({ ...forStage('context_summary'), prompt })
                    const newContextSummary = usableSummary(result.text)
                    const llmMs = Date.now() - t1
                    const now = new Date()

                    // Push summary to client immediately — oracle may still be running
                    send({
                        type: 'summary',
                        newContext: newContextSummary || (prediction.detailsText ?? ''),
                        contextUpdatedAt: now,
                    })

                    // Await oracle (partially or fully done since it ran concurrently)
                    const estimationResult = await estimationRace
                    // Both llmMs and oracleMs measured from t1 (concurrent, not sequential)
                    const oracleMs = Date.now() - t1

                    let externalProbability: number | null = null
                    let externalReasoning: string | null = null
                    let predictionCiLow: number | null = null
                    let predictionCiHigh: number | null = null
                    let oracleSnapshotData: Prisma.InputJsonValue | null = null
                    let insufficientData = false
                    // Why, and over how big a pool (daatan#1473) — recorded on the snapshot so
                    // an abstention is diagnosable afterwards, and read by recordEstimate to
                    // decide whether it may clear the published estimate.
                    let insufficientReason: string | null = null
                    let abstainPoolSize: number | null = null
                    let settled = false
                    let evidenceMass: number | null = null
                    let nEff: number | null = null
                    let ageAdjustedMass: number | null = null
                    let meanEvidenceAgeDays: number | null | undefined
                    let engine: string | null = null
                    let schemaVersion: string | null = null

                    if (estimationResult === null) {
                        log.warn(
                            { predictionId: prediction.id, timeoutMs: ESTIMATION_TIMEOUT_MS },
                            'context.ai_estimate_timeout',
                        )
                    } else {
                        externalProbability = estimationResult.externalProbability
                        externalReasoning = estimationResult.externalReasoning
                        predictionCiLow = estimationResult.predictionCiLow
                        predictionCiHigh = estimationResult.predictionCiHigh
                        oracleSnapshotData = estimationResult.oracleSnapshotData
                        insufficientData = estimationResult.insufficientData ?? false
                        insufficientReason = estimationResult.insufficientReason ?? null
                        abstainPoolSize = estimationResult.poolSize ?? null
                        settled = estimationResult.settled ?? false
                        evidenceMass = estimationResult.evidenceMass ?? null
                        nEff = estimationResult.nEff ?? null
                        ageAdjustedMass = estimationResult.ageAdjustedMass ?? null
                        meanEvidenceAgeDays = estimationResult.meanEvidenceAgeDays
                        engine = estimationResult.engine ?? null
                        schemaVersion = estimationResult.schemaVersion ?? null
                    }

                    const totalMs = Date.now() - t0

                    log.info(
                        { predictionId: prediction.id, searchMs, llmMs, oracleMs, totalMs },
                        'context.timings',
                    )
                    prisma.contextTiming.create({ data: { searchMs, llmMs, oracleMs, totalMs } }).catch(() => {})

                    // 4. Persist snapshot + update prediction
                    const snapshot = await saveContextUpdate({
                        predictionId: prediction.id,
                        summary: newContextSummary,
                        sources,
                        externalProbability,
                        externalReasoning,
                        oracleSnapshot: oracleSnapshotData,
                        confidence: externalProbability,
                        aiCiLow: predictionCiLow,
                        aiCiHigh: predictionCiHigh,
                        insufficientData,
                        insufficientReason,
                        poolSize: abstainPoolSize,
                        settled,
                        evidenceMass,
                        nEff,
                        ageAdjustedMass,
                        meanEvidenceAgeDays,
                        engine,
                        schemaVersion,
                        now,
                    })

                    const snapshots = await listContextSnapshots(prediction.id)

                    send({
                        type: 'done',
                        success: true,
                        snapshot: slimTimelineRows([snapshot])[0],
                        timeline: slimTimelineRows(snapshots),
                        timings: { searchMs, llmMs, oracleMs, totalMs },
                    })
                } catch (err) {
                    log.error({ predictionId: prediction.id, err }, 'context.stream_error')
                    send({ type: 'error', message: 'Analysis failed. Please try again.' })
                } finally {
                    controller.close()
                }
            },
        })

        return new Response(stream, {
            headers: {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive',
                'X-Accel-Buffering': 'no',
            },
        })

    } catch (error) {
        return handleRouteError(error, 'Failed to update prediction context')
    }
})
