import NextAuth from "next-auth"
import authConfig from "./auth.config"
import { NextResponse } from "next/server"
import { HOME_SEEN_COOKIE, homeV5RootTarget } from "./lib/first-visit"
import { isUnknownTopLevelPath } from "./lib/top-level-routes"

const { auth } = NextAuth(authConfig)

export default auth((req) => {
  const isAuth = !!req.auth
  const pathname = req.nextUrl.pathname

  // Unknown first segment (/.env, /wp-admin, a typo): serve Next's not-found route,
  // which carries a real 404. Left alone, it lands in [locale] and answers 200
  // (see src/lib/top-level-routes.ts).
  if (isUnknownTopLevelPath(pathname)) {
    const notFoundHeaders = new Headers(req.headers)
    notFoundHeaders.set('x-pathname', pathname)
    return NextResponse.rewrite(new URL('/_not-found', req.url), { request: { headers: notFoundHeaders } })
  }

  // Admin routes require ADMIN role
  if (pathname.startsWith('/admin')) {
    if (!isAuth) {
      return NextResponse.redirect(new URL('/auth/signin', req.url))
    }
    if (req.auth?.user?.role !== 'ADMIN') {
      return NextResponse.redirect(new URL('/', req.url))
    }
  }

  // First visit: anonymous visitors without the cookie who open the root (/, /he, /ru, /eo)
  // with no feed filter get the landing page, /home or /<locale>/home (#1840, #2222). Not in
  // self-hosted editions.
  const homeTarget = homeV5RootTarget({
    pathname,
    searchParams: req.nextUrl.searchParams,
    hasHomeSeenCookie: req.cookies.has(HOME_SEEN_COOKIE),
    isAuthenticated: isAuth,
    // Read directly: the validated `@/env` module is not imported here (kept Edge-safe).
    selfHosted: process.env.DAATAN_EDITION === 'self_hosted',
  })

  // Forward pathname to server components so the root layout can set
  // <html lang> from the URL prefix (/he, /ru, /eo) instead of cookies.
  const requestHeaders = new Headers(req.headers)

  if (homeTarget) {
    // Served in place (rewrite, not a redirect): one request fewer for a first visit, and crawlers
    // get a 200 at "/" instead of a temporary redirect. The page canonicalizes to the root, not
    // /home (daatan#2057).
    requestHeaders.set('x-pathname', homeTarget)
    const url = req.nextUrl.clone()
    url.pathname = homeTarget
    return NextResponse.rewrite(url, { request: { headers: requestHeaders } })
  }

  requestHeaders.set('x-pathname', pathname)
  const response = NextResponse.next({ request: { headers: requestHeaders } })

  // og:image generator routes return 200 image/png, never HTML — they exist
  // only so <meta property="og:image"> has something to point at. Googlebot
  // still crawls them as page candidates (every forecast/profile page links
  // one), then rejects them, which was piling up as "Crawled - currently not
  // indexed / Failed" in Search Console. X-Robots-Tag works on any content
  // type, unlike a robots.txt Disallow: it moves these to the clean
  // "Excluded by noindex tag" bucket without needing a Googlebot-specific
  // robots.txt block (which would also require duplicating every other
  // Disallow rule into that block, per RFC 9309's non-merging UA groups),
  // and social-preview crawlers fetching the raw image bytes ignore it.
  if (pathname.endsWith('/opengraph-image')) {
    response.headers.set('X-Robots-Tag', 'noindex')
  }

  return response
})

export const config = {
  matcher: [
    '/((?!api|_next/static|_next/image|favicon.ico|favicon.svg|robots.txt|sitemap.xml|manifest.webmanifest).*)',
  ],
}
