import type { MetadataRoute } from 'next'
import { unstable_cache } from 'next/cache'
import { connection } from 'next/server'
import { prisma } from '@/lib/prisma'
import { env } from '@/env'
import { getAppUrl } from '@/lib/branding'
import { MIN_INDEXABLE_TAG_FORECASTS, VISIBLE_TAG_PREDICTION_WHERE } from '@/lib/services/tag'
import { publishedForecastWhere } from '@/lib/forecast-visibility'
import { RETRO_PATHS } from './retroanalysis/links'
import { getBoardOutlets } from '@/lib/services/leaderboard-cached'

// Don't prerender at build time — DATABASE_URL is a placeholder during the
// Docker image build and Prisma can't reach it. Regenerate on demand instead.

// A tag page lists only active public forecasts and is noindexed when it has none, so a tag
// whose forecasts are all resolved/pending must not be submitted (daatan#2028).
export const SITEMAP_TAG_WHERE = { predictions: { some: VISIBLE_TAG_PREDICTION_WHERE } }

// Same threshold as the tag page's noindex (daatan#2379): a tag listed here must be indexable.
// Prisma can't filter on a relation count in `where`, so this runs on the fetched `_count`.
export function isSitemapTag(t: { _count: { predictions: number } }): boolean {
  return t._count.predictions >= MIN_INDEXABLE_TAG_FORECASTS
}

// Cache the DB queries for 1h so crawler hits don't hammer the DB.
// The route itself stays dynamic (avoids the build-time prerender problem
// that broke v1.10.76); only the data layer is cached.
const fetchSitemapData = unstable_cache(
  async () => {
    const [predictions, translatedPredictionIds, users, tags] = await Promise.all([
      prisma.prediction.findMany({
        where: {
          isPublic: true,
          status: { in: ['ACTIVE', 'PENDING', 'RESOLVED_CORRECT', 'RESOLVED_WRONG'] },
        },
        select: {
          id: true,
          slug: true,
          status: true,
          updatedAt: true,
          resolvedAt: true,
          detailsText: true,
          _count: { select: { commitments: true } },
        },
      }),
      prisma.predictionTranslation.findMany({
        where: { language: { in: ['he', 'ru'] } },
        select: { predictionId: true, language: true },
        distinct: ['predictionId', 'language'],
      }),
      prisma.user.findMany({
        where: {
          isPublic: true,
          username: { not: null },
          OR: [
            { predictions: { some: publishedForecastWhere() } },
            { commitments: { some: { prediction: publishedForecastWhere() } } },
          ],
        },
        select: { username: true, updatedAt: true },
      }),
      prisma.tag.findMany({
        where: SITEMAP_TAG_WHERE,
        select: {
          slug: true,
          _count: { select: { predictions: { where: VISIBLE_TAG_PREDICTION_WHERE } } },
          predictions: {
            where: VISIBLE_TAG_PREDICTION_WHERE,
            orderBy: { updatedAt: 'desc' },
            take: 1,
            select: { updatedAt: true },
          },
        },
      }),
    ])
    return { predictions, translatedPredictionIds, users, tags }
  },
  ['sitemap-data'],
  { revalidate: 3600, tags: ['sitemap'] },
)

// Submitting a bare, untouched forecast (no stakes, no context beyond the
// claim line) wastes crawl budget on thin content and drags down the whole
// domain's "Crawled - currently not indexed" rate (see docs/SEO.md). A
// resolved forecast is exempt — resolution is itself a content event
// (outcome, resolvedAt) regardless of how quiet the forecast was.
const MIN_DETAILS_TEXT_LENGTH = 40
const RESOLVED_STATUSES = ['RESOLVED_CORRECT', 'RESOLVED_WRONG']

export function isSitemapEligible(p: {
  status: string
  detailsText: string | null
  _count: { commitments: number }
}): boolean {
  return (
    RESOLVED_STATUSES.includes(p.status) ||
    p._count.commitments > 0 ||
    (p.detailsText?.trim().length ?? 0) >= MIN_DETAILS_TEXT_LENGTH
  )
}

// Resolution is the last real content change to a resolved forecast (outcome
// + settled state) — using it instead of the generic @updatedAt field gives
// Google an accurate, one-time freshness signal to re-crawl, instead of a
// timestamp that stops moving once nothing else touches the row.
export function sitemapLastModified(p: {
  status: string
  updatedAt: Date
  resolvedAt: Date | null
}): Date {
  return RESOLVED_STATUSES.includes(p.status) && p.resolvedAt ? p.resolvedAt : p.updatedAt
}

const BASE_URL = getAppUrl()

// Locales actively submitted to Google (eo intentionally excluded — low-value traffic)
const SITEMAP_LOCALES = ['he', 'ru'] as const

const RETRO_LAST_MODIFIED = new Date('2026-11-19')

