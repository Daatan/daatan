import crypto from 'crypto'
import type { OutcomeType, PredictionStatus } from '@prisma/client'
import { Prisma } from '@prisma/client'
import { prisma, type TransactionClient } from '@/lib/prisma'
import { deadlineEndsAt } from '@/lib/utils/date'
import { findTextDateConflict, ForecastDateConflictError } from '@/lib/utils/text-date-conflict'
import { slugify, generateUniqueSlug } from '@/lib/utils/slugify'
import { tagConnectOrCreate } from '@/lib/services/tag'
import { stakeProbability } from '@/lib/forecast-math'
import { normalizeForecastTags, withIsraeliElectionsTag } from '@/lib/forecast-tags'
import { hashUrl } from '@/lib/utils/hash'
import { embedText, embedAndStoreForecast } from '@/lib/services/embedding'
import { generateAndStoreHeadline } from '@/lib/llm/headline'
import { withDisplayHeadlines } from '@/lib/services/headline-revisions'
import { classifyAndStoreTemporal } from '@/lib/services/temporal-classifier'
import { scheduleBornTrueCheck } from '@/lib/services/bornTrueCheck'
import { scheduleCreationEstimate } from '@/lib/services/creation-estimate'
import { createLogger } from '@/lib/logger'
import { auditResolveByDatetime, auditClaimDeadlineMismatch } from '@/lib/services/deadline-normalisation'
import { notifySearchEngines } from '@/lib/services/indexnow'
import { retroDraftSources } from '@/lib/services/draft-preview'
import { recordEstimate } from '@/lib/services/context'
import { draftFigures } from '@/lib/services/retro-generator/precision'
import { findForecastView } from '@/lib/services/forecast-view'
import { isPrivilegedVisitor, PUBLISHED_FORECAST_SQL, type VisitorContext } from '@/lib/forecast-visibility'
import {
  normalizeForecastToEnglish,
  reportTranslationVerification,
  translatePredictionToAllLocales,
  sourceHash,
  hasNonLatinScript,
  TRANSLATABLE_FIELDS,
  type NormalizedForecast,
} from '@/lib/services/translation'

const log = createLogger('forecast')

/**
 * True when `err` is a Prisma P2002 unique-constraint violation on `predictions.slug`. The
 * message is the one place every Prisma version names the constraint: the pg adapter no
 * longer fills `meta.target`. `unique-violation.integration.test.ts` checks the real error.
 */
function isSlugUniqueConstraintError(err: unknown): boolean {
  return err instanceof Error && 'code' in err && err.code === 'P2002'
    && /Unique constraint failed on the (?:constraint: `predictions_slug_key`|fields: \(`slug`\))/.test(err.message)
}

// Structural check (not `instanceof`): Prisma throws P2025 ("record required but
// not found") when delete/update targets a row that no longer exists.
function isRecordNotFoundError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'P2025'
}

const PREDICTION_AUTHOR_SELECT = {
  id: true,
  name: true,
  username: true,
  image: true,
  rs: true,
  eloRating: true,
  role: true,
} as const

const NEWS_ANCHOR_SELECT = {
  id: true,
  title: true,
  url: true,
  source: true,
  imageUrl: true,
} as const

export interface ListForecastsQuery {
  where: Record<string, unknown>
  orderBy: Record<string, 'asc' | 'desc'>
  page: number
  limit: number
  isCuSort: boolean
  sortOrder: 'asc' | 'desc'
  /** Resolves per-prediction userHasCommitted. Omit for SSR/unauthenticated fetches. */
  userId?: string
}

type CommitmentStats = {
  totalCuCommitted: number
  avgCuCommitted: number | null
  yesCu: number
  noCu: number
  optionCounts: Map<string, number>
  userHasCommitted: boolean
  /** The viewer's own commitment (daatan#2202): -100..100 confidence and picked option. */
  userCommitment: { cuCommitted: number; optionId: string | null } | null
}

const EMPTY_COMMITMENT_STATS: CommitmentStats = {
  totalCuCommitted: 0,
  avgCuCommitted: null,
  yesCu: 0,
  noCu: 0,
  optionCounts: new Map(),
  userHasCommitted: false,
  userCommitment: null,
}

// Aggregates commitment stats DB-side instead of fetching every commitment row
// per prediction (daatan#1203) — cost was scaling with total commitment volume
// on popular predictions rather than the page size. Split into 3 groupBy shapes
// because each answers a different question: (a) total/avg per prediction, (b)
// yes/no CU split (binaryChoice is derived from cuCommitted's sign on every
// write in commitment.ts, so summing per group and taking abs is exactly
// equivalent to the old per-row abs-then-sum), (c) per-option commitment count.
async function getCommitmentStats(
  predictionIds: string[],
  userId?: string,
): Promise<Map<string, CommitmentStats>> {
  const stats = new Map<string, CommitmentStats>()
  if (predictionIds.length === 0) return stats

  // Pre-seed every requested id so a row from any of the 4 queries below
  // always has an entry to update — a prediction can appear in userCommitted
  // (or, in principle, in only one of the other 2 groupBys) without also
  // appearing in `totals` if the queries ever disagree; don't rely on `totals`
  // being the sole source of map entries.
  for (const id of predictionIds) {
    stats.set(id, { ...EMPTY_COMMITMENT_STATS, optionCounts: new Map() })
  }

  const [totals, byChoice, byOption, userCommitted] = await Promise.all([
    prisma.commitment.groupBy({
      by: ['predictionId'],
      where: { predictionId: { in: predictionIds } },
      _sum: { cuCommitted: true },
      _avg: { cuCommitted: true },
    }),
    prisma.commitment.groupBy({
      by: ['predictionId', 'binaryChoice'],
      where: { predictionId: { in: predictionIds }, binaryChoice: { not: null } },
      _sum: { cuCommitted: true },
    }),
    prisma.commitment.groupBy({
      by: ['predictionId', 'optionId'],
      where: { predictionId: { in: predictionIds }, optionId: { not: null } },
      _count: { _all: true },
    }),
    userId
      ? prisma.commitment.findMany({
          where: { predictionId: { in: predictionIds }, userId },
          select: { predictionId: true, cuCommitted: true, optionId: true },
        })
      : Promise.resolve([]),
  ])

  for (const row of totals) {
    const entry = stats.get(row.predictionId)
    if (!entry) continue
    entry.totalCuCommitted = row._sum.cuCommitted ?? 0
    entry.avgCuCommitted = row._avg.cuCommitted ?? null
  }
  for (const row of byChoice) {
    const entry = stats.get(row.predictionId)
    if (!entry) continue
    const sum = row._sum.cuCommitted ?? 0
    if (row.binaryChoice === true) entry.yesCu = sum
    else if (row.binaryChoice === false) entry.noCu = Math.abs(sum)
  }
  for (const row of byOption) {
    if (!row.optionId) continue
    stats.get(row.predictionId)?.optionCounts.set(row.optionId, row._count._all)
  }
  for (const row of userCommitted) {
    const entry = stats.get(row.predictionId)
    if (!entry) continue
    entry.userHasCommitted = true
    entry.userCommitment = { cuCommitted: row.cuCommitted, optionId: row.optionId }
  }

  return stats
}

