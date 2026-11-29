import { cache } from 'react'
import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'

/*
 * The forecast detail row (daatan#2387). The forecast pages, their generateMetadata and
 * GET /api/forecasts/[id] all read it through here. ForecastDetailClient refetches the API
 * on mount and after every action and replaces the server-rendered forecast with the
 * response, so one query keeps the first paint and every later state in the same shape.
 * Two loaders drifted before: "ELO NaN" when the API omitted `author.eloRating`, and the
 * market line wiped after first paint when it omitted `externalMarket`.
 *
 * Visibility stays with each caller (`isForecastViewableByVisitor`): the page, its metadata
 * and the API each get the viewer their own way.
 */
export const FORECAST_VIEW_INCLUDE = {
  author: { select: { id: true, name: true, username: true, image: true, rs: true, eloRating: true, role: true, isBot: true } },
  newsAnchor: true,
  tags: { select: { id: true, name: true, slug: true } },
  options: { orderBy: { displayOrder: 'asc' } },
  // `select`, not `include` — Commitment carries a dozen scoring-only scalars
  // (rsSnapshot, probability, brierScore, peerScore, aiScore, eloChange, the
  // AI-panel FK, ...) that `include` would otherwise pull for every commitment
  // on every page load. Nothing on the detail page reads them. Keep this list in
  // sync with actual readers: ProbabilityChart.tsx (createdAt/cuCommitted/
  // binaryChoice/option.id), ForecastDetailClient.tsx (option.id for the MC
  // distribution, user.id for the author-already-voted check) and
  // CommitmentsHistory.tsx (id as React key, cuCommitted, binaryChoice, rsChange,
  // full user for the voter row, option.text for the MC direction label).
  commitments: {
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      createdAt: true,
      cuCommitted: true,
      binaryChoice: true,
      rsChange: true,
      user: { select: { id: true, name: true, username: true, image: true } },
      option: { select: { id: true, text: true } },
    },
  },
  // `embedding` is deliberately excluded.
  externalMarket: {
    select: {
      provider: true,
      slug: true,
      url: true,
      question: true,
      outcomes: true,
      resolved: true,
      endDate: true,
      snapshots: {
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true, probability: true },
      },
    },
  },
  _count: { select: { commitments: true } },
} satisfies Prisma.PredictionInclude

/** The forecast by id or slug, with every relation the detail page and API serve. */
export function findForecastView(idOrSlug: string) {
  return prisma.prediction.findFirst({
    where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
    include: FORECAST_VIEW_INCLUDE,
  })
}

/** `findForecastView`, deduped per request: a page and its generateMetadata share one query. */
export const loadForecastView = cache(findForecastView)

export type ForecastView = NonNullable<Awaited<ReturnType<typeof findForecastView>>>
