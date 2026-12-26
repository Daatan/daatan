import { sourcesMetadata, SourcesPageView, type SourcesPageProps } from '@/app/leaderboard/sources/sources-page'

interface Props extends SourcesPageProps {
  params: Promise<{ locale: string }>
}

export async function generateMetadata({ params }: Props) {
  return sourcesMetadata((await params).locale)
}

export default async function LocaleSourceLeaderboardPage({ params, searchParams }: Props) {
  return SourcesPageView({ searchParams }, (await params).locale)
}
