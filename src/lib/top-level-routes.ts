/**
 * Every first path segment this app answers. Kept Edge-safe (no imports): the
 * proxy reads it on every request.
 *
 * Why it exists: any other first segment falls into the `[locale]` dynamic
 * segment, whose layout calls notFound(). Since Next 16.3 the App Shell for an
 * unlisted param is streamed before that runs, so a browser gets 200 plus an
 * error document (crawlers on `htmlLimitedBots` render blocking and do get 404).
 * The proxy answers unknown first segments itself with `notFoundResponse()`.
 *
 * It used to *rewrite* them to `/_not-found` (#2417). That rewrite was built
 * from NextAuth's copy of the URL, whose origin is the public host, so Next
 * fetched it back through nginx, the request re-entered this proxy, and it
 * looped until nginx answered 502 or 429. The cause is fixed for every rewrite
 * in `src/lib/internal-rewrite.ts` (#2420); a direct 404 stays the cheaper answer.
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

const NOT_FOUND_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>Page not found · DAATAN</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;line-height:1.5;color:#111;background:#fff}
a{color:#2563eb}@media(prefers-color-scheme:dark){body{color:#e5e7eb;background:#0b0f19}a{color:#60a5fa}}</style></head>
<body><h1>404 · Page not found</h1><p>There is nothing at this address.</p><p><a href="/">Go to the DAATAN home page</a></p></body></html>
`

/** The proxy's answer for an unknown first segment: a small static 404 page, rendered nowhere. */
export function notFoundResponse(): Response {
  return new Response(NOT_FOUND_HTML, {
    status: 404,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex',
    },
  })
}