export async function listForecasts(query: ListForecastsQuery) {
  const [predictions, total] = await Promise.all([
    prisma.prediction.findMany({
      where: query.where,
      include: {
        author: { select: PREDICTION_AUTHOR_SELECT },
        newsAnchor: { select: NEWS_ANCHOR_SELECT },
        tags: { select: { name: true, slug: true } },
        options: { orderBy: { displayOrder: 'asc' } },
        _count: { select: { commitments: true } },
      },
      // Many forecasts share a deadline; without a unique tiebreaker a row can repeat on the next
      // page or be missed on both.
      orderBy: [query.orderBy, { id: 'desc' }],
      skip: query.isCuSort ? 0 : (query.page - 1) * query.limit,
      take: query.isCuSort ? 200 : query.limit,
    }),
    prisma.prediction.count({ where: query.where }),
  ])

  const [commitmentStats, shown] = await Promise.all([
    getCommitmentStats(predictions.map(p => p.id), query.userId),
    withDisplayHeadlines(predictions), // display-only revisions (headline-revisions.ts)
  ])

  return {
    predictions: shown.map(p => ({
      ...p,
      commitmentStats: commitmentStats.get(p.id) ?? EMPTY_COMMITMENT_STATS,
    })),
    total,
  }
}

/**
 * What the viewer forecast, for the card (daatan#2202): binary → their P(YES) in percent,
 * on the same (cuCommitted + 100) / 200 scale as the community figure beside it;
 * option-based → the picked option's text.
 */
export function toUserForecast(
  outcomeType: string,
  commitment: CommitmentStats['userCommitment'],
  options: { id: string; text: string }[] | undefined,
): { probability: number | null; optionText: string | null } | null {
  if (!commitment) return null
  if (outcomeType === 'BINARY') {
    return { probability: Math.round((commitment.cuCommitted + 100) / 2), optionText: null }
  }
  const option = options?.find((o) => o.id === commitment.optionId)
  return option ? { probability: null, optionText: option.text } : null
}

export function enrichPredictions(
  predictions: Awaited<ReturnType<typeof listForecasts>>['predictions'],
  query: Pick<ListForecastsQuery, 'page' | 'limit' | 'sortOrder' | 'isCuSort'>,
) {
  const enriched = predictions.map(({ commitmentStats, ...pred }) => {
    const { totalCuCommitted, avgCuCommitted, yesCu, noCu, optionCounts, userHasCommitted, userCommitment } = commitmentStats

    // communityProbability(commits) averages (cuCommitted+100)/200 per commit — a
    // linear transform, so plugging the DB-computed avg into the same formula is
    // exactly equivalent without re-fetching every row.
    const communityProb = pred.outcomeType === 'BINARY' && avgCuCommitted !== null
      ? Math.round(stakeProbability(avgCuCommitted) * 100)
      : null

    const options = pred.options?.map((opt) => ({
      ...opt,
      commitmentsCount: optionCounts.get(opt.id) ?? 0,
    })) ?? []

    return {
      ...pred,
      totalCuCommitted,
      userHasCommitted,
      userForecast: toUserForecast(pred.outcomeType, userCommitment, pred.options),
      yesCount: yesCu,
      noCount: noCu,
      communityProbability: communityProb,
      options,
    }
  })

  if (!query.isCuSort) return enriched

  return enriched
    .sort((a, b) =>
      query.sortOrder === 'asc'
        ? a.totalCuCommitted - b.totalCuCommitted
        : b.totalCuCommitted - a.totalCuCommitted,
    )
    .slice((query.page - 1) * query.limit, query.page * query.limit)
}

export async function upsertNewsAnchor(url: string, title?: string) {
  const urlHash = hashUrl(url)
  return prisma.newsAnchor.upsert({
    where: { urlHash },
    update: {},
    create: {
      url,
      urlHash,
      title: title || url,
      source: new URL(url).hostname.replace('www.', ''),
    },
  })
}

export async function verifyUserExists(userId: string) {
  return prisma.user.findUnique({
    where: { id: userId },
    select: { id: true },
  })
}

export interface CreateForecastInput {
  authorId: string
  /** The admin who created it when `authorId` is the Daatan account (#2301); admin-only. */
  realCreatorId?: string
  claimText: string
  detailsText?: string
  outcomeType: string
  outcomePayload?: Record<string, unknown>
  resolutionRules?: string
  resolveByDatetime: string
  isPublic?: boolean
  source?: string | null
  confidence?: number | null
  newsAnchorId?: string
  tags?: string[]
  /** When the forecast was created by importing an external market (PM/Kalshi), link it. */
  externalMarketId?: string
  /** daatan#1318: checkContent() threw instead of returning a verdict — flag for manual review. */
  moderationCheckFailed?: boolean
  /**
   * daatan#2195: English normalization already computed by the caller (the create
   * route runs it in parallel with moderation). Omitted → computed here.
   */
  normalized?: NormalizedForecast
}

