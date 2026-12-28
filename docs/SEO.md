# SEO

Overview of SEO-relevant features, structured data, and indexing integrations.

## Metadata

Root layout (`src/app/layout.tsx`) sets global OpenGraph and Twitter Card defaults.
Forecast detail pages (`src/app/forecasts/[id]/page.tsx`) override with per-forecast values:

| Tag | Value |
|-----|-------|
| `og:title` / `og:description` | Forecast claim text + description |
| `twitter:card` | `summary_large_image` |
| `twitter:site` | `@daatan_dev` |
| `twitter:creator` | Author's `twitterHandle` (if set on their profile) |

`<title>`: forecast pages set `title: { absolute: '<claim> | <appName>' }` — the route does not inherit
the root `%s | DAATAN` template, so without `absolute` the bare claim was the whole title
(daatan#1870).

**Question-form `<title>` (2026-12-19, an experiment).** On an open forecast, the `<title>` asks the
claim as a yes/no question, because people search for these as questions: "Margaret Qualley will be
cast as …" becomes "Will Margaret Qualley be cast as …? | DAATAN" (`forecastTitleQuestion()` in
`src/lib/forecast-seo.ts`). The rule is fixed text work with no LLM, and any doubt keeps the claim.
English moves "will" to the front only when the subject is a plain noun phrase: no leading clause,
no comma in the subject, no negation, no second "will", and no capitalised first word that might
be a name. Hebrew prepends "האם" and keeps negated claims. Russian is unchanged, because only a "?"
would change and that adds no search words. Resolved forecasts, untranslated locale pages, the H1,
`og:title` / `twitter:title` and the JSON-LD all keep the claim. **No probability goes in the title or
the description:** a cached snippet would show a stale number. To measure it, compare forecast-page
impressions, position and CTR in Search Console per locale, for 28 days before and after the
production tag that shipped it. Forecasts that kept their old title (resolved, guarded, ru) are the
control. If CTR doesn't move, revert. `/about` is `absolute` too (brand-led, ≤ ~60 chars). Meta descriptions are cut at a
word boundary (`truncate()` in `src/lib/forecast-seo.ts`). Other pages set a **bare** title and let
the template add the brand — a title that already carries it doubles it ("Ukraine forecasts | Daatan |
DAATAN", daatan#2060); `og:title` / `twitter:title` add the brand explicitly. Profiles read
"<name> — Forecast Track Record". The site root's title and description are `HomeV5.metaTitle` /
`HomeV5.metaDescription` in `messages/*.json` (en: "Daatan — Forecasting Platform & Expert Ratings",
daatan#2194).

A forecast the visitor may not view (`isForecastViewableByVisitor`, `src/lib/forecast-visibility.ts`)
gets the same metadata as an unknown id: the site root's landing-page (home-v5) title,
description and canonical in the route's locale, as a first-time visitor sees them, plus `noindex`
(`unavailableForecastMetadata`, `src/lib/home-metadata.ts`). A self-hosted install, whose root is
the feed, gets the feed's instead. Its `opengraph-image` checks as an anonymous visitor, since unfurlers send no
session, and renders the site card for anything that is not publicly viewable.

**Metadata placement (`htmlLimitedBots`, daatan#2055).** Dynamic routes stream metadata (found on
`/forecasts/[id]`, `/tags/[slug]`, `/profile/[id]`, `/sources/[name]`, …, which then had a
`loading.tsx`): Next.js emits
`<title>`, description, canonical, hreflang and `robots` inside `<body>` for any UA not matched by
`htmlLimitedBots`. Next's default list omits plain `Googlebot` and all AI crawlers. GSC URL Inspection
showed no `userCanonical` on those routes, and an id-URL twin indexed as its own canonical.
`next.config.js` sets `htmlLimitedBots` to Next's default regex plus Googlebot and the AI crawlers
(GPTBot, OAI-SearchBot, ChatGPT-User, ClaudeBot, Claude-User, PerplexityBot, CCBot, Amazonbot).
Those get blocking metadata in `<head>`, browsers keep streaming. The value replaces the default,
so add bots to the regex there rather than restating the list. Check with
`curl -A Googlebot <url>`: canonical must come before `</head>`.

Payload: the page carries only the newest context snapshot, projected through `slimLatestSnapshot`
(`src/lib/slim-context-snapshots.ts`) to what it draws — the stored `oracleSnapshot` carries every
source's `claimsDetail` shadow layer, which was ~1.4 MB of the 1.6 MB forecast page (daatan#1871).
Of the older ones it carries only those with a text of their own, the lines of "previous updates"
(`isPreviousUpdate`, daatan#2453): five at most on prod on 2026-12-16. The sources panel goes through `buildSourcesPanel`
(`src/lib/panel-sources.ts`): every outlet with its numbers, but at most 10 articles each. The rest
load on "Show all", so crawlers don't see them. If a client component starts reading another
snapshot field, add it to `slimLatestSnapshot`: an in-page refresh gets the fuller API rows, so a
missing field shows up only on first load.
`GET /api/forecasts/[id]/context` is not affected.

Both forecast routes (`/forecasts/[id]` and `/[locale]/forecasts/[id]`) load the forecast and every
`ForecastDetailClient` prop through `src/app/forecasts/[id]/_forecast/detail-data.ts`. Only the
per-locale parts stay in the routes: translations, metadata, JSON-LD and URLs. The locale route used to
keep its own copy, which drifted for months: no abstention flag, no evidence count, and indexer-only
sources (daatan#2351). `src/app/forecasts/[id]/__tests__/page-parity.test.tsx` fails if the two routes' props diverge again.

## Structured data (JSON-LD)

A forecast page emits up to four JSON-LD scripts (`src/app/forecasts/[id]/page.tsx`; the
locale-prefixed route `src/app/[locale]/forecasts/[id]/page.tsx` mirrors all four for he/ru (for `eo` it emits the first three but no FAQPage — there is no eo question template; `/eo` pages are `noindex` anyway) —
it previously emitted only Article + BreadcrumbList, fixed in #1295 so translated pages carry
the same structured-data strength as the English canonical):

1. **Article** (`schema.org/Article`) — `headline`, `description`, `datePublished`, `dateModified`, `author` + `creator` (both the forecast author as Person), `publisher` (DAATAN Organization). A forecast published as Daatan (#2301) has the DAATAN Organization in every author slot on the page instead of a Person; `authorJsonLd()` in `src/lib/author-json-ld.ts` builds all of them, and `/profile/daatan` describes itself as an Organization too.
2. **BreadcrumbList** — Home → Forecasts → [claim text]
3. **ClaimReview** (`schema.org/ClaimReview`, public + resolved correct/wrong only) — the forecast's resolution as a fact-check, with `author` + `creator` (DAATAN Organization), `reviewRating`, and an `itemReviewed` Claim carrying the forecast author as `author` + `creator`.
4. **FAQPage** (`schema.org/FAQPage`, public forecasts only, #1295) — one `Question`/`Answer` pair wrapping the claim in question form ("What are the chances that …?", past-tense "Did this come true: …?" once resolved), pure builders in `src/lib/forecast-seo-schema.ts`. `dateModified` is valid here because FAQPage subtypes CreativeWork. Google restricted FAQ rich results to authoritative government/health sites in Aug 2023, so this earns no Search carousel on daatan.com — it's aimed at AI-search/LLM extraction (ChatGPT, Perplexity, AI Overviews), not a Google rich result. (A visible on-page question/answer line mirroring it was removed in #1635; the JSON-LD is built server-side and unaffected.)

**No `Event` markup (removed 2026-12-19).** Forecast pages used to emit an `Event` with a
`VirtualLocation` and a free `Offer` added only to clear Google's validator warnings. A forecast is
not an event, and Google's Event guidelines exclude non-events. URL Inspection on indexed
forecast pages showed it was never treated as a rich result (only Breadcrumbs were detected),
so it brought no gain and carried a structured-data manual-action risk. Don't add it back.
ClaimReview stays: Google stopped showing its rich result in June 2025, but the markup is valid
and other consumers read it.

### Source pages (`/sources/[name]`, daatan#2339)

A source page emits one `WebPage` whose `about` is an `Organization`: name, the outlet's site
(its first news-indexer domain), its bundled `logo` when it has one ([OUTLET_LOGOS.md](./OUTLET_LOGOS.md))
and `sameAs` links to its Wikipedia article (the admin's link, else the one the button shows, daatan#2349) and Telegram channel. It is identity only: the Brier grade and the board rank are not encoded as a rating.
The visible profile (Wikidata facts, Wikipedia lead, [OUTLET_PROFILES.md](./OUTLET_PROFILES.md)) is not
put in the JSON-LD or the meta description: the Wikipedia text is CC BY-SA and shown only with its attribution.
The type stays `Organization`, not `NewsMediaOrganization`, because the board also carries
personal sites and think tanks.

Its meta description leads with the board's own numbers for an outlet on the board (Brier,
resolved predictions, head-to-head rank, read from the same cached board as `robots`), followed
by the news-indexer description when there is one. Off the board the page is `noindex` and keeps
the generic sentence.

### Retro case studies (`/retroanalysis/*`, daatan#2449)

Each case study emits an **Article** and a **BreadcrumbList** (home → Retro Analysis → case); the
`/retroanalysis` index emits a **CollectionPage** and a two-step breadcrumb. `retroJsonLd()` in
`src/app/retroanalysis/metadata.ts` builds them from the same localized `meta` strings as the page
metadata, for both route trees (English at the root, `/he|ru|eo` under `src/app/[locale]`), with
`inLanguage` and the locale's URLs. DAATAN is `author` and `publisher`. There is no `datePublished`:
the pages show no publication date. `RetroJsonLd` renders the scripts before the report body,
because `/retroanalysis/israel-2022` runs past 2 MB of HTML.

### Freshness: `dateModified` vs. `updatedAt`

`Prediction.updatedAt` is a Prisma `@updatedAt` column — it bumps on *any* row write (a
translation-cache write, a denormalized count), not specifically a probability update. The
FAQPage `dateModified` instead uses
`latestProbabilityUpdateISO()` (`src/lib/forecast-seo-schema.ts`): the latest `ContextSnapshot`
that carried a probability (already fetched for the chart via `getProbabilityHistory`), falling
back to `updatedAt` only when a forecast has no snapshots yet.

### `public/llms.txt`

A short plain-text site description for AI crawlers/answer engines (ChatGPT, Perplexity, Claude)
that don't render JS or parse JSON-LD — mirrors the format `elections.daatan.com/llms.txt` already
uses. Update it if the key-pages list changes.

> **`creator` on the CreativeWork types** (Article, ClaimReview, the nested Claim): added alongside `author` because Google Search Console flags `creator` as a recommended field on CreativeWork-derived items ("Missing field 'creator'"). `creator` mirrors the corresponding `author`.

Private forecasts (where `isPublic = false`) get only the Article + BreadcrumbList scripts.

Every JSON-LD payload is HTML-escaped before being injected into its `<script type="application/ld+json">` tag, so forecast-derived text (claim, description, author name) cannot break out of the script element and inject markup — closing the stored-XSS vector.

> **`alternateName: 'דעתן'`** on the homepage `WebSite` schema (`src/app/page.tsx`) and every
> forecast page's `Organization` nodes (`publisher` on Article, `author`/`creator` on
> ClaimReview): the Hebrew spelling of the brand name, so Google's entity graph can associate
> it with "DAATAN" even though the visible logo/title text is Latin-script everywhere. Added
> after investigating why searching "דעתן" surfaced nothing — see the sitemap note below.

## Sitemap

`src/app/sitemap.ts` — dynamically generates the sitemap from live DB data (queries cached 1h).
It returns an empty sitemap unless `APP_ENV=production`, so staging is never submitted. Included pages:

- Static routes (`staticRouteDefs`): `/`, `/forecasts`, `/leaderboard`, `/leaderboard/sources`, `/activity`, `/tags` — daily;
  `/who-foresaw` — weekly; `/about`, `/methodology`, `/privacy`, `/terms`, `/disclaimer`,
  `/accessibility`, `/contact` — monthly. `/who-foresaw` is the "Who foresaw X?" hub
  (daatan#2217): it is `noindex` while empty, and its event pages and the source board
  (`/who-foresaw/sources`) are `noindex, follow` and never listed ([RETRO_SIMULATIONS.md](RETRO_SIMULATIONS.md#public-pages))
- The retro case studies (`RETRO_PATHS` in `src/app/retroanalysis/links.ts`: `/retroanalysis`
  and its three reports) — monthly, in en, he and ru with hreflang. `robots.txt` disallowed the
  whole section from March to November 2026, so before daatan#2249 Google had crawled none of
  the case studies. The `/he|ru|eo` copies live under `src/app/[locale]/retroanalysis` and build their
  metadata with the URL locale (`retroMetadata` in `src/app/retroanalysis/metadata.ts`)
- `/he` and `/ru` versions of the localized static routes (`localeStaticRoutes`; `eo` is
  deliberately left out of the sitemap, and the `/eo` locale layout is `noindex`). Terms and
  Privacy are translated (#1934) and listed per locale; `/he|ru/disclaimer` still renders English
  and canonicals to the EN page, so it gets no locale entry or hreflang (daatan#2057).
- Public forecasts (`/forecasts/[slug]`) with status `ACTIVE`, `PENDING`, `RESOLVED_CORRECT` or
  `RESOLVED_WRONG` that pass the quality bar below — hourly while open, monthly once resolved
  (`lastModified` = `resolvedAt` for resolved forecasts). `/he/…` and `/ru/…` variants are
  listed only when a translation of the forecast exists in that language.
- Public profiles with public activity (`/profile/[username]`) — weekly
- Tags with at least **3** public **ACTIVE** forecasts (`/tags/[slug]`), daily. The filter is
  `VISIBLE_TAG_PREDICTION_WHERE` plus `MIN_INDEXABLE_TAG_FORECASTS` in
  `src/lib/services/tag.ts` (daatan#2028, daatan#2379).
  - `/he|ru/tags` and `/he|ru/tags/[slug]` exist with hreflang (daatan#2213) but are **not in the
    sitemap** until the index re-check of 2027-01-09 (daatan#2379). The pages are `src/app/[locale]/tags`; their chrome and standard
    topic names are translated, any other tag name shows as stored. `/eo/tags` exists and is
    `noindex` like every `/eo` page.
  - `/he|ru|eo/leaderboard` and `/he|ru|eo/leaderboard/sources` follow the same rules: hreflang
    (x-default/en/he/ru), a self-canonical per locale, `eo` `noindex`, and **not in the sitemap**
    until the 2027-01-09 re-check. The AI and versus boards are English only.
  - The tag page uses the same threshold: below 3 it sets `noindex`.
    - It keeps `follow` while the page lists any forecast.
    - With none it sets `nofollow`.
  - So every submitted tag is indexable.
  - On 11-29 Google was dropping one- and two-forecast tag pages as thin. Those tags had 0
    clicks in November (#2379).
- Source pages (`/sources/[name]`) for every outlet on the public sources board, i.e. at least
  `SOURCE_LEADERBOARD_MIN_PREDICTIONS` scored forecasts (`getBoardOutlets()` in
  `src/lib/services/leaderboard-cached.ts`, daatan#2337) — weekly. The same check decides the
  page's `robots`: on the board it is indexed, below the threshold it is `noindex` as a thin page.
  When the Oracul is unreachable the board reads as empty, so this fails closed: source pages
  are `noindex` and left out of the sitemap, as they then show no track record either. Author pages
  (`/authors/[author]/[outlet]`) stay `noindex` and unlisted: one byline at one outlet is thin.

The sitemap is submitted to Google Search Console. Re-submission is not needed on content updates — Google re-crawls on its own schedule.

Static routes are listed once in `staticRouteDefs` with a `localized` flag: `true` means
Google is told (via `alternates.languages`) that `/he/<route>` and `/ru/<route>` exist, but
that alone does **not** put those locale URLs in the sitemap — they only get their own `<loc>`
entries if also added to `localeStaticRoutes`. `/about` and `/methodology` were `localized:
false` and absent from `localeStaticRoutes`, so `/he/about` and `/he/methodology` were never
listed anywhere Google could discover them — confirmed via the URL Inspection API returning
"URL is unknown to Google" for both. This mattered specifically because those two pages are
the only ones with the Hebrew brand name "דעתן" as visible body text (everywhere else uses the
Latin "DAATAN"), so a search for "דעתן" had zero indexed pages to ever match. Fixed by setting
`localized: true` for both and adding matching entries to `localeStaticRoutes`.

### Quality bar: thin forecasts are excluded from the sitemap

`isSitemapEligible()` filters `predictions` before they become sitemap URLs (English and
locale variants alike). A forecast must have **either** ≥1 commitment, **or** `detailsText`
of at least 40 trimmed characters, **or** a resolved status (`RESOLVED_CORRECT`/
`RESOLVED_WRONG` — resolution is itself a content event: outcome, `resolvedAt`, regardless of
how quiet the forecast was). This targets the "bare claim line, no context, no engagement"
case specifically — a bot-drafted forecast nobody has touched yet — which was a large share of
GSC's "Crawled - currently not indexed" bucket (134 pages as of 2026-07-28). Excluding a
forecast from the sitemap doesn't noindex or 404 it — it's still directly reachable and can
still get indexed on its own merits — it just stops being actively submitted to Google while
thin, and re-enters the sitemap automatically once it gains a commitment, real detail text, or
resolves.

### Empty profiles: excluded from the sitemap and noindexed

The same thin-content bar applies to `/profile/[username]`. The sitemap query
(`src/app/sitemap.ts`) only selects public users with at least one prediction an anonymous
visitor may view (public, not `DRAFT` or `PENDING_APPROVAL`: `publishedForecastWhere()` in
`src/lib/forecast-visibility.ts`) or a commitment on one. That is the same filter
`loadProfileTab` (`src/lib/services/profile.ts`) and the profile's topic list use on the page
itself, so a profile never gets a sitemap
entry (or an indexable `generateMetadata`) for activity the public view wouldn't show anyway.
A profile with none of that is just a name and an empty activity feed, the profile-page
equivalent of a bare, untouched forecast. `generateMetadata` in
`src/app/profile/[id]/page.tsx` backs this up with `robots: { index: false, follow: true }` on
the same condition (via a filtered `_count`), so a profile reached by direct link (not via the
sitemap) still isn't indexed while empty. Both re-enter automatically — sitemap inclusion and
the `index: true` default — the moment the user has such a prediction or a commitment on one.

### One indexable URL per profile

`/profile/[username]` without parameters is the only indexable one (#2379). A topic, a tab other
than `created` and page 2+ (`?tag=`, `?tab=`, `?page=`) are `noindex, follow` with no canonical. They
used to declare the bare profile as canonical, but their content differs, so Google ignored that and
indexed them while leaving the bare profile out. `/profile/<id>` of a user who has a username
308-redirects to `/profile/<username>`, parameters kept, and `UserLink` links there directly.

## Auth-gated pages are noindexed

`/create` requires a session and redirects anonymous visitors, so it has nothing for Google to
rank and no reason to appear in search results. `src/app/create/page.tsx` sets
`robots: { index: false, follow: false }` in its `metadata` export.

## Crawlable internal links (daatan#2027)

Forecast and tag pages are reachable through real server-rendered `<a href>` links, not only
through the sitemap. `src/lib/services/crawl-links.ts` (every reader wrapped in
`unstable_cache`) feeds:

- `RelatedForecasts` — on a forecast page, other public forecasts sharing a tag
- `LatestForecasts` — recent forecasts and top topics on home-v5
- `/tags` and `/he|ru|eo/tags` — the tag index pages (only `/tags` is in the sitemap). Tag links
  on cards, the forecast page and home-v5 keep the reader's locale (`localeHref`)
- `PaginationLinks` — prev/next links on paginated lists (renders nothing for one page)

Each `?page=N` (N ≥ 2) of `/forecasts` and `/tags/<slug>` is its own page with a self-canonical
and a "— Page N" title; page 1 and junk values keep the bare URL (`pageHref`/`parsePageParam` in
`PaginationLinks`). A page past the last one 404s. Tag pages canonicalized every page to page 1
until daatan#2449.

Links use the same visibility filter as `/forecasts` and `/tags/<slug>`, so each lands on a
page that shows the target.

Forecast cards link the forecast page in the reader's language: `forecastHref()`
(`src/lib/forecast-href.ts`) gives `/he/forecasts/<slug>` on a Hebrew page and the root path in
English. Until daatan#2336 every card linked the English page, so `/he/forecasts` and
`/ru/forecasts` had no link to a translated forecast. Google reached those pages mostly through
the sitemap and hreflang, and in November 2026 left 115 of them "Discovered – currently not
indexed".

`/leaderboard` and `/leaderboard/sources` are server-rendered too (daatan#2212). Before, they were
client pages that fetched `/api/leaderboard*` after hydration. `robots.txt` disallows `/api/`, so
Googlebot only ever saw "Calculating rankings..." and no profile or source links. The server
pages read the same `unstable_cache` entries as the API routes
(`src/lib/services/leaderboard-cached.ts`) and pass the first view as props.

The user board renders the default Brier sort for the URL's `?tag=`, with a real
`<a href="/profile/…">` on every name. A client fetch runs only when the sort or topic changes.
The source board takes its rows entirely from props, because view, tag and sort changes are
`<Link>` navigations that re-render the server page. Regression coverage:
`src/app/leaderboard/__tests__/ssr.test.tsx`.

## Server-rendered content (Soft 404 prevention)

A forecast page must carry **substantive, unique text in its initial SSR HTML** — not
just a claim line wrapped in the sitewide nav. When the server pre-render is thin and
near-identical across thousands of pages, Google's thin-content heuristic files them under
**"Soft 404"** (HTTP 200 but treated as an error) and drops them from the index, which also
lowers the whole domain's crawl rate.

These anti-patterns previously starved (or destroyed) the pre-render; all are fixed:

- **Route-level `loading.tsx` on public routes** (added 2026-07-27, removed in daatan#2450). It
  wraps the page in a Suspense boundary, so Next sends `200` and a spinner-only `<main>` before
  the page runs. The real content followed 0.2–0.45 MB later in a `<div hidden id="S:…">` moved
  into place by inline JS. `notFound()` became `200` + `noindex`, and `permanentRedirect()`
  became `200` + `<meta http-equiv="refresh">` (so `/forecasts/<cuid>` was no 308). The routes in
  the sitemap (`/forecasts`, `/forecasts/[id]`, `/tags/[slug]`, `/leaderboard`,
  `/leaderboard/sources`, `/sources/[name]`, `/profile/[id]`, `/activity`) have none now. A
  `loading.tsx` in a parent segment wraps every child route too. **Don't add one to an indexable
  route.** Show pending state in the client instead. The `[locale]` routes never had one.
- **`isMounted` date gates** — dates rendered `''` on the server and only filled after
  hydration. They now render via the hydration-safe `formatDisplayDate` /
  `formatDisplayDateTime` helpers (`src/lib/utils/date.ts`), which pin a fixed `en-US`
  locale + `timeZone: 'UTC'` so server and client emit identical text (no mismatch, no gate).
- **Collapsed-by-default `{open && …}` conditional rendering** — the resolution rules and the
  whole AI-context card (summary, AI estimate, reasoning, Oracul sources) were *absent from
  the DOM* until expanded. They now always render into the DOM and collapse via a CSS `hidden`
  class instead of being removed, so crawlers see them (content inside collapsed/hidden
  accordions is indexed under mobile-first).
- **`VOID`/`UNRESOLVABLE` forecasts with zero commitments** — no one ever staked on them, so
  there's no history worth preserving and no unique content beyond the claim line. Both
  `src/app/forecasts/[id]/page.tsx` and `src/app/[locale]/forecasts/[id]/page.tsx` call
  `notFound()` for this case instead of rendering a thin `noindex` page at HTTP 200 (the
  locale route was missing this check until 2026-07-28 — confirmed via GSC's Page Indexing
  report showing the "Soft 404" bucket).
- **Mount-time refetch clobbering SSR content on failure** — `ForecastDetailClient` refetches
  `/api/forecasts/[id]` after hydration, but `robots.txt` disallows `/api/`, so under
  Googlebot's renderer that fetch always fails — and the error screen ("Failed to load
  prediction") replaced the fully-rendered SSR content. Confirmed live via GSC "Test Live
  URL" 2026-08-19: healthy pages rendered as the error page and were filed as Soft 404
  (daatan#1497). A failed refetch now keeps the SSR-seeded content; the error screen only
  shows when there was no `initialData` (pure client-side entry).

Additionally, `ForecastDetailClient` renders a **server-side facts line** under the `<h1>`
(English/canonical locale): author · opened/resolves dates · forecaster count · community
consensus · AI estimate · status. This guarantees unique prose even on one-line claims that
have no description or sources yet. Regression coverage:
`src/app/forecasts/[id]/__tests__/ForecastDetailClient.ssr-content.test.tsx` and the
"collapsed by default" case in `src/components/forecasts/__tests__/ContextTimeline.test.tsx`.

> Verify after deploy: fetch a forecast as Googlebot and strip `<script>` — the claim, the
> facts line, the resolution rules, and (when present) the AI reasoning/sources must be in the
> visible HTML. Then in Search Console, URL Inspection → "Test live URL" on a few previously
> soft-404'd slugs and **Validate Fix** on the Soft 404 issue.

## Unknown paths answer 404

Any first path segment the app doesn't serve (`/wp-admin`, `/.env`, a typo like `/forecast`)
would otherwise fall into the `[locale]` dynamic segment. Its layout calls `notFound()`, but
under Cache Components (Next ≥ 16.3) the App Shell is streamed first, so a browser got
**200** with an error document. Crawlers on `htmlLimitedBots` render blocking and already got
404. `src/proxy.ts` now answers unknown first segments itself: a small static HTML **404**
page (`notFoundResponse()`, `noindex`) for every user agent, with nothing rendered.

v1.91.37 rewrote them to `/_not-found` instead, and that rewrite left the process. Next serves
a proxy rewrite in-process only when its origin is the server's own (`https://0.0.0.0:3000` in
prod). The rewrite URL was cloned from `req.nextUrl`, and NextAuth's `auth()` wrapper had
already given it `NEXTAUTH_URL`'s origin (`https://daatan.com`). So Next fetched it back
through nginx, the request re-entered the proxy, and it looped until nginx answered 502
(`upstream sent too big header`) or 429 (`page_limit` on the box's own IP). The first-visit
landing rewrite (`/` → `/home`) hit the same bug: every first visit logged a second
`GET /home` from the server's own address. Since #2420, `src/proxy.ts` builds every rewrite
with `internalRewriteUrl()` (`src/lib/internal-rewrite.ts`) from the URL Next passed in. Never
build one from `req.nextUrl`.

The allowlist lives in `src/lib/top-level-routes.ts` and covers locales, `src/app` route
dirs, metadata routes and `public/` entries. `__tests__/config/top-level-routes.test.ts`
fails when it drifts from the filesystem, so **a new top-level route or `public/` file must
be added there**. The pre-push hook always runs it (`scripts/run-related-tests.sh`), and CI runs the
whole suite. `vitest related` can't select it, because it reads the filesystem instead of importing the routes. Still 200: paths the proxy matcher skips (anything starting with `api`,
`_next/static`, `favicon.ico`, …) and a bad id under a route that still has a `loading.tsx`
(`/authors/[author]/*`, `/leaderboard/ai`, `/leaderboard/versus`, `/notifications`,
`/commitments`), which also sends `noindex`. `/forecasts/<bad-slug>` answers 404 since daatan#2450.

## OG-image routes are excluded from the index

`opengraph-image.tsx` route handlers (`src/app/opengraph-image.tsx`,
`src/app/forecasts/[id]/opengraph-image.tsx`, `src/app/profile/[id]/opengraph-image.tsx`, …)
return `200 image/png` — never HTML. They exist only so `<meta property="og:image">` on every
forecast/profile page has something to point at for social-preview cards. Googlebot still
crawls them as page candidates (one per page that links them) and rejects them, which piled up
as **"Crawled - currently not indexed / Failed"** in Search Console (49% of that bucket as of
2026-07).

Fix: `src/proxy.ts` sets `X-Robots-Tag: noindex` on any response whose path ends in
`/opengraph-image`. They stay out of the index, but not out of that bucket: on 2026-12-17 Search
Console still filed freshly recrawled images under "Crawled - currently not indexed" (about 450 of
806 URLs), so validating a fix for that bucket keeps failing.
Deliberately **not** done via a `robots.txt` `Disallow`: blocking only Googlebot from a path
requires a `User-agent: Googlebot`-specific block, and per RFC 9309 user-agent groups don't
merge with the wildcard `User-agent: *` group — every other `Disallow` rule would need
duplicating into it or Googlebot would crawl `/admin/`, `/api/`, etc. unrestricted.
`X-Robots-Tag` works on any content type and needs no robots.txt change. Social-preview
crawlers (Twitterbot, facebookexternalhit, Slackbot, …) fetch the raw image bytes and ignore
the header, so link previews are unaffected. Regression coverage:
`__tests__/config/middleware-routing.test.ts` ("OG-image noindex header").

## Slugs & canonical URLs

Slugs are English (forecasts authored in another language are canonicalized to English at
creation — see [TRANSLATIONS.md](./TRANSLATIONS.md)). Reaching a forecast by raw id, or by a
**retired slug** (kept in `prediction_slug_aliases` after a re-slug), 308-redirects to the
current canonical `/forecasts/[slug]`, so old links and their SEO are preserved.

Retired routes are permanent (308) redirects in `next.config.js` `redirects()`: `/predictions[/:id]`
→ `/forecasts[/:id]`, and `/elections[/*]` (plus `/<locale>/elections[/*]`) →
`https://elections.daatan.com/*` — the in-app elections matrix was removed in favour of the
standalone app (#2011). `/tags/elections` is a normal tag page and is not redirected. Regression
coverage: `__tests__/config/next-redirects.test.ts`.

## Search-engine notification

`src/lib/services/indexnow.ts` exposes `notifySearchEngines(slug)` — a fire-and-forget
fan-out called on every event that creates, changes, or moves a forecast URL. It pings two
independent channels, each a no-op until its own env var(s) are set:

- **IndexNow** (`notifyIndexNow`) — Bing/Yandex/Seznam. **Does not reach Google.**
- **Google Indexing API** (`notifyGoogle`) — Google directly (see below).

**Triggering events** (all route through `notifySearchEngines`):

| Event | Code path |
|-------|-----------|
| Forecast published | `publishForecast()` in `src/lib/services/forecast.ts` |
| Forecast approved | `approveForecast()` in `src/lib/services/forecast.ts` |
| **Forecast re-slugged to English** | `canonicalizeForecastToEnglish()` in `src/lib/services/forecast.ts` |
| Forecast resolved | `resolvePrediction()` in `src/lib/services/prediction-resolution.ts` |
| Admin status change (VOID/UNRESOLVABLE) | `src/app/api/admin/forecasts/[id]/route.ts` |
| Forecast rejected | `src/app/api/forecasts/[id]/reject/route.ts` |

> The re-slug trigger matters most for non-English forecasts: canonicalization mints a brand-new
> English URL and leaves the old slug only 308-redirecting. Without this ping the new URL stays
> undiscovered until the next sitemap re-crawl. All events are public-gated (`isPublic`).

### IndexNow (Bing/Yandex)

IndexNow is a push protocol that notifies Bing and Yandex immediately when a URL changes.

> **DuckDuckGo needs no separate work.** DDG sources its web results from Bing, and has no
> webmaster console, sitemap submission, or site-verification of its own. Whatever Bing
> indexes is what DDG serves, so the IndexNow path below covers it. (DuckDuckBot exists but
> only fetches favicons and instant answers; `robots.txt` already allows it via `User-Agent: *`.)

1. A shared key (`711ada60e0032e070ede0e05de85a79e`) is hosted at `public/711ada60e0032e070ede0e05de85a79e.txt`.
2. On each event, a POST goes to `https://api.indexnow.org/indexnow` with the URL.
3. Disabled (no-op) when `INDEXNOW_KEY` is not set.

**Setup checklist (one-time):**

- [x] `INDEXNOW_KEY` added to `daatan-env-prod` Secrets Manager
- [x] Key file deployed at `/711ada60e0032e070ede0e05de85a79e.txt`
- [x] `INDEXNOW_KEY` / `GOOGLE_INDEXING_*` passed through in `docker-compose.prod.yml` / `docker-compose.staging.yml`
- [x] Key validated end-to-end against the live IndexNow API (see below) — no Bing Webmaster Tools registration step is required

> **The key file *is* the registration.** IndexNow authenticates a submission by fetching
> `keyLocation` and comparing its contents to the submitted `key`; there is no separate
> enrolment that gates submissions. The Bing Webmaster Tools "IndexNow" tab is a reporting
> view, not a switch. Verified 2026-08-10 — `GET /711ada60e0032e070ede0e05de85a79e.txt`
> returns `200` with the bare key, and a live submission to `api.indexnow.org` returns `200`
> (accepted). An earlier revision of this checklist carried an unchecked "register the key in
> Bing Webmaster Tools" box, which read as an outstanding gap for months; it never was one.

**Env var:** `INDEXNOW_KEY` (optional server-side; see `src/env.ts`)

> Being in Secrets Manager / `.env` is not enough on its own: `docker-compose.prod.yml` and
> `docker-compose.staging.yml` only pass through vars explicitly listed under each `app`
> service's `environment:` block. A var missing from that list is silently absent inside the
> container even though `.env` has it — this bit `INDEXNOW_KEY` and both `GOOGLE_INDEXING_*`
> vars for a stretch (fixed here), so add any new server env var to both compose files' `app`
> service(s), not just to Secrets Manager.

If the key file is ever lost (e.g., regenerated `public/` directory), re-add `public/{key}.txt` containing only the key string.

**Bulk backlog resubmission.** The per-event ping only covers forecasts changed *after*
the feature shipped, so the pre-existing backlog was never submitted (Bing Webmaster Tools
nags about this under "publish all your latest relevant URLs"). `POST /api/admin/indexnow/resubmit`
(ADMIN-only) pushes **every indexable URL at once**: it reads the live sitemap — the single
source of truth for what's indexable — and submits those URLs via `notifyIndexNowBulk` (batches
of 10,000). Safe to re-run after large backfills (e.g. the English-canonicalization re-slug pass).
No-op without `INDEXNOW_KEY`; the sitemap is empty off-production, so it only does real work on prod.
Trigger it as an authenticated admin, e.g. from the browser console on daatan.com:
`fetch('/api/admin/indexnow/resubmit', { method: 'POST' }).then(r => r.json()).then(console.log)`.

### Google Indexing API

Unlike IndexNow, Google does not accept third-party push pings, so `notifyGoogle` calls Google's
[Indexing API](https://developers.google.com/search/apis/indexing-api/v3/quickstart) directly. It
signs a service-account JWT (via `jose`), exchanges it for an access token, and POSTs
`{ url, type: 'URL_UPDATED' }` to `urlNotifications:publish`. No-op unless both env vars are set.

**Env vars:** `GOOGLE_INDEXING_CLIENT_EMAIL`, `GOOGLE_INDEXING_PRIVATE_KEY` (service-account creds; see `src/env.ts`).

**Setup (one-time):**

- [ ] Create a Google Cloud service account; enable the **Indexing API** on the project.
- [ ] In [Search Console](https://search.google.com/search-console) → Settings → Users and permissions, add the service-account email as an **Owner** of the `daatan.com` property.
- [ ] Set `GOOGLE_INDEXING_CLIENT_EMAIL` and `GOOGLE_INDEXING_PRIVATE_KEY` (the SA key's `client_email` / `private_key`; newlines may be `\n`-escaped) in `daatan-env-prod`.

> **Caveat:** the Indexing API is officially scoped to `JobPosting`/`BroadcastEvent` content. It is
> used here as a best-effort discovery nudge; Google may ignore or rate-limit other content types.
> The sitemap remains the authoritative discovery path — resubmit it in Search Console after large
> backfills (e.g. the English-canonicalization re-slug pass).

## Site root: first-visit rewrite to `/home`

`src/proxy.ts` + `src/lib/first-visit.ts` (#1840). An anonymous visitor without the
`daatan_home_v5_seen` cookie who opens `/`, `/he`, `/ru` or `/eo` gets the matching
`/home` page **served in place** (`src/proxy.ts` rewrite, status 200, URL stays `/`; query string kept; the
page's canonical is the root — see below). It was a 307 redirect until 1.65.416 (#1867); a rewrite saves a request and gives
crawlers a 200. Crawlers have no cookie, so they get the same page as a first-time visitor — no
user-agent sniffing, nothing cloaked. Not rewritten: signed-in users,
self-hosted installs, and filtered feed links (`status`, `tags`, `sortBy`, `q`, `page`).

The cookie is set client-side by `HomeSeenMarker` when the home-v5 page itself is displayed
(1 year, `SameSite=Lax`); link prefetches never run it. It was renamed from `daatan_feed_seen`
(set by opening `/forecasts`) so that returning users who had never seen home-v5 get it once too.
After that the root shows the
forecast feed as before. The feed itself stays indexable at `/forecasts`; the root's own
indexable content is now the home-v5 page. The left menu has "Forecasts" → `/forecasts` and
"Home" → `/home` (hidden on self-host).

`watchdog.yml` sends the same cookie, by name, to check the feed at `/`, and it counts any redirect on
the pages it checks (`/`, `/forecasts`, `/leaderboard`, `/auth/signin`) as a failure. If you rename the
cookie or redirect one of those pages, change the workflow in the same PR.

**Path (2026-11-16):** the page lived at the preview path `/home-v5` until v1.70.5; it is now
`/home` (`/he/home`, …), and `/home-v5` (with or without a locale prefix) 301-redirects there
(`next.config.js`). The component directory is still `src/components/home-v5/`, and so is the
cookie name — renaming the cookie would show the page again to everyone who has seen it.

**Canonical = the root (daatan#2057, 2026-10-29).** `homeV5Metadata` declares `/`, `/he`, `/ru` as
canonical and hreflang, so the `/home` paths fold onto the root, and the sitemap lists `/`, `/he`,
`/ru`. Until then the canonical was `/home-v5`, and GSC split the homepage across two URLs
(`/` 91 vs `/home-v5` 66 impressions per 28 days). The page emits the site-level `Organization` +
`WebSite` JSON-LD (with a `SearchAction` to `/forecasts?q=`). Its metadata sets `og:image` /
`twitter:image` explicitly, because setting `openGraph` replaces the inherited one.

## Weekly measurement loop (platform#13)

`.github/workflows/seo-report.yml` (Mondays 06:00 UTC) posts a GSC + Yandex.Webmaster
snapshot for daatan.com AND elections.daatan.com to the clean Telegram channel:
7-day totals vs the prior week, tracked election-keyword impressions (list in
`scripts/seo-report.py`, mirroring Daatan/docs `seo.md` tiers 1–3 — sync manually),
clicks by page section, sitemap errors/warnings, Yandex indexed counts. Secrets:
`GSC_SA_KEY` (seo-mcp service account), `YWM_OAUTH_TOKEN`. The GSC API cannot read
the Page-indexing (coverage) report — the 0-coverage-alerts goal still needs a
periodic Search Console UI check. CrUX/Core-Web-Vitals is absent until the Chrome
UX Report API is enabled in the GCP project.
