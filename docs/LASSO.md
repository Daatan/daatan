# LASSO — LLM AS SOurce

**Status:** live in production since v1.50.0 (2026-07-11). Estimate → chart → score →
rank, all shipped. Pooling and the Oracul-integration are the open extensions (§10).

> Internally the code still calls this the "AI panel" (`ai_estimates`, `ai-panel.ts`,
> `PANEL_MEMBERS`, `/api/cron/ai-panel`). **LASSO is the project name; "AI panel" is the
> subsystem.** A code-identifier rename is deliberately deferred — it would churn DB
> tables and every call site for no behavioural gain. This doc is the source of truth for
> what the thing *is*.

## What LASSO is (and is not)

Several independent LLMs each estimate a probability for every open forecast. **The name
is the thesis: each LLM is treated AS a candidate SOurce of forecasting signal** — sitting
alongside daatan's other sources (the crowd, linked markets, the Oracul) — and then
*measured* on how good a source it actually is.

The pun is deliberate: statistical **LASSO regression** does feature *selection* — keeping
the predictors that carry signal and shrinking the rest to zero. LASSO-the-system does the
same to models: score each one against real outcomes and learn which to trust, per topic.

Two things it is **not**:

- **Not the Oracul.** The Oracul (TruthMachine) is *one grounded verdict* — it searches,
  weighs evidence by source credibility, and emits a single reasoned probability. LASSO is
  *many unaided priors*, compared. The Oracul is scored inside LASSO as just another
  member (`'oracle'`), so the board answers "does the grounded Oracul beat the raw LLMs?".
- **Not (yet) a source for anything.** An LLM here is a **candidate being measured**, not a
  deployed input. Nothing consumes LASSO's output as a forecasting signal today — not the
  Oracul, not the needle, not any score. It only *earns a track record*. Wiring a proven
  model back in (as the Oracul's prior, say) is a future extension (§10), not the current
  reality.

So LASSO never moves the needle, the gauge, or any user-facing score. It produces
estimates, charts them as an opt-in source, scores them at resolution, and ranks them —
to answer: *do LLM forecasters beat the Oracul, the crowd, or each other, and which one
where?*

---

## 1. What this is not

The panel does **not**:

- write `Prediction.confidence`, `aiCiLow`, or `aiCiHigh`;
- go through `recordEstimate()` (`src/lib/services/context.ts`);
- appear on the `Speedometer` gauge;
- affect ELO, Glicko-2, RS, or any leaderboard.

These exclusions are **structural, not conditional**. `Speedometer` reads only
`aiCiLow`/`aiCiHigh` and the community probability — all columns on `Prediction`, all
written exclusively by `recordEstimate`. Because the panel owns separate tables and
never calls that funnel, no feature flag or code path can leak it into the gauge, the
high-confidence Telegram alert, or `awaitingAiResolution`.

This matters concretely: an ungrounded model will happily emit `97` on a claim with
zero supporting evidence. Routed through `recordEstimate`, that would trip
`awaitingAiResolution` (latches at `>=90` / `<=10`) and fire
`notifyIfCrossedHighConfidence`. The panel must never be able to do this.

---

## 2. Beta scope

| Dimension | Beta | Deferred |
|---|---|---|
| Mode | ungrounded + `grounded-indexer` (off by default, §9a) | vendor-native web search |
| Outcome types | `BINARY` only | `MULTIPLE_CHOICE`, `NUMERIC_THRESHOLD` |
| Pooling | none — chart members individually | log-odds pooling + extremization |
| Members | 4 + 1 control | more, driven by Brier |

Grounded mode is deferred on cost: web search bills **per request** (~$0.005/search on
OpenRouter; Google's grounding is ~6× that), which is 30–300× a token-only call. At
N=300 open forecasts that is ~$180/mo versus ~$6/mo ungrounded. Revisit once
per-member Brier shows whether the ungrounded priors are worth anything at all.

---

## 3. The prompt

Claim + dates + resolution rules. **No article text.** Lives as the `panel-estimate`
prompt in `PROMPTS` (`src/lib/llm/bedrock-prompts.ts`), mirrored in `prompts/panel-estimate.txt`
and hashed in the lock — see [PROMPTS.md](PROMPTS.md).

Deliberately **not** `guess-chances`: that prompt is context-fed (`{{articlesText}}`)
and live on `/api/forecasts/express/guess`, so tuning the panel through it would
silently perturb forecast creation.

- `resolutionRules` is nullable on `Prediction`; it renders as `(none specified)`.
- `null` probability → `AiEstimate.insufficientData`, mirroring
  `ContextSnapshot.insufficientData`.
- All members support `structured_outputs`, so the JSON schema is enforced natively
  rather than steered by a system message (contrast `OracleProvider`).
- Responses are still validated after parsing: a provider that silently ignored
  `response_format` would otherwise poison the series with a plausible number.

### Known weakness

A bare "give me a number" invites round-number anchoring and acquiescence bias
(*"will X happen?"* scores higher than *"will X fail to happen?"* for the same X).
Mitigation, deferred to v2: ask each member the claim **and its negation** and record
`p + p̄`. Deviation from 100 is a per-member coherence score for one extra call.

---

## 4. Trigger: date-hash gating

The only input that changes over a forecast's life is the date. **No article text
reaches the model, so "new source arrived" cannot move the output** — a source-arrival
trigger would pay to resample a constant at `temperature: 0`.

`AiEstimateRun.inputHash` = sha256 of claim + rules + resolveBy + **UTC day** +
promptVersion + roster signature. If the latest run's hash matches, the sweep skips
the forecast entirely. In practice: one call per member per forecast per day.

The hash is at the **run** level, not per member — the date changes for every member at
once, so a run is atomic (all members or none). A unique index on
`(predictionId, inputHash)` makes the cron idempotent under concurrency.

The roster signature is folded in so adding or dropping a member forces a fresh sweep,
rather than producing runs with different member sets under one hash.

`temperature: 0` throughout. Combined with the date gate, an unchanged input yields an
unchanged number — so the chart's step-function carry-forward (which
`ProbabilityChart` already does for the `ai` series) is exactly right rather than an
approximation of resampling noise.

### Why the cron runs twice a day for a once-a-day answer

The second tick is a free no-op — no LLM calls, no writes — whenever the first
succeeded, because the hash is unchanged. It exists purely so a failed tick self-heals
within 12h instead of 24h.

A *partial* run — e.g. the OpenRouter key 401s and only the Bedrock/Vertex members answer —
carries the day's hash but not the full roster (unauthenticated members are never asked,
so no row exists for them). Since v1.53.0 a later same-day sweep **completes it in
place**: only the missing-and-now-askable members are called, and their estimates are
appended to the day's run. This is sound because the estimate is deterministic for the
day — temperature 0 and a date-only prompt mean the appended number is exactly what it
would have been at the run's original instant, the same premise the chart's
step-function carry-forward rests on. Recorded members (including failure-abstentions)
are never re-asked: one call per member per forecast per day stands.

