import { NextRequest, NextResponse } from 'next/server'
import { auth } from '@/auth'
import { prisma } from '@/lib/prisma'
import { createPredictionSchema, listPredictionsQuerySchema } from '@/lib/validations/prediction'
import { apiError, handleRouteError } from '@/lib/api-error'
import { withAuth } from '@/lib/api-middleware'
import { checkContent } from '@/lib/services/moderation'
import { translatePredictionToAllLocales, normalizeForecastToEnglish } from '@/lib/services/translation'
import { checkRateLimit, rateLimitResponse } from '@/lib/rate-limit'
import { listForecasts, enrichPredictions, upsertNewsAnchor, verifyUserExists, createForecast } from '@/lib/services/forecast'
import { findFuzzyMatches, type FuzzyMatches } from '@/lib/services/fuzzy-search'
import { rankSearchMatches } from '@/lib/services/search-rank'
import { createLogger } from '@/lib/logger'
import { toError } from '@/lib/utils/error'
import { withRetry } from '@/lib/utils/retry'
import { findClaimTextDeadlineMismatch } from '@/lib/utils/extractDatesFromText'
import { findTextDateConflict, textDateConflictMessage } from '@/lib/utils/text-date-conflict'
import { formatDisplayDate } from '@/lib/utils/date'
import { tagSlug } from '@/lib/utils/tag-slug'
import { getOrCreateDaatanUser } from '@/lib/services/daatan-author'
import { isPrivilegedVisitor, visibleForecastWhere } from '@/lib/forecast-visibility'
import { takeLlmBudget, budgetCallerForUser } from '@/lib/llm-budget'

const log = createLogger('api-forecasts')

const SEARCH_CANDIDATE_CAP = 2000

const CLOSING_SOON_DAYS = 7
const CLOSING_SOON_MIN = 6

/**
 * Deadlines that count as "closing soon": the next 7 days, stretched when needed to reach the
 * 6 nearest forecasts matching `where`. Deadlines cluster at month and year ends, so a fixed
 * window was empty most of the time. It runs to the end of the 6th forecast's UTC day, so
 * forecasts due on the same day are never split.
 */
async function closingSoonWindow(where: Record<string, unknown>): Promise<{ gte: Date; lte?: Date }> {
  const gte = new Date()
  const [nth] = await prisma.prediction.findMany({
    where: { ...where, resolveByDatetime: { gte } },
    orderBy: { resolveByDatetime: 'asc' },
    skip: CLOSING_SOON_MIN - 1,
    take: 1,
    select: { resolveByDatetime: true },
  })
  if (!nth) return { gte } // fewer than 6 left: show them all
  const weekEnd = new Date(gte.getTime() + CLOSING_SOON_DAYS * 24 * 60 * 60_000)
  const nthDayEnd = new Date(nth.resolveByDatetime)
  nthDayEnd.setUTCHours(23, 59, 59, 999)
  return { gte, lte: nthDayEnd > weekEnd ? nthDayEnd : weekEnd }
}

