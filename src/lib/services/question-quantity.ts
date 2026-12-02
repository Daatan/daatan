/**
 * Question-side threshold parse (daatan#2176, Oracle 1.5 Phase 2 item 2.5).
 *
 * Reads the numeric bar a threshold-shaped question sets ("Brent crude will
 * reach or exceed $130 per barrel…") out of the question text, as
 * `{comparator, value, unit, value_hi?}`. That is the same shape as retro's
 * claim-side `quantity` and `tm.threshold_compare.QuestionThreshold`. Sent to
 * retro as `question_quantity` on `/forecast` and `/pool/aggregate`. Its only
 * reader there is confusion-flag rule 2 (`stance_vs_quantity`), which is
 * log-only. Nothing in the estimate reads it.
 *
 * **Precision over recall.** A wrong bar makes rule 2 report contradictions
 * that are not in the claim, and a missing bar only makes it abstain. So every
 * ambiguity returns null with a reason: two bars in one sentence, a bare year,
 * a time span, a bar whose unit the sentence never names. The reasons are
 * logged as `question_quantity_miss`. No LLM fallback: Mark, 2026-11-29, unless
 * an estimate starts reading rule 2.
 *
 * Conventions, fixed here so a reader does not have to infer them:
 * - "reach", "hit", "cross" and "reach or exceed" mean `>=`. The bar itself
 *   counts, which is how these questions resolve. So do the verbs with no
 *   comparator, "earn", "achieve" and "attain" ("earn 30,000 shekels"), and
 *   "reach/achieve a <noun> of N" ("a FIDE standard rating of 2800", "a net
 *   worth of $1 trillion"), where the noun is the unit when N has none. Not
 *   when the noun names an extreme or a rank ("a low of $50,000", "a record
 *   of 80%", "a ranking of 5"): a low falls to N and a rank wins at or below
 *   it, so `>=` would point the wrong way. Those keep the comparator-less
 *   reading and stay unparsed.
 * - "At least 4 of the seven Millennium Prize Problems" counts the subset:
 *   `>= 4 Millennium Prize Problems`. With no noun after "of the seven" it
 *   stays unparsed (`k_of_n`).
 * - A bare count ("will exceed 25,000") takes its unit from "the number of X"
 *   earlier in the sentence ("immigrants"). Without one it stays `no_unit`.
 * - "over", "more than", "exceed" and "above" mean `>`.
 * - A currency symbol becomes an ISO code (`$` → `USD`). A magnitude stays in
 *   the unit, unscaled ("$1 trillion" → `1 / "trillion USD"`), matching how
 *   the extractor writes claims. Only "k" is folded ("$100k" → `100000 USD`).
 *   Neither side is normalised, so a scale mismatch makes retro's unit check
 *   abstain rather than guess.
 * - A negated bar ("will not exceed $100") is left unparsed (`negated`).
 * - Rank phrasing ("top 10") and comparatives with no number ("more popular
 *   than…") have no bar, so they return null.
 *
 * A pure function of the exact string sent to retro as `question`.
 */
import { ClaimArchetype } from '@prisma/client'
import { createLogger } from '@/lib/logger'

const log = createLogger('question-quantity')

export type QuestionQuantity = {
  comparator: '=' | '<' | '<=' | '>' | '>=' | 'between'
  value: number
  unit: string
  value_hi?: number
}

export type QuestionQuantityMiss =
  | 'no_bar'
  | 'multiple_bars'
  | 'k_of_n'
  | 'year_like'
  | 'time_span'
  | 'no_unit'
  | 'negated'

export type QuestionQuantityParse =
  | { quantity: QuestionQuantity; reason: null }
  | { quantity: null; reason: QuestionQuantityMiss }

type Comparator = QuestionQuantity['comparator']

// Longest phrases first within each group. The prefix scan picks the match that
// starts earliest, so "reach or exceed" wins over "exceed" anyway. The order
// only matters for phrases that start at the same position.
const PREFIX_COMPARATORS: Array<[RegExp, Comparator]> = [
  [/reach(?:es)?\s+or\s+exceed(?:s)?/, '>='],
  [/at\s+least/, '>='],
  [/no\s+(?:less|fewer)\s+than/, '>='],
  [/a\s+minimum\s+of/, '>='],
  [/(?:reach(?:es)?|hit(?:s)?|cross(?:es)?(?:\s+the)?|(?:rise|climb)s?\s+to|earn(?:s)?|achieve(?:s)?|attain(?:s)?)/, '>='],
  [/at\s+most/, '<='],
  [/no\s+(?:more|higher)\s+than/, '<='],
  [/a\s+maximum\s+of/, '<='],
  [/(?:more|greater|higher)\s+than/, '>'],
  [/(?:over|above|exceed(?:s|ing)?|surpass(?:es)?)/, '>'],
  [/(?:less|fewer|lower)\s+than/, '<'],
  [/(?:below|under)/, '<'],
  [/exactly/, '='],
]

