/**
 * Finish a news-indexer push whose articles were stored in the evidence pool but never
 * reached a published number, because the write after the pool write failed (daatan#2710).
 *
 * Nothing is extracted again: the number comes from the stored pool, through the same
 * aggregate and the same writer as the first attempt. `republishForecasts` is not reused
 * because its origin may not latch a settlement, which a push may.
 */
import { Prisma, type ClaimArchetype, type ClaimDirection, type EvidencePoolArticle } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { createLogger } from '@/lib/logger'
import { hashUrl } from '@/lib/utils/hash'
import {
  releasePublishingMarks,
  takePublishingMarks,
  USABLE_POOL_ROW_WHERE,
  type ClaimOutcome,
} from '@/lib/services/evidence-pool'
import { resolvePooledEstimate, type ResolvedPoolEstimate } from '@/lib/services/pooled-estimate'
import { saveNewsIndexerMatch, type PublishedEstimate } from '@/lib/services/context'
import { stanceStdToPercent, stanceToPercent } from '@/lib/services/oracle-snapshot'

const log = createLogger('publish-stored-articles')

/** There is no `/forecast` run here, so anything but a pool outcome is never written. */
const NO_SINGLE_RUN = { mean: 0, std: 0, ciLow: 0, ciHigh: 0, settled: false, articlesUsed: 0 }

export interface StoredPushForecast {
  id: string
  claimText: string
  claimDirection: ClaimDirection | null
  claimDeadline: Date | null
  createdAt: Date
  claimArchetype: ClaimArchetype | null
}

export type StoredPushResult =
  /** Nothing is waiting to be published: answer the push as a duplicate. */
  | { kind: 'nothing' }
  /** Someone else is publishing, or the aggregate is unavailable: worth a later retry. */
  | { kind: 'busy' }
  | {
      kind: 'published'
      rows: EvidencePoolArticle[]
      estimate: ResolvedPoolEstimate
      /** Null on an abstention, as on the ordinary push path. */
      probability: number | null
      ciLow: number | null
      ciHigh: number | null
      contextSnapshotId: string
      published: PublishedEstimate | null
    }

/**
 * The rows the newest published pool snapshot does not include. A row counts as included
 * when that snapshot lists its URL with the same stance, or is an abstention written after
 * the row was added. `sourcesSummary` is read instead of `oracleSnapshot`: it is the narrow
 * copy the database keeps of the same list.
 */
async function unpublishedRows(predictionId: string, rows: EvidencePoolArticle[]): Promise<EvidencePoolArticle[]> {
  const latest = await prisma.contextSnapshot.findFirst({
    where: { predictionId, kind: { not: 'clock' }, oracleSnapshot: { not: Prisma.DbNull } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { sourcesSummary: true, insufficientData: true, createdAt: true },
  })
  if (!latest) return rows
  const listed = Array.isArray(latest.sourcesSummary)
    ? (latest.sourcesSummary as { url?: unknown; stance?: unknown }[])
    : []
  const stanceByHash = new Map(
    listed.flatMap((s) => (typeof s.url === 'string' ? [[hashUrl(s.url), s.stance] as const] : [])),
  )
  return rows.filter((row) =>
    latest.insufficientData ? latest.createdAt < row.addedAt : stanceByHash.get(row.urlHash) !== row.stance,
  )
}

/**
 * Publish the number for a push whose every article was refused by the claim step. Costs two
 * reads and nothing else when the articles are already in the published number.
 */
export async function publishStoredArticles(
  forecast: StoredPushForecast,
  outcomes: ClaimOutcome[],
  matchSources: Prisma.InputJsonValue,
): Promise<StoredPushResult> {
  // An article still being extracted elsewhere will be published by that request.
  const pendingIds = outcomes.flatMap((o) => (o.result === 'skip_pending' ? [o.articleId] : []))
  if (pendingIds.includes(null)) return { kind: 'nothing' }
  if (
    pendingIds.length > 0 &&
    (await prisma.evidencePoolArticle.count({ where: { id: { in: pendingIds as string[] }, status: 'PENDING' } })) > 0
  ) {
    return { kind: 'nothing' }
  }

  // Stale and undated refusals are excluded from this list on purpose: they stay refused.
  const completeIds = outcomes.flatMap((o) => (o.result === 'skip_complete' && o.articleId ? [o.articleId] : []))
  if (completeIds.length === 0) return { kind: 'nothing' }
  const stored = await prisma.evidencePoolArticle.findMany({
    where: { id: { in: completeIds }, predictionId: forecast.id, ...USABLE_POOL_ROW_WHERE },
  })
  if (stored.length === 0) return { kind: 'nothing' }
  const candidates = await unpublishedRows(forecast.id, stored)
  if (candidates.length === 0) return { kind: 'nothing' }

  const ids = candidates.map((r) => r.id)
  if ((await takePublishingMarks(ids)) === 0) return { kind: 'busy' }
  try {
    // Again under the mark: another retry may have published between the read and the mark.
    const rows = await unpublishedRows(forecast.id, candidates)
    if (rows.length === 0) return { kind: 'nothing' }

    const estimate = await resolvePooledEstimate(
      forecast.id,
      NO_SINGLE_RUN,
      [],
      forecast.claimDirection,
      forecast.claimDeadline,
      new Map(),
      forecast.createdAt,
      forecast.claimArchetype,
      forecast.claimText,
    )
    if (estimate.estimateSource !== 'pool' && !estimate.insufficientData) return { kind: 'busy' }

    const abstained = estimate.insufficientData
    const probability = abstained ? null : stanceToPercent(estimate.mean)
    const ciLow = abstained ? null : stanceToPercent(estimate.ciLow)
    const ciHigh = abstained ? null : stanceToPercent(estimate.ciHigh)
    const { contextSnapshotId, published } = await saveNewsIndexerMatch({
      predictionId: forecast.id,
      sources: matchSources,
      externalProbability: probability,
      ciLow,
      ciHigh,
      ...(abstained
        ? {
            insufficientData: true,
            insufficientReason: estimate.reason,
            poolSize: estimate.poolSize,
            oracleSnapshot: { sources: [], insufficient: true, reason: estimate.reason },
          }
        : {
            oracleSnapshot: {
              mean: probability,
              std: stanceStdToPercent(estimate.std),
              ciLow,
              ciHigh,
              articlesUsed: estimate.articlesUsed,
              settled: estimate.settled,
              sources: estimate.snapshotSources,
            },
            settled: estimate.settled,
            evidenceMass: estimate.evidenceMass,
            nEff: estimate.nEff,
            ageAdjustedMass: estimate.ageAdjustedMass,
            meanEvidenceAgeDays: estimate.meanEvidenceAgeDays,
            weakPin: estimate.weakPin,
          }),
    })
    log.info(
      { predictionId: forecast.id, articles: rows.length, probability, contextSnapshotId },
      'event=news_indexer_publish_finished',
    )
    return {
      kind: 'published',
      rows,
      estimate,
      probability,
      ciLow,
      ciHigh,
      contextSnapshotId,
      published: published ?? null,
    }
  } finally {
    await releasePublishingMarks(ids)
  }
}
