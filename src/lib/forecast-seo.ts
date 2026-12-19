const META_DESCRIPTION_MAX = 158

// detailsText is usually the LLM context summary (context.ts overwrites it on every
// refresh). A few of those describe their own inputs instead of the world — "The
// provided articles do not offer…", "No relevant articles or context were provided…",
// "The previous context noted…" (4 of 120 sampled forecast pages, 2026-11-18). As a
// meta/OG/JSON-LD description that reads as a bug, so it falls back to the claim.
// Anchored to the start on purpose: "Recent articles indicate X" is real content.
const SELF_REFERENTIAL_LEADS: readonly RegExp[] = [
  /^(?:the\s+)?(?:provided|given|supplied)\s+(?:news\s+)?articles?\b/i,
  /^(?:the\s+)?(?:recent|available|current)\s+(?:news\s+)?articles?\s+(?:do|does|did|primarily|mainly|mostly|only)\b/i,
  /^(?:there\s+(?:is|are|was|were)\s+)?no\s+(?:new|relevant|specific|recent)\s+(?:or\s+\w+\s+)?(?:articles?|information|context|news|updates?|developments?)\b/i,
  /^no\s+(?:articles?|information|context)\b/i,
  /^(?:the\s+)?previous\s+(?:context|summary)\b/i,
]

export function isSelfReferentialContext(text: string): boolean {
  const t = text.trimStart()
  return SELF_REFERENTIAL_LEADS.some((re) => re.test(t))
}

/**
 * The details text a forecast page may hand to crawlers and link previews, or null.
 * `translated` is the locale's copy of `original`; the check runs on the original
 * (the patterns are English) and drops both, so he/ru pages follow the en decision.
 */
export function publicDetailsText(
  original: string | null | undefined,
  translated?: string | null,
): string | null {
  if (original && isSelfReferentialContext(original)) return null
  return translated || original || null
}

interface ForecastDescriptionCtx {
  resolveByDatetime?: string | Date
  commitmentCount?: number
  resolution?: { outcome: string; resolvedAt: string | Date }
}

export function buildForecastDescription(
  claimText: string,
  detailsText: string | null | undefined,
  ctx?: ForecastDescriptionCtx,
): string {
  const parts: string[] = []

  if (ctx?.resolution) {
    const { outcome, resolvedAt } = ctx.resolution
    const d = new Date(resolvedAt)
    const label = outcome.charAt(0).toUpperCase() + outcome.slice(1)
    parts.push(
      `Resolved as ${label} on ${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`,
    )
  }

  const trimmedDetails = detailsText?.trim()
  if (trimmedDetails && trimmedDetails.length >= 30 && !isSelfReferentialContext(trimmedDetails)) {
    parts.push(trimmedDetails)
    return truncate(joinSentences(parts), META_DESCRIPTION_MAX)
  }

  parts.push(claimText)

  if (ctx && !ctx.resolution) {
    if (ctx.commitmentCount) {
      const n = ctx.commitmentCount
      parts.push(`${n} ${n === 1 ? 'forecaster has' : 'forecasters have'} committed`)
    }
    if (ctx.resolveByDatetime) {
      const d = new Date(ctx.resolveByDatetime)
      // joinSentences makes every part its own sentence, so each one starts upper-case.
      parts.push(`Resolves ${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`)
    }
  }

  if (parts.length > 1) {
    return truncate(joinSentences(parts), META_DESCRIPTION_MAX)
  }

  return truncate(claimText, META_DESCRIPTION_MAX)
}

// Claims often end in their own '.', '?' or '!'; a plain join('. ') then printed
// "…by December 31, 2026.. resolves Dec 31, 2026" (~5% of forecast pages, 2026-11-18).
function joinSentences(parts: string[]): string {
  return parts.reduce((acc, part) => {
    if (!acc) return part
    const head = acc.replace(/\s+$/, '')
    return head + (/[.!?…]$/.test(head) ? ' ' : '. ') + part
  }, '')
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s
  const cut = s.slice(0, max - 1)
  // Back up to the last word boundary so the snippet never ends mid-word ("oth…"); keep the
  // hard cut only when the first word alone is longer than the limit (no space to back up to).
  const lastSpace = cut.lastIndexOf(' ')
  const base = lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut
  return base.replace(/[\s,;:.\-–—]+$/, '') + '…'
}

