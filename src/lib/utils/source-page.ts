/** An article URL's host, lowercased and without `www.`; null when the URL doesn't parse. */
export function articleHost(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase() || null
  } catch {
    return null
  }
}

/**
 * A Telegram post's channel handle, lowercased, from `t.me/<channel>/<post>` or its web preview
 * `t.me/s/<channel>/<post>`. Null for any other URL, and for a private chat (`t.me/c/<id>/…`),
 * which has no handle.
 */
export function telegramChannel(url: string | null | undefined): string | null {
  if (!url || articleHost(url) !== 't.me') return null
  const path = new URL(url).pathname.split('/').filter(Boolean)
  const handle = path[0] === 's' ? path[1] : path[0]
  return handle && handle !== 'c' ? handle.toLowerCase() : null
}

/**
 * The `/sources/[name]` path for an outlet (#2298): its resolved news-indexer outlet name when
 * there is one, otherwise the article's host. A bare host is enough because news-indexer's
 * `GET /outlets/{name}` resolves a domain to every feed on that host and never 404s, so an
 * outlet the indexer never saw (an article the Oracul found by web search) still has a page.
 * Returns null when there is neither a name nor a parseable URL.
 */
export function sourcePagePath(outletName: string | null | undefined, articleUrl?: string | null): string | null {
  const name = outletName?.trim() || articleHost(articleUrl)
  return name ? `/sources/${encodeURIComponent(name)}` : null
}
