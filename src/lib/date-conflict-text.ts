import type { DateConflictBody } from '@/lib/api-error'
import { formatDisplayDate } from '@/lib/utils/date'

/** A date-conflict refusal in the reader's language, or null for any other error.
 *  `t` reads the `forecast` namespace. */
export function dateConflictText(
  body: { dateConflict?: DateConflictBody } | null | undefined,
  t: (key: 'rulesDeadlineWarning' | 'claimDeadlineConflict', values: Record<string, string>) => string,
  locale: string,
): string | null {
  const conflict = body?.dateConflict
  if (!conflict) return null
  const date = formatDisplayDate(conflict.date, locale)
  const resolveBy = formatDisplayDate(conflict.resolveByDatetime, locale)
  return conflict.field === 'rules'
    ? t('rulesDeadlineWarning', { rulesDate: date, resolveBy })
    : t('claimDeadlineConflict', { claimDate: date, resolveBy })
}