// ---------------------------------------------------------------------------
// <title> in question form
//
// People search for these as questions ("will X happen by …"), while a claim is a
// statement. Only the <title> of an open forecast asks it as a yes/no question; the
// H1, OG/Twitter titles and JSON-LD keep the claim as written, and a resolved
// forecast keeps it too (the callers decide that). Fixed text rules, no LLM, and any
// doubt keeps the claim:
//   en — "<subject> will <predicate>." becomes "Will <subject> <predicate>?" when the
//        subject is a plain noun phrase. A leading clause ("By May 2026, …"), a comma
//        in the subject, a negated predicate ("will not …"), a second "will", or a
//        capitalised first word that may or may not be a name keeps the claim. Of 164
//        open public forecasts, 132 change (2026-12-19).
//   he — "האם <claim>?", grammatical for any declarative claim; a negated claim
//        ("… לא …") keeps it, for the same reason as in English.
// ru keeps the claim: without reordering the verb ("Будет ли …"), the only change
// would be a "?", which adds no word anyone searches. It stays as the control for the
// measurement, like eo (noindex). SEO review 2026-12-19.
// ---------------------------------------------------------------------------

// A claim whose text before "will" starts like this is a clause, not a subject.
const EN_CLAUSE_LEADS = new Set([
  'if', 'when', 'by', 'before', 'after', 'in', 'on', 'should', 'unless', 'once', 'as',
  'during', 'within', 'following', 'between', 'over', 'for', 'from', 'until', 'whether',
  'either', 'while', 'although', 'though', 'because', 'since',
])
// Sentence-initial function words that are lower-case once "Will" goes in front.
const EN_LOWERCASE_LEADS = new Set([
  'the', 'a', 'an', 'at', 'it', 'some', 'most', 'all', 'both', 'each', 'every', 'any',
  'several', 'more', 'fewer',
])
const EN_SUBJECT_MAX = 140
// Lower-case words that join two names ("Israel and Syria"), not a name and a common noun.
const EN_NAME_CONNECTORS = new Set(['and', 'or', 'of', '&', 'de', 'al', 'von', 'van'])
// Names whose "The" is part of the name, so it keeps its capital after "Will".
const EN_THE_NAMES = /^The\s+(?:Hague|Netherlands|Gambia|Bahamas|Beatles|Rolling Stones|Economist|New York Times|Times|Guardian|Washington Post|Wall Street Journal|Simpsons|Weeknd|Lord of the Rings|Winds of Winter)\b/
// "The party that will win … will form …": the first "will" sits in a relative clause.
const EN_RELATIVE_ENDS = new Set(['who', 'that', 'which', 'whose', 'whom', 'what', 'where', 'when'])

function withoutEndPunctuation(text: string): string {
  return text.trim().replace(/[\s.!…]+$/u, '')
}

