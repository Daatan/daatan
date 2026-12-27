import type { Prediction } from '@prisma/client'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { createLogger } from '@/lib/logger'
import { llmService } from '@/lib/llm'
import { buildContextPrompt, usableSummary } from '@/lib/llm/contextSummary'
import { buildSearchQuery } from '@/lib/llm/searchQuery'
import { forStage } from '@/lib/llm/stageModels'
import { DEFAULT_MAX_ARTICLES, getOraculForecast } from '@/lib/services/oracle'
import { stanceToPercent } from '@/lib/services/oracle-snapshot'
import { oracleSearch, type SearchResult } from '@/lib/services/oracleSearch'
import { classifyClaim } from '@/lib/services/temporal-classifier'

const log = createLogger('draft-preview')

/** Inside nginx's 120 s `/api` read timeout, with up to 25 s of search in front of it. */
const ORACUL_TIMEOUT_MS = 75_000

/** One article behind a draft, as the approvals page lists it. */
export interface DraftSource {
  url: string
  title: string | null
  outlet: string | null
  publishedDate: string | null
  /** -1..1 toward the claim. Null: found by the search, but not used by the Oracul. */
  stance: number | null
}

export interface DraftPreview {
  /** YYYY-MM-DD: the date a retro draft's stored analysis speaks from. Null for an analysis made now. */
  asOf: string | null
  summary: string | null
  /** 0..100, or null when the Oracul gave no number. */
  probability: number | null
  /** The Oracul answered that the articles don't bear on the question. */
  insufficientData: boolean
  sources: DraftSource[]
}

export type DraftPreviewResult =
  | { ok: true; preview: DraftPreview }
  | { ok: false; error: string; status: number }

const str = z.string().nullish().catch(null)
const retroEvidence = z.object({
  sent: z.array(z.object({ url: z.string(), title: str, source: str, publishedAt: str })).catch([]),
  oracul: z
    .object({ sources: z.array(z.object({ url: z.string(), stance: z.number() })).catch([]) })
    .catch({ sources: [] }),
})

/** Used articles first, each group in its original order. */
const usedFirst = (sources: DraftSource[]): DraftSource[] =>
  [...sources.filter((s) => s.stance !== null), ...sources.filter((s) => s.stance === null)]

/** The articles a retro draft was built from, out of its frozen evidence. */
export function retroDraftSources(evidence: unknown): DraftSource[] {
  const parsed = retroEvidence.safeParse(evidence)
  if (!parsed.success) return []
  const stances = new Map(parsed.data.oracul.sources.map((s) => [s.url, s.stance]))
  return usedFirst(parsed.data.sent.map((a) => ({
    url: a.url,
    title: a.title ?? null,
    outlet: a.source ?? null,
    publishedDate: a.publishedAt?.slice(0, 10) ?? null,
    stance: stances.get(a.url) ?? null,
  })))
}

type Draft = Pick<Prediction,
  'id' | 'claimText' | 'detailsText' | 'resolutionRules' | 'resolveByDatetime' | 'outcomeType' | 'createdAt' |
  'classifiedAt' | 'claimDirection' | 'claimDeadline' | 'claimArchetype'>

/** What the Oracul needs to know about the claim. A topic draft is classified only at approval. */
async function claimMeta(draft: Draft) {
  if (draft.classifiedAt) {
    return { claimDirection: draft.claimDirection, claimDeadline: draft.claimDeadline, claimArchetype: draft.claimArchetype }
  }
  const c = await classifyClaim(draft)
  return c ? { claimDirection: c.direction, claimDeadline: c.claimDeadline, claimArchetype: c.archetype } : {}
}

async function summarize(draft: Draft, articles: SearchResult[]): Promise<string | null> {
  try {
    const prompt = await buildContextPrompt(draft.claimText, draft.detailsText, articles)
    const result = await llmService.generateContent({ ...forStage('context_summary'), prompt })
    return usableSummary(result.text) || null
  } catch (err) {
    log.warn({ err, predictionId: draft.id }, 'draft summary failed')
    return null
  }
}

/**
 * "Analyze context" for a draft still waiting for approval: the search and the Oracul call that
 * `runCreationEstimate` makes after approval, plus the context summary. Nothing about the
 * forecast is stored, so a draft edited before approval carries no evidence or number from its
 * old wording, and the estimate made at approval is unaffected.
 *
 * A retro draft gets the analysis it was made with: its event has already happened, so today's
 * news holds the answer.
 */
export async function previewDraft(predictionId: string, userId: string): Promise<DraftPreviewResult> {
  const draft = await prisma.prediction.findUnique({
    where: { id: predictionId },
    select: {
      id: true, status: true, claimText: true, detailsText: true, resolutionRules: true, resolveByDatetime: true,
      outcomeType: true, createdAt: true, classifiedAt: true, claimDirection: true, claimDeadline: true,
      claimArchetype: true, retroSimulation: { select: { asOf: true, oraculProbability: true, evidence: true } },
    },
  })
  if (!draft) return { ok: false, error: 'Prediction not found', status: 404 }
  if (draft.status !== 'PENDING_APPROVAL') return { ok: false, error: 'Forecast is not awaiting approval', status: 400 }
  if (draft.retroSimulation) {
    const { asOf, oraculProbability: p, evidence } = draft.retroSimulation
    return {
      ok: true,
      preview: {
        asOf: asOf.toISOString().slice(0, 10),
        summary: null,
        probability: p === null ? null : Math.round(p * 100),
        insufficientData: false,
        sources: retroDraftSources(evidence),
      },
    }
  }

  const meta = { source: 'draft-preview' as const, userId, predictionId: draft.id }
  const binary = draft.outcomeType === 'BINARY'
  const [articles, claim] = await Promise.all([
    buildSearchQuery(draft.claimText).then((q) => oracleSearch(q, DEFAULT_MAX_ARTICLES, undefined, meta)),
    binary ? claimMeta(draft) : {},
  ])
  if (!articles?.length) return { ok: false, error: 'No articles found for this question. Try again later.', status: 503 }

  const [summary, oracul] = await Promise.all([
    summarize(draft, articles),
    // One probability means nothing for a multiple-choice question.
    binary
      ? getOraculForecast(draft.claimText, {
          articles,
          ...claim,
          claimCreatedAt: draft.createdAt,
          resolutionRules: draft.resolutionRules,
          timeoutMs: ORACUL_TIMEOUT_MS,
        }, meta)
      : null,
  ])

  const forecast = oracul?.forecast ?? null
  const stances = new Map(forecast?.sources.map((s) => [s.url, s.stance]))
  return {
    ok: true,
    preview: {
      asOf: null,
      summary,
      probability: forecast ? stanceToPercent(forecast.mean) : null,
      insufficientData: oracul?.insufficientData ?? false,
      sources: usedFirst(articles.map((a) => ({
        url: a.url,
        title: a.title || null,
        outlet: a.source || null,
        publishedDate: a.publishedDate?.slice(0, 10) || null,
        stance: stances.get(a.url) ?? null,
      }))),
    },
  }
}
