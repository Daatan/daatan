import { llmService } from './index'
import { prisma } from '@/lib/prisma'
import { createLogger } from '@/lib/logger'
import { forStage } from '@/lib/llm/stageModels'
import { fillPrompt, promptTemplate } from './bedrock-prompts'

const log = createLogger('headline')

/**
 * Short card headline for a forecast (daatan#1814). The claim is the testable
 * statement — date, threshold, polarity — and runs up to 500 chars, so a feed card
 * clipped it mid-sentence (#1805). The headline is a self-contained one-sentence label
 * (about 5-10 words, two mobile lines at most) shown above the claim on cards; the claim
 * stays canonical everywhere voting or resolution happens.
 * Future tense (#1823): present-tense headlinese ("Russia unblocks Telegram") read as
 * news, worst once translated ("רוסיה מתירה את טלגרם").
 *
 * Nullable by design: no headline means the card shows the claim exactly as before.
 * NULL = not generated yet, or the LLM failed; '' = generated but rejected by the guards
 * below. Neither is ever filled in for an already-published forecast: the backfill cron
 * is off, so those cards keep showing the claim.
 */
// Two lines of a phone card. Measured in the real card: the title column is only ~250-265px
// wide (the chevron takes the rest), so ~60 chars is the most that wraps to two lines at
// 360-375px, and 80 wrapped to three. The `prediction.headline` column is VarChar(80).
export const HEADLINE_MAX_CHARS = 60
export const HEADLINE_MAX_WORDS = 12
// 10 s lost 2-5 of 168 headlines on gemini-3.8-flash, whose slow tail is longer (#1763).
const HEADLINE_TIMEOUT_MS = 20_000
// The polarity retry runs 8-19s on prod (thinking on the longer prompt), so 10s threw away
// correct retries (#1831). Every caller is background or batch work, so the wait is unseen.
const HEADLINE_RETRY_TIMEOUT_MS = 40_000

/** The prompt (`headline` in the registry) for one claim; `hint` replaces its closing "Headline:" on a retry. */
export function headlinePrompt(claim: string, hint = ''): string {
  const base = fillPrompt(promptTemplate('headline'), { claim })
  return hint ? base.replace(/Headline:$/, () => hint) : base
}

