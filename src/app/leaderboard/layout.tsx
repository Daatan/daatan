import { LeaderboardJsonLd, leaderboardMetadata } from './leaderboard-page'

// Don't prerender at build time — DATABASE_URL is a placeholder during the
// Docker image build. Route stays dynamic; the DB call for the JSON-LD is cached.

export function generateMetadata() {
  return leaderboardMetadata('en')
}

export default function LeaderboardLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <LeaderboardJsonLd locale="en" />
      {children}
    </>
  )
}
