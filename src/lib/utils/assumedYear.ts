/**
 * The author named a month but no year ("till June"), so the draft chose the year
 * (daatan#2586). The model reports such a date as `explicit_in_claim`, and
 * findUngroundedYears misses it whenever the chosen year is also the default horizon's,
 * so it is detected here from the input itself, without an LLM call.
 */

// What an author types, by month: English, Russian, Hebrew (with its glued prepositions),
// Esperanto. A name that is also an ordinary word ("may", "march") does no harm: it counts
// only when the draft's date falls in that month.
const MONTH_FORMS = [
  'jan(?:uary)?|январ\\p{L}{1,3}|[בלמוה]{0,2}ינואר|januaron?',
  'feb(?:ruary)?|феврал\\p{L}{1,3}|[בלמוה]{0,2}פברואר|februaron?',
  'mar(?:ch)?|март\\p{L}{0,2}|[בלמוה]{0,2}מר[ץס]|marton?',
  'apr(?:il)?|апрел\\p{L}{1,3}|[בלמוה]{0,2}אפריל|aprilon?',
  'may|ма(?:й|я|ю|е|ем)|[בלמוה]{0,2}מאי|majon?',
  'june?|июн\\p{L}{1,2}|[בלמוה]{0,2}יוני|junion?',
  'july?|июл\\p{L}{1,2}|[בלמוה]{0,2}יולי|julion?',
  'aug(?:ust)?|август\\p{L}{0,2}|[בלמוה]{0,2}אוגוסט|a[ŭu]guston?',
  'sept?(?:ember)?|сентябр\\p{L}{1,3}|[בלמוה]{0,2}ספטמבר|septembron?',
  'oct(?:ober)?|октябр\\p{L}{1,3}|[בלמוה]{0,2}אוקטובר|oktobron?',
  'nov(?:ember)?|ноябр\\p{L}{1,3}|[בלמוה]{0,2}נובמבר|novembron?',
  'dec(?:ember)?|декабр\\p{L}{1,3}|[בלמוה]{0,2}דצמבר|decembron?',
].map(forms => new RegExp(`(?<!\\p{L})(?:${forms})(?!\\p{L})`, 'iu'))

// "this year", "next year", "в следующем году", "בשנה הבאה", "venontjare".
const YEAR_WORD_RE = /year|jar[oe]|(?<!\p{L})год|(?<!\p{L})[בהלמ]?שנ[הת]/iu

// Closer than this, the nearest such month is what anyone means.
const MIN_DAYS_AHEAD = 60

/** The month the author named (0-11), in the other year they could have meant. */
export type AssumedYear = { month: number; otherYear: number }

export function findAssumedYear(userInput: string, resolveByDatetime: string, now: Date): AssumedYear | null {
  const resolveBy = new Date(resolveByDatetime)
  if (Number.isNaN(resolveBy.getTime())) return null
  if (resolveBy.getTime() - now.getTime() < MIN_DAYS_AHEAD * 86_400_000) return null

  const month = resolveBy.getUTCMonth()
  const following = (month + 1) % 12
  // "Before June" resolves on May 31, so the month after the date counts as named too.
  const named = [month, following].find(m => MONTH_FORMS[m].test(userInput))
  if (named === undefined) return null

  const year = resolveBy.getUTCFullYear() + (named < month ? 1 : 0)
  if (userInput.includes(String(year)) || new RegExp(`['’]${year % 100}\\b`).test(userInput)) return null
  if (YEAR_WORD_RE.test(userInput)) return null

  // The draft normally takes the nearest one; if it skipped a year, that one is the alternative.
  const yearEarlier = new Date(resolveBy)
  yearEarlier.setUTCFullYear(resolveBy.getUTCFullYear() - 1)
  return { month: named, otherYear: yearEarlier > now ? year - 1 : year + 1 }
}