export async function createForecast(input: CreateForecastInput) {
  const shareToken = crypto.randomBytes(8).toString('hex')

  // Canonicalize to English so the URL slug and the default UI are English. The
  // author's original-language text is preserved below as a translation. On a
  // pure-English input (or any failure) this is a no-op returning the original.
  const normalized = input.normalized ?? await normalizeForecastToEnglish({
    claimText: input.claimText,
    detailsText: input.detailsText,
    resolutionRules: input.resolutionRules,
  })
  const claimText = normalized.english.claimText
  const detailsText = normalized.english.detailsText ?? undefined
  const resolutionRules = normalized.english.resolutionRules ?? undefined
  const originalLanguage = normalized.isEnglish ? null : normalized.language

  // A claim that slugifies to nothing meaningful — digits only, or non-Latin
  // text that survived a failed canonicalization — would otherwise collide into
  // "2026-1"-style slugs. Fall back to a stable base when there's no letter.
  const rawSlug = slugify(claimText)
  const baseSlug = /[a-z]/.test(rawSlug) ? rawSlug : 'forecast'

  const existingSlugs = await prisma.prediction
    .findMany({
      where: { slug: { startsWith: baseSlug } },
      select: { slug: true },
    })
    .then(rows => rows.map(r => r.slug).filter((s): s is string => s !== null))

  let uniqueSlug = generateUniqueSlug(baseSlug, existingSlugs)
  const finalTags = withIsraeliElectionsTag(
    normalizeForecastTags(input.tags),
    claimText, detailsText, resolutionRules, input.claimText, input.detailsText,
  )
  const tagEntries = finalTags.length ? await tagConnectOrCreate(finalTags) : []
  let prediction: { id: string } | null = null
  let retries = 0

  while (retries < 3) {
    try {
      prediction = await prisma.prediction.create({
        data: {
          authorId: input.authorId,
          newsAnchorId: input.newsAnchorId,
          claimText,
          slug: uniqueSlug,
          detailsText,
          originalLanguage,
          outcomeType: input.outcomeType as OutcomeType,
          outcomePayload: (input.outcomePayload ?? {}) as object,
          resolutionRules,
          resolveByDatetime: new Date(input.resolveByDatetime),
          status: 'DRAFT',
          isPublic: input.isPublic ?? true,
          source: input.source ?? null,
          externalMarketId: input.externalMarketId,
          externalMarketLinkedAt: input.externalMarketId ? new Date() : undefined,
          externalMarketLinkMethod: input.externalMarketId ? 'imported' : undefined,
          moderationCheckFailed: input.moderationCheckFailed ?? false,
          shareToken,
          tags: tagEntries.length ? { connectOrCreate: tagEntries } : undefined,
          realCreator: input.realCreatorId ? { create: { userId: input.realCreatorId } } : undefined,
        },
        select: { id: true },
      })
      break
    } catch (err) {
      // Structural check (not `instanceof`): Prisma throws a real
      // PrismaClientKnownRequestError in prod, but callers/tests may surface a
      // plain error carrying the same { code, meta } shape.
      if (isSlugUniqueConstraintError(err)) {
        retries++
        uniqueSlug = `${baseSlug}-${crypto.randomBytes(3).toString('hex')}`
        continue
      }
      throw err
    }
  }

  if (!prediction) throw new Error('Failed to generate a unique URL slug after multiple attempts')

  auditResolveByDatetime('create', new Date(input.resolveByDatetime), { predictionId: prediction.id, authorId: input.authorId })

  // The creation draft goes through the estimate funnel like every other AI
  // number (retro docs/ORACLE_VARIABLES.md §6): it lands as an origin='creation'
  // snapshot instead of an unprovenanced bare confidence on the row. Bots bypass
  // createForecast entirely (bots/stake.ts) — known funnel gap, out of scope here.
  if (input.confidence != null) {
    await recordEstimate({
      predictionId: prediction.id,
      origin: 'creation',
      probability: input.confidence,
      externalReasoning: 'Initial estimate at forecast creation',
    })
  }

  // Preserve the author's original-language wording as a translation, so the
  // source-language UI shows exactly what they wrote and the background job never
  // re-translates English back into their language. Hashed to the English source
  // so the translation cache treats these rows as fresh.
  if (!normalized.isEnglish && normalized.language) {
    const lang = normalized.language
    const rows = TRANSLATABLE_FIELDS.flatMap((field) => {
      const original = normalized.original[field]
      const english = normalized.english[field]
      return original && english
        ? [{ predictionId: prediction!.id, fieldName: field, language: lang, translatedText: original, sourceHash: sourceHash(english) }]
        : []
    })
    if (rows.length) await prisma.predictionTranslation.createMany({ data: rows, skipDuplicates: true })
  }
  reportTranslationVerification({ id: prediction.id, slug: uniqueSlug, claimText }, normalized)

  // Fire-and-forget: store embedding for similar-forecast search (English claim)
  embedAndStoreForecast(prediction.id, claimText).catch((err) =>
    log.error({ err, id: prediction.id }, 'embed failed')
  )
  generateAndStoreHeadline(prediction.id, claimText).catch((err) =>
    log.error({ err, id: prediction.id }, 'headline failed')
  )

  // Fire-and-forget: classify temporal structure (deadline/direction/archetype)
  // for the requote cron. Bot-created forecasts bypass createForecast
  // (bots/stake.ts creates rows directly) — the cron's self-heal pass covers them.
  // Then ask the Oracul for a first real estimate (daatan#1777) — chained, not
  // parallel, because that run needs the classified direction/deadline/archetype.
  const predictionId = prediction.id
  classifyAndStoreTemporal({
    id: predictionId,
    claimText,
    resolveByDatetime: new Date(input.resolveByDatetime),
    outcomeType: input.outcomeType,
  })
    .catch((err) => log.error({ err, id: predictionId }, 'temporal classification failed'))
    .then(() => scheduleCreationEstimate(predictionId))

  // Fire-and-forget: re-run the born-true research leg right after creation
  // (daatan#1747) — catches a claim that was already true/false against
  // present-day reality before it ever went live (retro#776, the Chess.com
  // 500k-users incident). Off the interactive path; only ever posts a
  // Telegram review row, never blocks or mutates the forecast.
  scheduleBornTrueCheck(prediction.id)

  if (input.outcomeType === 'MULTIPLE_CHOICE') {
    const payload = input.outcomePayload as { options?: string[] } | undefined
    if (payload?.options?.length) {
      await prisma.predictionOption.createMany({
        data: payload.options.map((text, index) => ({
          predictionId: prediction!.id,
          text,
          displayOrder: index,
        })),
      })
    }
  }

  return prisma.prediction.findUnique({
    where: { id: prediction.id },
    include: {
      author: { select: { id: true, name: true, username: true, image: true } },
      newsAnchor: true,
      options: { orderBy: { displayOrder: 'asc' } },
    },
  })
}

// ── Similar forecasts ──────────────────────────────────────────────────────────