// GET /api/predictions - List predictions (public, with optional session for user context)
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url)
    let session = null
    try {
      session = await auth()
    } catch {
      // Treat as unauthenticated if session retrieval fails
    }
    const visitor = { userId: session?.user?.id, role: session?.user?.role }
    const isAdminOrApprover = isPrivilegedVisitor(visitor)

    const queryData = {
      status: searchParams.get('status') || undefined,
      authorId: searchParams.get('authorId') || undefined,
      tags: searchParams.get('tags') || undefined,
      q: searchParams.get('q') || undefined,
      page: searchParams.get('page') || 1,
      limit: searchParams.get('limit') || 20,
      sortBy: searchParams.get('sortBy') || 'newest',
      sortOrder: searchParams.get('sortOrder') || 'desc',
    }
    const result = listPredictionsQuerySchema.safeParse(queryData)
    if (!result.success) return handleRouteError(result.error)
    const query = result.data

    const resolvedOnly = searchParams.get('resolvedOnly') === 'true'
    const closingSoon = searchParams.get('closingSoon') === 'true'

    const where: Record<string, unknown> = {}
    // Sub-filters that must combine with AND but can't each own top-level `where.OR`
    // (the "Awaiting Resolution" status clause and the free-text search clause both
    // need their own OR — collected here and joined via where.AND at the end).
    const andConditions: Record<string, unknown>[] = []

    if (resolvedOnly) {
      where.status = { in: ['RESOLVED_CORRECT', 'RESOLVED_WRONG', 'VOID', 'UNRESOLVABLE'] }
    } else if (query.status) {
      if (['DRAFT', 'PENDING_APPROVAL'].includes(query.status) && !isAdminOrApprover) {
        where.status = 'ACTIVE'
      } else if (query.status === 'PENDING') {
        // "Awaiting Resolution": deadline-passed forecasts (real PENDING) plus
        // still-ACTIVE forecasts the AI is confident about (>=90% or <=10%) —
        // see awaitingAiResolution in context.ts. Kept as a separate ACTIVE
        // forecast (not reusing PENDING for it) so staking stays open and the
        // news-indexer keeps re-evaluating it, letting the flag clear itself.
        andConditions.push({
          OR: [
            { status: 'PENDING' },
            { status: 'ACTIVE', awaitingAiResolution: true },
          ],
        })
      } else {
        where.status = query.status
      }
    }

    if (query.authorId) where.authorId = query.authorId

    if (query.tags) {
      const tagNames = query.tags.split(',').map(t => t.trim()).filter(Boolean)
      if (tagNames.length > 0) {
        // By slug, so the "Politics" topic also finds a tag stored as "politics" (daatan#2330).
        where.tags = { some: { slug: { in: tagNames.map(tagSlug) } } }
      }
    }

    let fuzzy: FuzzyMatches | null = null
    if (query.q) {
      // Search demand is otherwise unobservable (daatan#1878): the query text is the only
      // thing recorded — no user id, no IP — and it is capped so a pasted blob can't flood logs.
      log.info({ event: 'forecast_search', q: query.q.slice(0, 100), qLen: query.q.length }, 'forecast search')
      fuzzy = await findFuzzyMatches(query.q)
      andConditions.push({
        OR: [
          { claimText: { contains: query.q, mode: 'insensitive' } },
          { tags: { some: { name: { contains: query.q, mode: 'insensitive' } } } },
          // claimText is canonical English; a Hebrew/Russian/Esperanto query can
          // only match the translated claim (#1804).
          { translations: { some: { fieldName: 'claimText', translatedText: { contains: query.q, mode: 'insensitive' } } } },
          ...(fuzzy.predictionIds.length > 0 ? [{ id: { in: fuzzy.predictionIds } }] : []),
          ...(fuzzy.tagNames.length > 0 ? [{ tags: { some: { name: { in: fuzzy.tagNames } } } }] : []),
        ],
      })
    }

    const visibility = visibleForecastWhere(visitor)
    if (visibility) andConditions.push(visibility)

    if (andConditions.length > 0) where.AND = andConditions

    if (!query.authorId && !query.status && !resolvedOnly) {
      where.status = { notIn: ['DRAFT', 'PENDING_APPROVAL'] }
    }

    if (query.authorId) {
      const isOwnProfile = session?.user?.id === query.authorId
      const isAdmin = session?.user?.role === 'ADMIN'
      if (!isOwnProfile && !isAdmin) {
        where.isPublic = true
        // Someone else's drafts are not public even when flagged isPublic (#2301).
        if (!query.status && !resolvedOnly) where.status = { notIn: ['DRAFT', 'PENDING_APPROVAL'] }
      }
    } else {
      where.isPublic = true
    }

    if (closingSoon && query.status === 'ACTIVE') {
      where.resolveByDatetime = await closingSoonWindow(where)
    }

    const isCuSort = query.sortBy === 'cu'
    const orderBy: Record<string, 'asc' | 'desc'> = closingSoon || query.sortBy === 'deadline'
      ? { resolveByDatetime: query.sortOrder as 'asc' | 'desc' }
      : query.sortBy === 'updated'
        ? { updatedAt: query.sortOrder as 'asc' | 'desc' }
        : { createdAt: query.sortOrder as 'asc' | 'desc' }

    // A search with no explicit sort is ordered by relevance (daatan#1878): rank the whole
    // match set (bounded by public forecasts), then load only the requested page.
    if (query.q && fuzzy && !searchParams.get('sortBy') && !closingSoon) {
      const candidates = await prisma.prediction.findMany({
        where,
        select: {
          id: true, claimText: true, createdAt: true,
          tags: { select: { name: true } },
          translations: { where: { fieldName: 'claimText' }, select: { translatedText: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: SEARCH_CANDIDATE_CAP,
      })
      const ranked = rankSearchMatches(query.q, candidates, fuzzy.predictionIds)
      const pageIds = ranked.slice((query.page - 1) * query.limit, query.page * query.limit)
      const { predictions } = await listForecasts({
        where: { id: { in: pageIds } }, orderBy, page: 1, limit: query.limit,
        isCuSort: false, sortOrder: query.sortOrder as 'asc' | 'desc',
        userId: session?.user?.id,
      })
      const pos = new Map(pageIds.map((id, i) => [id, i]))
      predictions.sort((a, b) => (pos.get(a.id) ?? 0) - (pos.get(b.id) ?? 0))
      return NextResponse.json({
        predictions: enrichPredictions(predictions, {
          page: 1, limit: query.limit, sortOrder: query.sortOrder as 'asc' | 'desc', isCuSort: false,
        }),
        pagination: {
          page: query.page,
          limit: query.limit,
          total: ranked.length,
          totalPages: Math.ceil(ranked.length / query.limit),
        },
      })
    }

    const { predictions, total } = await listForecasts({
      where, orderBy, page: query.page, limit: query.limit,
      isCuSort, sortOrder: query.sortOrder as 'asc' | 'desc',
      userId: session?.user?.id,
    })

    const finalPredictions = enrichPredictions(predictions, {
      page: query.page, limit: query.limit,
      sortOrder: query.sortOrder as 'asc' | 'desc', isCuSort,
    })

    return NextResponse.json({
      predictions: finalPredictions,
      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.ceil(total / query.limit),
      },
    })
  } catch (error) {
    return handleRouteError(error, 'Failed to fetch predictions')
  }
}

