import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { DEFAULT_MAX_ARTICLES } from '@/lib/services/oracle'
import {
  USABLE_POOL_ROW_WHERE,
  CURRENT_VERSION_ONLY,
  hashArticleContent,
  textStalePoolRowWhere,
  TEXT_EDIT_GRACE_MS,
} from '@/lib/services/evidence-pool'
import { refreshOracleSnapshot, type SuppliedArticle } from '@/lib/services/oracle-backfill'
import { republishForecasts } from '@/lib/services/forecast-republish'
import { createLogger } from '@/lib/logger'

const log = createLogger('pool-remediate')

/**
 * The over-extraction signature A6 remediates: a row the pool already counts as
 * usable, asserting a near-maximal stance at near-maximal certainty. Those are the
 * readings the retro#549 fact/stance sign-error guard and the extractor prompt fix
 * changed the most, and the only ones whose repair moves a published estimate.
 */
export const REMEDIATE_MIN_ABS_STANCE = 0.7
export const REMEDIATE_MIN_CERTAINTY = 0.7

/**
 * Google's search-redirect wrapper: there is no article behind the URL, so a
 * re-extraction sees exactly the text it saw last time and can only return noise
 * (the same reason `t.me` rows were argued about — but those DO carry their whole
 * content in the snippet, so they were kept in scope; these carry none).
 */
const NON_ARTICLE_URL_FRAGMENT = 'google.com/goto'

/** The A6 target set, as a Prisma filter. Current-version, usable, strong-and-certain. */
export function remediableWhere(): Prisma.EvidencePoolArticleWhereInput {
  return {
    ...USABLE_POOL_ROW_WHERE,
    title: { not: null },
    certainty: { gte: REMEDIATE_MIN_CERTAINTY },
    OR: [{ stance: { gte: REMEDIATE_MIN_ABS_STANCE } }, { stance: { lte: -REMEDIATE_MIN_ABS_STANCE } }],
    NOT: { url: { contains: NON_ARTICLE_URL_FRAGMENT } },
  }
}

/**
 * The full currently-usable pool, unfiltered by stance/certainty — the target set for a
 * blanket recompute (e.g. retro#626) rather than an A6-signature-only remediation.
 */
export function usablePoolWhere(): Prisma.EvidencePoolArticleWhereInput {
  return { ...USABLE_POOL_ROW_WHERE, title: { not: null }, NOT: { url: { contains: NON_ARTICLE_URL_FRAGMENT } } }
}

/**
 * daatan#1547's one-time amnesty cutoff: rows stamped `oracle_null_final` before the
 * pre-#1253 12s-timeout + title-only-retry + retire-on-timeout regime was fixed carry an
 * unknown-but-plausibly-large share of client-side timeouts wearing a terminal "null
 * verdict" stamp, not a genuine one. Hardcoded rather than a body param — this scope
 * exists for one bounded re-drive, not a recurring policy.
 */
export const AMNESTY_CUTOFF = new Date('2026-08-05T00:00:00Z')

/**
 * daatan#1547's amnesty target: pre-cutoff `oracle_null_final` rows on forecasts where a
 * corrected verdict could still matter (ACTIVE, deadline not yet passed). Deliberately
 * does not spread {@link USABLE_POOL_ROW_WHERE} — these rows are `oracle_null_final` by
 * definition, so they never had a usable stance/certainty reading to begin with.
 *
 * The ACTIVE + future-deadline constraint lives in this `where` (via the `prediction`
 * relation), not left to the caller's `predictionIds` list — `predictionIds` is
 * `remediatePool`'s batching window (≤10 ids/call), not a scope definition, and the
 * issue's own scoping count (2,687 rows / 121 predictions) was computed with this
 * constraint applied.
 */
export function amnestyWhere(): Prisma.EvidencePoolArticleWhereInput {
  return {
    ...CURRENT_VERSION_ONLY,
    statusReason: 'oracle_null_final',
    updatedAt: { lt: AMNESTY_CUTOFF },
    title: { not: null },
    NOT: { url: { contains: NON_ARTICLE_URL_FRAGMENT } },
    prediction: { status: 'ACTIVE', resolveByDatetime: { gt: new Date() } },
  }
}

