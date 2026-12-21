# DAATAN Product Documentation

> Product vision, features, and roadmap for the reputation-based prediction platform.
> Last updated: September 2026

---

## Executive Summary

DAATAN is a reputation-based platform that enables users to test their understanding and predictions on news, politics, and current affairs — without money, with long-term accuracy measurement.

**The product doesn't measure profit — it measures understanding.**

| Attribute | Value |
|-----------|-------|
| Product Type | Reputation-based prediction platform |
| Target Market | Israel-first launch, expanding globally |
| Monetization | None (no real money involved) |
| Core Metric | Accuracy over time |

---

## Vision Statement

> "Prove you were right — without shouting into the void."

DAATAN creates a space where authority is earned through accuracy, not exposure. Users build long-term reputation by making testable predictions and being held accountable for their track record.

---

## Target Audience

### Primary Users
- Heavy news consumers
- People with opinions on politics and current affairs
- People who enjoy debates, commentary, and reality analysis

### Secondary Users
- Journalists and commentators
- Independent "experts"
- People who want to build authority through accuracy, not exposure

---

## What DAATAN Is NOT

| ❌ Not This | Why |
|-------------|-----|
| Gambling platform | No real money, no cash-out |
| Trading arena | No financial incentives |
| Real-money product | Reputation only |
| Consequence-free game | Every prediction affects track record |
| Engagement-first platform | Accuracy over engagement |

---

## Core Principles

### DO
- Measure accuracy over time
- Preserve track record permanently
- Turn statements into testable predictions
- Enable building authority through results
- Use gamification that serves measurement

### DON'T
- Reward noise over accuracy
- Allow gimmicks without consequences
- Prefer charisma over results
- Involve money or financial incentives

---

## Feature Fit Framework

Every feature must pass ALL checks before implementation:

1. ✅ Does it support long-term accuracy measurement?
2. ✅ Does it preserve or build track record?
3. ✅ Does it avoid financial incentives?
4. ✅ Does it serve measurement over engagement?
5. ✅ Is authority earned, not bought?

**If any check fails → out of scope.**

---

## Core Concepts

### ELO Rating (headline rating)
Since #1764, **ELO is the one rating shown to users**: the profile header, sidebar pill, forecast author line, activity feed and profile OG image all lead with `User.eloRating` (per-tag value when a tag is selected). The other user-facing scores are **Accuracy** and **Brier**, plus the leaderboard's **Peer Score** and **AI Score** columns (#2130); the leaderboard opens sorted by Brier and ranks only users with at least 5 resolved forecasts (#2187). Glicko, RS, truth scores and ROI are still computed but hidden. See [`docs/SCORING_SYSTEMS.md`](./docs/SCORING_SYSTEMS.md).

### Reputation Score (RS)
A user's long-term credibility/accuracy score based on past resolved predictions. Updates over time in an ELO-like way (expected outcome vs. actual outcome). Can increase or decrease (including becoming negative). Still computed (`User.rs`), but no longer displayed since ELO became the headline rating.

### Confidence Units (CU)
As implemented, a commitment carries a **confidence value from −100 to +100** (stored in `Commitment.cuCommitted`; the sign picks the side, the magnitude is conviction). There is no CU balance or per-period budget. Confidence:
- Has no monetary value
- Cannot be transferred
- Cannot be bought

### Prediction Weight
The influence/strength of a specific prediction in scoring/visibility calculations.

**Formula:** `Weight = RS × CU` (design concept — current scoring does not compute a combined weight; see [`docs/SCORING_SYSTEMS.md`](./docs/SCORING_SYSTEMS.md))

---

## Prediction System

### Prediction Types

| Type | Description | Example |
|------|-------------|---------|
| Binary | Will happen / Won't happen | "Bitcoin will exceed $100k by Dec 2026" |
| Multiple Choice | One option out of N | "Who will win the election: A, B, or C?" |
| Numeric Threshold | Metric crosses a value | "Unemployment will drop below 5%" |

### Prediction Lifecycle

```
[News Anchor] → [Draft] → [Define Outcome] → [Commit Confidence] → [Active] → [Resolution]
```

1. **Select News Anchor** — Pick a news story to attach the prediction to
2. **Write Prediction** — Create a testable forecast statement
3. **Define Outcome** — Choose type (binary/MC/numeric) and deadline
4. **Publish + Commit** — Publish, then commit a confidence value (−100..+100)
5. **Resolution** — System/moderator resolves based on evidence

### Resolution Outcomes

There is no lockable CU balance to unlock/refund — confidence is a Brier-scored
input, not staked currency. See [`docs/SCORING_SYSTEMS.md`](./docs/SCORING_SYSTEMS.md)
for the full formulas.

| Outcome | Description | Scoring Effect |
|---------|-------------|-----------|
| Correct | Prediction happened | Brier score vs. confidence; RS, Glicko-2, and ELO all update (can be + or −) |
| Wrong | Prediction did not happen | Same pipeline as Correct, scored against the opposite outcome |
| Void | Canceled/invalidated | No scoring effect — RS, Glicko-2, ELO all untouched |
| Unresolvable | Cannot be determined | No scoring effect — RS, Glicko-2, ELO all untouched |