// Cosine similarity threshold: 1 - distance — the bar for the "Similar forecasts"
// (related) block on a forecast page. Was 0.75, which let shape-alike, topic-unrelated
// claims through the tag gate on a broad shared tag (daatan#2198: "Alice Huang will be
// convicted…" ↔ "Netanyahu will be pardoned…" = 0.770, shared tag Law). On prod
// (2026-11-15, 165 forecasts, tag-sharing pairs) 0.80–0.81 still held clear junk;
// 0.83–0.85 was mostly same-topic. At 0.85, 81/165 forecasts still show ≥1 related item.
export const RELATED_MIN_SCORE = 0.85

/**
 * Stricter bar for the create-time "is yours a duplicate?" warning (daatan#2083).
 * Short claims embed by shape ("X will reach $N by December 31, 2026"), so
 * different-topic claims of the same shape score ~0.80–0.85 against each other
 * (BTC $150k ↔ Brent $130 0.817, Netanyahu PM ↔ Modi PM 0.853). On the 156
 * active prod forecasts (2026-11-02) every pair at ≥ 0.87 shared a topic, and
 * true duplicates / rewordings sat at 0.93–0.99. A Hebrew draft of an existing
 * English claim scored 0.885, so the bar keeps some cross-lingual headroom.
 */
export const DUPLICATE_WARNING_MIN_SCORE = 0.87

export interface SimilarForecast {
  id: string
  slug: string | null
  claimText: string
  status: string
  resolveByDatetime: Date
  author: { name: string | null; username: string | null }
  score: number
}

interface SimilarRow {
  id: string
  slug: string | null
  claimText: string
  status: string
  resolveByDatetime: Date
  authorName: string | null
  authorUsername: string | null
  score: number
  tagNames: string[] | null
}

export async function findSimilarForecasts({
  claimText,
  tags,
  excludeId,
  limit = 3,
  minScore = RELATED_MIN_SCORE,
  visibleTo,
}: {
  claimText: string
  tags: string[]
  excludeId?: string
  limit?: number
  /** Minimum cosine similarity; defaults to the related-list bar (`RELATED_MIN_SCORE`). */
  minScore?: number
  /** Only forecasts this visitor may view (`forecast-visibility.ts`); omitted = no visibility filter. */
  visibleTo?: VisitorContext
}): Promise<SimilarForecast[]> {
  const embedding = await embedText(claimText)

  if (!embedding) return []
  if (!embedding.every(Number.isFinite)) return []

  // vectorStr contains only finite floats (digits, commas, brackets, minus) — safe to inline
  const vectorStr = `[${embedding.join(',')}]`
  const fetchLimit = limit * 5 // fetch extra to allow tag-boosted re-sorting

  // Tag gate: short-sentence claim embeddings cluster by structure ("<person> will
  // <do X> by <date>") far more than by topic, so cosine alone surfaces topically
  // unrelated matches (e.g. a Messi forecast's nearest neighbour being a Putin one).
  // When the source forecast has tags, require candidates to share at least one — the
  // topical signal cosine lacks. When it has none (e.g. the create-time duplicate
  // warning before tags are picked), fall back to pure cosine.
  const lowerTags = tags.map(t => t.toLowerCase())
  const tagGate = lowerTags.length
    ? Prisma.sql`
        AND EXISTS (
          SELECT 1
          FROM "_PredictionToTag" pt2
          JOIN tags t2 ON t2.id = pt2."B"
          WHERE pt2."A" = p.id AND lower(t2.name) = ANY(${lowerTags})
        )`
    : Prisma.empty

  const visibilityGate = !visibleTo || isPrivilegedVisitor(visibleTo)
    ? Prisma.empty
    : visibleTo.userId
      ? Prisma.sql`
        AND (p."authorId" = ${visibleTo.userId} OR (${PUBLISHED_FORECAST_SQL}))`
      : Prisma.sql`
        AND ${PUBLISHED_FORECAST_SQL}`

  const rows = await prisma.$queryRaw<SimilarRow[]>(
    Prisma.sql`
      SELECT
        p.id,
        p.slug,
        p."claimText",
        p.status,
        p."resolveByDatetime",
        u.name AS "authorName",
        u.username AS "authorUsername",
        (1 - (p.embedding <=> ${Prisma.raw(`'${vectorStr}'::vector`)}))::float AS score,
        array_agg(t.name) FILTER (WHERE t.name IS NOT NULL) AS "tagNames"
      FROM predictions p
      JOIN users u ON u.id = p."authorId"
      LEFT JOIN "_PredictionToTag" pt ON pt."A" = p.id
      LEFT JOIN tags t ON t.id = pt."B"
      WHERE p.status IN ('ACTIVE', 'PENDING_APPROVAL')
        AND p.embedding IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM retro_simulations r WHERE r.prediction_id = p.id)
        AND p.id != ${excludeId ?? ''}${tagGate}${visibilityGate}
      GROUP BY p.id, u.name, u.username, p.embedding
      HAVING (1 - (p.embedding <=> ${Prisma.raw(`'${vectorStr}'::vector`)})) >= ${minScore}
      ORDER BY p.embedding <=> ${Prisma.raw(`'${vectorStr}'::vector`)}
      LIMIT ${fetchLimit}
    `
  )

  const tagSet = new Set(tags.map(t => t.toLowerCase()))

  return rows
    .map(r => ({
      id: r.id,
      slug: r.slug,
      claimText: r.claimText,
      status: r.status,
      resolveByDatetime: r.resolveByDatetime,
      author: { name: r.authorName, username: r.authorUsername },
      score: r.score,
      sharedTags: (r.tagNames ?? []).filter(n => tagSet.has(n.toLowerCase())).length,
    }))
    .sort((a, b) => b.score - a.score || b.sharedTags - a.sharedTags)
    .slice(0, limit)
    .map(({ sharedTags: _, ...rest }) => rest)
}

// ── Single forecast ───────────────────────────────────────────────────────────

/**
 * Resolve a (possibly stale) slug to the forecast's current canonical slug via
 * the slug-alias table. Returns null when the slug isn't a known alias, or when
 * the forecast no longer has a slug. Used by the page routes to 308-redirect an
 * old URL (e.g. a non-English slug fixed during canonicalization) to the new one.
 */
export async function getCanonicalSlugForAlias(slug: string): Promise<string | null> {
  const alias = await prisma.predictionSlugAlias.findUnique({
    where: { slug },
    select: { prediction: { select: { slug: true } } },
  })
  return alias?.prediction.slug ?? null
}

/** Outcome of canonicalizing one existing forecast (see canonicalizeForecastToEnglish). */
export type CanonicalizeResult = 'canonicalized' | 'english' | 'failed' | 'skipped'

