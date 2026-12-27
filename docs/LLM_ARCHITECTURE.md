# LLM Architecture & Fallback Strategy

## Overview

The application uses a **Resilient LLM Service** that abstracts the underlying AI providers. This ensures high availability by automatically falling back to secondary providers if the primary one fails.

## Provider Chain

The main `llmService` tries providers in this order; each leg is **registered only when it's configured**, so a call is never single-provider in practice. The fallbacks are deliberately cross-vendor — a Google/Gemini outage does not take down the OpenRouter Llama leg (the Oracul's AWS Bedrock leg was the other non-Google fallback until it was dropped on 2026-12-13, see 3 below).

1.  **Primary**: **Gemini via Vertex AI** (chain default `gemini-3.8-flash`; every stage has its own `primary` in `registry.ts` and runs `gemini-3.8-flash` or `gemini-3.5-flash-lite`) — #1472
    *   Vertex stops serving 2.5 on 2027-03-31. Every stage has moved off it, each after its eval passed (#1763, 2026-12-22 to 2026-12-25; a test keeps it so), and the chain default moved last, on 2026-12-25. A bot whose `modelPreference` names a Gemini 1.x or 2.x model gets the chain default.
    *   Same model and the same schemas as the leg below; only the **billing surface** differs. Google is forcing the Gemini *Developer* API from Postpay to **Prepay** (deadline **2026-09-14**), which introduces a prepaid balance that can hit zero and stop extraction. Vertex (`aiplatform.googleapis.com`) stays on GCP Postpay and draws the credits billing account directly, so there is no balance to keep funded.
    *   Registered only when all of `GOOGLE_VERTEX_PROJECT_ID`, `GOOGLE_VERTEX_CLIENT_EMAIL` and `GOOGLE_VERTEX_PRIVATE_KEY` are set (`GOOGLE_VERTEX_LOCATION` defaults to `global`). All-or-nothing: no call can succeed without all three (the project id is part of the endpoint, the email and key sign the token), so `vertexEnv()` returns null on a partial set and **no leg is registered**. A half-configured service account behaves exactly like an unconfigured one, rather than adding a leg that fails every call.
    *   **REST, not an SDK** (`src/lib/llm/providers/vertex.ts`). Vertex accepts the identical `responseMimeType`/`responseSchema` generation config, so every existing `Schema` in `llm/schemas/`, `llm/gemini.ts`, moderation, the bots and the temporal classifier carries over untouched — the migration needs **no** `@google/generative-ai` → Vertex-SDK swap across call sites. Auth is a service-account JWT exchanged for a `cloud-platform` access token by `src/lib/services/google-auth.ts`, the same mechanism `indexnow.ts` has used for the Indexing API all along (tokens cached per email+scope; the exchange is two round-trips and an RSA signature, far too expensive per call).

2.  **Fallback 0**: **Google Gemini, Developer API** (`gemini-3.8-flash`) — *self-host only*
    *   The original key-based leg. Requires `GEMINI_API_KEY` (skipped in CI/test where it's unset).
    *   The only importer of the deprecated `@google/generative-ai` SDK (`src/lib/llm/providers/gemini.ts`, lint-enforced). Every call site builds its `Schema` from the local copy in `src/lib/llm/schema-types.ts` (same shapes, same-named enum with the same values), which this leg passes to the SDK unchanged (#2384).
    *   **Not registered on daatan.com since #1472**: Vertex was verified in production (v1.65.192) and `GEMINI_API_KEY` was then removed from the prod and staging bundles, so the SaaS chain now falls from Vertex straight through to the OpenRouter leg — a *different vendor*, which is the more useful fallback anyway. The key was the last thing tying the SaaS to the Developer API's forced-Prepay balance.
    *   The leg stays in the code for the **self-host** edition, where an AI Studio key is the easy path and a GCP service account is not available. See [SELF_HOSTING.md](SELF_HOSTING.md).

3.  **Dropped 2026-12-13**: the Oracul `/llm` leg (AWS Bedrock, `bedrock/amazon.nova-pro-v1:0`).
    *   It sat here as the first non-Google fallback. It served 8 calls in its last 9 days and was the Oracul's last reason to call AWS (Daatan/platform#69), so OpenRouter below is now the non-Google backstop.
    *   It had no native JSON-schema mode, which is why some prompts spell out their JSON shape (`retro-event-check` v2). OpenRouter's leg has the same need, so those lines stay.

4.  **Fallback 2**: **OpenRouter**
    *   Registered whenever a key is configured (admin setting → env `OPENROUTER_API_KEY`, `getOpenRouterKey()`; the SSM step was dropped in #2519), for **both** editions.
    *   **SaaS**: added only as a last-resort backstop, so it uses the **non-Google** model `meta-llama/llama-3.3-70b-instruct` (an OpenRouter *Gemini* model would still hit Google's backend and die in the same outage). It is the paid id: the `:free` one was withdrawn (daatan#2282). It shares the OpenRouter key, and its balance, with the Oracul's Jev gate, so it fails whenever that balance runs out.
    *   **Self-host**: runs as a primary user-facing provider on the admin-chosen `getOpenRouterModel()`.

5.  **Fallback 3**: **Ollama** (hosting `qwen2.5:7b`)
    *   Self-hosted, private, no per-token cost. **Registered only when `OLLAMA_BASE_URL` is explicitly set** — the old implicit `localhost:11434` default was dropped so hosts that don't run Ollama (e.g. prod) don't carry a dead provider slot that fails on every fallback.

**Timeouts are per leg when the caller asks for it** (#1948): `LLMRequest.legTimeoutMs` gives each provider in the chain its own `AbortSignal.timeout`, so a first leg that burns its budget no longer leaves the next leg starting already aborted; the overall deadline becomes `legTimeoutMs × legs`. A leg timeout is logged as `LLM leg timeout after Nms (<provider>)` and the chain moves on; an aborted *caller* signal stops the chain. Bots pass it (`src/lib/services/bots/shared.ts`); callers without it keep one shared signal.

**Embeddings** do not go through this chain at all — `src/lib/services/embedding.ts` calls `gemini-embedding-2` directly, preferring Vertex on the same credentials and falling back to the Developer API. See [EMBEDDINGS.md](EMBEDDINGS.md).

**Bots** use a separate service, `createBotLLMService(modelPreference)`, with its own Gemini + OpenRouter chain for per-bot model selection. `OPENROUTER_API_KEY` (read from the environment only) is needed for a non-Gemini `modelPreference`, or for a Gemini one when both Vertex and the Developer API are unavailable; a Gemini-preference bot can run on Vertex alone. Such a bot tries Vertex first (#1879/#1888 — daatan.com carries no `GEMINI_API_KEY` since #1472, so without this leg such a bot had zero Google providers), then the direct Developer-API leg when `GEMINI_API_KEY` is set (self-host), then the chain's non-Google OpenRouter model (`chainModel('openrouter')`, the paid `meta-llama/llama-3.3-70b-instruct`).

**The AI panel (LASSO)** does not use this chain either: `src/lib/llm/panel/client.ts` calls each member, as a single `LLMProvider` leg with no fallback, (`PANEL_MEMBERS` in `registry.ts`; the type is in `src/lib/llm/panel/roster.ts`) on its own route — `openrouter`, `bedrock`, `vertex` (Gemini `generateContent`) or `vertex-maas` (open-weight models Vertex hosts, through its OpenAI-compatible endpoint). Since daatan#2458 three members run on Vertex MaaS and one on Vertex; no member uses the `openrouter` or `bedrock` route, which stay supported. The Gemini member moved from an OpenRouter `google-vertex` pin to direct Vertex in #1513, and from `gemini-2.5-flash` to `gemini-3.5-flash-lite` in #1763: a non-thinking model is required because Vertex counts thought tokens against the panel's 64-token cap, so the main chain's model choice does not apply to it. See [LASSO.md](LASSO.md).

**The express grounded-date lookup** (`src/lib/llm/groundedDateLookup.ts`, #1706) is also deliberately outside the chain: it needs Gemini's `googleSearch` tool on `gemini-3.8-flash` without a schema, so it calls Vertex directly and is skipped when Vertex isn't configured. Since daatan#2290 the express draft can search by itself (the `googleSearch` stage param, below; off for now); a draft that searched never gets the lookup. See [Express prediction date grounding](#express-prediction-date-grounding-1086) below.

### Failure notifications

A single provider failing is **logged but not paged** — a later leg may still succeed, and a fallback that rescues the call is silent. Telegram is paged (via `notifyLlmError`) **only when the whole chain fails**, with the attempted provider chain (e.g. `Gemini → Oracul → OpenRouter`) and the last error. See `docs/TELEGRAM_NOTIFICATIONS.md`.

### The model registry (#1800, #2287)

Every model the app calls, on which provider and with which params, is one entry in
**`src/lib/llm/registry.ts`** — the same shape as retro's and news-indexer's `models.yaml`
(umbrella Daatan/platform#60). Changing a model, a chain leg or a param is an edit there,
and `src/lib/llm/__tests__/registry.test.ts` checks it in CI. What it holds:

- **`CHAIN`** — the shared chain's legs in order (Google → OpenRouter → Ollama) and
  each leg's model. `buildProviders()` walks it; each leg still registers only when configured.
  The bots' fallbacks reuse these models.
- **`STAGES`** — one entry per `LLM_STAGES` member: its own `primary` provider and model
  (see [A stage on another provider](#a-stage-on-another-provider)), `params` (`temperature`,
  `reasoningBudget`, `maxTokens`, `googleSearch`), `timeoutMs` for the primary leg, `force`,
  and optional `eval` / `evalResult` (CI fails when `evalResult.model` is no longer the stage's
  model: re-run the eval after a swap). Call sites spread `forStage('<stage>')` and pass only
  the prompt, the schema and runtime arguments (`primaryOnly`, `signal`); a static test
  refuses a staged call site that sets a registry-owned param itself.
- **`MODEL_QUIRKS`** — what a model can't take as is, per neutral param: `ignore` (dropped),
  `reject` (CI fails on any role that would send it), `rename` (sent as another param) or
  `hook` (a named function in `quirks.ts`), each with a required `note`. A role overrides
  `ignore`/`rename`/`hook` with `force: [param]`. Ids are matched after `normalizeModelId`
  (`bedrock/`, `vertex_ai/`, `google/` and `us.`/`eu.`/`apac.`/`global.` removed). Every chain
  leg (`ResilientLLMService`, per the leg's `modelFor`) and every panel member applies them.
- **`EVIDENCE_SECOND_OPINION`**, and the AI panel: `PANEL_MEMBERS` / `GROUNDED_PANEL_MEMBERS`
  (rules in [LASSO.md](LASSO.md) §5: a new model is a new member and a new Brier series) and
  `PANEL_PARAMS` (temperature 0, reasoning off, 64 tokens).

#### A stage on another provider

`primary: { provider: 'openrouter' | 'ollama', model }` is the whole swap. That stage then
gets a leg of its own (`stageLeg.ts`) **ahead of the whole chain**: its own model first, then
Vertex, OpenRouter and Ollama as for any call, each on its chain model. `primaryOnly` uses the
stage's leg only. No stage does this today.

The stage's settings are translated for that leg, not dropped:

| Setting | OpenRouter | Ollama |
|---|---|---|
| schema | `response_format` JSON Schema (`jsonSchema.ts`; `strict` only when every property is required) | `format` |
| `reasoningBudget: 0` | `reasoning: {enabled: false}` | `think: false` |
| `reasoningBudget` > 0 | `reasoning: {max_tokens}` | refused |
| `maxTokens` | `max_tokens` | `options.num_predict` |
| `timeoutMs` | the leg's limit | the leg's limit |
| `googleSearch` | refused | refused |

OpenRouter is told `require_parameters: true`, so it does not route to a backend that would
ignore one of these. "Refused" means `assertStagePrimaries()` (`validateStages.ts`) throws when
the LLM service loads and at server startup, and the registry test fails in CI first. It also
refuses a non-Google primary for `grounded_date` and `translation_grounded` (they call Vertex
directly), and a model quirk that would drop or change a param on the stage's own model. A
missing OpenRouter key or `OLLAMA_BASE_URL` can't be known then: the leg fails with that
reason and the chain answers.

The **chain's** OpenRouter and Ollama legs are unchanged and still lenient: behind a Google
primary they take the prompt, temperature and `maxTokens`, and no schema enforcement or
thinking budget.

Per-stage notes worth keeping in mind:

- **Thinking budget.** `reasoningBudget` (tokens, `0` = off) is sent as Gemini `thinkingConfig`
  by the Vertex and Gemini legs only; unset keeps the model's dynamic thinking. `search_query`
  sends 0: dynamic thinking spent ~630 tokens on a 3–8 word answer, and 7 of 26 prod calls hit
  the 5 s query timeout; in an A/B on 41 real claims, 0 took p50 3.07 → 0.65 s with the same
  entities. It runs on `gemini-3.5-flash-lite` (#1763), because `gemini-3.8-flash` thinks even at 0
  and ran past those 5 s on 6 of 216 claims. `express_draft` sends 512 (#1890, measured on `gemini-2.5-flash`): default thinking spent
  ~1,300 tokens and was the slowest creation stage (p90 16 s → 5 s on
  `scripts/bench-express-draft.ts`), and 0 copied non-English inputs verbatim instead of
  translating them. `grounded_date` sends 512 too: default thinking on `gemini-3.8-flash` ran
  past its 15 s timeout (p90 17 s, against 5 s at 512; #1763). A searching draft on `gemini-3.5-flash-lite` (daatan#2290) must drop it:
  Flash-Lite spends no thought tokens either way, but with a 512 budget it searched far less
  (no query in 14 of 15 government-formation drafts, against 0 of 15 without) and found fewer
  deciding dates.
- **Google Search (`googleSearch`, daatan#2290).** A stage param like the others. Only the
  Vertex leg has the tool (`supportsGoogleSearch`): it attaches `tools: [{googleSearch: {}}]`,
  sends the request's `searchPrompt` instead of `prompt` (the call site's variant that says it
  may search), joins a grounded answer split across parts, and reports `search.queries` (the
  model's `webSearchQueries`). Every other leg ignores it and sends the plain `prompt`. The
  `gemini-2.5-flash` quirk drops it: 2.5 answers HTTP 400 to search together with a
  `responseSchema`, while 3.5-flash, 3.5-flash-lite and 3.6–3.8-flash take both — but return
  empty `groundingChunks` with a schema, so there are no source URLs.
  `llmService.primarySearches(request)` says whether the first leg would search.
  No stage sets it yet. It was built for `express_draft` and is off there (see
  [The draft's own search](#express-prediction-date-grounding-1086)). Switching it on is one
  registry entry: set `primary` to `gemini-3.5-flash-lite`, add `googleSearch: true` to
  `params` and drop `reasoningBudget`. Then re-run `scripts/eval-express-grounded.ts` (its
  `search` arm against `current`), point `evalResult` at that run and `UPDATE_GOLDENS=1`.
  Changing only the model keeps the 512 budget and adds no search, so it is not that
  configuration.
- **`research_verdict` (#2096).** `gemini-helium` at thinking level `MEDIUM` since #2737, 75 s on the Google legs instead of 30 s. A
  resolver's manual research uses the first leg only (`primaryOnly`), so a failure is an error
  to retry, not a verdict from another vendor's model. So does the daily check of waiting
  topic drafts, which removes a draft on the verdict (#2620). The born-true check may still fall
  back, and its Telegram alert then names the fallback model.
- **`retro_event_check` (daatan#2229).** The opposite: 25 s on the Google legs, so that the
  fallback leg has 10 s left of the check's 35 s.
- **`topic_suggest` (daatan#2308).** One large call a run (the week's multi-source clusters and
  the open forecasts they touch), so 60 s on Vertex. The service also passes a signal that ends
  the call 100 s into the run, before the workflow's 118 s curl limit, whichever leg is serving.
- When a later provider rescues a call, `llm: served by fallback provider` is logged at WARN
  with the `stage` — the stage ran on another vendor's model. Not paged.
- At startup the app logs one `model_config` line per chain leg and stage (`role`, `model`,
  `source`: `registry`).

**Eval scripts** (`scripts/check-*`, `scripts/eval-*`) read the stage's entry and print the
model they use. `--model=` / `--temperature=` override it for one run; a script with more
than one role prefixes them (`--judge-model=`, `--retry-model=`, …), and an unknown flag is an
error (`scripts/lib/stage-generation.ts`). The older env variables (`MODEL`, `RULES_MODEL`, …)
still work. They only call Google models: a stage on another provider is refused.

**No env overrides** in the app. The registry is the only place that sets a stage's model and the
evidence second-opinion model. The former `LLM_STAGE_MODELS` and
`EVIDENCE_SECOND_OPINION_MODEL` variables are no longer read; a self-hoster who set one edits
`registry.ts` (`STAGES.<stage>.primary`, `EVIDENCE_SECOND_OPINION.model`) and builds the image
from source (`docker-compose.selfhost.yml`); a prebuilt image can't be changed this way.

A stage's `params.maxTokens` caps the answer on every leg (`maxOutputTokens` on Vertex and
Gemini, `max_tokens` on OpenRouter, `options.num_predict` on Ollama). No stage sets it today.

**Deliberately outside the registry** (runtime choices): each bot's `Bot.modelPreference`
(DB, admin-editable) and the calls that run on it (bot runner, admin bot-config generation);
the self-host OpenRouter model (admin setting → `OPENROUTER_MODEL` →
`SELF_HOST_OPENROUTER_DEFAULT`), which replaces the chain's OpenRouter leg there; `primaryOnly` (depends on the caller); and embeddings
(`embedding.ts`, `gemini-embedding-2` @ 768 dims — a change means re-embedding every row).

## Code Structure

*   **`src/lib/llm/registry.ts`**: the model registry — chain, stages, quirks, panel (see above).
*   **`src/lib/llm/quirks.ts`**: `applyQuirks()` and the `QUIRK_HOOKS` a `hook` quirk names.
*   **`src/lib/llm/stageModels.ts`**: `LLM_STAGES`, `forStage()`, `stageModel()`.
*   **`src/lib/llm/types.ts`**: Interfaces for `LLMProvider`, `LLMRequest`, `LLMResponse`.
*   **`src/lib/llm/providers/`**: Implementations for specific services.
    *   `vertex.ts`: REST client for Gemini on Vertex AI (primary leg; also exports `vertexEnv()` / `vertexEndpoint()` / `vertexChatCompletionsEndpoint()` / `vertexAccessToken()` for the panel and the grounded-date lookup).
    *   `gemini.ts`: Wrapper for Google Generative AI SDK (Developer API leg).
    *   (`oracle.ts`, the client for the Oracul `/llm` endpoint on Bedrock/Nova, was deleted with that leg in #2550.)
    *   `ollama.ts`: HTTP client for Ollama API.
    *   `openrouter.ts`: HTTP client for OpenRouter API (main-chain fallback + bots).
    *   `exact/`: legs that send what the request carries, with no defaults — `openrouter.ts` and `ollama.ts` (a stage's own primary), `openrouter.ts`, `vertex.ts` and `vertexMaas.ts` (the AI panel).
    *   `adapters/bedrock.ts`: Bedrock Converse, the only place the app imports the Bedrock SDK.
*   **`src/lib/llm/stageLeg.ts`** / **`validateStages.ts`** / **`jsonSchema.ts`**: a stage's non-Google primary — its leg, the startup refusal, the schema translation.
*   **`src/lib/llm/service.ts`**: `ResilientLLMService` class that handles the retry/fallback logic.
*   **`src/lib/llm/bedrock-prompts.ts`**: the `PROMPTS` record and `getPromptTemplate()` / `fillPrompt()`. (Name kept from when it fetched from Bedrock; ~30 `getPromptTemplate` call sites.)
*   **`src/lib/llm/index.ts`**: Instantiates and exports `llmService` and `createBotLLMService`.
*   **`src/lib/llm/panel/`**: the AI panel (LASSO) — `roster.ts` (member type and helpers; the members are in `registry.ts`), `client.ts` (picks each member's adapter and reads its answer), `context.ts` (grounded-indexer snippets).
*   **`src/lib/llm/groundedDateLookup.ts`**: the web-grounded scheduled-event date lookup used by express prediction (#1706).

## Prompts

Prompts live in git — `PROMPTS` in `src/lib/llm/bedrock-prompts.ts`, mirrored in `prompts/*.txt`,
with both the prose and the paired response schema hashed in `prompts/prompt_versions.lock.json`.
No runtime fetch, no cache, no copy outside version control.

```typescript
import { fillPrompt, getPromptTemplate } from '@/lib/llm/bedrock-prompts'

const template = await getPromptTemplate('express-prediction')   // {{appName}} already applied
const prompt = fillPrompt(template, { userInput, currentDate })
```

`getPromptTemplate` still returns a `Promise` so the 39 call sites did not have to change when
#1658 removed the fetch; it cannot fail, and every `PromptName` resolves to text by type.

Full inventory, the two-halves argument, and how to change one: **[docs/PROMPTS.md](PROMPTS.md)**.

Until #1658 this was an SSM → Bedrock Prompt Management lookup with a 5-minute cache and an
in-code fallback. Prompt text that reached production lived in a console git could not see, so
`git revert` rolled back code but not prompts, and two prompts drifted for months. `AWS_REGION`,
`bedrock:GetPrompt` and `ssm:GetParameter` are no longer needed for prompts.

### Express prediction date grounding (#1086)

The model must not invent dates for scheduled events (elections, rulings, statutory deadlines) — it does not reliably know when future events happen. Two layers enforce this:

1. **Prompt rule 3b** in `express-prediction`: a specific event date may appear in the claim or resolution date only when the user's input or the retrieved articles state it; otherwise the claim omits the event date and the deterministic defaults apply (end of current year — end of next year once fewer than 90 days remain, `getDefaultHorizon` (#2199) — or +5 years for relative-timing claims).
2. **`findUngroundedYears()`** (`src/lib/llm/expressPrediction.ts`): after generation, any future year in the claim or resolution date that appears nowhere in the user input or article text — and isn't one of the two defaults — is returned as `ungroundedYears` on the result. The Express review screen renders these as an "Unverified date" warning; editing the claim or the date clears it. A draft that ran a Google Search query and reports its date `from_sources` is not checked (daatan#2290): search returns no source text to check against, and its dates (an election in the claim, the inauguration as the resolution date) are sourced.
3. **`findClaimTextDeadlineMismatch()`** (`src/lib/utils/extractDatesFromText.ts`, #1706 proposal 5): the same deterministic regex cross-check `POST /api/forecasts` runs to hard-block a claim-text/deadline mismatch at creation (#1404) runs here too and is returned as `claimDeadlineMismatch` — an ISO date, or `null` when the claim has no explicit date phrase or it agrees with `resolveByDatetime`. The review screen renders it as a warning before the author ever reaches the creation endpoint that would reject it. `rulesDeadlineMismatch` (daatan#2734) is the same warning for the resolution rules: they name a deadline more than 72 h from `resolveByDatetime` (`findTextDateConflict()`, `src/lib/utils/text-date-conflict.ts`).

`dateBasis` (#1706 proposal 1) is a fourth, softer signal in the same family: a self-reported `"explicit_in_claim" | "from_sources" | "assumed"` flag on the schema, surfaced as an "Assumed resolution date" warning when the model couldn't ground the date in anything at all — narrower than `ungroundedYears` (which only fires on an invented year) and orthogonal to `claimDeadlineMismatch` (which only fires when the claim's own text disagrees with the stored deadline).

**The draft's own search** (daatan#2290, built but off): with `express_draft` on `gemini-3.5-flash-lite` and the `googleSearch` stage param, one call drafts the forecast and looks up its deciding date. On the leg that searches, `[Web search available]` (the `express-search-block` prompt) is put in front of the articles, telling the model to search for the deciding date, deadline or season end and to report such a date as `from_sources`. A draft that searched and still says `assumed` keeps its warning: no lookup, no re-draft. It stays off because it failed the gate in `scripts/eval-express-grounded.ts` (2026-11-23, against the 2.5 draft + lookup below, 55 date drafts per arm and run). It was 4–5× faster (p90 ~3.5 s vs 15 s) with as many dates in range (44 vs 40, 44 vs 44), but it had more confidently wrong ones (3 vs 0, 5 vs 4). Nearly all of them were the first designated MK's mandate deadline taken as the deadline for forming a government. The attempt's `details.draftSearch` records the query count; it is `null` for a leg without search, which while search is off is every draft.

**Grounded date lookup** (#1706 option 2, `draftWithGroundedDate` in `expressPrediction.ts`): only for a draft from a leg without search, which while the draft's own search is off is every draft. When that draft reports `dateBasis: "assumed"`, `lookupGroundedEventDate()` (`src/lib/llm/groundedDateLookup.ts`) makes one separate Vertex `gemini-3.8-flash` call with the `googleSearch` tool (15 s budget; 10 s until #2199, when every prod `unavailable` in a month was that timeout). When the stage's primary leg does not search, `generateExpressPrediction` starts the lookup on the author's input at the start of the attempt, beside moderation and search (`startEarlyLookup`; a bare URL waits for the drafted claim instead), and aborts it when the first draft doesn't need it or the attempt ends first — moderation reject, no articles, an error, or the client leaving (the route's stream `cancel()`). Its latency overlaps search and the first draft, at the price of one grounded call per non-URL attempt, including ones moderation then rejects (#1890; beside the first draft from v1.66.28, beside search since v1.91.17). When the primary searches, the lookup waits for a fallback draft to need it. It is a Vertex call too, so it helps only when the searching model failed while Vertex stayed up; otherwise it adds up to 15 s to a fallback draft. Timings: `stageTimings.lookupMs` (the lookup's own duration, from its own start), `lookupWaitMs` (how long the draft path waited for it after the first draft needed it), `redraftMs`. `lookupWaitMs` and `redraftMs` are inside `draftMs`; an early lookup's `lookupMs` starts before `draftMs` does (stages overlap, so they don't sum to `totalMs`). The lookup asks for the date by which the forecast's outcome is known: an officially scheduled event, a legal/statutory deadline (e.g. the outer limit for forming a government after an election, #2199), or the scheduled end of a season or term. When the date is at most 100 days out, a second call (`checkGroundedDateRelease()`, `src/lib/llm/groundedDateRelease.ts`, stage `grounded_date_release`: no search, no thinking, primary leg only, 5 s cap on the whole call) reads the input, the drafted claim and the event, and says whether the event is one edition of something published on a schedule (an index, ranking, chart, statistic or periodic report) and, if so, whether the input or claim names that edition (`named`) or not (`open`). The date is kept only for `none` or `named`; `open`, or a failed or timed-out check, drops it, so an open-ended claim such as "Rust will be back in the TIOBE top 10" keeps its default horizon instead of getting the next monthly release as its deadline (daatan#2297). It is a separate call because asking the grounded call for the same field slowed it: 16/30 government-formation lookups inside the 15 s budget against 22/30 without the field, interleaved, 2026-12-01. The check itself takes p50 0.8 s / p90 1.3 s. On 98 labelled cases (`scripts/eval-grounded-date-release.ts`: 67 recorded lookup answers, 31 held-out inputs labelled before the run) it dropped none of the 64 dates that should stay and kept 2 of the 34 that should go. The 100-day gate covers the next monthly (8–31 days) and quarterly (58–77 days) edition; an annual report can land past it, where the date does little harm because the default horizon holds only that edition. Its time is `stageTimings.releaseCheckMs`, outside `lookupMs`. If it finds one, the date is prepended to the articles text as a reference and the forecast is drafted again, so rule 3b can use it like any sourced date. The outcome is returned as `groundedDate` (`{ fired: false }`, `{ fired: true, status: 'no_date' }` (with `dropped: { event, date, release: 'open' | 'unknown' }` when the release check discarded a date, daatan#2297), `{ fired: true, status: 'unavailable', reason: 'no_vertex' | 'timeout' | 'error' | 'cancelled' }` (`reason` since #2199), or `status: 'found'` with `event`/`date`/`sourceUrl`/`adopted`), recorded in the `ForecastCreationAttempt` details by `POST /api/forecasts/express/generate` (together with the AI's own `resolveByDatetime`, before any author edit, since #2199), and shown on the review screen as a notice when the re-draft adopted the date. No Vertex, a failed call or no date found all keep the first draft and its "assumed" warning.

### Card headline (#1814)

The feed card shows a short **headline** above the claim; the claim stays canonical wherever
voting or resolution happens. Source: `src/lib/llm/headline.ts`. The prompt is `headline` in the registry, with
`headline-polarity-retry`, `headline-year-retry` and `headline-shorten-retry` for the retries — see
[PROMPTS.md](PROMPTS.md).

| | |
|---|---|
| Input | the claim text only (a leading emoji such as the bot "🤖" is stripped, then re-added). No details, no articles. |
| Prompt rules | a **self-contained** forecast headline, "as short as possible, but as complete as necessary": subject + outcome, plus timing/condition/scope when dropping it would change the forecast ("Benny Gantz will withdraw from the race before the elections", not "Gantz will withdraw"); about 5–10 words, no minimum, never more than 12 words / 60 chars (two mobile lines); no probability/trailing period; **future tense** with "will" (#1823); neutral, no hint of likelihood or drama; sentence case; keep the claim's polarity; for a question name the contest; same language as the claim. |
| Model | stage `headline` (`forStage('headline')`, see [The model registry](#the-model-registry-1800-2287)), `temperature: 0`, 10 s timeout. |
| Guards | rejected (stored as `''`, card shows the claim) if empty, **> 12 words** (`HEADLINE_MAX_WORDS`) or **> 60 chars** (`HEADLINE_MAX_CHARS`: two lines in the card at 360-375px, measured; the `VarChar(80)` column leaves headroom), or if its negation differs from the claim's (`polarityMatches`, regex on English cues), or if it names a year the claim does not (`yearsNotInClaim`, #2644: "by December 31, 2026" came back as "by 2027"). A stray year gets **one** retry with `yearRetryHint`. A polarity mismatch gets **one** retry with `polarityRetryHint` and a 40 s timeout (#1831); an over-long headline gets **one** retry with `shortenRetryHint` ("drop every word that does not change the forecast, keep subject, outcome and any negation/timing/condition"). Every retry result is checked again by all guards. Last, `sayEndOfYear` turns "by 2027" into "by end of 2027" when the claim's deadline is the end of that year and the longer form fits (#2644). |
| Failure | LLM error or timeout → `null`; the column stays `NULL` and the card shows the claim. Nothing retries it. |
| When it runs | fire-and-forget after create, after canonicalization, and after an English or original-language edit that changes the claim (`services/forecast.ts`) and an admin English correction of the claim (`services/english-correction.ts`); the write is conditional on the claim being unchanged (`updateMany where claimText`), and a claim edit clears the old headline first. |
| Backfill | **Disabled.** `GET /api/cron/backfill-headlines` ([API.md](API.md)) returns `{ ok, disabled: true }` and touches nothing; its nightly workflow was deleted (#2010), so nothing calls it. Already-published forecasts keep their existing headline, or fall back to the claim when it is `NULL`/`''`; they are never regenerated. |
| Display-only revisions | A reviewed batch can replace the card headline of an **ACTIVE** published forecast without touching it: `prediction_headline_revisions` (`src/lib/services/headline-revisions.ts`, data in `headline-revisions.data.ts`). `predictions.headline`, the claim and the rules are never written; the card shows the newest non-revoked revision whose `claimHash` matches the claim (an edited claim retires it). `previousHeadline` + `reason` + `batch` are the audit trail; revert = set `revokedAt`. The overlay is applied in `listForecasts` (feeds, tags, home) and the profile tabs; the revised headline is translated and cached under the `displayHeadline` row so the published headline's translation is left alone. Two batches exist (`2026-10-active`, then `2026-10-active-2`, which supersedes it); batch 2 puts the forecast's deadline and scope in the headline. Applied through `POST /api/admin/forecasts/headline-revisions` ([API.md](API.md)). |
| Translation | translated per locale with `claimText`/`detailsText`/`resolutionRules`, cached against the source hash — see [TRANSLATIONS.md](TRANSLATIONS.md). |
| Storage | `predictions.headline` — see [DATABASE.md](DATABASE.md). |

**Changing the headline** (length, extra information, wording) touches the prompt and the
word/char guards in `headline.ts`, the card layout, and the translation rule for headlines
(`callGeminiTranslate`'s `isHeadline`). The change applies to newly generated headlines only:
stored headlines and their cached translations are not regenerated (#1846), because the
backfill is off and translations are cached against the source hash of the unchanged headline.

### Translation meaning check (daatan#2473)

A non-English forecast is translated to English before it is saved (`translation_detect`), then
checked: `translation_check` (gemini-3.8-flash with a response schema, primary leg only, one
15 s abort over the whole call) compares the author's original with the English and lists only
changes of meaning that alter what the forecast is about or how it resolves. When it lists
one, `translation_grounded` translates again on Vertex with the `googleSearch` tool, outside
the chain like the grounded date lookup (20 s; its request shape is pinned in the
`grounded-translation` golden), and the check runs once more. A step that could not finish
inside 75 s of the start of normalization is skipped, since nginx cuts the request at 120 s.
Any failure keeps the first translation, and a difference that is left is saved and alerted
on Telegram. Re-measure with `scripts/eval-translation-check.ts`. Flow, costs and what is
skipped: [TRANSLATIONS.md](TRANSLATIONS.md).

## Usage

### Standard requests (Gemini → OpenRouter → Ollama fallback)

Instead of importing `GoogleGenerativeAI` directly, use the service:

```typescript
import { llmService } from '@/lib/llm'
import { forStage } from '@/lib/llm/stageModels'

const response = await llmService.generateContent({
  ...forStage('moderation'), // model, params and timeout from registry.ts
  prompt: "Your prompt here",
  schema: optionalJsonSchema, // Gemini supports this natively; Ollama uses JSON mode
})

console.log(response.text)
```

### Bot requests (OpenRouter)

```typescript
import { createBotLLMService } from '@/lib/llm'

const botLlm = createBotLLMService('mistralai/mixtral-8x7b')
const response = await botLlm.generateContent({ prompt: "..." })
```

## Adding a New Provider

1.  Create a class in `src/lib/llm/providers/` implementing `LLMProvider`, including
    `modelFor()` so its model's registry quirks apply.
2.  Add the provider to `ChainProvider` and a leg to `CHAIN` in `registry.ts`, and its
    branch to `buildProviders()` in `src/lib/llm/index.ts`.
3.  To let a stage name it as `primary`: add it to `NonGoogleProvider`, `stageLeg.ts` and
    `validateStages.ts`, with a leg in `providers/exact/`.

## Oracul API Integration

Calibrated probability estimates for binary forecast questions come from the **TruthMachine Oracle API** (`oracle.daatan.com`) — a FastAPI microservice in the [retro repo](https://github.com/Daatan/retro) that runs a multi-source article ingest + gatekeeper + extractor pipeline with credibility-weighted aggregation.

### Client

*   **`src/lib/services/oracle.ts`**: Oracul client.
    *   `getOraculForecast(question, options?, meta?)` → `OracleForecastResult` (`{ forecast: OracleForecastResponse | null, logId, insufficientData?, failureClass?, outcomeCounts? }`). `forecast` is the full payload (`mean`, `std`, `ci_low`, `ci_high`, `articles_used`, `sources[]` with per-source `stance` / `certainty` / `credibility_weight` / `claims`) so callers can surface provenance alongside the probability. Never throws; `forecast` is `null` on any failure (with `failureClass` saying why) so callers can fall back silently.
    *   `getOraculProbability(question, meta?, options?)` → `number | null` in `[0, 1]`. Thin wrapper around `getOraculForecast` for callers that only need the scaled probability.
    *   `checkOracleHealth()` → `boolean`. Verifies the API is reachable and its version's major component is one of the accepted ones (`EXPECTED_API_MAJOR_VERSIONS`, `['1']` — retro's generation-based 1.4.x, umbrella Daatan/retro#742; the transitional `'0'` added in daatan#1668 was dropped in daatan#1673) — a strict `0.1` prefix check went stale as retro shipped 0.2–0.4.x and was silently failing every call (daatan#1563).

### Funnel diagnostics: `outcomeCounts`

Every `/forecast` response carries retro's per-article stage histogram (`outcome_counts` — `gate_rejected`, `gate_error`, `empty_text`, `extract_error`, `unhandled_error`, `ok`, …). `getOraculForecast` hoists it onto its result as `outcomeCounts` and emits it at **INFO** on all four post-response paths (success, abstain, placeholder, no-usable-articles), alongside `predictionId` and `source`, so a thin pool's cause is queryable in the container logs (Google Cloud Logging on the GCE VMs since the 2026-12-07 cutover; the Logs Insights query below is for the AWS-era CloudWatch group):

```
fields @timestamp, predictionId, source, reason, outcomeCounts
| filter module = 'oracle' and ispresent(outcomeCounts)
```

`reason` only summarises ("the extractor produced nothing"); the histogram is what separates "the gatekeeper rejected all 8" from "6 fetches came back empty and 2 errored". It is response-level, not per-source — it counts articles that never became a source at all, which is exactly the population no per-source field or `EvidencePoolArticle` row can describe, so it is deliberately not persisted on either. An absent or `{}` histogram is reported as `null` rather than an empty object: `{}` is indistinguishable from a retro build too old to send the field, so it must not read as a measurement (daatan#1457).

### Persistence & UI surfacing

When the Oracul path produces a probability for `POST /api/forecasts/[id]/context`, the full payload is persisted on the `ContextSnapshot.oracleSnapshot` JSON column (camelCased: `{ mean, std, ciLow, ciHigh, articlesUsed, sources: [...] }`, all top-level values 0–100 percent — uniform across historical rows since the 2026-07-08 normalization). Persistence — from this path and every other estimate writer (news-indexer push, backfill, requote clock, creation) — goes through the single `recordEstimate` funnel in `src/lib/services/context.ts`, which stamps `origin`/`articlesUsed` on the snapshot and keeps `Prediction.confidence`/`aiCiLow`/`aiCiHigh` consistent (see [docs/DATABASE.md](./DATABASE.md)).

The forecast detail page (`src/app/forecasts/[id]/`) surfaces the estimate in these places:

*   **Gauge** (`src/components/forecasts/Speedometer.tsx`). It reads the funnel-maintained `Prediction.confidence`/`aiCiLow`/`aiCiHigh`, not the snapshot; a fresher in-page analyze run overrides them. It draws the AI tick and, when `aiCiHigh > aiCiLow`, an amber band over that range, drawn wider than the arc, with a tick at each end. The legend under the gauge (`_forecast/EstimateLegend.tsx`) prints the point only (`AI 64%`). The gauge card does read the latest snapshot for one thing: on a settlement pin (`oracleSnapshot.settled`), once the forecast is closed to commitments, a notice says the number is a pin and names the settling sources.
*   **"Evidence estimate" block** in the context card (`src/components/forecasts/ContextTimeline.tsx`). It reads the latest snapshot and shows the number, an `Oracul` / `LLM estimate` provenance badge, a `Settled` badge on a settlement pin, and the range as a plain `52–76%` after the number, with no "CI" label. The reasoning follows, plus `· N articles` for an Oracul snapshot. Forecast cards in the feed print the range (from `Prediction.aiCiLow`/`aiCiHigh`) as `AI: 97% (91–99)` (daatan#2294).
*   **"Sources behind the evidence estimate"** (`src/components/forecasts/ContributingSources.tsx`). It is fed by `getForecastVoters` (`src/lib/services/forecast-sources.ts`): the `sources[]` of the latest snapshot that has an `oracleSnapshot`, merged by canonical URL with news-indexer's matched articles. It shows a press-lean bar, then outlets in *Will happen* / *Won't happen* / *Neutral / unclear* columns by the stance of their most decisive article (`getSide` in `src/lib/source-vote.ts`: above 0.15 / below −0.15). An outlet is an article host; a Telegram channel is an outlet of its own (`t.me/<channel>`, daatan#2581). Each outlet card carries its lead article's badge with that article's implied P(YES), `(1 + stance) / 2`: `↑ 72%`, `↓ 30%`, or `–` when neutral. A single-article outlet is a plain card. A multi-article outlet also shows its articles' P(YES) range (`41–80%`) and expands to one row per article, each with a green / red / grey stance dot and its own badge. The page carries at most `ARTICLES_PER_OUTLET` (10) rows per outlet: the most decisive ones from the 30 days before the forecast's newest article, then older ones if those are too few; the lead and one settling article always stay. "Show all" in the card fetches the rest (`GET /api/forecasts/[id]/outlet-articles`). The counts, the range, the badge and the press lean are computed on the server over all articles (`buildSourcesPanel` in `src/lib/panel-sources.ts`, daatan#2453). Gate-rejected (null-stance) articles are not shown, and the panel does not display credibility weight.
*   **Article dots** in the "Every article" view of the "Probability over time" chart (daatan#2300, `src/lib/article-dots.ts`): one dot per voting article in the latest pool.

An LLM-fallback run stores `oracleSnapshot = null` and no interval. The block shows the `LLM estimate` badge with no range, and the funnel writes `aiCiLow`/`aiCiHigh` as null, so the gauge has no band. The sources panel keeps showing the last Oracul pool, because `getLatestOracleSnapshot` skips snapshots without one (and requote-clock snapshots).

### Fallback chain for forecast "AI %"

1.  **Oracul** (`POST /forecast`) — calibrated multi-source estimate. The client budget is
    per path, not global (`src/lib/services/oracle.ts`): **40 s** (`FORECAST_TIMEOUT_MS`) by default for
    server-to-server/background callers (news-indexer push, the retry sweep), **20 s** for
    bot voting, **19 s** (`INTERACTIVE_FORECAST_TIMEOUT_MS`; 12 s before daatan#2033, which the
    Haiku 5.5 latency shift of retro#1004 outgrew) for the two interactive callers,
    which race the Oracul against their own wall clock (the context route at 23 s) and fall back to the LLM.
    Every budget must stay strictly above the server budget it waits on: retro does not
    cancel on client disconnect, so aborting early discards a forecast already paid for and
    records it as a failure. The original 30 s was derived from retro's own server-side latency (p99 25.0 s,
    clamped by its `per_article_timeout_seconds = 25`), not from its nominal
    `forecast_timeout_seconds = 90`, which had fired once in 93 days (daatan#1254). retro#760 raised
    that clamp to 35 s, so the same margin gives 40 s (#1709). news-indexer's push client
    (`PUSH_TIMEOUT_SECONDS`, 75 s since news-indexer#522, was 45 s) wraps this route, which can run a `/forecast` and then a 30 s `/pool/aggregate` recompute, so check that headroom before raising either.
2.  **LLM `guessChances`** (Gemini → OpenRouter → Ollama via the provider chain above) — used if the forecast Oracul path is not configured, times out, returns a placeholder response, or has zero usable articles. Its number is rounded and clamped to 3–97 (`clampGuessedProbability`, `GUESS_PERCENT_MIN`/`MAX` in `src/lib/llm/expressPrediction.ts`, daatan#2151), so the fallback never publishes 0% or 100%.

### Call sites

*   `POST /api/forecasts/[id]/context` — step 3 "AI probability" in the context analysis route.
*   `POST /api/forecasts/express/guess` — the express forecast guess endpoint.

In both routes, Oracul is tried first; if it returns `null`, the express guess endpoint runs `guessChances`. The context route runs it only for a forecast's first estimate: where an estimate already exists, the run stores no number and the published one stands (daatan#2151).

### Configuration

| Env var | Required? | Notes |
|---------|-----------|-------|
| `ORACLE_URL` | Optional | Defaults to unconfigured (falls back to LLM). Set to `https://oracle.daatan.com` to enable. |
| `ORACLE_API_KEY` | Optional | Must match the Oracul's own `ORACLE_API_KEY` (the live Oracul is the GCE VM `oracul`, with its own env). `getOracleApiKey()` (`src/lib/services/oracleClient.ts`) reads this env var only (Daatan/platform#108, `docs/SECRETS.md`). |

`ORACLE_URL` is validated in `src/env.ts` and delivered to production/staging via the `daatan-env-prod` / `daatan-env-staging` bundles (Google Secret Manager on the GCE VMs), which are pulled to `~/app/.env` on each deploy by `scripts/fetch-secrets.sh`. `ORACLE_API_KEY` is validated the same way but is no longer the primary source in SaaS — see above.
