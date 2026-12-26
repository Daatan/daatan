import { Tag as TagIcon } from 'lucide-react'
import { getTranslations } from 'next-intl/server'
import ForecastCard, { type Prediction } from '@/components/forecasts/ForecastCard'
import EmptyState from '@/components/ui/EmptyState'
import PaginationLinks from '@/components/ui/PaginationLinks'
import { localeHref } from '@/lib/forecast-href'

interface TagFeedProps {
  tag: { name: string; slug: string }
  locale: string
  predictions: Prediction[]
  total: number
  page: number
  limit: number
}

export default async function TagFeed({ tag, locale, predictions, total, page, limit }: TagFeedProps) {
  const t = await getTranslations({ locale, namespace: 'tagPage' })
  const totalPages = Math.ceil(total / limit)

  return (
    <div className="p-4 sm:p-6 lg:p-8">
      <div className="flex items-center gap-3 mb-6 lg:mb-8">
        <TagIcon className="w-6 h-6 sm:w-8 sm:h-8 text-blue-500" />
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold text-white">{tag.name}</h1>
          <p className="text-sm text-gray-500">{t('activeCount', { count: total })}</p>
        </div>
      </div>

      {predictions.length === 0 ? (
        <EmptyState
          variant="dashed"
          icon={<TagIcon className="w-8 h-8 text-gray-400" />}
          iconBgClass="bg-navy-700"
          title={t('emptyTitle', { name: tag.name })}
          description={t('emptyDescription')}
          action={{ label: t('browse'), href: localeHref('/forecasts', locale) }}
        />
      ) : (
        <>
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
            {predictions.map((prediction) => (
              <ForecastCard key={prediction.id} prediction={prediction} />
            ))}
          </div>

          <PaginationLinks
            base={localeHref(`/tags/${tag.slug}`, locale)}
            page={page}
            totalPages={totalPages}
            labels={{ previous: t('previous'), next: t('next'), status: t('pageStatus', { page, total: totalPages }) }}
          />
        </>
      )}
    </div>
  )
}
