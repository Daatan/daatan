import NextAuth, { type NextAuthRequest } from "next-auth"
import authConfig from "./auth.config"
import { NextResponse, type NextFetchEvent, type NextMiddleware, type NextRequest } from "next/server"
import { HOME_SEEN_COOKIE, homeV5RootTarget } from "./lib/first-visit"
import { internalRewriteUrl } from "./lib/internal-rewrite"
import { isUnknownTopLevelPath, notFoundResponse } from "./lib/top-level-routes"

const { auth } = NextAuth(authConfig)

// `request` is what Next passed in. `req` is NextAuth's copy, whose URL carries NEXTAUTH_URL's
// origin: fine for redirects, but a rewrite built from it leaves the process (src/lib/internal-rewrite.ts).
function handle(req: NextAuthRequest, request: NextRequest) {
  const isAuth = !!req.auth
  const pathname = req.nextUrl.pathname

  // Unknown first segment (/.env, /wp-admin, a typo): answer 404 here. Left alone, it
  // lands in [locale] and answers 200 (see src/lib/top-level-routes.ts).
  if (isUnknownTopLevelPath(pathname)) {
    return notFoundResponse()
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
    return NextResponse.rewrite(internalRewriteUrl(request.url, homeTarget), {
      request: { headers: requestHeaders },
    })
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
}

type AuthMiddleware = (req: NextAuthRequest, event: NextFetchEvent) => ReturnType<NextMiddleware>

export default function proxy(request: NextRequest, event: NextFetchEvent) {
  const withSession: AuthMiddleware = (req) => handle(req, request)
  return auth(withSession)(request, event)
}

export const config = {
  matcher: [
    '/((?!api|_next/static|_next/image|favicon.ico|favicon.svg|robots.txt|sitemap.xml|manifest.webmanifest).*)',
  ],
}
