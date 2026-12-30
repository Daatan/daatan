# Daatan API Reference

All endpoints are prefixed with `/api`. Unless noted, protected endpoints require a valid NextAuth session cookie.

## Auth conventions

| Pattern | Meaning |
|---------|---------|
| Public | No auth required |
| Auth | Any authenticated user |
| Admin | `role = ADMIN` |
| Admin / Approver | `role = ADMIN` or `role = APPROVER` |
| Admin / Resolver | `role = ADMIN` or `role = RESOLVER` |
| Bot secret | `X-Bot-Runner-Secret` header = `BOT_RUNNER_SECRET` env |
| Cron secret | `x-cron-secret` header = `BOT_RUNNER_SECRET` env (all `/api/cron/*` routes; some admin routes accept it as an alternative to an ADMIN session) |
| News-indexer secret | `x-news-indexer-secret` header = `NEWS_INDEXER_SECRET` env |

---

## Site-wide daily AI budgets

Each route that lets a visitor or any signed-up user start AI work (an LLM call, an embedding, Oracul, web search) also takes one unit from a daily budget (`src/lib/llm-budget.ts`). The hourly limits below slow one caller; the budget stops many accounts or addresses spending together. A family has two counts per 24 hours:

- **Site:** one count for everyone. When it is used up, the family's routes answer `429` with `Retry-After` until the window ends, and one Telegram alert goes to the clean channel.
- **Per caller:** what one account (or one IP address, on public routes) may take of it, checked first. It takes 10 or more callers at their full share to use up the site count, so one caller can't switch a feature off for everyone.

| Family | Site | Per caller | Routes |
|---|---|---|---|
| `forecast-draft` | 1000 | 100 per account | `POST /api/forecasts/express/generate`, `…/express/guess`, `…/express/definedness` (`kind: recheck` only), `/api/forecasts/suggest-market`, `/api/ai/extract`, `/api/ai/suggest-tags` |
| `forecast-create` | 300 | 20 per account | `POST /api/forecasts` |
| `comment` | 1000 | 50 per account | `POST /api/comments` |
| `context` | 100 | 10 per account | `POST /api/forecasts/[id]/context` |
| `translate` | 5000 | 200 per IP | `POST /api/forecasts/[id]/translate`, `POST /api/comments/[id]/translate` (cache misses only) |
| `similar` | 10000 | 300 per IP | `GET /api/forecasts/similar` (only when a text is embedded) |

- **Staff** (`ADMIN`, `APPROVER`, `RESOLVER`) count towards the site total but are never refused.
- **Order:** a unit is taken after the route's own limit and input checks, so a refused or invalid request costs nothing.
- **Where the counts live:** in the app process. Production runs one; a deploy or restart starts the counts again, and a second process would double every limit.
- **Not budgeted:**
  - cron, webhook, admin and resolver-only routes (`/api/forecasts/[id]/research`);
  - the one-off AI estimate a new commitment can start, when its forecast has no estimate yet.

---

## Forecasts

### `GET /api/forecasts`
List predictions. Public; optional session for user-context fields. Every listing follows the forecast visibility rule (`src/lib/forecast-visibility.ts`): a private, `DRAFT` or `PENDING_APPROVAL` forecast is listed only for its author, an admin or an approver.

**Query params**

