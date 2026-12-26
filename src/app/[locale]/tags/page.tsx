import type { Metadata } from 'next'
import { getTranslations } from 'next-intl/server'
import { localeAlternates } from '@/lib/locale-alternates'
import TagsIndex from '@/app/tags/TagsIndex'

interface Props {
  params: Promise<{ locale: string }>
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { locale } = await params
  const t = await getTranslations({ locale, namespace: 'tagsIndex' })
  const alternates = localeAlternates('/tags', locale)
  return {
    title: t('metaTitle'),
    description: t('metaDescription'),
    alternates,
    openGraph: { url: alternates.canonical, type: 'website' },
  }
}

export default async function LocaleTagsIndexPage({ params }: Props) {
  const { locale } = await params
  return <TagsIndex locale={locale} />
}
