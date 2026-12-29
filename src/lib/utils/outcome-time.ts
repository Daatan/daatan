import { z } from 'zod'
import { effectiveDeadline } from '@/lib/utils/early-resolution'

/**
 * When a forecast's outcome became publicly known, as the resolver answers it in the resolve
 * form (daatan#2739). Sources are credited only for articles published before that moment, so a
 * scored BINARY resolution must carry one of these answers.
 */
export const outcomeTimeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('event'),
    // Must carry an explicit offset: a bare local time is exactly the ambiguity this guards.
    at: z.string().datetime({ offset: true }),
    url: z.string().url(),
  }),
  z.object({ kind: z.literal('deadline') }),
  z.object({ kind: z.literal('unknown') }),
])
export type OutcomeTime = z.infer<typeof outcomeTimeSchema>

/** Only a BINARY `correct`/`wrong` scores sources, so only that one needs the time. */
export function needsOutcomeTime(outcomeType: string, outcome: string | null): boolean {
  return outcomeType === 'BINARY' && (outcome === 'correct' || outcome === 'wrong')
}

export interface OutcomeCutoffDecision {
  status: 'approved' | 'insufficient'
  cutoffAt: Date | null
  basis: string
  evidenceUrls: string[]
}

/** The cutoff row for an answer, or the reason the answer cannot be accepted. */
export function cutoffFromOutcomeTime(
  answer: OutcomeTime,
  forecast: { claimDeadline?: Date | string | null; resolveByDatetime?: Date | string | null },
  evidenceLinks: string[] = [],
  now: Date = new Date(),
): OutcomeCutoffDecision | { error: string } {
  if (answer.kind === 'unknown') {
    return {
      status: 'insufficient',
      cutoffAt: null,
      basis: 'The resolver stated at resolution that the time the outcome became known cannot be established.',
      evidenceUrls: evidenceLinks,
    }
  }
  if (answer.kind === 'deadline') {
    const deadline = effectiveDeadline(forecast.claimDeadline, forecast.resolveByDatetime)
    if (!deadline || deadline > now) return { error: 'The deadline has not passed, so it cannot be when the outcome became known' }
    return {
      status: 'approved',
      cutoffAt: deadline,
      basis: `The resolver stated at resolution that the outcome became known when the deadline (${deadline.toISOString()}) passed.`,
      evidenceUrls: evidenceLinks,
    }
  }
  const at = new Date(answer.at)
  if (at > now) return { error: 'The time the outcome became known cannot be in the future' }
  return {
    status: 'approved',
    cutoffAt: at,
    basis: 'The resolver set this time at resolution, from the linked article that first reported the outcome.',
    evidenceUrls: [answer.url],
  }
}
