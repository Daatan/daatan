import { getCachedSourceLeaderboard, SOURCE_LEADERBOARD_MIN_PREDICTIONS } from '@/lib/services/leaderboard-cached'
import { listTagsByResolved } from '@/lib/services/tag'
import SourceLeaderboardClient from './SourceLeaderboardClient'
import { boardTopics, parseView } from './view'

// Server-rendered so crawlers see the ranked outlets/authors and their links (#2212).
export default async function SourceLeaderboardPage({
  searchParams,
}: {
  searchParams: Promise<{ view?: string; tag?: string }>
}) {
  const sp = await searchParams
  const view = parseView(sp.view)
  const tags = await listTagsByResolved()
  // Known slugs only — see the same guard in ../page.tsx.
  const tag = tags.some(t => t.slug === sp.tag) ? sp.tag! : null
  const topics = boardTopics(tags, SOURCE_LEADERBOARD_MIN_PREDICTIONS, tag)
  const board = await getCachedSourceLeaderboard(view, 'skillConservative', tag)
  return (
    <SourceLeaderboardClient
      authorRows={board.authorRows ?? []}
      outletRows={board.outletRows ?? []}
      hidden={{ authors: board.hiddenAuthors ?? 0, outlets: board.hiddenOutlets ?? 0, min: board.minPredictions ?? 0 }}
      tags={topics.map(({ name, slug }) => ({ name, slug }))}
    />
  )
}