---

## Current Features (November 2026)

Shipped on `main` for the SaaS edition; pointers to the owning code or doc:

- **Creation** — Express (type an idea; the AI drafts claim, deadline, resolution rules and tags from a web/news search), reviewed in the step wizard (`src/components/forecasts/ForecastWizard.tsx`). The separate Manual mode was removed (#2068): `/forecasts/new` redirects to `/create`, and the wizard on its own is the create path only when AI features are off (self-host). See [FORECASTS_FLOW.md](./FORECASTS_FLOW.md).
- **Prediction-market links** — Polymarket/Kalshi markets can be imported in the wizard or pasted into Express (#1545); the linked market's live price is shown on the forecast and fed to the AI as a prior. Linked prices refresh hourly (on the production GCE VM the `daatan-market-sync.timer`; on the AWS box EventBridge Scheduler → SSM, `terraform/market_sync_schedule.tf`, #2325, `DISABLED` since the 2026-12-07 move to Google Cloud; the GitHub `external-market-sync.yml` workflow is a manual trigger only, its cron having run only ~3×/day).
- **Publish as Daatan** — admins can publish a forecast with Daatan shown as the author; the admin stays recorded as the creator, visible to admins only (#2302). Such forecasts are an Organization in JSON-LD and show no ELO on the author line (#2305).
- **Landing page** — lives at `/home` (`/home-v5` 301-redirects there, #2222); first-time anonymous visitors get it served at `/` in place (rewrite, not redirect); the feed takes over once they open Forecasts (#1840). See [docs/SEO.md](./docs/SEO.md).
- **Card headlines** — feed cards show a short AI-written headline above the claim; the claim stays canonical (#1814).
- **Evidence estimate** (labelled "AI estimate" before #1790) — each forecast gets a calibrated probability from the Oracul evidence pool, starting at creation (#1777), with a line saying what it rests on (N sources / model estimate / no sources yet, #1806), plus a multi-model AI panel with its own leaderboard (`/leaderboard/ai`). The first estimate appears on the forecast page without a reload (#2348). The probability gauge's legend shows the linked market's price beside Community, You and AI, with a "What do these numbers mean?" disclosure (#2326). The "Every article" button opens an expanded chart with every article the Oracul read shown as a dot (#2309).
- **Ratings** — ELO headline rating, Accuracy and Brier (#1764), Peer/AI Score columns (#2130); global and per-tag leaderboards with sortable column headers, opening on Brier; users with fewer than 5 resolved forecasts are listed unranked with a "low sample" badge (#2187). One board switcher links the Forecasters, AI models, Sources and Showdown boards (#2258); Showdown (`/leaderboard/versus`, experimental, noindex) compares People, the Oracul, Experts and the Market as one forecaster each, on resolved forecasts they all called (#2270).
- **Feed and cards** — a logged-in viewer's card shows their own forecast ("You: 70%" or the chosen option, #2208); both feeds (`/` and `/forecasts`) have always-visible, multi-select, translated topic chips sharing one selection, remembered per account or browser (#2209, #2331); the Activity sidebar item is hidden from logged-out visitors (the page stays public, #2206).
- **Sources leaderboard** — public at `/leaderboard/sources` (#1588); defaults to outlets, sortable columns, topic (tag) chips (#1897, #1917), only for topics that rank somebody in the open view (#2615); sources with fewer than 4 scored predictions are hidden from the public board, which says how many it hides ("+ N more … not ranked yet", #2181); newsroom and wire-service bylines stay on the authors board with a "Desk" badge (#2042). It shares the user leaderboard's table, column hints and metric legend (Skill, Brier — lower is better, Predictions, "vs coin flip"; the authors view adds "Source confidence", renamed from "Takes a side" in #2306); rank always counts from the best, so a worst-first sort shows the worst with the highest number. The AI panel board uses the same layout. Per-source pages at `/sources/[name]` (rebuilt in #2321) show an "Accuracy" grade and a "Head-to-head rank" (#2342), the outlet's logo (#2344) and who it is (#2346), a Wikipedia link where one exists (#2350), "Calls before the outcome" (#2343), the forecasts it covered, the scored authors and a per-topic track record (also on author pages, #1928); every source name on a forecast links to its page (#2299). Pundit pages are at `/authors/[author]`.
- **Who foresaw it?** — `/who-foresaw` (SaaS-only): events that already happened and which sources said a week or more before that they would, with the Oracul's number a week before (#2234); a retro-only source board at `/who-foresaw/sources` (#2278). The hub is indexed; event pages and the source board are noindex. Events are approved retro simulations from the daily generator (`retro-simulations.yml`, see [docs/RETRO_SIMULATIONS.md](./docs/RETRO_SIMULATIONS.md)).
- **Retroanalysis case studies** — `/retroanalysis` (SaaS-only): Ukraine 2022, Israel 2022 election (E02) and Energy 2022 (E03, Brent + TTF, #1882) reports rating what commentators said before the outcome (#1765–#1773); each Method section links the study's `pool.csv` (#1916); index and reports translated to Hebrew and Russian (#1906, #1914), served at `/he/…`, `/ru/…` and `/eo/…`; the en, he and ru copies are in the sitemap with hreflang (#2250, see [docs/SEO.md](./docs/SEO.md)).
- **Forget History** — in Settings, a user can detach themselves from their own already-resolved commitments without deleting the rows (so other users' scoring is unchanged); refused while they hold a commitment on an unresolved forecast (#1701, #1724). `POST /api/account/forget-history`.
- **Resolution** — AI resolution research plus moderator/resolver adjudication on the forecast page. Admins can revert a mistaken resolution, with a required reason (#2105–#2107, `POST /api/admin/forecasts/[id]/unresolve`).
- **Social** — comments with reactions, share cards (OG images), notifications (in-app, email, browser push, Telegram).
- **Languages** — English, Hebrew (RTL, sidebar mirrored, #1893), Russian, Esperanto.
- **Elections** — the separate `elections.daatan.com` app (Daatan/elections), linked from the sidebar and the landing page. The old in-app `/elections` matrix was removed; `/elections` (and `/<locale>/elections`) now 301-redirect there (#2011).
- **Android app** — TWA wrapper in `android/` (Play Store listing: `android/STORE_LISTING.md`).

---

## Feature Roadmap

### Phase 1: Core Web App (Weeks 1-4)
- ✅ User authentication (Google OAuth)
- ✅ Basic prediction creation
- ✅ Prediction feed
- ✅ LLM-assisted prediction creation
- ✅ One-click prediction flow
- ✅ Coin economy basics (superseded: confidence is a −100..+100 value, no coin balance)
- ✅ Personal leaderboards

### Phase 2: Widget & Sharing (Weeks 5-8)
- ⏳ Embeddable widget for publishers
- ✅ Sharing cards with OG images
- ⏳ Social platform integrations
- ⏳ Invite to bet functionality

### Phase 3: Adjudication & Pilot (Weeks 9-12)
- ✅ AI evidence-sourcing pipeline (Oracul evidence pool, AI resolution research)
- ✅ Human adjudication UI (moderator/resolver resolution on the forecast page)
- ⏳ Publisher pilot program
- ⏳ Feedback iteration

---

## Success Metrics

| Metric | Description | Target |
|--------|-------------|--------|
| Activation | % of viewers who create a prediction | 2-5% |
| Retention | 7/30-day DAU/MAU for active predictors | TBD |
| Engagement | Predictions per active user per week | TBD |
| Virality | Share-to-signup conversion rate | TBD |
| Quality | Average user calibration score (Brier) | Lower = better |
| Adjudication | % resolved without dispute | >95% |

---

## User Journey

### New User Flow
1. Discover DAATAN (via shared prediction, widget, or direct)
2. Sign in (Google or email/password)
3. Browse prediction feed
4. Create first prediction or commit to existing one
5. Build reputation over time

### Power User Flow
1. Monitor news for prediction opportunities
2. Create well-researched predictions
3. Commit with calibrated confidence across predictions
4. Track ELO growth over time
5. Build domain expertise (e.g., "Top Middle East Predictor")
6. Share predictions to build following

---

## Gamification Elements

### Serving Measurement (Allowed)
- ELO rating display (headline), plus Accuracy and Brier
- Domain-specific leaderboards
- Accuracy badges
- Streak tracking (for engagement, not scoring)
- Historical accuracy charts

### Out of Scope (Not Allowed)
- Momentary leaderboards without cumulative meaning
- Rewards that don't reflect accuracy
- Features that prioritize engagement over measurement
- Any form of real-money rewards

---

## Content Guidelines

### Allowed Topics
- Politics and elections
- Economics and markets
- Sports outcomes
- Technology predictions
- Current affairs

### Moderation Approach
- Evidence-based resolution
- Human review for disputes
- Void mechanism for problematic predictions
- Unresolvable status for ambiguous outcomes

---

## Environments

| Environment | URL | Purpose |
|-------------|-----|---------|
| Production | https://daatan.com | Live users |
| Staging | https://staging.daatan.com | Testing before production |
| Local | http://localhost:3000 | Development |

---

## Navigation (UI note)

On mobile, the header search icon opens an inline search field in the top bar — it does **not** open the left navigation drawer. See `src/components/Sidebar.tsx`.

---

## Related Documentation

- [DAATAN_CORE.md](./DAATAN_CORE.md) — Source of Truth (vision and principles)
- [Glossary](https://github.com/Daatan/docs/blob/main/glossary.md) — Terminology definitions (lives in the shared docs repo)
- [FORECASTS_FLOW.md](./FORECASTS_FLOW.md) — Prediction system implementation
- [GitHub Issues](https://github.com/Daatan/daatan/issues) — Development tasks and priorities (`P1`/`P2`/`P3`/`icebox` labels)
- [TECH.md](./TECH.md) — Technical architecture, infrastructure, and project structure
- [docs/DEPLOYMENT.md](./docs/DEPLOYMENT.md) — Deployment procedures and operations (canonical)
