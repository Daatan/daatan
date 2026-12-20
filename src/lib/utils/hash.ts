import crypto from 'crypto'

/**
 * Normalizes a URL and generates a SHA-256 hash.
 * Used for deduplicating news anchors and articles.
 * Normalization includes:
 * 1. Lowercasing the URL
 * 2. Removing the protocol (http/https)
 * 3. Removing trailing slashes
 * This ensures that 'HTTPS://example.com/' and 'http://example.com' 
 * produce the same hash.
 */
export function hashUrl(url: string): string {
  if (!url) return ''
  let normalizedUrl = url
    .toLowerCase()
    .replace(/^https?:\/\//, '')
  let end = normalizedUrl.length
  while (end > 0 && normalizedUrl.charCodeAt(end - 1) === 47) end--
  normalizedUrl = normalizedUrl.slice(0, end)
  return crypto.createHash('sha256').update(normalizedUrl).digest('hex')
}
