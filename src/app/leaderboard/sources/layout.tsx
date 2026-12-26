import { sourcesMetadata } from './sources-page'

export function generateMetadata() {
  return sourcesMetadata('en')
}

export default function SourceLeaderboardLayout({ children }: { children: React.ReactNode }) {
  return children
}
