# DAATAN Forecasts - End-to-End Flow

> Implementation reference for the core Forecasts feature.
> See [GLOSSARY.md](./GLOSSARY.md) for terminology.

---

## Overview

```
[News Anchor] → [Forecast Draft] → [Define Outcome] → [Set Confidence] → [Active] → [Resolution]
```

---

## Step 1: Select News Anchor

### User Action
Pick a specific news story/event to attach the forecast to.

### System Requirements
- Create or reuse a `NewsAnchor` (dedupe/canonicalize if needed)
- Store snapshot of key fields so context won't drift if article changes:
  - `title`
  - `source`
  - `published_at`
  - `url_hash`

---

### Express create (URL + text)

The AI express flow (`src/lib/llm/expressPrediction.ts`) accepts free text, a bare
URL, **or a URL pasted alongside text** in a single field. A source link found
*anywhere* in the input (`extractFirstUrl`) is always used as the news anchor —
the user's link is never silently replaced by a search-engine result. If the page
can't be scraped (paywall, bot-blocking, non-HTTPS), the anchor is still built from
the URL's domain plus the user's own text, and the Oracul search is used only to
attach *related* links, never to pick the anchor. Only fully text-only input (no
URL) can raise `NoArticlesFoundError`.

The generated resolution deadline targets the topic's **natural resolution point**
(e.g. the election date), falling back to end-of-year only when no such date exists
— see the `express-prediction` prompt (served from git: `PROMPTS` in
`src/lib/llm/bedrock-prompts.ts`, mirrored in `prompts/express-prediction.txt`).

Other express-flow behaviour:

- **Pasted market links (#1545).** A Polymarket/Kalshi URL is recognised and the
  forecast is linked to that market (`externalMarketId`); its live price is fed to
  the draft and to "Guess Chances" as an explicit prior alongside news search, and
  the review screen shows a "Linked Market" card. If the market can't be resolved,
  the URL falls back to ordinary link handling.
- **Date basis (#1706).** The model reports `dateBasis` (`explicit_in_claim` /
  `from_sources` / `assumed`); an assumed date that isn't one of the prompt's own
  default horizons shows a warning on the review screen, and a claim/deadline
  mismatch is surfaced there too. When the first draft's date is `assumed`, one
  extra Gemini-on-Vertex call with Google Search grounding
  (`src/lib/llm/groundedDateLookup.ts`) looks up the deciding event's date and the
  draft is regenerated with it; any failure keeps the first draft.
- **Hidden assumptions (#1744).** Prompt rule 1a makes the model state unstated
  premises as explicit conditions rather than baking them in.
- **Author's direction kept (#1807).** Prompt rule 1b: a negative prediction stays a
  "will not" claim, and YES means the claim as written is true.
- **Rules checks (#1813, #1803).** After the draft, the `rules-direction` check verifies a
  binary forecast's rules (it runs in parallel with the author's localized preview since
  #1890 C; if it rewrites the rules, only the rules are re-translated, falling back to
  English on failure) resolve YES when the claim is true; inverted rules get a rewrite
  used only if a second check agrees, otherwise the review screen warns (bots skip). Prompt
  rule 9a stops rules from resolving on a weaker event (announcement, intent, partial step)
  than the claim; the `rules-strength` judge runs in **shadow** and only records its verdict
  on the creation attempt. See [docs/PROMPTS.md](./docs/PROMPTS.md).
- **Moderation and the date lookup beside search (#1890).** Moderation runs in parallel
  with query extraction and search and is awaited before drafting. The grounded-date
  lookup starts at the same moment, on the author's input (not for a bare URL), and is
  aborted when the first draft has its date or the attempt ends first (moderation
  reject, no articles, an error, the client leaving). Per-stage timings are stored in
  `forecast_creation_attempts.details.stageTimings`.
- **Probability suggestion (#1777, #1784, #1806).** The draft's `probabilitySuggestion` may
  be `null` (the model abstains instead of hedging to 50); when the model declines, the form
  shows a fixed "not enough information" heading with the model's reasoning underneath.
  Editing the claim on the review screen clears the suggestion.
- **Born-true check (#1748, every creation path via `createForecast` in `src/lib/services/forecast.ts`).** Right after creation, the resolution-research leg
  (`src/lib/services/bornTrueCheck.ts`) runs asynchronously and posts a Telegram
  review row if the claim is already decisively true/false.
- **Creation-time estimate (#1777, #1783).** Once an ACTIVE, public, binary forecast is
  temporally classified, a real Oracul estimate runs (`oracle_call_logs` source
  `creation-estimate`); it is scheduled from create, publish and approve, and the run gates
  on `classifiedAt`, so whichever trigger sees both does it once.
- **Card headline (#1814).** A short self-contained headline is generated from the claim
  (fire-and-forget) for the feed card; the claim stays canonical. See
  [docs/LLM_ARCHITECTURE.md](./docs/LLM_ARCHITECTURE.md) "Card headline".

## Step 2: Write Forecast (Draft)

### User Action
- Enter a short, testable forecast statement (`claim_text`)
- Optionally add details/conditions (`details_text`)
- Add up to 5 tags (auto-suggested; the old free-text "domain" is deprecated — `Prediction` has no domain column)
  - At creation (the form and both bot paths) a forecast whose text has Israeli context and election, coalition or government-formation wording gets the canonical `Israeli Elections 2026` tag in place of the generic `Elections` one, whatever the model suggested (`withIsraeliElectionsTag` in `src/lib/forecast-tags.ts`, #2474)

### System Storage (Minimum)
```
Prediction {
  status: "draft"
  author_user_id: string
  news_anchor_id: string
  claim_text: string
  details_text?: string
  tags: Tag[]
}
```

### Validation
- `claim_text` required (minimum length)
- Soft warning if statement is too vague or missing time-bound aspect

---

## Step 3: Define Outcome Type + Deadline

### User Action
1. Choose `outcome_type`:
   - **Binary** — will happen / won't happen
   - **Multiple Choice** — one option out of N
   - **Numeric Threshold** — metric crosses a defined value

2. Set `resolve_by_datetime` (deadline for resolution)

### System Storage
```
Prediction {
  ...
  outcome_type: "binary" | "multiple_choice" | "numeric_threshold"
  outcome_payload: object  // type-specific data
  resolve_by_datetime: datetime
  resolution_rules: string  // default: "resolved by official/reliable sources"
}
```

### Validation
| Type | Rules |
| ---- | ----- |
| All | `resolve_by_datetime` must be in the future |
| All | `resolutionRules` at least 30 characters — on create, update, publish and in the wizard (#1874) |
| Multiple Choice | Min 2 options, no duplicates |
| Numeric | Valid number + defined metric/source |

---

## Step 4: Set Confidence + Publish (Lock)

### User Action
1. Set a confidence value:
   - **Binary**: drag the gauge needle or use the slider (-100 = certain NO → +100 = certain YES)
   - **Multiple Choice**: select an option and set a confidence level (1–100)
2. Press **Commit Forecast**

### System Requirements (Atomic Transaction)
1. Create `Commitment`:
   ```
   Commitment {
     prediction_id: string
     user_id: string
     cu_committed: number  // stores confidence value (-100..100 for BINARY, 1..100 for MC)
     rs_snapshot: number   // RS at commit time
     binary_choice: boolean | null  // derived server-side from sign of confidence
     // also snapshotted: community/AI probability and linked-market price at commit time
   }
   ```
2. Update Prediction:
   ```
   Prediction {
     status: "active"          // set on publish (POST /api/forecasts/[id]/publish)
     published_at: datetime    // set on publish
     locked_at: datetime       // set by the first commitment
   }
   ```

### Rule
**After publish, prediction is immutable for its author** — no edits to claim, details, rules, deadline or options once it is `ACTIVE`/`PENDING`/`PENDING_APPROVAL` or locked. Admins can still edit core fields (`PATCH /api/forecasts/[id]`).

---

## Step 5: Forecast Page + Lifecycle

### Forecast Page Display
- News Anchor (with snapshot)
- Prediction text + details
- Outcome definition (Binary/MC/Numeric)
- Resolve-by deadline
- Commitment details (confidence %) — `cuCommitted` is the underlying
  DB field name (a holdover from the original CU-staking design, see
  `.kiro/specs/prediction-commitment/`), but no "CU" label is ever shown to users; the UI
  always converts it to a confidence percentage
- Tags (displayed as colored pills on forecast cards)

### Editing Forecasts
- Admins can edit any forecast; authors can edit their drafts (and non-core fields such as tags after publish)
- Edit page at `/forecasts/[id]/edit` with form for:
  - Claim text, details, category, resolution rules, deadline
- Only changed fields are sent in the PATCH request
- Edit buttons on forecast cards and detail pages link directly to the editor

**Author-language editing.** A non-English author edits the forecast in their *own* language; the English canonical text is derived/normalized behind the scenes rather than typed by the author (see `src/lib/services/forecast.ts`, `src/lib/services/translation.ts`, and `EditForecastClient.tsx`). The forecast URL stays stable across edits — editing does not mint a new slug/id. Likewise, the express-create flow shows its preview in the author's original language.

### Feed Filtering
The feed (`src/components/feed/ForecastFeed.tsx`, one component on `/`, `/forecasts` and their locale paths, #2418) supports status filters, tag filters and sorting, all persisted in URL query params:
1. **Status** — Open, Closing Soon, Awaiting Resolution, Resolved, All. Beside them, admins and approvers (not on self-host) see "Needs Review", a link to `/admin/approvals` rather than a filter: drafts awaiting approval are private, so the public feed can't list them (#2610)
2. **Tags** — multi-select topic chips (e.g. `?tags=AI,Crypto`), always visible on both feeds, `/` and `/forecasts`, through the shared `TopicFilter` (`src/components/feed/`, #2330)
   - Tags filter uses OR logic: predictions matching *any* selected tag are shown
   - Order (`orderTopics` in `src/lib/topics.ts`): the picked topics first, then the rest by open forecasts, most first; a topic with no open forecasts is hidden unless picked
   - Topic names are translated (`topics.names` in `messages/*.json`, keyed by slug); other tags show as stored. `GET /api/forecasts?tags=` matches by slug, so case and spacing don't matter
   - Standard tags (`STANDARD_TAGS` in `src/lib/constants.ts`): Politics, Geopolitics, Economy, Technology, AI, Crypto, Sports, Entertainment, Science, Climate, Health, Business, Conflict, Elections, US Politics, Europe, Middle East, Asia, Energy, Space, Israeli Elections 2026
3. **Sort** — Newest, By Deadline, Most Staked (`cu`), Last Updated (`?sortBy=`, `?sortOrder=`)

Filter state is persisted in the URL (e.g. `?status=RESOLVED&tags=AI,Crypto`) so filters survive page refresh and can be shared via link. The tag selection is also remembered across visits (#2209), as one selection shared by both feeds since #2330 (`useRememberedTopics`): on the account (`users.feed_tags`, `PATCH /api/user/preferences`) for signed-in users, in `localStorage` for guests. It is applied only when the URL names no tags, and written only on an explicit toggle/clear, so opening a shared `?tags=` link never overwrites the saved topics.

### Prediction Statuses

| Status | Description |
| ------ | ----------- |
| `draft` | Created, not published |
| `active` | Published, accepting commitments |
| `pending` | Deadline passed, awaiting resolution |
| `pending_approval` | Bot-created, awaiting human review |
| `resolved_correct` | Resolved as correct |
| `resolved_wrong` | Resolved as wrong |
| `void` | Invalidated |
| `unresolvable` | Cannot be determined |

---

## Step 6: Resolution Trigger

Resolution starts when:
1. `resolve_by_datetime` arrives (the `transition-expired-predictions` cron, every 15 min, moves `active` → `pending`). A date-only deadline (stored as 23:59 UTC) ends at **midnight in Israel** at the end of that date, 2–3 h before the stamp; any other stamp is an exact time (`deadlineEndsAt` in `src/lib/utils/date.ts`, daatan#2030), **OR**
2. An earlier authoritative source enables resolution

An edit that moves a `pending` forecast's deadline to one that has not ended puts it back to `active` (daatan#2262, `reopensOnNewDeadline` in `src/lib/services/forecast.ts`): staking reopens and it leaves Awaiting Resolution. Since #2535 this happens only when the stored deadline had already ended: a forecast that is `pending` before its deadline was closed for stakes by an admin (daatan#2534) and stays closed through any edit. A retro simulation stays as it is.

---

## Step 7: Who Resolves

**Core Version:**
- System/moderator resolves based on defined rules and evidence (users with the `RESOLVER` or `ADMIN` role, via the resolution form on the forecast page)
- An "AI Research" action (`POST /api/forecasts/[id]/research`) drafts an outcome and evidence links for the resolver to review
- No community voting in core implementation

---

## Step 8: Resolution Action

### System Storage
```
Prediction {
  resolution_outcome: "correct" | "wrong" | "void" | "unresolvable"
  evidence_links: string[]  // optional in the API/UI
  resolved_at: datetime
  status: "resolved_correct" | "resolved_wrong" | "void" | "unresolvable"
}
```

---

## Resolution Rules (Core)

### Evidence Requirements
- Evidence links are **expected** for every resolution; note the API (`resolvePredictionSchema`) and the resolution form accept an empty list, so this is policy, not enforced
- Source priority: `official data > reputable news`

### Decision Logic

| Situation | Outcome |
| --------- | ------- |
| Clear evidence supports prediction | `correct` |
| Clear evidence contradicts prediction | `wrong` |
| Conflicting reliable sources, cannot decide | `unresolvable` |
| Deadline passed + no reliable data (within grace window) | `unresolvable` |
| Prediction canceled/invalidated (rule issues, broken anchor, abuse) | `void` |

---

## Brier Score + RS Effects

Resolution computes a Brier score for each commitment and awards or deducts RS accordingly.

**Probability mapping:**
- Binary: `p = (confidence + 100) / 200`  (so -100 → 0.0, 0 → 0.5, +100 → 1.0)
- Multiple Choice: `p = confidence / 100`

**ΔRS formula:** `rsChange = round((0.25 − brierScore) × 100)`
where `brierScore = (p − outcome)²` and outcome is 1 if the committed direction was correct, 0 otherwise.

| Outcome | RS Effect |
| ------- | --------- |
| `correct` (confident) | Up to +25 RS (perfect score) |
| `wrong` (confident) | Down to -75 RS |
| `neutral (50%)` | ±0 RS regardless of outcome |
| `void` | No RS change (brierScore not stored) |
| `unresolvable` | No RS change |

The same resolution transaction also updates ELO (`User.eloRating`, the rating shown to users since #1764) and the other scoring systems — see [`docs/SCORING_SYSTEMS.md`](./docs/SCORING_SYSTEMS.md). RS is still computed but no longer displayed.

---

## Database Schema Reference

See `prisma/schema.prisma` for full schema. Key models:

- `User` — with ELO rating (headline) and RS (Reputation Score)
- `NewsAnchor` — news story snapshot
- `Prediction` — forecast statement
- `Commitment` — confidence value + Brier score result


