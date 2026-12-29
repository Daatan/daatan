import { formatDisplayDate } from '@/lib/utils/date'
import { isDeadlineDivergent } from '@/lib/utils/deadline-divergence'
import { extractDatesFromClaimText } from '@/lib/utils/extractDatesFromText'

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