/**
 * Backfill one existing forecast to the English-canonical model (idempotent).
 * `skipped` when already processed (original_language set) or missing; `english`
 * when the source is detected as English (just marks it); `failed` when detection
 * failed (left untouched for a later retry); `canonicalized` when translated:
 * English becomes canonical, the old slug is kept as an alias, the new English
 * slug is set, original_language is recorded, the author's original text is seeded
 * as a same-language translation, the English claim is re-embedded, and the other
 * locales are filled.
 */
export async function canonicalizeForecastToEnglish(predictionId: string): Promise<CanonicalizeResult> {
  const p = await prisma.prediction.findUnique({
    where: { id: predictionId },
    select: { id: true, slug: true, claimText: true, detailsText: true, resolutionRules: true, originalLanguage: true, isPublic: true },
  })
  if (!p || p.originalLanguage !== null) return 'skipped'

  const norm = await normalizeForecastToEnglish({
    claimText: p.claimText,
    detailsText: p.detailsText,
    resolutionRules: p.resolutionRules,
  })
  if (norm.language === null) return 'failed'
  if (norm.isEnglish) {
    await prisma.prediction.update({ where: { id: p.id }, data: { originalLanguage: 'en' } })
    return 'english'
  }

  const lang = norm.language
  const rawSlug = slugify(norm.english.claimText)
  const base = /[a-z]/.test(rawSlug) ? rawSlug : 'forecast'
  const taken = await prisma.prediction.findMany({
    where: { slug: { startsWith: base }, NOT: { id: p.id } },
    select: { slug: true },
  })
  const takenSet = new Set(taken.map(t => t.slug).filter((s): s is string => s !== null))
  let newSlug = base
  let n = 1
  while (takenSet.has(newSlug)) newSlug = `${base}-${n++}`

  const seedRows = TRANSLATABLE_FIELDS.flatMap((field) => {
    const original = norm.original[field]
    const english = norm.english[field]
    return original && english
      ? [{ predictionId: p.id, fieldName: field, language: lang, translatedText: original, sourceHash: sourceHash(english) }]
      : []
  })

  await prisma.$transaction(async (tx) => {
    if (p.slug && p.slug !== newSlug) {
      await tx.predictionSlugAlias.upsert({
        where: { slug: p.slug },
        create: { slug: p.slug, predictionId: p.id },
        update: { predictionId: p.id },
      })
    }
    await tx.prediction.update({
      where: { id: p.id },
      data: {
        claimText: norm.english.claimText,
        detailsText: norm.english.detailsText,
        resolutionRules: norm.english.resolutionRules,
        headline: null,
        slug: newSlug,
        originalLanguage: lang,
      },
    })
    for (const row of seedRows) {
      await tx.predictionTranslation.upsert({
        where: { predictionId_fieldName_language: { predictionId: row.predictionId, fieldName: row.fieldName, language: row.language } },
        create: row,
        update: { translatedText: row.translatedText, sourceHash: row.sourceHash },
      })
    }
  })

  reportTranslationVerification({ id: p.id, slug: newSlug, claimText: norm.english.claimText }, norm)

  await embedAndStoreForecast(p.id, norm.english.claimText).catch((err) =>
    log.error({ err, id: p.id }, 'embed failed during canonicalization'),
  )
  await generateAndStoreHeadline(p.id, norm.english.claimText).catch((err) =>
    log.error({ err, id: p.id }, 'headline failed during canonicalization'),
  )
  await translatePredictionToAllLocales(p.id).catch((err) =>
    log.error({ err, id: p.id }, 'locale fill failed during canonicalization'),
  )
  // Re-slug changed the canonical URL (old slug now only 308-redirects), so the
  // engines must be told about the new one — otherwise it stays undiscovered.
  if (p.isPublic) notifySearchEngines(newSlug)
  return 'canonicalized'
}

/** The forecast detail row; the query lives in `forecast-view.ts`, shared with the forecast pages. */
export async function getForecastById(idOrSlug: string) {
  return findForecastView(idOrSlug)
}

export async function getPredictionOwnershipInfo(id: string) {
  return prisma.prediction.findUnique({
    where: { id },
    select: { authorId: true, status: true, lockedAt: true },
  })
}

export async function getPredictionBasicInfo(id: string) {
  return prisma.prediction.findUnique({
    where: { id },
    select: { id: true, claimText: true, authorId: true, slug: true, isPublic: true, status: true },
  })
}

export async function getPredictionWithTags(id: string) {
  return prisma.prediction.findUnique({
    where: { id },
    select: { claimText: true, isPublic: true, status: true, authorId: true, tags: { select: { name: true } } },
  })
}

export async function getUserCommitment(predictionId: string, userId: string) {
  return prisma.commitment.findFirst({
    where: { predictionId, userId },
    select: {
      id: true,
      cuCommitted: true,
      binaryChoice: true,
      optionId: true,
      createdAt: true,
      rsChange: true,
      brierScore: true,
      option: { select: { id: true, text: true } },
    },
  })
}

export interface UpdateForecastData {
  claimText?: string
  detailsText?: string | null
  resolutionRules?: string | null
  resolveByDatetime?: string
  isPublic?: boolean
  options?: string[]
}

/** Thrown when an original-language edit can't derive its English canonical because
 *  translation is down — the route maps this to 503 so the author retries (their text
 *  stays in the form). We never store untranslated text as the English canonical. */
export class ForecastTranslationUnavailableError extends Error {
  constructor() {
    super('Translation service unavailable; could not derive English canonical')
    this.name = 'ForecastTranslationUnavailableError'
  }
}

const UPDATE_INCLUDE = {
  author: { select: { id: true, name: true, username: true, image: true } },
  newsAnchor: true,
  options: { orderBy: { displayOrder: 'asc' as const } },
}

/**
 * daatan#2262: a new Resolve By that hasn't ended reopens a PENDING forecast. Only
 * transitionExpiredPredictions moves ACTIVE→PENDING, keyed off resolveByDatetime, so an
 * extended deadline used to leave staking closed and the forecast stuck in Awaiting
 * Resolution. Same rule as unresolvePrediction. A retro simulation never goes live (#2217).
 *
 * Only a forecast whose stored deadline had ended is reopened. One that is PENDING before
 * its deadline was closed for stakes by an admin (daatan#2534), and the edit form sends the
 * deadline with every save, so without this any edit would reopen staking.
 */