/**
 * daatan#2274's target: every usable row read before the forecast's claim or rules last
 * changed ({@link textStalePoolRowWhere}). Not a fixed filter like the others — the
 * cutoff is each forecast's own `textChangedAt`, and a forecast never edited since the
 * stamp existed has no target rows.
 *
 * Unlike the other scopes the old reading is not "still the best one we have": it
 * answered a different question. So a row that a working batch did not re-read (the
 * Oracul left it out, or the claim gate refused it) is put back EXCLUDED, not usable, and a
 * row that cannot be re-read at all (no title, or a search-redirect URL) is excluded
 * without a call — the 2026-11-22 cleanup's convention (daatan#2273). Its `contentHash`
 * stays null, so the next push of the same URL versions it and gets a current reading.
 * A batch that got no answer at all (Oracul down, thrown) keeps its readings and stops
 * that forecast, so an outage cannot empty a pool; its rows stay stale for the next run.
 * So does a row the Oracul came back on without judging it — a timeout or an error on its side
 * is not a verdict ({@link isOraculVerdict}, daatan#2159).
 * Apply is refused until the in-flight grace after the edit has passed (`applyAfter`).
 *
 * Rows go to the Oracul one per call ({@link TEXT_EDIT_BATCH_SIZE}) and only the pool is
 * written per call; the estimate is published once, at the end of the run.
 */
export const TEXT_EDIT_TARGET = 'text-edit' as const

/**
 * `text-edit` sends ONE article per Oracul call (daatan#2159). In a multi-article request
 * retro's `CacheWriteCoordinator` holds every extraction until the first one finishes, and
 * that wait counts against each article's own 35 s timeout, so the rest get ~35 s minus the
 * first extraction: on 2026-12-07 that was 23 s, and 29 of 30 articles timed out. A
 * single-article request skips the coordinator. On the Oracul's log for 12-05..12-07, 0 of
 * 1,378 single-article requests reached the 35 s wall, against 12.6% at 2 articles and 36% at 5.
 */
export const TEXT_EDIT_BATCH_SIZE = 1

/** `text-edit` starts no new call after this long, so one remediation call fits its caller's
 *  window (a call takes ~15 s). The rows not reached keep their reading and their hash and stay
 *  stale, so calling again carries on where this one stopped. */
export const TEXT_EDIT_TIME_BUDGET_MS = 40 * 60_000

/** Consecutive `text-edit` calls that came back without a verdict (no answer, a timeout, an
 *  error on the Oracul's side) after which the run stops: an Oracul that cannot read one
 *  article will not read the next, and every try still pays for a gate call. */
export const TEXT_EDIT_MAX_UNANSWERED_STREAK = 3

/** Per-article outcomes in the Oracul's `outcome_counts` (retro `forecaster.py`: the per-article
 *  timings, plus the null run's aggregate labels) that judge the article under the claim's
 *  current text. */
const VERDICT_OUTCOMES = new Set([
  'ok',
  'gate_rejected',
  'low_relevance',
  'subject_absent',
  'no_predictions',
  'jev_gated',
  'no_matching_antecedent',
  'all_low_relevance',
  'zero_weight_pool',
  'low_evidence_mass',
])
/** Outcomes that say nothing about the article: the Oracul never finished with it. They arrive
 *  as an ordinary abstention (`insufficient_data`), so the failure class cannot tell them apart. */
const NOT_A_VERDICT_OUTCOMES = new Set(['timeout', 'gate_error', 'extract_error', 'unhandled_error', 'empty_text', 'unknown'])

/**
 * True when the Oracul's per-article histogram shows it JUDGED what it was sent: at least one
 * verdict outcome and no outcome that means it never finished an article. Anything else — no
 * histogram (a transport failure, an older retro), a timeout, an extractor/gate error, a label
 * this list does not know — is not a verdict, so the `text-edit` scope keeps the row's reading
 * rather than excluding it on an outage. Positive identification only: a Vertex outage comes back
 * as HTTP 200 with `extract_error`, and must not empty a pool one row at a time.
 */