const POSTFIX_COMPARATORS: Array<[RegExp, Comparator]> = [
  [/^\s*or\s+(?:more|higher|above|greater)\b/, '>='],
  [/^\s*or\s+(?:less|fewer|lower|below)\b/, '<='],
]

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
}

// Attached abbreviations ("$100k", "$2bn") only count after a currency symbol.
// Without one, "100 m" is as likely metres as millions. "k" folds into the value;
// the others become the same word magnitude the extractor writes.
const ATTACHED_MAGNITUDES: Record<string, string> = { m: 'million', bn: 'billion', b: 'billion' }

const CURRENCY_SYMBOLS: Record<string, string> = { '$': 'USD', '€': 'EUR', '£': 'GBP', '₪': 'ILS' }
const CURRENCY_WORDS: Record<string, string> = {
  dollar: 'USD', dollars: 'USD', usd: 'USD',
  shekel: 'ILS', shekels: 'ILS', nis: 'ILS', ils: 'ILS',
  euro: 'EUR', euros: 'EUR', eur: 'EUR',
}

// Words that end a unit phrase. The unit is the noun phrase right after the
// number ("8 goals", "500,000,000 registered users"), and these are where the
// sentence moves on to the date, the venue or the comparison.
const UNIT_STOP = new Set([
  'by', 'in', 'on', 'before', 'after', 'at', 'during', 'from', 'of', 'than', 'the',
  'and', 'or', 'will', 'for', 'to', 'as', 'within', 'until', 'when', 'if', 'compared',
  'according', 'between', 'among', 'is', 'are', 'was', 'be', 'that', 'which', 'with',
  'mark', 'level', 'threshold',
])