// POST /api/predictions - Create a new prediction (draft)
export const POST = withAuth(async (request, user) => {
  // Each create triggers an LLM moderation call plus a background
  // translatePredictionToAllLocales sweep (one LLM call per locale) — throttle per
  // user like the app's other AI-cost routes.
  const rl = checkRateLimit(`forecasts-create:${user.id}`, 20, 60 * 60_000)
  if (!rl.allowed) return rateLimitResponse(rl.resetAt)

  const body = await request.json()
  const data = createPredictionSchema.parse(body)
  if (data.asDaatan && user.role !== 'ADMIN') {
    return apiError('Only admins can publish as Daatan', 403)
  }

  const userExists = await verifyUserExists(user.id)
  if (!userExists) {
    return apiError('User not found. Please sign out and sign back in.', 403)
  }

  const resolveByDatetime = new Date(data.resolveByDatetime)
  if (resolveByDatetime <= new Date()) {
    return apiError('Resolution date must be in the future', 400)
  }

  // Catches #1363/the Somaliland pair at creation time: block when the claim
  // text names an explicit date and it disagrees with the stored deadline.
  // Skips silently when the claim has no explicit date phrase (or an
  // ambiguous one like "end of summer") — see extractDatesFromText.ts.
  const claimDeadlineMismatch = findClaimTextDeadlineMismatch(data.claimText, resolveByDatetime)
  if (claimDeadlineMismatch) {
    return apiError(
      `Claim text says ${formatDisplayDate(claimDeadlineMismatch)} but the resolution deadline is set to ` +
      `${formatDisplayDate(resolveByDatetime)} — fix the claim text or the deadline so they agree`,
      400,
    )
  }

  // daatan#2734: the rules decide the outcome, so a deadline they name must be this one too.
  const rulesConflict = findTextDateConflict({ resolutionRules: data.resolutionRules, resolveByDatetime })
  if (rulesConflict) return apiError(textDateConflictMessage(rulesConflict, resolveByDatetime), 400)

  const budget = takeLlmBudget('forecast-create', budgetCallerForUser(user))
  if (!budget.allowed) return budget.response

  // daatan#2195: moderation and English normalization are independent LLM calls
  // (~4 s and ~7 s on a Hebrew claim). Run them together instead of back to back;
  // on a moderation reject the normalization result is simply discarded.
  const [moderationResult, normalized] = await Promise.all([
    checkContent(`${data.claimText}\n\n${data.detailsText || ''}`, 'forecast'),
    normalizeForecastToEnglish({
      claimText: data.claimText,
      detailsText: data.detailsText,
      resolutionRules: data.resolutionRules,
    }),
  ])
  if (moderationResult.isOffensive) {
    const cleanReason = moderationResult.reason.replace('OFFENSIVE_INPUT:', '').trim()
    return apiError(`Moderation: ${cleanReason}`, 400)
  }

  // Text in another language can only be checked in its English version.
  if (!normalized.isEnglish) {
    const conflict = findTextDateConflict({ ...normalized.english, resolveByDatetime })
    if (conflict) return apiError(textDateConflictMessage(conflict, resolveByDatetime), 400)
  }

  let newsAnchorId = data.newsAnchorId
  if (!newsAnchorId && data.newsAnchorUrl) {
    const anchor = await upsertNewsAnchor(data.newsAnchorUrl, data.newsAnchorTitle)
    newsAnchorId = anchor.id
  }

  let outcomePayload: Record<string, unknown> = data.outcomePayload ?? {}
  if (data.outcomeType === 'BINARY' && Object.keys(outcomePayload).length === 0) {
    outcomePayload = { type: 'BINARY' }
  }

  try {
    // As Daatan (#2301): Daatan is the public author, the admin is kept as the real creator.
    const prediction = await createForecast({
      authorId: data.asDaatan ? (await getOrCreateDaatanUser()).id : user.id,
      realCreatorId: data.asDaatan ? user.id : undefined,
      claimText: data.claimText,
      detailsText: data.detailsText,
      outcomeType: data.outcomeType,
      outcomePayload,
      resolutionRules: data.resolutionRules,
      resolveByDatetime: data.resolveByDatetime,
      isPublic: data.isPublic,
      source: data.source,
      confidence: data.confidence,
      newsAnchorId,
      tags: data.tags,
      externalMarketId: data.externalMarketId,
      moderationCheckFailed: moderationResult.checkFailed,
      normalized,
    })

    withRetry(() => translatePredictionToAllLocales(prediction!.id), {
      attempts: 3,
      onError: (err, attempt, attemptsLeft) =>
        log.warn({ err, predictionId: prediction!.id, attempt, attemptsLeft }, 'Background translation failed, retrying'),
    }).catch(err =>
      log.error({ err, predictionId: prediction!.id }, 'Background translation failed after all retries'),
    )

    return NextResponse.json(prediction, { status: 201 })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unexpected error'
    if (msg.includes('unique URL slug')) return apiError(msg, 500)
    throw err
  }
})
