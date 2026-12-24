import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { getTranslations } from 'next-intl/server'
import { ForecastFeed } from '@/components/feed/ForecastFeed'
import { getFeedPage, isPageOutOfRange } from '@/app/forecasts/feed-page'
import PaginationLinks, { pageHref, parsePageParam } from '@/components/ui/PaginationLinks'
import { getAppUrl } from '@/lib/branding'
import { getOpenTopicCounts } from '@/lib/services/topic-counts'
import { hasFeedViewParams, type FeedSearchParams } from '@/lib/feed-view'


// Bare titles: the root layout's `%s | DAATAN` template adds the brand (it was doubled).
const META: Record<string, { title: string; description: string }> = {
  he: {
    title: 'תחזיות',
    description: 'תחזיות פתוחות ומוכרעות ב-DAATAN: גאופוליטיקה, כלכלה, טכנולוגיה ועוד. הימרו במוניטין שלכם ועקבו אחרי הדיוק עם ציון ברייר ודירוג ELO.',
  },
  ru: {
    title: 'Прогнозы',
    description: 'Открытые и разрешённые прогнозы на DAATAN: геополитика, экономика, технологии и не только. Ставьте на кон свою репутацию и следите за точностью по оценке Брайера и рейтингу ELO.',
  },
  eo: {
    title: 'Prognozoj',
    description: 'Foliumu prognozojn kaj vetu pri mondaj eventoj.',
  },
}

interface Props {
  params: Promise<{ locale: string }>
  searchParams: Promise<FeedSearchParams & { page?: string | string[] }>
}

export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const { locale } = await params
  const query = await searchParams
  const page = parsePageParam(query.page)
  // he is the fallback, not eo/ru: it's the original supported locale, and
  // an unexpected locale value here means ALLOWED_LOCALES (layout.tsx) and
  // this map have drifted — he is the least-wrong default until that's fixed.
  const meta = META[locale] ?? META.he
  const appUrl = getAppUrl()
  // Self-canonical per page (daatan#2027); alternates point at the same page in each language.
  const path = (prefix: string) => `${appUrl}${pageHref(`${prefix}/forecasts`, page)}`

  return {
    title: page > 1 ? `${meta.title} — ${page}` : meta.title,
    description: meta.description,
    alternates: {
      canonical: path(`/${locale}`),
      languages: {
        'x-default': path(''),
        en: path(''),
        he: path('/he'),
        ru: path('/ru'),
      },
    },
    openGraph: {
      title: meta.title,
      description: meta.description,
      url: path(`/${locale}`),
    },
    // A filtered view renders client-side over the unfiltered SSR page; keep it out of the index.
    ...(hasFeedViewParams(query) ? { robots: { index: false, follow: false } } : {}),
  }
}

export default async function LocaleForecastsPage({ params, searchParams }: Props) {
  const { locale } = await params
  const page = parsePageParam((await searchParams).page)
  const [{ predictions, total, totalPages }, topicCounts] = await Promise.all([getFeedPage(page), getOpenTopicCounts()])
  if (isPageOutOfRange(page, totalPages)) notFound()

  const t = await getTranslations({ locale, namespace: 'forecastsFeed' })
  return (
    <ForecastFeed
      initialPredictions={predictions}
      initialTotal={total}
      topicCounts={topicCounts}
      pagination={
        <PaginationLinks
          base={`/${locale}/forecasts`}
          page={page}
          totalPages={totalPages}
          labels={{ previous: t('pagePrevious'), next: t('pageNext'), status: t('pageStatus', { page, total: totalPages }) }}
        />
      }
    />
  )
}
