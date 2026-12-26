import type { Metadata } from 'next'
import { getTranslations } from 'next-intl/server'
import { localeAlternates } from '@/lib/locale-alternates'
import TagsIndex from './TagsIndex'

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations({ locale: 'en', namespace: 'tagsIndex' })
  const alternates = localeAlternates('/tags', 'en')
  return {
    title: t('metaTitle'),
    description: t('metaDescription'),
    alternates,
    openGraph: { url: alternates.canonical, type: 'website' },
  }
}

export default function TagsIndexPage() {
  return <TagsIndex />
}
