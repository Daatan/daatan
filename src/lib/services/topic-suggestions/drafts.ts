import crypto from 'crypto'
import { prisma } from '@/lib/prisma'
import { createLogger } from '@/lib/logger'
import { slugify, generateUniqueSlug } from '@/lib/utils/slugify'
import { getOrCreateDaatanUser } from '@/lib/services/daatan-author'
import { embedAndStoreForecast } from '@/lib/services/embedding'
import { generateAndStoreHeadline } from '@/lib/llm/headline'
import { classifyAndStoreTemporal } from '@/lib/services/temporal-classifier'
import { scheduleCreationEstimate } from '@/lib/services/creation-estimate'
import { scheduleBornTrueCheck } from '@/lib/services/bornTrueCheck'
import { translatePredictionToAllLocales } from '@/lib/services/translation'
import { withRetry } from '@/lib/utils/retry'
import type { OpenForecast, TopicSuggestion } from './suggest'
import { DAY_MS } from '@/lib/time'

const log = createLogger('topic-drafts')

/**
 * `Prediction.source` of a forward question the daily topic run drafted (daatan#2308, plan
 * step 3). The approve route keys its topic branch on it, and the next runs read it back to
 * know what they already drafted.
 */
export const TOPIC_DRAFT_SOURCE = 'topic_suggestion'
/** How far back the run remembers its own drafts, in any status, rejected ones included. */
export const DRAFT_MEMORY_DAYS = 30
/** The newest drafts shown to the model next to the open forecasts. */
export const MAX_DRAFTS_SHOWN = 60
/**
 * A pending draft whose deadline is closer than this is voided by the next apply run. Below
 * the 7-day floor of a new question (MIN_HORIZON_DAYS), on purpose: at that floor a draft with
 * the nearest allowed deadline would be voided the morning after it was announced. At 3 it
 * stays in the queue for about five daily runs (Mark, 2026-11-30).
 */
export const EXPIRY_HORIZON_DAYS = 3
export const EXPIRED_DRAFT_NOTE = 'Topic draft expired before approval'

/**
 * The run's own recent drafts, as forecasts the model must not ask again. Without them a
 * pending or rejected draft is invisible to the next run: the open-forecast list comes from
 * evidence-pool matches, which a draft never has, and the near-copy backstop only catches
 * wording at 0.95 cosine or more.
 */
export async function loadRecentTopicDrafts(now: Date): Promise<OpenForecast[]> {
  return prisma.prediction.findMany({
    where: { source: TOPIC_DRAFT_SOURCE, createdAt: { gte: new Date(now.getTime() - DRAFT_MEMORY_DAYS * DAY_MS) } },
    select: { id: true, claimText: true, resolveByDatetime: true },
    orderBy: { createdAt: 'desc' },
    take: MAX_DRAFTS_SHOWN,
  })
}

export interface TopicDraft {
  id: string
  slug: string
  story: string
  claimText: string
  resolveByDatetime: string
}

export interface TopicDraftResult {
  drafts: TopicDraft[]
  errors: Array<{ claimText: string; error: string }>
}

/**
 * Save each suggestion as a private PENDING_APPROVAL forecast by the Daatan account (#2301).
 * Straight to the table, like the retro drafts: the create service's hooks (estimate,
 * classifier, born-true check, translation, IndexNow) belong to the moment an admin approves,
 * after any edit. Private until then, so a rejected draft (VOID) never shows on the site.
 * One failed write does not stop the others.
 */
export async function createTopicDrafts(suggestions: TopicSuggestion[]): Promise<TopicDraftResult> {
  const result: TopicDraftResult = { drafts: [], errors: [] }
  if (suggestions.length === 0) return result
  const author = await getOrCreateDaatanUser()

  for (const s of suggestions) {
    try {
      const baseSlug = slugify(s.claimText)
      const existingSlugs = await prisma.prediction
        .findMany({ where: { slug: { startsWith: baseSlug } }, select: { slug: true } })
        .then((rows) => rows.map((r) => r.slug).filter((x): x is string => x !== null))
      const p = await prisma.prediction.create({
        data: {
          authorId: author.id,
          claimText: s.claimText,
          slug: generateUniqueSlug(baseSlug, existingSlugs),
          outcomeType: 'BINARY',
          outcomePayload: { type: 'BINARY' },
          resolutionRules: s.resolutionRules,
          resolveByDatetime: new Date(s.resolveByDatetime),
          source: TOPIC_DRAFT_SOURCE,
          status: 'PENDING_APPROVAL',
          isPublic: false,
          shareToken: crypto.randomBytes(8).toString('hex'),
        },
        select: { id: true, slug: true },
      })
      // The vector is what the next run's near-copy backstop matches against.
      embedAndStoreForecast(p.id, s.claimText).catch((err) => log.warn({ err, predictionId: p.id }, 'topic draft embedding not stored'))
      result.drafts.push({ id: p.id, slug: p.slug ?? p.id, story: s.story, claimText: s.claimText, resolveByDatetime: s.resolveByDatetime })
    } catch (err) {
      log.error({ err, claimText: s.claimText }, 'topic draft not created')
      result.errors.push({ claimText: s.claimText, error: String((err as Error)?.message ?? err).slice(0, 200) })
    }
  }
  log.info({ created: result.drafts.length, errors: result.errors.length }, 'topic drafts')
  return result
}

