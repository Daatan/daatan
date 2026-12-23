import { prisma } from '@/lib/prisma'
import { createLogger } from '@/lib/logger'
import { aiResearchEnabled } from '@/lib/capabilities'
import { runResolutionResearch } from '@/lib/services/resolutionResearch'
import { notifyTopicDraftAnswered } from '@/lib/services/telegram'
import { runWithinBudget } from '@/lib/utils/budgeted-run'
import { TOPIC_DRAFT_SOURCE } from './drafts'

const log = createLogger('topic-drafts-answered')

export const ANSWERED_DRAFT_NOTE = 'Topic draft removed before approval: its answer was already known'
/**
 * Checks in flight at once: each one is up to seven searches and two model calls. Three at a time
 * ran 112 searches in about 100 s and got 429s from the Oracul's nginx (60 a minute, shared by every
 * daatan call; 2026-12-23). A refused search reads as "nothing found", so a known answer is missed.
 */
export const CHECK_CONCURRENCY = 2
/** One call's time for all its checks, under nginx's 120 s `proxy_read_timeout`. */
export const CHECK_BUDGET_MS = 105_000
/** A check took 18-39 s on prod (2026-12-21, ten drafts). With less than this left, none starts. */
export const MIN_CHECK_MS = 45_000

export interface AnsweredTopicDraft {
  id: string
  claimText: string
  /** `correct`: it has already happened. `wrong`: it can no longer happen. */
  outcome: 'correct' | 'wrong'
  reasoning: string
  links: string[]
}

export interface AnsweredCheckResult {
  checked: number
  /** Voided in apply mode; in a dry run, what apply would void. */
  answered: AnsweredTopicDraft[]
  /** Called decided, but on no article the search returned: kept in the queue. */
  unsupported: Array<{ id: string; claimText: string; outcome: 'correct' | 'wrong' }>
  /** Not checked because something failed: kept in the queue. */
  failed: Array<{ id: string; claimText: string; error: string }>
  /** Pass as `after` to check the rest; null when every waiting draft was reached. */
  next: string | null
}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no verdict in ${Math.round(ms / 1000)} s`)), ms)
  })
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Ask of each topic draft still waiting for approval whether its answer is already known, and
 * void the ones where it is (daatan#2620; Mark, 2026-12-21: remove them, don't only mark them).
 * Most drafts go stale in the queue, and `expireStaleTopicDrafts` sees only the deadline: of the
 * seven outdated drafts of 2026-12-21, six were due months later.
 *
 * The verdict is the resolver's own research (`runResolutionResearch`), with no fallback model.
 * A draft is removed only on a decisive verdict that cites an article the search returned;
 * anything else, a failed search or a model error included, leaves it in the queue. (A failed
 * search looks like an open question here; `oracleSearch` raises its own alert for it.) A question
 * that events have overtaken without answering it ("the Knesset will vote to…", when the
 * government acted instead) also stays, for the admin.
 *
 * Drafts go in id order, a few per call. `after` continues where the last call stopped.
 */
export async function removeAnsweredTopicDrafts(opts: { apply: boolean; after?: string }): Promise<AnsweredCheckResult> {
  const result: AnsweredCheckResult = { checked: 0, answered: [], unsupported: [], failed: [], next: null }
  if (!aiResearchEnabled()) return result

  const drafts = await prisma.prediction.findMany({
    where: {
      source: TOPIC_DRAFT_SOURCE,
      status: 'PENDING_APPROVAL',
      // A waiting draft has a note only if it was voided and an admin put it back: their call stands.
      resolutionNote: null,
      ...(opts.after ? { id: { gt: opts.after } } : {}),
    },
    include: { options: true },
    orderBy: { id: 'asc' },
  })

  const { results, notStarted } = await runWithinBudget(
    drafts,
    async (d, remainingMs) => {
      const { id, claimText } = d
      try {
        const verdict = await withTimeout(
          runResolutionResearch(d, { userId: d.authorId, source: 'topic-draft-check' }),
          remainingMs,
        )
        const { outcome, reasoning, retrievedLinks: links } = verdict
        if (outcome !== 'correct' && outcome !== 'wrong') return
        if (links.length === 0) {
          result.unsupported.push({ id, claimText, outcome })
          return
        }
        if (opts.apply) {
          // Guarded on the text that was judged: an admin may have approved or edited it meanwhile.
          const { count } = await prisma.prediction.updateMany({
            where: {
              id,
              status: 'PENDING_APPROVAL',
              claimText,
              resolutionRules: d.resolutionRules,
              resolveByDatetime: d.resolveByDatetime,
            },
            data: {
              status: 'VOID',
              resolutionOutcome: 'void',
              resolvedAt: new Date(),
              resolutionNote: `${ANSWERED_DRAFT_NOTE} (${outcome === 'correct' ? 'yes' : 'no'}). ${reasoning}`,
              evidenceLinks: links,
            },
          })
          if (count !== 1) return
          notifyTopicDraftAnswered(d, { outcome, reasoning, links })
        }
        result.answered.push({ id, claimText, outcome, reasoning, links })
      } catch (err) {
        log.warn({ err, predictionId: id }, 'waiting topic draft not checked')
        result.failed.push({ id, claimText, error: String((err as Error)?.message ?? err).slice(0, 200) })
      }
    },
    { concurrency: CHECK_CONCURRENCY, budgetMs: CHECK_BUDGET_MS, minCallMs: MIN_CHECK_MS },
  )

  result.checked = results.length
  // The drafts reached are a prefix of the list, so the last of them is the cursor.
  if (notStarted.length > 0) result.next = drafts[results.length - 1]?.id ?? null
  log.info(
    { apply: opts.apply, checked: result.checked, answered: result.answered.length, unsupported: result.unsupported.length, failed: result.failed.length, left: notStarted.length },
    'waiting topic drafts checked',
  )
  return result
}
