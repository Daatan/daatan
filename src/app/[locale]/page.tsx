import { Suspense } from 'react'
import { Loader2 } from 'lucide-react'
import type { Metadata } from 'next'
import { ForecastFeed } from '@/components/feed/ForecastFeed'
import { listForecasts, enrichPredictions } from '@/lib/services/forecast'
import { getOpenTopicCounts } from '@/lib/services/topic-counts'
import { localeHomeMetadata } from '@/lib/home-metadata'
import { hasFeedViewParams, type FeedSearchParams } from '@/lib/feed-view'


export async function generateMetadata({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string }>
  searchParams: Promise<FeedSearchParams>
}): Promise<Metadata> {
  const { locale } = await params
  return {
    ...localeHomeMetadata(locale),
    // Filtered views render client-side over the default list; keep them out of the index.
    ...(hasFeedViewParams(await searchParams) ? { robots: { index: false, follow: false } } : {}),
  }
}

function FeedLoading() {
  return (
    <div className="flex flex-col items-center justify-center py-20">
      <Loader2 className="w-10 h-10 text-blue-500 animate-spin mb-4" />
    </div>
  )
}

export default async function LocaleHomePage() {
  const topicCountsPromise = getOpenTopicCounts()
  const { predictions, total } = await listForecasts({
    where: { status: 'ACTIVE', isPublic: true },
    orderBy: { createdAt: 'desc' },
    page: 1,
    limit: 20,
    isCuSort: false,
    sortOrder: 'desc',
  })
  const initialPredictions = enrichPredictions(predictions, {
    page: 1,
    limit: 20,
    sortOrder: 'desc',
    isCuSort: false,
  })

  return (
    <Suspense fallback={<FeedLoading />}>
      <ForecastFeed initialPredictions={initialPredictions} initialTotal={total} topicCounts={await topicCountsPromise} />
    </Suspense>
  )
}
