import { LeaderboardJsonLd, leaderboardMetadata, LeaderboardPageView, type LeaderboardPageProps } from '@/app/leaderboard/leaderboard-page'

interface Props extends LeaderboardPageProps {
  params: Promise<{ locale: string }>
}

export async function generateMetadata({ params }: Props) {
  return leaderboardMetadata((await params).locale)
}

export default async function LocaleLeaderboardPage({ params, searchParams }: Props) {
  const { locale } = await params
  return (
    <>
      <LeaderboardJsonLd locale={locale} />
      {await LeaderboardPageView({ searchParams }, locale)}
    </>
  )
}
