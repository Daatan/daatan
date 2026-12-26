import { parsePublished } from './timeline'
import type { PoolReport } from './types'

/**
 * How precise a retro question may be, as far as code can tell (daatan#2237): a count, amount or
 * measure the outcome revealed makes the question a lottery. The judge prompt already forbids one;
 * this is the check for when it writes one anyway. It only marks the draft on /admin/approvals:
 * code cannot tell such a figure from a threshold people argued about ("a 10% correction").
 */

const WORD_NUMBERS: Record<string, number> = {
  two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
  thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
}

const MONTH = /^\s+(January|February|March|April|May|June|July|August|September|October|November|December)\b/

/** A line that matters by itself: a figure beside one of these words may stay. */
const THRESHOLD_WORD = /\b(majority|quorum|record)\b/i

interface Figure {
  value: number
  /** As written. */
  text: string
  /** A date, a year, part of a name ("S&P 500") or a known set ("the two sides"): not a finding. */
  label: boolean
}

/** Numbers written in digits or words. Ordinals and compounds ("H200", "two-state") are not read. */
function figures(text: string): Figure[] {
  const found: Figure[] = []
  const pattern = new RegExp(`(?<![\\w.,-])(\\d+(?:[.,]\\d+)*|(?:${Object.keys(WORD_NUMBERS).join('|')})(?![\\w-]))(?!\\d|-|st\\b|nd\\b|rd\\b|th\\b|s\\b)`, 'gi')
  for (const m of text.matchAll(pattern)) {
    const word = WORD_NUMBERS[m[1].toLowerCase()]
    const value = word ?? Number(m[1].replace(/,/g, ''))
    const after = text.slice(m.index + m[1].length)
    const year = word === undefined && /^(19|20)\d\d$/.test(m[1])
    const afterName = word === undefined && /\b[A-Z][\w&.]*\s$/.test(text.slice(0, m.index))
    const knownSet = word !== undefined && /\b(the|these|those)\s$/i.test(text.slice(0, m.index))
    found.push({ value, text: m[1], label: year || afterName || knownSet || MONTH.test(after) })
  }
  return found
}

/**
 * The figures in the question that the outcome may have revealed. A figure stays when the
 * question names a threshold that matters by itself, or when a report dated before the event day
 * already carried it, which makes it a number expected beforehand.
 */
export function unneededFigures(claimText: string, reports: PoolReport[], eventDay: string): string[] {
  const claim = claimText.replace(/\{DEADLINE\}/g, '')
  if (THRESHOLD_WORD.test(claim)) return []
  const expected = new Set(
    reports
      .filter((r) => {
        const day = parsePublished(r.publishedDate)?.toISOString().slice(0, 10)
        return day !== undefined && day < eventDay
      })
      .flatMap((r) => figures(`${r.claim} ${r.quote ?? ''}`).map((f) => f.value)),
  )
  return figures(claim)
    .filter((f) => !f.label && !expected.has(f.value))
    .map((f) => f.text)
}

/**
 * The same for a saved draft, from the reports frozen on its retro row. It reads the claim as it
 * is now, so rewriting the question clears the mark. Empty for a row without readable reports.
 */
export function draftFigures(claimText: string, retro: { eventDate: Date | null; evidence: unknown }): string[] {
  const reports = (retro.evidence as { reports?: unknown } | null)?.reports
  if (!retro.eventDate || !Array.isArray(reports)) return []
  const pool = reports.map((r: Partial<PoolReport> | null): PoolReport => ({
    url: r?.url ?? '', source: r?.source ?? null, publishedDate: r?.publishedDate ?? null, claim: r?.claim ?? '', quote: null,
  }))
  return unneededFigures(claimText, pool, retro.eventDate.toISOString().slice(0, 10))
}
