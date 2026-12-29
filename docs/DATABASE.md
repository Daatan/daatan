# Database

PostgreSQL 16 + pgvector, accessed exclusively through Prisma v7
([`prisma/schema.prisma`](../prisma/schema.prisma) is the source of truth; this
document is the map and the cross-cutting semantics the schema can't express).
Update this file whenever a migration changes what a table *means*, not just
what it contains.

Related: [PRISMA_MIGRATE_DEPLOY_DEPS.md](./PRISMA_MIGRATE_DEPLOY_DEPS.md)
(migrations run in a dedicated container during blue-green Phase 5, never via
`docker exec`), [DATABASE_COLLATION.md](./DATABASE_COLLATION.md) (glibc
collation-version incident: text btree indexes silently corrupt on OS upgrades —
`REINDEX` + `ALTER DATABASE ... REFRESH COLLATION VERSION`),
[DEPLOYMENT.md](./DEPLOYMENT.md) (backups: on the GCE VM since 2026-12-07, systemd timers at
04:00/16:00 UTC → GCS `daatan-prod-backups-654644841675`, RPO ≤ 12 h, `backup.yml` a freshness
check only; the AWS era used an EventBridge schedule → S3 `daatan-db-backups-272007598366`; see
"DB backups").

## Conventions

- **IDs** are `cuid()` strings everywhere.
- **Tables** are snake_case via `@@map`; **columns** are camelCase unless
  `@map`'d — older models (User, Prediction core fields, ContextSnapshot's
  `createdAt`/`predictionId`/`kind`/`origin`/`meta`) have camelCase columns,
  newer fields are snake_case. Always check `@map` before writing raw SQL.
- **Migrations are authored by hand** in
  `prisma/migrations/<timestamp>_<name>/migration.sql` (no `prisma migrate dev`).
- **Embeddings** (`Prediction.embedding`, `ExternalMarket.embedding`,
  `LatentNode.embedding`) are
  `Unsupported("vector(768)")` — invisible to the Prisma client, read/written
  with raw SQL only. The postgres image must be `pgvector/pgvector:pg16`.
- **Extensions** created by migrations: `vector` (`20260430000000`), `pg_trgm`
  (`20260809000000` — trigram GIN indexes on `predictions."claimText"` and
  `tags.name`), `pg_stat_statements` (`20260905000000`; the view only answers
  when postgres runs with `shared_preload_libraries=pg_stat_statements`, which
  `docker-compose.prod.yml` / `docker-compose.staging.yml` set).
- The `daatan` DB user is the superuser; there is no `postgres` user. Prod
  container `daatan-postgres` (DB `daatan`), staging `daatan-postgres-staging`
  (DB `daatan_staging`).

### Probability scales (the #1 source of bugs — read this)

| where | scale | type |
|---|---|---|
| `Prediction.confidence`, `aiCiLow/High`, `ContextSnapshot.externalProbability`, `oracleSnapshot.mean/std/ciLow/ciHigh`, `ExternalMarketPriceSnapshot.probability`, `OracleCallLog.fallbackProbability` | **0–100** | Int (oracleSnapshot values Float) |
| Oracle wire format (`/forecast` response `mean/std/ci_low/ci_high`, and `oracleSnapshot.sources[].stance`) | **stance −1..1** (`p = (stance+1)/2`) | Float |
| `oracleSnapshot.sources[].certainty` | 0..1 | Float |
| `Commitment.probability`, `communityProbabilityAtCommit`, `aiProbabilityAtCommit` | **0.0–1.0** | Float |
| `AiEstimate.probability` (LASSO panel members) | **0–100**, null = abstention | Int? |
| `AiMemberScore.brierScore` | 0.0–1.0 (Brier, lower = better) | Float |

Conversion happens once, at the Oracul boundary (`stanceToPercent` in
`src/lib/services/oracle-snapshot.ts`). Rows written before v1.31.2 originally
carried `mean`/`std` on the raw stance scale; a one-time prod data fix
(2026-07-08) normalized them all to percent (`mean → (m+1)/2·100`, `std → ·50`),
so every stored row is now percent and readers need no scale detection. The
caveat survives only in backups taken before 2026-07-08 — re-run
[`scripts/normalize-oracle-snapshot-scale.sql`](../scripts/normalize-oracle-snapshot-scale.sql)
after restoring one (executable dry-run/apply/verify steps + the exact
code-verified per-environment cutoff timestamps, not just this prose).

## Forecasts — `predictions`

The central table (`Prediction`). Field groups:

- **Author**: `authorId`. A forecast an admin published as Daatan (daatan#2301) has the
  Daatan account (`username: daatan`, `isBot`, no `BotConfig`) as author, and the admin in
  `prediction_creators` (`predictionId` PK, `userId`, `createdAt`). That is a table rather
  than a column so no `include` of a prediction, spread into a public response or page
  props, can carry it: only admin reads select it.

- **Content**: `claimText` (canonical English, ≤500), `detailsText`,
  `resolutionRules`, `slug` (+ `prediction_slug_aliases` for 308 redirects
  after re-slugs), `originalLanguage` (non-English originals preserved in
  `prediction_translations`), `headline` (self-contained future-tense card label, ~5-10 words, max 12 words / 60 chars (#1823) generated from
  `claimText` by `src/lib/llm/headline.ts`, daatan#1814; null = cards show the claim,
  cleared to NULL whenever the claim changes; `''` = generated but rejected by the
  polarity/length guard; existing NULL/`''` rows are never backfilled, cards show the claim).
  A reviewed, display-only replacement for a published headline lives in
  `prediction_headline_revisions` (`predictionId`, `headline`, `previousHeadline`,
  `claimHash`, `reason`, `batch`, `revokedAt`; unique per prediction + batch). The card
  shows the newest non-revoked revision whose `claimHash` matches the current claim;
  `predictions.headline` is never rewritten. See
  [LLM_ARCHITECTURE.md § Card headline](LLM_ARCHITECTURE.md#card-headline-1814).
  `text_changed_at` (`textChangedAt`, daatan#2274): when `claimText` or
  `resolutionRules` last changed. Written **only** by the `prediction_text_changed_stamp`
  BEFORE UPDATE trigger, so every writer counts — the edit route, the rules backfill,
  translation re-derivation, the question rephrase and a hand-run `UPDATE` alike. NULL =
  not edited since the trigger landed (2026-11; no backfill). Evidence-pool rows read
  before it answered the old text: `textStalePoolRowWhere` in `evidence-pool.ts`, the
  `forecast-text-stale` health alert, and the remediation scope `text-edit`.
  Nothing re-reads them automatically, by decision (daatan#2274): such edits are rare, and a
  re-read can move a public number, so a person starts it. After an edit that changes the
  **meaning** of an `ACTIVE` forecast, run that scope
  ([API.md](API.md), `POST /api/admin/evidence-pool/remediate`), once the last edit is
  10 minutes old. Until then the published number partly answers the old question.
  An edit of the claim made with raw SQL also skips the headline regeneration the app does on
  save: a revision stops matching by `claimHash`, and the card falls back to the
  `predictions.headline` written for the old claim.
- **Outcome**: `outcomeType` (BINARY | MULTIPLE_CHOICE | NUMERIC_THRESHOLD),
  `outcomePayload` JSON, `prediction_options` rows for MC/numeric,
  `resolveByDatetime` (the platform deadline).
- **Lifecycle**: `status` — DRAFT → ACTIVE → PENDING → RESOLVED_CORRECT /
  RESOLVED_WRONG / VOID / UNRESOLVABLE, plus PENDING_APPROVAL for bot drafts.
  Resolution fields (`resolvedAt/ById`, `resolutionOutcome`, `evidenceLinks`,
  `resolutionNote`) are filled by human resolvers.
- **AI estimate cache**: `confidence` + `aiCiLow`/`aiCiHigh` +
  `awaitingAiResolution` are a **denormalized cache of the latest
  ContextSnapshot**, maintained only by the `recordEstimate` funnel (below).
  `confidence` predates the funnel as "bot metadata" — treat it as the current
  AI probability, not a bot field. `awaitingAiResolution` is level-based for
  organic estimates (set while `confidence` ≥ 90 or ≤ 10, recomputed on every
  write, never sticky) and only affects the Awaiting-Resolution tab, never
  `status`. A **settlement pin** is its own class (daatan#1248): its
  `confidence` is the Oracul's `settlement_stance` constant (~97), not a level,
  so a pinned write enters the band only when its snapshot pool backs it —
  ≥2 settling votes **and** either ≥25% of the pool (daatan#1525) or ≥4
  distinct settling outlets (daatan#2121: on a long-running forecast the pool
  is mostly pre-event articles, so the share alone became unreachable). The
  same bar gates the latch and the alert (`settlementBacking` in
  `settlement-backing.ts`). An unbacked pin is not published at all (retro#1198):
  `recomputeFromPool` takes the pooled estimate the pin replaced, which glides like
  any other, and the pin stays on the snapshot as `meta.weakPin`. An Oracul that
  does not send that estimate still gets the pin published, with the flag false and
  no high-confidence Telegram alert. A **latched** forecast (`settled`) stays
  flagged on every write whatever its number, until it is resolved, the latch
  is cleared, or a human dismisses it — before this, the next unpinned write
  re-derived the flag from the bare level and the latch dropped out of the
  queue. The requote cron re-flags any ACTIVE, undismissed latch that lost it
  (`requeueStrandedLatches` in `temporal-clock.ts`).
- **Settlement latch**: `settled`/`settledAt` — set when the Oracul reports the
  outcome as an accomplished fact (≥2 independent sources). **One-way**: only
  ever set true by the funnel; a later unsettled run does not clear it; human
  resolution supersedes. **The latch holds the published number** (daatan#2558):
  while `settled` is true, a write that is not itself a backed pin leaves
  `confidence` at the pin (`getHeldPinProbability`: what the newest latching write
  published) and records the row as `publishCause = 'held'` with
  `meta.latchHold = { pool, pin }`. The row's `externalProbability` is still the
  pool's own number. The newest backed pin wins, so one on the other side replaces
  the held number and sends the settled alert again. Only `clearSettledLatch`
  releases the number: excluding pool rows and re-publishing does not. For a false
  pin the order is exclude the rows, clear the latch, then re-publish; clearing first
  lets the next push latch it again from the same rows. **Only a whole-pool aggregate sets the latch**: a single-run fallback
  (`resolvePooledEstimate` outcomes `pool-unavailable` / `single-run`) publishes its
  number but cannot latch, since a run of a dozen fresh articles clears the share bar
  that the forecast's pool does not. As of PR #1020, `settled` no longer locks commitments
  by itself — only a passed `resolveByDatetime` or an impossibility pin (a
  `claimDeadline` that has passed and agrees with `resolveByDatetime` within
  `DEADLINE_AGREEMENT_TOLERANCE_MS`) blocks new commitments (see
  `getCommitmentLockReason` in `commitment.ts`). `resolutionOverrodePin`
  (daatan#1234 check #2): null unless the pin/extreme `confidence` contradicted
  the outcome a resolver just declared — then true, since `resolvePrediction`
  rejects the request otherwise. See `detectPinContradiction` in
  `src/lib/utils/pin-contradiction.ts`. `settledClearedAt`/`settledClearedBy`
  (daatan#1498) are the latch's audit trail: `clearSettledLatch` nulls
  `settledAt` along with the flag, so it stamps these instead — otherwise a
  cleared forecast is indistinguishable from one that never latched.
- **Awaiting Resolution dismissal** (daatan#1659): `awaitingDismissedAt` /
  `awaitingDismissedConfidence`. `awaitingAiResolution` is recomputed from the bare
  probability on every `recordEstimate` write, so a human clear alone lasts one
  requote. A dismissal (admin "Dismiss from Awaiting Resolution", or clearing the
  settled latch) records the number the human saw; the flag stays false while the
  new estimate is within `AWAITING_DISMISSAL_STICKY_PTS` (5) of it, and the
  dismissal is forgotten on a larger move. The temporal clock's drift / unlatched-pin
  alerts skip dismissed forecasts. Resolution clears both columns. On a **latched**
  forecast the number is held at its pin (daatan#2558), so it never makes that larger
  move: a dismissal there stands until the forecast is resolved, the latch is cleared,
  or a backed pin lands on the other side. A dismissal made **before** the latch does not
  survive it (daatan#2606): the write that turns the latch on forgets the dismissal, even
  when the number stays put. That includes the dismissal an admin clear leaves behind, so
  a cleared forecast that settles again returns to the queue; dismiss it there to keep it out.
- **Temporal-model metadata** (glide; retro `TEMPORAL_MODEL_PLAN.md`):
  `claimDeadline` (parsed from claim *text* — deliberately distinct from
  `resolveByDatetime`; the two diverging triggers the divergence rule),
  `claimStart` (first day of the period the text states, 00:00 UTC; NULL when it states
  only an end date, and on every row classified before v5, daatan#2695),
  `claimDirection` (ARRIVAL/SURVIVAL/NONE), `claimArchetype` (only DIFFUSE is
  priced), `tauLeadDays`, `classifierVersion/At/Output`. NULL
  `classifierVersion` = queued for the requote cron's self-heal pass (ACTIVE
  rows only, 5 a run): either never classified (no glide), or re-queued by the
  `prediction_reclassify_on_claim_edit` trigger because `claimText` or
  `resolveByDatetime` changed — then the previous direction/deadline/archetype
  stay in place, and keep gliding, until the reclassification lands. The divergence check
  itself (`isDeadlineDivergent`, `src/lib/utils/deadline-divergence.ts`,
  daatan#1234) is a pure function shared by the temporal clock's glide-horizon
  selection and a non-blocking warning banner on the forecast edit form — the
  clock's server-only `temporal-clock.ts` re-exports the same
  `DEADLINE_AGREEMENT_TOLERANCE_MS` rather than each defining its own, so the
  banner and the clock's own behavior can never disagree about what counts as
  divergent. Three OTHER call sites (`ForecastDetailClient.tsx`'s impossibility
  check, `commitment.ts`'s lock reason, `backfill-temporal/route.ts`'s dry-run
  report) each hold an independent copy of the same 72h constant, by design —
  they predate this module and avoid pulling in `temporal-clock.ts`'s
  server-only deps for the same reason this module exists. Not consolidated
  here; worth a follow-up if a fourth copy needing the *same* semantics ever
  appears (the existing three aren't quite identical to `isDeadlineDivergent`
  — no "both already past" carve-out).
- **Alert dedup timestamps**: `deadlinePassedAlertAt`, `deadlineHeadsUpAlertAt` (daatan#1854), `teffProvisionalAlertAt`,
  `divergenceAlertAt` (requote cron), `marketDivergenceAlertAt` (market-sync
  cron) — single-shot alerts re-arm by timestamp comparison, not NULL checks.
  `settledDriftAlertAt` (daatan#1490: the newest evidence write's pool reads
  `SETTLED_DRIFT_PTS` or more away from the pin a latched forecast is held at,
  daatan#2558 — the requote cron flags it back into Awaiting Resolution) and
  `unlatchedPinAlertAt` (daatan#1498: the latest evidence snapshot asserts
  settlement while `settled` is false) use the `marketDivergenceAlertAt` idiom
  instead: set when the condition first holds, cleared once it stops, so a
  recurrence pages again. `agedPinAlertAt` (daatan#2596: settled votes too old or
  too weak to pin) is never cleared: a settled vote added after it re-arms it.
- **External market link**: `externalMarketId` (+ `LinkedAt`, `LinkMethod`
  'manual' | 'ai-confirmed' | 'imported', and `externalMarketInverted` when the
  market asks the opposite question — UI plots `100 − price`).
  `polymarketPrice` (0–1, daatan#1138) is reserved for a denormalized current
  market price; no writer populates it yet — the per-commit value lives on
  `Commitment.polymarketPrice` (below). The forecast page's market number
  (daatan#2323) reads the newest `external_market_price_snapshots` row instead,
  polarity-adjusted, greyed as stale after 48 h (`latestMarketReading`).
- **Moderation flag**: `moderationCheckFailed` (daatan#1318, also on `comments`) —
  true when the AI moderation check threw instead of returning a verdict; the
  content is published but flagged for manual review.
- **Bot-creation metadata** (`source='bot'`): `sentiment`, `extractedEntities`,
  `consensusLine`, `sourceSummary`.
- **Telegram running notification** (daatan#1215): `telegramMessageId`,
  `telegramChatId` — the currently-live "News article matched" message for
  this forecast, if any. `notifyNewsArticleMatched` (`src/lib/services/
  telegram.ts`) edits this message in place on a later match instead of
  sending a new one each time; both fields are overwritten when a fallback
  send happens (edit failed — outside Telegram's ~48h edit window, deleted,
  etc.). NULL = no notification sent yet.

## The AI-estimate stream — `context_snapshots`

Every AI-estimate write, from any path, is one `ContextSnapshot` row written by
**`recordEstimate`** (`src/lib/services/context.ts` — the single writer since
v1.33.0; design: retro `docs/ORACLE_VARIABLES.md` §6).
What a write stores and announces is decided by the pure `decideEstimateWrite` in the same
file; `recordEstimate` locks the forecast's row, reads the state and writes in one
transaction, then notifies. The lock comes before the read, so a write that overlaps
a pin sees the latch and is held (daatan#2540).

| column | meaning |
|---|---|
| `externalProbability` | the estimate (0–100) or null when the run produced no number |
| `origin` | which path wrote it: `creation` \| `analyze` \| `news-indexer` \| `backfill` \| `republish` (admin re-publish from the existing pool, `POST /api/admin/forecasts/republish`, `forecast-republish.ts`, daatan#1508) \| `clock`; **null = pre-funnel row** (guess from `externalReasoning` marker strings) |
| `kind` | pricing semantics: `evidence` (default) vs `clock` (daily glide requote). Clock rows are excluded from the public timeline and push dedup (`NOT_CLOCK` filters) |
| `articlesUsed` | Oracul evidence volume; null on legacy/LLM-fallback/clock rows |
| `oracleSnapshot` | full Oracle payload (see scale table above); null on the LLM-fallback path. `sources` is kept only on the newest row with a non-empty pool per (forecast, `kind`, `insufficientData`): older rows lose the key once their blobs are archived to S3 by `scripts/strip-snapshot-sources.sh` (daatan#2434, runbook below; the copies were 14 of the 15 GB on 2026-12-01). Read history from `sourcesSummary`/`sourcesDelta`, never from an older row's `oracleSnapshot.sources` |
| `oracleSettled` / `oracleMean` / `sourcesSummary` | scalar mirrors of `oracleSnapshot.settled`, `.mean` (when a JSON number) and `.sources` reduced to `{author, sourceName, stance, url, publishedAt}` (query audit 2026-09-05), so read paths stop detoasting the whole blob. **Derived by the DB, never written by app code**: the `BEFORE INSERT OR UPDATE OF oracle_snapshot` trigger `context_snapshot_mirrors` (migration `20260905000000`) fills them on every write, whoever writes, except that an UPDATE removing the `sources` key from an existing blob keeps the row's `sourcesSummary`/`sourcesDelta` and leaves its successor's delta alone (migration `20261201120000`, daatan#2434). The partial index `context_snapshots_settled_pin_idx ("predictionId", "createdAt" DESC) WHERE oracle_settled` lives in migration SQL only |
| `publishedProbability` / `publishCause` | what the page showed after this write, and why (daatan#2525, migration `20261210170000`). `publishedProbability` is `Prediction.confidence` as it stood when the write's transaction committed; `externalProbability` stays what the write computed (the raw pool value on an evidence row, the glide value on a clock row). On an open-ended (`DIFFUSE`) forecast an evidence write publishes the pool glided by its evidence age (`evidence-glide.ts`), so the two differ there; they also differ on a held write, where the pool has no dated row to glide by and the standing number stays. Once the horizon has passed and the evidence is newer than it, an evidence write publishes the raw pool. `publishCause`: `evidence`, `clock`, `pin` or `held`. Both are null on a write that produced no number and on every older row. Scoring (`calibration.ts`) reads `publishedProbability ?? externalProbability` |
| `sourcesDelta` | `sourcesSummary` as a change against the previous evidence snapshot of the same prediction — `{ base, upsert, removed }`, keyed by url (daatan#2158). Derived by the same trigger (migration `20261112000000`, backfilled by `20261112000001`), never written by app code; null when a url is missing/duplicated and on non-evidence rows. elections reads it instead of the whole re-listed pool, falling back to `sourcesSummary` when `base` isn't the row it just applied; daatan's article-dots query (`getArticleDotRows`, daatan#2300) reads each url's first sighting off it with the same fallback |
| `materialChange` | F17 (daatan#1236): false when this write's probability moved less than `EVIDENCE_ANCHOR_PTS` (3, daatan#2073; was 1) from the last material evidence row. Diagnostic only since daatan#2525: the published number no longer depends on it (there is no anchor and no hold flag). Default true |
| `evidenceAt` | F17: newest publish time among the sources behind this estimate, not the row's write time. Diagnostic only since daatan#2525 (the glide reads the pool's `mean_evidence_age_days`). Null when unavailable |
| `insufficientData` | the run abstained — UI shows "Insufficient evidence". Since daatan#1473 the prediction's published estimate is left standing, not cleared (below) |
| `meta` | on a write that was glided or held (an evidence write or the daily requote, one shape since daatan#2538, built by `glideMeta` in `evidence-glide.ts`), `{glide: {engineVersion, cause, pool, evidenceAgeDays, c, tEff, direction, at, ciLow, ciHigh}}`; requote rows written before daatan#2538 keep those keys flat in `meta`, without the band, and `glide-v1` rows carry `pLast`/`tLast` instead of `pool`/`evidenceAgeDays` (`at`: the instant the number was computed at, which a replay prices the row at; `createdAt` is the insert time) (`ciLow`/`ciHigh`: the band published with the glided number, read by the forecast page); on an abstention, `{abstain: {reason, poolSize}}`; when the estimate came from a pool aggregate, `{pool: {evidenceMass, nEff, ageAdjustedMass}}` (retro#458 Phase 2 diagnostics, daatan#1563) — the two can appear together on the same row |
| `summary` / `externalReasoning` | analyze-run LLM summary / writer reasoning marker |
| `engine` | which engine produced this estimate — `'v1'` \| `'v2'`, mirroring retro's `Provenance.engine` (daatan#1617). Real column (not `meta`), defaulted to `'v1'` at the DB layer so every existing and future row without an explicit value reads as v1. Plumbing for the paired v1/v2 scoring plan (`Daatan/docs planning/oracle-2-relations-graph.md` §8/§9) — no write path passes `'v2'` today; daatan doesn't call a v2 engine (gated on M4/daatan#1558) |
| `schemaVersion` | retro's `Provenance.schema_version` (`"1.0"` today) — the wire schema shape, not retro's free-form `/version` semver. Null on rows written before this column existed (daatan#1617), and NOT defaulted like `engine` |

**Replaying the published number** (daatan#2538). A `glide-v2` row stores what its number
was derived from, so the math can be re-run offline:
`scripts/replay-glide-export.sql` exports those rows (read-only; one JSON object per line)
and `npx tsx scripts/replay-glide.ts <export.jsonl> [out.json]` recomputes each with the
app's own `quotePoolWrite` and lists the rows whose number differs from the stored one. On
unchanged code every row is `same`; on a branch that changes `evidence-glide.ts` the list is
the forecasts the change moves. `--now=<ISO date>` prices each forecast's newest row at a
later moment instead. No database, Oracul or model call. The export names real forecasts:
keep it out of the repo.

Funnel invariants: `confidence` and `aiCiLow/aiCiHigh` on the prediction move
**atomically** (written together, cleared together, or both untouched — never one
without the other); the settled latch and all notifications are decided by the
per-origin policy table in `context.ts`.

**An abstention does not clear the published estimate** (daatan#1473). It says *this run*
found no usable evidence; it is not a verdict on the number already published, which came
out of a pool that only ever grows. One `analyze` run wiped a 115-article,
settlement-verifier-approved 97% and left the forecast blank for ~23 h with no self-heal.
`recordEstimate` therefore branches on the abstention's **reason**, not on the bare
`insufficientData` boolean: only a reason listed in `CLEARING_ABSTAIN_REASONS` clears the
needle, the band and `awaitingAiResolution` together; every other reason — including an
unknown one — takes the same no-op the "run produced no number" case takes. That set is
empty today and exists for a pool-*staleness* abstention (retro#416's valve), which would be
a verdict on the prior number; discriminating by pool *size* instead would make that valve
inert on exactly its target population. The abstention is still recorded on the snapshot
(`insufficientData: true`, plus `meta.abstain = {reason, poolSize}` — previously logged
only), which is what the UI reads.
Known bypass: bot creation (`bots/stake.ts`) still writes predictions directly.

Supporting tables: `context_timings` (per-analyze phase latencies),
`oracle_call_logs` (every Oracul API call: type, source workflow, provider
chain, failure reason, LLM-fallback flag, and — for FORECAST/LLM calls, once
retro reports it — per-call LLM token usage (`promptTokens`…`cacheWriteTokens`,
docs#57 item 3) — the observability layer for the search/forecast chain).

### Stripping superseded snapshot pools (daatan#2434)

`scripts/strip-snapshot-sources.sh` removes `oracle_snapshot.sources` from every row created
before `CUTOFF` that a newer row has superseded. It keeps the newest non-empty pool per
(forecast, `kind`, `insufficientData`). First it streams those blobs to a new object,
`gs://daatan-prod-backups-654644841675/archive/context-snapshot-sources/<cutoff>-<written at>.jsonl.gz`
(another bucket via `GCS_BACKUP_BUCKET`). The bucket refuses deletes for 14 days and never expires
`archive/`. The AWS-era archives were copied there on 2026-12-03 and 2026-12-07, so a restore finds
all of them in this one place. `deploy.yml` ships the script to `~/app/scripts` on prod and staging.
The script's header lists the steps.

**On prod it runs daily** at 10:00 UTC, between the 04:00 and 16:00 backups, from
`daatan-snapshot-strip.timer` on the VM (units in `infra/gcp/systemd`). The run uses
`APPLY=1 STRIP_NOTIFY=1`, with no `VACUUM FULL`: plain `VACUUM` lets the table reuse the space it
frees. On 2026-12-24 and 2026-12-25 it archived 507 and 433 rows and took about 20 minutes. The
archive grew by about 0.16 GB a day over 2026-12-16 to 2026-12-25. How you hear about it:

- a failure posts `[production] Snapshot strip FAILED` with the reason to the **clean**
  Telegram channel;
- a finished run posts one `🧹 Snapshot strip:` line to the **noisy** channel;
- a held backup lock at 10:00 is a failure, not a skip, because no backup should be running then;
- `watchdog.yml` posts to clean when the newest archive under
  `archive/context-snapshot-sources/` is more than 3 days old. That catches a schedule that never
  fires.

A failure the script itself cannot report, such as systemd stopping the run at its 3 h limit, is
posted to the clean channel by `daatan-job-failed@` (`OnFailure=`), with the last journal lines. Past
runs: `sudo journalctl -u daatan-snapshot-strip.service`. Archives are kept indefinitely (Mark,
2026-12-02).

What it guarantees:

- **The mirrors survive.** It aborts unless migration `20261201120000` (the trigger guard) is
  in place. Each batch fingerprints `sources_summary`, `sources_delta`, `oracle_mean` and
  `oracle_settled` before and after inside its own transaction, and rolls back and stops on
  any difference. The whole pre-cutoff history is fingerprinted again at the end.
- **Only archived rows are stripped.** The archive's id list is verified before any strip, and
  an existing archive object is never overwritten. A blob that changed after it was listed is
  skipped (md5 check) and the next run takes it.
- **Rating prompts keep their article.** Each prompt's own `sources[]` entry is copied into
  `article_rating_prompts.matched_source` first.
- **It never overlaps a backup or the restore check.** It takes the backup lock. A backup that
  fires while it runs skips its slot.
- **It writes nothing big to the local disk.** Only small id lists go to `STATE_ROOT`.
- **It can't fill Postgres' disk.** The first prod run (v1.93.2, 2026-12-01) did: its archive
  query had an `ORDER BY`, so Postgres built every blob as text and sorted them all in
  `pgsql_tmp`, from 57% to 100% of the disk in 8 minutes. It failed with nothing stripped. Since
  v1.93.4:
  - no query sorts or buffers blobs: the archive is one `COPY ... TO STDOUT` per `BATCH` ids,
    by primary key, streamed to S3;
  - every session runs with `temp_file_limit` = `TEMP_FILE_LIMIT`, so a query that tries to
    spill more fails on its own;
  - each archive, strip and restore chunk first checks that Postgres' volume has `MIN_FREE_GB`
    free, and stops if not.

| env | default | meaning |
|---|---|---|
| `APPLY` | `0` | `0` is a dry run: counts only, writes nothing |
| `CUTOFF` | 1 hour ago | `YYYY-MM-DDTHH:MM:SSZ`; rows created later are not touched |
| `VACUUM_FULL` | `0` | `1` returns the freed space to the disk (ACCESS EXCLUSIVE lock, 10 s lock timeout, 5 tries) |
| `BATCH` | `500` | ids per archive `COPY`, rows per strip transaction and per restore transaction |
| `TEMP_FILE_LIMIT` | `1GB` | `temp_file_limit` for every session (needs a superuser role, as prod's is) |
| `MIN_FREE_GB` | `5` | stop before any chunk when Postgres' volume has less free |
| `STATE_ROOT` | `$HOME/strip-runs` | per-run id lists and progress. Re-running with the same `CUTOFF` resumes. Run dirs older than 14 days are pruned (the schedule uses `/root/strip-runs`) |
| `STRIP_NOTIFY` | `0` | `1` (the schedule): Telegram on failure (clean) and on success (noisy), and a held lock fails instead of skipping. Credentials from `~/app/.env` |
| `RESTORE` | — | an archive object name: puts those blobs back (with `APPLY=1`). Set but empty is refused, so an unfilled `RESTORE=$NAME` can't turn into a fresh strip |
| `DB_CONTAINER` / `DB_NAME` | prod values | staging: `daatan-postgres-staging` / `daatan_staging` |
| `DEPLOY_PLATFORM` / `GCS_BACKUP_BUCKET` | `aws` / `daatan-prod-backups-654644841675` | `gcp` keeps the archive in GCS. Every run needs `gcp`: the S3 bucket behind the script's `aws` default was deleted on 2026-12-22 (Daatan/platform#76). A staging run also needs `GCS_BACKUP_BUCKET=daatan-staging-backups-654644841675`: without it the script lists the production bucket, which the staging VM may not read, and stops |

**The one-off backfill.** Done on 2026-12-01: 38,233 rows archived (6.74 GB) and stripped in
3 h 39 min. `context_snapshots` went from 16 GB to 1154 MB and the database from 16 GB to
1507 MB. The steps below stay as the procedure for any large manual run, such as a catch-up
after the schedule was off for weeks. Before you start:

- The release with migration `20261201120000` must be live, and its pre-migrate dump already
  deleted. That dump (~7 GB) does not take the backup lock, so tag that release outside
  04:00–04:40 and 16:00–16:40 UTC, when the restore check already holds a restored copy on the
  disk.
- The release with this script must have shipped it.

The real run goes through `systemd-run`, whose environment is not your IAP shell's, so the
staging rehearsal uses exactly that form. `<env>` below stands for the `--setenv=` flags of the
step. Both VMs are on GCE (staging since 2026-12-04, prod since 2026-12-07), so every run below
needs `--setenv=DEPLOY_PLATFORM=gcp`: the script's default is `aws`, and on a VM with no AWS
credentials its preflight stops at "cannot list s3://…" (or "aws is not on PATH") before it
writes anything. The daily timer sets it through `infra/gcp/host-job.sh`.

1. **Rehearse on staging.**
   - Turn staging on: `gh workflow run staging-up.yml -R Daatan/daatan`.
   - Staging is the GCE VM `daatan-staging`, reached over IAP.
   - Each run uses the staging values from the table:
     `systemd-run --collect --wait --pipe --unit=strip-sources --setenv=HOME=/root --setenv=DB_CONTAINER=daatan-postgres-staging --setenv=DB_NAME=daatan_staging --setenv=DEPLOY_PLATFORM=gcp --setenv=GCS_BACKUP_BUCKET=daatan-staging-backups-654644841675 <env> /home/ubuntu/app/scripts/strip-snapshot-sources.sh`
     (`--wait --pipe` prints the output into your shell).
   - First a dry run with no `<env>`, then `--setenv=APPLY=1 --setenv=VACUUM_FULL=1 --setenv=BATCH=2`,
     then `--setenv=APPLY=1 --setenv=BATCH=2 --setenv=RESTORE=<the archive it printed>`.
     `BATCH=2` makes staging's few rows go through many archive, strip and restore chunks.
   - Then check the staging forecast pages.
2. **Dry-run on prod**, on the VM `daatan-prod` over IAP:
   `systemd-run --collect --wait --pipe --unit=strip-sources --setenv=HOME=/root --setenv=DEPLOY_PLATFORM=gcp /home/ubuntu/app/scripts/strip-snapshot-sources.sh`
   (the prod container, database and GCS bucket are the defaults). The dry run also checks that
   `gcloud`, `docker` and `flock` are on the path and that the archive prefix can be listed.
   - Go on only if `would strip` is in the tens of thousands of rows and about 13 GB.
   - Go on only if `have no pool entry for their url` is a handful of prompts at most. The
     2026-12-01 sample matched 423 of 423, so more than that means the URL join is wrong:
     stop and look.
3. **Pick the hour.** Start in a quiet hour that begins **after** the 16:00 UTC (or 04:00)
   backup and its restore check finish. The first run reads every blob several times (about
   14 GB), uploads about 6–7 GB and reads it back, so it takes tens of minutes.
   - The strip rewrites every big row, so it writes a lot of WAL. That is only a disk risk if
     something keeps the WAL around. On 2026-12-01 there were no replication slots,
     `archive_mode` was `off` and `max_wal_size` was 1 GB. Re-check before the run:
     `SELECT count(*) FROM pg_replication_slots; SHOW archive_mode;`.
   - Watch `df -h /` while it runs.
4. **Start it detached** (no `--wait`), so a dropped IAP session can't kill it halfway:
   `systemd-run --collect --unit=strip-sources --setenv=HOME=/root --setenv=DEPLOY_PLATFORM=gcp --setenv=APPLY=1 --setenv=VACUUM_FULL=1 --setenv=CUTOFF=<now minus 1 h, fixed> /home/ubuntu/app/scripts/strip-snapshot-sources.sh`
   - Follow it with `journalctl -u strip-sources -f`.
   - If it stops for any reason, run the same command again with the **same** `CUTOFF`. It resumes.
5. **Check the result:**
   - the last log line gives the sizes: `context_snapshots` should be about 13–14 GB smaller;
   - `df -h /`;
   - `/api/health`;
   - a forecast page (sources panel and article dots);
   - an elections chart;
   - the next backup in `gs://daatan-prod-backups-654644841675/backups/`, which should be much
     smaller.

**Undoing it:** `RESTORE=<archive object name> APPLY=1` on the same script (on the VM with
`DEPLOY_PLATFORM=gcp` too: a restore reads only the bucket of its platform). A blob that carries
`sources` again re-derives the same mirrors; the integration test checks exactly that. It runs
`BATCH` rows per transaction; a failed chunk stops it, the chunks before it stay restored, and
running it again is safe.
The archive is under Object Lock (GOVERNANCE, 14 days), and the bucket's lifecycle rule expires
only `backups/`, so archives stay.

## Calibration — `calibration_records`

One row per resolved **binary**, frozen at resolution time (daatan#1233). Written
by `recordCalibration()` from `resolvePrediction`, **after** the resolution
transaction commits — a defect in a research row must never be able to roll back
a resolution, which is also why that function never throws.

It exists because every number in it is one the system *overwrites*: the glide
requotes daily, so "what did we publish 7 days before this resolved" is only
answerable while snapshot history survives, and only via a lateral join nobody
re-runs. The consequence was that system calibration had been measured exactly
once (2026-08-01: Brier 0.298 over 17 scorable pairs — worse than always
answering 50%; CI-width-vs-error correlation −0.07).

| column | what |
|---|---|
| `p_final`, `p_final_at`, `p_final_kind`, `p_final_origin` | the last published probability before resolution, 0–100. **Includes `kind='clock'`** — the glide's requote is what the page showed, and scoring the system means scoring what it said. The kind/origin columns are what let a fit separate clock from evidence afterwards. |
| `ci_low`, `ci_high`, `settled_at_final` | the Oracul's interval at that instant (percent) and whether it was a settlement pin. The CI-honesty check is the point — audit F16 predicts these widths carry no risk information. |
| `p_7d`, `p_30d` (+ `_at`) | the same published number as of 7/30 days before resolution — Brier-by-horizon. Null when the forecast had said nothing that far back. |
| `clock_snapshots`, `evidence_snapshots` | the denominator for the glide backtest. |
| `disputed`, `dispute_note` | set when the resolver knowingly overrode a contradicting settlement pin / extreme AI confidence (daatan#1234 check #3, gated by `resolutionOverrodePin` on the prediction — see `detectPinContradiction`), so the pair can be excluded from a fit instead of silently poisoning it. **Create-only**: `recordCalibration()`'s upsert never touches either column on an existing row — only a future manual admin action should change them once set. |

**Nothing derived is stored.** Brier, log score and calibration bins all follow
from `p_final` + `outcome`; a derived column that can disagree with its inputs is
the defect this codebase keeps finding elsewhere.

Backfill: `npx tsx scripts/backfill-calibration-records.ts [--dry-run]`,
idempotent, and it reuses the live writer's own selection rules rather than
reimplementing them. Expect many rows with `p_final = null` — most resolutions
predate Oracul snapshot coverage, and a null record is the honest way to say
"not scorable".

## Evidence pool (foundation layer) — `evidence_pool_articles`

Per-forecast, keyed by `(predictionId, urlHash)` — `urlHash` is `hashUrl()`
(same normalization as `NewsAnchor`), so http/https and trailing-slash variants
of the same URL collapse to one row. An address that differs only by `www.` or a
tracking parameter is matched to the stored row when it is claimed
(`storedIdentity`, daatan#2759) and takes that row's hash. A finished article is not
read again under its second address. Started as a write-only foundation layer
(2026-07-09, retro `docs/ORACLE_VARIABLES.md` §6 part 2); since v1.60.0 it is
the source of truth the estimate is recomputed from (see below), and since
2026-07-16 also what the elections consumers render (elections app #50/#51,
and, until #2011 removed it, daatan's `/elections` matrix #1147). `analyze`/`news-indexer`/`backfill`/`retry`/`remediate` (`PoolOrigin`) write
their per-source signal here (`addArticlesToPool` in
`src/lib/services/evidence-pool.ts`) alongside their existing
`ContextSnapshot`/`Prediction` writes. The row IS the extraction
cache: re-discovering an already-pooled article updates its stored signal in
place.

**Fixed: re-discovery no longer re-extracts unchanged content.** Confirmed on
prod (2026-07-21) that overwriting on re-discovery was NOT always a no-op: a
single ynet article's stance ranged -0.33 to -0.81 across ~30 re-discoveries in
2 days, with no edit to the underlying story — a genuine extractor
non-determinism, not a duplicate write (elections' url+stance dedup correctly
left it alone, since the value really did differ each time). Each
re-extraction's drift also fed `recomputeFromPool`'s whole-pool aggregate, so
it wasn't only a display concern — the persisted `oracleSnapshot.mean` could
absorb it too.

Root cause ([daatan#1172](https://github.com/Daatan/daatan/issues/1172)): the
content-hash claim gate (`claimArticleForExtraction`/
`claimArticlesForExtraction` below) already existed and correctly computed,
per article, whether its content had changed since it was last pooled — but
`analyze`/`news-indexer` only used the gate's result as an all-or-nothing
"is there anything new in this batch at all" check, then sent the *whole*
batch to the extractor regardless, re-extracting and overwriting
content-unchanged articles right alongside genuinely new ones.
`analyze` additionally had no gate at all before this fix. All three call
sites (`analyze`, `news-indexer`, `backfill`/`retry`) now filter to only the
newly-claimed articles before calling the Oracul; a batch where nothing is new
reads the existing pool aggregate directly instead of extracting or falling
back to an ungrounded LLM guess. Elections' display-only trailing-median
smoothing (`combined-chart.ts`) remains in place as defense-in-depth, but the
underlying instability is now addressed at the source.

**`remediate` is the one origin that deliberately defeats the content-hash gate.**
The fix above makes unchanged content a no-op, which is correct for every organic
path — but it also means a row extracted by an *older, wronger* extractor can never
be re-read, since its content hasn't changed and never will. The backward
remediation (`POST /api/admin/evidence-pool/remediate`, daatan#1493) therefore nulls
`contentHash` on its target rows before re-driving them, which routes them down
`claimArticleForExtraction`'s supersede-and-insert arm instead of its in-place
re-claim arm. That choice is what makes the run reversible: every prior reading
survives as a superseded version, and a bad remediation is undone by dropping the
new head and clearing `supersededAt` on its `supersedesId` parent, in that order.
**That order is enforced, not advisory** — clearing the parent first leaves two rows
reading as current, and the partial unique index rejects it outright with
`evidence_pool_articles_current_url_key` on `(predictionId, url_hash)` (verified
against a real chain on staging, 2026-08-19). So a revert attempted backwards fails
loudly and changes nothing, rather than half-applying; but it also means the delete
genuinely has to come first, or the revert simply will not run.
The corollary is a rule about *when* it is legitimate — re-extraction can only
repair a verdict if the extractor's INPUT can differ (a fixed prompt, a new guard, a
body that fetches this time). On byte-identical input with an unchanged extractor,
any movement is sampling variance, and remediating it launders noise into the
published number.

Rows move through a claim lifecycle: `claimArticleForExtraction` inserts/claims
a row as `PENDING` (a claim older than 10 min counts as abandoned and can be
re-claimed), a successful extraction completes it, and everything a run claimed
but got no signal for is released as `FAILED` with a `statusReason`.

A `COMPLETE` row has a `statusReason` only for the moment a news-indexer push is
publishing the number that includes it (`publishing`, daatan#2710). A retry of that
push waits while the mark is fresh and takes over once it is older than 2 minutes.

**Re-claiming a FAILED row** (daatan#1232) is gated on three things, and the gate
distinguishes *new evidence* from *a retry*:

- **Content changed** (`contentHash` differs, or is null on a pre-fingerprint row) —
  re-claims **immediately, whatever the row's previous outcome was**. That is genuinely
  new evidence (a live-blog update), and it is also the documented escape hatch that
  keeps terminal rows revivable.
- **Same content, non-terminal failure** — re-claimable only after
  `FAILED_RECLAIM_BACKOFF_MS` (24 h, matching `pool-retry`'s `RETRY_MIN_AGE_MS`).
- **Same content, previous failure was on the WIRE** (`TRANSPORT_NULL_REASONS` —
  `oracle_timeout`/`oracle_network`) — re-claimable after `TRANSPORT_RECLAIM_BACKOFF_MS`
  (60 s) instead (daatan#1261). The 24 h figure is priced against an article that
  *always* nulls, which assumes the last run told us something **about the article**;
  a client timeout does not. retro does not cancel on disconnect, so the run we
  abandoned very likely completed and is sitting in its `forecast_cache` for an hour —
  and a 1 h cache against a 24 h floor can never overlap, which is exactly what made
  daatan#1262 impossible by construction. 60 s rather than 0 so a hard-down Oracul
  still cannot be hot-looped by the re-push cycle. This arm only ever *widens* the
  window: the 24 h arms already matched these rows, since a transport reason is not
  terminal.
- **Same content, terminal reason** (`TERMINAL_POOL_REASONS`) — never re-claimed.

This used to be a bare `{ status: 'FAILED' }` arm: no age gate, no reason filter. Since
news-indexer re-pushes the same article set on every poll cycle while its 5-minute
cooldown rolls, an always-null article looped `FAILED → PENDING → FAILED`, burning a
full Oracul run (fetch + gatekeeper + extractor) every few minutes — and "terminal" was
true of the sweep but false of every organic re-push, because only `pool-retry` honoured
it. The schema comment "eligible for retry once stale" was stricter than the code.

**The null family** (daatan#1231) — the Oracul produced no forecast, split by WHY.
This used to be one string, `oracle_null`, covering six different situations: 73% of
the 200 most recent pool fetches (2026-07-31) carried it, and because
`getOraculForecast` never throws, a 12-second client timeout and a deliberate
all-articles-off-topic abstention wrote byte-identical rows. The real cause survived
only in `OracleCallLog.failureReason`, which the retry sweep never reads.

| reason | meaning |
|---|---|
| `oracle_abstain` | the Oracul RAN and declined (`insufficient_data`) — usually its gatekeeper rejecting every article |
| `oracle_timeout` | no answer within daatan's client budget (40 s on the background paths — 30 s from daatan#1254, then raised to 40 s; 12 s before that, against a server whose measured p99 is 25 s — that inversion recorded 15.3% of news-indexer forecasts as failures at exactly 12,002 ms). retro does **not** cancel, so a timeout here does not mean the forecast was never produced |
| `oracle_network` | transport failure other than a timeout |
| `oracle_http` | retro answered non-OK, or a 2xx body failed the shape check (`upstream-schemas.ts`, daatan#2386) |
| `oracle_unconfigured` | no Oracul URL/key on this deployment — says nothing about the article |
| `oracle_placeholder` | retro returned its stub response |
| `oracle_no_articles` | ran, but produced no usable mean / zero articles used |
| `oracle_null` | residual, and every row written before the split |

These reasons are daatan's slice of a chain that starts in news-indexer and passes through
retro; each of those keeps its own, differently-named drop labels, and no single store holds
an article's whole journey. The cross-repo map is
[funnel.md](https://github.com/Daatan/docs/blob/main/funnel.md) — §9 lines the
three vocabularies up side by side.

Consumers must match the whole family via `ORACLE_NULL_REASONS` (`src/lib/services/oracle.ts`),
never the literal `'oracle_null'` — the retry sweep's second-strike rule did the
latter, and a strict-equality check would silently stop finalizing rows.
**Retry policy is no longer uniform across the family.** The transport classes
(`TRANSPORT_NULL_REASONS` — `oracle_timeout`/`oracle_network`) are treated as *we never
got an answer* rather than *the articles said nothing*, and they alone get the 60 s
re-claim lane above and the re-ask below (daatan#1261/#1262). An abstention on identical
input still buys the same answer, so it keeps the full 24 h backoff.

**Going back for an abandoned run (daatan#1262).** retro finishes a forecast the client
hung up on and stores it in `forecast_cache` for `cache_ttl_seconds` (3600). daatan used
to never read it — its earliest re-ask was 24 h — so ~72 completed Claude Haiku 4.5
extractions a day were paid for and discarded. On a transport class the push route and
the retry sweep now schedule `scheduleOraculReask` (`src/lib/services/oracle-backfill.ts`),
which after `REASK_DELAY_MS` (120 s) re-drives the run through `refreshOracleSnapshot`:

- **The article set must be IDENTICAL.** retro keys the cache on
  `sha256(question | max_articles | md5(sorted urls)[:12] | claim_direction|claim_deadline)`,
  so the re-ask carries the *claimed subset* — what was actually sent — not the whole push.
  A set that merely overlaps is a different key and re-runs the extractor, paying twice to
  save once. `claim_created_at`/`claim_archetype` are **not** in that key and may vary.
- **120 s is sized off retro's clocks**, not ours: retro caps a run at
  `forecast_timeout_seconds` (90 s) from its own request start, so by then the run has
  either completed and cached or given up. It must also exceed the 60 s re-claim backoff,
  or daatan's own gate refuses the re-ask as `unchanged`.
- **One attempt.** The re-ask runs with `reask: false`, so a re-ask that times out again
  does not chain; the row falls back to the daily sweep. Concurrent re-asks are capped.
- **Known ceiling:** retro runs gunicorn `--workers 2` and its forecast cache is
  per-process in memory, so a re-ask lands on the worker holding the entry roughly half
  the time. A miss still returns a real forecast and still completes the pool row — it
  just costs a second extraction instead of nothing. So the recovered-**estimate** rate is
  ~100% and the *free*-recovery rate is ~50%. Making it deterministic needs a shared cache
  on retro's side.
- A recovered push persists via `saveOracleSnapshotOnly`, so the estimate lands but the
  ContextSnapshot reads as a background refresh rather than a news-indexer match, and no
  Telegram notification fires.

Other reasons: `oracle_omitted` (the Oracul ran but its gatekeeper dropped the
article — terminal), `oracle_unfinished` (daatan#2485 — retryable: a run's leftover
claims when its `outcome_counts` show an article the Oracul did not finish for a reason
a re-ask can get past: `timeout` (its 35 s per-article limit), `gate_error`,
`extract_error` or `unhandled_error`. `empty_text`, a failed page fetch, does not count:
it repeats for the same URL. Such an article is missing from the response exactly like a
gatekeeper rejection, and the histogram does not say which URL it was, so every leftover
of that run gets this reason instead of `oracle_omitted` / `oracle_abstain` /
`oracle_no_articles`. Not a null class, and a declining run that left an article
unfinished is no second strike, so pool-retry never finalizes on it. A genuinely
rejected leftover lands on its verdict at the next run that finishes every article.
There is no attempt cap: an article that times out on every run is re-asked by each
sweep and organic 24 h re-claim while its forecast is ACTIVE, as `oracle_timeout` rows
already are), `oracle_null_final` (two consecutive **attributable** null runs —
terminal, stamped by the retry sweep's attempt cap), `reextract_no_signal`,
`stale_published_date` (terminal, **and `excluded: true`**: the publish-date admission
gate, daatan#1651 — the article was published more than `STALE_PUBLISHED_REJECT_DAYS`
(365) before the forecast's `createdAt`, so it is coverage of a *previous* instance of
the event and never reaches the extractor; 180–365 days is admitted with a
`evidence_pool_stale_published_warn` log line only. Reversible by un-excluding the row
in the admin pool; the gate never re-excludes an existing row),
`undated_published` (terminal, **and `excluded: true`**: the same gate's other arm,
daatan#1679 — no parseable publish date at all. Refused for a sharper reason than the
stale arm: an undated article does not *fail* the temporal checks, it *skips* them —
`publishedDaysBeforeClaim` returns null so the stale gate cannot fire, and #1507's
already-occurred audit filters it out before counting. Needs no `createdAt`, since an
article is undated regardless of what it is claimed against. Equally reversible by
un-excluding. This population used to be invisible: news-indexer#122 stamped crawl time
on undated articles, indistinguishable from a real date, which is how a December-2022
op-ed reached 2026 election forecasts at stance 1.00).
`publishedDateSource` (daatan#1679 item 2) records where `publishedDate` came from, as
news-indexer reports it (`article.published_at_source`, news-indexer#426): `page` (read
off the article), `feed` (RSS/Atom pubDate), `pushed` (MTProto message / tweet
timestamp), `url` (parsed from a dated URL path). Null means *unknown* — rows written
before the column and articles predating the upstream field — never a defect; no
backfill beyond `scripts/copy-down-published-dates.ts`, which stamps `pushed` on `t.me`
rows news-indexer has no record of.

**"Attributable" is the load-bearing word (daatan#1253).** Only
`ATTRIBUTABLE_NULL_REASONS` — `oracle_abstain` and `oracle_no_articles` — retire a
row: those mean the Oracul received the articles, ran, and produced nothing anyway.
`oracle_timeout` / `oracle_network` / `oracle_http` / `oracle_unconfigured` /
`oracle_placeholder` are facts about the wire, not the evidence, and legacy
`oracle_null` (pre-#1231, before the six causes were split out) conflates all six
so its cause is unknown — it can never earn the two-strike `oracle_null_final`
finalization real split-cause rows get, and until daatan#1522 it wasn't in
`TERMINAL_POOL_REASONS` either, so these rows retried forever. `retire-legacy-null`
(`POST /api/admin/evidence-pool/retire-legacy-null`, one-off, not scheduled) stamps
them `retired_legacy` — a new entry in `TERMINAL_POOL_REASONS` — to close that gap.
Both strikes are checked:
the row's prior reason AND this run's failure class. This matters because one sweep
call carries up to `DEFAULT_MAX_ARTICLES` (15) rows on a **single** Oracul call — a
lone client timeout used to stamp the whole batch terminal on zero information about
any article in it (94.9% of terminal rows were retired in multi-row groups). Since
`oracle_null_final` is in `TERMINAL_POOL_REASONS`, that loss was silent and beyond
the sweep's reach. Pre-split `oracle_null` rows consequently no longer reach the cap
via the sweep — deliberate: one extra Oracul look a day is far cheaper than a
wrongly-retired article.
`extractor_error` is **no longer written**: it was stamped in a `catch` around
`getOracleForecast`, which never throws, so the branch was dead code (removed in
daatan#1231). Historical rows carrying it remain retryable. The retry sweep (`src/lib/services/pool-retry.ts`,
exposed at `POST /api/admin/evidence-pool/retry`, driven by the weekly
`Retry Pool Extractions` workflow) re-pushes retryable rows through
`refreshOracleSnapshot`, biggest ACTIVE-forecast backlogs first, one attempt
per row per 24 h. It takes current versions only: a replaced row is one the claim gate never
writes to, so it kept its place at the front and stalled the run (daatan#2572). A row the
publish-date gate refuses is stamped with that gate's terminal reason (`refused` in the
response) instead of being re-driven. Terminal rows are still revivable organically: a re-push with
changed content re-claims the row. A second, manual-only re-drive writing
`origin: 'retry'` is the degraded-fetch sweep (`POST
/api/admin/evidence-pool/degraded-fetch-sweep`, `degraded-fetch-backfill.ts`,
daatan#1446): ADMIN-only, no cron-secret path, `?limit=` predictions per call — it
re-extracts rows from the 11 domains whose Oracul fetch fell back to title+snippet
before 2026-08-12 and returns a before/after estimate-movement report.

The sweep re-pushes each row with the **stored `snippet`** (daatan#1232). It previously
sent title-only (`snippet: ''`), because the pool never persisted the snippet — so for a
Telegram row whose only content *is* the snippet, the retry carried strictly less text
than the attempt that had already failed, making the second null and the terminal
`oracle_null_final` stamp near-deterministic rather than a genuine re-test. `snippet` is
nullable with **no backfill** (the text was never stored on this side and is
unrecoverable); rows predating the column fall back to title-only exactly as before, and
self-heal on the next organic re-push.

`excluded` is settable via the forecast page's admin-only "Evidence
pool" panel (`EvidencePoolAdmin.tsx`, `PATCH
/api/admin/forecasts/[id]/evidence-pool/[articleId]`) — shadow-writes never
touch it, so an admin's exclusion decision survives re-discovery.

**Public disputes (`evidence_disputes`, elections#225).** One row per article URL
(`url_hash`, same `hashUrl()` normalization), not per pool row — a complaint is about the
article's attribution, so the state applies to that URL in every forecast's pool and to rows
written for it later. Set from the same admin panel (`PATCH
/api/admin/forecasts/[id]/evidence-pool/[articleId]/dispute`, `setUrlDispute`). `disputed`
gets a public badge on elections and **stays in the live consensus** (Mark 2026-10-28: a
complaint alone must not move the published number) but is left out of scoring
(`pundit-rating.ts` filters `UNSCORED_DISPUTE_STATUSES` by `url_hash`); `upheld` clears it;
`hidden` also sets `excluded` on every current row for the URL. `upheld` never un-excludes
— an exclusion made for another reason stays. `note` is internal only. `opened_at` /
`resolved_at` are the audit trail; pool rows are never deleted.
`evidenceWeight` is retro's resolved evidence_class weight (S2 cutover, retro
`/forecast`'s `SourceSignal.evidence_weight`, PR #251) — the
`class_weight[evidence_class]`/certainty-fallback value already computed
server-side. `relevanceScore` is the gatekeeper's graded topic relevance
(`SourceSignal.relevance_score`) — its square is Layer C of retro's weight
formula; never captured anywhere in daatan's pipeline before this, so a naive
recompute would have treated every pooled article as fully on-topic.
`relevanceBar` is the per-article relevance bar in force when the row was
admitted (retro `ForecastResponse.relevance_bar`, #393/#394, PR retro#404) —
0.0 means no bar was applied, `/forecast`'s behaviour today. Fully shadow /
additive like `authorLean`/`factSignal`: nothing reads it yet, null on rows
written before the column existed and on the `/pool/aggregate` recompute path
(compute-only, and retro doesn't return a bar there), no backfill. It exists
so that once the bar moves off 0.0, a backtest or recompute can tell which
admission regime produced each row — a property of the row that can't be
recovered after the fact once history mixes both regimes.
`extractorModel`/`extractorPromptVersion`/`extractorPromptHash` and
`gatekeeperModel`/`gatekeeperPromptVersion`/`gatekeeperPromptHash`
(daatan#1604, retro#627) record which model/prompt produced a row's
stance/certainty — retro's `provenance.models` on the `/forecast` response
that wrote it. `*Model` is a litellm id; `*PromptVersion` is a hand-bumped
human label (retro `docs/PROMPT_VERSIONS.md` — only as reliable as whoever
edited the prompt remembering to bump it); `*PromptHash` is a SHA-256 of the
actual rendered prompt, computed automatically, so it stays correct even
when the version label goes stale. Fully shadow / additive like
`relevanceBar`: nothing reads these yet, null on the `/pool/aggregate`
recompute path (no LLM call ran there). Rows that completed extraction
before these columns existed were one-time backfilled to the literal
sentinel `"pre-v1"` (migration `20260824130000`, `status = COMPLETE` rows
only — PENDING/FAILED rows stay null) rather than a date-inferred guess:
Oracul's SIGHUP-reload deploys and live/batch checkout drift make a merge
timestamp an unreliable proxy for which prompt actually ran, so a specific
historical version/hash was deliberately not invented — `"pre-v1"` means
only "predates provenance capture." Lets a since-fixed prompt bug be traced
in stored data instead of being invisible.
`oracleVersion`/`oracleGitSha` (daatan#1669, umbrella Daatan/retro#742) record
which Oracul *build* produced the row — retro's `provenance.oracle` on the
`/forecast` response (`version` is `/version`'s `{base}+build.{n}`, e.g.
`1.4.0+build.38912`; `git_sha` the deployed commit). Prompt version alone can't
say this: prompt PRs are sequential but the code between them is not, and the
Oracle 1.5 harvest's per-field kill criteria need "rows from builds ≥ X" to be
a WHERE clause. Same shadow/additive rules as the prompt columns; null =
predates the stamp (migration `20260829200000`), no backfill.
`evidenceClass` is the article's most common evidence_class among its
extracted claims (retro `SourceSignal.evidence_class`, PR #255) — needed by
the credibility feedback loop (see below) to exclude opinion-class articles
from the resolution-outcome signal, since `evidenceWeight` alone can't
distinguish opinion from a low-certainty unclassified article.
`settlementEventDate` is the settlement anchor (retro
`SourceSignal.settlement_event_date`, PR #291): the outcome's occurrence date
for a positive settlement, the foreclosing event's date for a negative one,
null when legitimately undated (post-deadline expiry). Sent back on
`/pool/aggregate` (with the prediction's `createdAt` as `claim_created_at` and
`claimArchetype` as `claim_archetype`) so retro's aggregation-time settlement
revalidation can re-check every stored settled vote on every recompute —
before this, a stale/poisoned `settled` bit voted forever (the 2026-07-16
false-pin audit). Plain String pass-through like `publishedDate`; retro
validates it.
`authorLean`/`authorLeanCertainty` are the **byline author's OWN** directional
forecast of the event (retro `SourceSignal.author_lean`, #308/#309):
`authorLean` ∈ [-1,1] (+1 the author expects it to happen, -1 expects not, 0
weighs both sides), `authorLeanCertainty` ∈ [0,1] (how firmly they commit); both
null when the author only reported facts or relayed others' views. This is the
**author-scoring lane** of the extractor un-fusing work
(`project_author_scoring_redesign`) — deliberately kept SEPARATE from the
estimate: unlike every other signal column above, **nothing in aggregation or
the recompute reads it**, and it is never sent to `/pool/aggregate` (that path is
compute-only and never re-extracts, so it can't populate it either). Fully
shadow / additive: null on rows written before the columns existed, populated
only on NEW extractions (pool rows are a `contentHash` cache — no backfill
without the reset→retry sweep). Byline-author-string scoring can start at
~84% `author` coverage; per-outlet scoring stays blocked until `outletId`
populates (news-indexer #1131).
`consensusView` is what **this article reports that most OTHERS expect** for the
event (retro `SourceSignal.consensus_view`, retro#686, extractor prompt v8):
`expects_yes` | `expects_no` | `divided`, null when the article says nothing
about what anyone else thinks. It sits beside `authorLean` because it is the same
shape of judgement about the same article — `authorLean` is what the byline
*thinks*, this is what the byline says *everyone else* thinks — and it carries the
same shadow discipline: nothing in aggregation or the recompute reads it (the
recompute sends it to `/pool/aggregate` with `title`, and retro uses neither,
daatan#1644 item 2.4), and there is no backfill. Stored as a
plain `VARCHAR(16)` like `evidenceClass`, so the read path narrows it back to the
three-member union rather than casting (`isConsensusView` in `oracle-snapshot.ts`).
The consumer is Phase 3 S2's shared-information detector: the GAP between a
source's stated consensus and the pool's own position is the shared component
(Palley & Satopää 2023), which is what a naive average double-counts.
`factSignal` + `eventActors`/`eventTarget`/`isOccurrence`/`verified` are the
**fact-lane** counterpart of `stance` (retro `SourceSignal.fact_signal`, #313):
`factSignal` ∈ [-1,1] is what the **reported facts alone** imply about the event,
un-fused from author assertion/framing — a claim-weighted MEAN over the article's
fact-bearing claims (the SAME reduction as `stance`). The four facets qualify
the **dominant** (max |fact_signal|) claim: `eventActors`→
`eventTarget` name that fact's actor/target dyad (the actor-pair check, #303),
`isOccurrence` marks the event ITSELF vs a precursor/precondition/escalation,
`verified` marks an independently-reported fact vs an interested party's claim.
A fifth, `facet` (`VARCHAR(16)`, retro#354 D2a, migration `20260810000000`), marks
whether that fact ANNOUNCES the event, DENIES it, or is NEITHER — input to a possible
future magnitude check (retro#483).
**These are stored for a diagnostic lane, not for a pending re-pricing** (retro#533,
2026-08-15, `Daatan/docs/decisions.md`): the estimator-cutover framing they were
originally written for is RETIRED — corr(stance, fact_signal) measured 0.905 on
precursor rows (n=2,645), so the offline paired-Brier gate could never accumulate
discriminating data. Nothing in daatan reads these columns, and that is now the
steady state rather than a waiting room. Their value is on the retro side, where the
same fields (recomputed at extraction time, NOT read back from here) key the
precursor cap and the decider-intent stance cap, and here, where they are the
per-claim audit surface for reviewing a pool row. Re-opening bar: ≥30 resolved
predictions with lane divergence >0.1, in `decisions.md`.
`carriedForward` (daatan#1166/#1167, `oracle-snapshot.ts`/`pooled-estimate.ts`)
is true when a pooled source's stance for this recompute is UNCHANGED from the
immediately-prior snapshot's stance at the same URL — i.e. this source wasn't
freshly (re-)evaluated this time, just carried into the new snapshot because
the full roster is persisted on every recompute (other readers, like the
"sources behind the estimate" panel, need the complete current roster, not a
diff). False for a genuinely new or re-extracted-with-a-different-stance
source, or when there's no prior snapshot to compare against. Added
specifically for elections' chart (`combined-chart.ts`, elections#63): before
this field, every pooled source looked freshly re-evaluated on every
recompute, so the chart drew a spurious new vertex per source per recompute
even when nothing about that source had changed. Consumers read it as
`carriedForward ?? false`, since rows written before the column existed are
null.
All null when no scored claim carried a `factSignal` (e.g. pure opinion). Like
`authorLean`, this is the **estimator lane** of the un-fusing work
(`project_author_scoring_redesign`) — kept SEPARATE from the current estimate:
**nothing in aggregation or the recompute reads these**, and they are never sent
to `/pool/aggregate`. Fully shadow / additive: null on rows written before the
columns existed, populated only on NEW extractions (pool rows are a `contentHash`
cache — no backfill without the reset→retry sweep). The free-text facets
(`eventActors`/`eventTarget`) are unbounded `text` so an over-long LLM value can
never fail the shadow write. The Phase-3 estimator cutover to `factSignal` is
gated on an offline Brier backtest — until it beats `stance` on calibration,
`stance` stays authoritative.
`claimsDetail` (jsonb, F1/F15 — daatan#1235 + retro#364) is the **per-claim layer
behind every extracted scalar above**. Each element is one claim as retro's fusion
consumed it: its own `stance`, `certainty`, `specificity`, `prediction_type`,
`evidence_class`, `quantitative_estimate`, `settled`, `event_date`, `fact_signal`
and the four fact facets, plus the `claim` summary and its verbatim `quote`. Every
other extracted column on this row is a **reduction** — five article-level scalars
computed over five different claim subsets — and this column is where the inputs to
those reductions used to die, unrecoverably. Without it there is no retroactive
backtesting (we cannot re-score history we never kept), no per-claim credibility
attribution, and no way to measure extractor instability over time.
Two collapses are visible only here: `evidenceClass` above is the article's most
**common** class, so mixed-class articles are unattributable above this layer; and
the fact facets above ride from the single **dominant** claim, so a lone over-cap
interested-party claim diluted by in-contract siblings is invisible (retro#378).
Same shadow discipline as `authorLean`/`factSignal` where the *estimate* is concerned:
**nothing in aggregation or the recompute reads it** — retro keeps its eight-scalar
whitelist, so a recompute is bit-identical whether or not this column is sent.
Since daatan#1264 it **is** sent on `/pool/aggregate` (with the prediction's
`claimText` as `question`), because the **settlement match gate** — the one rule that
is semantic rather than arithmetic — votes on these per-claim `claim`/`quote`/
`event_date` values. Without both fields retro skipped the gate explicitly
(`reason=no_question` / `no_claim_detail`), so a pin published through the recompute
path would have bypassed a gate that has been ENFORCING on `/forecast` since
2026-08-03 (retro#395). Sending it is gated on the same narrowing the read path uses:
retro's `ClaimDetail` requires `claim`+`stance`+`certainty`, and one malformed element
would 422 the whole aggregate and drop the estimate to the single-run fallback, so an
unusable value is sent as null and the gate skips that row.
Additive and nullable with **no backfill**: for rows
extracted before the column existed the per-claim data is gone and must not be
fabricated. One deliberate difference from the scalar shadow columns above: an
update that merely *omits* `claimsDetail` leaves the stored value alone rather than
nulling it (`addArticlesToPool` passes `undefined`, not `DbNull`), because the data
is unrecoverable — that is the daatan#1237 failure mode, which the scalar columns
still have and this one does not.
`personId`/`personName`/`outletId`/`outletName` are resolved cross-platform identity from
news-indexer's `/articles/by-url` (Phase 2 of the matching redesign, news-indexer
`docs/MATCHING_ARCHITECTURE.md`) — an exact match against news-indexer's own `person`/`outlet`
tables. All nullable; `author`/`personId`/`personName` were historically backfilled
(2026-07-15: 88% author, 24% person coverage; only a finished extraction writes them, so a
filter by `personId` misses rows that never finished one and can't be used to count failures), `outletId`/`outletName` (#1131) are
forward-populated only — and in practice have never been populated on pool rows
(0% coverage as of 2026-08-17; 527 of 31,195 rows on 2026-10-11, always equal to `source`).
The credibility-feedback push therefore sends `outletName ?? source` as the author signal's
`outlet_name` (daatan#1835), so the sources leaderboard keys on the source, not on null. Since news-indexer#302 the push payload carries the
NAMES next to the ids, so a push that resolved identity no longer needs the by-url
round-trip at all; the lookup runs only for URLs the push did not cover. Presence, not
truthiness, decides: an item with no `author` key is an older news-indexer and is still
looked up, while `author: null` is news-indexer stating it found no byline. Data gotcha for coverage stats: rows added 2026-08-09 →
2026-08-16 20:20Z carried `personId` with **NULL `personName`** (the daatan#1463
enrichment regression, fixed in v1.65.178); their names were backfilled 2026-08-17
(220/220, self-join on the table's own healthy id→name pairs), but their `author`
stays NULL — that window's bylines were unrecoverable daatan-side. Both elections consumers attributed by id first: the elections
app (#50/#51) and daatan's `/elections` matrix (#1147, removed in #2011) read usable pool rows and match
`personId` before falling back to the `TRACKED_SOURCES`/`CURATED_ELECTION_AUTHORS` alias
tables, which survive only for byline-only identities news-indexer can't resolve yet.
**All three estimate paths are cut over to the pool** (ORACLE_VARIABLES.md §6).
`recomputeFromPool()` in `evidence-pool.ts` posts the current non-excluded pool to
retro's `POST /pool/aggregate`, and that aggregate — mean, std, CI, `settled`,
`articles_used` — *is* the persisted estimate. The `/forecast` call on the run's
articles is now only an **extraction** step, feeding their signals into the pool.
news-indexer was cut over first in v1.60.0 (#1121); `analyze` and `backfill` followed
once that had run in prod. The shared decision lives in `resolvePooledEstimate()`
(`pooled-estimate.ts`), used by `analyze` and `backfill`; the news-indexer route inlines
the same logic. (`shadowCompareRecompute()` — the log-only pool-vs-live comparison these
two paths used before the cutover — has been removed.)

Why: a run scores only the articles handed to it, and a news-indexer push usually carries
a single freshly-matched article, so `/forecast` returns little more than that article's
stance rescaled. Trusting it let the newest article yank the estimate wholesale — one live
forecast swung 1% → 99% in 19 minutes on two articles reporting the *same* event, each
with a CI so tight (0–2, then 94–100) that the system never once signalled doubt.
Aggregating the pool puts a single bad extraction in proportion to the evidence gathered.

The shared decision (`resolvePooledEstimate` in `pooled-estimate.ts`) has **three** outcomes,
and the two "no pool number" cases are deliberately different:
- **pool** — the aggregate is the estimate.
- **single-run fallback** — the pool could not be *read* (Oracul unreachable, nothing usable
  pooled yet, transport error). Fall back to this run's `/forecast` so a flaky Oracul degrades
  the estimate rather than dropping it. **Exception — the news-indexer route** (daatan#2113): when
  the forecast already has an estimate it stores nothing and notifies nobody (the response carries
  `scored: false` and `previousProbability`), because a push usually holds one article and its
  single-run number would replace the whole pool's until the next recompute. The article is
  still pooled, so that recompute includes it. A forecast with no estimate yet still takes the
  single run. **The backfill does the same** (`refreshOracleSnapshot`, daatan#2560) when the
  aggregate call failed (`pool-unavailable`): with an estimate standing it pools the run's
  articles and writes no snapshot. Before that a remediation run of 15 articles published 97
  over a pool of about 2,260 that read 64. The recompute itself has a 30 s budget (`POOL_RECOMPUTE_TIMEOUT_MS`, 10 s before
  daatan#2118 — retro's cost grows faster than linearly with pool size).
- **abstain** — the pool *was* aggregated and returned `insufficient_data`. In prod there are
  two reasons: `all_articles_off_topic` (every article scored below `relevance_weight_floor`)
  and, since the Oracul's 2026-08-01 R3 release, `no_usable_weight` (rows exist but every one
  of them carries zero aggregation weight — blocked by credibility, zeroed by relevance, or
  both; the Oracul used to answer such a pool with equal weights instead). Thin-but-on-topic
  pools are still NOT insufficient — `defer_on_thin_evidence` is off, so they get their CI
  inflated instead. Treat the reason as an opaque string: it is the Oracul's to extend. The run records an **abstention** — no number persisted, the
  snapshot flagged `insufficientData: true` and carrying `meta.abstain = {reason, poolSize}`,
  no notification, excluded from the history chart (it filters
  `insufficientData: false`) — rather than fall back to a single run over the *same*
  off-topic articles, which would reintroduce a garbage number. Any confidence/CI already
  published **survives** it (daatan#1473, above). The UI renders the abstention as
  "insufficient evidence" (ContextTimeline). A forecast with any prior on-topic evidence
  shouldn't be able to reach this state at all — those rows keep their relevance in the
  accumulating pool — which is exactly why an abstention on one is treated as the
  untrustworthy side of the contradiction.

Each run logs which path won and the single-run mean (`estimateSource` ∈
{`pool`,`single-run`,`pool-insufficient`}, `singleRunMean`/`singleRunDelta`) — a large gap is
the signature of a run that would have yanked the old estimate.

Consequently `excluded` is now **enforced on every path**: excluded rows are dropped before
the aggregate, so an admin's exclusion genuinely moves the number.

**"Usable" has one definition** (`isUsablePoolRow` / `USABLE_POOL_ROW_WHERE` in
`evidence-pool.ts`, daatan#1475): a current-version row that is not `excluded`, is `COMPLETE`,
and carries all four of `stance`, `certainty`, `credibilityWeight`, `relevanceScore`. Anything
missing one of them is unreadable to the aggregate. It used to be written twice — the
in-memory filter in `recomputeFromPool()` required all four, the `forecast-empty` health
query required only a stance — so a pool of half-extracted rows read as *covered* by the alert
built to catch exactly that. Both now import the same predicate, `evidence-pool-usable.test.ts`
pins them against one field list, and `countUsableEvidence()` exposes it as a live count.

Volume and *usable* volume are not the same number and are no longer quoted as one: 46% of all
`evidence_pool_articles` rows are FAILED (2026-08-18), so a pool of 22 may hold 9 readable
rows. The Telegram match header says `N new / U of P usable in pool`, falling back to the bare
`N new / P in pool` when composition is unknown (the single-run path). `ResolvedPoolEstimate`
carries `usableSize` alongside `poolSize` for this.

**A published number with an empty pool says so.** 9 ACTIVE forecasts display a confidence
while `countUsableEvidence()` returns 0 (2026-08-18) — every article ever gathered for the
claim failed extraction or was set aside, and the number is a survivor of an earlier, healthier
pool. The forecast page annotates it (`forecast.aiUnevidencedNotice`) instead of hiding it: the
estimate is *unverifiable*, not known to be wrong, and suppressing it would render identically
to an abstention — a different state the write layer deliberately distinguishes (daatan#1473).
An abstention takes precedence; the notice is shown only when a number is actually displayed.

`oracleSnapshot.sources` lists the **whole usable pool** on the pool path — the exact rows
`recomputeFromPool()` posted, mapped by `poolArticleToEnrichedSource()` — so
`sources.length === articlesUsed` and the stored snapshot lists precisely the articles its
number averages. (Before this, `sources` held only the run's own articles next to a
`mean`/`articlesUsed` describing the whole pool — the snapshot couldn't explain its own
number, and elections' per-commentator matching saw only those bylines.) The snapshot path
resolves authors from the run's own articles plus a news-indexer by-URL lookup for the rest
(`pooled-estimate.ts`), best-effort — a pooled article with no indexed byline is kept with a
null author, never dropped. (Pool rows also carry `author` directly since Phase 2.1; the
elections readers use that stored value.) The single-run **fallback** still stores just the
run's own sources, matching its `articlesUsed`.

### Credibility feedback loop (retro `docs/ORACLE_VARIABLES.md` §9)

When a `Prediction` resolves (`resolvePrediction()` in
`prediction-resolution.ts`) and `outcomeType === 'BINARY'` with a definite
outcome (not VOID/UNRESOLVABLE), the resolve route fire-and-forget calls
`pushCredibilityFeedback()` in `evidence-pool.ts`, which posts the
forecast's non-excluded, non-`opinion`-class pool articles' stances to
retro's `POST /leaderboard/ingest` (source, stance, evidence_class,
credibility_weight, evidence_weight, plus the boolean outcome). Retro replays
its source board from all such pushes at once, and since 2026-12-22 (retro#1263)
the board sets each source's weight in the estimate.

A row's `credibilityWeight` is the weight its source had when the article was
read. `recomputeFromPool()` also sends the row's `source` name, and retro weighs
the row by the source's record as it stands now (retro#1312); the stored value
is the fallback. So after a resolution is made, reverted or corrected, a
forecast picks the new weights up at its next recompute (new article, daily
requote, admin re-publish), with no article read again. The snapshot stores the
weights that were used; the pool row keeps the one from reading time.

Only `APP_ENV=production` writes to these ledgers, for both the push and its
retraction. Other environments log
`event=credibility_feedback_skipped_non_production` instead: staging's database
is a copy of production and its Oracul key reaches production retro.

The same push carries the author-scoring lane (`author_signals`): every
non-excluded row with an `author_lean`, opinion-class INCLUDED (that lane
scores the author's own lean; opinion is the signal). Retro replays it per
(byline author, outlet) into a shadow author board
(`GET /leaderboard/author-shadow`) — also shadow-only, nothing feeds back
into forecasts. Each signal also carries the consensus at the article's date
(daatan#2259 phase 2). This is only for a dated article (`published_date` starts
`YYYY-MM-DD`):
- `consensus_snapshot_prob`: the last `context_snapshots` row with
  `kind = 'evidence'`, not `oracle_settled`, created before the article's
  UTC day (`external_probability / 100`).
- `consensus_prior_prob` and `consensus_prior_n`: the mean `(stance + 1) / 2`
  of the forecast's other non-excluded `COMPLETE` pool rows dated to an
  earlier day. Opinion rows are included.

Retro records these but does not score them yet. They must ride along at
ingest, because retro never rewrites a ledger entry.

### Pipeline alerting — `evidence_health_alerts` (#1478)

One row per condition the evidence pipeline is **currently** failing, keyed by a
stable string (`source-silent:bbc.co.uk`, `forecast-empty:<predictionId>`,
`overall-failure`, `batch-heartbeat-stale` / `batch-heartbeat-unreachable` — the
TruthMachine batch-loop liveness pair, retro#556; `forecast-text-stale:<predictionId>` —
usable rows read before the claim/rules edit stamped in `predictions.text_changed_at`,
daatan#2274). `forecast-empty` fires on the shared usable-row definition above, so it
asks the same question the aggregate does. It is fire/re-arm state, not a log: `checkEvidenceHealth()`
claims a condition by inserting its key — only the run that wins the insert
notifies, so overlapping runs can't double-page — and deletes the keys whose
condition no longer holds, which is what lets the same source page again the next
time it breaks. Empty table = pipeline currently clean.

Why a table and not `telegram.ts`'s in-memory `canNotify()`: these conditions
persist for days or weeks, and an in-memory cooldown resets on every deploy, so a
source that has been silent since last Tuesday would re-page after each release.
Same idiom as `predictions.market_divergence_alert_at`, moved off the row because a
source-level or pipeline-level condition has no row of its own to hang off.

### AI-panel 402 counter — `panel_payment_failures` (#1504)

One row per UTC day the panel saw `402 Insufficient credits` from OpenRouter:
`count`, `last_seen_at`, and `last_model` (the member that saw it last). Written
fire-and-forget by `recordPanelPaymentFailure()` (`src/lib/services/panel-failures.ts`)
from the sweep's failure path — a recording failure warns and is swallowed, never
delaying a panel call. This is the raw record, not alert state: the 402s only
surfaced in app logs, which the DB-driven digest can't read. `checkEvidenceHealth()`
fires one `panel-payment` digest line when any row's `last_seen_at` falls inside its
26h lookback (all OpenRouter members fail together on credit exhaustion, so any
nonzero count ≈ total panel outage); dedup lives in `evidence_health_alerts` above,
under the key `panel-payment`. Rows are tiny (one per bad day) and are kept.

### Second-opinion dedup — `evidence_second_opinion_alerts` (#1636)

Same fire/re-arm shape as `evidence_health_alerts` (unique `key`, `fired_at`), for
the twice-weekly "interesting cases" audit (`checkEvidenceSecondOpinion` in
`src/lib/services/evidence-second-opinion.ts`, `GET /api/cron/evidence-second-opinion`,
driven by the `Evidence Second Opinion` workflow, Mon/Thu 09:00 UTC). Keys are
`model-disagreement:<articleId>` (detector 1: a stronger model,
`EVIDENCE_SECOND_OPINION` in `src/lib/llm/registry.ts`, re-reads an in-window, sharply deviating
article and the cheap and expensive readings disagree) and
`source-drift:<predictionId>:<source>:<newerDate>` (detector 2, pure SQL). Only the run
that inserts a key reports it; keys absent from a run's findings are deleted, re-arming
the case.

### Telegram number ratings — `article_rating_prompts`, `evidence_pool_article_feedback` (#1223)

Human-in-the-loop rating of the numbers on a "News article matched" notification.
`article_rating_prompts` is one row per **sent** rating message (1–5 buttons), created
at send time in `notifyNewsArticleMatched` — a frozen reference to what was shown:
the pool row, `matchedSource` (the rated article's own `oracleSnapshot.sources[]` entry as
sent; daatan#2434, since the snapshot's `sources` is later removed), the `contextSnapshotId` that push created (its `oracleSnapshot` holds the
numbers), the match `snapshotSimilarity`, and the Telegram `(messageChatId, messageId)`
(unique). `evidence_pool_article_feedback` is one row per (prompt, rater Telegram id):
`rating` 1–5, `flaggedFields` (`NumberFeedbackField[]` — STANCE, RELEVANCE, SIMILARITY,
PROBABILITY, AUTHOR_LEAN, FACT_SIGNAL, EVIDENCE_CLASS, CREDIBILITY, OTHER), an optional
reply-to `note`, and the drill-down DM ids for low ratings. Any channel member can vote;
`raterUserId` is optional enrichment via `TELEGRAM_ADMIN_MAP`, never a gate. Feedback is
written by the Telegram bot webhook (`src/app/api/telegram/rollback/route.ts`, which
also handles the rating-button callbacks), aggregated by
`getRatingFeedbackStats()` for `GET /api/admin/rating-feedback`. Both cascade away with
their pool row.

## Matrix views — `source_question_cell`, `archetype_tag_base_rates`

Plain read-only views (daatan#1644 items 2.1 and 2.6, migration `20261226120000_matrix_views`).
They are not in `schema.prisma`: query them with SQL. The app reads one of them in one place:
`withBaseRate()` (`src/lib/services/base-rate.ts`) sends the all-tags rate of a question's
archetype to the Oracul as `base_rate`, which accepts it and does not use it. A
migration that drops or retypes a column they name must drop and re-create the view.

`source_question_cell` has one row per claim of one extraction. A pool row with no
`claims_detail` appears once with `claim_index` null, so count rows of a pool with
`count(DISTINCT pool_row_id)`. `column_key` is the source column: `wire:<name>` when the claim's
`voice.kind` is `wire` and names one, else `outlet:<outlet_id>`, else `source:<source>`. Wire
names are only lower-cased and trimmed ("AP" and "Associated Press" are two columns), and an
outlet's rows written without `outlet_id` sit under `source:`. Superseded, excluded, failed and
dispute-hidden rows are all present and flagged: filter as the queries below do.

`archetype_tag_base_rates` is the share of resolved yes/no questions that came true per
`claim_archetype` × tag (`tag_slug` null = all tags), with its counts. It leaves out void and
unresolvable, private questions, retro simulations and disputed calibration pairs. A rate over
a handful of questions says little; no shrinkage is applied.

The queries the plan asks for, each run by `matrix-views.integration.test.ts`. They take one
parameter; in `psql` wrap them in `PREPARE q(text) AS …; EXECUTE q('…');`.

| Question | Query |
|---|---|
| A pool with its full record | [`pool-full-record.sql`](./queries/matrix/pool-full-record.sql) |
| A source's column across questions over time | [`source-column.sql`](./queries/matrix/source-column.sql) |
| A question's estimate series | [`estimate-series.sql`](./queries/matrix/estimate-series.sql) |
| Base rates of one archetype | [`base-rates.sql`](./queries/matrix/base-rates.sql) |

A filter on `column_key` is computed per row, so the source-column query scans the whole pool
table. That is fine for a monthly script; do not put it on a request path.

## External markets — `external_markets`, `external_market_price_snapshots`

Cached Polymarket/Kalshi markets that forecasts link to (many-to-one).
Refreshed by the external-market-sync cron; `embedding` powers
suggest-on-create. Price snapshots are per-market (not per-prediction), 0–100
YES price, and since v1.32.x are written **only on a real price change** — the
newest snapshot's `createdAt` is the last *change*, not the last sync
(`lastSyncedAt` on the market is the freshness signal).

`usage_scope` (`MarketUsageScope`: `GENERAL` default, `BOT_BENCHMARKING`;
daatan#1641) is a structural fence, not a query filter yet — no existing
query reaches Oracul's forecast path with a broad `external_markets` scan
(`syncLinkedMarkets` is scoped to linked rows, `storedEmbeddings` does exact
lookups only), so there's nothing to gate today. It exists so the market
anchor index crawler (PR-2, gated on a venue ToS read) can mark Metaculus
Bot Benchmarking Tier rows — under a non-commercial data-sharing agreement —
as ineligible for that path the moment it starts writing them.

## Question relations — `question_relations` (daatan#1555, #1556)

Oracle 2.0 storage layer **M1**: a declared relation between two questions —
`kind` ∈ alias / nested_deadline / threshold_nesting / mutually_exclusive /
complement / implies / conditional, plus `none` — a ledger entry meaning "the
typer looked and found no constraint" (auto-confirmed, never a graph edge,
skipped by `relationsFor()`; without it the typer re-asks the same pairs
forever), `created_by` ∈ human / derived / extracted /
model, `status` ∈ proposed / confirmed / rejected / merged. **Structure only:
there is deliberately no probability column** — edge weights are a derived
snapshot layer (M4, daatan#1558) that does not exist yet. Symmetric kinds
(alias, exclusive, complement) are stored in one canonical orientation
(`canonicalPair()` in `question-relation.ts`); directed kinds keep from→to as
the claim. Post-moderated: a `rejected` row is kept so the typer never
re-proposes the pair. First writer: the signed relation typer (retro#574);
first reader: the coherence check.

**Endpoints are polymorphic as of M2 (#1556):** each side is
`*_prediction_id` XOR `*_latent_node_id` (CHECK-constrained), so a relation
can point at a shadow forecast on either end. The original
`(from_prediction_id, to_prediction_id, kind)` unique constraint is untouched
— `question-relation.ts`'s `proposeRelation`/`supersedeStaleModelRows` still
use it directly and don't know latent nodes exist. The three other
endpoint-type combinations (pred↔latent, latent↔pred, latent↔latent) each get
their own partial unique index instead of one coalesced index across the two
id spaces (`prisma/migrations/20260824000000_latent_nodes/migration.sql`) —
avoids assuming `predictions.id` and `latent_nodes.id` (both `cuid()`) never
collide. Repointing on merge (below) is the only writer of the latent columns
today; nothing yet creates a relation whose *initial* endpoint is a latent
node — that's the linking pipeline, v2 steps 2–4, not built.

Design and the M2–M4 tables: [Daatan/docs
planning/oracle-2-harness-and-storage.md
§4](https://github.com/Daatan/docs/blob/main/planning/oracle-2-harness-and-storage.md).

## Latent nodes — `latent_nodes` (daatan#1556)

Oracle 2.0 storage layer **M2**: a "shadow forecast" — a question that exists
and is priced (pundits price it implicitly through the pool) but that no one
has published; it "goes live" on promotion. Not a `PredictionStatus`: a
`Prediction` carries author, deadline, share token, resolution rules and
cascades into pools/commitments/snapshots, while a latent node is one English
clause (`text_en`) with an embedding whose commonest fate is merge or
rejection. `status` ∈ open / merged / promoted / rejected; `origin` ∈
article_antecedent / variant / mcp_probe / express (default policy: MCP probes
become latent nodes, express drafts do not — see the harness doc §4.2).

**No linking pipeline yet** — the only way rows exist today is
`POST /api/admin/latent-nodes` (`src/lib/services/latent-node.ts`), a minimal
admin-only create endpoint that exists so merge has real data to operate on.
`fan_in`/`first_claim_*`/`last_seen_at` are the provenance columns the future
linking pipeline (v2 steps 2–4) will maintain; they're inert until then.

**Merge** (`POST /api/admin/latent-nodes/[id]/merge`, admin-only): marks the
source `MERGED` with `merged_into_id` set, and repoints every
`question_relations` row touching it onto the target. A repointed row that
would duplicate one the target already has (checked in both orientations for
symmetric kinds) is dropped instead, as is a row that directly related the
source to the target (typically the `ALIAS` that justified the merge — kept
as-is it would become a self-loop, which the CHECK constraints reject).

**Promote** (`POST /api/admin/latent-nodes/[id]/promote`, admin-only,
daatan#1602): turns an `OPEN` node into a real `Prediction` by reusing
`createForecast` (the Express/manual-draft path), authored by a dedicated
`oracle2_system` user (`isBot: true`, no `BotConfig` — so `runDueBots()`
never picks it up) and left `DRAFT`, same as `createForecast`'s own default —
promotion is the moderation act, publishing is a separate step. Rejects (400)
a node that hasn't cleared the resolvability gate (`claim_deadline` /
`claim_direction` / `claim_archetype` all non-null). A `VARIANT` node's
classifier fields are derived from its `variant_of_relation_id` parent
`Prediction` when null (`COMPLEMENT` flips `claim_direction`, keeps the
parent's deadline; `ALIAS` keeps both; `NESTED_DEADLINE` keeps its own
deadline if set, else the parent's) — a `VARIANT` is always a variant *of an
existing forecast*, so that relation's other endpoint is guaranteed to
already be a `Prediction`, never another latent node. On success:
`status = 'PROMOTED'`, `prediction_id` set, and — for a `VARIANT` —
`variant_of_relation_id`'s row is repointed from the latent endpoint onto the
new `Prediction`, so the parent relationship survives as an ordinary
`question_relations` row instead of being lost.

## LASSO (AI panel) — `ai_estimate_runs`, `ai_estimates`, `ai_member_scores`

Multi-LLM ungrounded probability series, modelled on the external-market
snapshots: charted (opt-in), scored, and **structurally unable to move the
needle** — nothing here is read by `recordEstimate`, the gauge, or any user
score. Canonical doc: [LASSO.md](./LASSO.md).

- `ai_estimate_runs` — one panel sweep over one forecast. `inputHash` is the
  date-gate (sha256 of claim + rules + resolveBy + UTC day + promptVersion +
  roster signature; grounded-scoped forecasts additionally fold in the grounded
  prompt's version and the article-set fingerprint, LASSO.md §9a); UNIQUE
  `(predictionId, inputHash)` makes the cron idempotent. In practice one run
  per open BINARY forecast per day. `contextSnapshot` (JSONB, null on
  ungrounded-only runs) freezes the news-indexer articles the grounded twins
  answered against — completion passes reuse it verbatim, never re-retrieve. A
  run written while some members couldn't be authenticated is *completed in
  place* by a later same-day sweep (estimates appended, LASSO.md §4), so a
  run's estimates may carry a later `createdAt` than the run itself.
- `ai_estimates` — one member's answer within a run. Member identity is
  `(model, mode, promptVersion)` — all plain strings, never enums, so adding
  a member needs no migration. `probability` is **0–100 Int, null =
  abstention**, and `callFailed` says *why*: true = the call threw (timeout,
  provider error, IAM) and the model never saw the claim; false = a genuine
  "claim too vague" decline. (Rows predating v1.54.0 were backfilled from the
  latency-IS-NULL inference.) `'oracle'` and `'market'` never appear here —
  they exist only as sentinel models in `ai_member_scores`.
- `ai_member_scores` — matched-time Brier per (commitment, member), written at
  resolution from the run pinned by `Commitment.aiRunIdAtCommit` (FK,
  `ON DELETE SET NULL` — deleting a run never deletes a commitment). Sentinel
  `model` values: `'oracle'` (scored from `aiProbabilityAtCommit`; `/leaderboard/ai` keeps
  these rows only where the commitment's `aiSourceAtCommit = 'oracle'`, daatan#2271) and
  `'market'` (linked market price as of the commit instant); both carry
  `mode = 'sentinel'`. Feeds `/leaderboard/ai`, and its `market` rows feed the
  Market group on `/leaderboard/versus` (#2266); no RS/ELO/Glicko path reads it. Carries the full member identity — `mode` (a grounded-indexer twin
  shares its sibling's model string; UNIQUE is `(commitmentId, model, mode)`)
  and `promptVersion` (null for the sentinels) — and the leaderboard groups by
  `(model, mode, promptVersion)`: scores produced under different prompt
  templates, or with vs without injected articles, are different members and
  are never averaged into one row.
- `users.showAiPanel` — per-user opt-in for the chart lines, default false.

## Commitments & scoring — `commitments`, ratings on `users`

`Commitment`: one per (user, prediction), `cuCommitted` stake, `probability`
(0.0–1.0!), commit-time snapshots (`rsSnapshot`,
`communityProbabilityAtCommit`, `aiProbabilityAtCommit`, `aiRunIdAtCommit` —
the LASSO run current at stake time, see above) and resolution-time
results (`rsChange`, `brierScore`, `peerScore`, `aiScore`, `eloChange`).
`aiSourceAtCommit` (daatan#2271) says where `aiProbabilityAtCommit` came from, by the latest
non-clock context snapshot with a probability at or before the stake: `oracle` (it carries the
Oracle payload, so `oracle_mean` is set), `llm` (the LLM fallback), `unknown` (no such snapshot
yet), `claim_llm` (the claim-text-only guess backfilled after the stake; only on stakes made before
v1.96.178, which removed that stage: a stake with no estimate now stays null), `oracle_inverted` (the
Oracul's estimate of the opposite event: the forecast's rules inverted its claim, daatan#2273; set
only by migration `20261121120000`, on 3 forecasts). Null exactly when
`aiProbabilityAtCommit` is. Backfilled for history by migration `20261121000000`; everything
labelled Oracul reads only `oracle`. On prod (2026-11-21) only 66 of the 126 scored stakes on
resolved forecasts were `oracle`.
`polymarketPrice` / `klDivergence` (daatan#1138, expertise-rating Phase 2): the linked
market's YES price (0–1, polarity-adjusted for `externalMarketInverted`) snapshotted at
commit time from `external_market_price_snapshots` — null when unlinked or no snapshot
yet, never backfilled — and D_KL(user ‖ market) computed at resolution when that price
is present. Storage only: not wired into any ranking formula yet.

**Resolution snapshots — `resolution_snapshots`** (daatan#2077). Written inside the resolve
transaction: the pre-resolution state (`payload` — the prediction's resolution fields, its commitments' scoring results and the
affected users' ratings, versioned by `RESOLUTION_SNAPSHOT_VERSION`),
`outcome`, `resolvedAt` and `affectedUserIds`. Several rows per prediction are expected
(resolve → revert → resolve). `POST /api/admin/forecasts/[id]/unresolve` restores from the newest
unreverted row and stamps it `revertedAt` / `revertedById` / `revertReason` — the reverted row is
the audit record. It restores recorded values rather than subtracting (Glicko-2 has no inverse),
so it refuses while a later scored resolution touched the same users. Resolutions from before
the table existed, and statuses set through the admin override, have no snapshot.

`commitment_revisions` (daatan#1281): append-only history of the mutable
fields, written by `updateCommitment` in the same transaction *before* each
in-place UPDATE — the commitment row is the current state, revisions are the
prior trajectory. Storage-only (nothing reads it); no backfill (history before
the table existed was never recorded); cascades away with its commitment.

`Commitment.userId` is nullable (daatan#1701, "Forget History"); the FK stays
`onDelete: Cascade`. A user can call `forgetHistory()`
(`src/lib/services/user.ts`) to detach from their own already-resolved
commitments — `userId` is set to `null` — without deleting the rows, so pool
totals and other users' scoring stay intact. Because the row's `userId` is
already null by the time this happens, deleting the account afterward is a
no-op for it; account deletion (`deleteAccount()`) is otherwise unaffected —
a user's still-attached commitments cascade away exactly as before.
`forgetHistory()` refuses while the user holds a commitment on a non-terminal
prediction (anything but `RESOLVED_CORRECT`/`RESOLVED_WRONG`/`VOID`/
`UNRESOLVABLE` — this includes `PENDING_APPROVAL`, since an author can stake
on their own forecast before it's approved), since detaching those would
sever a commitment that can still resolve later.

Ratings live on `users` (`rs` reputation, Glicko-2 `mu/sigma/volatility`, ELO
`eloRating`) with per-tag variants in `user_tag_ratings` (tags: `tags` — `name`/`slug`,
both unique — linked to predictions through Prisma's implicit `_PredictionToTag` join
table, columns `"A"` = prediction id, `"B"` = tag id). All are **replayable
projections** of resolved commitments (`replayGlicko2History`,
`replayEloHistory`) — treat them as caches, not sources of truth. Leaderboard
sort indexes exist on each (`rs`, `eloRating`, `mu`, `correctPredictions` DESC).
See [SCORING_SYSTEMS.md](./SCORING_SYSTEMS.md).

Tag slugs come from `tagSlug()` (`src/lib/utils/tag-slug.ts`), never plain `slugify()`:
ASCII names slugify as before, Cyrillic is transliterated (`Россия` → `rossiya`), other
scripts get a stable `t-<hash>`. Forecast writes go through `tagConnectOrCreate()`
(`src/lib/services/tag.ts`), which reuses an existing tag **by name** first — `name` is
unique too, so a row with an older slug must be connected, not re-created. Before
daatan#1794 every non-Latin tag slugified to `''` and all of them joined one row.

`pundit_tag_ratings` is the same shape and formula, for a different population:
tracked pundits/outlets (news-indexer `Person`, keyed by `personId`, not a
`users` row — pundits don't commit/stake) scored on `evidence_pool_articles`
stance instead of `Commitment.probability`. No incremental update hook exists
(no resolution transaction to attach to) — it's seeded lazily per tag on first
read (`ensurePunditTagRatingsSeeded`, `src/lib/services/tag-ratings.ts`, over the
`replayPunditEloHistory`/`replayPunditGlickoHistory` replays in
`src/lib/services/pundit-rating.ts`) by
replaying the SAME `calculateEloUpdates`/`glicko2Update` functions used above,
just fed evidence-pool rows. To force a recompute,
`POST /api/admin/pundit-ratings/recalculate?tag=<slug>` deletes the tag's rows and
reseeds them; the `Pundit Ratings Recalculate` workflow calls it daily (06:15 UTC).

**Retro simulations (daatan#2217).** `retro_simulations` (one row per prediction, keyed by
`prediction_id`) marks a post-factum forecast and holds its `as_of` (T0), `cutoff_at` and
recorded `outcome` (`correct`/`wrong`). Outcomes are nearly all YES by selection, so these
forecasts stay out of the main scoring: `cutoff_at` is deliberately **not** a
`prediction_outcome_cutoffs` row (with none, pundit ratings skip the forecast), and
`pushCredibilityFeedback` returns early for one, so retro's credibility ledger behind the
sources leaderboard never receives it. Only the planned retro-only source board reads
`cutoff_at`. Approval resolves the forecast without a stake or `recordCalibration`. It can
never go live: the admin status PATCH refuses `ACTIVE`/`PENDING`, unresolve refuses (409),
the forecast PATCH refuses `isPublic: true`, and `POST .../outcome-cutoff` refuses a row for it.
The generator (PR 2, [RETRO_SIMULATIONS.md](RETRO_SIMULATIONS.md)) also fills nullable columns
on the row:

- `event_text`, `event_date` (DATE) and `event_url` (the report that confirms the event);
- `oracul_probability` (0..1, CHECK-constrained; the Oracul's answer as of T0);
- `articles_used`;
- `evidence` (JSONB, frozen at creation): the search parameters, the articles sent, the event
  check (`check`, since daatan#2229: the off-topic articles it dropped, the nearest forecasts it
  was shown and its reason), the Oracul's per-source stances and log id (since 2026-11-18 also each source's date and pooling
  weight factors), the reports of the event, the judge's templates and the timeline.

An approved row (prediction `RESOLVED_*`) with evidence is shown on the public `/who-foresaw`
pages (PR 3) and counted on the retro-only source board, `/who-foresaw/sources` (PR 4);
`src/lib/services/retro-foresaw.ts` holds that gate.

Hand-made rows from PR 1 leave them NULL. A retro draft's `predictions.embedding` is stored,
so the generator's dedupe sees it; similar-forecasts excludes retro rows.

**Outcome-time cutoff (daatan#2144).** A reading scores as a prediction only if it was
*published* before the forecast's outcome was publicly known. `prediction_outcome_cutoffs`
holds that instant per forecast — the earliest reliably verifiable public confirmation of
the specific outcome, with its basis and evidence URLs. It is **append-only** (never
`UPDATE`/`DELETE`; the newest row per prediction decides, a correction is a new row).
`status` is `approved` (has `cutoff_at`) or `insufficient` (no reliable cutoff could be
established). A resolved forecast with no approved cutoff keeps its resolution but
contributes nothing to pundit ratings. Never derive a cutoff from the deadline, the
resolution time or `added_at`. The one exception is an outcome that became known only
because the deadline passed: there the deadline is that moment, and the resolver says so.
Since daatan#2739 `POST /api/forecasts/[id]/resolve` writes the row itself: a binary
`correct`/`wrong` cannot be resolved without an answer (a time, the deadline, or "cannot be
established"). The rule lives in `src/lib/services/outcome-cutoff.ts`
(`isScorableReading`): undated readings never score; a day-precision `published_date`
(date-only, or a midnight-UTC placeholder) scores only when that whole day, in any
timezone, precedes the cutoff; a reading flagged `settled` never scores. It is applied in
`loadResolvedPunditStances` (so every recalculation path) and, fix-forward, in
`pushCredibilityFeedback`: without an approved cutoff no source or author reading is sent,
only the settlement pin (daatan#2739). Recording a cutoff on an already resolved forecast,
or correcting it, withdraws the forecast's entry from retro's ledgers and sends it again
under the new cutoff (`refreshCredibilityFeedback`). Entries pushed before 2026-12-27
without a cutoff stay until one is recorded. The elections app applies the same rule from the same table. The public source
page's "Calls before the outcome" block (`/sources/[name]`, daatan#2340) uses the same rule
and the same approved cutoffs to pick which of an outlet's articles count; it shows their
mean lean, not a score.

`pundit_tag_rating_archives` keeps the rows each recalculation replaced (`payload`, the
previous row set verbatim) whenever the result changed. `scoring_version` names the rule
set that produced the archived rows: `v1-uncut` is the pre-cutoff ranking, kept for audit.
Elections' pundit leaderboard reads this (not `user_tag_ratings`, and not
`getSourceLeaderboard`'s retro-backed `/leaderboard/sources` — that one is
global/all-topics and string-keyed by `(author, outlet)`, not tag-scoped or
`personId`-keyed).

## Users, auth & self-hosting

`users` + NextAuth tables (`accounts`, `sessions`, `verification_tokens`).
`password` is a bcrypt hash, null for Google-only accounts. Roles: USER | BOT |
RESOLVER | APPROVER | ADMIN. Self-hosted edition adds `invites` (SHA-256 of
the token, single-use via `acceptedAt`) and `settings` (key/value overrides of
.env — SaaS never writes rows).

`users.terms_accepted_at` / `users.terms_version` record consent at sign-up (migration
`20261226120000`, daatan#1934). Null on accounts older than that, and on bot and OIDC accounts;
nothing blocks a null.

`content_reports` holds reports of comments and forecasts. A row is open while `closed_at` is null.
A CHECK allows exactly one of `prediction_id` / `comment_id`, and two partial unique indexes allow one
open report per person and item; all three live in migration SQL only. A report changes nothing
about the item.

`users.email_verification_required` is set on password sign-ups made while a mail provider is
configured; credentials sign-in then waits for `emailVerified`. It is `false` on older accounts,
so they were not locked out. Don't gate anything on `emailVerified` alone: it is null on many
valid accounts. `users.session_version` is raised by a password reset and ends older sessions
(daatan#2220).

`users.feed_tags` (`feedTags String[]`, default `{}`) is the remembered home-feed tag filter
(daatan#2203). It is written only by `PATCH /api/user/preferences` on an explicit tag toggle or
clear, and applied by `ForecastFeed` (every feed URL) when the URL carries no `?tags=`. Guests keep the same filter in
`localStorage` (`daatan_feed_tags`). Unknown tags are dropped on read.

**Avatars: `users.image` vs `users.avatar_url` (daatan#2556).**
- `image` holds the sign-in provider's picture. `avatar_url` holds an uploaded avatar (`POST /api/profile/avatar`).
- The app's Prisma client (`src/lib/prisma.ts`) returns `user.image` as `avatarUrl || image` on every read, nested relations and transactions included. Every surface therefore shows the upload: profile, OG image, JSON-LD, leaderboards, comments, forecast authors, and API responses.
- Writes and raw SQL see the stored columns. Nothing in the app needs the provider's URL on its own.
- Because of that extension, an interactive transaction's client is `TransactionClient` from `@/lib/prisma`, not `Prisma.TransactionClient`.

## Social & i18n

`comments` (threaded via `parentId`, soft-deleted via `deletedAt`),
`comment_reactions` (one per user per comment), `notifications` +
`notification_preferences` (per type × channel matrix) + `push_subscriptions`
(browser push, per device). Translation caches: `prediction_translations`
(keyed (prediction, field, language), `sourceHash` = SHA-256 of the English
source so edits invalidate — the funnel's analyze origin deletes `detailsText`
rows on every summary rewrite) and `comment_translations`.

## Bots

`bot_configs` (persona/prompts, schedule, caps, staking range, approval flags —
one per BOT user), `bot_run_logs` (every run: action, trigger news, generated
text, dry-run flag), `bot_rejected_topics` (admin-rejected topics with keyword
sets to stop re-suggestion), `forecast_creation_attempts` (express-forecast
audit log incl. moderation/search failures; a `SUCCESS` row's `details` also
carries `dateBasis`/`isDefaultHorizonDate` — #1706's measurement of how often
`resolveByDatetime` is assumed rather than grounded in the claim/sources — and
`groundedDate`, what the web-grounded event-date lookup did on that draft:
`{fired:false}`, `{fired:true,status:"no_date"|"unavailable"}` (a `no_date` row
carries `dropped:{event,date,release}` when the lookup named a date that the release check
read as one edition of a recurring publication the forecast doesn't pin, or when that check
failed, daatan#2297; `stageTimings.releaseCheckMs` is the check's time), or
`{fired:true,status:"found",event,date,sourceUrl,adopted}`; `dateBasis` is the
value *after* the lookup, so `found`+`adopted` rows read `from_sources`, or `assumed` when
`sourceUrl` is empty (daatan#2445);
`draftSearch`, the draft's own Google Search (daatan#2290; off for now, so `null`):
`{queries}`, or `null` when the leg that answered had no search). Every attempt's `details.definedness` holds the #2166 claim-definedness verdict; the
author's re-check of an edited claim, or a publish over an unclear verdict, adds a
`DEFINEDNESS_CHECK` row.
See [bots.md](./bots.md) and [BOT_APPROVAL_WORKFLOW.md](./BOT_APPROVAL_WORKFLOW.md).

## News anchors

`news_anchors` — immutable snapshots of the article a forecast was created
from (`urlHash` SHA-256 unique for dedup, title/snippet/image captured at
anchor time).

## Cross-cutting gotchas

1. **Never write `Prediction.confidence`/`aiCiLow`/`aiCiHigh` directly** — go
   through `recordEstimate` so the snapshot stream, the cache, the settled
   latch and notifications stay consistent. (Bots are the one legacy exception.)
2. **`settled` is a one-way latch** (see above) — `recordEstimate` can only
   set it true, never clear it. An admin can clear a false settlement via
   `DELETE /api/admin/forecasts/[id]/settled` (`clearSettledLatch` in
   `context.ts`), surfaced as a "Clear settlement" button on the forecast
   page when `settled=true`. Clearing re-admits the forecast to the
   temporal clock's glide candidates on its next daily run.
3. **Pre-v1.31.2 `oracleSnapshot` rows were stance-scale** until the one-time
   normalization to percent on 2026-07-08. Live data is uniform now; only
   backups predating the fix still mix scales (see "Probability scales" above).
4. **`kind='clock'` rows are invisible on purpose** in timeline/anchor/dedup
   queries; the probability chart's `getProbabilityHistory` is the one reader
   that deliberately includes them (glide movement must be visible). New query
   paths over `context_snapshots` must decide explicitly whether clock rows
   belong.
5. **Text indexes depend on glibc collation** — after any base-image/OS
   upgrade, run the collation check before trusting slug lookups
   ([DATABASE_COLLATION.md](./DATABASE_COLLATION.md)).
6. **`embedding` columns don't exist for Prisma** — raw SQL only, and
   `pgvector` must be present in the image.
7. **Rolled-back rows in `_prisma_migrations` are historical, not pending**
   (traced 2026-08-15, daatan#1435). Prod carries two rows with
   `finished_at IS NULL AND rolled_back_at IS NOT NULL`:
   `20260225000000_add_context_snapshots` (failed 2026-03-06, `42P07` — the
   table already existed from an earlier route) and
   `20260430000000_add_prediction_embedding` (failed 2026-05-03 — the postgres
   image predated pgvector). Both were resolved with
   `prisma migrate resolve --rolled-back`, and **both have a later successful
   row for the same name**: `context_snapshots` via `resolve --applied`
   (`finished_at` set, `applied_steps_count = 0`), `prediction_embedding` by a
   genuine re-run after the pgvector image swap (its SQL is `IF NOT EXISTS`
   idempotent, `applied_steps_count = 1`). Prisma keys on the **latest** row
   per migration name, so nothing is pending and nothing will retry — deploys
   are unaffected. Staging shows the same shape (plus four failed attempts of
   `20260408000000_update_bot_model_preference` before its fifth succeeded).
   When diagnosing a migration failure: a failed row **with** a successful
   sibling row is settled history — only a failed row with **no** successful
   sibling blocks `migrate deploy`. Check with:
   `select migration_name, finished_at is not null as ok, rolled_back_at is not null as rb from _prisma_migrations where migration_name = '<name>' order by started_at;`
8. **`resolutionOutcome` says whether the claim came true, not whether the AI was right.**
   `wrong` on a forecast the AI held near 3% means the AI was right. To judge an estimate, compare
   its number with the outcome (`correct` = 1, `wrong` = 0).
9. **A recomputed pool number is not the number on the page.** An open-ended forecast is published
   after the time glide, and a settled one is held at its pin. Before saying that a change moves
   forecasts, compare against `confidence` / `aiCiLow` / `aiCiHigh`, or replay the glide
   ("Replaying the published number" above). A move of several points in the raw pool can be 0 or 1
   on the page.