export function isOraculVerdict(counts: Record<string, number> | undefined): boolean {
  if (!counts) return false
  const seen = Object.keys(counts).filter((k) => counts[k] > 0)
  return seen.some((k) => VERDICT_OUTCOMES.has(k)) && !seen.some((k) => NOT_A_VERDICT_OUTCOMES.has(k))
}

export type RemediationTarget = Prisma.EvidencePoolArticleWhereInput | typeof TEXT_EDIT_TARGET

function isReReadable(r: { url: string; title: string | null }): boolean {
  return r.title !== null && !r.url.includes(NON_ARTICLE_URL_FRAGMENT)
}

export interface RemediationForecast {
  predictionId: string
  claimText: string
  /** When the claim or rules last changed — the `text-edit` scope's cutoff. Null = never
   *  edited since the stamp was added (daatan#2274). */
  textChangedAt: Date | null
  /** Rows matching {@link remediableWhere} — what this run re-extracts. */
  targetRows: number
  /** Oracul calls: one per batch — DEFAULT_MAX_ARTICLES rows, or one row in the `text-edit`
   *  scope ({@link TEXT_EDIT_BATCH_SIZE}). */
  batches: number
  /** Usable pool size before/after — the gauge for rows the gatekeeper drops on re-extraction. */
  poolBefore: number
  poolAfter: number | null
  /** Published probability before/after, 0–100. The number the preview predicted. */
  confidenceBefore: number | null
  confidenceAfter: number | null
  ok: number
  /** Batches the claim gate refused. Non-zero means a contentHash null did not take —
   *  the mechanism failed, not the extraction. */
  unchanged: number
  noOracul: number
  insufficient: number
  failed: number
  /** Rows whose re-extraction did not come back (Oracul timeout/omission, null run, or a
   *  thrown batch) and were put back on their previous reading — see
   *  {@link restoreUnfinishedHeads}. Non-zero means the run re-extracted fewer rows than
   *  it targeted, even when every batch reports `ok`. */
  restored: number
  /** `text-edit` scope only: target rows set excluded instead of left on their old
   *  reading — unfinished or refused re-extractions plus rows that cannot be re-read. */
  excluded: number
  /** `text-edit` scope only: apply is refused before this time. A row read inside the
   *  in-flight grace after the edit still counts as stale ({@link TEXT_EDIT_GRACE_MS}), so a
   *  re-read done then would never clear. Null on the other scopes. */
  applyAfter: Date | null
  /** `text-edit` scope only: articles the Oracul reported as timed out. Their rows keep
   *  their previous reading, stay stale, and the next run retries them (daatan#2159). */
  timedOut: number
  /** `text-edit` scope only: why the run stopped before its last row, or null when it got
   *  there. `unanswered` = {@link TEXT_EDIT_MAX_UNANSWERED_STREAK} calls in a row came back
   *  without a verdict; `time_budget` = {@link TEXT_EDIT_TIME_BUDGET_MS} spent. The rows not
   *  reached are still stale, so running it again carries on. */
  stoppedEarly: 'unanswered' | 'time_budget' | null
  /** `text-edit` scope only: the run's one estimate publish, after the last call — the
   *  re-publish status (`ok`/`unchanged`) or its failure reason (`not_active` on a forecast
   *  no longer ACTIVE: its pool is re-read, no estimate is written). Null when the pool did
   *  not change. */
  republished: string | null
}

/** Row shape {@link remediatePool} reads for a target row — the parent of any new head. */
interface RemediationRow {
  id: string
  title: string | null
  snippet: string | null
}