function englishQuestion(claim: string): string | null {
  const m = /\s(will)\s/.exec(claim)
  if (!m) return null
  let subject = claim.slice(0, m.index).trim()
  const predicate = withoutEndPunctuation(claim.slice(m.index + m[0].length)).replace(/\s+/g, ' ')
  if (!subject || !predicate || subject.length > EN_SUBJECT_MAX || /[,;:]/.test(subject)) return null
  const first = subject.split(/\s+/)[0]
  const words = subject.split(/\s+/)
  const lead = first.toLowerCase()
  if (EN_CLAUSE_LEADS.has(lead)) return null
  // "At least/most N" is a quantity; any other "At …" opens a clause ("At the summit, …").
  if (lead === 'at' && !/^(?:least|most)$/i.test(words[1] ?? '')) return null
  // "There will be" has no subject to move; "No party will" / "Neither …" and a negated
  // predicate read as "Will no party …?" / "Will X not …?", which nobody searches for and
  // which blur what a yes answer means.
  if (lead === 'there' || lead === 'no' || lead === 'neither' || lead === 'none') return null
  if (/^(?:not|never|no longer)\b/i.test(predicate)) return null
  if (EN_RELATIVE_ENDS.has(words[words.length - 1].toLowerCase())) return null
  // "Brent crude oil …" or "Cultivated meat …": a capitalised first word before a lower-case
  // one may be a name or just the sentence start, and only a dictionary could tell which.
  if (
    !EN_LOWERCASE_LEADS.has(lead) &&
    /^\p{Lu}[\p{Ll}-]+$/u.test(first) &&
    words.length > 1 &&
    /^\p{Ll}/u.test(words[1]) &&
    !EN_NAME_CONNECTORS.has(words[1])
  ) {
    return null
  }
  // A second "will" ("… and official sources will confirm …") can't move to the front too.
  if (/\bwill\b/i.test(predicate)) return null
  // One sentence only: the "?" goes on the last one, so "X will Y. Z will W." can't be asked.
  if (/[.!?]\s+\p{Lu}/u.test(predicate)) return null
  if (EN_LOWERCASE_LEADS.has(lead) && /^\p{Lu}\p{Ll}*$/u.test(first) && !EN_THE_NAMES.test(subject)) {
    subject = first.toLowerCase() + subject.slice(first.length)
  }
  return `Will ${subject} ${predicate}?`
}

/** The forecast's <title> text (without the brand suffix): the claim asked as a question. */
export function forecastTitleQuestion(claim: string, locale: string): string {
  const text = claim.trim()
  if (!text) return claim
  const alreadyQuestion = text.endsWith('?')
  switch (locale) {
    case 'en':
      if (alreadyQuestion || /^will\b/i.test(text)) return text
      return englishQuestion(text) ?? claim
    case 'he':
      if (alreadyQuestion || text.startsWith('האם')) return text
      if (/(?:^|\s)לא\s/u.test(text) || /[.!?]\s+\S/u.test(withoutEndPunctuation(text))) return claim
      return `האם ${withoutEndPunctuation(text)}?`
    default:
      return claim
  }
}

// ---------------------------------------------------------------------------
// <meta name="keywords">
//
// Google ignores the tag and Bing treats stuffed lists as a spam signal, so the
// lists stay short (≤ KEYWORDS_MAX) and specific. Yandex still documents it as a
// possible relevance signal, and the RU audience is real (docs/seo.md, tier 6),
// which is why it exists at all. Strategy + tiers: Daatan/docs seo.md.
// ---------------------------------------------------------------------------

export type KeywordLocale = 'en' | 'he' | 'ru'

const KEYWORDS_MAX = 10

/** Site-wide set, per locale. Root layout uses `en`; `[locale]` pages pick theirs. */
export const GLOBAL_KEYWORDS: Record<KeywordLocale, readonly string[]> = {
  en: [
    'forecasting platform',
    'news forecasts',
    'prediction track record',
    'forecast accuracy',
    'calibrated forecasts',
    'Brier score',
    'forecaster leaderboard',
    'expert ratings',
    'who predicted correctly',
  ],
  he: [
    'פלטפורמת תחזיות',
    'תחזיות חדשות',
    'רקורד תחזיות',
    'דיוק תחזיות',
    'ציון ברייר',
    'דירוג חוזים',
    'דירוג מומחים',
    'מי חזה נכון',
  ],
  ru: [
    'платформа прогнозов',
    'прогнозы новостей',
    'точность прогнозов',
    'калиброванные прогнозы',
    'оценка Брайера',
    'рейтинг прогнозистов',
    'рейтинг экспертов',
    'кто предсказал правильно',
  ],
}

export function globalKeywords(locale: string): string[] {
  return [...(GLOBAL_KEYWORDS[locale as KeywordLocale] ?? GLOBAL_KEYWORDS.en)]
}

/** Per-forecast keywords that a page can carry on top of the locale globals. */
const PER_FORECAST_GLOBALS: Record<KeywordLocale, readonly string[]> = {
  en: ['forecast', 'prediction'],
  he: ['תחזית', 'חיזוי'],
  ru: ['прогноз', 'предсказание'],
}

