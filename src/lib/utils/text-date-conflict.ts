import { formatDisplayDate } from '@/lib/utils/date'
import { isDeadlineDivergent } from '@/lib/utils/deadline-divergence'
import { extractDatesFromClaimText, findClaimTextDeadlineMismatch } from '@/lib/utils/extractDatesFromText'

export interface TextDateConflict {
  field: 'claim' | 'rules'
  /** The deadline that text names. */
  date: Date
}

interface ForecastDates {
  claimText?: string | null
  resolutionRules?: string | null
  resolveByDatetime: Date
}

/**
 * The claim or the rules name a deadline, and none they name is the resolution date
 * (daatan#2734). The rules decide the outcome, so such a forecast asks one question and is
 * scored on another. "Before December 31" against December 31 is within the tolerance.
 * Reads English only: check the English version of a translated text.
 */
export function findTextDateConflict(f: ForecastDates, now: Date = new Date()): TextDateConflict | null {
  for (const [field, text] of [['claim', f.claimText], ['rules', f.resolutionRules]] as const) {
    const dates = text ? extractDatesFromClaimText(text) : []
    if (dates.length > 0 && dates.every((d) => isDeadlineDivergent(d, f.resolveByDatetime, now))) {
      return { field, date: dates[0] }
    }
  }
  return null
}

/**
 * The resolution date that would settle a conflict: a future date the claim or the rules name,
 * which both of them accept. Null when nothing is in conflict, when no date suits both, or when
 * several do and only the author can choose (daatan#2762). Reads English only.
 */
export function deadlineThatAgrees({ claimText, resolutionRules, resolveByDatetime }: ForecastDates, now: Date = new Date()): Date | null {
  const accepted = (by: Date) =>
    !(claimText && findClaimTextDeadlineMismatch(claimText, by))
    && !findTextDateConflict({ claimText, resolutionRules, resolveByDatetime: by }, now)
  if (accepted(resolveByDatetime)) return null
  const named = [claimText, resolutionRules].flatMap((text) => (text ? extractDatesFromClaimText(text) : []))
  const fits = new Map(named.filter((d) => d > now && accepted(d)).map((d) => [d.getTime(), d]))
  return fits.size === 1 ? [...fits.values()][0] : null
}

export function textDateConflictMessage({ field, date }: TextDateConflict, resolveByDatetime: Date): string {
  return `${field === 'rules' ? 'The resolution rules say' : 'The claim says'} ${formatDisplayDate(date)}, ` +
    `but the resolution date is ${formatDisplayDate(resolveByDatetime)}. Change one of them so they agree.`
}

/** Thrown when an edit would leave the dates in conflict; the route answers 400 with the message. */
export class ForecastDateConflictError extends Error {
  constructor(readonly conflict: TextDateConflict, readonly resolveByDatetime: Date) {
    super(textDateConflictMessage(conflict, resolveByDatetime))
    this.name = 'ForecastDateConflictError'
  }
}