export interface ExpiredTopicDraft {
  id: string
  claimText: string
  resolveByDatetime: Date
}

/** A pending draft whose deadline falls before this is voided by a run at `now`. */
export function expiryCutoff(now: Date): Date {
  return new Date(now.getTime() + EXPIRY_HORIZON_DAYS * DAY_MS)
}

/**
 * Void the pending drafts that nobody approved in time: the deadline has passed, or is under
 * EXPIRY_HORIZON_DAYS away. They stay private, like a rejected draft, and stay in the run's
 * memory (`loadRecentTopicDrafts` reads every status). The note tells an expired draft from a
 * rejected one. Each write is guarded on the status, so a draft approved in the meantime stays
 * live and is not reported.
 */
export async function expireStaleTopicDrafts(now: Date): Promise<ExpiredTopicDraft[]> {
  const stale = await prisma.prediction.findMany({
    where: { source: TOPIC_DRAFT_SOURCE, status: 'PENDING_APPROVAL', resolveByDatetime: { lt: expiryCutoff(now) } },
    select: { id: true, claimText: true, resolveByDatetime: true },
  })
  const expired: ExpiredTopicDraft[] = []
  for (const d of stale) {
    const { count } = await prisma.prediction.updateMany({
      where: { id: d.id, status: 'PENDING_APPROVAL' },
      data: { status: 'VOID', resolutionOutcome: 'void', resolvedAt: now, resolutionNote: EXPIRED_DRAFT_NOTE },
    })
    if (count === 1) expired.push(d)
  }
  if (expired.length > 0) log.info({ expired: expired.length }, 'topic drafts expired')
  return expired
}

/** A topic draft still in the queue. It goes live only through approve, never a status flip. */
export async function isPendingTopicDraft(predictionId: string): Promise<boolean> {
  const p = await prisma.prediction.findUnique({ where: { id: predictionId }, select: { status: true, source: true } })
  return p?.status === 'PENDING_APPROVAL' && p.source === TOPIC_DRAFT_SOURCE
}

/**
 * The approve route's topic branch, before the shared `approveForecast`: the draft goes public
 * as Daatan's forecast, and the approving admin is recorded as its real creator, so owner
 * notifications reach a person rather than the system account (#2301).
 */
export async function prepareTopicDraftApproval(predictionId: string, approverId: string): Promise<void> {
  await prisma.prediction.update({
    where: { id: predictionId },
    data: {
      isPublic: true,
      realCreator: { upsert: { create: { userId: approverId }, update: {} } },
    },
  })
}

/**
 * After `approveForecast`: what createForecast and the create route run at creation, on the
 * text as approved. The Oracul estimate needs the temporal classification first
 * (`runCreationEstimate` skips an unclassified row), so the two are chained, as in
 * createForecast. A claim edited before approval was re-embedded by the edit, which also
 * cleared its headline; an unedited draft has none yet. Left out on purpose: moderation and
 * English normalization (the model writes the claim in English from news reports, and an admin
 * read it before approving) and the deadline audit (the deadline is a validated end of day).
 */
export async function runTopicDraftFollowUps(predictionId: string): Promise<void> {
  const p = await prisma.prediction.findUnique({
    where: { id: predictionId },
    select: { id: true, claimText: true, resolveByDatetime: true, outcomeType: true, headline: true },
  })
  if (!p) return
  if (!p.headline) {
    generateAndStoreHeadline(p.id, p.claimText).catch((err) => log.error({ err, id: p.id }, 'headline failed'))
  }
  classifyAndStoreTemporal(p)
    .catch((err) => log.error({ err, id: p.id }, 'temporal classification failed'))
    .then(() => scheduleCreationEstimate(p.id))
  scheduleBornTrueCheck(p.id)
  withRetry(() => translatePredictionToAllLocales(p.id), { attempts: 3 }).catch((err) =>
    log.error({ err, id: p.id }, 'translation failed after all retries'),
  )
}