async function reopensOnNewDeadline(
  id: string,
  existing: { status: PredictionStatus; resolveByDatetime: Date } | null,
  resolveByDatetime: string | undefined,
  now = new Date(),
): Promise<boolean> {
  if (existing?.status !== 'PENDING' || !resolveByDatetime) return false
  if (deadlineEndsAt(existing.resolveByDatetime) > now) return false
  if (deadlineEndsAt(new Date(resolveByDatetime)) <= now) return false
  const retro = await prisma.retroSimulation.findUnique({ where: { predictionId: id }, select: { predictionId: true } })
  return !retro
}

/** Guarded on PENDING, so a resolution that landed after updateForecast read the status is kept. */
async function reopenPending(tx: TransactionClient, id: string) {
  await tx.prediction.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'ACTIVE' } })
}

type TextField = (typeof TRANSLATABLE_FIELDS)[number]
type StoredText = Record<TextField, string | null>

const sameText = (a: string | null | undefined, b: string | null | undefined) => (a ?? '').trim() === (b ?? '').trim()

/**
 * The text fields a PATCH really changes. The edit form sends every field on every save,
 * so a field equal to the stored English, or to the author's current original, is not an
 * edit: re-translating it would rewrite the English and every translation row (daatan#2473).
 */
function changedTextFields(
  data: UpdateForecastData,
  english: StoredText,
  original: Partial<Record<TextField, string>> = {},
): TextField[] {
  return TRANSLATABLE_FIELDS.filter((f) => {
    const submitted = data[f]
    if (submitted === undefined) return false
    return !sameText(submitted, english[f]) && !(original[f] !== undefined && sameText(submitted, original[f]))
  })
}

/** The translation rows an edit invalidates: the changed fields', and on a claim change the
 *  headline's too, since the headline is regenerated from the new claim. */
const rowsToDrop = (changed: TextField[]): string[] =>
  changed.includes('claimText') ? [...changed, 'headline', 'displayHeadline'] : changed

async function replaceOptions(tx: TransactionClient, id: string, options: string[] | undefined) {
  if (!options) return
  await tx.predictionOption.deleteMany({ where: { predictionId: id } })
  await tx.predictionOption.createMany({
    data: options.map((text, index) => ({ predictionId: id, text, displayOrder: index })),
  })
}

/** Rebuild what describes the old claim. Both embedding backfills select on `embedding IS
 *  NULL`, so a vector left describing the old wording is never revisited (#1368). */
async function refreshForNewClaim(id: string, claimText: string) {
  await embedAndStoreForecast(id, claimText).catch((err) => log.error({ err, id }, 'embed failed after a claim edit'))
  generateAndStoreHeadline(id, claimText).catch((err) => log.error({ err, id }, 'headline failed after a claim edit'))
}

/**
 * When the claim went to the translator only as context, its fresh translation is thrown
 * away, so a check finding that quotes only that translation is not about the saved text.
 */
function withoutContextFindings(norm: NormalizedForecast): NormalizedForecast {
  const v = norm.verification
  if (!v) return norm
  const inSaved = (quote: string) =>
    [norm.english.detailsText, norm.english.resolutionRules].some((t) => (t ?? '').includes(quote))
  const problems = v.problems.filter((p) => inSaved(p.english) || !norm.english.claimText.includes(p.english))
  if (problems.length === v.problems.length) return norm
  const status = v.status === 'mismatch' && problems.length === 0 ? 'ok' : v.status
  return { ...norm, verification: { ...v, status, problems } }
}

const UNRESOLVED_STATUSES = ['DRAFT', 'ACTIVE', 'PENDING', 'PENDING_APPROVAL']

/** daatan#2734: refuse an edit of the claim, the rules or the date that leaves them naming
 *  different deadlines. An edit of anything else passes, so an old conflict blocks nothing. */
function assertDatesAgree(
  existing: { status: string; resolveByDatetime: Date } | null,
  before: StoredText,
  after: Partial<StoredText>,
  newResolveBy?: string | Date | null,
) {
  if (!existing || !UNRESOLVED_STATUSES.includes(existing.status)) return
  const resolveByDatetime = newResolveBy ? new Date(newResolveBy) : existing.resolveByDatetime
  // The form sends the date back without its seconds, so compare days.
  const day = (d: Date) => d.toISOString().slice(0, 10)
  const dateMoved = !!newResolveBy && day(resolveByDatetime) !== day(existing.resolveByDatetime)
  if (!dateMoved && after.claimText === undefined && after.resolutionRules === undefined) return
  const conflict = findTextDateConflict({
    claimText: after.claimText !== undefined ? after.claimText : before.claimText,
    resolutionRules: after.resolutionRules !== undefined ? after.resolutionRules : before.resolutionRules,
    resolveByDatetime,
  })
  if (conflict) throw new ForecastDateConflictError(conflict, resolveByDatetime)
}

/** Direct write: the submitted text IS the canonical (an English-authored forecast, or an
 *  edit that changes no text). Only the changed fields' translations are dropped. */
async function directUpdateForecast(id: string, data: UpdateForecastData, english: StoredText, reopen = false) {
  const changed = changedTextFields(data, english)
  const claimChanged = changed.includes('claimText')

  const result = await prisma.$transaction(async (tx) => {
    await replaceOptions(tx, id, data.options)
    if (changed.length) {
      await tx.predictionTranslation.deleteMany({ where: { predictionId: id, fieldName: { in: rowsToDrop(changed) } } })
    }
    if (reopen) await reopenPending(tx, id)

    return tx.prediction.update({
      where: { id },
      data: {
        claimText: claimChanged ? data.claimText : undefined,
        // The old headline describes the old claim; clear it until the new one lands.
        headline: claimChanged ? null : undefined,
        detailsText: changed.includes('detailsText') ? data.detailsText : undefined,
        resolutionRules: changed.includes('resolutionRules') ? data.resolutionRules : undefined,
        resolveByDatetime: data.resolveByDatetime ? new Date(data.resolveByDatetime) : undefined,
        isPublic: data.isPublic,
      },
      include: UPDATE_INCLUDE,
    })
  })

  if (claimChanged && data.claimText) await refreshForNewClaim(id, data.claimText)
  return result
}

/**
 * An edit of a non-English forecast, whose form shows the author's original text. Per
 * changed field (daatan#2473):
 * - original-script text: translated to English, and the original row re-seeded with it;
 * - Latin text: the new English as written, and the field's original row dropped;
 * - empty: the field is cleared.
 * Unchanged fields keep their English and every translation row, and a field missing from
 * the payload is never cleared. Slug and `originalLanguage` stay as they are.
 */
