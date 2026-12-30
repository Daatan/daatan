import { createLogger } from '@/lib/logger'
import { fetchHtml, htmlToText } from './scraper'

const log = createLogger('article-preview')

const FETCH_TIMEOUT_MS = 10_000
const MAX_TITLE_LENGTH = 300
const SNIPPET_LENGTH = 500
// Shorter is a placeholder, not a description (Globes serves a lone `&nbsp;`).
const MIN_DESCRIPTION_LENGTH = 20

export interface ArticlePreview {
  url: string
  title: string
  snippet: string
  source: string
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', hellip: '…',
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]+);/gi, (whole, entity: string) => {
    if (!entity.startsWith('#')) return NAMED_ENTITIES[entity.toLowerCase()] ?? whole
    const code = /^#x/i.test(entity) ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
  })
}

function attribute(tag: string, name: string): string | null {
  const match = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'))
  return match ? (match[1] ?? match[2]) : null
}

function metaContent(html: string, name: string): string {
  const tag = (html.match(/<meta\b[^>]*>/gi) ?? [])
    .find(meta => (attribute(meta, 'property') ?? attribute(meta, 'name'))?.toLowerCase() === name)
  return cleanText((tag && attribute(tag, 'content')) ?? '')
}

const cleanText = (raw: string) => decodeEntities(raw).replace(/\s+/g, ' ').trim()

/** The page's headline: og:title, else `<title>`; null when there is none that can be read. */
export function extractTitle(html: string): string | null {
  const title = (metaContent(html, 'og:title') || cleanText(html.match(/<title\b[^>]*>([^<]*)/i)?.[1] ?? ''))
    .slice(0, MAX_TITLE_LENGTH)
  // U+FFFD: the page is not UTF-8, so the headline came out as garbage.
  return title && !title.includes('\uFFFD') ? title : null
}

/**
 * What the review screen shows for an article the author picked by link (daatan#2768).
 * Never fails: a page that can't be read (paywall, bot protection) keeps the link and is
 * named after its site, as when a link is pasted into the create form.
 */
export async function previewArticle(url: string): Promise<ArticlePreview> {
  const source = new URL(url).hostname.replace(/^www\./, '')
  try {
    const html = await fetchHtml(url, AbortSignal.timeout(FETCH_TIMEOUT_MS))
    const title = extractTitle(html)
    const description = metaContent(html, 'og:description')
    const snippet = description.length >= MIN_DESCRIPTION_LENGTH ? description : htmlToText(html)
    return title
      ? { url, title, snippet: snippet.slice(0, SNIPPET_LENGTH), source }
      : { url, title: source, snippet: '', source }
  } catch (err) {
    log.warn({ err, url }, 'Could not read the article; keeping the link under its site name')
    return { url, title: source, snippet: '', source }
  }
}