// English-canonical claims (createForecast canonicalizes), so English negation cues.
const NEGATION = /\b(not|no|never|none|zero|neither|nor|without|fails?|miss(?:es)?|won't|isn't|aren't|doesn't|don't|didn't|cannot|can't)\b|n't\b/i

/**
 * A headline that drops or adds a negation would show the opposite of what people
 * vote on — #1802's failure class (generated text losing "will not"), on the most
 * visible line of the card. Reject rather than risk it; the card falls back to the
 * claim. Questions carry no polarity, so they skip the check.
 */
export function polarityMatches(claim: string, headline: string): boolean {
  if (claim.trim().endsWith('?')) return true
  return NEGATION.test(claim) === NEGATION.test(headline)
}

/** Years named in the text; a season ("2026-27", "2026/2027") names both of its years. */
function yearsIn(text: string): string[] {
  const seasons = [...text.matchAll(/\b((?:19|20)\d{2})[-–/](\d{2})\b/g)].map((m) => m[1].slice(0, 2) + m[2])
  return [...text.matchAll(/(?<![$€£₪\d,.])(?:19|20)\d{2}(?![\d%]|[,.]\d)/g)].map((m) => m[0]).concat(seasons)
}

/**
 * Years the headline names and the claim does not (#2644): "by December 31, 2026" came back
 * as "by 2027", which reads as a deadline a year later than the forecast's.
 */
export function yearsNotInClaim(claim: string, headline: string): string[] {
  const known = new Set(yearsIn(claim))
  return [...new Set(yearsIn(headline))].filter((y) => !known.has(y))
}

/**
 * "by December 31, 2027" shortened to "by 2027" reads as "before 2027", a year early (#2644).
 * Says "by end of 2027" instead, when the claim's deadline is the end of that year and the
 * longer form still fits the card.
 */
export function sayEndOfYear(claim: string, headline: string): string {
  const fixed = headline.replace(/\b(by) ((?:19|20)\d{2})(?![-–/\d])/gi, (whole, by: string, year: string) => {
    const endsThen = new RegExp(`\\b(?:Dec(?:ember|\\.)? 31(?:st)?,? |31(?:st)? Dec(?:ember|\\.)? |end of )${year}\\b`, 'i')
    return endsThen.test(claim) ? `${by} end of ${year}` : whole
  })
  return tooLong(fixed) ? headline : fixed
}

/** Leading emoji marker (the "🤖 " on bot forecasts), kept on the headline too. */
const LEADING_EMOJI = /^([\p{Emoji_Presentation}\p{Extended_Pictographic}]+)\s*/u

function clean(raw: string): string {
  return raw
    .split('\n')[0]
    .replace(/^headline:\s*/i, '')
    .replace(/^["'“”«»]+|["'“”«»]+$/g, '')
    .replace(/[.。]+$/, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Appended on the one retry after a polarity mismatch (#1831): the regex guard rejects
 * correct paraphrases that move the negation ("less than a full term" → "won't serve full
 * term", "no longer display" → "drop"), so ask once more to keep the claim's own wording.
 * The guard still checks the retry; nothing it rejects gets through.
 */
export function polarityRetryHint(rejected: string): string {
  return fillPrompt(promptTemplate('headline-polarity-retry'), { rejected })
}

/** Appended on the one retry after a headline named a year the claim does not (#2644). */
export function yearRetryHint(rejected: string, years: string[]): string {
  return fillPrompt(promptTemplate('headline-year-retry'), { rejected, years: years.join(', ') })
}

/**
 * Appended on the one retry after an over-long headline. Discarding it would leave the card
 * on the full claim, so ask once for a tighter version that keeps what the forecast hinges on.
 */
export function shortenRetryHint(rejected: string): string {
  return fillPrompt(promptTemplate('headline-shorten-retry'), {
    rejected,
    words: rejected.split(' ').length,
    chars: rejected.length,
    maxWords: HEADLINE_MAX_WORDS,
    maxChars: HEADLINE_MAX_CHARS,
  })
}

function tooLong(headline: string): boolean {
  return headline.split(' ').length > HEADLINE_MAX_WORDS || headline.length > HEADLINE_MAX_CHARS
}

/** The headline; '' when a guard rejects the output; null when the model fails or times out. */
export async function generateHeadline(claimText: string): Promise<string | null> {
  const emoji = claimText.match(LEADING_EMOJI)?.[1]
  const claim = claimText.replace(LEADING_EMOJI, '').trim()
  if (!claim) return null

  const attempt = async (hint = ''): Promise<string | null> => {
    const prompt = headlinePrompt(claim, hint)
    const generation = llmService
      .generateContent({ ...forStage('headline'), prompt })
      .then((res) => clean(res.text))
    const ms = hint ? HEADLINE_RETRY_TIMEOUT_MS : HEADLINE_TIMEOUT_MS
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))
    return Promise.race([generation, timeout])
  }

  try {
    let headline = await attempt()
    if (headline === null) {
      log.warn({ claim }, 'headline: timed out')
      return null
    }
    if (headline.length >= 2 && !polarityMatches(claim, headline)) {
      log.info({ claim, headline }, 'headline: polarity differs from claim, retrying once')
      const retry = await attempt(polarityRetryHint(headline))
      if (retry !== null) headline = retry
    }
    const strayYears = yearsNotInClaim(claim, headline)
    if (strayYears.length > 0) {
      log.info({ claim, headline, strayYears }, 'headline: names a year the claim does not, retrying once')
      const retry = await attempt(yearRetryHint(headline, strayYears))
      if (retry !== null) headline = retry
    }
    if (headline.length < 2) {
      log.warn({ claim }, 'headline: empty, discarded')
      return ''
    }
    if (tooLong(headline)) {
      log.info({ claim, headline }, 'headline: too long, retrying once')
      const retry = await attempt(shortenRetryHint(headline))
      if (retry !== null) headline = retry
      if (headline.length < 2 || tooLong(headline)) {
        log.warn({ claim, headline }, 'headline: too long, discarded')
        return ''
      }
    }
    if (!polarityMatches(claim, headline)) {
      log.warn({ claim, headline }, 'headline: polarity differs from claim, discarded')
      return ''
    }
    if (yearsNotInClaim(claim, headline).length > 0) {
      log.warn({ claim, headline }, 'headline: names a year the claim does not, discarded')
      return ''
    }
    headline = sayEndOfYear(claim, headline)
    return emoji ? `${emoji} ${headline}` : headline
  } catch (err) {
    log.warn({ err, claim }, 'headline: generation failed')
    return null
  }
}

/**
 * Generate and store the headline for a forecast. Fire-and-forget at the call sites,
 * like embedAndStoreForecast. The write is conditional on the claim being unchanged,
 * so a slow generation can't attach a headline to a claim edited in the meantime.
 */
export async function generateAndStoreHeadline(id: string, claimText: string): Promise<'stored' | 'rejected' | 'failed'> {
  const headline = await generateHeadline(claimText)
  if (headline === null) return 'failed'
  await prisma.prediction.updateMany({ where: { id, claimText }, data: { headline } })
  return headline ? 'stored' : 'rejected'
}
