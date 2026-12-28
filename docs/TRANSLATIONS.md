# Forecast translations & English canonicalization

Locales: `en` (default), `he`, `ru`, `eo` (`src/i18n/config.ts`). **English is the
canonical source language** — every forecast's stored `claimText` / `detailsText` /
`resolutionRules` and card `headline` are English, and the non-default locales are derived
from them.

UI locale resolution (`src/i18n/request.ts`): `NEXT_LOCALE` cookie (set only by the
language picker) → browser `Accept-Language` (`src/i18n/negotiate.ts`, q-values
respected, `he-IL` matches `he`) → `en`. Detection is stateless — no cookie is
written until the user explicitly picks. URL-prefixed pages (`/he`, `/ru`, `/eo`)
override both: `src/proxy.ts` (Next 16's renamed middleware) sets `<html lang>` from the prefix, and since #1738
`request.ts` honours next-intl's `requestLocale` first, so the page's messages are loaded
for the URL locale too (previously `/he/terms` etc. served English body text to anyone
without a Hebrew browser). Since #2371 the root layout passes that URL locale explicitly
to `getMessages`/`getTranslations` and its `NextIntlClientProvider`, so the site chrome
(sidebar, skip link, cookie banner) follows the URL as well. Before that, a crawler or an
English browser got English navigation around a Hebrew page.

Dates on the forecast page go through `formatDisplayDate(date, locale)` /
`formatDisplayDateTime(date, locale)` (`src/lib/utils/date.ts`), which render in SSR and must
hydrate to the same text. `he` and `ru` use their own Intl format (Node and Chrome agree on
it), pinned to UTC; `en` and `eo` keep `en-US`, because browsers ship no `eo` date data and
would fall back to English on the client. `externalReasoning` is stored
as English provenance text. `ContextTimeline` translates the fixed markers the server
writes (`context.reasoning.*`) and shows free-text LLM reasoning as stored.

## Translation cache

`PredictionTranslation` (`prediction_translations`) caches one row per
`(predictionId, fieldName, language)` for `claimText`, `detailsText`, `resolutionRules` and
`headline` (`DISPLAY_TRANSLATED_FIELDS`). `sourceHash` is the SHA-256 of the English
source the translation was produced from; a row is a cache hit only when it matches
the *current* source, so an edited field re-translates instead of serving a stale
translation (`src/lib/services/translation.ts`).

- **On create** (`POST /api/forecasts`): `translatePredictionToAllLocales` fans out
  to the non-default locales in the background (best-effort, retried).
- **On read**: locale pages call `getCachedPredictionTranslation` — read-only, never
  triggers Gemini. A cache miss falls back to the English source. Since #1827 this read also
  checks `sourceHash` and drops rows that no longer match the current English text, so the
  client's `/translate` call re-translates them. The write side still deletes the changed
  fields' rows on an edit, and the headline's on a claim change (`directUpdateForecast` and
  the original-language update in `src/lib/services/forecast.ts`, the English correction in
  `src/lib/services/english-correction.ts`; a context rewrite drops the `detailsText` rows in
  `src/lib/services/context.ts`), but a
  regenerated headline goes through no delete path, which is how stale present-tense Hebrew
  headlines kept being served after #1823.
- **On the client**: `ForecastDetailClient` refetches `/api/forecasts/[id]`, which returns the
  English source, and replaces `prediction` with it. The translated claim, details and rules
  live in `translatedFields` instead. That state is seeded from the server-localized
  `initialData`, or filled by `POST /translate` on a cache miss. Each of those fields must
  render from `translatedFields` while `showTranslated` is on. The rules used to read
  `prediction.resolutionRules` directly, so every visitor saw the English rules once the
  refetch landed (#2377). Googlebot kept the server text, because `robots.txt` blocks
  `/api/*` for its renderer.
- **Consistent names** (#1825): `detailsText`, `resolutionRules` and `headline` are translated
  with the claim as context and, when the claim translation succeeded, with that translation,
  so people, parties and places are named the same way in every field. A trailing period is
  stripped from the translated headline. Headlines also get an extra translate-prompt rule (`isHeadline`): keep the future tense and every qualifier (timing, condition, negation), and stay about as short as the source, so the Hebrew headline fits the same two mobile lines. The result is also checked in code (`headlineTranslationProblem`): over 60 chars / 12 words, or a dropped explicit negation (he, ru), gets one retry with a hint; if the retry still fails nothing is cached and the card keeps the English headline. The card (`FitHeadline`) shrinks the font to keep any headline within two lines instead of clipping it.

## English canonicalization (non-English input)

Forecasts can be authored in any language, but the default UI and the URL slug must
be English. `normalizeForecastToEnglish` runs inside `createForecast` **before** the
slug is generated:

1. Pure-Latin input → assumed English, returned unchanged (no LLM call). *Latin-script
   non-English (fr/de/es) is a known gap — only non-Latin scripts trigger detection.*
2. Non-Latin input → one Gemini call detects the source language and translates each
   field to English. The English text becomes canonical (and the slug + embedding are
   built from it); `predictions.original_language` records the detected language.
   **Meaning check** (daatan#2473), before the forecast is saved:
   - A second call (stage `translation_check`) compares the original with the English and
     lists only the changes that alter what the forecast is about or how it resolves: another,
     an added or a dropped entity (person, party, organisation, place, law), or a changed
     number, date, condition or negation. Spelling variants, an added acronym and words that
     only make the same meaning explicit are not reported. It runs on the primary leg only,
     under one 15 s abort.
   - When it lists one, the fields are translated again on Vertex with the Google Search tool
     (stage `translation_grounded`, outside the chain, as for the grounded date lookup). That
     call is told what the check found and to search names it is unsure of. Its result is
     checked again.
   - The searched translation is kept whenever it succeeds. When the second check still lists
     a change, the forecast is saved anyway and the noisy Telegram channel gets
     "Translation may change the meaning" with the remaining differences and a link.
   - A failed check, or a searching call that fails (no Vertex, timeout), leaves the first
     translation; it never blocks creation. nginx cuts an API request at 120 s, so a step that
     could not finish within 75 s of the start of normalization is not started: the check is
     skipped (`unchecked`) or the retry is (`mismatch`, and the alert says it was not retried). Outcomes other than a clean pass are logged as
     `Translation check` with `status` `fixed` / `mismatch` / `unchecked`.
   - Why: gemini-2.5-flash rewrote a party it did not know (Eisenkot's ישר) as a better-known
     one. Both translate prompts (this one and the per-locale one) also carry a general rule:
     change the language, not the content; never correct or update it from the model's own
     knowledge; transliterate an unknown name.
   - Cost: the author of a non-English forecast waits about 5 s more for the check (translate
     and check together took 10–15 s live), and about 25 s more when it flags something (36–38 s
     in all). A moderation reject on a non-English forecast also waits for the check, since
     both run side by side. Only the original → English translation is checked; the per-locale
     translations from English get the general rule only.
   - Measured 2026-12-06 with `scripts/eval-translation-check.ts` (`MODE=check|retry|e2e`):
     on the stored translations of all 66 translated public forecasts the check flagged 1, the
     real error; the searching retry fixed it 4/4. In the full create path, the first
     translation of a sibling forecast wrote "Yisrael party" for ישר in 2 of 3 runs; the check
     caught both and the retry wrote "Yashar". So the general rule alone is not enough.
   - The same check runs on an original-language edit and on the backfill canonicalization.
     The dedup translation (`normalizeTitleForDedup`) skips it, because that text is only
     compared, never stored.
3. The author's **original wording is preserved** as a `PredictionTranslation` for its
   own language (hashed to the English source, so it's served as that locale's text and
   never re-translated back).
4. Any detection/translation failure falls back to storing the original unchanged, so
   forecast creation never breaks. `original_language` stays NULL (re-processable).

Bot-authored forecasts are English by construction and bypass this path.

## Editing in the original language

A non-English author edits in **their own language**, never the English canonical:

- The `GET /api/forecasts/[id]` response includes an `original` object (the original-language
  `claimText`/`detailsText`/`resolutionRules`) whenever `originalLanguage` is a non-`en`
  code. The edit form (`EditForecastClient`) pre-fills from `original` (RTL-aware) and shows
  an "editing in {language}" notice; the public *view* already renders per-locale.
- An original claim or rules whose English has changed since without it (only a hand-run SQL
  update does that) is kept (daatan#2486):
  - `translatePrediction` never translates over it. Readers in that language get the English of
    that field, with no LLM call.
  - The response carries it in `divergedOriginal`, and the form shows it in a read-only block
    above the fields. The fields hold the English: the form sends every field on save, so a
    diverged original loaded into one would be translated over the current English.
  - `detailsText` is not covered. A context update deletes its rows in every language, so the
    original-language row there can be a machine translation, and nothing in the row says which.
- On save, `updateForecast` (daatan#2473) works per text field, because the form sends every
  field on every save:
  - A field equal to the stored English, or to the author's current original (the
    original-language row whose `sourceHash` matches the English), is unchanged: it keeps its
    English and every translation row. A save that changes no text translates nothing.
  - A changed field in the original script is translated with `normalizeForecastToEnglish`
    (with the author's unchanged claim as context, or, when there is none, in the claim's slot
    of the call: never next to an English claim, which can make the detector answer "en"), and
    its original-language row is re-seeded with the author's exact text.
  - A changed field in Latin script is stored as the English as written, and the field's
    original row is dropped: there is no original left for it.
  - A field missing from the request is never cleared. Only the changed fields' rows (and the
    headline's, on a claim change) are dropped, inside the update's transaction. A claim change
    re-embeds and regenerates the headline. The slug/URL stays stable (unlike the create/backfill
    canonicalization, which sets the slug).
- If translation is unavailable, or a field comes back untranslated, the save throws
  `ForecastTranslationUnavailableError` → the route returns **503** and the author retries;
  untranslated text is never stored as the English canonical.

## Correcting the English (admin)

Re-saving the original re-runs the same translation, so a wrong English (the Eisenkot forecast,
daatan#2473: ישר rendered as another party) cannot be fixed from the author's form. An admin
fixes it in the edit page's **"Fix the English translation"** block, which calls
`POST /api/admin/forecasts/[id]/english` (`correctEnglishTranslation` in
`src/lib/services/english-correction.ts`):

- Only the English changes. The original-language row keeps its text and is re-hashed to the
  new English, so it stays the author's text and is never translated over; the other
  languages' rows are dropped and re-translate from the corrected English.
- Before saving, `checkTranslation` compares the author's original with the new English. A
  difference it finds is shown in the block, and the save goes through only on "Save anyway".
  A check that fails to run does not block the save (`check: unchecked`). An original row
  that is already stale is left alone and not checked against.
- An author who rewrites the forecast *in English* (detected by `normalizeForecastToEnglish`)
  falls through to a plain direct update.

### Express create preview

The express flow generates the forecast in **English** (keeps tags/structure correct), then —
for non-Latin input — `localizeForecastForAuthor` translates the author-facing fields
(`claimText`/`detailsText`/`resolutionRules`/`options`) into the language the user typed in
(`detectScriptLanguage`), returned as a `localized` block on the result. `ExpressForecastClient`
shows/edits that localized text (`dir="auto"`, with a "reviewing in {language}" notice) and sends
it to `POST /api/forecasts`, where `createForecast` re-derives the English canonical and records
`originalLanguage`. Fail-open: any translation failure (or English input) leaves the preview in
English. So the author never sees English from typing to publish.

## Slug aliases

When a forecast is re-slugged (e.g. a non-English slug fixed during canonicalization),
the old slug is kept in `prediction_slug_aliases`. The forecast routes 308-redirect a
retired slug to the current canonical one (`getCanonicalSlugForAlias`), so old URLs and
their SEO are preserved. See [SEO.md](./SEO.md).

## Backfill

`scripts/backfill-english-canonical.ts` canonicalizes existing non-Latin forecasts
(idempotent — only touches rows with `original_language IS NULL`). Dry-run by default;
pass `--apply` to write. Requires `DATABASE_URL` plus credentials for the Google LLM leg
(`GOOGLE_VERTEX_*` in production, `GEMINI_API_KEY` on self-host). For prod, drive it
via the `backfill-english-canonical` admin endpoint / GitHub Actions workflow rather
than the script.

### Question → statement rephrase (daatan#1359)

`POST /api/admin/forecasts/rephrase-questions` rewrites the handful of legacy claims
phrased as questions ("Will X happen?") into the statement form used everywhere else.
The rewrites are a fixed reviewed table in `src/lib/services/rephrase-question-forecasts.ts`,
not an LLM call — these are live forecasts, so the wording is a reviewed decision and a
row whose text has drifted since review is reported as `mismatch` and left alone. Pass
`?dryRun=1` to preview; re-runs report `already` and write nothing.

Changing `claimText` invalidates two derived things, and the endpoint refreshes both:
the claim embedding (backs the forecast↔article match gate) and the locale translations
(cached against `prediction_translations.sourceHash`). Slugs are deliberately **not**
regenerated — `slug` is an independent column, so leaving it alone keeps every inbound
URL working without needing an alias hop.

## UI string catalogue (`messages/*.json`)

Separate from the forecast-content translation above: `messages/{en,he,ru,eo}.json` hold the
static UI strings. `en.json` is the source; the others are hand-maintained.

`__tests__/config/i18n-completeness.test.ts` enforces four invariants — key parity across all
four locales, source coverage (every static `t('key')` resolves in `en.json`), ICU
validity (a malformed plural only throws at render time, so parity alone won't catch it), and
placeholder parity (no locale may drop an `{arg}` that English has). `he.json` is exempt from
the placeholder check: it predates the rule and deliberately hard-codes the singular in a few
count strings.

Parity can't see a component that never calls `t()`, so two local lint rules
(`eslint-rules/`, wired in `eslint.config.mjs`) cover public UI under `src/app` and
`src/components`; admin screens, long-form per-locale pages, legal text and OG cards are
excluded. `daatan/no-literal-ui-string` flags JSX text, user-facing attributes (`title`,
`aria-label`, `placeholder`, `alt`, `*Label`…) and string literals a child expression renders;
`daatan/no-browser-locale-format` flags `toLocale*String()` / `Intl.*` / date-fns relative
formatting without a locale. Hits that predate the rules are counted per file in
`eslint-suppressions.json`. A new hit fails `npm run lint`; after removing one, run
`npx eslint . --prune-suppressions` so the count only goes down.

**A locale may add a plural where English has none.** ICU messages are parsed per-locale, so
`ru.json` can carry a full `one/few/many` plural while `en.json` stays a plain string — no
en.json or component change needed. Russian requires this: a bare `{count} результатов` renders
"1 результатов". Prefer it over adding a second `*Plural` key.

### Legal pages

Terms and Privacy are translated by hand, one component per document and language
(`src/components/legal/translations/`); the English components stay the binding text and each
translation says so at its top. `src/components/legal/__tests__/translations.test.tsx` holds a
hash of the English text: when you change English, update all three translations, then the hash.
The Disclaimer is not translated.

### Glossary

Concept definitions come from [Daatan/docs: glossary.md](https://github.com/Daatan/docs/blob/main/glossary.md).

**Wagering vocabulary is deliberate.** A commitment/stake is «ставка» in Russian and `veto`
in Esperanto. The glossary's "no money, no gambling" line describes the *economics* (reputation
is the only currency) — it is not a ban on the betting metaphor in UI copy. Don't "fix" these
back to confidence vocabulary.

| Concept | Russian | Esperanto | Not |
| --- | --- | --- | --- |
| Forecast / Prediction | прогноз | prognozo | ~~предсказание~~, ~~antaŭdiro~~ |
| Commitment / stake | ставка | veto / veti | ~~stakumo~~, ~~stakita~~ (not Esperanto — `stako` is a *pile*) |
| Confidence (CU) | уверенность; unit stays `CU` | konfido; unit stays `CU` | ~~KU~~ |
| Resolution / resolved | разрешение / разрешён | solvo / solvita | ~~завершён~~, ~~rezolucio~~ (an assembly's motion), ~~decid-~~ |
| Resolver | арбитр | solvanto | ~~Резолвер~~, ~~rezolvisto~~ |
| Peer score | оценка коллег | samula poentaro | ~~пир~~ (= a feast) |
| Estimate | оценка | takso | |
| Evidence | доказательства | pruvo | ~~evidenco~~ (= obviousness) |
| Crowd / consensus | толпа / консенсус | amaso / konsenso | ~~homaro~~ (= humanity), ~~konsento~~ (= consent) |
| Stake pool | пул | kaso | ~~baseno~~ (= swimming pool) |
| Run (a program) | запуск | ruli / rulo | ~~kuri~~ (= to run on foot; intransitive) |
| Load | загрузка | ŝargi | ~~ŝarĝi~~ (= to load cargo) |
| Moderator | модератор | moderiganto | ~~kontrolanto~~ |
| Oracul (brand) | Оракул | Orakulo | ~~Orakolo~~ (common noun); Hebrew is אוראקול, not ~~אורקל~~ (#1691) |

Russian uses ё consistently (`произойдёт`, `завершён`) and the formal lowercase «вы».
Esperanto uses real diacritics (ĉ ĝ ĥ ĵ ŝ ŭ) — never the x-system.

The betting metaphor still follows the **English sentence**, not the key name: where English
says "forecasted" (`activity.committed`), "share your confidence" (`feed.discover`) or "Most
Confident" (`leaderboard.sortBy.cuCommitted`), the translation says that — not "place a bet".

## Cross-language dedup

Because every stored `claimText` is English-canonical, the bot dedup gate
(`src/lib/services/bots/`) translates a non-English candidate title to English via
`normalizeTitleForDedup` before the keyword-Jaccard and LLM duplicate checks. Without
this, a Hebrew candidate and an English existing forecast share no keywords, so a
near-duplicate slips through and two overlapping forecasts get created. Pure-Latin
candidates skip the translation (no added cost); a translation failure falls back to the
original text (fail-open, same as the rest of the gate).
