'use client'

import { usePathname, useSelectedLayoutSegments } from 'next/navigation'
import { isBareChromePath } from '@/lib/bare-chrome'

/**
 * Whether the current page renders without the app chrome. Checks the rendered route as well as
 * the URL: a first visit to `/` is served the `/home` page by a proxy rewrite (lib/first-visit.ts),
 * so the URL alone says "feed". Call it from components directly under the root layout only,
 * where the segments start at the root.
 */
export function useIsBareChrome(): boolean {
  const pathname = usePathname()
  const route = `/${useSelectedLayoutSegments().join('/')}`
  return isBareChromePath(pathname) || isBareChromePath(route)
}