// Capitalised words that are not entities when they stand alone.
const CLAIM_STOPWORDS = new Set([
  'a', 'an', 'the', 'will', 'by', 'on', 'in', 'at', 'of', 'to', 'for', 'and', 'or',
  'not', 'be', 'is', 'are', 'was', 'were', 'before', 'after', 'until', 'than', 'least',
  'end', 'more', 'less', 'no', 'yes', 'this', 'that', 'its', 'their', 'over',
  'under', 'january', 'february', 'march', 'april', 'may', 'june', 'july', 'august',
  'september', 'october', 'november', 'december', 'q1', 'q2', 'q3', 'q4',
  // Russian: sentence-initial verbs/particles and month names are capitalised too.
  'будет', 'будут', 'ли', 'станет', 'останется', 'сможет', 'к', 'в', 'до', 'на', 'по',
  'и', 'или', 'не', 'что', 'кто', 'когда', 'января', 'февраля', 'марта', 'апреля', 'мая',
  'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря',
])
// Lower-case connectors allowed *inside* a multi-word entity ("Winds of Winter").
const ENTITY_CONNECTORS = new Set(['of', 'the', 'and', 'de', 'la', 'al', 'von', 'van', 'du'])

/**
 * Proper-noun runs from a claim: consecutive capitalised tokens, optionally joined
 * by a connector ("George RR Martin", "The Winds of Winter", "Saudi Arabia").
 * Purely orthographic, so it does nothing useful for Hebrew (no case) — callers
 * fall back to tags there. Numbers and dates are dropped.
 */
export function extractClaimEntities(claim: string): string[] {
  const tokens = claim.replace(/[“”"'’(),;:!?]/g, ' ').split(/\s+/).filter(Boolean)
  const out: string[] = []
  let run: string[] = []
  let runStartsSentence = false
  const isCap = (t: string) => /^\p{Lu}/u.test(t) && !/\d/.test(t)
  const flush = () => {
    // Trailing connectors ("... of") and leading capitalised stopwords ("Will Saudi
    // Arabia") are sentence grammar, not part of the name. A leading "The" survives
    // inside a title ("The Winds of Winter") but not at sentence start ("The US").
    while (run.length && ENTITY_CONNECTORS.has(run[run.length - 1].toLowerCase())) run.pop()
    while (run.length) {
      const head = run[0].toLowerCase()
      if (!CLAIM_STOPWORDS.has(head)) break
      if (head === 'the' && !runStartsSentence) break
      run.shift()
    }
    if (run.length && !(run.length === 1 && run[0].length < 2)) {
      const phrase = run.join(' ')
      if (!out.includes(phrase)) out.push(phrase)
    }
    run = []
  }
  tokens.forEach((t, i) => {
    const bare = t.replace(/\.$/, '')
    if (isCap(bare)) {
      if (!run.length) runStartsSentence = i === 0
      run.push(bare)
    } else if (run.length && ENTITY_CONNECTORS.has(bare.toLowerCase())) {
      run.push(bare)
    } else {
      flush()
    }
  })
  flush()
  return out
}

/**
 * Keywords for one forecast page: tag names first (curated, highest signal),
 * then entities lifted from the claim(s) — pass the translated claim first and the
 * English one second so a RU page leads with Cyrillic names — then locale generics.
 * Deduped case-insensitively and capped, so a stuffed list is impossible.
 */
export function buildForecastKeywords(
  claimText: string | readonly string[],
  tags: ReadonlyArray<{ name: string }>,
  locale: string = 'en',
): string[] {
  const loc = (locale in PER_FORECAST_GLOBALS ? locale : 'en') as KeywordLocale
  const seen = new Set<string>()
  const out: string[] = []
  const push = (k: string) => {
    const v = k.trim()
    const key = v.toLowerCase()
    if (!v || seen.has(key) || out.length >= KEYWORDS_MAX) return
    seen.add(key)
    out.push(v)
  }
  tags.forEach((t) => push(t.name))
  const claims = typeof claimText === 'string' ? [claimText] : claimText
  claims.forEach((c) => extractClaimEntities(c).forEach(push))
  PER_FORECAST_GLOBALS[loc].forEach(push)
  return out
}
