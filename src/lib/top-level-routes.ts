/**
 * Every first path segment this app answers. Kept Edge-safe (no imports): the
 * proxy reads it on every request.
 *
 * Why it exists: any other first segment falls into the `[locale]` dynamic
 * segment, whose layout calls notFound(). Since Next 16.3 the App Shell for an
 * unlisted param is streamed before that runs, so a browser gets 200 plus an
 * error document (crawlers on `htmlLimitedBots` render blocking and do get 404).
 * The proxy rewrites unknown first segments to Next's own not-found route,
 * which is served with a real 404 status.
 *
 * `__tests__/config/top-level-routes.test.ts` fails when this drifts from
 * `src/app`, `public/` or the `[locale]` layout's locale list.
 */

/** Must equal ALLOWED_LOCALES in src/app/[locale]/layout.tsx. */
export const LOCALE_SEGMENTS = ['he', 'ru', 'eo'] as const

/** Route directories under src/app, plus metadata routes (file conventions) at its root. */
export const APP_ROUTE_SEGMENTS = [
  'about',
  'accessibility',
  'activity',
  'admin',
  'api',
  'auth',
  'authors',
  'commitments',
  'contact',
  'create',
  'disclaimer',
  'forecasts',
  'googled1d667f41fecd0d0.html',
  'help',
  'home',
  'ibi',
  'leaderboard',
  'methodology',
  'notifications',
  'opengraph-image',
  'oracle-v2',
  'privacy',
  'profile',
  'retroanalysis',
  'robots.txt',
  'settings',
  'sitemap.xml',
  'sources',
  'tags',
  'terms',
  'who-foresaw',
] as const

/** Top-level entries of public/, served as static files. */
export const PUBLIC_SEGMENTS = [
  '.well-known',
  '711ada60e0032e070ede0e05de85a79e.txt',
  'BingSiteAuth.xml',
  'apple-touch-icon.png',
  'docs',
  'favicon.ico',
  'favicon.svg',
  'googleATwti6XWdVyDu_RJlJhqcBsq-Z_lkjA7nq8ooac.html',
  'home-v5',
  'llms.txt',
  'logo-icon-192.png',
  'logo-icon.png',
  'logo-icon.svg',
  'logo-wordmark.svg',
  'logo.png',
  'logo.svg',
  'manifest.webmanifest',
  'outlet-logos',
  'sw.js',
  'yandex_3f5669a26e6378ba.html',
] as const

const KNOWN = new Set<string>([...LOCALE_SEGMENTS, ...APP_ROUTE_SEGMENTS, ...PUBLIC_SEGMENTS])

/** True when the path's first segment is nothing this app serves. */
export function isUnknownTopLevelPath(pathname: string): boolean {
  const first = pathname.split('/')[1] ?? ''
  if (first === '') return false
  // Next's own assets and dev-server endpoints.
  if (first.startsWith('_next') || first.startsWith('__next')) return false
  return !KNOWN.has(first)
}
