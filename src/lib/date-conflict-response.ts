import type { NextResponse } from 'next/server'
import { apiError } from '@/lib/api-error'
import { createLogger } from '@/lib/logger'
import { deadlineThatAgrees, textDateConflictMessage, type TextDateConflict } from '@/lib/utils/text-date-conflict'

const log = createLogger('date-conflict')

/** The refusal of a forecast whose text and resolution date name different deadlines. Logged,
 *  because the refused text is stored nowhere; carries the dates so the page can word it in the
 *  author's language (daatan#2762). */
export function dateConflictError(
  conflict: TextDateConflict,
  resolveByDatetime: Date,
  texts: { claimText?: string | null; resolutionRules?: string | null },
  ctx: { route: string; userId?: string; predictionId?: string },
  status = 400,
): NextResponse {
  const dateConflict = {
    field: conflict.field,
    date: conflict.date.toISOString(),
    resolveByDatetime: resolveByDatetime.toISOString(),
    suggestedDate: deadlineThatAgrees({ ...texts, resolveByDatetime })?.toISOString() ?? null,
  }
  log.warn({ ...ctx, ...dateConflict }, 'Forecast refused: its text and resolution date disagree')
  return apiError(textDateConflictMessage(conflict, resolveByDatetime), status, undefined, { dateConflict })
}
