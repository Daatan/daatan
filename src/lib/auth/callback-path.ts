/**
 * Where to go after sign-in, from the page's `callbackUrl` query param. Anyone can write that
 * param into a link, so only a path on this site is accepted; anything else becomes `/`.
 *
 * NextAuth sends its own redirects here with an absolute URL (`https://<this site>/settings`),
 * so an absolute URL on the current origin is accepted too and reduced to its path.
 */
export function safeCallbackPath(raw: string | null | undefined): string {
  if (!raw) return '/'
  // No window while server-rendering: relative paths still resolve, absolute ones become '/'.
  const origin = typeof window === 'undefined' ? 'http://localhost' : window.location.origin
  let url: URL
  try {
    // The browser's own parser, so `//host`, `/\host` and tab or newline tricks are read the way
    // the navigation would read them.
    url = new URL(raw, origin)
  } catch {
    return '/'
  }
  // `/.//host` is on this origin but normalizes to the path `//host`, which is another site.
  if (url.origin !== origin || url.pathname.startsWith('//')) return '/'
  return `${url.pathname}${url.search}${url.hash}`
}
