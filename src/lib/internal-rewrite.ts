/**
 * Rewrite URLs that Next serves in process (daatan#2420). Kept Edge-safe (no imports): the proxy
 * calls it on every first visit.
 *
 * Next treats a proxy rewrite as internal only when the URL's origin equals the server's own,
 * the `${proto}://${HOSTNAME}:${PORT}` URL it hands the proxy (https://0.0.0.0:3000 in prod).
 * Any other origin is an *external* rewrite: Next proxies the request out over the network
 * (next/dist/server/lib/router-utils/resolve-routes.js, getRelativeURL against initUrl, then
 * proxyRequest in router-server.js).
 *
 * In src/proxy.ts, `req.nextUrl` does not have that origin. NextAuth's auth() wrapper rebuilds
 * the request with NEXTAUTH_URL's origin (reqWithEnvURL in next-auth/lib/env.js), which is
 * https://daatan.com in prod. A rewrite cloned from it went back out through nginx from the
 * box's own IP: the `/home` hit in nginx's log for every first visit, and the /_not-found loop
 * of #2417. So build every rewrite from the URL Next passed in, never from NextAuth's copy.
 */
export function internalRewriteUrl(nextRequestUrl: string | URL, pathname: string): URL {
  const url = new URL(nextRequestUrl)
  url.pathname = pathname
  return url
}
