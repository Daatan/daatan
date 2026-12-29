import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { createLogger } from '@/lib/logger'
import { llmService } from '@/lib/llm'
import { getPromptTemplate, fillPrompt } from '@/lib/llm/bedrock-prompts'
import { firstReportSchema } from '@/lib/llm/schemas'
import { forStage } from '@/lib/llm/stageModels'
import { CURRENT_VERSION_ONLY } from '@/lib/services/evidence-pool'
import { parsePublishedDate } from '@/lib/services/outcome-cutoff'
import { effectiveDeadline } from '@/lib/utils/early-resolution'

const log = createLogger('outcome-time')

/** An article counts as reporting the outcome's side from this stance on. */
const MIN_STANCE = 0.4

export type OutcomeTimeSuggestion =
  | { kind: 'event'; at: string; url: string; title: string | null; source: string | null; event: string; dateOnly: boolean }
  | { kind: 'deadline'; at: string; event: string }

export interface OutcomeTimeForecast {
  id: string
  claimText: string
  resolutionRules: string | null
  createdAt: Date
  resolveByDatetime: Date
  claimDeadline: Date | null
}

const answerSchema = z.object({
  event: z.string(),
  by_deadline: z.boolean(),
  article: z.number().int().nullish(),
})

const minute = (d: Date) => d.toISOString().slice(0, 16)

function firstClaim(claimsDetail: unknown): string {
  const first = Array.isArray(claimsDetail) ? (claimsDetail[0] as { claim?: unknown } | undefined)?.claim : undefined
  return typeof first === 'string' ? first : ''
}

/**
 * Suggest when the outcome became publicly known (daatan#2739). The model only picks an article
 * or says "the deadline passed"; the time is that article's own publication date or the
 * deadline, never a date the model wrote. Null when it finds neither.
 *
 * A suggestion, not a decision: against 30 cutoffs recorded by hand (2026-12-27) it was within a
 * day on 16. A human confirms it in the resolve form.
 */
export async function suggestOutcomeTime(
  forecast: OutcomeTimeForecast,
  outcome: 'correct' | 'wrong',
  now: Date = new Date(),
): Promise<OutcomeTimeSuggestion | null> {
  const side = outcome === 'correct' ? 1 : -1
  const rows = await prisma.evidencePoolArticle.findMany({
    where: { predictionId: forecast.id, ...CURRENT_VERSION_ONLY, excluded: false },
    select: { url: true, title: true, source: true, publishedDate: true, stance: true, settled: true, claimsDetail: true },
  })
  const articles = rows
    .flatMap((row) => {
      const published = parsePublishedDate(row.publishedDate)
      const onSide = row.settled === true || (row.stance != null && row.stance * side >= MIN_STANCE)
      return published && onSide && published.ms <= now.getTime() ? [{ row, published }] : []
    })
    .sort((a, b) => a.published.ms - b.published.ms)

  const deadline = effectiveDeadline(forecast.claimDeadline, forecast.resolveByDatetime)
  const prompt = fillPrompt(await getPromptTemplate('outcome-time'), {
    claimText: forecast.claimText,
    resolutionRules: forecast.resolutionRules || '(none)',
    created: minute(forecast.createdAt),
    deadline: minute(deadline ?? forecast.resolveByDatetime),
    outcome: outcome === 'correct' ? 'it came true' : 'it did not come true',
    articles:
      articles
        .map(
          ({ row, published }, i) =>
            `${i + 1} | ${minute(new Date(published.ms)).replace('T', ' ')} | ${row.source} | ${(row.title ?? '').trim().slice(0, 140)} | ${firstClaim(row.claimsDetail).slice(0, 180)}`,
        )
        .join('\n') || '(none)',
  })

  const response = await llmService.generateContent({
    prompt,
    schema: firstReportSchema,
    ...forStage('outcome_time'),
    // Only this model was measured, and the resolver can fill the field in by hand.
    primaryOnly: true,
  })
  const answer = answerSchema.parse(JSON.parse(response.text))

  let suggestion: OutcomeTimeSuggestion | null = null
  if (answer.by_deadline) {
    if (deadline && deadline <= now) suggestion = { kind: 'deadline', at: deadline.toISOString(), event: answer.event }
  } else {
    const picked = answer.article ? articles[answer.article - 1] : undefined
    if (picked) {
      suggestion = {
        kind: 'event',
        at: new Date(picked.published.ms).toISOString(),
        url: picked.row.url,
        title: picked.row.title,
        source: picked.row.source,
        event: answer.event,
        dateOnly: picked.published.dayPrecision,
      }
    }
  }
  // Logged so the suggestion can be compared with the time the resolver then recorded.
  log.info(
    { predictionId: forecast.id, outcome, articles: articles.length, kind: suggestion?.kind ?? null, at: suggestion?.at ?? null },
    'event=outcome_time_suggested',
  )
  return suggestion
}