async function saveOriginalLanguageEdit(
  id: string,
  lang: string,
  data: UpdateForecastData,
  english: StoredText,
  reopen = false,
  existing: Parameters<typeof assertDatesAgree>[0] = null,
) {
  const rows = await prisma.predictionTranslation.findMany({
    where: { predictionId: id, language: lang, fieldName: { in: [...TRANSLATABLE_FIELDS] } },
    select: { fieldName: true, translatedText: true, sourceHash: true },
  })
  // Only a row made from the current English is the author's text as it stands.
  const original: Partial<Record<TextField, string>> = {}
  for (const r of rows) {
    const f = r.fieldName as TextField
    const en = english[f]
    if (en && r.sourceHash === sourceHash(en)) original[f] = r.translatedText
  }

  const changed = changedTextFields(data, english, original)
  if (changed.length === 0) {
    assertDatesAgree(existing, english, {}, data.resolveByDatetime)
    return directUpdateForecast(
      id,
      { ...data, claimText: undefined, detailsText: undefined, resolutionRules: undefined },
      english,
      reopen,
    )
  }

  const submitted = (f: TextField) => (data[f] ?? '').trim()
  const toTranslate = changed.filter((f) => submitted(f) && hasNonLatinScript(submitted(f)))
  const newEnglish: Partial<StoredText> = {}
  for (const f of changed) if (!toTranslate.includes(f)) newEnglish[f] = submitted(f) || null

  let norm: NormalizedForecast | undefined
  let claimIsContext = false
  const seeded: TextField[] = []
  if (toTranslate.length) {
    // The translator's claimText slot is required. An unchanged claim goes along as context,
    // but only the author's own: next to an English claim the detector can answer "en" and
    // hand the original back untranslated. Without one, a changed field takes the slot.
    const slot: TextField = toTranslate.includes('claimText') || original.claimText ? 'claimText' : toTranslate[0]
    claimIsContext = !toTranslate.includes('claimText') && slot === 'claimText'
    const input = (f: TextField) => (toTranslate.includes(f) && f !== slot ? submitted(f) : null)
    norm = await normalizeForecastToEnglish({
      claimText: claimIsContext ? (original.claimText as string) : submitted(slot),
      detailsText: input('detailsText'),
      resolutionRules: input('resolutionRules'),
    })
    if (norm.language === null) throw new ForecastTranslationUnavailableError()
    for (const f of toTranslate) {
      const out = f === slot ? norm.english.claimText : norm.english[f]
      if (norm.isEnglish) {
        // The detector read the text as English: kept as written, with no original to keep.
        newEnglish[f] = submitted(f)
      } else {
        // The parser falls back to the input for a field the answer left out.
        if (!out || out === submitted(f)) throw new ForecastTranslationUnavailableError()
        newEnglish[f] = out
        seeded.push(f)
      }
    }
  }

  assertDatesAgree(existing, english, newEnglish, data.resolveByDatetime)

  const claimChanged = changed.includes('claimText')
  const result = await prisma.$transaction(async (tx) => {
    await replaceOptions(tx, id, data.options)
    await tx.predictionTranslation.deleteMany({ where: { predictionId: id, fieldName: { in: rowsToDrop(changed) } } })
    if (seeded.length) {
      await tx.predictionTranslation.createMany({
        data: seeded.map((f) => ({
          predictionId: id,
          fieldName: f,
          language: lang,
          translatedText: submitted(f),
          sourceHash: sourceHash(newEnglish[f] as string),
        })),
        skipDuplicates: true,
      })
    }
    if (reopen) await reopenPending(tx, id)
    return tx.prediction.update({
      where: { id },
      data: {
        claimText: claimChanged ? (newEnglish.claimText as string) : undefined,
        headline: claimChanged ? null : undefined,
        detailsText: changed.includes('detailsText') ? newEnglish.detailsText : undefined,
        resolutionRules: changed.includes('resolutionRules') ? newEnglish.resolutionRules : undefined,
        resolveByDatetime: data.resolveByDatetime ? new Date(data.resolveByDatetime) : undefined,
        isPublic: data.isPublic,
      },
      include: UPDATE_INCLUDE,
    })
  })

  if (norm && !norm.isEnglish) {
    const claimText = newEnglish.claimText ?? result.claimText
    reportTranslationVerification({ id, slug: result.slug, claimText }, claimIsContext ? withoutContextFindings(norm) : norm)
  }
  if (claimChanged && newEnglish.claimText) await refreshForNewClaim(id, newEnglish.claimText)
  return result
}

export async function updateForecast(id: string, data: UpdateForecastData) {
  const existing = await prisma.prediction.findUnique({
    where: { id },
    select: {
      originalLanguage: true,
      claimText: true,
      detailsText: true,
      resolutionRules: true,
      resolveByDatetime: true,
      status: true,
    },
  })
  if (data.resolveByDatetime) auditResolveByDatetime('update', new Date(data.resolveByDatetime), { predictionId: id })
  const reopen = await reopensOnNewDeadline(id, existing, data.resolveByDatetime)
  if (reopen) log.info({ predictionId: id, resolveByDatetime: data.resolveByDatetime }, 'deadline extended: PENDING forecast reopened')

  // Either field can change independently in a PATCH — use the effective (post-edit)
  // value for whichever side isn't in this payload, so editing just one side of an
  // already-consistent pair still catches a freshly introduced mismatch (daatan#1546).
  if (existing && (data.claimText !== undefined || data.resolveByDatetime !== undefined)) {
    const effectiveClaimText = data.claimText ?? existing.claimText
    const effectiveResolveBy = data.resolveByDatetime ? new Date(data.resolveByDatetime) : existing.resolveByDatetime
    auditClaimDeadlineMismatch(effectiveClaimText, effectiveResolveBy, { predictionId: id })
  }

  const english: StoredText = {
    claimText: existing?.claimText ?? null,
    detailsText: existing?.detailsText ?? null,
    resolutionRules: existing?.resolutionRules ?? null,
  }
  // A non-English forecast's form holds the author's original text, not the English
  // canonical; any text field in the payload goes through the original-language path.
  if (
    existing?.originalLanguage &&
    existing.originalLanguage !== 'en' &&
    TRANSLATABLE_FIELDS.some((f) => data[f] !== undefined)
  ) {
    return saveOriginalLanguageEdit(id, existing.originalLanguage, data, english, reopen, existing)
  }

  const changed = changedTextFields(data, english)
  assertDatesAgree(
    existing,
    english,
    {
      claimText: changed.includes('claimText') ? data.claimText : undefined,
      resolutionRules: changed.includes('resolutionRules') ? data.resolutionRules : undefined,
    },
    data.resolveByDatetime,
  )

  return directUpdateForecast(id, data, english, reopen)
}

