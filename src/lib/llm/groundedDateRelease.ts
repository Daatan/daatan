import { createLogger } from '@/lib/logger'
import { getPromptTemplate, fillPrompt } from './bedrock-prompts'
import { llmService } from './index'
import { STAGES } from './registry'
import { groundedDateReleaseSchema } from './schemas'
import { forStage } from './stageModels'
import { DAY_MS } from '@/lib/time'

const log = createLogger('grounded-date-release')

/**
 * daatan#2297: the grounded lookup (groundedDateLookup.ts) answers "when will this be known?"
 * with the next edition of a recurring publication even when the forecast pins none. "Rust will
 * be back in the TIOBE top 10" got the next monthly index, eight days out, as a sourced deadline
 * (2026-11-23); "US unemployment will rise above 5%" got the next jobs report.
 *
 * A separate call rather than a field on the lookup's own answer: asking the grounded call for it
 * cost that call time it doesn't have. In 30 interleaved pairs on government-formation inputs
 * (2026-12-01), 16/30 answered inside the 15 s budget against 22/30 without the field. This call
 * has no search and no thinking. On 98 labelled cases (scripts/eval-grounded-date-release.ts: 67
 * recorded lookup answers for 19 inputs, 31 held-out inputs labelled before the run) it dropped
 * none of the 64 dates that should stay and kept 2 of the 34 that should go; p50 0.8 s, p90 1.3 s.
 * On the 81 recorded government-formation deadlines it said `none` every time.
 */

/** What the check said: `unknown` when it failed or answered outside the enum. */
export type ReleaseVerdict = 'none' | 'named' | 'open' | 'unknown'

/** The date the check discarded. A type, not an interface: it is stored as Prisma JSON, which
 *  needs the implicit index signature. */
export type DroppedRelease = { event: string; date: string; release: 'open' | 'unknown' }

const CHECK = STAGES.grounded_date_release
/** Caps the whole call. The stage's `timeoutMs` reaches only the Google leg's own timer. */
const CHECK_TIMEOUT_MS = CHECK.timeoutMs ?? 5_000

/** A date further out than this is not checked, since checking costs the author the call's time.
 *  The next edition lands well inside it: a monthly index or CPI 8–31 days out, a quarterly GDP
 *  figure 58–77 days (2026-12-01). An annual report can land past it (109 days), and there the
 *  date does little harm: the default horizon holds that one edition and no other. */
export const RELEASE_CHECK_WITHIN_DAYS = 100

export function needsReleaseCheck(date: string, now: Date): boolean {
  const at = Date.parse(`${date}T23:59:59Z`)
  return Number.isFinite(at) && at - now.getTime() <= RELEASE_CHECK_WITHIN_DAYS * DAY_MS
}

/** Keeps the date only on `none` or `named`; anything else, a failure included, drops it. */
export function keepsDate(verdict: ReleaseVerdict): boolean {
  return verdict === 'none' || verdict === 'named'
}

/**
 * Never throws. A failed or timed-out call returns `unknown`, which drops the date: the draft
 * then keeps its "assumed" warning, as it does when the lookup itself times out.
 */
export async function checkGroundedDateRelease(
  userInput: string,
  claimText: string,
  event: string,
  date: string,
): Promise<ReleaseVerdict> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS)
  try {
    const template = await getPromptTemplate('grounded-date-release')
    const result = await llmService.generateContent({
      ...forStage('grounded_date_release'),
      prompt: fillPrompt(template, { userInput, claimText, event, date }),
      schema: groundedDateReleaseSchema,
      // Another vendor's model has not been measured on this prompt, and a wrong `none` keeps a
      // wrong date: a failure here is the safer answer.
      primaryOnly: true,
      signal: controller.signal,
    })
    const parsed = JSON.parse(result.text) as { publication?: unknown; editionWords?: unknown; release?: unknown }
    const release = parsed.release
    const verdict: ReleaseVerdict = release === 'none' || release === 'named' || release === 'open' ? release : 'unknown'
    if (verdict !== 'none') {
      log.info({ event, date, verdict, publication: parsed.publication, editionWords: parsed.editionWords }, 'looked-up date is an edition of a recurring publication')
    }
    return verdict
  } catch (err) {
    log.warn({ err, timedOut: controller.signal.aborted }, 'Grounded date release check failed; dropping the date')
    return 'unknown'
  } finally {
    clearTimeout(timer)
  }
}