/**
 * Put a remediated row back when its re-extraction did not finish (daatan#2159).
 *
 * The supersede-and-insert arm marks the old row superseded the moment the new head is
 * claimed. If the Oracul then leaves the article out of its response — in practice a
 * per-article timeout (`event=article_timeout`, 35 s), which the response does not tell
 * apart from a gatekeeper rejection — the head is stamped `FAILED/oracle_omitted`, which is
 * terminal. The old, usable reading stays superseded and the article silently leaves the
 * pool: 37 of 113 rows on 2026-11-12.
 *
 * A remediation re-reads content that has not changed, so a head that did not complete
 * carries no new verdict: the previous reading is still the best one we have. For each
 * such head this deletes it and un-supersedes its parent in one transaction (delete first:
 * the partial unique index allows one current row per URL), and restores the parent's
 * `contentHash` so the next organic push — and the run's own scheduled re-ask — sees
 * unchanged content and leaves the restored row alone instead of versioning it again.
 *
 * The delete is guarded on the head still being current and unfinished, so a concurrent
 * claim that already moved the chain on is left untouched. Never throws.
 *
 * `asExcluded` is the `text-edit` scope's variant ({@link TEXT_EDIT_TARGET}): the parent
 * comes back excluded with its `contentHash` left null, because its reading answered the
 * old text and must not vote again.
 */
export async function restoreUnfinishedHeads(
  parents: RemediationRow[],
  statuses: Array<'FAILED' | 'PENDING'> = ['FAILED'],
  { asExcluded = false }: { asExcluded?: boolean } = {},
): Promise<number> {
  if (parents.length === 0) return 0
  const parentById = new Map(parents.map((r) => [r.id, r]))
  let restored = 0
  try {
    const heads = await prisma.evidencePoolArticle.findMany({
      where: { supersedesId: { in: [...parentById.keys()] }, ...CURRENT_VERSION_ONLY, status: { in: statuses } },
      select: { id: true, supersedesId: true },
    })
    for (const head of heads) {
      const parent = head.supersedesId ? parentById.get(head.supersedesId) : undefined
      if (!parent) continue
      const done = await prisma.$transaction(async (tx) => {
        const { count } = await tx.evidencePoolArticle.deleteMany({
          where: { id: head.id, ...CURRENT_VERSION_ONLY, status: { in: statuses } },
        })
        if (count === 0) return false
        await tx.evidencePoolArticle.update({
          where: { id: parent.id },
          data: asExcluded
            ? { supersededAt: null, excluded: true }
            : {
                supersededAt: null,
                contentHash: parent.title ? hashArticleContent(parent.title, parent.snippet ?? '') : null,
              },
        })
        return true
      })
      if (done) restored++
    }
  } catch (err) {
    log.warn({ parents: parents.map((r) => r.id), err }, 'pool-remediate.restore_failed')
  }
  return restored
}

export interface RemediationResult {
  mode: 'dry-run' | 'apply'
  forecasts: RemediationForecast[]
}

/**
 * Re-extract a forecast's strongest evidence rows against the current extractor, and
 * let the whole-pool aggregate re-publish the estimate — the backward half of the
 * estimation-quality plan's Track A (daatan#1493), after the forward fixes landed in
 * retro#549 and #553.
 *
 * Nulling `contentHash` first is the load-bearing step, not a convenience: with the
 * stored hash in place `claimArticleForExtraction` takes its same-content arm and
 * re-claims the row IN PLACE, overwriting the reading being remediated. With it null
 * the row goes down the supersede-and-insert arm instead, so every prior reading
 * survives as a superseded version and the whole run is reversible (drop the new
 * head, clear `supersededAt` on its `supersedesId` parent — in that order).
 *
 * Defaults to dry-run. Nothing here searches: the roster is the forecast's own pool,
 * so the comparison against the read-only preview is like-for-like.
 *
 * `target` defaults to {@link remediableWhere} (the A6 signature); pass
 * {@link usablePoolWhere} for a blanket recompute of everything currently usable, or
 * {@link amnestyWhere} for the one-time pre-08-05 `oracle_null_final` re-drive
 * (daatan#1547). Nulling `contentHash` unconditionally routes a claim through the
 * supersede-and-insert arm of `claimArticleForExtraction` regardless of the superseded
 * row's `status`/`statusReason` — so a terminal `oracle_null_final` stamp does not need
 * its own carve-out in the claim gate to be re-claimable here.
 *
 * {@link TEXT_EDIT_TARGET} re-reads the rows read before the forecast's last claim/rules
 * edit (daatan#2274), and excludes the ones that cannot be re-read or do not finish.
 */
