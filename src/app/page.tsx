import { Suspense } from 'react'
import { Loader2 } from 'lucide-react'
import type { Metadata } from 'next'
import { ForecastFeed } from '@/components/feed/ForecastFeed'
import { JsonLd } from '@/components/JsonLd'
import { listForecasts, enrichPredictions } from '@/lib/services/forecast'
import { getAppUrl } from '@/lib/branding'
import { getOpenTopicCounts } from '@/lib/services/topic-counts'
import { homeMetadata } from '@/lib/home-metadata'
import { hasFeedViewParams, type FeedSearchParams } from '@/lib/feed-view'


export async function generateMetadata({
  searchParams,
}: {
  searchParams: Promise<FeedSearchParams>
}): Promise<Metadata> {
  return {
    ...homeMetadata(),
    // Filtered views skip SSR (see FeedPage below) and render client-side, so
    // Google sees an empty shell — don't let it index the query-param cross
    // product as separate pages. Mirrors the pattern in tags/[slug]/page.tsx.
    ...(hasFeedViewParams(await searchParams) ? { robots: { index: false, follow: false } } : {}),
  }
}

function FeedLoading() {
  return (
    <div className="flex flex-col items-center justify-center py-20">
      <Loader2 className="w-10 h-10 text-blue-500 animate-spin mb-4" />
      <p className="text-gray-500 font-medium">Loading your feed...</p>
    </div>
  )
}

/**
 * Fetch the default ACTIVE feed server-side so crawlers see content on first
 * load. Calls the service layer directly (matches src/app/[locale]/page.tsx)
 * instead of a self-fetch through the API route.
 */
async function getInitialFeed() {
  const { predictions, total } = await listForecasts({
    where: { status: 'ACTIVE', isPublic: true },
    orderBy: { createdAt: 'desc' },
    page: 1,
    limit: 20,
    isCuSort: false,
    sortOrder: 'desc',
  })
  const enriched = enrichPredictions(predictions, {
    page: 1,
    limit: 20,
    sortOrder: 'desc',
    isCuSort: false,
  })
  return { predictions: enriched, total }
}

export default async function FeedPage({
  searchParams,
}: {
  searchParams: Promise<FeedSearchParams>
}) {
  // Only SSR the default view (no filter params) — this is what crawlers hit.
  // Custom-filter URLs are less SEO-critical and the client handles them.
  const hasCustomParams = hasFeedViewParams(await searchParams)
  const [initialFeed, topicCounts] = await Promise.all([
    hasCustomParams ? { predictions: [], total: 0 } : getInitialFeed(),
    getOpenTopicCounts(),
  ])

  const websiteJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'WebSite',
    name: 'DAATAN',
    alternateName: 'דעתן',
    url: getAppUrl(),
    description: 'Prove you were right — without shouting into the void.',
  }

  return (
    <>
      <JsonLd data={websiteJsonLd} />
      <Suspense fallback={<FeedLoading />}>
        <ForecastFeed initialPredictions={initialFeed.predictions} initialTotal={initialFeed.total} topicCounts={topicCounts} />
      </Suspense>
    </>
  )
}
