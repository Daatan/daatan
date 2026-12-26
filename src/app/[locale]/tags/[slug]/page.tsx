import { tagMetadata, TagPageView, type TagPageProps } from '@/app/tags/[slug]/tag-page'

interface Props {
  params: Promise<{ locale: string; slug: string }>
  searchParams: TagPageProps['searchParams']
}

export async function generateMetadata({ params, searchParams }: Props) {
  return tagMetadata({ params, searchParams }, (await params).locale)
}

export default async function LocaleTagPage({ params, searchParams }: Props) {
  return TagPageView({ params, searchParams }, (await params).locale)
}