/**
 * Delete a prediction. Idempotent: if the record is already gone (e.g. a
 * double-click or concurrent delete), returns null instead of throwing, so the
 * route can answer 404 rather than surfacing a 500.
 */
export async function deleteForecast(id: string) {
  try {
    return await prisma.prediction.delete({ where: { id } })
  } catch (err) {
    if (isRecordNotFoundError(err)) return null
    throw err
  }
}

export async function publishForecast(id: string) {
  const now = new Date()
  const result = await prisma.prediction.update({
    where: { id },
    data: { status: 'ACTIVE', publishedAt: now },
    include: {
      author: { select: { id: true, name: true, username: true, image: true } },
      newsAnchor: true,
      options: { orderBy: { displayOrder: 'asc' } },
    },
  })
  if (result.isPublic) notifySearchEngines(result.slug ?? result.id)
  // A forecast published after its classifier finished is only picked up here (daatan#1777).
  scheduleCreationEstimate(result.id)
  return result
}

export async function approveForecast(predictionId: string) {
  const now = new Date()
  const result = await prisma.prediction.update({
    where: { id: predictionId },
    data: {
      status: 'ACTIVE',
      publishedAt: now,
      // A draft that was voided and then put back in the queue still carries that void
      // (`updateForecastStatus` changes the status only). A live forecast must not.
      resolutionOutcome: null,
      resolvedAt: null,
      resolutionNote: null,
      evidenceLinks: Prisma.DbNull,
    },
    include: {
      author: { select: { id: true, name: true, username: true, image: true, isBot: true } },
      options: { orderBy: { displayOrder: 'asc' } },
    },
  })
  if (result.isPublic) notifySearchEngines(result.slug ?? result.id)
  // A forecast published after its classifier finished is only picked up here (daatan#1777).
  scheduleCreationEstimate(result.id)
  return result
}

export interface RejectForecastOptions {
  keywords: string[]
  description: string
  rejectorId: string
  authorId: string
}

export async function rejectForecast(predictionId: string, opts: RejectForecastOptions) {
  const now = new Date()
  const updated = await prisma.prediction.update({
    where: { id: predictionId },
    data: {
      status: 'VOID',
      resolutionOutcome: 'void',
      resolvedAt: now,
      resolutionNote: 'Rejected during approval workflow',
    },
    include: { author: { select: { id: true, name: true, username: true } } },
  })

  const botConfig = await prisma.botConfig.findUnique({ where: { userId: opts.authorId } })
  if (botConfig) {
    await prisma.botRejectedTopic.create({
      data: {
        botId: botConfig.id,
        keywords: opts.keywords,
        description: opts.description,
        rejectedById: opts.rejectorId,
      },
    })
  }

  return updated
}

export async function updateForecastStatus(id: string, status: string) {
  return prisma.prediction.update({
    where: { id },
    data: { status: status as 'DRAFT' | 'ACTIVE' | 'PENDING' | 'PENDING_APPROVAL' | 'RESOLVED_CORRECT' | 'RESOLVED_WRONG' | 'VOID' | 'UNRESOLVABLE' },
  })
}

// ── Admin queries ─────────────────────────────────────────────────────────────

export interface AdminForecastsQuery {
  search?: string
  page: number
  limit: number
}

export async function listAdminForecasts({ search, page, limit }: AdminForecastsQuery) {
  const where: Record<string, unknown> = {}
  if (search) {
    where.OR = [
      { claimText: { contains: search, mode: 'insensitive' } },
      { author: { name: { contains: search, mode: 'insensitive' } } },
      { author: { email: { contains: search, mode: 'insensitive' } } },
    ]
  }

  const [predictions, total] = await Promise.all([
    prisma.prediction.findMany({
      where,
      include: {
        author: { select: { name: true, email: true } },
        _count: { select: { commitments: true, comments: true } },
      },
      skip: (page - 1) * limit,
      take: limit,
      orderBy: { createdAt: 'desc' },
    }),
    prisma.prediction.count({ where }),
  ])

  return { predictions, total, pages: Math.ceil(total / limit) }
}

export async function listPendingApprovals({ page, limit }: { page: number; limit: number }) {
  const where = { status: 'PENDING_APPROVAL' as const }
  const [predictions, total] = await Promise.all([
    prisma.prediction.findMany({
      where,
      include: {
        author: { select: { id: true, name: true, username: true, email: true, image: true, isBot: true } },
        _count: { select: { commitments: true, comments: true } },
        retroSimulation: {
          select: {
            asOf: true, cutoffAt: true, outcome: true,
            eventText: true, eventDate: true, eventUrl: true, oraculProbability: true, articlesUsed: true, evidence: true,
          },
        },
      },
      skip: (page - 1) * limit,
      take: limit,
      // Drafts saved in the same batch can share createdAt; without the id a page boundary could skip one.
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    }),
    prisma.prediction.count({ where }),
  ])

  // The frozen evidence is large, so it stays on the server: the page gets the figures and the article list.
  const listed = predictions.map(({ retroSimulation, ...p }) => {
    if (!retroSimulation) return { ...p, retroSimulation: null }
    const { evidence, ...retro } = retroSimulation
    return { ...p, retroSimulation: { ...retro, figures: draftFigures(p.claimText, { eventDate: retro.eventDate, evidence }), sources: retroDraftSources(evidence) } }
  })
  return { predictions: listed, total, pages: Math.ceil(total / limit) }
}

/** Fetch a prediction with its options — for the research route. */
export async function getForecastForResearch(id: string) {
  return prisma.prediction.findUnique({
    where: { id },
    include: { options: true },
  })
}

/** Find predictions that are missing resolution rules — for the backfill-rules admin route. */
export async function findPredictionsWithoutRules() {
  return prisma.prediction.findMany({
    where: { resolutionRules: null },
    select: { id: true, claimText: true, detailsText: true, outcomeType: true },
    orderBy: { createdAt: 'asc' },
  })
}

/** Set resolution rules on a single prediction — for the backfill-rules admin route. */
export async function updateForecastResolutionRules(id: string, rules: string) {
  return prisma.prediction.update({
    where: { id },
    data: { resolutionRules: rules },
  })
}