export async function remediatePool(
  predictionIds: string[],
  apply: boolean,
  target: RemediationTarget = remediableWhere(),
): Promise<RemediationResult> {
  const textEdit = target === TEXT_EDIT_TARGET
  const batchSize = textEdit ? TEXT_EDIT_BATCH_SIZE : DEFAULT_MAX_ARTICLES
  // Per call, not per forecast: the budget exists so ONE call fits its caller's window.
  const startedAt = Date.now()
  const preds = await prisma.prediction.findMany({
    where: { id: { in: predictionIds } },
    select: {
      id: true,
      claimText: true,
      claimDirection: true,
      claimDeadline: true,
      createdAt: true,
      claimArchetype: true,
      resolutionRules: true,
      confidence: true,
      textChangedAt: true,
    },
  })

  const forecasts: RemediationForecast[] = []
  for (const p of preds) {
    const where = !textEdit ? target : p.textChangedAt ? textStalePoolRowWhere(p.textChangedAt) : null
    const targetRows = where
      ? await prisma.evidencePoolArticle.findMany({
          where: { ...where, predictionId: p.id },
          orderBy: { addedAt: 'asc' },
          select: { id: true, url: true, title: true, snippet: true, source: true, publishedDate: true },
        })
      : []
    const rows = textEdit ? targetRows.filter(isReReadable) : targetRows
    const unreadable = textEdit ? targetRows.filter((r) => !isReReadable(r)) : []
    const f: RemediationForecast = {
      predictionId: p.id,
      claimText: p.claimText,
      textChangedAt: p.textChangedAt,
      targetRows: targetRows.length,
      batches: Math.ceil(rows.length / batchSize),
      poolBefore: await prisma.evidencePoolArticle.count({ where: { predictionId: p.id, ...USABLE_POOL_ROW_WHERE } }),
      poolAfter: null,
      confidenceBefore: p.confidence,
      confidenceAfter: null,
      ok: 0,
      unchanged: 0,
      noOracul: 0,
      insufficient: 0,
      failed: 0,
      restored: 0,
      excluded: 0,
      applyAfter: textEdit && p.textChangedAt ? new Date(p.textChangedAt.getTime() + TEXT_EDIT_GRACE_MS) : null,
      timedOut: 0,
      stoppedEarly: null,
      republished: null,
    }
    forecasts.push(f)
    if (!apply || targetRows.length === 0 || (f.applyAfter && f.applyAfter.getTime() > Date.now())) continue

    if (unreadable.length > 0) {
      const { count } = await prisma.evidencePoolArticle.updateMany({
        where: { id: { in: unreadable.map((r) => r.id) }, ...CURRENT_VERSION_ONLY },
        data: { excluded: true },
      })
      f.excluded += count
    }

    let unansweredStreak = 0
    for (let i = 0; i < rows.length; i += batchSize) {
      if (textEdit && Date.now() - startedAt > TEXT_EDIT_TIME_BUDGET_MS) {
        f.stoppedEarly = 'time_budget'
        break
      }
      const chunk = rows.slice(i, i + batchSize)
      // Per batch rather than all up front: an aborted run then leaves the rows it
      // never reached with their hashes intact, so the next organic push of those
      // URLs still de-duplicates instead of versioning on unchanged content.
      await prisma.evidencePoolArticle.updateMany({
        where: { id: { in: chunk.map((r) => r.id) } },
        data: { contentHash: null },
      })
      const articles: SuppliedArticle[] = chunk.flatMap((r) =>
        r.title
          ? [{ url: r.url, title: r.title, snippet: r.snippet ?? '', source: r.source ?? undefined, publishedDate: r.publishedDate ?? undefined }]
          : [],
      )
      let threw = false
      // text-edit: the Oracul judged this batch's rows (or the claim gate refused them), so a
      // row it did not re-read gets no say under the new text. Otherwise — no answer, a timeout,
      // an error on its side — the rows keep their reading and stay stale for the next run.
      let judged = false
      let answered = false
      let timeouts = 0
      try {
        // text-edit writes only the pool per call and publishes once after the loop: a
        // snapshot per one-article call would write the whole ~720 KB source roster each time.
        const r = await refreshOracleSnapshot(
          p,
          textEdit ? { articles, origin: 'remediate', poolOnly: true } : { articles, origin: 'remediate', reask: true },
        )
        if (r.status === 'ok' || r.status === 'no-oracle') timeouts = r.outcomeCounts?.timeout ?? 0
        if (r.status === 'ok') f.ok++
        else if (r.status === 'unchanged') f.unchanged++
        else if (r.status === 'insufficient') f.insufficient++
        else f.noOracul++
        judged =
          r.status === 'unchanged' ||
          r.status === 'insufficient' ||
          ((r.status === 'ok' || r.status === 'no-oracle') && isOraculVerdict(r.outcomeCounts))
        answered = r.status === 'ok' || judged
      } catch (err) {
        threw = true
        f.failed++
        log.warn({ predictionId: p.id, batch: i / DEFAULT_MAX_ARTICLES, err }, 'pool-remediate.batch_failed')
      }
      if (textEdit) f.timedOut += timeouts
      // text-edit excludes what a batch the Oracul JUDGED did not re-read. A batch that got no
      // verdict (Oracul down, thrown, a timeout or an error on its side) says nothing about its
      // rows — the response does not say which article timed out — so they keep their reading
      // and stay stale for the next run: an outage must not empty the pool (daatan#2159).
      const excludeLeftovers = textEdit && judged
      // A batch that threw never reached the claim release, so its heads may still be PENDING.
      const restored = await restoreUnfinishedHeads(chunk, threw ? ['FAILED', 'PENDING'] : ['FAILED'], {
        asExcluded: excludeLeftovers,
      })
      if (excludeLeftovers) {
        // Still current and not excluded = never claimed (a refused claim gate, e.g. the
        // publish-date gates): with its hash nulled it was not re-read, so its vote is old-text.
        const { count: unclaimed } = await prisma.evidencePoolArticle.updateMany({
          where: { id: { in: chunk.map((r) => r.id) }, ...CURRENT_VERSION_ONLY, excluded: false },
          data: { excluded: true },
        })
        f.excluded += restored + unclaimed
        if (restored + unclaimed > 0) {
          log.warn(
            { predictionId: p.id, batch: i / DEFAULT_MAX_ARTICLES, batchRows: chunk.length, restored, unclaimed },
            'event=pool_remediate_text_edit_excluded — not re-read under the current text; old readings excluded (daatan#2274)',
          )
        }
      } else if (restored > 0) {
        f.restored += restored
        log.warn(
          { predictionId: p.id, batch: i / DEFAULT_MAX_ARTICLES, batchRows: chunk.length, restored },
          'event=pool_remediate_restored — re-extraction did not finish for these rows; previous readings kept (daatan#2159)',
        )
      }
      unansweredStreak = answered ? 0 : unansweredStreak + 1
      if (textEdit && unansweredStreak >= TEXT_EDIT_MAX_UNANSWERED_STREAK) {
        f.stoppedEarly = 'unanswered'
        break
      }
    }

    // text-edit published nothing per call (poolOnly), so publish the re-read pool once.
    // republishForecasts writes only for an ACTIVE forecast: one no longer ACTIVE gets its
    // pool re-read but no new estimate.
    if (textEdit && (f.ok > 0 || f.excluded > 0)) {
      try {
        const one = (await republishForecasts([p.id], true)).forecasts[0]
        f.republished = one ? (one.status === 'failed' ? (one.reason ?? 'failed') : one.status) : null
      } catch (err) {
        log.warn({ predictionId: p.id, err }, 'pool-remediate.republish_failed')
        f.republished = 'error'
      }
    }

    f.poolAfter = await prisma.evidencePoolArticle.count({ where: { predictionId: p.id, ...USABLE_POOL_ROW_WHERE } })
    f.confidenceAfter =
      (await prisma.prediction.findUnique({ where: { id: p.id }, select: { confidence: true } }))?.confidence ?? null
  }

  log.info({ mode: apply ? 'apply' : 'dry-run', forecasts }, 'pool-remediate.done')
  return { mode: apply ? 'apply' : 'dry-run', forecasts }
}