/** Build hreflang alternates for a path that has he/ru locale versions. */
function localizedAlternates(path: string) {
  return {
    'x-default': `${BASE_URL}${path}`,
    en: `${BASE_URL}${path}`,
    he: `${BASE_URL}/he${path}`,
    ru: `${BASE_URL}/ru${path}`,
  }
}

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  await connection()
  // APP_ENV, not NEXT_PUBLIC_ENV: staging and production run the same
  // promoted Docker image (build-time vars are frozen to whichever env built
  // it), so this must read the runtime-set instance var instead — see src/env.ts.
  const isProd = env.APP_ENV === 'production'

  // If not production, return empty sitemap to avoid indexing staging
  if (!isProd) {
    return []
  }

  // 1. Static routes (English)
  // Routes tagged with localized:true have /he and /ru counterparts in the sitemap.
  const staticRouteDefs = [
    // The root serves home-v5 in place for first-time visitors and crawlers (src/lib/first-visit.ts);
    // home-v5 canonicalizes to the root (daatan#2057), so the root ('' = no trailing slash) is listed.
    { route: '', lastModified: new Date('2026-10-13'), frequency: 'weekly'  as const, priority: 1.0, localized: true  },
    { route: '/forecasts',lastModified: new Date(),              frequency: 'daily'   as const, priority: 0.8, localized: true  },
    { route: '/about',    lastModified: new Date('2026-03-26'), frequency: 'monthly' as const, priority: 0.8, localized: true  },
    { route: '/methodology', lastModified: new Date('2026-07-05'), frequency: 'monthly' as const, priority: 0.6, localized: true  },
    { route: '/leaderboard', lastModified: new Date(),           frequency: 'daily'   as const, priority: 0.8, localized: false },
    { route: '/leaderboard/sources', lastModified: new Date(),   frequency: 'daily'   as const, priority: 0.7, localized: false },
    { route: '/activity', lastModified: new Date(),              frequency: 'daily'   as const, priority: 0.8, localized: false },
    { route: '/tags',     lastModified: new Date(),              frequency: 'daily'   as const, priority: 0.6, localized: true  },
    // "Who foresaw X?" hub (daatan#2217); its event pages are noindex and stay out of the sitemap.
    { route: '/who-foresaw', lastModified: new Date(),           frequency: 'weekly'  as const, priority: 0.6, localized: false },
    // Legal pages render English under /he and /ru and canonical to the EN page until they are
    // translated (legal review, #1934), so no locale entries or hreflang (daatan#2057).
    { route: '/privacy',     lastModified: new Date('2026-03-26'), frequency: 'monthly' as const, priority: 0.3, localized: false },
    { route: '/terms',       lastModified: new Date('2026-03-26'), frequency: 'monthly' as const, priority: 0.3, localized: false },
    { route: '/disclaimer',  lastModified: new Date('2026-06-12'), frequency: 'monthly' as const, priority: 0.3, localized: false },
    { route: '/accessibility', lastModified: new Date('2026-07-06'), frequency: 'monthly' as const, priority: 0.3, localized: false },
    { route: '/contact',     lastModified: new Date('2026-08-08'), frequency: 'monthly' as const, priority: 0.3, localized: false },
    // Retro case studies, crawlable since robots.txt stopped disallowing them (daatan#2249).
    ...RETRO_PATHS.map((route) => ({ route, lastModified: RETRO_LAST_MODIFIED, frequency: 'monthly' as const, priority: 0.5, localized: true })),
  ]

  const staticRoutes: MetadataRoute.Sitemap = staticRouteDefs.map(({ route, lastModified, frequency, priority, localized }) => ({
    url: `${BASE_URL}${route}`,
    lastModified,
    changeFrequency: frequency,
    priority,
    ...(localized ? { alternates: { languages: localizedAlternates(route) } } : {}),
  }))

  // 2. Locale static routes (he + ru only — eo excluded)
  const localeStaticRoutes: MetadataRoute.Sitemap = SITEMAP_LOCALES.flatMap((locale) => [
    {
      url: `${BASE_URL}/${locale}`,
      lastModified: new Date('2026-10-13'),
      changeFrequency: 'weekly' as const,
      priority: 0.8,
      alternates: { languages: localizedAlternates('') },
    },
    {
      url: `${BASE_URL}/${locale}/forecasts`,
      lastModified: new Date(),
      changeFrequency: 'daily' as const,
      priority: 0.7,
      alternates: { languages: localizedAlternates('/forecasts') },
    },
    {
      url: `${BASE_URL}/${locale}/about`,
      lastModified: new Date('2026-03-26'),
      changeFrequency: 'monthly' as const,
      priority: 0.8,
      alternates: { languages: localizedAlternates('/about') },
    },
    {
      url: `${BASE_URL}/${locale}/methodology`,
      lastModified: new Date('2026-07-05'),
      changeFrequency: 'monthly' as const,
      priority: 0.6,
      alternates: { languages: localizedAlternates('/methodology') },
    },
    {
      url: `${BASE_URL}/${locale}/tags`,
      lastModified: new Date(),
      changeFrequency: 'daily' as const,
      priority: 0.5,
      alternates: { languages: localizedAlternates('/tags') },
    },
    ...RETRO_PATHS.map((path) => ({
      url: `${BASE_URL}/${locale}${path}`,
      lastModified: RETRO_LAST_MODIFIED,
      changeFrequency: 'monthly' as const,
      priority: 0.5,
      alternates: { languages: localizedAlternates(path) },
    })),
  ])

  const [{ predictions, translatedPredictionIds, users, tags }, boardOutlets] = await Promise.all([
    fetchSitemapData(),
    getBoardOutlets(),
  ])

  const translatedSet = new Set(
    translatedPredictionIds.map((t) => `${t.predictionId}:${t.language}`),
  )

  const sitemapEligiblePredictions = predictions.filter(isSitemapEligible)

  const forecastRoutes: MetadataRoute.Sitemap = sitemapEligiblePredictions.map((p) => {
    const slug = p.slug || p.id
    const isResolved = RESOLVED_STATUSES.includes(p.status)
    const hasHe = translatedSet.has(`${p.id}:he`)
    const hasRu = translatedSet.has(`${p.id}:ru`)
    return {
      url: `${BASE_URL}/forecasts/${slug}`,
      lastModified: sitemapLastModified(p),
      changeFrequency: (isResolved ? 'monthly' : 'hourly') as 'monthly' | 'hourly',
      priority: isResolved ? 0.5 : 0.7,
      alternates: {
        languages: {
          'x-default': `${BASE_URL}/forecasts/${slug}`,
          en: `${BASE_URL}/forecasts/${slug}`,
          ...(hasHe ? { he: `${BASE_URL}/he/forecasts/${slug}` } : {}),
          ...(hasRu ? { ru: `${BASE_URL}/ru/forecasts/${slug}` } : {}),
        },
      },
    }
  })

  // 4. Locale forecast routes — only when a translation exists
  const localeForecastRoutes: MetadataRoute.Sitemap = sitemapEligiblePredictions.flatMap((p) => {
    const slug = p.slug || p.id
    const isResolved = RESOLVED_STATUSES.includes(p.status)
    const hasHe = translatedSet.has(`${p.id}:he`)
    const hasRu = translatedSet.has(`${p.id}:ru`)
    return SITEMAP_LOCALES.flatMap((locale) => {
      if (!translatedSet.has(`${p.id}:${locale}`)) return []
      return [{
        url: `${BASE_URL}/${locale}/forecasts/${slug}`,
        lastModified: sitemapLastModified(p),
        changeFrequency: (isResolved ? 'monthly' : 'hourly') as 'monthly' | 'hourly',
        priority: isResolved ? 0.4 : 0.6,
        alternates: {
          languages: {
            'x-default': `${BASE_URL}/forecasts/${slug}`,
            en: `${BASE_URL}/forecasts/${slug}`,
            ...(hasHe ? { he: `${BASE_URL}/he/forecasts/${slug}` } : {}),
            ...(hasRu ? { ru: `${BASE_URL}/ru/forecasts/${slug}` } : {}),
          },
        },
      }]
    })
  })

  // 5. Public profile routes (no locale variants)
  const profileRoutes: MetadataRoute.Sitemap = users.map((u) => ({
    url: `${BASE_URL}/profile/${u.username}`,
    lastModified: u.updatedAt,
    changeFrequency: 'weekly' as const,
    priority: 0.5,
  }))

  // 6. Tag routes, English plus he/ru (daatan#2213). Every locale lists the same forecasts, so
  // one indexability threshold covers them all.
  const tagRoutes: MetadataRoute.Sitemap = tags.filter(isSitemapTag).flatMap((t) =>
    ['', ...SITEMAP_LOCALES.map((locale) => `/${locale}`)].map((prefix) => ({
      url: `${BASE_URL}${prefix}/tags/${t.slug}`,
      lastModified: t.predictions[0]?.updatedAt ?? new Date(),
      changeFrequency: 'daily' as const,
      priority: 0.5,
      alternates: { languages: localizedAlternates(`/tags/${t.slug}`) },
    })),
  )

  // 7. Source pages on the public board, the only ones indexed (daatan#2337). Same URL as their
  // canonical and the board's links; no locale variants (one route, language by cookie).
  const sourceRoutes: MetadataRoute.Sitemap = boardOutlets.map((r) => ({
    url: `${BASE_URL}/sources/${encodeURIComponent(r.outletName)}`,
    changeFrequency: 'weekly' as const,
    priority: 0.5,
  }))

  return [
    ...staticRoutes,
    ...localeStaticRoutes,
    ...forecastRoutes,
    ...localeForecastRoutes,
    ...profileRoutes,
    ...tagRoutes,
    ...sourceRoutes,
  ]
}