### A useful side effect

A date-only ungrounded estimate *is* a glide: the model's implicit hazard rate as the
deadline approaches. We already compute a glide arithmetically in `requote.yml`
(zero-parameter constant hazard, `origin: 'clock'`). The panel therefore gives us a
**learned** glide to compare against the arithmetic one, and matched-time Brier will
say which is better. This comparison is free.

---

## 5. Roster

`src/lib/llm/registry.ts` (`PANEL_MEMBERS`, daatan#2287). Four members, all on Google: three on Vertex MaaS, one on Vertex, none on Bedrock or OpenRouter (daatan#2458).

| Member | Route | Lineage | Role |
|---|---|---|---|
| `deepseek-ai/deepseek-v4.1-flash-maas` | **vertex-maas** | DeepSeek | was `deepseek.v3.2` on Bedrock until daatan#2458 |
| `google/gemini-3.5-flash-lite` | **vertex** | Google | direct, no OpenRouter markup (daatan#1513); was `google/gemini-2.5-flash` until daatan#1763 |
| `zai-org/glm-5.2-maas` | **vertex-maas** | Zhipu | took the slot of `mistral.mistral-large-3-675b-instruct` on Bedrock (daatan#2458) |
| `google/gemma-4-26b-a4b-it-maas` | **vertex-maas** | Google (26B, 4B active) | **control**; replaced `google.gemma-3-4b-it` on Bedrock (daatan#2458) |

Retired in daatan#2458: `qwen.qwen3-235b-a22b-2507-v1:0` (Bedrock), with no successor. Its
history stays in `AiEstimate` and on the leaderboard under its own id.

> **No OpenAI member.** The gpt-5 lineup on OpenRouter is *reasoning-mandatory* —
> `reasoning: {enabled: false}` returns `HTTP 400 "Reasoning is mandatory for this
> endpoint and cannot be disabled"`, so `gpt-5-mini`/`gpt-5-nano` abstained on 100% of
> calls (confirmed 2026-07-11: all 56 staging rows null). Reasoning models are
> incompatible with this panel by construction — temperature 0, no hidden thinking, one
> cheap integer, a deterministic step-function chart. DeepSeek replaces the OpenAI slot
> as a genuinely independent lineage; a 4B Gemma is a cleaner control than a mini
> frontier model. Every member verified against the live API (`finish=stop`, ~7–8
> completion tokens) before landing. Revisit if OpenAI ships a non-reasoning tier.
>
> **Grok 4.3 on OpenRouter honoured `reasoning: {enabled: false}`** (5–6 tokens observed)
> while it was a member. Bedrock's Grok 4.6/4.7 cannot turn reasoning off, which is why
> Grok left the panel in daatan#2283 (below).
>
> **Vertex Gemini 3 *Flash* is reasoning-mandatory too** (daatan#1763, measured
> 2026-10-03). On Vertex, thought tokens count against `maxOutputTokens`, so a thinking
> model spends the whole 64-token cap thinking and returns no text (`MAX_TOKENS`).
> `gemini-3.8-flash` ignores `thinkingBudget: 0` and rejects `thinkingLevel: MINIMAL`
> (HTTP 400), so it cannot sit on this panel. `gemini-2.5-flash` honoured budget 0 —
> but the client never sent it, so the old member probably abstained from #1513 until
> #1763 (a short-prompt smoke hit `MAX_TOKENS` 3/3; not yet confirmed against prod rows).
> The Vertex member is therefore `gemini-3.5-flash-lite` (no thought tokens at default;
> price-identical to 2.5 Flash), with `thinkingBudget: 0` sent explicitly. A new member:
> its Brier series starts fresh and the roster signature change forces a new sweep. The
> main chain's own model choice is a separate decision (per-stage, `LLM_STAGE_MODELS`).

**daatan#2283 (2026-11-23).** The OpenRouter account ran dry on 2026-11-17 (HTTP 402), and
from 11-18 every DeepSeek, Grok and Gemma call failed: the panel ran on two members, Qwen and
Gemini. OpenRouter is paid from a personal balance, while Bedrock runs on the AWS credits, so
DeepSeek and Gemma moved to Bedrock. Both have no eu-central-1 deployment and run in us-east-1
(`PanelMember.region`). Their ids changed, so both start fresh Brier series. DeepSeek is also
a model upgrade (V3 → V3.2); Gemma keeps its weights. Grok stays on OpenRouter for now:
Bedrock serves only Grok 4.6/4.7, whose reasoning can be set to `low` at the least but never
off, and this panel excludes reasoning models (see above).

The smoke run on 2026-11-23 used the real prompt, 3 claims × 2 repeats per variant:
- `deepseek.v3.2` answered 6/6 with a bare `{"probability": N}`, in 7 output tokens and no
  reasoning block;
- `google.gemma-3-4b-it` answered 6/6, inside a ```json fence (13 tokens), which the parser
  unwraps;
- `global.xai.grok-4.7` rejects `temperature`. On the Brent and Netanyahu claims it spent the
  whole budget on reasoning, at 64 and at 1,024 tokens, with or without `low` effort. It
  answered only the deliberately vague claim, with `null`.

So Grok left the panel, and Mistral Large 3 on Bedrock took its slot. It is another
non-thinking, independent lineage, and it runs on credits. Its smoke run used the same setup
(64 tokens, temperature 0). It answered 6/6 inside a ```json fence (11–16 tokens), returned
`null` on the vague claim, and produced no reasoning. With that, no panel member depends on
OpenRouter any more. The sweep still supports the route (key latch, skip-not-fail without a
key), and the tests keep it covered with a synthetic member.

**daatan#2458 (2026-12-04): the panel leaves AWS.** Part of the AWS exit
(Daatan/platform#69): no panel call may need AWS credentials. Every Bedrock member moved to
Vertex or was retired. The open-weight models run as Vertex *MaaS* (Model as a Service),
through Vertex's OpenAI-compatible endpoint
(`…/locations/global/endpoints/openapi/chat/completions`), with the same service account
and billing as the Gemini member. That is a new route, `vertex-maas`: the `vertex` route
speaks Gemini's `generateContent` only. MaaS models are served only from `global`.

What Vertex serves as MaaS decided the roster (live calls, 2026-12-04):
- **Qwen:** no Qwen3 MaaS model answers (404), so Qwen left the panel without a successor.
- **DeepSeek:** V3.2 is gone (404); V4.1-Flash answers. A model upgrade, so a new member.
- **Mistral:** Large 3 is not MaaS on Vertex. Medium 3 is a Marketplace partner model that
  answers 404 until someone enables it in Model Garden. GLM 5.2 (Zhipu) takes the slot as
  another independent lineage. If Mistral is enabled later, it can come back as a new member.
- **Control:** Vertex has no Gemma 3 MaaS. Gemma 4 26B-A4B (4B active) is the smallest
  Gemma it serves. It is stronger than the 4B it replaces, so watch whether it still
  trails the strong members on Brier; if it doesn't, it no longer works as a control.
- **gpt-oss-120b** (OpenAI open weights) is excluded for the reason Grok 4.7 was: it
  always reasons, even at `reasoning_effort: low`, and on the real prompt it ran out of
  the 64 tokens before answering on 5–7 of 12 calls (`finish_reason: length`).

Reasoning off on this route is `chat_template_kwargs: {enable_thinking: false}`, sent to
every MaaS member. GLM thinks by default, and `"thinking": {"type": "disabled"}` does not
turn it off. The smoke run used the exact request the client sends (real prompt, 6 claims,
temperature 0, 64 tokens, strict schema). All three members answered 6/6, `finish_reason:
stop`, 6–8 output tokens, at most 2.3 s, and `null` on the vague claim. Temperature 0 is not
fully deterministic on MaaS: DeepSeek and GLM gave a different number on a repeat call for
2 of 6 claims. Prices per 1M tokens (input/output): DeepSeek $0.30/$1.20, GLM $1.40/$4.40,
Gemma $0.15/$0.60.

The Bedrock member is not about the $0.23/mo it saves. Every member used to depend on
one third-party credential, and on 2026-07-10 that credential was dead: all 285 calls in
the panel's first real sweep returned 401 and nothing was produced. A member on the
app's own IAM role keeps the panel producing estimates through an OpenRouter outage or a
stale key. Its Bedrock model id differs from the OpenRouter slug, so Brier treats it as a
distinct member — correct, since the weights are the same but the quantization may not be.

Gemini moved to the same posture (daatan#1513): direct Vertex, authenticated with the
app's own Google service account rather than proxied through OpenRouter's
`google-vertex/eu` pin. Same model id family (the roster keeps the `google/` prefix —
see `roster.ts`), but immune to an OpenRouter-wide 401/402
the way the Bedrock member is.

The **control member** is a falsification check: if a deliberately weak model scores
the same Brier as the strong members, the instrument is not measuring anything and a flat
leaderboard is uninterpretable. ~$0.20/mo.

`AiEstimate.model` and `.mode` are plain `String`, never enums — adding a member is one
array entry and no migration.

### Cost

At ~250 input / ~30 output tokens, one call per member per day. Staging reports
**N = 57** open BINARY forecasts (measured 2026-07-09 via a `?dryRun=1` sweep), i.e.
57 × 5 members × 30 days = 8,550 calls/month (five members when measured; four since daatan#2458):

| Scenario | N=57 (measured) | N=300 (hypothetical) |
|---|---|---|
| Reasoning off | **~$1.20/mo** | ~$6/mo |
| Reasoning on (~800 hidden tokens) | ~$11/mo | ~$57/mo |

We send `reasoning: { enabled: false }` and cap `max_tokens` at 64. Gemini prices
`internal_reasoning` at the output rate, so a model that ignores the flag would cost
~9×; the cap turns that into a failed call (→ abstention) rather than a silent bill.
Hidden CoT is also unstored, so it could not explain why a member's line moved, and it
breaks determinism at `temperature: 0`.

### Gotchas

- **`provider.order` is pinned, `allow_fallbacks: false`.** OpenRouter routes one slug
  to different backends with different quantizations (`qwen3-235b` is fp8 on every
  provider, but which fp8 varies). Unpinned, run-to-run variance gets misattributed to
  the model and corrupts the per-member Brier comparison. Tags verified against
  `https://openrouter.ai/api/v1/models/{slug}/endpoints`.
- **The panel never uses `ResilientLLMService`.** That is a *failover* wrapper: it
  would write an `AiEstimate` row labelled `google/gemini-3.5-flash-lite` containing Llama's
  output. `src/lib/llm/panel/client.ts` calls OpenRouter/Bedrock/Vertex/Vertex MaaS
  directly per member, and a failure is recorded as an **abstention**, never as a
  substitution.
- **Dormant only when nothing can authenticate.** A missing OpenRouter key no longer
  stops the panel: the Bedrock and Vertex members run on the app's own IAM role /
  service account, so the sweep proceeds with those members alone. `{dormant: true}`
  (a 200, not a failure) now requires *both* no OpenRouter key *and* no non-OpenRouter
  member. See `isDormant()`.

### AWS/GCP credits: not about cost — about not having a single point of failure

Of the five members when this was first decided, only `qwen3-235b-a22b-2507` existed on
Bedrock (`qwen.qwen3-235b-a22b-2507-v1:0`, eu-central-1). Bedrock carried OpenAI's and
Google's *open-weights* lines (`gpt-oss-*`, `gemma-3-*`), not their flagship API models;
xAI and DeepSeek's own hosted checkpoint were absent entirely. Substituting open-weights cousins
under the same member label would poison the per-member comparison, so DeepSeek, Grok,
and Gemma stayed on OpenRouter — Gemini, whose flagship API *is* a first-party Google
surface, moved to Vertex instead (daatan#1513). That changed in daatan#2283: DeepSeek V3.2,
Gemma 3 4B and Mistral Large 3 (in Grok's place) now run on Bedrock in us-east-1, each as a
new member with a fresh Brier series (see the daatan#2283 note above).

Running Qwen on Bedrock and Gemini on Vertex saves little directly. The reason to do it
is that **every member used to depend on one third-party credential** — and on
2026-07-10 that credential was dead, so all 285 calls in the first real sweep returned
401 and the panel produced nothing. A Bedrock or Vertex member runs on the account's own
credentials and keeps the panel producing data through an OpenRouter outage or a bad
key. Bedrock Converse has no generic reasoning switch, so every Bedrock member must be a
model that doesn't reason (`registry.ts`, `PANEL_PARAMS`); none of them carries the
hidden-token cost risk.

`terraform/bedrock_invoke.tf` grants the app role `bedrock:InvokeModel`, scoped to the
model ids the roster named; no member uses it since daatan#2458, and the grants go with
the AWS account (Daatan/platform#76). The Vertex and Vertex MaaS routes reuse the same
GCP service account as the main LLM chain (daatan#1472). `AiEstimate.model` records the provider's own model id, so
a member that moves between routes is correctly treated as a *different* member for
Brier.

---

## 6. Schema

`AiEstimateRun` + `AiEstimate`, modelled on `ExternalMarketPriceSnapshot` — the
existing precedent for an independent probability series that is charted but drives
nothing.

Member identity is `(model, mode, promptVersion)`. `promptVersion` is a fingerprint of
the prompt template (sha256, 12 chars, `promptVersionOf()` in `ai-panel.ts`) rather than
the prompt lock's hand-bumped `version`, so any edit to the template text forks it. **Change the prompt and prior
Brier scores stop being comparable** — without this column the leaderboard would
silently average two different members.

`elections/prisma/schema.prisma` carries a six-model subset mirror; it needs these
tables too, or a rollup to read. (Not required until the elections mirror charts the
panel — still open, see §10.)

---

## 7. Scoring: matched-time Brier

A human stakes **once**; the panel updates daily. Averaging Brier across all panel
estimates flatters the panel enormously — an estimate made the day before resolution
is nearly free. Published next to human scores, that comparison would be worthless.

Instead `Commitment.aiRunIdAtCommit` pins the run current at commit time, exactly as
`communityProbabilityAtCommit` already pins the crowd and feeds `peerScore` /
`aiScore` at `prediction-resolution.ts`.

**A run FK, not a scalar.** The existing `aiProbabilityAtCommit` is a scalar because
the Oracul *is* one number. The panel is many, and a scalar would collapse it at the
exact instant we capture it, destroying per-model Brier — the entire reason for running
several models. The FK keeps every member's probability recoverable, and lets a member
added in month six be backfilled and scored without migrating `commitments`.

Nulls handle themselves: commits placed before the first run drop out of aggregates
the same way `brierScore` already does (`profile.ts` filters
`{ brierScore: { not: null } }`).

### The sweep is deliberately not gated on commitments

An obvious cost saving is to only estimate forecasts someone has staked on. **Don't.**
Matched-time Brier snapshots the run current at commit time, so a forecast whose first
commit arrives before its first run yields a null `aiRunIdAtCommit` and is permanently
unscoreable. The runs must lead the commits. At ~$6/mo the gate buys nothing and costs
data.

### The Oracul is a free fifth member

The Oracul's needle at commit time is already pinned on the commitment as
`aiProbabilityAtCommit`, so scoring it as a panel member (`model: 'oracle'`) costs
**zero extra calls and zero extra columns**. This answers whether TruthMachine beats
cheap LLMs with no search at all. (Shipped in v1.49.0; the linked market joined as a
second sentinel member, `'market'`, in v1.51.0.)

**Not every needle is the Oracul's (daatan#2271).** `predictions.confidence` is also written by
the LLM fallback and can predate any analysis, and a stake with no needle gets a claim-only LLM
guess afterwards. `Commitment.aiSourceAtCommit` records which; the leaderboard keeps the
`'oracle'` member's rows only where it is `'oracle'`.

---

## 8. UI (shipped in v1.48.0)

`ProbabilityChart.tsx` already renders `community`, `ai` (the Oracul needle), and
`market`. The panel adds member lines.

- **Member lines, one per member. No pooled line.** Pooling is deferred — we do not
  yet know how to weight members, and per-member Brier is what will tell us. Chart what
  was measured, and nothing else.
- **Default off**, behind a user preference (`User.showAiPanel Boolean @default(false)`).
- **Dashed vs solid** carries the "does not move scores" distinction visually, without
  a legend disclaimer nobody reads.
- Expect member lines to render **nearly flat** between date changes. That is the prior
  doing its job, not a rendering bug.
- Same treatment planned for `elections/src/components/CombinedSourcesChart.tsx`
  (still open, §10). The localized forecast routes (`/he/…`, `/ru/…`) load the panel
  behind the same opt-in gate as the canonical route (since v1.53.2). They still omit
  the market line — a gap that predates the panel.

---

## 9. Runner

`GET /api/cron/ai-panel`, triggered by `.github/workflows/ai-panel.yml` at 04:43 and
16:43 UTC (off the hour, off the requote cron at 05:31).

- Selects `status = ACTIVE`, `outcomeType = BINARY`, deadline not passed.
- Up to 4 forecasts at once (`FORECAST_CONCURRENCY`, daatan#2090), up to 3 member calls at
  once per forecast (`MEMBER_CONCURRENCY`), so at most 12 calls are in flight.
- Per forecast: compute hash → skip, or call all members concurrently → write one run.
- **A matching hash with a partial member set triggers a completion pass** (§4): only the
  missing-and-askable members are called and their estimates appended to the day's run
  (`completed-partial` in the summary). If none of the missing members can be asked, the
  forecast stays `skipped`; if all completion calls throw, nothing is appended and the
  next tick retries.
- A failed member call is an **abstention**. If *every* member's call throws, nothing is
  written — otherwise the date gate would suppress retries until tomorrow, turning a bad
  API key into a silent 24h outage. (A run where members deliberately returned `null`
  *is* written: that is real signal.)
- One bad forecast never aborts the sweep.
- **A rejected OpenRouter key (401/403) disables those members for the rest of the
  sweep.** Auth failure is a property of the *shared key*, not of the member: if one
  OpenRouter member 401s they all will, so retrying is guaranteed to fail.
  `PanelAuthError` latches on the first rejection, so a dead key costs at most a
  dozen rejected requests per sweep (the calls already in flight), not one per member per
  forecast.

  It is **scoped to the OpenRouter route.** Bedrock members authenticate with the app's
  IAM role and keep producing — that is the entire reason one exists. Conversely a
  Bedrock `AccessDeniedException` (e.g. `terraform/bedrock_invoke.tf` not yet applied)
  is a plain per-member abstention and must never disable the OpenRouter members.

  Members we cannot authenticate are **not asked, and not recorded as abstentions**: an
  abstention means "the model saw the claim and declined", so writing one for a member
  we never consulted would be a lie in the data.

  The route still answers **502** whenever the key was rejected — even if Bedrock
  members carried the sweep. A dead credential is an incident to fix, not a state to
  tolerate, and `ai-panel.yml` must go red.

  This is the failure that actually happened on staging 2026-07-10: a dead key produced
  57 × 5 = 285 identical `401 "User not found."` warnings, and the cron still answered
  `200 {"ok":true,...,"failed":57}` — the workflow printed "✅ Panel sweep OK". A dead
  credential must not look like a healthy no-op.

  `dormant` (nothing can authenticate at all) stays a **200**: a deliberate state.
- Query params: `?dryRun=1` (build and log prompts, call nothing), `?limit=N`.
  A dry run reports `{written: 0, dryRun: N}` — **never** `written: N`. A dry run that
  claims writes is precisely the output that makes someone trust a dry run they
  shouldn't.
- Does **not** proxy through the Oracul's `/llm`: that endpoint is capped at
  `30/minute` and shares the budget with the user-facing LLM fallback chain.

---

## 9a. Grounded-indexer mode (shipped dormant)

The first grounded variant — **our own news index, not vendor web search**. Scoped
forecasts get two extra members (`mode: 'grounded-indexer'` in
`GROUNDED_PANEL_MEMBERS`): the same DeepSeek/Gemini-Flash-Lite models, same routes and
provider pins as their ungrounded siblings, differing only in mode and prompt — so the
per-model grounded-vs-ungrounded Brier delta isolates exactly what the injected
articles are worth. Grok was deliberately left out (it alone was ~80% of panel token cost),
and Mistral Large 3, which took its slot in daatan#2283, had no grounded twin either;
nor does GLM 5.2, its successor and the priciest member. Qwen's twin left with Qwen
(daatan#2458). The control stays ungrounded (a grounded control would falsify a different
instrument). Costs tokens only, retrieval is our own
pgvector index — roughly **$3–5/mo at the elections scope**, vs ~$60–150/mo for vendor
search at the same cadence.

**Configuration.** `AI_PANEL_GROUNDED_TAG` (e.g. `israeli-elections-2026`) names the tag
whose forecasts get the twins; `NEWS_INDEXER_URL`/`NEWS_INDEXER_API_KEY` must also be
set (they already are, for the context routes). Any piece missing → the panel is exactly
the ungrounded feature: same hashes, same rosters, zero retrieval calls. Unset in prod
and staging until deliberately enabled.

**Retrieval** (`src/lib/llm/panel/context.ts`): one `GET /search?q=<claimText>&limit=5`
against news-indexer per scoped forecast per run — title, source, date and the stored
snippet (first two sentences, ≤400 chars; ~700 tokens for all five). An **empty result
is a real state, not a failure**: the index has nothing relevant, the twins still run
and are told so — that is precisely the day their answer should equal their prior.

**Determinism.** The retrieved set is frozen onto the run
(`AiEstimateRun.contextSnapshot`) and its fingerprint — with the grounded template's
own promptVersion — is folded into the run's input hash. The completion pass (§4)
recomputes the hash **from the stored snapshot first**: on a match it re-asks the
missing twins against byte-identical input and never retrieves again, preserving the
temp-0 appending rationale. Mid-day index churn therefore cannot double-run a forecast.

**Degradation.** Retrieval failure (down, timeout, non-OK) degrades that forecast to
ungrounded-only *for the tick* — the pre-grounding hash and roster, so nothing else
changes. It self-heals: a recovered retrieval computes a different hash and starts a
fresh full-roster run the same day. The one accepted cost: the ungrounded members are
re-asked once (temp-0, same answers) and the day briefly has two runs; charts read
runs in order and commitments pin whichever run was current.

**Identity everywhere.** Member identity was always `(model, mode, promptVersion)`;
this mode makes the axis load-bearing: `ai_member_scores` now carries `mode` (unique
key `(commitmentId, model, mode)`, `'sentinel'` for the oracle/market rows), the
leaderboard groups by it, and chart series/dataKeys are keyed by `(model, mode)`. A
twin charts as its own line — "DeepSeek (news)", a deeper shade of its sibling's hue —
and scores as its own leaderboard row, never averaged with its sibling.

**Prompt.** `panel-estimate-grounded` (in `PROMPTS` in `bedrock-prompts.ts`, mirrored in
`prompts/panel-estimate-grounded.txt` and locked like every other prompt — see
[PROMPTS.md](PROMPTS.md)). It
wraps `{{articlesBlock}}` in an ignore-instructions guard: snippets are third-party
text and occasionally *state* the outcome — that turns the twin into a nowcaster,
which is exactly the regime difference the mode split exists to measure, but it must
never be silently pooled with priors.

---

## 10. Extensions

Shipped: estimate (5-member roster), date-hash-gated cron, opt-in chart, matched-time
Brier, AI-vs-humans leaderboard (`/leaderboard/ai`), grounded-indexer twins (§9a,
dormant until `AI_PANEL_GROUNDED_TAG` is set).

Open, roughly in order of value:

- **Graduate a source (the "AS SOurce" payoff).** Today an LLM is only *measured*. Once
  the leaderboard shows a model reliably beating the crowd on a topic, wire it back in as
  an actual input — most naturally as the **Oracul's ungrounded prior before it searches**,
  or its per-topic best model. This is the reverse of today's wiring (LASSO contains the
  Oracul; here the Oracul would consume LASSO) and it lives in `retro/`, not daatan. It is
  the reason the name is "as SOurce" and not "vs humans" — see the cross-repo note in
  `Daatan/docs/lasso.md`.
- **Pooling** — one blended LASSO line from the members (log-odds median + a fitted
  extremization factor `a`). Deferred until ≥~100 resolutions exist to fit `a` against;
  premature before then, and a plain mean collapses toward 50.
- **Grounded mode, vendor-search variant** — members with vendor-native web search
  (~$180/mo at N=300). The indexer-fed variant shipped first (§9a) at ~1/30th the cost;
  revisit vendor search only if the twins' Brier shows the index's coverage is the
  bottleneck.
- **Negation-coherence check** — ask each member the claim *and* its negation, record
  `p + p̄`; deviation from 100 is a per-member calibration signal for one extra call.
- `MULTIPLE_CHOICE` / `NUMERIC_THRESHOLD` outcome types (today: `BINARY` only).
- **Elections mirror** — `elections/` needs the `ai_estimate*` tables (a subset mirror) to
  chart LASSO there too.

## 11. Notes & gotchas

- **Migration files keep the old `AI_PANEL.md` path** in their comments
  (`20260715…_ai_panel`, `…_user_show_ai_panel`, `…_ai_member_score`). They are
  checksummed and immutable — editing an applied migration triggers Prisma drift — so the
  historical reference stays. This doc is the live source of truth.
- **Grok 4.3 honoured `reasoning: {enabled: false}`** while it was a member (OpenRouter,
  until daatan#2283) — confirmed on the first real sweep (5–6 completion tokens, not ~800).
  The 64-token cap stays as the guard for any member that ignores its off switch.
- **OpenAI is excluded.** The gpt-5 lineup on OpenRouter is reasoning-mandatory
  (`reasoning: {enabled:false}` → HTTP 400), incompatible with the panel's design; DeepSeek
  and a 4B Gemma control replaced the two OpenAI slots (2026-07-11).
- **CI runs the integration suite** (since v1.65.39, daatan#1285): `deploy.yml` has a
  dedicated `Integration Tests` job running `npm run test:integration` alongside
  Build & Test, so the matched-time FK integration test no longer relies on someone
  running it locally.
- **Partial runs are completed in place** (since v1.53.0 — see §4). A sweep that finds
  the day's run missing roster members appends their estimates once they can be asked
  (`completed-partial` in the sweep summary), so a fixed key fills the same day's hole
  and commitments pinning the partial run become scoreable for the filled members.
  Members that still can't be authenticated keep the forecast quietly `skipped` — a
  deliberate Bedrock-only (no-key) deployment does not report failures. Historical note:
  staging's 1-member run from the 2026-07-10 incident predates the fix and stays
  incomplete (its day has passed).
- **Failed call vs deliberate abstention is an explicit column** (since v1.54.0):
  `ai_estimates.call_failed` is true when the CALL threw (timeout, provider 5xx, IAM) —
  the model never saw the claim — and false on a genuine "too vague" null. Pre-existing
  rows were backfilled by the old latency-IS-NULL inference. Day-one staging data shows
  why it matters: DeepSeek's 19 nulls were all transport failures (pinned single
  provider), Grok's 23 were genuine declines — provider reliability must not blend into
  model calibration.
- **`ai_member_scores` stores `promptVersion`** (since v1.52.0; null for the
  `'oracle'`/`'market'` sentinels) and the leaderboard groups by
  `(model, mode, promptVersion)` (`ai-panel-leaderboard.ts`), so a prompt change forks a member's board row instead of
  silently averaging two incomparable series — closing the gap §6 warns about. Rows
  are labelled with a fingerprint suffix only when a model actually spans versions.
- **A retired member keeps its board row, marked** (daatan#2285). The short label is keyed
  by model prefix, so a member and its replacement share one (two "Gemini" rows:
  `google/gemini-2.5-flash` and `google/gemini-3.5-flash-lite`). A row whose (model, mode)
  is off the current roster gets a translated "retired" badge, and where another model
  shares its label it also shows its model id (`Gemini · google/gemini-2.5-flash`), so two
  retired models with one label read apart too. The current member keeps the plain label.
  The forecast chart marks the same case as `(legacy)` (`ai-panel-read.ts`).
- OpenRouter prices were verified live 2026-07-09/11; they move.
