# Telegram Notifications

Application notifications route to **one of two channels** (see [Channel routing](#channel-routing)):

- **clean** (`TELEGRAM_CLEAN_CHAT_ID`) — **production only**, high-signal: new versions, forecasts, users, votes, resolutions, comments, and page-worthy alarms.
- **noisy** (`TELEGRAM_CHAT_ID`) — everything else, plus **all** non-production traffic (staging/next, bots, indexer, operational errors, health digests).

Messages are prefixed with `[prod]` / `[staging]` / `[next]` based on `APP_ENV`. If `TELEGRAM_CLEAN_CHAT_ID` is unset, clean events fall back to the noisy channel (no messages are dropped).

---

## CI/CD Notifications (GitHub Actions)

Sent by `deploy.yml`, `backup.yml`, `rollback.yml`. **Production** events route to the **clean** channel (`TELEGRAM_CLEAN_CHAT_ID`, falling back to `TELEGRAM_CHAT_ID` if unset); **staging** events stay on **noisy** (`TELEGRAM_CHAT_ID`). The fallback uses the runner-side pattern `CHAT_ID="${{ secrets.TELEGRAM_CLEAN_CHAT_ID }}"; CHAT_ID="${CHAT_ID:-${{ secrets.TELEGRAM_CHAT_ID }}}"`.

| Event | Icon | Channel | Message |
|---|---|---|---|
| Staging deploy success | ✅ | noisy | `[staging] Deployment successful` — version, PR number+title, PR link |
| Staging deploy failure | ❌ | noisy | `[staging] Deployment failed` — version, PR number+title, PR link + logs link |
| Production deploy success | ✅ | clean | `[prod] Deployment successful` — version, PR number+title, PR link |
| Production deploy failure | ❌ | clean | `[prod] Deployment failed` — version, PR number+title, PR link + logs link |
| DB backup failure | 🚨 | clean | `DB Backup FAILED` — timestamp (backup verification is prod-only). Sent by `backup.yml` (manual runs, production on EC2 only: on GCE its check sends nothing, the run itself is the signal). The scheduled run (the VM's systemd timers on GCE; EventBridge on the AWS box) sends `DB Backup FAILED (scheduled run, exit N)` from the box itself (`scripts/backup-db.sh`, clean with noisy fallback) |
| Snapshot strip failure | 🚨 | clean | `[production] Snapshot strip FAILED (exit N, cutoff …)` plus the script's last error. Sent from the box by `scripts/strip-snapshot-sources.sh` on the daily run with `STRIP_NOTIFY=1` (daatan#2434): on the GCE VM `daatan-snapshot-strip.timer` (`infra/gcp/host-job.sh strip`); on the AWS box the EventBridge run (`terraform/snapshot_strip_schedule.tf`, `DISABLED` since the 2026-12-07 cutover). A backup lock still held at 10:00 UTC counts as a failure |
| Snapshot strip done | 🧹 | noisy | `Snapshot strip: N rows archived and stripped, K skipped (cutoff …, <archive>)` plus table/DB sizes, or `nothing new before …`. One line per daily run, same sender |
| Rollback success | 🔄 | clean (prod) / noisy (staging) | `[env] Rollback to vX complete` — reason, triggered-by |
| Rollback failure | ❌ | clean (prod) / noisy (staging) | `[env] Rollback to vX FAILED. Manual intervention required` — reason, logs link |

---

## Watchdog Notifications (`watchdog.yml` — scheduled every 5 min; GitHub runs it a few times a day)

### HTTP health checks

Sent directly by `watchdog.yml` from the **GitHub Actions runner**. `production` is always checked; `staging` only while its GCE VM has been running for 5 minutes (daatan#2463). Prod-side alerts route to the **clean** channel (with noisy fallback); staging health-check failures stay on **noisy**.

| Event | Icon | Channel | Message |
|---|---|---|---|
| Any health check fails | 🚨 | clean (prod) / noisy (staging) | `[env] Health check FAILED` — list of failing checks, health endpoint link |
| Staging version newer than prod | ⚠️ | clean | `[prod] Version drift: prod is running vX but staging has vY — consider deploying` |
| CloudWatch alarm(s) firing | 🚨 | clean | `CloudWatch alarm(s) firing` — alarm name + state reason per line |
| Prod SSM agent unreachable | 🔌 | clean | `[production] SSM agent unreachable` — instance id, PingStatus; re-fires every run while down (daatan#1726) |
| CloudWatch alarm state change (push, not the watchdog poll) | 🔴/🟢/⚪ | clean (prod, oracle) / **noisy** (`staging-*`, `daatan-staging-*`) | `STATE: alarm-name (region)` + state reason. `daatan-infra-alerts` (eu-central-1) and `daatan-infra-alerts-us-east-1` SNS → `infra/telegram-alerts/index.mjs` Lambda (daatan#1726); prod and staging share the topic, the Lambda routes by alarm name (daatan#1980) |
| Site down — `prod-daatan-com-down` (Route53 external probe of `https://daatan.com/api/health`, 30 s interval, 3 regions) | 🔴/🟢 | clean | Primary outage signal, ~3–4 min to page (daatan#1956). `terraform/monitoring.tf`; us-east-1 alarm → `daatan-infra-alerts-us-east-1` → same Lambda. The `watchdog.yml` "Any health check fails" row above is the secondary check |

**Health checks performed:**
- `Health (app+db)` — `/api/health` → `status: "ok"`
- `Health DB flag` — `/api/health` → `db: true`
- `Homepage` — HTTP 200
- `Forecast feed` — `/forecasts` HTTP 200
- `Leaderboard` — `/leaderboard` HTTP 200
- `About/login` — `/auth/signin` HTTP 200
- `Elections home` / `Elections top forecast` (production only, #2155) — `https://elections.daatan.com/` HTTP 200, then its first `/forecast/` link (the most-covered, heaviest page), picked at run time

Any unexpected redirect also counts as a failure (guards against redirect loops).

**Retry before alerting:** each check gets one retry (10s pause) before it's counted as a failure — a single transient network blip between the runner and the target (seen 2026-07-26: all 6 checks timed out for ~2 min with no app restart and no nginx errors) no longer pages the clean channel by itself. A real outage still fails both attempts and alerts as before.

**Job status reflects the alert:** the `Check production`/`Check staging` job now fails (non-zero conclusion) whenever the Telegram alert fires — previously the job always showed `success` even mid-outage, since the check script only recorded failures into an output variable without exiting non-zero.

**Version drift dedup:** at most one alert per production version. Once notified that prod=vX is behind, no further alerts fire until prod itself advances to a new version.

**DB backup freshness (one alert per stale backup):** runs in `metric-alarm-watchdog` through `scripts/check-backup-freshness.sh`. Lists `s3://daatan-db-backups-272007598366/backups/` (once the repository variable `PROD_PLATFORM` is `gce`, also `gs://daatan-prod-backups-654644841675/backups/*.sql.gz`, and the newer of the two counts; `gh workflow run watchdog.yml -f freshness_platform=gce` tries that before the cutover) and, when the newest object is older than 14 h (backups run 04:00/16:00 UTC, mostly from EventBridge outside GitHub — #1957), posts `[production] DB backup is stale` to **clean** (noisy fallback). Deduped by an Actions cache key on the newest object's name, so it fires once per missed stretch, again only after a newer backup lands and goes stale. If the bucket can't be listed (e.g. missing `s3:ListBucket`), it posts a warning to **noisy**, at most once a day.

**Snapshot-strip archive freshness (one alert per stale archive):** also in `metric-alarm-watchdog`, same script. Lists `s3://daatan-db-backups-272007598366/archive/context-snapshot-sources/` (and the same prefix on GCS once `PROD_PLATFORM` is `gce`). When the newest object is more than 72 h old it posts `[production] Snapshot strip: no new archive for 3 days` to **clean** (noisy fallback). A run with nothing new writes no archive, but hundreds of pooled snapshots land a day, so three empty days are worth a look too (daatan#2434). It is deduped by the newest object's name, like the backup check. If the prefix can't be listed, it posts a warning to **noisy**, at most once a day.

**SSM connectivity check (no dedup):** runs in `disk-watchdog`, prod on AWS only (the job is skipped once `PROD_PLATFORM` is `gce`), before the SSM script steps below — `send-command` dispatches without awaiting delivery, so an unreachable agent otherwise leaves those steps silently exiting 0. Unlike version drift, this alerts on every run while the agent stays offline (there's no other signal it recovered).

### Disk / CPU / Memory checks (EC2)

Sent by shell scripts **executing on the prod EC2 server** via SSM from `watchdog.yml`'s `disk-watchdog` job (production only: staging runs on a GCE VM, which SSM does not reach). Alerts use the server's `TELEGRAM_BOT_TOKEN` from `.env` — independent of GitHub Actions credentials.

On the production GCE VM (Daatan/platform#74) the same scripts run from systemd timers, `daatan-disk-check` every 15 min and `daatan-health-check` every 5 min (`docs/GCP_MIGRATION.md`). There each alert repeats at most every 6 h while its condition lasts, and the host name stands in for the EC2 instance id. A check that fails outright is reported once per 6 h by `daatan-job-failed@`.

| Script | Event | Icon | Threshold |
|---|---|---|---|
| `scripts/check-disk-space.sh` | Root partition usage high | 💾 | > 85% (`DISK_ALERT_THRESHOLD`; 90% before daatan#2168, when the check also stopped silently finding no `.env` under SSM's root user) |
| `scripts/check-system-health.sh` | Memory usage high | 🧠 | > 90% |
| `scripts/check-system-health.sh` | CPU load high | 🔥 | > cores × 2 (1-min avg) |

---

## News-indexer watchdog (`news-indexer-watchdog.yml` — every 2h, even UTC hours)

Monitors the **news-indexer** (`scrapper.daatan.com`) — free disk + DB / pipeline health — which `watchdog.yml`'s `disk-watchdog` does **not** cover (that targets the `daatan-backend` instances only). Runs from the **GitHub Actions runner** by probing the public `/health` (liveness) and then `/stats` (disk usage comes from `.disk.used_percent`, which reflects the EC2 root volume).

ALERT-ONLY every 2 hours (even UTC hours, at :17) → 🚨 to **both** channels (clean + noisy); silent when healthy. Once a day at **08:00 UTC** it also posts a plain digest to the **noisy** channel (the digest hour must be even so an even-hour run lands on it).

Only **acute** conditions alert. Each one starts, gets fixed, and stops, so a repeating message means it is still broken. A **chronic** condition — one that stays true until a human edits config — must never alert on a 2-hourly schedule, or it posts the same text 12×/day to the high-signal channel forever. Stale feeds are chronic (they need a `sources.yaml` edit), so they appear in the daily digest only.

| Event | Icon | Trigger | Alerts |
|---|---|---|---|
| Disk low | 💾 | `disk.used_percent` > 80%, or a jump > 2 pp vs the previous hour | 🚨 both channels |
| Worker unhealthy | ⚙️ | `worker.status` ≠ `ok` | 🚨 both channels |
| Pipeline stalled | 📰 | 0 articles indexed in 24h | 🚨 both channels |
| Queue backed up | 📮 | DLQ depth > 0, or queue depth > 500 | 🚨 both channels |
| Indexer down | 🚨 | `/health` unreachable after 3 attempts (12s/attempt, 3s between retries — rides out a normal deploy restart). Liveness is probed on the cheap `/health`, not `/stats` (#2062) | 🚨 both channels |
| Stats failed | 🚨 | `/health` OK but `/stats` failed or took over 90 s (2 attempts) — the content checks could not run | 🚨 both channels |
| Stale feed | 🕸️ | an enabled feed stopped producing > 7d | digest only (chronic) |
| Daily digest | 📊 | always at 08:00 UTC (disk, DB, articles, worker, matches, stale feeds) | noisy |

---

## Oracle Jev watchdog (`oracle-jev-watchdog.yml` — scheduled hourly at :12; GitHub actually runs it every 3–7h)

Watches whether retro's oracle-api can actually reach **Jev**, its cheap pre-extraction gate (retro#850, daatan#1792). Jev is fail-open: when every call errors (a 402 from an exhausted balance or the OpenRouter key's weekly limit — the key is shared with daatan — or a provider outage) articles just go through to full Haiku extraction, so nothing breaks visibly and only cost goes up. On 2026-10-04 that ran ~6h unnoticed.

Runs from the **GitHub Actions runner**: ships `scripts/check-oracle-jev.sh` to the Oracle box (`i-00ac444b94c5ff9b2`) over SSM, which counts `event=jev_gate` lines in `oracle_log.txt` per hour for **every complete hour since the previous check** (capped at 12h). Because GitHub's scheduler skips most hourly runs, the script keeps a small state file on the box — `/var/lib/daatan-jev-watchdog/state`: last checked hour, last state, last alert time (daatan#1796). An hour is **broken** at ≥3 errors that are ≥50% of its calls; the verdict is taken on the latest hour that had any calls (quiet hours never flip the state). Edge-triggered, **clean** channel (noisy fallback):

| Event | Icon | Trigger |
|---|---|---|
| Jev failing | 🚨 | latest hour broken and the previous state was ok — or still broken ≥6h after the last 🚨, as a reminder |
| Jev failed and recovered between runs | ⚠️ | previous state ok, some hour since the last check was broken, the latest hour is fine again |
| Jev recovered | ✅ | previous state broken, the latest hour is not and had successful calls |

No state file (first run, or after deleting it) means a two-hour window and "previously ok". The alert time is saved before the Telegram send, so a failed send is not retried for 6h — the red run is the signal. Manual check of the Telegram leg: dispatch with `test_message=alert|blip|recovered`.

A failed SSM call turns the run red instead of alerting (box health is covered by `oracle-ec2-status-check-failed`).

### Oracul `/relevance` (same workflow, daatan#2275)

The same SSM call also runs `scripts/check-oracle-relevance.sh`. It applies the same state machine, with its own state file `/var/lib/daatan-relevance-watchdog/state`, to uvicorn's `"POST /relevance HTTP/1.1" <status>` access lines in `oracle_log.txt`. Those lines carry no timestamp, so each is counted in the hour of the latest timestamped line before it.

An hour is **broken** when non-2xx responses are at least half of its calls, or when it had **fewer than 20 calls**. news-indexer's judge v2 calls `/relevance` about 1,500–2,000 times an hour, every hour, so a quiet hour means the caller stopped, its calls stopped reaching the box, or oracle-api stopped logging. Unlike Jev, quiet hours count; the verdict is always taken on the last complete hour.

Why: from 2026-11-18 17:33 to 11-20 ~11:20 UTC every call returned 502 (retro#1090). Judge v2 retried each article 4 times, then retired it with no verdict: 726 articles had to be re-queued by hand, and nothing alerted for ~41h.

| Event | Icon | Trigger |
|---|---|---|
| `/relevance` failing | 🚨 | latest hour broken by errors and the previous state was ok — or still broken ≥6h after the last 🚨, as a reminder. Shows the top status (e.g. `502`) and the most common `relevance check failed … err=` text |
| `/relevance` gone quiet | 🚨 | same trigger, but the latest hour had fewer than 20 calls |
| `/relevance` failed and recovered between runs | ⚠️ | previous state ok, some hour since the last check was broken, the latest hour is fine again |
| `/relevance` recovered | ✅ | previous state broken, the latest hour is not; reminds to re-queue the articles judge v2 gave up on |

Clean channel (noisy fallback). `test_message` sends one sample for each check. An error from one check script still lets the other's message go out; the run then turns red.

---

## Retro drafts (`retro-simulations.yml` — daily 06:41 UTC)

The daily retro generator run (daatan#2217, [RETRO_SIMULATIONS.md](RETRO_SIMULATIONS.md)) applies on production and posts from the **GitHub Actions runner** to **clean** (noisy fallback). A manual apply run on production posts the same line; dry runs and staging post nothing.

| Event | Emoji | Channel | Message |
|---|---|---|---|
| New retro drafts, a simulate call errored, or a dependency skip | 🔁 | clean | `Retro: N new draft(s) awaiting approval (M simulated[, K error(s)][, infra skips: …])` — one line per draft (claim, P at T0, T0), the `/admin/approvals` link, the run link. Infra skips are `embed_failed`, `search_failed`, `event_check_failed`, `event_check_incomplete` (an `event_check_incomplete` is the cue to reopen daatan#2229). Silent when nothing was drafted, nothing errored and nothing upstream failed |
| Scheduled run failed | 🚨 | clean | `Retro daily run FAILED` — run link. Drafts made before the failure stay in the queue |

---

## Topic drafts (`topic-suggestions.yml` — daily 06:03 UTC)

The daily topic run (daatan#2308, [RETRO_SIMULATIONS.md](RETRO_SIMULATIONS.md#drafts-in-the-approval-queue-plan-step-3)) applies on production and posts from the **GitHub Actions runner** to **clean** (noisy fallback). A manual apply run on production posts the same line; dry runs and staging post nothing. Approving a draft posts the usual bot-approval line.

| Event | Emoji | Channel | Message |
|---|---|---|---|
| New topic drafts, a draft not saved, or the model call failed | 🧭 | clean | `Topics: N new question draft(s) awaiting approval[ (K not saved)]`, `M old draft(s) expired unapproved` when the run voided any (expiry alone sends nothing), the model error if any, one line per draft (the claim), the `/admin/approvals` link, the run link. Silent when nothing was drafted and nothing failed, and when the server predates apply mode |
| Scheduled run failed | 🚨 | clean | `Topic suggestions daily run FAILED` — run link |

---

## Daily summary (`heartbeat.yml` — daily 09:00 UTC)

Sent by the **production app process** via `GET /api/cron/heartbeat` (triggered by `heartbeat.yml`). The Telegram message originates from the server, but GitHub Actions is the only trigger — so a missing daily summary means either the server or the GitHub run failed; check the `heartbeat.yml` run first. The 09:00 UTC is the cron's request: GitHub started it 6–12 h late through Nov 2026. The message also doubles as the liveness heartbeat (it replaced the old bare "server alive" ping).

| Event | Icon | Message |
|---|---|---|
| Daily summary | 📊 | `Daily summary — vX.Y.Z · N new users · N forecasts · N commitments · N resolved · search U/T providers usable` (last 24h, from Prisma counts + Oracul `/search/health`) |
| Backup restore failed | 🚨 | `DB Backup restore verification FAILED` — sent by `backup.yml`'s failure step, which now waits for the SSM verify command (daatan#1808). `scripts/verify-backup.sh` also posts `Backup Verification FAILED — reason` itself when it can read Telegram credentials from `~/app/.env`: the scheduled run sets `HOME=/home/ubuntu` (on the GCE VM `daatan-backup.service`; on the AWS box the EventBridge run, `terraform/backup_schedule.tf`, #1957), so there it does; in `backup.yml`'s SSM command it can't, so there the workflow message is the one you see. |

---

## Application Notifications (`src/lib/services/telegram.ts`)

Sent by API routes and services on business and operational events. The **Channel** column is the production routing target; on staging/next everything goes to the noisy channel regardless.

### Business Events

| Event | Icon | Channel | Triggered by |
|---|---|---|---|
| New forecast published | 📢 | clean | `POST /api/forecasts/[id]/publish` |
| Forecast may already be resolved at creation | 🍼 | clean | `notifyBornTrueAtCreation()`, fired from `checkBornTrueAtCreation()` (`src/lib/services/bornTrueCheck.ts`), scheduled fire-and-forget from `createForecast()` right after every new forecast is persisted (daatan#1747). Re-runs the resolver's manual "AI Research" leg (`runResolutionResearch()`, extracted from `[id]/research/route.ts` — daatan#1511/#1515) immediately after creation instead of at resolve time: that leg always searches strictly before the claim's creation date as well as the deadline window, so a decisive `correct`/`wrong` verdict this soon after creation means the claim was already true or false before the forecast went live — e.g. retro#776's "Chess.com will have more than 500,000 registered users by Dec 31 2030", created while the real count was already 250M+. Covers both `NUMERIC_THRESHOLD` and free-text-threshold `BINARY` claims (the Chess.com incident was the latter) — no separate number-extraction step, the research leg's LLM already judges `claimText` as a whole. Decide-and-record: the message links to the forecast for a human to correct or delete; nothing is mutated automatically. `unresolvable`/`void` verdicts (the normal case for a genuinely open claim) never fire this. If a fallback provider gave the verdict, the alert says which one (#2096). |
| New commitment made | 🎯 | clean | `src/lib/services/commitment.ts` → `createCommitment()` |
| New comment posted | 💬 | clean | `POST /api/comments` |
| Forecast resolved | ⚖️ | clean | `POST /api/forecasts/[id]/resolve` |
| New user registered | 🆕 | clean | `POST /api/auth/signup` (credentials) and OAuth sign-in handler |
| Bot forecast approved | ✅ | noisy | `POST /api/forecasts/[id]/approve` |
| Bot forecast rejected | ❌ | noisy | `POST /api/forecasts/[id]/reject` |
| News article matched | 🗞️ | noisy | news-indexer integration. **Fires per source article, not batched** — contrast with news-indexer's own hourly digest of new-article counts (a different repo, different mechanism: `news-indexer/src/news_indexer/worker/digest.py`, buffered via `notifier.py`'s `record_new_article()`). Composed/sent by `notifyNewsArticleMatched()` in `src/lib/services/telegram.ts`. **One fresh message per push**, laid out for skimming: the estimate as a **movement** (`Oracul 63% → 71%`, or `· first estimate` / `· unchanged`) on top, followed by evidence volume (`· 3 new / 9 of 22 usable in pool` when the pool path produced the estimate — 46% of pool rows are FAILED, so the raw pool size alone overstates the evidence roughly 2× (daatan#1475); `· 3 new / 22 in pool` when composition is unknown, `· N articles` for a multi-article push on the single-run fallback); the triggering article as a link (+ a short italic **extract** — the Oracle's extracted claim when it produced one, the raw snippet otherwise); every per-article number as one bold-labelled line of a `<blockquote>` **panel** (a quote bar groups them without the "copy code" chrome clients hang on `<pre>` blocks); then the forecast as a link named by its claim text, with the 1️⃣–5️⃣ rating buttons attached (see below). Panel rows, in two groups (daatan#1661). **Live** — read by the estimate: **stance** [-1,1] — which way the article argues (signed, `(cert x.xx)` = the extractor's certainty in that reading); **relevance** [0,1] — the Oracle's claim-aware judgment (its *square* weights the article in aggregation); **range** — the confidence band, omitted when under 2 points wide. Then an `<i>not in estimate:</i>` marker (`SHADOW_MARKER`, present only when at least one shadow row rendered) and the **shadow** rows — captured and shown, read by nothing in the Oracle's aggregation yet: the Signal Lanes fields `author_lean (cert)` / `fact_signal` / `credibility` / `class` (`credibility` only when it differs from the neutral `1.0` default, since the credibility cutover flag is OFF) and the elicited fields `consensus` (article-level `consensus_view`: expects_yes / expects_no / divided, retro#686), `report_kind` (level / change, retro#686), `reader` (retro#681 — the extractor's confidence in its own READING, as against the `cert` on `stance`, which is the SOURCE's; the trap is appended in brackets when set, `low (negation)`, and that half is the informative one) and `quantity` (retro#683 — the figure the claim reports and the relation the ARTICLE asserts, `214 daily departures` / `< 40 million tonnes`, never a verdict on the question's own threshold, which is decided in code). The last three are taken from `claims_detail[0]` — the same claim the extract line quotes, deliberately per-claim rather than the article-level rollup, so every number in the panel describes one claim. `quantity` is rendered **verbatim and never normalised**: the extractor legitimately returns the same figure as `452 / "thousand active US Army personnel"` and `452000 / "active US Army personnel"`, so folding either way would print a number the article never wrote. The live/shadow split is two arrays in `notifyNewsArticleMatched` (`liveRows` / `shadowRows`); when Oracle 1.5 graduates a field, move its row and update `/help/rating-numbers` + this row — nothing else knows which is which. The embedding cosine (**match**) is **no longer a row** since daatan#1661: it is why news-indexer pushed, not evidence about the claim, and under Funnel v2 the judge's `relevance` is the gate; it stays persisted on `ArticleRatingPrompt.snapshotSimilarity`, and the drilldown DM no longer offers `Similarity` (the `SIMILARITY` enum value remains for existing rows). **retro#763's `grounds` gets a row (`grounds`), decided 2026-08-30** — rendered as the spelled-out kind and the basis phrase (`official statement · the ministry's 12 March statement`), per-claim from the same claim the panel quotes; it is the one shadow field that is readable by construction, being the answer to *why does this article think so*, and the basis phrase is what lets a rater see two articles repeating one statement. **retro#697's `claim_actor` / `claim_predicate` / `claim_scope` get no row either, decided 2026-08-30** — the rule below is *decide and record*, not *always add*, and the answer here is no on two counts: they decompose the **question's** event rather than this article, so the same three values repeat identically on every message for a given forecast and discriminate between none of them; and what they say (`Likud` · `wins the most seats` · `Israel, by the deadline`) is a restatement of the claim text the forecast link is already named by, two lines further down. Revisit if Oracle 1.5 Phase 4 ever makes them disagree across articles — a decomposition that *differs* between two articles on one question is a real signal and would earn a row. Every row is omitted when unknown rather than printed as `null`; the whole `<blockquote>` is omitted when no row rendered. Freshly sent, not edited in place: an edit never resurfaces in the channel feed, and a rating tap must map 1:1 to exactly the numbers shown. (The daatan#1215/#1219 edit-in-place mechanics were retired by this redesign; `Prediction.telegramMessageId`/`telegramChatId` are no longer written.) |
| High AI confidence (≥80%) | 📈 | clean | `src/lib/services/context.ts` — fires when the AI estimate **crosses** 80 from below (any confidence-writing path: news-indexer push, user "analyze context", admin backfill). Crossing-based, so a forecast hovering at 82 doesn't re-alert. The settled case has its own alert below (daatan#1845). |
| Settled (resolution candidate) | ✅ | clean | `src/lib/services/context.ts` — fires **once**, when the settlement pin latches (`Prediction.settled` false → true), published at ≥95% (YES) or ≤5% (NO), with settling votes from **≥2 distinct outlets** (echoes of one outlet count once; a row's outlet is `outletName`, else `sourceName` — the same reading the latch bar uses. Until v1.75.1 it read a `source` key the pool rows never carry, so this alert never fired). Independent of the 80% crossing, so it also covers a forecast already above 80 and every NO pin. Reports X of Y sources, the reporting dates and the outlet names. |

### Manual number-rating feedback (daatan#1223)

The 1️⃣–5️⃣ rating buttons attach **directly to the "News article matched" message** (they originally lived on a separate 🔍 rating-prompt message; the two were merged when the notification went back to one-fresh-message-per-push, which restored the 1:1 message↔article mapping a rating tap needs). `notifyNewsArticleMatched()` persists the `ArticleRatingPrompt` row keyed on the sent message's chat/message id right after send; a push whose trigger article couldn't be resolved to an `EvidencePoolArticle` row sends the message without buttons — there is nothing to hang the feedback off.

- **1️⃣–5️⃣ button row** (1 worst, 5 best). **Any channel member can vote — by design.** There is no authorization gate: being able to see the message in the channel is the access control, and rater identity is the tapper's Telegram user id (always present on a `callback_query`, needs no setup), captured together with a display name. A tap upserts one `EvidencePoolArticleFeedback` row per (article, Telegram user) — `rating` is a plain `Int` — and refreshes the button labels with live per-value tally counts (`3️⃣ ·1`). Raters can change their mind by tapping another number.
- **A rating of 1 or 2 also opens a private DM** to the tapping rater with a toggle keyboard to flag which specific number was wrong: Stance / Relevance / Probability / Author Lean / Fact Signal / Evidence Class / Credibility / Other (`FEEDBACK_FIELD_ORDER` over the `NumberFeedbackField` enum, `prisma/schema.prisma`), plus a Done button that collapses the keyboard to a plain confirmation (`Recorded: 2/5 — Stance`). `SIMILARITY` stays in the enum for existing rows (it meant the retired `match` row) but is no longer offered (daatan#1661); the newer panel rows (`consensus`, `report_kind`, `reader`, `quantity`, `grounds`) have no dedicated toggle — use Other. One label doesn't match a panel row name 1:1: **Probability** = the headline move itself (`probability`/`previous`/`ciLow`/`ciHigh` as one "the Oracul move" bucket — see the enum's inline comment), not any single per-article input. 3–5 need no further detail. Telegram only lets a bot DM someone who has messaged it first, so this is best-effort: for a rater who never `/start`-ed @DaatanClawBot the rating still stores, and the button's toast tells them to `/start` and re-tap to unlock the drilldown.
- **Free-text replies** to either the article-match message or the drilldown DM append to that row's `note`, once a rating already exists.
- Every number shown is snapshotted at send time — `ArticleRatingPrompt.contextSnapshotId` references the exact `ContextSnapshot` row this push created (its numbers are never rewritten), `ArticleRatingPrompt.matchedSource` keeps the rated article's own pool entry (stance, relevance, credibility…) because the snapshot's `sources` is removed once a newer one carries the pool (daatan#2434), plus a directly-captured `snapshotSimilarity` — so what a rater judged stays pinned even if the article is later re-extracted or the prediction moves again.
- Only `notifyNewsArticleMatched` carries rating buttons in v1; no other notification type does.
- **What happens to a vote:** nothing is auto-adjusted from a rating today — it's aggregated for human review. `getRatingFeedbackStats()` (`src/lib/services/ratingFeedbackStats.ts`) joins every `EvidencePoolArticleFeedback` row back to its frozen `ArticleRatingPrompt` snapshot and serves the rating distribution, per-rater breakdown, and a full drill-down list via `GET /api/admin/rating-feedback` (daatan#1312) to the admin dashboard's **Ratings** tab (`src/app/admin/RatingFeedbackTab.tsx`, `src/app/admin/ratings/`). This review loop is what caught a confirmed instance of the news-indexer funnel-confabulation matching bug (2026-08-08) — a low rating here is a real bug signal, not a cosmetic poll.
- The `[?]` button (daatan#1313) links to the public, no-auth explainer page `/help/rating-numbers` (`src/app/help/rating-numbers/page.tsx`) — same per-number and per-flag meanings as this section, aimed at channel members outside the team (e.g. Andrey) who see the message but not this doc.

Handled by the bot's webhook (`src/app/api/telegram/rollback/route.ts`, `callback_query` branch; see [below](#the-bots-webhook)). Unlike `/status`'s `TELEGRAM_ROLLBACK_CHAT_IDS` chat allowlist, rating taps are **not** gated. `TELEGRAM_ADMIN_MAP` (Telegram user id → `User.id`) survives as **optional enrichment only**: when the map knows a tapper's Telegram id, their rating row also links to that daatan `User` for later analysis; unknown tappers store with a null `raterUserId`.

### The bot's webhook

`POST /api/telegram/rollback` receives every update for @DaatanClawBot. The path keeps its old name
because Telegram is registered with it (`setWebhook`); a new path means registering again. It handles:

- the rating-button taps and reply notes above;
- `/status` — the versions running on prod and staging, only from chats in `TELEGRAM_ROLLBACK_CHAT_IDS`.

The `/rollback` and `/versions` commands were removed (daatan#2497): roll back with `rollback.yml`
([ROLLBACK.md](ROLLBACK.md)).

**The endpoint fails closed.** It only acts on requests carrying the matching
`x-telegram-bot-api-secret-token` header, so it is inert unless `TELEGRAM_WEBHOOK_SECRET` is set on
the app **and** Telegram is configured to send that secret. With the var unset, every request is
rejected: the secret is the only proof a request genuinely came from Telegram.

One-time setup:

1. Set `TELEGRAM_WEBHOOK_SECRET` to a random value in the app env (prod + staging).
2. Register the webhook so Telegram sends that secret with every update:
   ```bash
   curl -X POST "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" \
     -d "url=https://daatan.com/api/telegram/rollback" \
     -d "secret_token=<TELEGRAM_WEBHOOK_SECRET>"
   ```
3. For `/status`, list the allowed chat IDs in `TELEGRAM_ROLLBACK_CHAT_IDS`.

### Operational Alerts

| Event | Icon | Channel | Rate-limited | Triggered by |
|---|---|---|---|---|
| Oracul forecast unavailable | 🚨 | clean | 5 min (global) | `GET /api/cron/oracle-health` — nothing schedules this route, so it fires only on a manual call |
| Security event (403/401) | 🛡️ | clean | 5 min per `pathname:status` | `src/lib/api-middleware.ts` |
| Search provider health digest | ⚠️/🚨 | noisy / **clean when critical** | 5 min (global, one key) | `GET /api/cron/search-health` (hourly) + `GET /api/health/search` |
| Evidence pipeline health digest | ⚠️/🚨 | noisy / **clean when pipeline-wide** | **no cooldown** — dedup is the DB-persisted `evidence_health_alerts` table: one page per condition, re-armed only when that condition clears (an in-memory cooldown would re-page after every deploy, since these conditions last for days) | `GET /api/cron/evidence-health` (daily) → `checkEvidenceHealth()` in `src/lib/services/evidence-health.ts` — fires per source whose failure rate worsened ≥20pp against **its own** 28-day baseline, per source that went silent while the rest kept flowing, per ACTIVE forecast with no usable evidence, per ACTIVE forecast still holding usable rows read before its claim/rules edit (`predictions.text_changed_at`, daatan#2274; clears once remediate scope `text-edit` re-reads or excludes them), once for a pipeline-wide move in failed share or ingestion volume, once per AI-panel `402 Insufficient credits` burst (OpenRouter credit exhaustion = total panel outage, read from `panel_payment_failures`, daatan#1504 — page-worthy, so it routes the digest to the clean channel), and once when the TruthMachine batch loop's heartbeat goes stale — `batch_loop` on Oracul `/health` shows no finished cycle, no successful cycle, or unpushed commits for 12h (retro#556/#996, daatan#1979; stale = **clean** channel, heartbeat-unreadable = noisy; replaced the atlas-commit check, which fired on an idle loop after retro#959) |
| Server error | 🚨 | noisy | 5 min per `route:ErrorType` | `src/lib/api-middleware.ts` |
| User stuck on validation | 🧱 | noisy | Fires once when one user gets ≥3 validation failures (400 / ZodError) within 10 min, then stays quiet for that user for 10 min | `src/lib/api-middleware.ts` → `src/lib/services/stuck-user-alert.ts` (daatan#1787). Watches only `POST /api/forecasts` and `POST /api/forecasts/[id]/publish`. The message carries the user name and id, the routes hit, the first issue's path and message, and the count. Each 400 is user input and never triggers "Server error". The counters are in-memory, so a deploy or restart resets them, and each replica would count separately if the app is ever scaled out. |
| Dead link / 404 | 🔗 | noisy | 5 min per `pathname` | API routes on not-found |
| LLM chain failure | 🤖 | noisy | 5 min per provider-chain | `src/lib/llm/service.ts` — fires **only when the whole fallback chain fails**; a single provider failing that a fallback then rescues is logged, not paged |
| Oracul search unavailable | ⚠️ | noisy | 5 min (global) | `src/lib/services/oracleSearch.ts` |
| Market ⇄ Oracul divergence | 📊 | noisy | single-shot per crossing; hysteresis re-arms only once the gap falls to ≤15pt (not merely <20pt), and an atomic claim (`updateMany` gated on the alert column being null) prevents double-fires across overlapping cron runs | `GET /api/cron/external-market-sync` (hourly) → `checkMarketDivergence()` in `src/lib/services/external-markets.ts` — fires when a linked Polymarket/Kalshi market's implied probability and our published estimate (`Prediction.confidence`, falling back to the latest evidence anchor) differ by more than 20pt. Skipped for a closed market, whose price is its settled outcome (daatan#2366). daatan#2141: when the market resolves >3 days off the claim deadline it only bounds the claim from one side (ARRIVAL + later market / SURVIVAL + earlier market = upper bound; the reverse = lower bound), so only a gap on the contradicting side counts — for the alert and the re-arm alike; the message then names the bound |
| Linked market closed, forecast still open | 🏁 | noisy | once per market: fires on the sync that first sees the market closed, and an atomic claim (`updateMany` gated on `ExternalMarket.resolved = false`) prevents a double-fire across overlapping cron runs | `GET /api/cron/external-market-sync` (hourly) → `alertClosedWhileOpen()` in `src/lib/services/external-markets.ts` — one message per linked forecast still `ACTIVE` or `PENDING` when its market settles, naming the outcome and the claim side it points to (through `externalMarketInverted`). Until the forecast is resolved, anyone can commit on a known answer (daatan#2369). A hint, never an auto-resolve: the market's question or deadline can differ from the claim (daatan#2141). Not sent for markets already resolved before this alert existed, nor for a closed market an admin links deliberately (daatan#2366) |
| Evidence second-opinion digest | 🔎 | noisy | **no cooldown** — dedup is the DB-persisted `evidence_second_opinion_alerts` table, same re-arm-on-clear shape as the health digest | `GET /api/cron/evidence-second-opinion` (Mon/Thu) → `checkEvidenceSecondOpinion()` in `src/lib/services/evidence-second-opinion.ts` (daatan#1636) — detector 1 re-reads a Gate-0-in-window article that deviates ≥20pp from its forecast's published number with a stronger model and fires only when the cheap and expensive readings disagree with **each other** by ≥15pp (agreement, even against the published number, is left to the normal self-healing ingestion path); detector 2 (pure SQL, no model calls) fires when a newer article from the same source diverges ≥25pp from an older one on the same forecast. Also sends (with a `⚠️ No second opinion for N/M: <failureClass>×n` line) when second opinions failed, even with no findings — abstains don't count (daatan#1798). Files no GitHub issues — a human triages via `/audit` or manually |
| Translation failed | 🌐 | noisy | 5 min per language | `src/lib/services/translation.ts` → `notifyTranslationFailed()` |
| Translation may change the meaning | 🌐 | noisy | 5 min per forecast | `src/lib/services/translation.ts` → `reportTranslationVerification()` → `notifyTranslationMismatch()` (daatan#2473) — a non-English forecast was saved, but the meaning check still finds a difference between the author's original and the English canonical after the searching retry. Lists each difference (original → English: why) and links the forecast. An italic line says when the retry's own re-check failed (the differences listed are then the first translation's) or when the retry was skipped for lack of time. An admin decides whether to fix the English; see [TRANSLATIONS.md](TRANSLATIONS.md) |

### Requote / temporal-clock alerts

All sent from `src/lib/services/temporal-clock.ts`, driven by `GET /api/cron/requote` (`requote.yml`, daily 05:31 UTC). Dedup is per forecast via `Prediction` alert-timestamp columns (`deadlinePassedAlertAt`, `deadlineHeadsUpAlertAt`, `teffProvisionalAlertAt`, `divergenceAlertAt`, `settledDriftAlertAt`, `unlatchedPinAlertAt`), not the in-memory cooldown; the last two are cleared (re-armed) when the condition clears.

| Event | Icon | Channel | Function | When |
|---|---|---|---|---|
| Deadline passed quietly | ⏰ | clean | `notifyDeadlinePassedQuietly()` | the literal claim deadline passed with no settlement detected — suggests resolving YES/NO by claim direction; single-shot |
| Deadline approaching | 🗓 | clean | `notifyDeadlineApproaching()` | ≥90% of `publishedAt → claimDeadline` elapsed on an ACTIVE, unresolved forecast that is not latched and not in Awaiting Resolution (daatan#1854); skips intervals under 3 days; single-shot, re-arms only if the deadline is moved later |
| Stuck PENDING past deadline | 🚨 | clean | `notifyPendingPastDeadline()` | a `PENDING` forecast is past its deadline with no automated path to resolution (#1185); single-shot |
| Settled forecast has drifted from its pin | ⚖️ | clean | `notifySettledDrift()` | a latched forecast's published number has walked away from its settlement pin (daatan#1490) |
| Settlement asserted without a latch | ⚠️ | clean | `notifyUnlatchedPin()` | evidence asserts settlement but the latch is not set (daatan#1498); re-armed when the evidence stops asserting it |
| Provisional impossibility | 🕰 | noisy | `notifyProvisionalImpossibility()` | the glide reached its `tau_lead`-adjusted horizon before the literal deadline — a lower-key note, not a resolve-now alert |
| Deadline disagreement | ⚠️ | noisy | `notifyDeadlineDivergence()` | classifier `claimDeadline` and `resolveByDatetime` disagree beyond tolerance; glides toward the later date, hard pin suppressed |
| Requote summary | 🕐 | noisy | `notifyRequoteSummary()` | daily fleet digest (glided / pinned / max Δ / divergences / unlatched pins, and forecasts not recomputed today: Oracul unavailable / out of time / errors) — only when something moved or was not recomputed |

> **EC2 alarms are not sent by this module.** Disk/CPU/memory (`check-disk-space.sh`, `check-system-health.sh`) and backup-verification (`verify-backup.sh`) alerts are curled to Telegram **directly from shell scripts on the production host** (systemd timers on the GCE VM; SSM on the AWS box) — see the [Watchdog](#disk--cpu--memory-checks-ec2) and [Daily summary](#daily-summary-heartbeatyml--daily-0900-utc) sections. The matching app exports (`notifyDiskSpaceLow`, `notifyMemoryPressure`, `notifyHighLoad`, `notifyBackupVerificationFailed`, plus back-compat `notifyAllSearchProvidersFailed` / `notifyOraculForecastRecovered`) are routed to **clean** in code but currently have no app caller. The shell scripts now post to `${TELEGRAM_CLEAN_CHAT_ID:-$TELEGRAM_CHAT_ID}`, so on prod (where `TELEGRAM_CLEAN_CHAT_ID` is set) the live EC2 alarms land on the **clean** channel and fall back to noisy elsewhere.

### Channel routing

`sendChannelNotification(message, channel)` (in `src/lib/services/telegram.ts`) resolves the destination:

```
if channel == 'clean' AND APP_ENV == 'production' AND TELEGRAM_CLEAN_CHAT_ID set
    → TELEGRAM_CLEAN_CHAT_ID   (clean)
else
    → TELEGRAM_CHAT_ID         (noisy)
```

So staging/next **never** post to the clean channel, and an un-provisioned `TELEGRAM_CLEAN_CHAT_ID` degrades safely to noisy. The search-health digest is the one dynamic case: it routes to **clean** only when critical (no usable providers), otherwise noisy.

**Search health is grouped:** instead of one "credits low" message per provider, `notifySearchHealthDigest()` emits a **single** message per check listing every exhausted/low provider (`🚨 All search providers failed` header when none are usable, `⚠️ Search provider health` otherwise). This replaced the previous per-provider fan-out (`notifySearchCreditsLow` / `notifyAllSearchProvidersFailed`, still exported for back-compat but no longer called by the crons).

**Evidence health is grouped and delta-based:** `notifyEvidenceHealthDigest()` emits a **single** message per daily check listing only what *newly* broke, headed with the failed share for both windows (`32% over 7d (1,941 rows) vs 51% baseline (28d)`) so no number is ever read out of context. It routes to **clean** only when the move is pipeline-wide (overall failed share or ingestion volume), matching the search-health split. Alerting is on the **delta**, never on the absolute rate: 47.2% of pool rows are `FAILED` by design — a wide net is supposed to discard a lot, so only a change in how much it discards is a signal.

**Rate limiting:** Error notifications use a 5-minute in-memory cooldown. Cooldown resets on process restart.

**Dev suppression:** All application notifications are suppressed when `APP_ENV=development`.

---

## Configuration

| Secret | Description |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Bot token from BotFather (format: `123456:ABC-...`) |
| `TELEGRAM_CHAT_ID` | **Noisy** channel/group ID (negative number for groups) — receives everything except prod clean events |
| `TELEGRAM_CLEAN_CHAT_ID` | **Clean** channel ID — **production only**, optional. High-signal events/alarms. Falls back to `TELEGRAM_CHAT_ID` when unset. The bot must be an admin of this channel. |
| `BOT_RUNNER_SECRET` | Sent as the `x-cron-secret` header by `heartbeat.yml` (and the other `/api/cron/*` workflows) and validated against the app's `BOT_RUNNER_SECRET`. There is no separate `CRON_SECRET`. |
| `TELEGRAM_ADMIN_MAP` | JSON map of Telegram user id → `User.id` (`{"123456":"cuid1","789012":"cuid2"}`) — **optional enrichment, not a gate**, for the [manual number-rating feedback](#manual-number-rating-feedback-daatan1223) buttons: a mapped tapper's rating row also links to their daatan `User`; anyone can vote either way. Safe to leave unset. Raw `process.env`, not `src/env.ts`'s validated schema — mirrors `TELEGRAM_ROLLBACK_CHAT_IDS`'s existing pattern for this same route. |

`TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` are stored in both GitHub Actions secrets (for CI/CD alerts) and the `daatan-env-<env>` bundles (for runtime app alerts; Google Secret Manager since the move to the GCE VMs). The server reads them from `.env` at runtime. `TELEGRAM_CLEAN_CHAT_ID` is added to `daatan-env-prod` only — staging is single-channel by design. The AWS Secrets Manager copy of `daatan-env-prod` still feeds the `infra/telegram-alerts` Lambda (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CLEAN_CHAT_ID`), so a change to either goes into both copies (`docs/SECRETS.md`).

> Replaces the former `TELEGRAM_NEWS_CHAT_ID` (a dedicated channel for news-indexer matches). News matches now route through the shared noisy channel.
