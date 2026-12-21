import type { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import { DEFAULT_MAX_ARTICLES, ORACLE_NULL_REASONS, ATTRIBUTABLE_NULL_REASONS } from '@/lib/services/oracle'
import { CURRENT_VERSION_ONLY, publishDateRefusal, TERMINAL_POOL_REASONS } from '@/lib/services/evidence-pool'
import { refreshOracleSnapshot, type SuppliedArticle } from '@/lib/services/oracle-backfill'
import { hasUnfinishedArticles } from '@/lib/services/oracle-outcomes'
import { createLogger } from '@/lib/logger'
import { evidenceEligibleWhere } from '@/lib/services/evidence-eligibility'

const log = createLogger('pool-retry')

/**
 * One retry per row per day. A row that fails again drops out of the retryable set
 * until tomorrow (its updatedAt was bumped), so `remaining` strictly shrinks within
 * a workflow run and a permanently-broken article costs at most one Oracul look a
 * day instead of a hot loop. Also keeps the sweep clear of anything in-flight.
 */
const RETRY_MIN_AGE_MS = 24 * 60 * 60 * 1000

/**
 * Rows worth re-driving through extraction: stuck claims EXCEPT the terminal
 * reasons (`TERMINAL_POOL_REASONS` — the gatekeeper's "irrelevant" verdict, and the
 * twice-null attempt cap below). Old PENDING rows are abandoned claims (the
 * pre-#1149 graveyard: claimed, then neither completed nor failed). Title is
 * required because a row without one cannot be re-pushed at all; a claim-lifecycle
 * row always has one.
 *
 * The terminal list is shared with the organic claim gate (evidence-pool.ts) rather
 * than repeated here: the two used to disagree, so "terminal" was true of the sweep
 * and false of every re-push arriving from news-indexer (daatan#1232).
 *
 * Current versions only (daatan#2572). The claim gate acts on the current row, so a replaced
 * one was never written to: it kept its old `updatedAt`, stayed first in line, and one
 * forecast with 25 of them held a slot in every round of the weekly run.
 */
function retryableWhere(cutoff: Date): Prisma.EvidencePoolArticleWhereInput {
  return {
    ...CURRENT_VERSION_ONLY,
    excluded: false,
    title: { not: null },
    updatedAt: { lt: cutoff },
    OR: [
      { status: 'FAILED', statusReason: null },
      { status: 'FAILED', statusReason: { notIn: [...TERMINAL_POOL_REASONS] } },
      { status: 'PENDING' },
    ],
  }
}

export interface RetrySweepResult {
  /** Predictions this call ran the Oracul for. */
  processed: number
  /** Stuck rows re-driven through extraction across those predictions. */
  rowsRetried: number
  ok: number
  noOracul: number
  unchanged: number
  insufficient: number
  failed: number
  /** Rows stamped oracle_null_final this call — two consecutive ATTRIBUTABLE nulls
   *  (the Oracul ran and declined, both times), out of the sweep. */
  finalized: number
  /** Rows the publish-date gate refuses, stamped with its terminal reason this call. */
  refused: number
  /** Retryable rows still waiting on ACTIVE forecasts — the workflow's convergence gauge. */
  remaining: number
}

/**
 * Drain stuck evidence-pool rows by re-driving them through the normal
 * extraction path: biggest ACTIVE-forecast backlogs first, up to `limit`
 * predictions per call, up to DEFAULT_MAX_ARTICLES rows each. Delegates to
 * refreshOracleSnapshot with supplied articles, so claim/extract/pool/
 * omitted-release/aggregate/persist behave exactly like a backfill run — a row
 * the gatekeeper rejects again comes back FAILED/oracle_omitted (terminal), one
 * that extracts comes back COMPLETE and joins the persisted estimate.
 */
export async function retryPoolExtractions(limit: number): Promise<RetrySweepResult> {
  const cutoff = new Date(Date.now() - RETRY_MIN_AGE_MS)
  const retryable = retryableWhere(cutoff)

  const groups = await prisma.evidencePoolArticle.groupBy({
    by: ['predictionId'],
    where: retryable,
    _count: { _all: true },
  })
  const backlogById = new Map(groups.map((g) => [g.predictionId, g._count._all]))
  const active = await prisma.prediction.findMany({
    where: { id: { in: [...backlogById.keys()] }, ...evidenceEligibleWhere() },
    select: { id: true, claimText: true, claimDirection: true, claimDeadline: true, createdAt: true, claimArchetype: true, resolutionRules: true },
  })
  const candidates = active
    .sort((a, b) => (backlogById.get(b.id) ?? 0) - (backlogById.get(a.id) ?? 0))
    .slice(0, limit)

  const results: RetrySweepResult = {
    processed: 0,
    rowsRetried: 0,
    ok: 0,
    noOracul: 0,
    unchanged: 0,
    insufficient: 0,
    failed: 0,
    finalized: 0,
    refused: 0,
    remaining: 0,
  }

  for (const p of candidates) {
    const batch = await prisma.evidencePoolArticle.findMany({
      where: { ...retryable, predictionId: p.id },
      orderBy: { updatedAt: 'asc' },
      take: DEFAULT_MAX_ARTICLES,
      select: { id: true, url: true, title: true, snippet: true, source: true, publishedDate: true, statusReason: true },
    })
    // A row from before the publish-date gate (daatan#1651, daatan#1679) is refused at the claim
    // without being written to, so it would come back first every round (daatan#2572). Stamp the
    // gate's own reason here. `excluded` is left alone: that switch belongs to the admin.
    const rows: typeof batch = []
    const refused: typeof batch = []
    for (const r of batch) (publishDateRefusal(r.publishedDate, p.createdAt) ? refused : rows).push(r)
    for (const r of refused) {
      await prisma.evidencePoolArticle.update({
        where: { id: r.id },
        data: { status: 'FAILED', statusReason: publishDateRefusal(r.publishedDate, p.createdAt) },
      })
    }
    results.refused += refused.length
    // Second-strike rule: a batch where the Oracul rejects EVERY article comes back as a
    // null forecast, so its rows land on a retryable null-family reason. Rows that were
    // ALREADY null-family before this claim (captured here, since claiming resets
    // statusReason) and go null again get stamped terminal below: two independent null
    // runs a day apart is the article telling us it's dead, not the Oracul hiccuping. An
    // organic re-push with changed content can still revive them — only the sweep stops.
    //
    // Matched against ATTRIBUTABLE_NULL_REASONS, not the whole null family: strike one
    // only counts if it was a verdict about the article (the Oracul ran and declined),
    // not a timeout or an HTTP error. A row whose first null was pure latency has been
    // judged once, not twice, and the rule below wants two (daatan#1253).
    //
    // Never the literal `'oracle_null'` either — daatan#1231 split that string into
    // per-cause reasons, so strict equality would stop recognising every newly-written
    // row. It is excluded from the attributable set on purpose: pre-split rows conflate
    // all six causes, so their cause is unknown rather than attributable.
    const secondStrike = rows
      .filter((r) => r.title && r.statusReason && ATTRIBUTABLE_NULL_REASONS.includes(r.statusReason))
      .map((r) => r.url)
    // Re-push with the snippet the ORIGINAL attempt carried (daatan#1232). This used to
    // hard-code `snippet: ''`, so the retry sent strictly less text than the attempt that
    // already failed — for a Telegram row whose only content is the snippet, that made the
    // second null near-deterministic and the `oracle_null_final` stamp below a
    // self-fulfilling prophecy rather than a genuine re-test. Rows pooled before the column
    // existed still have no snippet and fall back to title-only, exactly as before.
    const articles: SuppliedArticle[] = rows.flatMap((r) =>
      r.title
        ? [{ url: r.url, title: r.title, snippet: r.snippet ?? '', source: r.source ?? undefined, publishedDate: r.publishedDate ?? undefined }]
        : [],
    )
    if (articles.length === 0) continue
    results.processed++
    results.rowsRetried += articles.length
    try {
      // `reask: true` — the sweep pays for a full extraction per row batch, and a
      // client timeout discards it exactly as the push path does (daatan#1262).
      // Nothing waits on the sweep's response, so the recovery is free to be late.
      const r = await refreshOracleSnapshot(p, { articles, origin: 'retry', reask: true })
      if (r.status === 'ok') results.ok++
      else if (r.status === 'unchanged') results.unchanged++
      else if (r.status === 'insufficient') results.insufficient++
      else {
        results.noOracul++
        // Strike two must ALSO be a verdict about the articles. One batch of up to
        // DEFAULT_MAX_ARTICLES rows rides on a single Oracul call, so a client timeout
        // used to retire every row in it permanently on zero information about any of
        // them — 94.9% of terminal rows were retired in multi-row groups, and 24% of the
        // calls behind them were client-side errors at exactly 12,001 ms (daatan#1253).
        // `oracle_null_final` is terminal in TERMINAL_POOL_REASONS, so that loss is
        // silent and unrecoverable by the sweep.
        // And not when the run itself left an article unfinished (daatan#2485): its rows came
        // back `oracle_unfinished`, so this run was not a verdict on all of them either.
        const attributable =
          r.status === 'no-oracle' &&
          !!r.failureClass &&
          ATTRIBUTABLE_NULL_REASONS.includes(r.failureClass) &&
          !hasUnfinishedArticles(r.outcomeCounts)
        if (attributable && secondStrike.length > 0) {
          const { count } = await prisma.evidencePoolArticle.updateMany({
            // Guarded on FAILED + a null-family reason so a row a concurrent push just
            // completed (or failed for an unrelated reason like oracle_omitted) is never
            // stamped terminal.
            where: { predictionId: p.id, url: { in: secondStrike }, status: 'FAILED', statusReason: { in: [...ORACLE_NULL_REASONS] } },
            data: { statusReason: 'oracle_null_final' },
          })
          results.finalized += count
        } else if (r.status === 'no-oracle' && secondStrike.length > 0) {
          log.info(
            { predictionId: p.id, failureClass: r.failureClass ?? null, spared: secondStrike.length },
            'pool-retry.null_not_attributable',
          )
        }
      }
    } catch (err) {
      results.failed++
      log.warn({ predictionId: p.id, err }, 'pool-retry.prediction_failed')
    }
  }

  results.remaining = await prisma.evidencePoolArticle.count({
    where: { ...retryable, prediction: { status: 'ACTIVE' } },
  })
  log.info(results, 'pool-retry.done')
  return results
}