| Param | Type | Default | Notes |
|-------|------|---------|-------|
| `status` | enum | — | `DRAFT`, `ACTIVE`, `PENDING`, `PENDING_APPROVAL`, `RESOLVED_*`, `VOID`, `UNRESOLVABLE`. `PENDING` ("Awaiting Resolution") also matches still-`ACTIVE` forecasts where `awaitingAiResolution` is true (organic AI estimate >=90% or <=10%; a settlement pin instead needs >=2 settling votes in its snapshot — see `context.ts`, daatan#1248; a latched (`settled`) forecast stays in until it is resolved, its latch cleared, or it is dismissed) — status itself doesn't change, so staking stays open until the real deadline |
| `authorId` | cuid | — | Filter by author. Another user's `DRAFT`/`PENDING_APPROVAL` forecasts are left out unless you are an admin (daatan#2301) |
| `tags` | string | — | Comma-separated tag names; a forecast matches if it has any of them. Matched by slug, so case and spacing don't matter (`Politics` finds a tag stored as `politics`, daatan#2330) |
| `q` | string | — | Free-text search over `claimText`, its translations (`prediction_translations`, `fieldName='claimText'` — so a Hebrew/Russian/Esperanto query finds forecasts whose canonical claim is English, daatan#1804) and tag names — substring match plus `pg_trgm` similarity (threshold 0.3) for typo tolerance, e.g. "Netanyau" matches "Netanyahu" (daatan#1169). With no explicit `sortBy`, results are ordered by relevance (whole word in the claim > in a translation > tag > word prefix > substring > trigram; newest first within a tier), and a query of ≤3 characters keeps only whole-word and tag matches, so `AI` no longer returns every claim containing "ai" (daatan#1878) |
| `page` | number | 1 | |
| `limit` | number | 20 | max 100 |
| `sortBy` | enum | `newest` (relevance when `q` is set) | `newest`, `deadline`, `cu`, `updated` |
| `sortOrder` | enum | `desc` | `asc`, `desc` |
| `resolvedOnly` | bool | false | |
| `closingSoon` | bool | false | With `status=ACTIVE`: due within 7 days, or the 6 nearest matching the other filters if fewer are (plus any due the same UTC day as the 6th) |

**Response** `{ predictions: [...], pagination: { page, limit, total, totalPages } }`

---

### `POST /api/forecasts` — Auth
Create a new prediction (status = DRAFT).

**Body** — `createPredictionSchema` (`src/lib/validations/prediction.ts`)

`tags` is normalised before validation (`normalizeForecastTags`, `src/lib/forecast-tags.ts`). Entries are trimmed. Empty, non-string and over-50-character entries are dropped, duplicates (by slug) are removed, and the list is cut to `MAX_FORECAST_TAGS` (5). A body with too many tags is therefore accepted with the first 5 kept instead of failing with `400` (daatan#1787).

**Dates must agree (daatan#1404, daatan#2734).** `400` when the claim names an explicit deadline that is not the day of `resolveByDatetime`, or when the resolution rules name only deadlines more than 72 h away from it (`findTextDateConflict`, `src/lib/utils/text-date-conflict.ts`). A text in another language is checked in its English version. The same check answers `400` on `PATCH /api/forecasts/[id]` and on publish, and `409` on approve and on `PATCH /api/admin/forecasts/[id]` that makes a draft `ACTIVE`. An edit that touches none of claim, rules and date is not checked.

**Response** `201` — created prediction with author, newsAnchor, options

**`asDaatan: true` (admin only, daatan#2301)** — publish under the Daatan account (`username: daatan`, created on first use by `getOrCreateDaatanUser()`, `src/lib/services/daatan-author.ts`). Daatan becomes `authorId`; the caller is recorded in `prediction_creators`, which no public read selects. `403` for a non-admin. `POST /api/forecasts/[id]/publish` lets any admin publish such a draft, and the author notifications (`NEW_COMMITMENT`, `COMMENT_ON_FORECAST`) go to the recorded creator instead of the Daatan account. The forecast page shows admins a "Created by" line. The username `daatan` is reserved: signup skips it and the profile form refuses it (`isReservedUsername`, `src/lib/daatan-account.ts`), and the account is left off the leaderboards.

**Side effect (daatan#1747):** `createForecast()` schedules a fire-and-forget born-true check (`scheduleBornTrueCheck()`, `src/lib/services/bornTrueCheck.ts`) after persisting — off this response path, so it never adds latency here. It re-runs the same research leg `POST /api/forecasts/[id]/research` uses (see below) and, when the verdict comes back decisive (`correct`/`wrong`) this soon after creation, posts a Telegram review row rather than blocking or mutating the forecast — see `docs/TELEGRAM_NOTIFICATIONS.md`.

---

### `GET /api/forecasts/[id]`
Get single forecast by id or slug. Public; returns `userCommitment` if authenticated. A private, `DRAFT` or `PENDING_APPROVAL` forecast is a 404, the same as an unknown id, unless the caller is its author, an admin or an approver (`isForecastViewableByVisitor`, `src/lib/forecast-visibility.ts`). The forecast pages apply the same rule; their metadata and OG image for such a forecast are the site's generic ones, the same as for an unknown id.

---

### `PATCH /api/forecasts/[id]` — Auth
Update forecast (author or admin). Core fields editable only on DRAFT; `isPublic` editable on any status.

Moving the `resolveByDatetime` of a `PENDING` forecast whose deadline had ended to a deadline that has not ended yet puts it back to `ACTIVE` (daatan#2262; a forecast an admin closed for stakes before its deadline stays closed through edits, daatan#2534): staking reopens and it leaves Awaiting Resolution. This is the same rule the unresolve route uses. A retro simulation stays as it is.

**Body** — `patchPredictionSchema` (claimText, detailsText, resolutionRules, resolveByDatetime, isPublic, options)

For a non-English forecast (`originalLanguage` set, not `en`) the text fields hold the author's original-language text, as the edit form shows it (daatan#2473). A field equal to the stored English or to the author's current original is not an edit, so a save that changes no text translates nothing and keeps every translation. Each changed field is handled alone: original-script text is translated to English (the claim goes along as context) and its original row re-seeded; Latin text is stored as the English and the field's original row dropped. A field missing from the body is never cleared. Only the changed fields' translation rows are dropped. `503` when the translation is unavailable.

---

### `DELETE /api/forecasts/[id]` — Auth
Delete forecast. Only DRAFT status allowed (admin can delete any).

---

### `POST /api/forecasts/[id]/publish` — Auth
Transition DRAFT → ACTIVE. Author only. `400` when the dates disagree (see `POST /api/forecasts`).

---

### `POST /api/forecasts/[id]/resolve` — Admin / Resolver
Resolve a prediction. Processes all commitments, distributes rewards, updates balances in one transaction.

**Body**

```json
{
  "outcome": "correct" | "wrong" | "void" | "unresolvable",
  "evidenceLinks": ["https://..."],
  "resolutionNote": "string",
  "correctOptionId": "cuid",  // required for MULTIPLE_CHOICE
  "resolutionOverrodePin": true,         // required when the outcome contradicts the Oracul pin / extreme confidence (daatan#1234)
  "earlyResolutionAcknowledged": true    // required for "wrong"/"unresolvable" before the deadline (daatan#2076)
  "outcomeTime":                            // required for "correct"/"wrong" on a BINARY forecast (daatan#2739), one of:
    { "kind": "event", "at": "2026-12-10T20:13:21Z", "url": "https://..." }  // first public report; explicit offset, not in the future
    // { "kind": "deadline" }               // known only because the deadline passed; it must have passed
    // { "kind": "unknown" }                // cannot be established: no source gets credit
}
```

**400** when a required acknowledgment is missing. The pre-deadline gate uses `claimDeadline`, falling back to `resolveByDatetime` (`detectEarlyResolution`, `src/lib/utils/early-resolution.ts`). `correct` and `void` are never gated.

`outcomeTime` is saved as a `prediction_outcome_cutoffs` row in the same transaction (`event`/`deadline` → `approved`, `unknown` → `insufficient`), so the credibility push that follows already uses it. A later correction goes through `POST /api/admin/forecasts/[id]/outcome-cutoff`.

**Response** — the updated `Prediction` row, plus `timings` (daatan#1139): how long the transaction's two phases took — `scoringMs` (per-commitment Brier/RS/Glicko-2) and `updatingMs` (ELO + per-tag rating write-back). `ResolutionForm.tsx`'s "Scoring commitments…" / "Updating ratings…" step labels use these to self-calibrate their client-side timer (`@/lib/forecast-timing`, same EWMA pattern as forecast creation), the same way `POST /api/forecasts/[id]/research`'s `timings` already calibrates its own step labels.

```jsonc
{
  "id": "cuid", "status": "RESOLVED_CORRECT", /* ...rest of the Prediction row... */
  "timings": { "scoringMs": 340, "updatingMs": 120 }
}
```

---

### `POST /api/forecasts/[id]/approve` — Admin / Approver
Approve a bot `PENDING_APPROVAL` forecast → ACTIVE. Stakes on behalf of the bot.

A **retro simulation** (a `retro_simulations` row exists, daatan#2217) is not published: approval resolves it straight to its recorded outcome (`RESOLVED_CORRECT`/`RESOLVED_WRONG`), keeps `isPublic=false`, and creates no stake, Telegram post or IndexNow ping. Returns `{ id, slug, status }`. For one, these return 409: `PATCH /api/admin/forecasts/[id]` to `ACTIVE`/`PENDING`, `POST /api/admin/forecasts/[id]/unresolve`, `PATCH /api/forecasts/[id]` with `isPublic: true`, and `POST /api/admin/forecasts/[id]/outcome-cutoff`.

---

### `POST /api/forecasts/[id]/reject` — Admin / Approver
Reject a bot `PENDING_APPROVAL` forecast → VOID. Creates `BotRejectedTopic`.

**Body**

```json
{
  "keywords": ["string"],   // optional, max 20
  "description": "string"   // optional, max 500
}
```

---

### `POST /api/forecasts/[id]/commit` — Auth
Create or update a commitment on a forecast. A forecast the caller may not view (same rule as `GET /api/forecasts/[id]`) is a 404, the same as an unknown id. Its author, an admin or an approver gets the usual answers: only the author may stake on a `PENDING_APPROVAL` forecast (403 for anyone else who can view it), and only `ACTIVE` or `PENDING_APPROVAL` forecasts take commitments (400).

**Body**

```json
{
  "confidence": -100,      // BINARY: -100 (certain NO) to +100 (certain YES); sign determines direction
  "confidence": 75,        // MULTIPLE_CHOICE: 1–100 certainty level
  "optionId": "cuid"       // required for MULTIPLE_CHOICE
}
```

`binaryChoice` is derived server-side from the sign of `confidence` (positive = YES).

---

### `PATCH /api/forecasts/[id]/commit` — Auth
Update the current user's existing commitment. **Body** — `updateCommitmentSchema` (`src/lib/validations/prediction.ts`).

### `DELETE /api/forecasts/[id]/commit` — Auth
Remove the current user's commitment (only while the forecast is not locked).

---

### `GET /api/forecasts/[id]/context`
Return the public context timeline for a forecast (list of dated context snapshots with source articles and the AI probability estimate at that time). Public — no auth required. Same visibility as `GET /api/forecasts/[id]`.

**Response** — `{ currentContext, contextUpdatedAt, snapshots: ContextSnapshot[] }`, each snapshot shaped as:

```jsonc
{
  "id": "cuid",
  "predictionId": "cuid",
  "summary": "string",
  "sources": [{ "title": "...", "url": "...", "source": "...", "publishedDate": "..." }],
  "externalProbability": 64,                          // 0–100, or null
  "externalReasoning": "TruthMachine Oracle (...)",   // or null
  "origin": "analyze",                                // which path wrote it: creation | analyze | news-indexer | backfill | clock; null on pre-funnel rows
  "articlesUsed": 3,                                  // Oracul evidence volume, or null (legacy / LLM fallback / clock)
  "oracleSnapshot": {                                 // null when LLM-fallback path was used
    "mean": 64,                                       // 0–100 percent, all rows (historical stance-scale rows normalized 2026-07-08 — see docs/DATABASE.md)
    "std": 6,                                         // 0–100 percent spread
    "ciLow": 52,                                      // 0–100, pre-scaled 95% CI
    "ciHigh": 76,
    "articlesUsed": 3,
    "sources": [
      {
        "sourceId": "reuters",
        "sourceName": "Reuters",
        "url": "https://reuters.com/...",
        "stance": 0.7,                                // [-1, 1], sign = YES/NO lean
        "certainty": 0.85,                            // [0, 1]
        "credibilityWeight": 0.95,                    // leaderboard weight, ~1.0 = neutral
        "claims": ["..."]
      }
    ]
  },
  "createdAt": "ISO-8601"
}
```

Snapshots are newest first. The response is a slim projection of the stored row (daatan#2152; `src/lib/slim-context-snapshots.ts`):
- `oracleSnapshot.sources` is populated **only on the newest snapshot**, and only with the fields shown above (plus `settled`). Older snapshots return `sources: []`; their `mean`/`std`/`ciLow`/`ciHigh`/`articlesUsed`/`settled` stay.
- The per-claim shadow layer stored on each Oracul source (`claimsDetail`, `eventActors`, model/prompt provenance, …) and the `sourcesSummary` mirror are never returned. Before the trim the Knesset Speaker forecast's timeline was 7.4 MB; it is now ~96 KB.
- Beyond the 25 newest snapshots, rows already come back without `sources`/`oracleSnapshot` (`CONTEXT_TIMELINE_HEAVY_LIMIT`).

---

### `GET /api/forecasts/[id]/estimate-series`
The forecast's estimate over time — numbers only, oldest first (daatan#2162; Oracul 1.5 Phase 2 item 2.2, umbrella #1644). `[id]` is the forecast id or slug. Same visibility as `GET /api/forecasts/[id]`: a private, `DRAFT` or `PENDING_APPROVAL` forecast is a 404 unless the caller is its author, an admin or an approver.

Only `kind = 'evidence'` snapshots are returned — clock-tick rows (and any future kind) are excluded. Only scalar columns are read; the `oracleSnapshot`/`sources` blobs are never loaded, so the cost does not grow with source volume.

**Response** — `{ predictionId, points: EstimateSeriesPoint[] }`:

```jsonc
{
  "id": "cuid",
  "createdAt": "ISO-8601",
  "probability": 64,          // published estimate, 0–100; null on abstention / legacy row
  "oracleMean": 61,           // Oracul pool mean, 0–100; null when the LLM fallback wrote the row
  "insufficientData": false,
  "materialChange": true,
  "origin": "news-indexer",   // creation | analyze | news-indexer | backfill; null on pre-funnel rows
  "engine": "v1",             // 'v1' | 'v2' (retro engine), or null
  "schemaVersion": "1.3",     // or null
  "articlesUsed": 12,         // or null
  "evidenceAt": "ISO-8601"    // or null
}
```

---

### `GET /api/forecasts/[id]/article-dots`
One dot per article in the Oracul's current pool for a forecast, for the expanded "Probability over time" chart (daatan#2300). `[id]` is the forecast id or slug. The forecast page fetches it only when a reader opens that view. Same visibility as the forecast page (`isForecastViewableByVisitor`): a private, `DRAFT` or `PENDING_APPROVAL` forecast is a 404 unless the caller is its author, an admin or an approver, and the snapshot query never runs for anyone else.

One query (`getArticleDotRows` in `src/lib/services/context.ts`) reads two cheap things, never every snapshot's pool (that cost 52.5 s and 1.2M rows on the biggest prod forecast):

- **The readings** are the latest non-clock snapshot's `oracleSnapshot.sources[]` — the pool the sources panel shows. Only voting entries (a numeric `stance`) count; an article that has left the pool gets no dot.
- **The first-seen time** of each URL is the earliest evidence snapshot that lists it, read off the `sources_delta` chain (each URL's first appearance is an `upsert`); a snapshot whose delta is missing or not based on its predecessor is read from its own `sources_summary`.
- At most `MAX_ARTICLE_DOTS` (10,000) rows, the most certain first; `poolSize` is the count before that cap. It is a safety limit: the chart is meant to show every article (daatan#2453). Headless Chrome on a desktop, 2026-12-16, opens the view with 2,943 dots in 0.4 s and with 10,000 in 1.1 s; with the CPU slowed 4× in 1.2 s and 2.9 s.

Prod, 2026-11-24, `EXPLAIN ANALYZE` on the three forecasts with the most snapshots: 128–174 ms, 1,282–1,646 rows.

The app then dedupes by `canonicalKey`, so `www.` and tracking-param variants in the pool count as one (`buildArticleDots` in `src/lib/article-dots.ts`):

- `firstSeenAt` is the earliest first sighting of any of the article's URLs.
- `probYes`, `certainty` and `side` come from its current reading (the later pool entry when two URLs merge).
- `side` uses the sources panel's thresholds (`getSide` in `src/lib/source-vote.ts`).

**Response** — `{ predictionId, dots: ArticleDot[], poolSize, truncated }`, dots oldest first. `truncated` is `poolSize > ` the rows returned; the view then says how many it shows of how many.

```jsonc
{
  "url": "https://…",
  "title": "Headline",              // last non-null title, or null
  "outlet": "Reuters",              // the Oracul's sourceName, or null (the UI falls back to the host)
  "outletPath": "/sources/Reuters", // sourcePagePath(outletName, url), or null
  "firstSeenAt": "ISO-8601",        // x
  "probYes": 0.65,                  // y: (1 + stance) / 2, 0–1, the same number as the sources badge
  "certainty": 0.8,                 // dot size, 0–1, or null
  "side": "yes"                     // 'yes' | 'no' | 'neutral'
}
```

---

### `GET /api/forecasts/[id]/outlet-articles?outlet=<host>`
Every article of one outlet in the forecast page's sources panel, for "Show all" in its card (daatan#2453). The page itself carries at most 10 per outlet. `[id]` is the forecast id or slug, `outlet` the host without `www.` (`ynet.co.il`), or `t.me/<channel>` for a Telegram channel (daatan#2581); without it the answer is a 400. Same visibility as the forecast page: a forecast the caller can't see is a 404, and its articles are not read.

**Response** — `{ articles: PanelSource[] }` (`src/lib/panel-sources.ts`), the most decisive first, voting articles only. An unknown outlet gives an empty list.

---

### `POST /api/forecasts/[id]/context` — Auth
Refresh the AI context for a forecast: fetches web articles for the claim, asks an LLM to summarise them, computes an "AI %" probability, and appends a new snapshot to the context timeline. Author-only and rate-limited to once per 24h per forecast. Same visibility as `GET /api/forecasts/[id]`.

Allowed for the forecasts the automatic evidence path takes (`acceptsEvidence`, `src/lib/services/evidence-eligibility.ts`): `ACTIVE`, and `PENDING` until 60 days past `resolveByDatetime`, so a forecast closed for stakes and awaiting resolution can still be updated (daatan#2534). Anything else is a `400`.

**Article search** goes through the Oracul `POST /search` with the last `CONTEXT_SEARCH_WINDOW_DAYS` (2) days as `date_from` (daatan#1754) and `min_results = CONTEXT_SEARCH_MIN_RESULTS` (= the 15-article budget, daatan#1757): when the Oracul's news-indexer alone serves fewer hits than that, it tops the set up from the paid providers (dedup by URL) so the update also sees sources the index does not hold. If that pass returns fewer than `CONTEXT_SEARCH_WIDEN_BELOW` (3) hits, one more search runs over the last `CONTEXT_SEARCH_WIDE_WINDOW_DAYS` (30) days and its new URLs are appended after the narrow-window ones (daatan#2210), so rarely covered topics (a monthly index) don't come back empty; a failed wide search keeps the narrow hits, and the 503 fires only when both are empty. All four constants live in `src/app/api/forecasts/[id]/context/route.ts`.

**Probability source (tried in order):**

1. **TruthMachine Oracle API** (`POST ${ORACLE_URL}/forecast`) — calibrated multi-source estimate. Used when `ORACLE_URL` and `ORACLE_API_KEY` are set and the Oracle returns a non-placeholder response with at least one usable article. See [docs/LLM_ARCHITECTURE.md](./LLM_ARCHITECTURE.md#oracul-api-integration). When this path is taken, the full Oracle payload (mean, std, 95% CI, per-source stance/certainty/credibility) is persisted on the snapshot in the `oracleSnapshot` field and surfaced in the UI.
2. **LLM `guessChances`** (Gemini → Oracle → OpenRouter → Ollama fallback) — used when the forecast Oracle path is unconfigured, times out, returns `placeholder: true`, or the API version is incompatible, **and only for the forecast's first estimate** (daatan#2151). If the forecast already has an estimate (`Prediction.confidence`, or an evidence snapshot with a number — re-read after the Oracul wait), the run stores no number, the same as the 23 s timeout: the snapshot keeps the summary and the published estimate stands (`context.ai_estimate path=kept_existing`). Snapshots from the guess path have `oracleSnapshot = null`.

The chosen source is recorded in `externalReasoning` on the snapshot (`"TruthMachine Oracle (calibrated multi-source estimate)"` vs the LLM-generated justification).

**Response** — an SSE stream. A `summary` event carries `{ newContext, contextUpdatedAt }`; the final `done` event carries `{ success, snapshot, timeline, timings }`, where `snapshot` and each `timeline` entry use the same slim `ContextSnapshot` shape documented under `GET /api/forecasts/[id]/context` above (including the optional `oracleSnapshot` field; `snapshot` is the newest row, so it keeps its `oracleSnapshot.sources`).

---

### `POST /api/forecasts/[id]/outcome-time` — Admin / Resolver
Suggest when a BINARY forecast's outcome became known, to prefill the resolve form (daatan#2739). **Body** `{ "outcome": "correct" | "wrong" }`. The model picks an article from the forecast's evidence pool, or says the deadline passed; the returned time is that article's own publication date or the deadline, never one the model wrote. Returns `{ suggestion }`: `{ kind: "event", at, url, title, source, event, dateOnly }`, `{ kind: "deadline", at, event }`, or `null`. Nothing is saved. Within a day of the hand-recorded time on 16 of 30 forecasts, so a human has to confirm it. 30 calls per hour per user; `400` for a non-binary forecast, `404` when AI features are off.

---

### `POST /api/forecasts/[id]/research` — Auth
AI-assisted resolution research for resolvers. Searches for recent articles about the forecast claim (Oracul → 3-way parallel local fallback; the window extends 3 days past the deadline to catch post-event confirmation coverage), always adds LLM-generated targeted queries on top — raw-claim searches tend to surface roundups whose snippets omit the specific entity (daatan#1467) — then asks an LLM to suggest a resolution outcome and evidence links. The verdict prompt also gets up to 12 rows of the forecast's evidence pool: settlement assertions first, then the most recently added, each with the claim the extractor read in that article (daatan#2180). Rate-limited to 10 calls per hour per user. Requires `RESOLVER` or `ADMIN` role.

**Response**

```jsonc
{
  "outcome": "correct",          // "correct" | "wrong" | "void" | "unresolvable"
  "reasoning": "string",         // LLM explanation for the suggested outcome
  "evidenceLinks": ["https://..."],  // URLs found that support the resolution
  "correctOptionId": "opt_cuid", // only set for MULTIPLE_CHOICE predictions
  "premature": true,             // daatan#2076: deadline not passed, claim neither confirmed nor impossible yet; outcome is then forced to "unresolvable" and the form shows a "too early" banner instead of prefilling
  "conditions": [                // daatan#2180: each condition the rules require; [] when the answering provider skipped it
    { "condition": "string", "status": "met", "evidence": "string" }  // status: "met" | "failed" | "unconfirmed"; evidence optional
  ],
  "unconfirmedConditions": true, // daatan#2180: the model said "correct" for a BINARY forecast with a condition not "met"; outcome is then forced to "unresolvable", and the form shows the conditions instead of prefilling
  "settlementConflict": true,    // daatan#2180: the pool rows sent to the model include settlement assertions on both sides; the form shows the verdict as advice instead of prefilling
  "timings": { "searchMs": 8200, "llmMs": 9400, "totalMs": 17600 }
}
```

---

### `GET /api/forecasts/similar`
Find forecasts similar to a given forecast (by ID) or query text, using pgvector cosine similarity on Gemini `gemini-embedding-2` embeddings. Public — no auth required. Rate-limited to 120 requests/hour per IP, plus the `similar` daily budget (see "Site-wide daily AI budgets"); both callers show no list on a `429`. Returns results from `ACTIVE` and `PENDING_APPROVAL` forecasts only, filtered to cosine similarity ≥ 0.85 (`RELATED_MIN_SCORE`; ≥ 0.87 with `purpose=duplicate`). Results follow the same visibility rule as `GET /api/forecasts/[id]`, so a private or `PENDING_APPROVAL` forecast appears only for its author, an admin or an approver; with `id`, a forecast the caller may not view returns `{ similar: [] }`.

**Query params**

| Param | Required | Description |
|-------|----------|-------------|
| `id` | one of `id`/`q` | Forecast ID to find similar forecasts for (claimText + tags fetched automatically) |
| `q` | one of `id`/`q` | Free-text query to embed (max 200 chars) |
| `tags` | no | Comma-separated tag names used to boost results with shared tags (max 10, 50 chars each) |
| `limit` | no | Max results to return (default `3`, max `10`) |
| `language` | no | Supported non-English locale (`he`/`ru`/`eo`): overlays cached claimText translations. Each entry gains `translated: boolean`; a cache miss keeps the English claim (clients can fill it via `POST /api/forecasts/[id]/translate`). Never triggers new translations. |

**Response** — `{ similar: SimilarForecast[] }`, each entry shaped as:

```jsonc
{
  "id": "cuid",
  "slug": "bitcoin-will-reach-100k-by-2026",
  "claimText": "Bitcoin will reach $100k by end of 2026",
  "status": "ACTIVE",
  "resolveByDatetime": "2026-12-31T00:00:00Z",
  "author": { "name": "Alice", "username": "alice" },
  "score": 0.91    // cosine similarity, 0–1
}
```

Returns `{ similar: [] }` when no embedding is available (neither the Vertex service account, `GOOGLE_VERTEX_*`, nor the self-host `GEMINI_API_KEY` fallback is configured, or the embedding call failed) or no results pass the similarity threshold.

---

### `POST /api/forecasts/suggest-market` — Auth
Called by the create wizard after the claim step, and by the Express review screen once a draft is generated (unless the input already linked a market), to offer linking a "same question" external market (daatan#2069). **Body** `{ claimText, deadline? }` — `deadline` is an optional ISO 8601 datetime the wizard sends only once the resolution date is known (prefilled express / AI-extract / market-import flows), penalizing candidates that resolve far from it. Keyword-prefilters candidates, embeds the claim + each candidate, and returns `{ match }` with the single best market only when its deadline-adjusted cosine similarity clears the auto-link threshold, else `{ match: null }`. Candidates on the opposite side of a numeric threshold from the claim ("reach $150k" vs "dip to $55k", English wording only) are skipped before ranking (daatan#2072). Best-effort; returns `{ match: null }` when external markets are disabled or embeddings are unavailable.

---

### `POST /api/forecasts/import-market` — Auth
Resolve a pasted Polymarket / Kalshi market URL into a forecast prefill for the create wizard. **Body** `{ url }`. Caches the market and returns `{ externalMarketId, provider, providerLabel, claimText, resolveByDatetime, url }` — the market question becomes the claim, the market end date (or `null`) the resolve-by date. `404` when external markets are disabled on the instance; `422` for an unsupported URL, a market that can't be loaded, or a market that has already closed (a new forecast on it would ask an answered question, daatan#2366).

---

### `POST /api/forecasts/[id]/translate`
LLM-translate the forecast's claim/details/rules and card `headline` (daatan#1814). Public (no session required). **Body** `{ language }` — a supported locale, else `400`. Rate-limited to 20 requests/hour per IP (429 on exceed); cache hits don't count against the quota. Same visibility as `GET /api/forecasts/[id]`.

---

### `POST /api/forecasts/express/generate` — Auth
Generate an "express" forecast via AI from a URL or topic.

The draft can also search by itself (daatan#2290, the `googleSearch` stage param on Gemini Flash-Lite), but that is off: the result's `draftSearch` field (`{ queries }`, or `null` for a leg without search) is `null` for now. When the draft came from a leg without search and reports its resolution date as `assumed` (#1706), one extra call asks Gemini on Vertex, with the native `googleSearch` tool, for the date of the scheduled event the forecast hinges on (`src/lib/llm/groundedDateLookup.ts`). A date at most 100 days out goes through one more short call (`src/lib/llm/groundedDateRelease.ts`): the next edition of a recurring publication (an index, ranking or statistic) counts only when the input or claim names that edition, so for an open-ended claim the date is discarded (daatan#2297). A found date is put in front of the model as a `[Reference]` block and the forecast is drafted again, so the claim text, rules and `resolveByDatetime` stay coherent and `dateBasis` comes back `from_sources`. When the lookup names no source URL the date is still used, but `dateBasis` is reported as `assumed`, so the review screen asks the author to confirm it (daatan#2445). Vertex only — the lookup bypasses the LLM fallback chain, which has no grounding; with no Vertex credentials, a failed call, or no scheduled date found, the first draft is returned unchanged with its "assumed date" warning. The lookup starts beside moderation and search on the author's input (#1890; a bare URL waits for the drafted claim) and is aborted when not needed, so the assumed path adds one re-draft (~5 s) plus whatever part of the lookup outlasts search and the first draft. The result's `groundedDate` field records what happened.

When the input names a month without a year ("till June"), the year in the resolution date is ours, even though the model reports `explicit_in_claim`. The result's `assumedYear` field (`{ month, otherYear }`, month 0-11, or `null`) says so (#2586, `src/lib/utils/assumedYear.ts`, no LLM call). The review screen names the date taken and offers the other year; picking it drafts again with that year added to the input. `null` when the deadline is under 60 days away, or the input states the year or a relative one ("next year"). Recorded in `forecast_creation_attempts.details.assumedYear`.

Every binary draft then goes through the #1813 rules-direction check (`src/lib/llm/rulesDirection.ts`): inverted rules are rewritten when a second check accepts the rewrite, otherwise the review screen warns. The result's `rulesDirection` field (`direction`, `initial`, `fixed`) records the outcome; the check is fail-open (`direction: 'error'`).

After it, the #1803 rules-strength judge (`src/lib/llm/rulesStrength.ts`) asks whether the rules would resolve YES on an easier event than the claim, such as an announcement for an action. The result's `rulesStrength` field is `{ verdict: 'ok' | 'weaker' | 'error', kind, yesTrigger, fixedRules }`. On `weaker` the review screen shows `yesTrigger`, the event YES would already count, and offers `fixedRules`, the judge's stricter rewrite, as a one-click swap (#1885). The hint is advisory: it never blocks Publish and never rewrites the rules by itself. A draft with a localized preview gets both strings translated into `localized.rulesStrength`, timed as `rulesStrengthTranslateMs`. If that translation fails (`null`), the hint is shown in English without the swap. Recorded, in English, in `forecast_creation_attempts.details.rulesStrength`.

Binary drafts also go through the #2166 claim-definedness judge (`src/lib/llm/claimDefinedness.ts`), beside rules-strength. The result's `definedness` field is `{ verdict: 'ok' | 'unclear' | 'error', enforced, fault, term, question, options, … }`. On `unclear` the review screen shows `question` and the corrected claims in `options` (in the author's language). Picking one re-drafts from it; "Edit the claim myself" re-checks the edit once through the route below. When `enforced` is true (`DEFINEDNESS_BLOCKS_PUBLISH`, on since 2026-11-16), the Publish button reads "Choose a version first" and leads to the question instead of publishing until one of those happens (#2584). A claim that is still unclear afterwards can be published anyway. Fail-open: `verdict: 'error'` never blocks. Recorded in `forecast_creation_attempts.details.definedness`.

A second question runs in parallel (`claim-compound`, #2472): does the claim ask for two or more separate events to all happen? If so, `definedness` comes back with `verdict: 'unclear'`, `fault: 'compound'` and `enforced: false`, and `options` holds versions with one event each. The review screen offers them, and Publish stays available. A blocking fault wins over it, and if this call fails, the judge's verdict stands.

---

### `POST /api/forecasts/express/definedness` — Auth
The review screen's escape hatch (#2166). **Body** `{ kind: 'recheck' | 'override', userInput, claimText, resolutionRules, term?, fault? }`.
- `recheck` runs the judge on the author's edited claim and returns `{ definedness }`.
- `override` records a publish over a still-unclear verdict, with its `term` and `fault`, and returns `{ definedness: null }`.

Each call writes a `forecast_creation_attempts` row with outcome `DEFINEDNESS_CHECK`. Rate-limited to 20/hour per user. Returns 404 when AI features are off.

---

### `POST /api/forecasts/express/article` — Auth
Headline and source of an article the author links on the review screen in place of the one the draft came with (daatan#2768). **Body** `{ url }`, http(s) only. Returns `{ article: { url, title, snippet, source } }`. No LLM call. A page that can't be read (paywall, bot protection, plain http) still answers `200`, with the site's name as the title. `snippet` is the page's own description, or empty. Rate-limited to 30/hour per user.

---

### `POST /api/forecasts/express/guess` — Auth
Estimate the probability that a given claim will resolve YES, based on supplied article search results.

**Body**

```json
{
  "claimText": "string",
  "detailsText": "string",
  "articles": [{ "title": "...", "url": "...", "snippet": "..." }]
}
```

**Response** `{ probability: number, reasoning: string }` (probability is `0–100`).

Same Oracul-first → LLM-fallback logic as `POST /api/forecasts/[id]/context` above.

---

## Commitments

### `GET /api/commitments` — Auth
List commitments for the current user.

**Query params** — `listCommitmentsQuerySchema` (predictionId, status, page, limit)

---

### `GET /api/commitments/stats` — Auth
Aggregate stats for the current user's commitments (total, resolved, correct/wrong, accuracy, avg Brier score). Correct/wrong are derived from each commitment's Brier score (`< 0.25` = correct), matching the resolution engine.

---

### `GET /api/commitments/activity`
Public feed of recent commitments. `?limit=` (default 20, max 50). Returns `{ activity }`. Lists only public users' commitments on forecasts an anonymous visitor may view: a private, `DRAFT` or `PENDING_APPROVAL` forecast is left out for everyone (`publishedForecastWhere`, `src/lib/forecast-visibility.ts`).

---

## Comments

### `GET /api/comments`
List comments. Accepts `predictionId` query param. With or without it, comments on a forecast the caller may not view (same rule as `GET /api/forecasts/[id]`) are left out.

### `POST /api/comments` — Auth
Create a comment. A forecast the caller may not view (same rule as `GET /api/forecasts/[id]`) is a 404, the same as an unknown forecast.

### `PATCH /api/comments/[id]` — Auth
Edit a comment (author only).

### `DELETE /api/comments/[id]` — Auth
Delete a comment (author or admin).

### `POST /api/comments/[id]/react` — Auth
Add or update the current user's reaction (emoji) on a comment. An unknown or deleted comment, or one on a forecast the caller may not view (same rule as `GET /api/forecasts/[id]`), is a 404.

### `DELETE /api/comments/[id]/react` — Auth
Remove the current user's reaction.

### `POST /api/reports` — Auth
Report a comment or a user's forecast to the admins. **Body** `{ commentId | predictionId, reason, details? }`; `reason` is one of `spam`, `abuse`, `unlawful`, `infringement`, `other`; `details` up to 1000 characters. `201` on success. `404` for an item the caller may not view or a deleted comment; `400` for the caller's own content or a bot's forecast; `409` when the caller already has an open report on the item; `429` after 10 reports an hour. Sends a Telegram message. Hides nothing.

### `POST /api/comments/[id]/translate`
LLM-translate a comment. Public (no session required). **Body** `{ language }` — a supported locale, else `400`. Rate-limited to 30 requests/hour per IP (429 on exceed); a stored translation is returned first and doesn't count against the quota. An unknown or deleted comment, or one on a forecast the caller may not view (same rule as `GET /api/forecasts/[id]`), is a 404.

---

## Notifications

### `GET /api/notifications` — Auth
List notifications for the current user.

### `POST /api/notifications` — Auth
Mark all of the current user's notifications as read.

### `PATCH /api/notifications/[id]` — Auth
Mark notification as read.

### `GET /api/notifications/unread-count` — Auth
Return `{ count: number }`. Rate-limited to 120 requests/minute per user (429 on exceed).

### `GET /api/notifications/preferences` — Auth
Get notification preferences (per notification type: in-app, email, browser push, Telegram).

### `PATCH /api/notifications/preferences` — Auth
Update notification preferences.

---

## Profile

### `PATCH /api/profile/update` — Auth
Update profile (name, username, bio, etc.).

### `POST /api/profile/avatar` — Auth
Upload an avatar image as a multipart form with an `avatar` field (an image, at most 5 MB; nginx allows 6 MB on this path).
- The route converts it to a 256×256 WebP, stores it through the storage driver and returns `{ avatarUrl }`.
- On daatan.com the driver is `local` (daatan#2507), so `avatarUrl` is an absolute URL on this site, `<app URL>/api/uploads/avatars/<userId>/<hash>.webp`.
- Since daatan#2556, `image` on every user object in API responses (authors, commenters, leaderboard rows) is the avatar to show: the upload if there is one, else the Google picture.

### `PATCH /api/profile/language` — Auth
Set preferred display language.

### `GET|PATCH /api/user/preferences` — Auth
Display preferences. GET returns `{ showAiPanel, feedTags }`.

- `showAiPanel` (boolean) is the LASSO chart opt-in, [LASSO.md](./LASSO.md) §8.
- `feedTags` (string[], at most one per standard topic, each 1–50 chars) is the remembered topic
  filter (daatan#2203), shared by `/` and `/forecasts` since daatan#2330. It is deduped on write, and
  `[]` clears it.

PATCH accepts either field or both, and writes only the fields that were sent. It returns 400 on an
empty body or a bad value. Nothing here can touch scoring, roles, or profile identity.

---

## Leaderboard & Stats

### `GET /api/leaderboard`
Top users ranked by the selected scoring system. Public. Rate-limited to 60 requests/hour per IP.
Result cached 5 min per `(limit, sortBy, tag)` combination via `unstable_cache` (#1204) — rankings
move slowly (only on resolution events), so this avoids the full multi-query aggregation
(scoped to all `isPublic` users) rerunning on every page view/filter change.

| Query | Type | Default | Description |
|-------|------|---------|-------------|
| `sortBy` | enum | `elo` | One of: `rs`, `accuracy`, `totalCorrect`, `cuCommitted`, `brierScore`, `peerScore`, `aiScore`, `elo`, `glicko`, `roi`, `truthScore`, `weightedPeerScore`. See `docs/SCORING_SYSTEMS.md`. |
| `tag` | string | – | Filter by tag slug. When provided, ELO and Glicko-2 are read from the materialized `UserTagRating` table (seeded lazily on first request for that tag); other sorts are filtered to commitments on predictions tagged with the slug. |
| `limit` | int | `20` | Max users to return (capped at 100). |

With `tag`, `eloRating` is `null` for users with no resolved forecast in that tag (they sort last); without `tag` it is always a number. The leaderboard page only uses `elo`, `accuracy` and `brierScore`; the other sorts remain available here.

### `GET /api/leaderboard/sources`
Author/outlet shadow-scoring leaderboard. Public. Rate-limited to 60 requests/hour per IP; cached 5 min per `(view, sortBy, tag)`. `?view=authors|outlets` (default `authors`), `?sortBy=skillConservative|brierScore|sideRate|bits` (default `skillConservative`), `?tag=<slug>` (optional, truncated to 80 chars) scores only that topic's resolutions (daatan#1917). Author rows carry `isDesk: true` when the byline names a newsroom or agency rather than a person — kept on the board with a desk badge (daatan#1904 item 3). Author rows also carry `sideTaken` / `sideTotal` ("takes a side", daatan#2231): of the distinct forecasts with a current, non-excluded, `COMPLETE` pool row by this byline at this outlet (only the `tag`'s forecasts when set), how many have a non-zero `author_lean` on at least one such row. A pool row matches on `authorKey(personName ?? author)` or `authorKey(author)` and `canonicalOutlet(outletName ?? source)`, the pair sent to retro as `author_signals`. A joint byline counts for each person it names, split the way the board splits its own joint rows. Only public forecasts count: `isPublic`, not `DRAFT` or `PENDING_APPROVAL`, and not retro simulations (a `retro_simulations` row, the same test that keeps them out of retro's credibility ledger); `VOID` and every other status count. Both are `null` for desk bylines and when no pool row matched. `sortBy=sideRate` orders author rows by `sideTaken/sideTotal`, ties by `sideTotal`, rows without counts last; outlet rows keep the default order. The page sorts the same way from `?sort=side`. Author and outlet rows carry `bits` (daatan#2259): retro's log score against a coin flip, `log2(P(outcome)/0.5)` summed over the row's scored resolutions with P clipped to [0.05, 0.95] (retro#1088), so a correct 0.9 call earns +0.85 and a correct 0.73 call +0.55. It is a sum, so a person's merged rows and an outlet's bylines add up; `null` until retro's board carries it (the board is rescored at its next ingest). `sortBy=bits` orders highest first, rows without a value last; the page sorts the same way from `?sort=bits`, in either direction. The page labels the column "vs coin flip" and leaves it out (with its legend card and footnote line, and `?sort=bits` falls back to the default) while no row in the view has a value. It shows the rate, rounded, in a column labelled "Source confidence" (called "Takes a side" until 2026-11-24), with `sideTaken/sideTotal` underneath. Rows with fewer than 4 predictions are left out (daatan#1587; lowered from 5 on 2026-10-11). The response reports that floor as `minPredictions` and how many scored rows it left off as `hiddenAuthors` / `hiddenOutlets`; the page shows the count under the table (daatan#2179).

### `GET /api/top-reputation`
Top users by reputation for sidebar widget. Public. Rate-limited to 60 requests/hour per IP.

### `GET /api/profile/[id]/glicko-history`
Skill history (μ, σ, μ−3σ) over time for a user. Public, except when the user's `isPublic` is false: then only that user gets it, and everyone else gets the same `404` as for an unknown id. No UI calls it: its only caller, the profile `GlickoChart`, was hidden in #1764 and deleted in #2384.

---

## Tags

### `GET /api/tags`
List all tags with usage counts. Public. A tag's `count` is its number of forecasts an anonymous visitor may view (`publishedForecastWhere`, `src/lib/forecast-visibility.ts`), whoever asks; tags are ordered by it, then by name. The tag page (`/tags/[slug]`) is a 404 when that count is 0.

### `POST /api/tags` — Admin
Create a tag. **Body** `{ name }` (1–50 chars). `201` with the created tag.

---

## AI

### `POST /api/ai/extract` — Auth
Extract structured prediction data from free text. Rate-limited to 20 requests/hour per IP (429 on exceed).

### `POST /api/ai/suggest-tags` — Auth
Suggest relevant tags for a forecast. Rate-limited to 10 requests/hour per user (429 on exceed).

---

## Push Notifications

### `POST /api/push/subscribe` — Auth
Register (upsert) a Web Push subscription. The endpoint must be an `https` URL on a browser push service: `fcm.googleapis.com` (Chromium browsers; also `android.googleapis.com`), `*.push.services.mozilla.com` (Firefox), `*.push.apple.com` (Safari) or `*.notify.windows.com` (Edge). Anything else is `400` (`src/lib/services/push/endpoint-hosts.ts`). The sender checks the same list again before every POST and skips, without deleting, a stored row that fails it.

### `DELETE /api/push/subscribe` — Auth
Remove a Web Push subscription. Any endpoint URL is accepted, so an old one can always be removed.

---

## News Anchors

### `GET /api/news-anchors`
Search/list news anchors. Public. `?url=`, `?search=`, `?limit=` (default 20). Returns `{ anchors }`.

### `POST /api/news-anchors` — Auth
Create a news anchor, or return the existing one. **Body** — `createNewsAnchorSchema` (`src/lib/validations/prediction.ts`).

---

## Admin

All admin endpoints require `role = ADMIN` unless noted.

### `GET /api/admin/about`
Operator self-diagnosis: version, edition, app name/URL, and booleans for which capabilities (AI, AI research, external markets), auth methods, storage driver and integrations (Gemini, Ollama, Oracul, email, Telegram, news-indexer) are configured. Never returns secret values.

### `GET /api/admin/forecasts` — Admin / Resolver
List all forecasts regardless of status.

### `PATCH /api/admin/forecasts/[id]` — Admin / Resolver / Approver
Set a forecast's status. **Body** `{ status }` (any `PredictionStatus`). An APPROVER may only move a `PENDING_APPROVAL` forecast to `ACTIVE` (403 otherwise). Setting `VOID`/`UNRESOLVABLE` also notifies search engines of the URL change.

The forecast page's admin control "Close staking" / "Reopen staking" (daatan#2534) is this call with `PENDING` / `ACTIVE`: `PENDING` closes staking without resolving, and the forecast keeps receiving evidence. Reopening is offered only while `resolveByDatetime` has not ended, since the deadline sweep would close it again.

### `DELETE /api/admin/forecasts/[id]`
Delete a forecast (any status). `404` if not found.

### `DELETE /api/admin/forecasts/[id]/awaiting`
Dismiss a forecast from the Awaiting Resolution queue (daatan#1659); sticky until the AI estimate actually moves or the forecast settles (`dismissAwaitingResolution` in `src/lib/services/context.ts`). `409` if the forecast is not `ACTIVE` or not currently awaiting resolution.

### `DELETE /api/admin/forecasts/[id]/settled`
Clear a false-positive settlement latch (`Prediction.settled`, which `recordEstimate` can only ever set true — see `docs/DATABASE.md` "Settlement latch"). `409` if the forecast is not settled. This is also the only way to release the published number, which a latched forecast holds at its pin (daatan#2558): the number stays where it is until the next evidence write or a re-publish.

### `POST /api/admin/forecasts/[id]/unresolve` — Admin
Revert a mistaken resolution (daatan#2077) from the snapshot the resolve route wrote (`unresolvePrediction` in `src/lib/services/prediction-unresolve.ts`). **Body** `{ reason }` (1–2000 chars, `400` otherwise). Restores the recorded ratings and commitments and puts the forecast back to `ACTIVE`, or `PENDING` if its deadline has passed, so it can be resolved again; notifications already sent are kept. Then tells news-indexer the forecast is unresolved and, for a binary `correct`/`wrong` resolution, retracts the credibility feedback it sent. Returns `{ status }`. `404` unknown forecast; `400` not resolved; `409` when no matching snapshot exists (admin status override, or a resolution older than snapshots — revert by hand), or a later scored resolution touched the same users (revert that one first).

### `POST /api/admin/forecasts/[id]/english` — Admin
Correct the English of a non-English forecast and keep the author's original (daatan#2473, `correctEnglishTranslation` in `src/lib/services/english-correction.ts`); the edit page shows it as the "Fix the English translation" block. **Body** `{ claimText?, detailsText?, resolutionRules?, acknowledgeMismatch? }`: English text, same limits as `PATCH /api/forecasts/[id]`, not empty. Per changed field the English is replaced, the original-language row keeps its text and is re-hashed to the new English, and the other languages' rows are dropped to re-translate. A claim change clears the headline and re-embeds. Before saving, the meaning check (`checkTranslation`) compares the originals with the new English: `409 { error, mismatches }` when it finds a difference, and nothing is saved until the request is repeated with `acknowledgeMismatch: true`. Returns `{ changed, check }`, `check` being `ok`, `acknowledged`, `unchecked` (the check failed to run; the save goes through) or `no-original` (no original row to check against). `400` for an English-authored forecast or non-Latin text; `404` unknown forecast.

### `POST /api/admin/forecasts/[id]/retract-credibility` — Admin or `x-cron-secret`
Withdraw one forecast's credibility feedback from retro's source and author ledgers without unresolving it (daatan#2273, `retractCredibilityFeedback` in `src/lib/services/evidence-pool.ts`): for readings that scored the wrong event, e.g. a forecast whose resolution rules inverted its claim. Calls retro's idempotent `DELETE /leaderboard/ingest/{id}` (30 s). No body. Returns `{ predictionId, retro }` (retro's own response). `404` unknown forecast; `409` when ledger writes are off here (only `APP_ENV=production` writes them — see `docs/DATABASE.md` "Credibility feedback loop") or the Oracul is not configured; `502` when retro refuses or doesn't answer. It does not stop a later re-push: the resolved-forecast backfills push every match again, so exclude the bad pool rows first. Auth: an ADMIN session, or the `x-cron-secret` header (`BOT_RUNNER_SECRET`).

### `GET /api/admin/forecasts/[id]/external-market`
Candidate external markets (Polymarket / Kalshi) matching the forecast's claim — keyword search (at most 2 markets kept per source event) re-ranked by embedding similarity with a deadline-gap penalty. Only candidates whose similarity clears a relevance floor are returned, each with a `score` (0–100 match); a claim with no real equivalent returns `[]` rather than the least-bad markets, and suggestions are suppressed entirely when embeddings are unavailable. Suggestion only; an admin confirms via POST.

### `POST /api/admin/forecasts/[id]/external-market`
Link a market by pasted URL. **Body** `{ url }`. A closed market may be linked too; it is stored as resolved with its outcome (daatan#2366). On first link the market's full provider-side price history is backfilled (Polymarket CLOB `prices-history`, best-effort, capped at 400 points) so the chart's Market line starts at the market's birth, then the current price is seeded; the hourly `external-market-sync` cron owns the series from there. Resets `inverted` to false.

### `PATCH /api/admin/forecasts/[id]/external-market`
Set the link's polarity. **Body** `{ inverted: boolean }` — mark the linked market as asking the *opposite* question (e.g. claim "X will not win" vs market "Will X win?"). Stored per-prediction (`externalMarketInverted`); the UI then displays 100 − market price everywhere and labels the Market line "(inverted)". `409` when no market is linked.

### `DELETE /api/admin/forecasts/[id]/external-market`
Unlink the market (also clears the inverted flag).

### `GET /api/admin/forecasts/[id]/evidence-pool`
List the forecast's evidence pool (`evidence_pool_articles`) — every article `analyze`/`news-indexer`/`backfill` have extracted a signal from. See `docs/DATABASE.md` "Evidence pool"; since v1.60.0 the pool aggregate *is* the persisted estimate on all three paths. Response also carries `poolSize`/`usableSize` (daatan#1521) — current-version row counts (superseded corrections excluded), `usableSize` filtered through the same `isUsablePoolRow` predicate the aggregate itself reads. Raw `articles.length` overstates usable evidence by roughly 2x, since it includes `FAILED`/`PENDING` rows the aggregate never sees.

### `PATCH /api/admin/forecasts/[id]/evidence-pool/[articleId]`
Toggle one pooled article's `excluded` flag. **Body** `{ excluded: boolean }`. `404` if the article doesn't belong to this forecast. Excluded rows are dropped from the pool aggregate on every path, so the toggle genuinely moves the estimate.

### `PATCH /api/admin/forecasts/[id]/evidence-pool/[articleId]/dispute`
Set the public dispute state of the URL behind one pooled article (elections#225). **Body** `{ status: "disputed" | "upheld" | "hidden", note?: string | null }` (`note` ≤1000 chars, internal, never rendered). Applies per URL across every forecast's pool (`setUrlDispute`), not per row. `disputed` shows a public badge and is excluded from scoring but stays in the live consensus; `hidden` also excludes every current row for the URL. `404` if the article isn't in this forecast's pool. See `docs/DATABASE.md` "Public disputes".

### `POST /api/admin/evidence-pool/retry` — Admin or `x-cron-secret`
Drain stuck evidence-pool rows (current versions only; FAILED except the terminal reasons, abandoned PENDING claims ≥24h old) by re-driving them through extraction, biggest ACTIVE-forecast backlogs first. A row that comes back null twice in a row is finalized (`oracle_null_final`) — the sweep stops asking, though an organic re-push with changed content can still revive it. Both strikes must be **attributable**: only `oracle_abstain`/`oracle_no_articles` count, i.e. the Oracul actually ran and declined, and only when the run's `outcome_counts` show no article it failed to finish (a per-article timeout or a gate/extractor error stamps the leftovers retryable `oracle_unfinished` instead, daatan#2485). A timeout, network or HTTP failure retires nothing — one call carries up to 15 rows, so a single client-side failure used to stamp the whole batch terminal on no information at all (daatan#1253). See [DATABASE.md](./DATABASE.md). `?limit=N` predictions per call (default 3, max 10 — each is one full Oracul analysis). Returns per-status tallies (incl. `finalized`) plus `remaining`; re-call until it stops shrinking. Driven headlessly by the `Retry Pool Extractions` workflow — scheduled weekly (Mondays 06:30 UTC, against production) plus manual dispatch.

### `POST /api/admin/evidence-pool/remediate` — Admin or `x-cron-secret`
Re-extract the named forecasts' strongest evidence rows against the *current* extractor and re-publish their estimates — the backward half of the estimation-quality plan's Track A ([daatan#1493](https://github.com/Daatan/daatan/issues/1493)), for readings taken before the retro#549 fact/stance sign-error guard and the extractor prompt fix landed. **Body** `{ ids: string[], mode?: 'dry-run' | 'apply', scope?: 'a6' | 'usable' | 'amnesty' | 'text-edit', rowIds?: string[] }`. `rowIds` (up to 50 pool row ids, `scope: 'usable'` only, 400 with any other scope) re-reads just those rows, for repairing single misread articles; a named row that is not currently usable is skipped, so check `targetRows` in the dry-run. **`scope` defaults to `a6`**: current-version *usable* pool rows with `|stance| >= 0.7` **and** `certainty >= 0.7` (search-redirect URLs excluded — there is no article behind them to re-read), batched at 15 rows per Oracul analysis. `usable` widens the target to the whole currently-usable pool (retro#626 blanket recompute). `amnesty` is the one-time pre-08-05 `oracle_null_final` re-drive ([daatan#1547](https://github.com/Daatan/daatan/issues/1547)) — rows finalized under the pre-#1253 12s-timeout regime, scoped to current-version rows on `ACTIVE` forecasts with a future `resolveByDatetime`. `text-edit` ([daatan#2274](https://github.com/Daatan/daatan/issues/2274)) targets the usable rows read before the forecast's claim or rules last changed (`predictions.text_changed_at`, stamped by a DB trigger; keyed on the row version's `added_at`, and rows added up to 10 min after the stamp count too, for runs that loaded the old text just before it). Their old reading answered a different question, so a row that cannot be re-read (no title, search-redirect URL) is **excluded** without a call, and one a working batch did not re-read (left out by the Oracul, or refused by the claim gate) is put back **excluded** rather than usable — the per-forecast `excluded` count says how many. `text-edit` sends **one row per Oracul call** ([daatan#2159](https://github.com/Daatan/daatan/issues/2159)): in a multi-article request retro's cache-write coordinator makes every extraction wait for the first, and that wait counts against each article's 35 s timeout ([retro#1178](https://github.com/Daatan/retro/issues/1178)). On 12-05..12-07, none of 1,378 single-article requests reached that wall, against 12.6% of 2-article and 36% of 5-article requests. A row is excluded only when the Oracul's per-article histogram (`outcome_counts`) positively shows a **verdict** (`ok`, `gate_rejected`, `subject_absent`, `no_predictions`, `jev_gated`, …), or when the claim gate refused it. If the call got no answer, threw, or came back with a timeout or an error on the Oracul's side (`timeout`, `extract_error`, `gate_error`, …, which arrive as an ordinary abstention), the row keeps its reading and stays stale for the next run, so an outage cannot empty a pool. `timedOut` counts the timeouts; `restored` counts the rows kept. Each call writes only the pool. The estimate is published **once** at the end, through the re-publish path. `republished` gives its status, or a reason such as `not_active` for a forecast that is no longer `ACTIVE`: its pool is re-read, but no estimate is written. A snapshot per call would copy the whole source roster (~720 KB on a 600-row pool) every time. A run stops early (`stoppedEarly`) after 3 calls in a row without a verdict (`unanswered`) or after 40 min per HTTP call (`time_budget`). The rows it did not reach stay stale, so calling again carries on. Apply is refused until 10 min after the edit (`applyAfter` in the response): a re-read inside that window would still count as stale. A forecast with no stamp has no target rows. **`mode` defaults to `dry-run`**: it reports the target set, usable pool size and published confidence, and writes nothing. Max 10 ids per call.

Each batch has its rows' `contentHash` nulled first, which is load-bearing rather than incidental — with the stored hash in place the claim gate takes its same-content arm and re-claims the row *in place*, overwriting the reading being remediated; nulled, it supersedes-and-inserts, so every prior reading survives as a superseded version and the run is reversible. A non-zero `unchanged` tally in the response means a batch's claim gate refused, i.e. the mechanism failed rather than the extraction returning nothing — **except on `scope=amnesty`** (daatan#1547), where the re-claim replays each row's originally-stored `publishedDate`, and the undated/stale admission gates (daatan#1651/#1679) run ahead of the contentHash-null bypass. A pre-08-05 row whose stored date was itself fabricated or garbled — the defect this scope exists to redrive — can legitimately be refused there on re-claim; that's the gate doing its job against a bad date, not the remediation mechanism failing. So for this scope, dry-run's `targetRows` is an upper bound on what apply will actually redrive, and a non-zero `unchanged` needs a per-row date check before it's read as a mechanism failure. A row whose re-extraction does not finish — the Oracul leaves it out of the response (in practice a 35 s per-article timeout, which the response cannot tell apart from a gatekeeper rejection), the batch comes back null, or the batch throws — is **put back on its previous reading** rather than left `FAILED` (`oracle_omitted`, or `oracle_unfinished` since daatan#2485) with its usable parent superseded (daatan#2159): the new head is deleted, the parent un-superseded and its `contentHash` restored. The per-forecast `restored` count says how many; a non-zero `restored` with every batch `ok` means the run re-extracted fewer rows than it targeted. Deliberately **not** scheduled: the plan's human-review gate — previewing the swings and approving them — sits in front of this route, not inside it.

### `POST /api/admin/evidence-pool/retire-legacy-null` — Admin or `x-cron-secret`
One-off action (daatan#1522): stamp every `FAILED` row whose `statusReason` is the legacy `oracle_null` (pre-#1231, before terminal reasons existed) with the terminal `retired_legacy` reason. Those rows sit in neither `TERMINAL_POOL_REASONS` nor `ATTRIBUTABLE_NULL_REASONS`, so they retry forever via the retry sweep and reclaim path and can never earn the two-strike finalization real `oracle_null_final` rows get — permanent zombies until retired explicitly. **Body** `{ mode?: 'dry-run' | 'apply' }`, defaulting to `dry-run` (counts the target set, writes nothing). Not scheduled — a single pass covers the whole (fixed, pre-#1231) target set.

### `POST /api/admin/retro/candidates` — Admin or `x-cron-secret`
Stage 1 of the retro generator ([daatan#2217](https://github.com/Daatan/daatan/issues/2217), [RETRO_SIMULATIONS.md](./RETRO_SIMULATIONS.md)). It clusters the evidence pool's recent reported facts, keeps clusters from at least `minSources` outlets that no retro row covers yet, asks the `retro-event-judge` prompt whether each is one dated past event, and folds same-event duplicates together. **Body** (all optional) `{ days?: 1–14 = 7, threshold?: 0.8–0.95 = 0.88, minSources?: 2–10 = 2, maxClusters?: 1–80 = 40 }`. Returns the funnel counts (`claims`, `reports`, `clusters`, `multiSource`, `known`, `judged`, `merged`), `skipped[]` with the judge's reasons, `timingsMs`, and `candidates[]`. Each candidate carries `reports`, `event {summary, date, url, reason}`, `claimTemplate`/`rulesTemplate` with a literal `{DEADLINE}`, a `preview` timeline and the `merged` claims. Writes nothing.

### `POST /api/admin/retro/simulate` — Admin or `x-cron-secret`
Stage 2, one candidate per call: two event checks side by side (at most 35 s, a fallback model included) and one Oracul analysis (at most 75 s), after a news search capped at 30 s that took about a second. On prod the calls of 2026-11-18 took 34–53 s; nginx allows 120 s. **Body** is a candidate's `{ reports (2–20), event, claimTemplate, rulesTemplate }` plus optional `mode: 'dry-run' | 'apply'`, `minSimilarity` (0.3–0.95, default 0.40) and `dupThreshold` (0.8–0.99, default 0.95). `event.url` must be one of the reports (400 otherwise). The timeline is recomputed from `event.date` and the reports, not taken from the caller. **`mode` defaults to `dry-run`**: it dedupes, collects the articles published before T0 via the news indexer's `/search/before` (query: the claim without its deadline clause), runs the `retro-event-check` prompt over them and the nearest predictions ([daatan#2229](https://github.com/Daatan/daatan/issues/2229)) and, beside it, the `retro-event-truth` prompt over the event and the question ([daatan#2619](https://github.com/Daatan/daatan/issues/2619)), asks the Oracul `as_of` T0 from the on-topic articles only and returns `{ status: 'dry_run', claimText, asOf, cutoffAt, deadline, probability, articlesUsed, articles, stances, check }` without writing. `articles` are the on-topic ones sent; `check` is `{ offTopic, near, reason, modelNote }`. `apply` also saves the private `PENDING_APPROVAL` draft and its `retro_simulations` row, and returns `status: 'created'` with the `predictionId`. Otherwise it returns `{ status: 'skipped', reason }`, where the reason is one of `duplicate_retro`, `duplicate_forecast`, `already_forecast`, `event_before_t0`, `thin_evidence` (too few found, or too few on topic), `event_check_failed`, `event_check_incomplete`, `question_not_true` (the event makes the question false, or settles nothing), `truth_check_failed`, `oracul_thin`, an Oracul failure class or a timeline reason; `detail` carries what decided it.

### `POST /api/admin/topic-suggestions` — Admin or `x-cron-secret`
Forward questions from this week's topics ([daatan#2308](https://github.com/Daatan/daatan/issues/2308), [RETRO_SIMULATIONS.md](./RETRO_SIMULATIONS.md#forward-questions-daatan2308)). It clusters the evidence pool like `retro/candidates`, keeps clusters from at least `minSources` outlets, and asks the `topic-suggest` prompt once over all of them, the open forecasts their articles are matched to and the run's own drafts of the last 30 days. **Body** is the same as `retro/candidates` plus `mode`: `{ days?, threshold?, minSources?, maxClusters?, mode? }`. **`mode` defaults to `dry-run`**, which writes nothing; `apply` saves each suggestion as a private `PENDING_APPROVAL` draft by the Daatan account (`source: 'topic_suggestion'`) and adds `drafts[] {id, slug, story, claimText, resolveByDatetime}` and `draftErrors[] {claimText, error}`. Before that it voids the pending topic drafts whose deadline is under 3 days away and lists them in `expired[] {id, claimText, resolveByDatetime}`. The response always echoes `mode`. Returns the funnel counts (`claims`, `reports`, `clusters`, `multiSource`, `sent`, `openForecasts`, `recentDrafts`), `stories[] {title, groups, sources}`, `suggestions[] {story, claimText, resolutionRules, resolveByDatetime, reason, sources, urls, nearest?}`, `skipped[] {reason, story, claim?, detail?}`, `modelNote` and `timingsMs`. A skip reason is one of `covered_by_forecast`, `near_duplicate` (≥ 0.95 cosine to any forecast), `no_deadline_token`, `bad_deadline`, `deadline_out_of_range` (under 7 days or over 5 years), `non_event_wording` (`cease`, `remain`, `continue`, `expire`, `will not`, `consecutive`), `no_rules`, `claim_too_long`, `story_cap` (3 per story), `run_cap` (12 per run), `story_no_groups` or `suggest_error`. `nearest` is the closest forecast from 0.85 up, for the reader to compare. Driven by `topic-suggestions.yml`: daily apply on production at 06:03 UTC, dry-run on manual dispatch. Approving a draft goes through `POST /api/forecasts/[id]/approve` ([BOT_APPROVAL_WORKFLOW.md](./BOT_APPROVAL_WORKFLOW.md#approve-forecast)), which answers 409 for a topic draft whose deadline has passed.

### `POST /api/admin/topic-suggestions/check` — Admin or `x-cron-secret`
Is the answer to a waiting topic draft already known? ([daatan#2620](https://github.com/Daatan/daatan/issues/2620)). Runs the resolver's research on each `PENDING_APPROVAL` topic draft. **Body** `{ mode?, after? }`. **`mode` defaults to `dry-run`**, which writes nothing; `apply` voids each draft whose answer is known and posts a line to the clean Telegram channel. One call checks what fits 105 s, two at a time (four to nine drafts; three at a time ran into the Oracul's rate limit), and returns `{ mode, checked, answered[] {id, claimText, outcome, reasoning, links}, unsupported[] {id, claimText, outcome}, failed[] {id, claimText, error}, next }`; pass `next` as `after` to go on. `outcome` is `correct` (it happened) or `wrong` (it can no longer happen). `unsupported` verdicts cite no article the search returned, and those drafts stay. Costs up to seven searches and two model calls a draft. Driven by `topic-suggestions.yml`, daily after the new drafts are saved.

### `GET|POST /api/admin/evidence-pool/degraded-fetch-sweep` — Admin
Re-extract evidence-pool rows whose fetch was degraded (daatan#1446). Both methods scope to the confirmed url_hash allowlist (`src/lib/services/confirmed-degraded-urls.ts`). `GET` is a read-only preview — `{ rows, reachable, gated, predictions }`, where `reachable` rows (null `contentHash`) can actually be re-extracted and `gated` ones re-hash to themselves and no-op (daatan#1466); `?filter=domains` previews the wider legacy domain superset instead. `POST` runs the sweep (`?limit=N` predictions, default 3, max 10 — each is one full Oracul analysis) and returns its result plus a before/after movement `report`. Deliberately **no** `x-cron-secret` path: a large swing on a live forecast is a product decision, so an admin runs it by hand and reads the report.

### `POST /api/admin/forecasts/republish` — Admin or `x-cron-secret`
Re-publish the named forecasts' estimates from the evidence pool they **already** have ([daatan#1508](https://github.com/Daatan/daatan/issues/1508)): one compute-only Oracul `/pool/aggregate` per forecast (`resolvePooledEstimate`), written through `recordEstimate` under the `republish` origin — no search, no extractor, no LLM, and the pool itself is never mutated. **Body** `{ forecastIds: string[], mode?: 'dry-run' | 'apply' }`. **`mode` defaults to `dry-run`**, which computes every would-be number and writes nothing. Max 50 ids per call.

The `republish` origin's policy is the point: `kind: 'evidence'` so an apply publishes the pool the way any evidence write does (on an open-ended forecast, glided by the pool's evidence age, daatan#2525), and `canSettle: false` so an operator run can never latch `Prediction.settled` — if the pool genuinely settles, the ordinary push path pins it. A re-publish that reproduces the published number is reported `unchanged` (still written). A latched forecast keeps its pin (daatan#2558): `confidenceAfter` is the pin, which is `unchanged` unless the forecast drifted off it before the hold existed. To publish its pool instead, exclude the false rows if any, clear the latch, then re-publish. Per-forecast failures (`not_found`, `not_active`, `empty_pool`, `pool_unreadable`, the pool's own insufficiency reason) never abort the batch; response is `{ mode, ok, unchanged, failed, forecasts: [{ predictionId, claimText, status, reason, poolSize, usableSize, confidenceBefore, confidenceAfter }] }`; `confidenceAfter` is the published number (the glided pool on an open-ended forecast).

### `POST /api/admin/forecasts/backfill-rules` — Admin
LLM-generate resolution rules for all forecasts that are missing them. Long-running (up to 300s).

### `POST /api/admin/forecasts/backfill-english-canonical` — Admin or `x-cron-secret`
Canonicalize non-English forecasts to English: translate the claim, re-slug (the old slug is kept as a 308 alias) and seed the original wording. Only touches rows with `original_language IS NULL`. `?limit=N` (default 10, max 25); re-call until `remaining` is 0. Returns `{ processed, canonicalized, english, failed, skipped, remaining }`. Driven by the manual-dispatch `backfill-english-canonical.yml` workflow.

### `POST /api/admin/forecasts/backfill-oracle-sources` — Admin or `x-cron-secret`
Populate the Oracul source roster for `ACTIVE`, public forecasts that have no context snapshot with an `oracleSnapshot` yet — one full search + Oracul analysis each. `?limit=N` (default 10, max 25); re-call until `remaining` is 0. Returns `{ processed, ok, noArticles, noOracul, unchanged, insufficient, failed, remaining }`. Driven by the manual-dispatch `backfill-oracle-sources.yml` workflow.

### `POST /api/admin/forecasts/backfill-settlement-pins` — Admin or `x-cron-secret`
One-off (daatan#1451): re-push resolved binaries that carry a settled Oracul snapshot so their settlement pins land in the Oracul's settlement-pin ledger. Safe to re-run (the ledger dedups). `?limit=N` (default and max 50). Reads the ledger before and after rather than trusting its own counter; returns `{ processed, predictionIds, ledgerBefore, ledgerAfter, recorded }`.

### `POST /api/admin/forecasts/backfill-tags` — Admin or `x-cron-secret`
One-off (daatan#1917): re-push resolved, tagged binaries to the Oracul with their tag slugs so its per-topic author board (`GET /leaderboard/author-shadow?tag=`) covers history. Safe to re-run (the ledger entry is untouched). `?limit=N` (default and max 50); page with `?after=<nextCursor>` until `nextCursor` is `null`. Returns `{ processed, nextCursor }`. The push swallows its own failures — verify on the Oracul's by-tag board.

### `POST /api/admin/forecasts/backfill-temporal` — Admin or `x-cron-secret`
Two-phase backfill for the temporal-model classifier. **Body** `{ mode: 'dry-run' | 'apply', limit?, ids?, skipIds?, force? }` (`limit` default 100, max 200). `dry-run` classifies and returns a review report sorted by confidence ascending, writing nothing; `apply` persists through the same `classifyAndStoreTemporal` path the creation hook uses. Rows that already have a `classifierVersion` are skipped unless `force`.

### `POST /api/admin/forecasts/rephrase-questions` — Admin or `x-cron-secret`
One-off (daatan#1359): rewrite question-form forecast claims into statement form from a fixed, reviewed table in the service; takes no body and leaves slugs untouched. `?dryRun=1` reports the per-forecast outcome without writing. Idempotent — a second run reports every row as `already`.

### `POST /api/admin/backfill-embeddings` — Admin
Generate vector embeddings (gemini-embedding-2, 768 dims) for predictions that don't yet have one. Used to power similar-forecasts lookup. Long-running.

### `POST /api/admin/backfill-market-embeddings` — Admin
Same for `external_markets` rows with no embedding (chiefly those written before daatan#1640 fixed the write path). Idempotent. Returns `{ done, failed, total, elapsedMs }`.

### `POST /api/admin/indexnow/resubmit` — Admin
Bulk-submit every URL in the sitemap to IndexNow. No-op without `INDEXNOW_KEY`; the sitemap is empty off-production, so it only does real work on prod. Returns `{ success, discovered, ... }` plus the submission result. See [SEO.md](./SEO.md).

### `POST /api/admin/pundit-ratings/recalculate` — Admin or `x-cron-secret`
Recompute `PunditTagRating` for one tag: archive the tag's rows to `pundit_tag_rating_archives`, delete them, then replay full history (`ensurePunditTagRatingsSeeded`). The replay scores only readings published before each forecast's outcome cutoff, and skips forecasts with no approved cutoff (daatan#2144). The only path that computes pundit ratings (daatan#1293). `?tag=` (default `israeli-elections-2026`); `404` for an unknown tag. Returns `{ tagSlug, updated, changed, scoringVersion, elapsedMs }`; an archive is kept only when `changed`. Driven daily at 06:15 UTC by `.github/workflows/pundit-ratings-recalculate.yml`.

### `GET|POST /api/admin/forecasts/[id]/outcome-cutoff` — Admin
The outcome-time cutoff for a forecast (daatan#2144): the earliest reliably verifiable public confirmation that its specific outcome occurred. `POST { status: 'approved' | 'insufficient', cutoffAt?, basis, evidenceUrls? }` appends a decision (`201 { cutoff, ledger }`); `approved` needs `cutoffAt` (ISO 8601 with an explicit offset) and at least one evidence URL, `insufficient` records that no reliable cutoff can be established. Append-only: a correction is another `POST`, and the newest row is in force. On a resolved binary forecast the `POST` also withdraws its entry from retro's source and author ledgers and sends it again under the new cutoff (daatan#2739); `ledger` is `refreshed`, `not_applicable` (not a resolved binary), `skipped` (ledger writes are off here) or `failed` (the decision is saved; `POST` again to retry). `GET` → `{ cutoffs }`, newest first. `404` for an unknown forecast.

### `GET /api/admin/rating-feedback` — Admin
Aggregates the manual number-rating feedback loop (daatan#1223) for the admin Ratings tab: `{ promptsSent, totalVotes, responseRate, ratingDistribution, byRater, votes }`, where each vote joins the article, the forecast and the frozen Oracul numbers the rater saw.

### `GET|PUT /api/admin/settings` — Admin
Admin-editable runtime settings, self-hosted edition only (`404` otherwise). Fields: `appName`, `appLogoUrl` (relative path or http(s) URL), `aboutTitle`, `aboutBody`, `openrouterModel`, plus the OpenRouter key. `GET` never returns the key — only `openrouterKeyConfigured`. On `PUT`, a blank non-secret field reverts to the env/default; a blank or omitted `openrouterKey` keeps the existing key, and `clearOpenrouterKey: true` removes it. A key/model change rebuilds the LLM service without a restart.

### `GET|POST /api/admin/invites` · `DELETE /api/admin/invites/[id]` — Admin
Single-use signup invites (for invite-only self-host instances). `GET` → `{ invites }`; `POST` → `201 { id, url, createdAt }`, where `url` is `<APP_URL or NEXTAUTH_URL>/auth/signup?invite=<token>` (the raw token is only returned here; `GET` lists `id`/`createdAt`/`acceptedAt` only); `DELETE` revokes one (`404` if not found).

### `GET /api/admin/oracle-stats` — Admin
Oracul usage statistics for the admin **Oracul** tab. Every Oracul call (all call types, success **and** failure) is recorded in `OracleCallLog` with its `callType` (SEARCH, FORECAST, LEADERBOARD, HEALTH, SEARCH_HEALTH, LLM, FETCH_URL), `source` (the Daatan workflow that triggered it — e.g. `context-update`, `bot-voting`, `express-creation`), `status` (OK/EMPTY/ERROR), search engine, latency, and the triggering user/bot. A FORECAST call also records `failureReason` when it failed/came back empty — transport failures are daatan-derived (`timeout`, `network`, `http_5xx`, `http_4xx`, and `invalid_response` for a 2xx body that fails the shape check in `upstream-schemas.ts` — logged as `event=upstream_shape_mismatch` with the field paths; LEADERBOARD and HEALTH calls record `invalid_response` the same way, their only `failureReason`); EMPTY responses pass through the Oracul's own `reason` (`no_search_results`, `all_articles_off_topic`, `no_usable_weight`, `no_decisive_signal`, `all_fetches_failed`, `extraction_errors`, `no_usable_predictions`, `no_result`, `oracle_timeout`). When the caller abandons the Oracul result and uses the LLM fallback, `fellBackToLlm` is set and `fallbackProbability` records the 0–100 the LLM produced. The log self-prunes to 30 days.
Query: `?windowDays=` (1–30, default 30). Response: `{ windowDays, totals: { totalCalls, errorCalls, errorRate, avgDurationMs }, bySource[], byCallType[], byEngine[], byStatus[], byFailureReason[], fallback: { count, rate, avgProbability, extremeCount }, recent[] }` — each breakdown row is `{ key, callCount, errorCount, avgDurationMs, lastSeenAt }`; `byFailureReason` rows are `{ key, callCount }`; `fallback.rate` is the share of FORECAST calls that fell back, `extremeCount` counts fallbacks above 85% or below 10%.

### `POST /api/admin/oracle-v2/forecast` · `GET /api/admin/oracle-v2/jobs/[id]` — Admin
Proxies for the Oracle 2.0 playground (retro#595) behind the admin **Oracle 2.0** tab (`/admin/oracle-v2`). POST body `{ question, depth (1–6, default 2), max_precursors, max_forecast_calls, max_articles, claim_deadline? }` → `202 { job_id, status }`; GET returns the Oracle's growing job trace (nodes, edges, every sub-prompt, log, result) verbatim — see `Daatan/docs` `oracle-api.md` § `POST /v2/forecast`. The Oracle key is added server-side from `ORACLE_API_KEY`; the browser never sees it (the reason this page lives here and not on the public retro GitHub Pages site). 503 when the Oracle is not configured.

### `POST` / `GET /api/admin/latent-nodes` · `POST /api/admin/latent-nodes/[id]/merge` · `POST /api/admin/latent-nodes/[id]/promote` — Admin
Oracle 2.0 storage M2 (daatan#1556) + promotion (daatan#1602), `src/lib/services/latent-node.ts` — see `docs/DATABASE.md` § Latent nodes.
- `POST /api/admin/latent-nodes` — `{ textEn, claimDeadline?, claimDirection?, claimArchetype?, origin }` (`origin` ∈ `article_antecedent | variant | mcp_probe | express`) → `201` the created row. Minimal create; the real linking pipeline that would normally populate this table doesn't exist yet.
- `GET /api/admin/latent-nodes?status=&limit=` — `{ nodes: [...] }`, newest first, default limit 50.
- `POST /api/admin/latent-nodes/[id]/merge` — `{ targetId }` → `{ merged, into, relationsRepointed, relationsDropped }`. 400 on self-merge; 500 if the source isn't `OPEN` or the target is already `MERGED` (error message states which).
- `POST /api/admin/latent-nodes/[id]/promote` — no body. Turns an `OPEN` node into a real `DRAFT` `Prediction` via `createForecast` (reused, not a second creation path), authored by a dedicated `oracle2_system` bot-flagged user (no `BotConfig`, so the 5-min bot cron never touches it) → `200 { prediction }`. 400 if the node (or, for a `VARIANT`, its derived-from-parent fields) hasn't cleared the resolvability gate (`claimDeadline`/`claimDirection`/`claimArchetype` all non-null). A `VARIANT` node's `variantOfRelationId` row is repointed onto the new `Prediction` in the same operation, so the parent relationship survives as an ordinary `question_relations` row. No admin UI yet.

### `GET /api/admin/forecast-attempts` — Admin
Analytics for Express forecast creation attempts. Returns success rate, daily breakdown, top moderation rejection reasons, and per-user attempt patterns over the last 30 days. Useful for tuning LLM moderation prompts.

```json
{
  "summary": { "total": 1240, "successRate": 0.71, "byOutcome": { "SUCCESS": 884, "MODERATED": 248, "DUPLICATE": 108 } },
  "daily": [{ "date": "2026-05-28", "outcome": "SUCCESS", "count": 42 }],
  "moderationReasons": [{ "reason": "too_vague", "count": 112 }],
  "topUsers": [{ "userId": "...", "name": "Alice", "total": 38, "successCount": 29 }]
}
```

### `POST /api/admin/recalculate-elo` — Admin
Replay ELO history from scratch over all resolved commitments. Used after data corrections.

### `GET /api/admin/approvals` — Admin / Resolver / Approver
List forecasts with status `PENDING_APPROVAL`, newest first (ties by id). `?page=` (default 1) and `?limit=` (default 20, at most 100); returns `predictions`, `total` and `pages`. A retro draft carries `retroSimulation.figures`: the figures in its question that no report from before the event had (`docs/RETRO_SIMULATIONS.md`, "Figure mark"); and `retroSimulation.sources`: the articles it was made from.

### `POST /api/admin/approvals/[id]/analyze` — Admin / Approver
"Analyze context" for a pending draft: searches the news, asks the Oracul and writes a summary. Nothing is saved to the forecast. A retro draft gets the analysis stored when it was made (`asOf` is its date), with no new search. **Returns** `{ asOf, summary, probability, insufficientData, sources }`; `stance: null` marks an article the Oracul did not use. `400` when the forecast is not awaiting approval, `503` when the search finds nothing.

### `GET /api/admin/users`
List all users.

### `PATCH /api/admin/users/[id]`
Update user role. **Body** `{ role }` — `USER`, `RESOLVER`, `APPROVER` or `ADMIN`. `400` when an admin tries to change their own role.

### `GET /api/admin/comments` — Admin / Resolver
List all comments.

### `DELETE /api/admin/comments/[id]` — Admin / Resolver
Delete any comment.

### `GET /api/admin/reports?target=comment|forecast` — Admin / Resolver / Approver
Open reports, oldest first, at most 100. Shown above the tables on `/admin/comments` and `/admin/forecasts`.

### `PATCH /api/admin/reports/[id]` — Admin / Resolver / Approver
Close a report. The reported item is not changed.

### `GET /api/admin/bots`
List all bot configs.

### `POST /api/admin/bots`
Create a bot config.

### `PATCH /api/admin/bots/[id]`
Update a bot config.

### `DELETE /api/admin/bots/[id]`
Delete a bot config.

### `POST /api/admin/bots/[id]/run`
Manually trigger a bot run.

### `GET /api/admin/bots/[id]/logs`
Fetch recent bot run logs.

### `GET /api/admin/news-indexer/sources` — Admin
Proxy to the news-indexer `/sources` list (the configured `sources.yaml` joined to per-source forecast-match impact). Backs the admin **Sources** tab. On a successful upstream response, each source is enriched with a daatan-computed `extraction: { complete, failed, yield }` block (news-indexer#194) — extraction outcomes from `evidence_pool_articles` folded over the source's `matchKeys` (falling back to the Telegram display name / the domain when the deployed news-indexer doesn't send `matchKeys` yet). `yield` = `complete / (complete + failed)` rounded to 4 decimals, `null` when there are no attempts; `PENDING` rows are ignored. A DB failure degrades to zero counts rather than failing the panel. Everything else in the payload is passed through verbatim with its status. Responds `503 News-indexer not configured` when `NEWS_INDEXER_URL` / `NEWS_INDEXER_API_KEY` are unset.

### `GET /api/admin/news-indexer/sources/[name]` — Admin
Proxy to news-indexer's `GET /outlets/{name}` — one outlet's identity enrichment (display name and description per language, Wikipedia URL, Telegram channel, links, notes — null/empty until an admin fills them in; news-indexer#557) merged with its `sources.yaml` config and forecast-match-derived impact + up to 50 recent publications. Backs the admin Sources detail page (`/admin/sources/[name]`, linked from each row in the Sources tab). Same `503` behavior as above.

### `PUT /api/admin/news-indexer/sources/[name]` — Admin
Proxy to news-indexer's `PUT /outlets/{name}` — upsert the enrichment fields. Body: `{ display_name?, description?, wikipedia_url?, telegram_channel?, links?: [{label,url}], notes? }`; only fields sent as non-null are changed. `display_name` and `description` are `{ en?, he?, ru?, eo? }` maps that replace the stored map whole (`{}` clears it); news-indexer drops blank languages and answers `422` for another language key or text over 120 / 600 characters. Returns the updated identity object with its status.

### `DELETE /api/admin/news-indexer/sources/[name]` — Admin
Proxy to news-indexer's `DELETE /outlets/{name}` — clears an outlet's enrichment row entirely (not exposed in the current UI; available for future use).

### `GET /api/admin/news-indexer/sources/[name]/shadow-score` — Admin
This outlet's rows on the Oracul's author-shadow scoring board, for the "Author scoring" section of the outlet detail page. Returns `{ rows }`; fails open to `[]` when the Oracul is unconfigured or unreachable.

### `GET /api/admin/wikipedia-lookup?q=` — Admin
Direct (not news-indexer-proxied) search against Wikipedia's public REST API (`en.wikipedia.org/w/rest.php/v1/search/page`), top 5 results. Backs the "Look up" button next to the Wikipedia URL field on the outlet detail page (daatan#1218) — picking a result fills the field; the admin still saves via the existing `PUT /api/admin/news-indexer/sources/[name]`. Returns `{ results: [{ title, url, description }] }`. `400` if `q` is missing, `502` on a non-OK Wikipedia response.

### `POST /api/admin/news-indexer/match` — Admin
Proxy to the news-indexer `/match` endpoint — re-match a single article URL against active forecasts on demand. Body: `{ articleUrl: string }` (must be a valid URL). Returns the news-indexer response (`{ matches, queued }`) with its status. Responds `503 News-indexer not configured` when `NEWS_INDEXER_URL` / `NEWS_INDEXER_API_KEY` are unset.

### `GET|POST /api/admin/news-indexer/authors` — Admin
`GET` proxies news-indexer's `/authors/admin/people` — every curated person with their raw alias rows. `POST` proxies `/authors` to create one; body `{ canonical_name, notes? }`. Backs the admin **Authors** tab (`/admin/authors`).

### `PATCH|DELETE /api/admin/news-indexer/authors/[id]` — Admin
Rename a person or edit their notes (`PATCH`, body `{ canonical_name?, notes? }`), or delete them and cascade their aliases (`DELETE`).

### `POST /api/admin/news-indexer/authors/[id]/aliases` — Admin
Add a byline / channel-name alias to a person. Body: `{ alias: string }`.

### `DELETE /api/admin/news-indexer/authors/[id]/aliases/[aliasId]` — Admin
Remove one alias.

### `POST /api/admin/news-indexer/authors/[id]/outlets` — Admin
Link a person to an outlet (their own channel, or one they write for); news-indexer creates the outlet row by name if it doesn't exist yet. Body is forwarded as-is.

### `DELETE /api/admin/news-indexer/authors/[id]/outlets/[outletId]` — Admin
Remove one person↔outlet link.

All of these reject an `[id]` / `[aliasId]` / `[outletId]` that is not a UUID with `400` before building the upstream URL, and share the `503 News-indexer not configured` behavior above. Upstream is FastAPI and reports failures as `{detail}`; the proxy rewrites that to Daatan's `{error}` shape and forwards the status.

> **Why these are proxied rather than linked.** news-indexer's own `/admin` page asks the operator to paste an API key into the browser. That key is `NEWS_INDEXER_SECRET`, which also gates `/search`, `/enqueue` and `/ledger` and authenticates news-indexer back to Daatan — so it must not reach a browser. Routing through Daatan keeps the key server-side and replaces the single shared credential with a per-user `ADMIN` check, which also gives the mutations a real audit trail (upstream can only log that *someone* with the key made a change).

---

## Safe URL fetching (SSRF)

Any server-side URL fetch goes through `assertSafeUrl` in `src/lib/utils/scraper.ts`: HTTPS-only, and after DNS resolution it rejects private, loopback, link-local, and IMDS (`169.254.0.0/16`) addresses. The ranges are `net.BlockList` subnets (`isPrivateIP`), so every spelling of an address matches, such as IPv4-mapped IPv6 `[::ffff:7f00:1]`, and a hostname is never mistaken for an address prefix. `localhost`, `*.localhost` and a name with no A or AAAA record in DNS are refused too, so `fetch()` never falls back to `/etc/hosts`. Redirects are followed manually (`redirect: 'manual'`) with the safety check re-run on every hop, so a public host cannot 30x-redirect into an internal target.

---

## Bots

### `POST /api/bots/run` — Bot secret
Trigger the bot runner. Used by the GitHub Actions cron workflow.

**Header** `X-Bot-Runner-Secret: <BOT_RUNNER_SECRET>`

---

## System

### `GET /api/meta/timings`
Returns average server-side timing samples for the context-analysis pipeline (search → LLM → Oracul) aggregated over the last 30 days. The client uses these estimates to drive step-progress labels ("Searching… 10s → Analyzing… 12s → Estimating… 8s"). Public — no auth required.

**Response**

```jsonc
// When ≥ 3 samples exist:
{ "hasData": true, "sampleCount": 142, "timings": { "searchMs": 9800, "llmMs": 11200, "oracleMs": 7400 } }

// When fewer than 3 samples:
{ "hasData": false, "timings": { "searchMs": 10000, "llmMs": 12000, "oracleMs": 8000 } }
```

---

### `GET /api/health`
Liveness + readiness probe. Returns `200` when the DB is reachable, `503` when it is not.

```json
{
  "status": "ok",         // "ok" | "degraded"
  "version": "1.22.6",    // NEXT_PUBLIC_APP_VERSION, baked from package.json at build time
  "commit": "e3a594f",    // short GIT_COMMIT baked at build time
  "timestamp": "2026-04-16T17:31:45.056Z",
  "env": "production",    // APP_ENV
  "db": true
}
```

### `GET /api/health/auth`
Auth subsystem health check.

### `GET /api/health/search`
Search provider health check. Returns credit/status for Serper and SerpAPI.

### `GET /api/uploads/[...path]`
Serves objects written by the local storage driver (`STORAGE_DRIVER=local`, rooted at `STORAGE_LOCAL_PATH`, default `/data/uploads`). `404` for the S3/MinIO drivers, where the object store serves directly; `403` on a path that escapes the storage root.

### `GET /api/well-known/assetlinks`
Serves `public/.well-known/assetlinks.json` for the Android TWA's Digital Asset Links check; `next.config.js` rewrites `/.well-known/assetlinks.json` here because Next's static server 404s dot-prefixed `public/` paths.

### `GET /api/well-known/security-txt`
RFC 9116 `security.txt` (contact `security@daatan.com`, rolling `Expires` 180 days out, `Canonical` on the app URL), served at `/.well-known/security.txt` by the same kind of rewrite. Built per request (`connection()`); `404` on a self-hosted install, whose security contact is not daatan.com's.

### `GET /api/cron/cleanup`
Deletes notifications older than 90 days. Returns `{ ok, deleted }`. Auth: `x-cron-secret` header (`BOT_RUNNER_SECRET`), 401 otherwise. Nothing calls this route: no workflow, no EventBridge schedule, no crontab on the prod box. Scheduling it is a separate decision: the first run would delete the whole >90-day backlog at once.

### `GET /api/cron/heartbeat`
Daily "server is alive" summary: counts new users, published forecasts, commitments and resolutions over the last 24h, reads the Oracul search health, and posts it to Telegram (`notifyDailySummary`). Returns `{ ok, version, newUsers, published, commitments, resolutions }`. Auth: `x-cron-secret` header. Triggered by `.github/workflows/heartbeat.yml`, whose cron asks for 09:00 UTC daily; GitHub starts it 6–12 h late (Nov 2026).

### `GET /api/cron/search-health`
Polls the Oracul's `/search/health` and fires one grouped Telegram alert for exhausted or low-credit search providers. Returns `{ ok, skipped: true }` when the Oracul isn't configured. Auth: `x-cron-secret` header. Triggered by `.github/workflows/search-health.yml` against production (staging only on a manual dispatch); its cron asks for hourly, GitHub runs it 2–5 times a day (Nov 2026).

### `GET /api/cron/oracle-health`
Checks the Oracul `/health` endpoint. Fires a Telegram alert (`notifyOraculForecastUnavailable`) when the Oracul is down. Rate-limited to one alert per 5-minute window. Returns `{ ok, healthy }`. Auth: `x-cron-secret` header. Nothing calls this route: no workflow, no EventBridge schedule, no crontab on the prod box (its comment claimed a 30-minute crontab until #2384). The alert therefore fires only on a manual call.

### `GET /api/cron/evidence-pool-stats`
Read-only. Returns `{ ok, days, attempted, usable }` — evidence-pool rows added in the
last `days` (default 7, max 90), and how many of them reached `COMPLETE` *with* a stance
and so became usable evidence. `attempted - usable` is the extraction waste. Auth:
`x-cron-secret` header (`BOT_RUNNER_SECRET`), 401 otherwise; 400 on a `days` outside the
range (rejected rather than clamped, so a caller can never divide spend for one period by
output from another). Consumed by `.github/workflows/llm-waste-report.yml` as the
denominator of the weekly cost-per-usable-article figure (docs#57, #1274).

### `GET /api/cron/evidence-health`
Fail-loud health check for the evidence pipeline (#1478). Compares a 7-day window
against the preceding 28 days and fires one grouped Telegram digest for whatever
*newly* broke: a source whose failure rate worsened by ≥20pp against its own baseline,
a source that went silent while the rest kept flowing, an ACTIVE forecast whose pool
holds no `COMPLETE`-with-a-stance row, or a pipeline-wide move in failed share (≥15pp)
or ingestion volume (<35% of the baseline rate). Also watches the TruthMachine batch
loop's heartbeat (retro#556, daatan#1979): `batch_loop` on the Oracul's unauthenticated
`/health`, which the loop rewrites after every cycle (retro#996). It pages
`batch-heartbeat-stale` on the clean channel when, for 12h, no cycle finished
(`no_cycle`), cycles ran but none succeeded (`cycles_failing` — a null
`last_cycle_ok_at` counts), or local commits stayed unpushed (`unpushed`, the
retro#838 shape); a missing `batch_loop` or an unreachable Oracul fires the weaker
`batch-heartbeat-unreachable` (noisy) instead, never a false "loop dead". It used to
read the newest atlas commit on `Daatan/retro` main, which stopped meaning anything
once retro#959 made an idle loop commit nothing (false alarm 2026-10-20). Auth: `x-cron-secret` header
(`BOT_RUNNER_SECRET`), 401 otherwise; **500** if the check itself fails, so a run that
couldn't read the data never reports a clean pipeline. Returns
`{ ok, recentDays, baselineDays, recentRows, recentFailedPct, baselineFailedPct, suppressed, fired[] }`
where `fired` holds the alert keys claimed on this run. Dedup/re-arm state is the
`evidence_health_alerts` table, so a condition pages once and stays quiet across
deploys until it clears. Driven daily by `.github/workflows/evidence-health.yml`.

**Alerts on delta, never on an absolute rate:** 47.2% of all pool rows are `FAILED`
and that is by design — a wide net discards a lot. Only a *change* carries information.

### `GET /api/cron/evidence-second-opinion`
Twice-weekly "interesting cases" audit (#1636), built after a manual 2026-08-26 outlier
scan showed a naive "article stance vs. published number" comparison is mostly noise once
Gate-0 (retro#545 slice iii) is enforced — old, correctly zero-weighted articles still look
like huge outliers. Detector 1 re-derives Gate-0's window check directly (never trusts the
persisted `evidence_weight` column, which is unrelated to the temporal window — see the
module docstring in `src/lib/services/evidence-second-opinion.ts`), and for an in-window
article whose stance deviates ≥20pp from its forecast's published `confidence`, gets a
second opinion on that same article from a stronger model (`EVIDENCE_SECOND_OPINION` in
`src/lib/llm/registry.ts`: the Sonnet 5.5 Bedrock id, which the Oracul maps to Gemini 3.1 Pro
preview since 2026-12-14). It escalates only when the cheap and expensive readings disagree with
**each other** by ≥15pp — agreement, even against the published number, is treated as real
new evidence the normal ingestion path already self-heals from. Detector 2 is pure SQL, no
model calls: flags a same-source stance drift ≥25pp between an older and a newer article on
the same forecast. Capped at 10 re-extractions per run (`MAX_REEXTRACTIONS_PER_RUN`), run
two at a time (`SECOND_OPINION_CONCURRENCY`): sent all at once, Google queues part of them past
the Oracul's 75 s article limit (#2542). Each call waits up to 100 s for the Oracul
(`SECOND_OPINION_TIMEOUT_MS`, #2552), and all of them together get 110 s
(`SECOND_OPINION_RUN_BUDGET_MS`), under nginx's 120 s `proxy_read_timeout`; an article not
reached in that time counts as `oracle_timeout`; candidates go in order of deviation, so the
ones left out are the smallest. Auth: `x-cron-secret` header (`BOT_RUNNER_SECRET`), 401
otherwise; 500 if the check itself fails. `?dryRun=true` computes the report without
posting to Telegram or touching the dedup ledger. Returns
`{ ok, dryRun, articlesChecked, suppressed, secondOpinionFailures, issues[] }` —
`secondOpinionFailures` counts second opinions that returned no forecast, by Oracul
`failureClass` (daatan#1798; detector 1 was silently dead 08-27→10-04 behind a missing IAM
grant). An article the Oracul ran out of time on counts as `oracle_timeout`, not
`oracle_abstain`, although the Oracul answers "insufficient data" for it (#2542). The workflow turns red when every candidate failed (abstains excluded). Dedup/re-arm state is the
`evidence_second_opinion_alerts` table — same reconcile-wholesale shape as evidence-health.
Files no GitHub issues; a human triages via `/audit` or manually. Driven Mon/Thu by
`.github/workflows/evidence-second-opinion.yml`.

### `GET /api/cron/relation-typer`
Signed relation typer (retro#574, Oracle 2.0). Finds open (`ACTIVE`/`PENDING`)
forecast pairs at cosine ≥ 0.85 with a shared tag and no `question_relations`
row yet, asks the LLM for the relation — `alias` / `nested` / `threshold` /
`complement` / `exclusive` / `implies` / `independent` — with its direction and
the justifying spans, and writes `PROPOSED` rows via `proposeRelation()` for
post-moderation (a `REJECTED` pair is never re-proposed). Structure only; no
published number moves. `independent` verdicts are stored as auto-confirmed
`none` ledger rows so the pair is never re-asked; verdicts under confidence
0.6 are not stored and get re-asked on a later run. An undecided model row
from an older `typer_output.version` does not block the pair: the current
typer re-asks it and replaces the stale rows, so a prompt upgrade refreshes
the graph (human-decided rows are never touched). Pairs are typed 8-wide;
nginx gives this route a 620 s budget (like `/api/cron/ai-panel`). Auth: `x-cron-secret`
(`BOT_RUNNER_SECRET`), 401 otherwise; **500** if the run throws. Query:
`?dryRun=1` (return would-be `proposals`, write nothing — the acceptance check
against the hand-labelled 08-21 pairs runs through this), `?limit=N` (≤ 200,
default 40). Returns `{ ok, version, candidates, typed, independent,
lowConfidence, failed, outcomes{created,refreshed,kept_rejected,kept_decided,self}, dryRun }`.
Driven daily by `.github/workflows/relation-typer.yml`. Prompt: `relation-typer`
(see [PROMPTS.md](PROMPTS.md)).

### `GET /api/cron/backfill-embeddings`
Generates missing vector embeddings in batches of 20. Picks up predictions where `embedding IS NULL` and calls the Gemini embedding API. Auth: `x-cron-secret` header (`BOT_RUNNER_SECRET`), 401 otherwise. Returns `{ ok, done, failed, remaining }` — except when there is nothing to do, which answers `{ ok, done: 0, remaining: 0 }` with **no `failed` key**.

Status is always 200 on the authorized paths: per-row embedding errors are caught, counted into `failed`, and never change the status code. A caller that wants to notice failures must inspect the body.

Scheduled by [`.github/workflows/backfill-embeddings.yml`](../.github/workflows/backfill-embeddings.yml), whose cron asks for 02:23 UTC daily (#1369); GitHub starts it 6–10 h late (Nov 2026). Not an EC2 crontab — there is no crontab on the prod box; this entry claimed otherwise until #1369, which is why the route went uncalled from its introduction until then.

### `GET /api/cron/backfill-headlines`
**Disabled.** Used to generate missing card headlines (daatan#1814) for predictions with `headline IS NULL`. It now only checks auth (`x-cron-secret` header, `BOT_RUNNER_SECRET`, 401 otherwise) and returns `{ ok: true, disabled: true }` without reading or writing predictions, so already-published forecasts are never given a new-style headline; their cards fall back to the claim. Nothing calls it any more: the nightly `backfill-headlines.yml` workflow was deleted (#2010).

### `POST /api/admin/forecasts/headline-revisions`
Applies a reviewed batch of display-only card headlines to ACTIVE forecasts. Batches: `2026-10-active` (`headline-revisions.data.ts`) and `2026-10-active-2` (`headline-revisions-2.data.ts`, the default; it states each forecast's deadline and scope, averaging ~10 words, and supersedes batch 1 on the card because the newest non-revoked revision wins). Pick one with `?batch=`; an unknown name returns 400. **Dry run by default**: returns `{ dryRun, batch, counts, rows }` with an outcome per forecast (`would_apply`, `already`, `missing`, `not_active`, `drifted` when the published headline is no longer the reviewed one, `invalid` when a proposal fails the length/negation guards) and writes nothing. `?apply=1` inserts the revisions. It never writes to `predictions`; idempotent (a second apply reports `already`). Auth: ADMIN session or `x-cron-secret`.

### `GET /api/cron/ai-panel`
LASSO panel sweep ([LASSO.md](./LASSO.md) §9): asks every panel member for an
ungrounded probability on every open BINARY forecast; date-hash-gated to one
call per member per forecast per day. Auth: `x-cron-secret` header
(`BOT_RUNNER_SECRET`), 401 otherwise. Query params: `?dryRun=1` (build/log
prompts, write nothing — reports `{written: 0, dryRun: N}`), `?limit=N`.
Returns the sweep summary; **502** when the OpenRouter key was rejected (even
if Bedrock members carried the sweep — a dead key must fail loudly), 200 with
`{dormant: true}` when no member can authenticate at all (deliberate state).
Triggered by `.github/workflows/ai-panel.yml` at 04:43 and 16:43 UTC, not the
EC2 crontab.

### `POST /api/cron/requote`
Temporal-clock daily driver (daatan#2525). For each open-ended (`DIFFUSE`)
active forecast it makes one compute-only Oracul `/pool/aggregate` call (no
search, no LLM) and publishes `glide(pool, c)` with
`c = timeLeft / (timeLeft + mean_evidence_age_days)`:
`src/lib/services/evidence-glide.ts`, the same function `recordEstimate` applies
to an evidence write, so both paths give one number for one state. For a claim
about a later period ("in January 2027") only evidence age after `claimStart`
counts, so `c` is 1 until the period begins (daatan#2695). The only
model calls are the bounded self-heal classification pass.
Auth: `x-cron-secret` header. JSON body `{ archetypes?: string[], dryRun?:
boolean }` — archetypes defaults to `["diffuse"]` and comes from the
`TEMPORAL_CLOCK_ARCHETYPES` repo variable; `TEMPORAL_CLOCK_DISABLED=true` on
the server is a hard kill switch (returns `{ok: true, disabled: true}`).

A forecast's published number is left standing, and counted in the summary, when
the Oracul call fails (`skippedPoolUnavailable`), the pool gives no estimate
(`skippedNoPool`) or has no dated row (`skippedNoEvidenceAge`), the horizon has
passed and the evidence is newer than it (`skippedPastHorizon`), or the pool
asserts settlement without the latch (`skippedUnlatchedPin`). The run stops
starting new forecasts 75 s in, or after 3 failed Oracul calls in a row, and
reports the rest as `deferred`; the order is random, so the next run reaches them. A write happens only on a move of at
least 1 point. `dryRun` writes nothing and returns `preview`: `{id, slug, from,
to, pool, c}` per forecast. The tick's recompute omits `prediction_id` and
`resolution_rules`, so it never feeds the Oracul's per-recompute shadow logs.
Triggered by `.github/workflows/requote.yml`, whose cron asks for 05:31 UTC daily; GitHub starts it 6–11 h late (Nov 2026).

The glide only touches `ACTIVE` forecasts, so its c=0 end value (ARRIVAL 3,
SURVIVAL 97) is usually **not** what gets published at the deadline. The
forecast turns `PENDING` first, and evidence newer than the horizon stops the
glide anyway (`skippedPastHorizon`). This is deliberate (daatan#2074): the end value is
right only if the event did not happen, and the clock can't know that, because
`settled` often fails to latch. A forced final pin, measured on 18 past-deadline
forecasts (2026-11-02), would have moved 7 toward the outcome and 5 away from it
(e.g. a resolved-CORRECT 97 → 3). The last published value (`p_final`) stays as
is, and resolution decides the rest.

Each non-dry run also performs the **stuck-PENDING sweep** (#1185),
independent of the archetype allowlist: any `PENDING` prediction whose
`claimDeadline` passed >12h ago with no `deadlinePassedAlertAt` gets a
one-shot clean-channel Telegram alert ("resolve via the admin UI") and the
stamp. Alert-only — resolution semantics are untouched; only the
`TEMPORAL_CLOCK_DISABLED` kill switch stops it.

### `GET /api/cron/external-market-sync`
Refreshes every cached Polymarket/Kalshi market that at least one forecast
links to: pulls the latest YES price, writes an `ExternalMarketPriceSnapshot`
(only on a real price change — drives the "Market" chart line), and updates
resolution status. When a market settles while a linked forecast is still
`ACTIVE` or `PENDING`, it sends one noisy-channel Telegram alert per such forecast
(daatan#2369, see `docs/TELEGRAM_NOTIFICATIONS.md`). Auth: `x-cron-secret` header.
Best-effort per market, never throws. Triggered hourly at :47 by a scheduler on the prod host: on the GCE VM the systemd timer `daatan-market-sync.timer` (`infra/gcp/systemd/`; a person turns it on, `docs/GCP_MIGRATION.md`, "Scheduled host jobs"), on the AWS box EventBridge Scheduler → SSM (`terraform/market_sync_schedule.tf`, #2325, `DISABLED` since the 2026-12-07 cutover). `.github/workflows/external-market-sync.yml` is a manual trigger only; its hourly cron, which ran only ~3×/day, was retired on 2026-11-28.

### `GET /api/cron/transition-expired-predictions`
Transitions `ACTIVE` predictions past their `resolveByDatetime` to `PENDING`.
The way back is in `PATCH /api/forecasts/[id]`: extending the deadline of a
`PENDING` forecast reopens it (daatan#2262).
Moved off the `GET /api/forecasts` hot read path (#1202) — every feed load
was paying for this write-scan before doing any read. Doesn't gate commitment
eligibility (`getCommitmentLockReason` checks `resolveByDatetime` directly),
so a periodic sweep is safe. Auth: `x-cron-secret` header. Returns
`{ ok, transitioned }`. Triggered by
`.github/workflows/transition-expired-predictions.yml`, whose cron asks for every
15 minutes; GitHub runs it 2–5 times a day (Nov 2026).

---

## News-indexer (inbound)

Called by the news-indexer service, not by browsers. Both require the `x-news-indexer-secret` header (= `NEWS_INDEXER_SECRET`), 401 otherwise.

### `GET /api/news-indexer/active-forecasts`
The forecasts news-indexer matches articles against: every public (`isPublic: true`, daatan#1603) forecast that still takes in evidence — `ACTIVE`, plus `PENDING` within 60 days of its `resolveByDatetime` (daatan#2122, `src/lib/services/evidence-eligibility.ts`) — as `{ id, question, createdAt, claimArchetype, translations: [{ language, text }] }`. `createdAt` + `claimArchetype` feed the match-time evidence window (news-indexer#394); the `claimText` translations let it build a multilingual embedding.

### `POST /api/news-indexer/context`
Push matched articles for one forecast: `{ predictionId, articles?: [...], triggerArticleUrl?, ... }` (or the older single-article fields `articleUrl`/`articleTitle`/…) — full Zod schema in the route. Articles go into the evidence pool, newly claimed ones are extracted by the Oracul, and the pooled estimate is recorded (see [DATABASE.md](./DATABASE.md) "Evidence pool"). Over-long article `text` is truncated to 4000 chars rather than rejected. Returns `{ ok, scored, stance, certainty, claim, relevance, probability, poolProbability, previousProbability, sources }` — `probability` is the published estimate after the push and `poolProbability` the pool value it computed (they differ on an open-ended forecast, whose pool is glided by its evidence age, daatan#2525); `scored` says whether this push recorded a verdict; when every article was already claimed/unchanged the response carries `skipped` (`in_flight` | `already_complete`) and `scored: false`. One exception (daatan#2710): if such an article is stored but missing from the newest published pool snapshot (the write after the pool write failed), the push publishes the pool without extracting again and answers as a scored push; it answers `in_flight` while another request is publishing or when the aggregate is unavailable. `404` unknown forecast, `409` forecast not accepting evidence (anything but `ACTIVE` or `PENDING` within the 60-day grace, daatan#2122).

---

## Telegram

### `POST /api/telegram/rollback` — Telegram webhook
The bot's webhook: the rating-button taps and reply notes (daatan#1223) and `/status` (versions on prod and staging). The `/rollback` and `/versions` commands were removed (daatan#2497). **Fails closed:** rejects every request unless `TELEGRAM_WEBHOOK_SECRET` is set and the request carries the matching `x-telegram-bot-api-secret-token` header; `/status` also needs a chat in `TELEGRAM_ROLLBACK_CHAT_IDS`. See [TELEGRAM_NOTIFICATIONS.md](./TELEGRAM_NOTIFICATIONS.md#the-bots-webhook).

---

## Auth

### `GET|POST /api/auth/[...nextauth]`
NextAuth handlers (sign-in, callbacks, session, sign-out) from `src/auth.ts`.

**Google sign-up needs consent.** A Google sign-in that would create an account is redirected to `/auth/signup?error=ConsentRequired` unless the request carries the `daatan_consent` cookie with the current `LEGAL_LAST_UPDATED` value. The sign-up page sets it (10 minutes) when its box is ticked and the Google button is pressed. Existing accounts are never asked. OIDC (self-host) is not gated.

Email + password sign-in (`POST /api/auth/callback/credentials`) is throttled twice:
- **nginx:** 10 requests/minute per IP, burst 5, `429` on excess (`signin_limit` zone in the prod, staging, combined and local configs under `infra/nginx/`).
- **App (`src/lib/auth/credentials.ts`):** after 10 failed attempts in 15 minutes for one email (trimmed, lower-cased), further attempts for that email fail without a password check until the window ends. A throttled attempt returns the same `CredentialsSignin` failure as a wrong password, for known and unknown emails alike. A successful sign-in resets the count. The counter is in-memory, per app process.

An account that still has to confirm its address gets `code=email_not_verified` in the failure, only when the password was right. Accounts created before this requirement, and Google sign-in, are not affected.

**Ending sessions.** A password reset raises `users.session_version`. The `jwt` callback (`src/lib/auth/session-token.ts`) compares it on every session check and ends sessions signed in under an older value, at their next request. This costs one primary-key read per check (when the 5-minute profile cache is due for a re-read, the same query serves both).

### `POST /api/auth/verify-email`
**Body** `{ email, token }`. Confirms the address with the token from the sign-up email (valid 24 h, single use). `400` when the link is expired, used or unknown. The emailed link opens `/auth/verify-email`, which posts here on a button press. Rate-limited to 20 requests/hour per IP.

### `POST /api/auth/resend-verification`
**Body** `{ email }`. Sends a new link if that account is waiting for one; answers `200 { ok: true }` in every case. Rate-limited to 5 requests/hour per IP and 3/hour per address.

### `POST /api/auth/signup`
Register a new account with email + password. **Body** `{ name, email, password, acceptedTerms, invite? }`; `400` unless `acceptedTerms` is `true`. The account records `termsAcceptedAt` and `termsVersion` (the server's `LEGAL_LAST_UPDATED`). Rate-limited to 5 requests/hour per IP. `403` when the email domain is not in `ALLOWED_EMAIL_DOMAINS` (self-host; no-op when unset), and — when open signup is off (self-host without `SELF_HOST_OPEN_SIGNUP`) — `403 Signup is invite-only` unless `invite` is a valid single-use invite token (see `/api/admin/invites`). `201` answers `{ id, name, email, username, verificationRequired, emailSent }`. With a mail provider configured (`RESEND_API_KEY`) the new account must confirm its address before email + password sign-in works; `emailSent: false` means the account exists but the link could not be sent. Without a provider nothing is asked for.

### `POST /api/auth/forgot-password`
Send a password reset email. Rate-limited to 5 requests/hour per IP. Always returns 200 to prevent email enumeration.

### `POST /api/auth/reset-password`
Reset password using a token from the reset email (single use). Also confirms the address and ends the account's existing sessions. **Body** `{ email, token, password }`. Rate-limited to 5 requests/hour per IP.

---

## Account

### `DELETE /api/account` — Auth
Delete the authenticated user's account and all associated data.

### `POST /api/account/forget-history` — Auth
"Forget History" (daatan#1701): detach the user from their own commitments (`userId` → null) and reset their derived scoring fields to schema defaults; other users' scores are untouched. `400` while any of the user's commitments sits on a forecast that isn't resolved/void/unresolvable.
