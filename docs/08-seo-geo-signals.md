# 08 — SEO / SERP / GEO signal reference

*The search-signal families (S1–S6) as centrally-pulled **signals** under the
[signal contract](02-signal-contract.md). This is the domain reference; the
contract defines shapes/flags/latency rules, [doc 03](03-attribution.md)
defines how any of it becomes a causal claim, and the ledger ([doc 00](00-objective-and-roi.md))
is where value is booked — positions and citations are inputs, never outcomes.*

The asset's own report ([doc 02](02-signal-contract.md)) covers the *on-asset*
half of each asset's health. This doc specifies the *demand-side* half: organic search and AI
answer engines, asset-agnostic from day one, same as the signal contract.

**Two facts determine the design:**
1. **A citation in an AI Overview has replaced the featured snippet ("position
   zero") as the top placement.** With an AI Overview present, organic #1
   loses ~58% of clicks; *cited* pages get ~2.3× the CTR of uncited ones. So we
   track "are we cited?" as a first-class dimension next to rank.
2. **Brand mentions predict AI visibility ~3× better than backlinks do**
   (Ahrefs, 75k brands). So brand-demand and mention signals are KPIs, not vanity metrics.

## Signals live in Notice, not in asset workers {#signals-live-in-noticeos-not-in-asset-workers}

Unlike the asset's report (each asset reports on itself), SEO signals are
pulled **centrally** by Notice crons: the external APIs (GSC, GA4,
DataForSEO) need portfolio-level credentials and a shared spend budget, and
none of it requires code inside the asset. Assets contain no search-signal
code; the Tower joins the asset's report × search signals on the asset id. One table family in the store, one row per (asset, date, signal).

## Signal families

### S1 — Domain-wide ranking intelligence

The weekly central DataForSEO collection reads each launched domain from Postgres and
archives up to 1,000 current Google rankings in the asset's saved market
(United States · English by default). Each row keeps the
query, ranking URL/type/position, estimated demand, CPC, difficulty, intent,
SERP features, estimated visits/cost, rank-change fields, and any AIO-reference
result. This broad inventory is used for:

- current top-3/top-10/top-20 footprint;
- ranked near-win recommendations that exclude navigational and home-page
  queries before prioritizing volume, rank, CPC, and difficulty;
- locally retained week-over-week rank gains/losses;
- AIO-reference counts without relabeling ordinary organic rows as AI.

The 1,000-row ceiling is explicit and means “highest-volume provider rows,” not
complete keyword coverage.

The asset-detail read model exposes a bounded current query baseline from
this archive even before a second weekly snapshot exists: modelled monthly
searches, organic position, keyword difficulty, landing page, SERP AI Overview
presence, and query-level `ai_overview_reference` citation position. It joins
those facts by normalized query to GSC/BWT movement for presentation, but never
labels search volume as impressions. Rank movement is local evidence only when
the same query/page pair exists in two retained snapshots.

### S1b — Tracked-query SERP panel

The weekly Monday DataForSEO collection's `serp-panel` family hands one search per
(tracked term, device) in to DataForSEO's queue (`serp/google/organic/task_post`)
and fetches its result, with `load_async_ai_overview` and `resolve_goto_urls` set.
**Collect now**, and the daily recovery of a standalone installation, ask
`serp/google/organic/live/advanced` instead. The answers are archived to the same
immutable R2 + append-only manifest boundary as the other families (one manifest row per asset per
run, the per-query responses as its pages). The panel itself is
[`config/serp-panel.json`](../config/serp-panel.json) (+ README sibling); the
flattened family is `dataforseo-serp-panel.csv`. Full collector behavior:
[workers/ingest/README §The tracked SERP panel](../workers/ingest/README.md#the-tracked-serp-panel-serp-panel-s1b).
The rules that differ from "one family, one call":

- **Every tracked term is read on both devices.** Most food/health search is
  on a phone, and phone result pages show blocks that take clicks on different
  queries. One call per (query, device), still one family, one archive and
  one manifest row per asset per run. The device is stored in the archived
  request body — a documented provider field — and appears in
  `dataforseo-serp-panel.csv` as a `device` column. The executive snapshot's
  AI Overview evidence stays desktop.
- **Depth is 20**, not the whole result page: an asset below it records **no
  rank**, which the CSV and the Tower both show as "not inside the tracked
  depth" rather than "not ranking".
- **A missing AI Overview and an unreadable one are different facts.** Where
  the asynchronous overview does not load, `aio_present` is **unknown** (empty),
  never `false`; only a cleanly parsed page with no overview records `false`. The
  `search-striking-distance` rule treats unknown exactly like an untracked query.
- **`secondPos`, `features[]` and `sitelinksUs` are flattened** as
  `second_rank`/`second_url`, `serp_features` and `sitelinks_us` — no new
  provider spend, because the response was already paid for. `sitelinks_us` is
  three-state like the `aio_*` pair: empty means the asset had no result
  inside the tracked depth, so there was no result of ours that could show
  sitelinks — read as `false`, it would raise the sitelink-loss alert every
  week a ranking dropped below depth 20. What deliberately stays in the archive
  rather than becoming a column: overview text and full citation lists, result
  titles and snippets, the question text inside
  `people_also_ask`/`related_searches`, and paid blocks —
  [scripts/README §dataforseo-serp-panel.csv](../scripts/README.md) gives the
  reason for each.
- **The alert rules below are built but not switched on**: no scheduled job
  evaluates them, so the panel is still an input to the Search tab's tracked
  terms and the `search-striking-distance` gate, not to the Needs Attention section.
  The alert rules section below gives what each rule reads.

**Every collection is reviewed by a person.** When a panel collection
arrives, the runner job in `scripts/os-up.mjs` files a `panel-review` task into
the asset's own task project — due seven days later, one per asset per
panel day, based on the `GET /api/serp-panel-landings` read. The panel data
is of no use until someone triages it. The panel day sets the date and the
review covers the week's whole collection — the broad inventory, the link and
LLM families and the asset's own GSC/GA4/Bing exports arrive on the same
schedule. What closing that task requires — reviewing the panel, then the
inventory of the week's other families — is written into the task by
`scripts/runner/panel-review.mjs`; the triage state is stored in the task
snapshot as `panelReview` so the Tower can show an asset whose review is
overdue.

That task also tells the agent to propose new terms with the
`propose_search_terms` tool when a decision depends on how a few searches rank
over time. A term can carry a last day (`until`); the collector requests no
result page for it after that day
([config/serp-panel.README.md](../config/serp-panel.README.md#proposed-terms)).

**Cost:** each tracked query is one metered call **per device**, planned at
$0.0024; a panel of 25 terms is at most $0.12 a Monday, about $0.52 a month
against the $25 cap. A panel starts only when the cap has room for all of its
searches, and it fails closed under the same portfolio cap as every other
family.

A hand-picked panel of 10–31 head terms and strategic bets provides the
mobile/desktop monitoring of neighbouring results and exact citations:

```jsonc
{ "asset": "example.com", "date": "2026-07-06", "query": "example calculator",
  "device": "mobile", "bestPos": 3, "bestUrl": "/", "secondPos": 4,
  "top3": ["example.org", "example.gov", "example.com"],
  "aio": { "present": true, "citesUs": false, "cites": ["example.org", "..."] },
  "features": ["people_also_ask"], "sitelinksUs": false }
```

An asset's panel seed is its row in `config/serp-panel.json`: its brand and
navigational terms, the head terms it gets impressions for, and the bets its
current plan is testing — for example `example` · `example login` ·
`example calculator` · `best free calculators`. Its queries are that asset's
own; an installation keeps the history of each seed in its own notes.

*Add a query when Search Console shows four-figure impressions at position 1–5
with zero clicks and several URLs sharing byte-identical impression counts on
every date — the pattern produced by one SERP block crediting the asset,
not by pages competing. Search Console data cannot show whether that block is
an AI Overview; the panel records exactly that.* A provider error on a query
leaves **every column unknown**, not `false`: the call is billed, returns no
data, and is recorded as such; the next scheduled run retries it.

### S1c — Discovery (net-new demand and the competitive set)

Every other search family in this doc covers only **existing** terms: S1
reads what an asset already ranks for, S1b reads terms an operator already
chose, S2 reads queries that already received an impression. None of them can
propose a term the portfolio has never targeted, so Decide could rank existing
opportunities but never find a new one; that is the difference between
optimizing a page and choosing what to build.
[Doc 13](13-opportunity-scouting.md)'s opportunity scouting has no input
without these families.

Two families, both read **every 28 days** rather than weekly:

- **`keyword-ideas`** (`dataforseo_labs/google/keyword_ideas/live`) — net-new
  demand, top 100 by search volume. **Seeds come from the asset's own
  `config/serp-panel.json` head terms**, not from a new config file and not from
  the stored `ranked-keywords` archive: the panel is the operator's own statement
  of which terms matter, it is already loaded by the collector, and reading the
  archive instead would put an R2 fetch and a gzip parse inside a paid
  collection. An asset with no panel has no declared head terms and therefore
  gets no ideas, rather than ideas generated from a guess.
- **`serp-competitors`** (`dataforseo_labs/google/competitors_domain/live`) —
  top 20 ordered by `intersections`, i.e. how many of *our* keywords a domain
  also ranks for. A bigger domain that shares none of our keywords is not a
  competitor. Without it, competitors are found only incidentally from the
  `top3` of whichever panel queries happen to be tracked, so the competitor
  list would depend on the panel rather than on the market.

**Why the monthly cadence matters.** Net-new demand and the competitive set
do not change week to week; collecting them weekly would pay for four copies of
the same result. ~$0.02 a call means ~$0.20/month across a small portfolio
versus ~$0.87 at weekly — small on its own, but keeping each family's cost low
is what keeps total spend within a $25 cap.

**Two cadences, two separate checks.** The read models check whether a
`report_date` is complete against `DATAFORSEO_BASE_REPORTS`. Six families are
read every 28 days: these two, the two AI mention families in S3 and, at most
that often, the two about competitors. Each is
expected to be absent from three `report_date`s in four, so listing it there
would mark three weeks in four incomplete. "Was this week complete?" and
"which families may be requested for this asset?" are separate questions:
`dataForSeoReportsFor` handles the first, and the collector's
`dataForSeoFamiliesFor` (reading the REPORTS registry and its `appliesTo`)
handles the second.

**Two more families start from the competitor report.** `competitor-terms` lists
searches a close competitor ranks for and the asset does not.
`competitor-questions` lists questions where an AI answer names the closest
competitor and not the asset. [Paid reports about
competitors](#paid-reports-about-competitors) says what they cost and how they
are used.

**One more family asks the tracked searches in Google AI Mode.** `ai-mode` shows
whether the answer links to the asset, with which page, and to which other
domains. It is off until a server's settings name it. [Google AI Mode
report](#google-ai-mode-report) says what it costs and how to switch it on.

**Deliberately not built.** Local-pack and Google Business Profile families
are not collected — no portfolio asset is a local business. Historical SERP
families are not collected because the archive builds its own history every
Monday and paying for backfill would duplicate it.

### S2 — GSC daily pull (free, richest)
Search Analytics API nightly per asset: clicks/impressions/position by query and
by page. The analysis archive also retains page×country, page×device,
page-level search appearances, image-search page×query, and Discover pages.
Discover is collected in **probe mode**: while every completed run for a
asset has returned nothing, only the newest revision date is requested, so a
family the asset does not participate in costs one request a day instead of
four. The full revision window resumes as soon as a run returns a row.
Store the raw data; derive the views that decisions are based on:
- **Position-bucket distribution over time** — counts + impressions in pos 1–3 /
  4–10 / 11–20 / 21+. An asset with a few dozen queries in the top 3 and
  hundreds at 4–10 has most of its queries just below the top 3; for such a
  asset, this chart tracks the strategy directly.
- **Striking-distance list, auto-refreshed** — pos 4–12 × impressions ≥100,
  the standing to-do list for content work.
- **Brand vs generic split** (per-asset regex over the brand's spellings)
  — branded-impressions trend is the leading indicator for sitelinks, AI
  visibility, and algorithm-update resilience.
- **CTR-vs-position curve** vs benchmarks (no-AIO ~3.3% / AIO-cited ~2.1% /
  AIO-uncited ~0.9%) — flags title/snippet problems: a page can stay under 1%
  CTR on five-figure impressions for a quarter before anyone notices.
- GSC's **[Search Generative AI
  report](https://support.google.com/webmasters/answer/16984139)**
  (AIO/AI-Mode impressions, impressions-only) — ingest when the API exposes
  it. The documented
  [Search Analytics API](https://developers.google.com/webmaster-tools/v1/searchanalytics/query)
  has no generative-report type, so ordinary Web Search data must not be
  relabeled as AIO-specific.

### S3 — AI/GEO visibility
- **GA4 "AI Assistant" channel**: sessions/wk from chatgpt.com, perplexity.ai,
  claude.ai, etc. The daily `landing-page-acquisition` archive keeps the
  landing URL beside source, channel, engagement, key events, and revenue.
  Treat it as a *lower bound* — not every assistant supplies a usable referrer.
- **DataForSEO LLM-mentions** target metrics for Google and ChatGPT, read every
  28 days: reported mentions, represented AI search volume, and leading source
  domains. DataForSEO takes 60 days to update all of this data, so a weekly read
  would mostly pay for the same answer again. The asset's **Search** tab keeps the
  last totals between reads and shows the date they were read.
  The endpoint accepts one task, so assets/platforms are separate calls
  rather than one combined portfolio batch. These are provider-dataset coverage
  metrics, not unique people or attributable sessions.
- S1b's `aio.citesUs` is exact, per-query, live-SERP citation state for the
  terms on an asset's panel. It covers the panel and nothing else — a query
  nobody tracks is unknown, not uncited.

### S4 — Authority & links
- **DataForSEO backlinks** weekly: current domain rank/backlinks/referring
  domains plus the provider's weekly-grouped 90-day new/lost series. The
  executive cards show net referring-domain direction.

  Two bounded detail families, `backlinks-referring-domains` and
  `backlinks-anchors`, run on the same weekly cadence and the same immutable
  R2 + append-only manifest boundary. A summary count and a weekly delta
  cannot identify which domain was lost; these families exist so "we lost 12
  referring domains this week" can become a list of reclamation targets.

  Both are capped at the top 100 rows, ordered so that a truncated read still
  contains the rows that matter: referring domains by `rank` descending
  (the links worth having, not whichever scraper farm links most times), anchors
  by `referring_domains` descending (an anchor profile is read as a
  **distribution**, and the top rows show most of it). The cap is chosen for
  cost first and coverage second — the Backlinks API bills $0.024/request +
  $0.000036/row, so 100 rows is ~$0.0276 a call against the $0.25 per-family
  reserve.

  The anchor read is also an AI-visibility input, not only a risk one: this
  doc's second premise is that brand mentions predict AI visibility ~3x better
  than backlinks, and brand-vs-exact-match anchor share is the closest measure
  of that in the link families.
- **Reclamation pipeline** as a first-class table (target page, dead URL it
  replaces, contact, status, won-link URL) — wins are events on the timeline.
  This tactic applies wherever a dead .gov/.edu resource has a successor.
- Ahrefs free DR checkpoint quarterly.

### S5 — Tech/GEO hygiene (regression guards)

The nightly half that only fetches pages — static-HTML depth, robots AI
access, sitemap and page structure — runs at 04:00 UTC in
`workers/ingest/src/hygiene.ts`, storing one row per (asset, check, day) in
`hygiene_checks`. Plain HTTPS requests to the asset, no provider and no
quota. Full behavior, reporting rules, and the parser's documented limits:
[workers/ingest/README §Hygiene guards](../workers/ingest/README.md#hygiene-guards-s5--the-served-layer).

- **Page-level directives**: `<meta name="robots">` and `X-Robots-Tag` are
  read on a sample of real pages per asset per night, under rule
  `hygiene-page-directives`: the ten busiest pages in GA4, else in Search
  Console, else three pages of the sitemap chosen by hash so that they stay the
  same. The recorded reading states how many pages it covers rather than
  presenting the asset as clean.
- **A page with an open alert stays in the nightly run** after it leaves the
  sample, until it passes, up to 20 such pages per asset per night.
- **An unreachable home page** is its own rule, `hygiene-home-unreachable`,
  on the same fetch as the depth check.
- **That fetch is also each asset's uptime check**: the home-page check alone
  runs every hour as well (`runUptimeChecks`), and `hygiene-home-unreachable`
  files at `error` — `error` is reserved for failures that stop revenue, and
  an asset that does not respond is one.
  Robots, sitemap and the page sample stay nightly.
- **A failure is confirmed before it raises an alert**: after the other sites
  are checked, a home page that fails is requested once more, 45 seconds later
  in the same run, in both the hourly check and the nightly sweep. A page that
  responds to the retry is recorded as up, with the failed attempt noted on its
  reading. What happens after a second failure depends on what came back:
  - **An HTTP error on either attempt** raises `hygiene-home-unreachable` at
    once. The asset's server responded, and with an error.
  - **No HTTP response on either attempt** is a lost connection, which one run
    cannot confirm. The first failed check raises no alert, and Uptime shows
    **Not checked**. Another failed check of the same page 30 minutes to two
    hours later confirms the outage and raises the alert. With hourly checks
    that is normally the next one. A failed check less than 30 minutes after
    the first changes nothing. One more than two hours after it counts as a new
    first failure.
  - **Recovery**: a check that reads the page ends the wait, or resolves the
    open alert. Until then an open alert stays open, whichever way a later
    check fails.
- **Page structure** is a further check, `page-structure`, on the same pages
  with **no new requests**. It raises one alert per page that returns an error,
  carries `noindex`, has no `<title>` or canonical address, or shows no ad
  script on an asset with ad revenue. A missing or `noindex` page raises an
  alert only when the sitemap lists it or an earlier check found it working,
  because sites hide and remove pages on purpose. The reading also records a
  missing meta description, a wrong number of `<h1>` headings and a canonical
  that points to another page.

  The taxonomy follows **badseo.dev** — an asset where every page breaks exactly
  one rule — and so does its test approach: `STRUCTURAL_FIXTURES` has one
  page per fault and a coverage test that fails if the parser detects a fault
  that no fixture page demonstrates. The other twenty-odd checks of a full
  audit are not included: this list records only guards with a decision
  attached — the snippet standard (a title and description written for the
  query, not the page) for the snippet pair, and "a page canonicalized
  elsewhere cannot rank" for the most serious of the four. **Title and
  description length are deliberately excluded**: Google truncates by pixel
  width and rewrites titles at will, so "your title is 61 characters" is a
  matter of taste with no decision behind it, and an operator who receives
  flags about matters of taste starts ignoring the check.

  A structural fault is not automatically an *act*. A missing title on a page
  with impressions is worth a morning's work; the same fault on a page nobody
  reaches is worth nothing. That triage needs traffic evidence, which is not in
  this check: the MCP `property_report` joins each fault to the page's search
  numbers ([doc 10](10-control-tower.md)), and no screen lists the faults.
- The depth, robots and sitemap guards file at **warn**, not the `error` the
  alert-rules line below specifies. `error` is reserved for failures that stop
  revenue, and a hand-written word count that has never fired in production
  has not yet shown it is reliable enough for that level. **Promote to `error`
  after the first true positive** — that is the trigger, and it is a one-line
  change.
- `robots.txt` is parsed at **asset level only** — a blanket `Disallow: /`
  per user-agent group. A path-scoped `Disallow` is still treated as allowed, and
  longest-match evaluation is only worth building once an asset actually ships
  path-scoped AI rules.
- **Security headers** are read from the same home-page response the depth
  check counts: `Strict-Transport-Security`, `Content-Security-Policy`,
  `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy` and
  `Permissions-Policy`, each recorded as present with its value (cut to 300
  characters) or absent, in one `security-headers` reading a day. Only a 200
  is read. `hygiene-security-headers` (warn) fires when a header the previous
  read had is missing, never because an asset has not set one, and resolves when
  it is sent again. The check reads headers and changes none.
- **CrUX** page speed is its own daily job at 04:15 UTC, keyed by the
  Chrome UX Report connection: the 75th percentile of LCP, INP and CLS for
  phones and desktops, for the asset and its five most visited pages, one
  `crux-vitals` reading per asset per day
  ([doc 11](11-integrations.md#chrome-ux-report)). No alert rule reads it yet.
- TLS certificate expiry is not checked: the Worker's `fetch` does not expose
  the peer certificate.
- **A collected search report with no review task** raises
  `search-review-missing` (warn). The same nightly job compares each asset's
  newest complete DataForSEO collection with the newest task snapshot, and
  raises the alert when no review names that collection 36 hours after it was
  stored. It closes when the review is filed. Details:
  [workers/ingest/README](../workers/ingest/README.md#search-reports-without-a-review-task).

- **Static-HTML depth check**: words-of-visible-content in the served HTML.
  AI crawlers don't render JS; a home page can serve under a hundred words for
  months with nobody noticing. Nightly fetch + count, alert on -50% vs
  baseline.
- **robots/AI-crawler diff**: alert if robots.txt or meta-robots changes drop an
  AI search bot (OAI-SearchBot, ClaudeBot, PerplexityBot) or add nosnippet.
  Cloudflare default-blocks mixed-use crawlers on ad-serving pages for
  new/free customers — re-verify each asset when ads ship.
- **Sitemap reachability + URL count**: resolve the sitemap from `robots.txt`
  (else `/sitemap.xml`), prove it parses, count `<loc>` entries following one
  level of `<sitemapindex>`; alert on unreachable, unparseable, or a -50%
  count collapse off a base of ≥50 URLs.
- **CrUX API** daily: the INP/LCP/CLS 75th percentiles per asset, rated
  good, needs improvement or poor under **Page checks** on the asset's
  **Health** tab
  (tiebreaker-level priority, but free to monitor).
- Scope note: an asset may already prove link-graph/sitemap/canonical
  integrity in its own CI at build time. S5 checks the *served* layer (what a
  crawler actually receives); don't duplicate build-time proofs — require them
  in the asset's CI bar (`AGENTS.md`) instead.

### S6 — Monetization *platform-state* signals ([doc 09](09-onboarding-a-site.md))

*Scope note: S6 is the platform-health guard family (ads.txt reachability,
consent regressions, application states) — distinct from the ledger's revenue
collection in [doc 02](02-signal-contract.md), which books actual dollars.*
The portfolio monetizes via ads + affiliate; platform state is collected as a
signal family, not kept in a spreadsheet that someone has to remember to check:
- **ads.txt reachability + content hash** per ad-serving asset; a 404 or an
  unexpected diff → **error** (a failure that stops revenue).
- **Consent-surface regression**: the consent-mode block (which reads the
  stored choice + GPC and sets consent signals) must precede analytics/ad
  loaders in served HTML, and a stored reject/GPC must skip the loaders;
  privacy-policy + "Do Not Sell" routes must return 200. The DEFAULT is a
  per-asset setting, not the invariant — an asset may run the US opt-out model
  (default granted, denied on reject/GPC), and default-deny halves GA4
  reporting without any visible error. A regression here is a compliance incident → **error**.
- **Ad-platform state log**: AdSense/Ad-Manager application + policy-center
  states are manual-entry events on the asset timeline (e.g. a re-review
  window, ~2–4 weeks post-remediation) — the Tower shows "days since state
  change," and the advisory layer does not propose risky content during a
  review.
- **Affiliate-click trend** is part of the asset's report ([doc 02](02-signal-contract.md)); the Tower charts it
  next to RPM once ads are live.
- **Storage-lifecycle check** where user content is hosted (an asset's
  user-upload bucket): object count should level off under the 30-day expiry;
  unbounded growth means the lifecycle rule was removed without anyone
  noticing → **warn**.

## Alert rules (tunable per asset; flag shape = severity × kind per [doc 02](02-signal-contract.md))

- S1b: `bestPos` worsens ≥3 vs 4-week median → **warn/anomaly** · AIO citation
  lost → **warn/anomaly** · new domain takes #1 on a panel query →
  **info/anomaly** · sitelinks appear/disappear on brand query → **info/anomaly**.
  The four rules are `serp-rank-drop`, `serp-aio-citation-lost`,
  `serp-new-top-domain` and `serp-sitelinks-changed` in
  [`packages/contract/src/serp-panel-alerts.mts`](../packages/contract/src/serp-panel-alerts.mts).
  **They are not switched on**: no scheduled job evaluates them yet, so none
  of them raises an alert. Each judges the newest weekly reading of one
  (query, device) against the readings before it:
  - **Baseline.** The newest readable reading from each of the four newest
    calendar weeks (Monday to Sunday, UTC) before the judged reading's week,
    within 31 days of it. A run collected on demand between weekly runs adds no
    week. With fewer than four weeks, every rule stays quiet. A reading is
    unreadable when the provider returned no result page or the run's organic
    results collapsed to Google's own pages (`assessSerpOrganicQuality`); it is
    skipped, never scored. An unreadable judged reading is not judged.
  - **`serp-rank-drop`** fires when the position is at least 3 places below
    the median of the four baseline positions. A judged reading with no result
    inside the tracked depth counts as one place past that depth. A baseline
    week with no result inside the depth leaves the median unknown, and the
    rule stays quiet.
  - **`serp-aio-citation-lost`** fires when the overview is present and does
    not cite the asset, where the newest baseline reading and at least 3 of the
    4 cited it. An overview that is gone is not a lost citation; one that did
    not load is unknown.
  - **`serp-new-top-domain`** fires when the first organic domain held
    position 1 in none of the four baseline weeks. The asset taking position 1
    is not this rule's finding.
  - **`serp-sitelinks-changed`** judges brand queries only and fires when the
    asset's sitelinks differ from the state at least 3 baseline weeks agreed
    on. A week where the asset had no result inside the tracked depth has no
    sitelink state and is skipped. The panel config does not mark brand terms
    yet, so the caller has to supply them.
- The broad S1 weekly comparison emits executive warnings/discoveries, not
  lifecycle flags; repeated provider snapshots and real GSC impact are
  required before promoting those rules into Needs Attention.
- S2: top-10 page's clicks last7d < 60% of trailing-28d avg → **warn/anomaly**
  (min-count gated per doc 02) · branded impressions −30% WoW → **warn/anomaly** ·
  new query enters striking distance with >500 impressions →
  **info/opportunity**.
- S4: DR-60+ referring domain lost → **info/anomaly** · reclamation win →
  **info/milestone** (wins are recorded for morale; their severity stays info).
- S5: static-depth −50% on a key route → **error/anomaly** (deploy regression).
  *Files at `warn`/anomaly today, with `hygiene-robots-ai` and
  `hygiene-sitemap` alongside it at the same severity — see S5 for why, and
  for the condition that promotes it.*

### Executive card rules — inventory

Distinct from the lifecycle flags above: these are deterministic rules over the
archived report families that emit **cards**, not flags, and never write to the
Needs Attention list. The full table with the exact family each rule reads is
in [`scripts/README.md`](../scripts/README.md); the page sorts
`warning → recommendation → discovery → insight` and keeps the first eight,
plus every later card with a traffic estimate (below). Each card
includes its rule id as evidence (`rule: <id>`). The other cards are
listed in `suppressedItems` rather than dropped. The cap limits only what is
displayed in full: a finding past the cap is not shown as a card, but it is
always listed. The Tower lists them too: below the findings, a small grey
"N more below the top 8" expander (the number is how many cards the page has) shows their titles. Each entry has only the
kind dot and title, not a rendered finding: no evidence and no
mark/dismiss controls, because the page cannot offer an action for a card it
is not showing. The cap stays at **8** until evidence shows eight is the wrong
number of cards to read in one sitting.

**What a finding could add in a month.** Seven rules also estimate traffic:
half of the difference between the clicks, visits or page views their report counted and
what the same product already gets elsewhere, scaled to 30 days. One click counts as one session.
Each conversion is written once, in `packages/contract/src/finding-traffic.mts`,
and the card carries the figures behind it.

| Finding | Compared with |
|---|---|
| `search-striking-distance` | the median click rate of the product's own Google results above position 4 |
| `bing-search-opportunity` | the median click rate of its own Bing results above position 4, both over the newest four weekly periods |
| `query-language-drift` | the click rate in its other countries |
| `device-ctr-gap` | the click rate on the other device |
| `dataforseo-ranking-opportunity` | DataForSEO's median visits per search for its own results in the top 3 |
| `dataforseo-ranking-loss` | DataForSEO's estimated visits at the earlier rank |
| `landing-page-depth` | the median pages per visit of its own landing pages, in page views and not visits |

A median needs at least three results or pages, and the Google, Bing and
landing page estimates at least seven reported days. A card has no estimate when its reports fall short of
that, when a figure is blank, or when nothing is missing. Every other rule reports a fault, a mix
or a movement and never has one. The Tower multiplies the traffic by the
product's own revenue rate and orders the findings by the result
([doc 10](10-control-tower.md)).

**The search or page a finding is about.** Five rules name exactly one, and the
card carries it as `scope`. A task filed from such a finding is keyed by it, so
the deploy of that task registers a check on its Google clicks
([doc 03](03-attribution.md#a-check-registered-from-a-deploy)).

| Finding | `scope` |
|---|---|
| `search-striking-distance` | the search |
| `query-cannibalization` | the search that several pages compete for |
| `dataforseo-ranking-opportunity` | the search |
| `dataforseo-ranking-loss` | the search |
| `distant-demand-cluster` | the page that all its searches lead to |

Every other finding has no `scope`. It covers several searches or pages, so a
check on one of them would judge the whole fix by a part of it, or Google clicks
cannot judge its fix: a Bing result, errors on a page, page speed.

Rules generalized from manual-analysis history
([doc 13](13-opportunity-scouting.md) category 6), with the threshold and the
finding each encodes:

- **`measurement-integrity`** (warning) — ≥10% Unassigned/`(not set)` sessions,
  or an event that ran ≥100/day dropping ≥90% WoW. An asset with over 10%
  Unassigned sessions must qualify every number in its largest analysis. This
  card **qualifies** every other card on the page rather than adding a
  finding, and sorts first for that reason. The OS reports the fault only — the measurement channel is
  operator-only by invariant (doc 01).
- **`concentration-risk`** (warning) — organic search ≥85% of ≥100 sessions,
  the single-channel threshold [doc 00](00-objective-and-roi.md) lists as the
  #1 devaluation factor.
- **`direct-engagement-gap`** (warning) — direct sessions were engaged at least
  30 percentage points less often than other channels' sessions on the same
  landing pages, over up to 28 settled days. Each page counts by the smaller of
  its two session counts, so both rates share one denominator, the matched
  sessions, and the rule needs 100 of them. The card states the gap, lists
  possible causes as unconfirmed, and names what the reports cannot compare. How
  many direct visits look automated comes from
  [Bot Detector](20-signal-panels.md#bot-detector). The card makes no bot verdict
  of its own, never turns `first_visit` or `user_engagement` counts into direct
  visitors (GA4 counts those events over every channel), and removes no session
  from any report. Its answer is in
  `executive.json` as `directTraffic` even when no card is raised
  ([doc 20](20-signal-panels.md#direct-visits-beside-other-channels)).
- **`query-cannibalization`** (recommendation) — ≥2 of the asset's own pages
  each holding ≥20% of one query's impressions, above the striking-distance
  volume minimum (25/reported date, never below 100). A homepage can outrank its
  own interior pages for months before anyone notices.
- **`query-language-drift`** (recommendation) — a country holding ≥5% of
  impressions (≥1,000) clicking at ≤half the CTR the asset gets
  **excluding that country**. The problem it detects is meta copy written in
  the asset's language, not the searcher's; a one-character fix can be worth
  four figures of impressions a month. Both thresholds follow from that
  pattern: a country large enough to matter also pulls the asset-wide CTR
  toward its own CTR, so comparing against the overall number would hide a
  locale gap, because the country is part of the number it is compared with.
- **`landing-page-depth`** (recommendation) — a landing page with at least 500
  visits a week whose visits view fewer pages than the median of
  the product's landing pages, over the last 28 days GA4 reported. A page
  counts towards the median from 100 visits. The card names the page with the
  most page views missing, lists up to three others, and shows Clarity's dead
  clicks on that page where Clarity sampled it. A day archived before
  `landing-pages` asked for `screenPageViews` is left out, so the rule reports
  nothing until seven days state it.
- **`device-ctr-gap`** (recommendation) — one device's CTR ≤ half the other's,
  both ≥1,000 impressions, in either direction. Not position-adjusted; a
  device-only ranking gap produces the same pattern, so the card recommends
  comparing positions first. No archived family contains **query × device**,
  so the grounding exclusion (below) cannot be subtracted where it was
  observed; it is attributed entirely to the weaker device as a worst case,
  which can only make the rule fire less often.
- **`prune-candidates`** (discovery) — pages under 5 impressions across a window
  of ≥14 reported dates, on assets with ≥100 reported pages. A full prune
  rule is "<5 impressions in 90d **AND** no internal links"; only the
  impressions half exists in this archive and the card shows that rather than
  implying the link half was checked. A page missing from the export entirely is
  unknown, not zero, and is never counted.
- **`page-movers`** (insight) — page-grain clicks, ≥10 absolute change across
  two complete seven-date windows, mirroring the existing query movers. Cards
  only; it deliberately adds no payload block, so the Tower needs no change.
- **`llm-grounding-traffic`** (discovery) — **quoted-literal queries are
  machine grounding**: queries like `"1 medium banana" "3/4 cup" food group`
  with zero clicks between them are automated retrieval checks, not people,
  and can be close to a tenth of all captured page/query impressions. They are
  excluded from the CTR and position rules and from the **query movers**, Google
  and Bing alike — and **the exclusion is always
  shown**: each affected card, and each movers list, shows the excluded
  impressions and share, including when they are zero. The card is a GEO
  signal from the free GSC data with page-level detail the paid mention
  collection does not have, and it supports S3 with independent data. The
  classifier covers the quoted pattern only — unquoted queries that
  look like homework questions stay in the series, so the number is a lower bound for the behavior
  rather than a full measure of it.
- **`search-striking-distance`** ranks eligible terms by estimated additional
  visits per month. Position, impressions and click rate decide ties and the
  order when no estimate is available. It withholds a term where the panel observed an
  AI Overview that does not cite this asset. Several of the asset's URLs
  at position 1.0–1.3 with byte-identical impression counts and no clicks is
  *one block* — an AI Overview or a sitelink group — crediting them at the
  block's own position, and the consolidation a cannibalization card would
  recommend there would cause harm. The harvest rule favours low
  click-through, so without the gate it would recommend exactly those SERPs
  first; the card lists the terms it withheld. Only an observed non-citation
  withholds a term; an untracked term, or one whose overview did not load, is
  still listed and marked unknown on the card.
- **`bing-search-opportunity`** reads the query's own periods, labels a
  decline as a decline rather than as an opportunity, labels it **intent
  mismatch** when a long window at a visible position gets no clicks, caps
  confidence at medium for either, and never joins across a locale subtree.
- **The backlink momentum card** shows the provider's observed inventory so a
  reader can judge coverage before direction: a direction measured over a
  dozen referring domains on a DR-30 domain is a real change measured on too
  small a sample. **A second link data source is not wired** (S4 has one
  source); that is the current state.
- **`distant-demand-cluster`** exists because the near-win range (position
  4–20) suits near-wins but is too narrow as the only range checked for a
  asset: it misses five-figure monthly searches at positions 37–49 that map
  to a page the asset already has. [Doc 13](13-opportunity-scouting.md)'s
  opportunity scouting exists so that a scope filter does not hide
  opportunities like this.
- **`value-event-not-key-event`** — a value event carrying `keyEvents = 0`
  while a lesser event is marked key sets every conversion-based read the OS
  makes to zero without any error, including the `ai-referral-floor` card's own
  "Key events" evidence row. Value events are declared per asset in
  [`config/value-events.json`](../config/value-events.json) (+ README
  sibling). Both sides of the comparison are operator-only — the measurement
  channel is `forbidden`-class — so the rule reports the mismatch and edits
  neither.

Several rules fire only after enough history has accumulated — the
week-over-week and prune rules need 14 reported dates — or once an asset
actually crosses a threshold.

## The "did it help?" join

Annotate each asset's deploy dates (git tags / CI webhook) onto every S1/S2 time
series. The advisory layer's core question — *did the last change move the
signal?* — can be answered only if changes and signals share a timeline. A
batch of search-facing changes shipped on one day is a natural experiment: the
panel + GSC series should show whether it moved within 2–6 weeks.

## Cost envelope

The five reports every launched asset gets each week cost at most about $0.24
per asset. The two AI mention reports add about $0.20 per asset every 28 days.
[What today's reports cost and decide](#what-todays-reports-cost-and-decide) has
the monthly figures; together they stay below the $25/month data cap. Exact cost is indexed per report; the scheduler reserves $0.25 before
each call for these reports and fails closed rather than crossing the cap. S2/S5/GA4 remain free.

The S1b panel is planned at $0.0024 per (tracked query, **device**) and costs
nothing for the assets without one. That is the most one search can cost through
DataForSEO's queue, where the weekly collection buys it: $0.0006 for each of the
two result pages Notice requests, $0.0006 for a check that restores replaced
organic results, and $0.0006 when Google shows an AI Overview. Notice asks for the
check by name (`resolve_poisoned_results: true`). Without it, replaced results are
stored as if they were real rankings. The estimates in the product use the planned
price, and the monthly cap counts the price DataForSEO states when it takes the
search. **Collect now**, and the daily recovery of a standalone installation, ask for
the same searches live, which costs at most $0.008 a search.

A panel does not use the fixed $0.25 reserve. Before it starts, the gate asks
for the planned price of every search the panel still misses: $0.12 for 25
terms on two devices, and $0.15 for the largest panel, 31 terms. A panel that
starts can therefore also finish. The limit of 31 terms is set on its own;
raising it raises what one asset can spend in a week.

## Paid reports about competitors

**Two reports show what to write next, for about $1.48 a month across five
assets.** Both are on the asset's **Search** tab and in the weekly search review.

Prices are DataForSEO's published prices on December 24, 2026. Monthly figures
assume five assets with 25 tracked terms each, 4.35 weeks in a month, and the
maximum number of rows.

| Report | Decision it changes | Cost a month | What one run asks for |
| --- | --- | --- | --- |
| **Terms competitors rank for** (`competitor-terms`, [`domain_intersection`](https://docs.dataforseo.com/v3/dataforseo_labs/google/domain_intersection/live/)) | Which page to build or extend next | $0.39 | Up to 100 terms for each of the three closest competitors |
| **Questions where AI names a competitor** (`competitor-questions`, [`llm_mentions/search_mentions`](https://docs.dataforseo.com/v3/ai_optimization/llm_mentions/search_mentions/live/)) | Which page should answer a question directly | $1.09 | Up to 100 questions that name the closest competitor |

- **Which competitors.** They come from the newest `serp-competitors` report of
  an earlier day. The closest competitor is the one with the largest share of its
  terms in common with the asset. A site that ranks for fewer than 100 terms is
  left out. An asset without a competitor report, or without a competitor of that
  size, gets no list and costs nothing.
- **Which terms.** The competitor is on the first results page and the asset does
  not rank. The term has at least 50 and fewer than 500,000 searches a month and a
  difficulty of 50 or less. The **Search** tab shows up to 15 of them, the most
  searched first, and leaves out terms that share no word with what the asset
  already ranks for. Words of up to three characters and common words such as
  "best" do not count. If the asset ranks for no other words yet, no term is left
  out for that reason. Pick one term and file a task for its page. Search Console
  clicks and impressions for the term show whether it worked.
- **Which questions.** Google's AI Overviews or ChatGPT name the competitor as a
  source and not the asset. Questions that ask the same thing in other words are
  one line. The tracked searches show whether the AI Overview for a tracked
  question cites the asset later.
- **How often.** Every 28 days at most. A request for one of the two reports
  before its 28 days are over is refused, also when the last paid answer could not
  be used. When every answer was paid for and saved but the report could not be
  stored, a request on the same day (UTC) finishes the report from the saved
  answers and costs nothing. The request can still be refused when the cap has no
  room for a whole report: $0.072 for the terms, $0.25 for the questions.
- **After a storage failure.** When the paid answers for the terms were saved but the
  report could not be stored, the daily recovery stores it from them at no cost: on a
  standalone installation from the same day on and for two weeks, on a customer server
  from the next day on. When some of the paid answers could not be saved either, it
  stores the list with the others, records it as incomplete and does not buy the lost
  ones again. For the questions, only a customer server does this. On a standalone
  installation they wait for the 28 days when nobody requests them again on the same
  day. When neither the report nor any of its answers could be stored, the report waits
  for the 28 days. The questions are a single search, so one lost answer is enough for
  that.
- **Budget.** The terms start only when the monthly cap has room for every
  competitor that is still to be asked: $0.024 each, $0.072 for three. That is the
  published price of a request with 100 terms. When the cap is lowered or another
  cost uses the room before the last competitor is asked, the daily recovery buys the
  rest once there is room again within a week. $0.25 has to be free before the
  questions start. The cap is $25 unless the settings hold another one
  (`monthly_caps.data_usd`). For one asset, a run of the terms costs at most $0.072
  and a run of the questions $0.20.
- **Hosted servers.** A server that lists the paid reports of each site in
  `paidDataForSeo.assets[].families` collects only the ones named there. Add
  `competitor-terms` and `competitor-questions` to that list after the update that
  brings them, and remove them before going back to an earlier release. The
  monthly cap there is the lower of `paidDataForSeo.approvedMonthlyCapUsd` and the
  cap saved in the settings. Without a saved cap, nothing is collected.

## Google AI Mode report

**The report `ai-mode` shows whether Google AI Mode links to the asset for each
search it already tracks.** It costs $0.004 a search: $0.10 a week for 25 tracked
terms, about $0.44 a month. It is off until a site's settings name it.

For each tracked search, the asset's **Search** tab and data panel show whether
Google AI Mode answered, whether the answer links to the asset, the linked page
and every other domain the answer links to. The endpoint is
[`serp/google/ai_mode/live/advanced`](https://docs.dataforseo.com/v3/serp/google/ai_mode/live/advanced/).

- **Unknown is not "no link".** A search that failed, or whose answer could not be
  read, shows as **Unknown**. DataForSEO replaces Google's redirect links with the
  address of the page (`resolve_goto_urls: true`, no extra charge) and returns the
  redirect when it cannot. Such a link is counted under **Links not identified**
  and is never listed as a domain. An answer with such a link and no link to the
  asset shows **Unknown** as well, because the link could lead to the asset.
- **A search that Google does not answer** shows **No** under **Answered** and a
  dash under **Links to us**. It is not counted among the answers without a link.
- **What is not counted as a link.** Ads, product offers and links to Google's own
  pages are left out.
- **One device.** The report asks for `desktop`, which is DataForSEO's default. The
  provider takes `desktop` or `mobile`, charges for each, and describes no
  difference between their answers, so a second device would double the price for
  no known benefit.
- **Languages.** Google AI Mode answers in
  [43 languages](https://docs.dataforseo.com/v3/serp/google/ai_mode/languages/),
  English among them. The report uses the asset's saved market. An asset whose
  market has another language gets no answers.
- **How often, and when.** Once a week, after the rankings of every site. When the
  time or the monthly cap runs out, this report is the one that is missing. It
  starts only when the cap has room for all of its searches, for every weekly report
  that is still missing that week, and for the tracked rankings of the weeks that are
  left in the month.
- **Switching it on during a week buys nothing before the next Monday**, when that
  week's collection has already finished. The daily recovery does not buy it either.
  A person who presses **Run now** on the **Search rankings and backlinks** job in
  between does buy it.
- **Hosted servers.** Add `ai-mode` to the site's `families` in
  `paidDataForSeo.assets[]`, after the update that brings it. The site needs tracked
  searches and no other report. Remove the name before going back to an earlier
  release, which refuses the whole entry otherwise.
- **Other servers.** The weekly collection never includes the report. Collect it by
  name for one asset: `pnpm os:collect -- --asset example.com --families ai-mode`.
  Every run by hand is billed.

The price is DataForSEO's
[published price](https://dataforseo.com/pricing/serp/google-ai-mode-serp-api) on
December 28, 2026.

## What today's reports cost and decide

| Collected today | Endpoint | Decision | Cost a month |
| --- | --- | --- | --- |
| Current rankings | [`ranked_keywords`](https://docs.dataforseo.com/v3/dataforseo_labs/google/ranked_keywords/live/) | Which page close to the top is worth improving | up to $2.87 |
| Tracked searches | [`serp/google/organic/task_post`](https://docs.dataforseo.com/v3/serp/google/organic/task_post/) | Whether to change, protect or leave a page | $1.96 to $2.61 |
| AI mention totals, Google and ChatGPT | [`llm_mentions/target_metrics`](https://docs.dataforseo.com/v3/ai_optimization/llm_mentions/target_metrics/live/) | Whether AI visibility is growing | $1.10 |
| Links: totals, new and lost, linking domains, anchors | [Backlinks API](https://docs.dataforseo.com/v3/backlinks/overview/) | Whether a loss or a spam pattern needs a look | about $2.25 |
| Terms and questions of competitors | [`domain_intersection`](https://docs.dataforseo.com/v3/dataforseo_labs/google/domain_intersection/live/), [`search_mentions`](https://docs.dataforseo.com/v3/ai_optimization/llm_mentions/search_mentions/live/) | Which page to build, extend or answer a question on | $1.48 |
| Keyword ideas and closest competitors | [`keyword_ideas`](https://docs.dataforseo.com/v3/dataforseo_labs/google/keyword_ideas/live/), [`competitors_domain`](https://docs.dataforseo.com/v3/dataforseo_labs/google/competitors_domain/live/) | What to track or build | $0.21 |

Together that is about $10 to $10.50 of the $25 monthly cap. The
[Google AI Mode report](#google-ai-mode-report) is not among them, because it is off
until a site's settings name it. For five assets with 25 terms each it adds $2.18.

The tracked searches go through DataForSEO's queue, which answers in minutes instead
of seconds. The same searches asked live would cost $6.52 to $8.70.

## Paid reports not worth adding

| Report | Why it is not |
| --- | --- |
| [List of lost links](https://docs.dataforseo.com/v3/backlinks/backlinks/live/) | About $0.15 a month. It helps only a person who writes to the sites that removed a link. Add it when an operator does that work. |
| Bing results | Bing Webmaster Tools reports the asset's own Bing positions free. |
| Google Ads search volume, Google Trends, DataForSEO Trends | Current rankings already carry 12 months of searches, and Search Console impressions show a change in demand. |
| Page audit and Lighthouse | The nightly site checks and Google's free speed data already cover both. |
| Brand mentions across the web | They show that somebody wrote about the asset. No page changes because of it. |
| Asking AI models a question directly | The answer differs from one request to the next, so one reading proves nothing. |
| Past rankings and past results | The archive and Search Console already hold the asset's own history. |
| Related terms, suggested terms, top searches, best pages | They repeat keyword ideas, competitor terms or Search Console pages. |
| Competitor and link overlap | More names of competitors, with no action attached. |
| Technologies, domain registration, clickstream estimates | They describe other companies' sites and change no page. |
| Shopping, business listings, reviews, hotels, app stores, news | They matter only to a shop, a local business, a hotel or a news publisher. Reconsider app stores for an asset that has an app. |

Price pages:
[search results](https://dataforseo.com/pricing/google-serp/google-organic-serp-api),
[rankings and competitors](https://dataforseo.com/pricing/dataforseo-labs/dataforseo-google-api),
[links](https://dataforseo.com/pricing/backlinks/backlinks),
[AI mentions](https://dataforseo.com/pricing/ai-optimization/llm-mentions) and
[every other product](https://dataforseo.com/pricing).

## Not built

- S5: an alert rule on the CrUX readings; TLS certificate expiry.
- S1b: a scheduled job that evaluates the alert rules above and raises their
  alerts; the Tower's device-aware panel board and the executive snapshot's
  panel block.
- S4: bounded backlink-detail reclamation candidates and a second link
  data source; the operator-exported Bing AI Performance collection, when its real
  schema is available.