// "reach a FIDE standard rating of 2800", "achieve a net worth of $1 trillion": the
// bar sits after "of", and the noun before it names what is measured.
const VERB_OF_BAR = /(?:^|[^\w])(?:reach(?:es)?|achieve(?:s)?|attain(?:s)?|hit(?:s)?|earn(?:s)?)\s+(?:a|an|the)\s+((?:[A-Za-z][\w'-]*\s+){0,3}?[A-Za-z][\w'-]*)\s+of\s+$/i

// "4 of the seven …", "2 out of 5 …": the bar counts a subset of what follows.
// The direction of "reach a low of N" or "achieve a ranking of N" is not `>=`.
const EXTREME_OR_RANK = /\b(?:lows?|highs?|peaks?|bottoms?|tops?|max(?:imum)?|min(?:imum)?|records?|troughs?|floors?|ceilings?|rank(?:ing)?s?|positions?|places?|seeds?|standings?)\b/i
const K_OF_N = /^\s+(?:out\s+)?of\s+(?:the\s+)?(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/i

/** The noun of "the number of X" before the bar: the unit of a bare count. */
function countedSubject(before: string): string | null {
  const m = /\bnumber\s+of(?=\s)/i.exec(before)
  return m ? unitAfter(before.slice(m.index + m[0].length), null).unit || null : null
}

const TIME_UNITS = /^(?:years?|months?|weeks?|days?|hours?|minutes?|seconds?|decades?|centuries)$/

const NUMBER_RE = new RegExp(
  String.raw`(?:([$€£₪])\s?)?` +
    String.raw`(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|` +
    Object.keys(NUMBER_WORDS).join('|') +
    String.raw`)` +
    String.raw`(?:(k|bn|m|b)\b|\s(thousand|million|billion|trillion)\b)?` +
    String.raw`(\s?%|\s(?:percent|per\s+cent)\b)?`,
  'gi',
)

type Candidate = { comparator: Comparator; value: number; unit: string; start: number }

function prefixComparator(before: string): Comparator | null {
  const tail = before.toLowerCase()
  let best: { index: number; comparator: Comparator } | null = null
  for (const [re, comparator] of PREFIX_COMPARATORS) {
    const m = new RegExp(String.raw`(?:^|[^\w])(` + re.source + String.raw`)\s+$`).exec(tail)
    if (!m) continue
    const index = m.index + m[0].indexOf(m[1])
    if (best === null || index < best.index) best = { index, comparator }
  }
  return best?.comparator ?? null
}

/** The noun phrase after the number, and where it ends. At most three words;
 *  "per <word>" is kept as one unit ("children per woman", "USD per barrel"). */
function unitAfter(after: string, currency: string | null): { unit: string; consumed: number } {
  const words: string[] = []
  const re = /^\s+([A-Za-z][A-Za-z'-]*)/
  let rest = after
  let consumed = 0
  while (words.length < 3) {
    const m = re.exec(rest)
    if (!m) break
    const word = m[1]
    const lower = word.toLowerCase()
    if (lower === 'per') {
      const next = re.exec(rest.slice(m[0].length))
      if (!next || UNIT_STOP.has(next[1].toLowerCase())) break
      words.push('per', next[1])
      consumed += m[0].length + next[0].length
      rest = rest.slice(m[0].length + next[0].length)
      continue
    }
    // With a currency symbol the unit is the currency, optionally "per X".
    // Other words after "$450" belong to the sentence, not the unit.
    if (currency !== null) break
    if (UNIT_STOP.has(lower) || /ly$/.test(lower)) break
    words.push(word)
    consumed += m[0].length
    rest = rest.slice(m[0].length)
  }
  return { unit: words.join(' '), consumed }
}

function parseNumber(raw: string): number {
  const word = NUMBER_WORDS[raw.toLowerCase()]
  return word ?? Number(raw.replace(/,/g, ''))
}

export function parseQuestionQuantity(question: string): QuestionQuantityParse {
  const text = question.replace(/\s+/g, ' ').trim()

  const between = /\bbetween\s+([$€£₪])?(\d[\d,]*(?:\.\d+)?)(?:\s*(%))?\s+and\s+([$€£₪])?(\d[\d,]*(?:\.\d+)?)(?:\s*(%))?/i.exec(text)

  const candidates: Candidate[] = []
  let sawKOfN = false
  let sawYear = false
  let sawTimeSpan = false
  let sawNoUnit = false
  let sawNegated = false

  for (const m of text.matchAll(NUMBER_RE)) {
    const start = m.index ?? 0
    const end = start + m[0].length
    const [, symbol, numRaw, attached, wordMag, percent] = m
    // Inside a word ("DDR5-6000", "32GB") or a range ("aged 6-18"): not a bar.
    const prev = text[start - 1] ?? ''
    const next = text[end] ?? ''
    if (/[\w-]/.test(prev) || /[\w-]/.test(next)) continue

    const before = text.slice(0, start)
    const afterNumber = text.slice(end)
    const verbMatch = VERB_OF_BAR.exec(before)
    const verbOf = verbMatch && !EXTREME_OR_RANK.test(verbMatch[1]) ? verbMatch : null
    let comparator = prefixComparator(before) ?? (verbOf ? '>=' : null)

    let value = parseNumber(numRaw)
    if (!Number.isFinite(value)) continue
    const currency = symbol ? CURRENCY_SYMBOLS[symbol] : null
    // A magnitude stays in the UNIT, unscaled, because that is how the extractor
    // writes the claim side ("1 / trillion USD", "5 / million graduates", prod
    // 2026-11-14). retro compares units exactly, so folding "$1 trillion" into
    // 1e12 USD would abstain against every claim stated in trillions.
    let magnitude: string | null = wordMag ? wordMag.toLowerCase() : null
    if (attached) {
      if (!currency) continue
      const a = attached.toLowerCase()
      if (a === 'k') value *= 1e3
      else magnitude = ATTACHED_MAGNITUDES[a]
    }

    let unit: string
    let consumed = 0
    if (percent) {
      unit = 'percent'
    } else {
      const u = unitAfter(afterNumber, currency)
      consumed = u.consumed
      let noun = u.unit
      // "1,000 or more users" (#2440): the comparator sits between the number and its noun.
      // `consumed` stays 0, so the comparator itself is still read below.
      if (noun === '' && currency === null) {
        const postfixMatch = POSTFIX_COMPARATORS.map(([re]) => re.exec(afterNumber)).find((pm) => pm !== null)
        if (postfixMatch) noun = unitAfter(afterNumber.slice(postfixMatch[0].length), null).unit
      }
      const first = noun.split(' ')[0]?.toLowerCase() ?? ''
      if (currency) {
        unit = noun ? `${currency} ${noun}` : currency
      } else if (CURRENCY_WORDS[first]) {
        unit = [CURRENCY_WORDS[first], ...noun.split(' ').slice(1)].join(' ')
      } else {
        unit = noun
      }
      // A bar with no unit of its own measures the noun the sentence already named.
      if (unit === '') unit = verbOf?.[1] ?? countedSubject(before) ?? ''
      if (magnitude && unit) unit = `${magnitude} ${unit}`
    }

    let postfix: Comparator | null = null
    for (const [re, c] of POSTFIX_COMPARATORS) {
      if (re.test(afterNumber.slice(consumed))) postfix = c
    }
    if (comparator === null) comparator = postfix
    if (comparator === null) continue

    // "Will not exceed $100": YES means the opposite side of the bar. Inverting the
    // comparator would be a guess about scope ("not ... at least once"), so the
    // question is left unparsed instead.
    if (/\b(?:not|never|no\s+longer|fail(?:s|ed)?\s+to)\b|n't\b/i.test(before.slice(-60))) {
      sawNegated = true
      continue
    }
    // "At least 4 of the seven problems": the unit is what the subset is taken from.
    const kOfN = K_OF_N.exec(afterNumber)
    if (kOfN) {
      unit = unitAfter(afterNumber.slice(kOfN[0].length), null).unit
      if (unit === '') {
        sawKOfN = true
        continue
      }
    }
    if (!currency && !percent && !magnitude && unit === '' && Number.isInteger(value) && value >= 1900 && value <= 2100) {
      sawYear = true
      continue
    }
    if (TIME_UNITS.test(unit.split(' ')[0]?.toLowerCase() ?? '')) {
      sawTimeSpan = true
      continue
    }
    if (unit === '') {
      sawNoUnit = true
      continue
    }
    candidates.push({ comparator, value, unit, start })
  }

  if (between && candidates.length === 0) {
    const lo = Number(between[2].replace(/,/g, ''))
    const hi = Number(between[5].replace(/,/g, ''))
    const sym = between[1] ?? between[4]
    const pct = between[3] ?? between[6]
    const currency = sym ? CURRENCY_SYMBOLS[sym] : null
    const after = text.slice(between.index + between[0].length)
    const noun = unitAfter(after, currency).unit
    const unit = pct ? 'percent' : currency ? [currency, noun].filter(Boolean).join(' ') : noun
    if (hi > lo && unit && !TIME_UNITS.test(unit.split(' ')[0].toLowerCase())) {
      return { quantity: { comparator: 'between', value: lo, value_hi: hi, unit }, reason: null }
    }
  }

  const distinct = new Map<string, Candidate>()
  for (const c of candidates) distinct.set(`${c.comparator}|${c.value}|${c.unit.toLowerCase()}`, c)
  if (distinct.size > 1) return { quantity: null, reason: 'multiple_bars' }
  if (distinct.size === 1) {
    const [c] = distinct.values()
    return { quantity: { comparator: c.comparator, value: c.value, unit: c.unit }, reason: null }
  }
  if (sawNegated) return { quantity: null, reason: 'negated' }
  if (sawKOfN) return { quantity: null, reason: 'k_of_n' }
  if (sawTimeSpan) return { quantity: null, reason: 'time_span' }
  if (sawYear) return { quantity: null, reason: 'year_like' }
  if (sawNoUnit) return { quantity: null, reason: 'no_unit' }
  return { quantity: null, reason: 'no_bar' }
}

/** The `question_quantity` request field, or undefined to omit it.
 *
 *  Only THRESHOLD questions are parsed. Other archetypes carry numbers too
 *  ("by 2027", "at least one country"), but their stance is not a comparison
 *  against a bar, so rule 2 has nothing to check. A miss is logged with its
 *  reason. Those lines are the denominator for deciding whether an LLM
 *  fallback is worth adding (daatan#2176). */
export function questionQuantityParam(
  question: string | null | undefined,
  archetype: ClaimArchetype | null | undefined,
  predictionId?: string | null,
): QuestionQuantity | undefined {
  if (archetype !== ClaimArchetype.THRESHOLD || !question) return undefined
  const parsed = parseQuestionQuantity(question)
  if (parsed.quantity) return parsed.quantity
  log.info({ reason: parsed.reason, predictionId: predictionId ?? null }, 'question_quantity_miss')
  return undefined
}

/** Spread-ready form for a request body: `{ question_quantity }` or `{}`. */
export function withQuestionQuantity(
  question: string | null | undefined,
  archetype: ClaimArchetype | null | undefined,
  predictionId?: string | null,
): { question_quantity?: QuestionQuantity } {
  const quantity = questionQuantityParam(question, archetype, predictionId)
  return quantity ? { question_quantity: quantity } : {}
}
