# 20 — Signal panels: the read contract for asset repos

*Each asset has a panel: its GA4, Google Search Console, Bing Webmaster,
DataForSEO, PostHog and Clarity reports, which Notice collects centrally,
flattens into one table per report family and rebuilds every day. **An agent
working on an asset reads its panel through Notice's MCP panel tools. It
never calls a provider about the asset.***

This doc is written for the agent working in an asset's repo, not for
Notice. If you are here to change how panels are produced, the code is
`scripts/signal-panels-refresh.mjs`, the roster is the stored
`signal-panels` config document (seeded from
[`config/signal-panels.json`](../config/signal-panels.json)), and the
per-integration catalog is
[`config/integrations.json`](../config/integrations.json). The tools are
`scripts/panel-mcp.mts`, over `scripts/panel-store.mts` and
`scripts/panel-query.mts`.

## How an agent reads a panel

The `notice` MCP server ([Connect an agent](guides/connect-an-agent.md))
serves five read-only tools. Each one names the workspace from
`list_workspaces`.

| Tool | What it returns |
|---|---|
| `list_panels` | Every asset with a published panel: its latest version, when it was built, and the report families that need attention. |
| `get_panel` | One version of an asset's panel (the latest unless `version` names another): when it was built, every report family with its newest report day, its age on the day of the read and its collection status, every table with its columns and row count, the versions kept, and the reading rules below in short form. |
| `get_search_review` | A weekly search summary from a single panel version. It lists tracked-search coverage, comparable dates, the largest week-over-week click changes of Search Console and Bing pages and queries, the largest four-week click changes of Search Console and Bing pages, the pages that dropped out of those reports, the terms and questions competitors win, the Google AI Mode answers for the tracked searches, related source status and SQL to reproduce the figures. |
| `query_panel` | One read-only SQL `SELECT` in DuckDB's dialect over a version's tables, named after their files (`posthog-web-vitals.csv` is `posthog_web_vitals`). It returns the column names and types and at most `max_rows` rows (200 unless named, 2000 at most), and marks a result it cut short. |
| `read_panel_document` | One of a version's JSON documents: `executive`, `summary`, `freshness` or `report`. A part larger than 64 KB returns as an outline of its keys; `pointer` (a JSON Pointer such as `/items/0`) selects a part. |

For a weekly review, start with `get_search_review` and pass the version named
on the task. For other panel reads or a schema check, use `get_panel`. Its
`attention` list names every report family whose
collection is failing, overdue or paused, every family with no report in the
panel, tracked searches that got no answer on the newest day, every family
imported by hand and how old it is, and the panel itself
when it is not the latest version or the daily refresh has not published it
for more than 36 hours.

### Weekly search summary

The summary's `trackedSearch` separates archived requests, published pairs and
unanswered requests. The roster comes from the requests saved in the archive
for that date, including failed calls. Earlier panel versions or incomplete
request records may have unknown expected coverage. The observed pair count
does not supply the missing denominator. Where available, organic result
quality is reported independently of request coverage.

`comparisons` keeps property-level Search Console, Search Console top pages
and queries, GA4 Organic Search, Bing rank traffic and Bing top pages and
queries separate. Each daily source uses its latest complete day and the 13
preceding dates for two aligned seven-day periods. Missing or provisional dates
leave that period incomplete. Search Console top-row movements require the same
subject on all 14 dates. Those movements can differ from property totals. Bing
rank traffic uses only the latest archive, while `bingSnapshots` lists the
archive date and latest measured date for overlapping and manually imported
reports, the AI topic and AI opportunity query reports included. An unknown
measurement date stays empty.

`bingPages` and `bingQueries` compare the latest week in the newest Bing export
on or before `report_date` with the week before it, and read no other export.
Each Bing row covers one week and its `provider_date` is the week's last day,
so a subject moves only when it has a row in both weeks. Every movement, on
Search Console and on Bing, lists clicks, impressions and the
impression-weighted average position (`avg_impression_position` on Bing) for
both periods, and the change in clicks. The five largest click changes, gains
or losses, come first.

`gscPages.fourWeeks` and `bingPages.fourWeeks` compare the latest four weeks
with the four weeks before them: 28 days each on Search Console, four weekly
rows each on Bing. A page is listed only when it has a row in every period of
both windows. The ten largest click changes come first, so a page that loses a
few clicks every week is listed even when no single week puts it among the
five largest week-over-week changes. `absent` lists up to ten pages with a row
in every period of the earlier four weeks and none in the later four, with
their earlier clicks and impressions, and `absentTotal` counts all of them.
When the source has no rows for a period of the eight weeks, `status` is
`insufficient-coverage`, `movements` and `absent` are `null`, and each window
lists the gaps in `missingDates` (Search Console days) or `missingWeeks` (Bing
weeks, each named by its last day). No flag or alert rule reads these lists.

Each `drilldown` entry names its `table`, its `section` (`bingPages` and
`bingQueries` for the Bing movement lists, the table name otherwise), the
file's sha256 and the SQL that reproduces that section with `query_panel`.

Use `report_date` to restrict the summary to evidence through an earlier day
in the pinned version. Keep the relevant summary fields and SQL in the task's
evidence. The task keeps the saved figures after the panel version’s retention
period ends. See [Versions](#versions) for the retention period.

### Versions

Each daily refresh publishes a new **version**: a folder that is never
rewritten afterwards, named `<generation>-<built at>-<suffix>`, for example
`00000011-2026-10-13T13-10-04-637Z-4f83dc`. Its `report.json` lists every file
with its size and sha256.

- A version stays readable for 14 days (`PANEL_VERSION_KEEP_DAYS` in
  `scripts/panel-versions.mts`). The latest version and the one before it are
  stored as written; older ones are stored gzipped and return the same rows.
- Consecutive versions share disk space for identical CSVs when the filesystem supports hard links. The analyzer checks the previous file's bytes before reusing it. A changed CSV gets a separate file.
- **Cite the version you read in a finding**, so a later reader opens the same
  evidence. A review task filed by Notice records the version it covers in
  `noticeos_panel_version` and names it in its description.
- A version that is no longer kept is refused with the latest version's name.
  No tool substitutes another version for the one you asked for.

### Report family status

`get_panel` gives each report family one `status`, measured when you read it:

| `status` | Meaning |
|---|---|
| `ok` | The panel holds the family and its newest report day collected successfully. |
| `failing` | The newest report day's collection failed. `collection.failing` lists the failed days with the reason code (for example `incomplete-report` when the provider cut the result short). |
| `overdue` | The collection did not run on its schedule. |
| `missing` | Collection expects the family, and the panel holds no report of it. |
| `imported` | An operator imports the family by hand; `ageDays` is the age of the newest import. |
| `paused` | Collection is turned off for this asset; the panel keeps the reports already collected. |
| `unchecked` | The panel was built without a collection-health read, or before families were recorded. |

`ageDays` is whole days from the family's newest report day to the day of the
read. The collection status is the one recorded when the version was built;
the Tower's Integrations page shows the status now.

### Query limits

A query runs in its own process: 30 seconds, 512 MB for DuckDB and 512 MB
for the process, one thread, and at most 256 KB of rows returned. It can read
only the files of the version it names. A text that is not exactly one `SELECT`
(`WITH … SELECT` included) is refused before it runs, so `COPY`, `ATTACH`,
`SET` and `INSTALL` never run. Filter and aggregate in SQL instead of reading
raw rows page by page.

## On the OS's own machine

The same versions are files on the machine Notice runs on, under the
installation's `state/.local/signal-dumps/reports/` (in a checkout without
Docker, the checkout's `.local/signal-dumps/reports/`). `<asset>` there is a
link to the latest version in `<asset>.reports/`. The files are working data,
not a committed artifact: read them in place, and do not copy them into a
asset repo.

## Repeated report evidence

A refresh records `stability` inside `freshness.json`, separately from collection
health. It reads only reports that are already stored, with up to four report dates
per family, 64 archives per refresh and 8 MiB per archive. Tracked-search
archives go first to retain the request roster. The other families follow
in name order. Inputs outside those limits, unreadable inputs, empty normalized
results and missing comparison identities remain unknown.

Each family's latest reading records its report date, collection timestamp,
provider dates and comparison hashes. Up to three earlier report dates have one
state: `repeated` for equal normalized rows, `changed` for different rows,
`noncomparable` for different known contexts, or `unknown` for insufficient
evidence. Queries, reporting windows, markets, devices, resource identities,
data state and truncation stay in the comparison. Collection timestamps,
request attempts, response cost and transport metadata do not. Row ordering
and object key ordering do not affect equality; row multiplicity and every
normalized value do. Equal summary totals can accompany changed query rows.

This assessment compares distinct report dates. Same-report-date replacement
continues to use the archive and manifest rules. Repeated provider answers do
not change collection health or establish a collection failure.

Backlink findings keep provider-observed new, lost and raw net domain totals.
A same-report-date referring-domain sample records assessed spam scores using
the existing score boundary of 40, with scores above 40 identified separately.
Missing or invalid scores remain unassessed. The sample is capped and ordered
by rank; quality outside it and quality of new/lost domains remain unknown,
even when every assessed score is 40 or lower. Sample counts are never
subtracted from the aggregate movement to calculate a clean net.

## What `freshness.json` records

Each version's `freshness.json` records how current its sources were when it
was built:

```json
{
  "asset": "example.com",
  "refreshedAt": "2026-08-03T13:10:04.221Z",
  "maxAgeDays": 7,
  "fresh": true,
  "sources": [
    { "key": "bing-webmaster", "integration": "bing-webmaster", "collected": true, "newestReportDate": "2026-08-01", "ageDays": 2, "fresh": true },
    { "key": "ga4",            "integration": "ga4",            "collected": true, "newestReportDate": "2026-08-02", "ageDays": 1, "fresh": true },
    { "key": "gsc",            "integration": "gsc",            "collected": true, "newestReportDate": "2026-08-01", "ageDays": 2, "fresh": true,
      "reports": [{ "report": "page", "newestReportDate": "2026-07-29" }, { "report": "query", "newestReportDate": "2026-08-01" }] }
  ],
  "stale": [],
  "uncollected": [
    { "key": "bing-webmaster/ai-queries", "integration": "bing-webmaster", "report": "ai-queries", "collected": false, "newestReportDate": "2026-02-14", "ageDays": 170, "fresh": false }
  ],
  "staleUncollected": ["bing-webmaster/ai-queries"]
}
```

- `sources[].newestReportDate` is the newest archive **report date** for that
  integration. Daily reports use the measured day; snapshots use their report
  or export day. `provider_date` records a provider row's measured day and
  `collected_at` records collection time. A later Bing collection can contain
  the same older provider dates. GSC typically lags 1–3 days; Bing's top-query
  and top-page snapshots update weekly.
- `sources[].reports[]` is each family's own newest report day under that
  integration (the example abbreviates it to one source). A collection is in the
  panel only when every one of its families has reached that collection's day; the weekly review
  is filed only then
  ([the panel-review filer](../scripts/README.md)).
- `fresh` is per integration against `maxAgeDays`, and the top-level `fresh` is
  true only when every source is. An asset whose GSC is current and whose Bing
  stalled is a **partial** result, and `stale` lists the stale integration.
- **No sources at all is `fresh: false`, never `true`.** An empty panel dir and a
  asset whose traffic fell to zero look identical on disk, so a panel with
  nothing to measure is marked not fresh.
- **`uncollected[]` lists the families that no cron produces**, aged from their
  own newest export rather than from the integration they share — today, the
  five `bing-webmaster-ai-*` exports (family contract below). Without this list
  the nightly `bing-webmaster` API collection would mark an AI export as fresh
  even when it was six months old, and the reader would need to know already
  which families the freshness in `sources[]` does not cover. They are excluded
  from `sources[]` in both directions: a stale export cannot mark the
  integration stale, and an export imported this morning cannot make last
  night's collection look newer than it was.
- **They do not change the top-level `fresh`**, and `staleUncollected` is a
  separate list, because they have no scheduled cadence to miss. Counting a file
  that an operator imports every few months in the panel's top-level boolean
  would keep every panel permanently red, and a signal that is always red gets
  ignored. These families are refreshed through the asset's weekly
  panel-review task: when a review finds them more than about 2 weeks old, the
  review task lists the operator export as one of its requests.
  `fresh` shows whether the collectors are current; `uncollected[]` shows how
  old each hand-imported file is, in the same file.
- **`families[]` is one row per report family** the panel holds or the
  asset's collection expects: its `role` (`collected` or `imported`), its newest
  report day, how many archived report days it has, and `collection`, the
  family's collection health when the version was built (state, reason code,
  last success and failing days). `collection` (top level) records when health
  was read and whether the read succeeded. `get_panel` derives each family's
  `status` from these. `ga4-journeys` is one row for all of the asset's active
  journeys: it is failing while any of them is, each failing day names its
  journey, and `withoutCounts` is how many of the newest reports Google answered
  without usable counts. `crux/page-speed` comes from stored daily readings, not
  archives, so it has a row here, none in `sources[]`, and no part in `fresh`.
- **`freshness.json` missing means the refresh has never run for this asset.**
  Check the asset's row in the stored `signal-panels` roster: the asset
  may be deliberately off the roster, and the entry records why. The operator can
  read that row — and turn it on — from the Tower, on that asset's
  **Settings** tab (`/assets/<id>/settings`, card **Tracked search terms**); see
  [Who edits the roster](#who-edits-the-roster-the-tower-s-settings-tab) below.

If the panel is stale, say so in whatever you produce. A conclusion drawn from a
three-week-old panel and labeled as this week's is worse than no conclusion.

## What is in the directory

One CSV per provider report family, named `<integration>-<report>.csv`, plus
four files that are not raw families:

| File | The question it covers |
|---|---|
| `signal-trend-daily.csv` | **Did clicks and impressions move?** The normalized daily asset-level series — one row per `date,integration,metric,value,provisional`. The only file here whose values can be summed and differenced correctly. |
| `gsc-query.csv`, `gsc-page.csv`, `gsc-page-query.csv` | **Which queries and pages?** Google's per-day top-row exports, with `row_grain` separating property totals from page-level rows. |
| `gsc-country.csv`, `gsc-device.csv`, `gsc-page-country.csv`, `gsc-page-device.csv` | Where and on what. |
| `gsc-discover-page.csv`, `gsc-image-page-query.csv`, `gsc-search-appearance-pages.csv` | Discover, image search, and rich-result appearance. Frequently empty — see the absence rule below. |
| `bing-webmaster-queries.csv`, `-pages.csv`, `-rank-traffic.csv` | The same shape from Bing. **Weekly snapshots that get revised — never sum them across collection runs.** |
| `bing-webmaster-crawl-stats.csv`, `-crawl-issues.csv`, `-feeds.csv` | Crawl health and sitemap state. |
| `bing-webmaster-ai-overview.csv` | **Is an AI assistant citing this asset, and since when?** Daily citations and cited-page counts from Bing's AI Performance report. `provider_date` is the day measured; `report_date` is the day the file was exported. |
| `bing-webmaster-ai-queries.csv`, `-ai-pages.csv` | **Which questions, and which pages.** Grounding queries (with `intent`, `topic`, `citation_share_percent`) and cited pages. Period totals as of `report_date` — no per-day breakdown exists. See the family contract below: these are imported by hand, not by cron. |
| `bing-webmaster-ai-topics.csv`, `-ai-opportunity-queries.csv` | **Which topics, and which queries cite other sites.** Bing's topic portfolio (`topic` with `volume_*`, `queries_*` and `sites_*` ranges) and its top opportunity queries (`query`, `topic`, `citation_*` range). Each range is a `*_range` column as Bing wrote it, such as `500-1K`, plus `*_low` and `*_high`, the inclusive numbers it spans. As of `report_date`, imported by hand. |
| `ga4-traffic-acquisition.csv`, `-traffic-sources.csv`, `-landing-pages.csv`, `-landing-page-acquisition.csv`, `-pages-screens.csv` | **What did the traffic do once it arrived?** Three of them (`-traffic-acquisition`, `-traffic-sources`, `-landing-page-acquisition`) carry `provisional` — see the honesty rules. |
| `ga4-visitor-devices.csv` | **What do the visitors of one channel run?** Per day: `screenResolution` × `browser` × `browserVersion` × `operatingSystem` × `languageCode` × `deviceCategory` × `sessionDefaultChannelGroup`, with `sessions`, `engagedSessions`, `userEngagementDuration` (seconds) and `screenPageViews`. The 150 largest rows of a day, and the rest as one row. See [the GA4 visitor reports](#the-ga4-visitor-reports-telling-bots-from-people). |
| `ga4-visitor-landings.csv` | **Which pages do the visitors with one screen size arrive on?** Per day: `landingPage` (no query string) × `screenResolution` × `sessionDefaultChannelGroup` × `sessionSourceMedium`, with the same metrics. The 250 largest rows of a day, and the rest as one row. |
| `ga4-events.csv`, `-events-28d.csv`, `-page-events.csv` | Conversions and interactions. |
| `ga4-js-errors.csv` | Client-side errors by `message_bucket`. Only where GA4 custom dimensions are registered. |
| `dataforseo-ranked-keywords.csv`, `-backlinks-summary.csv`, `-backlinks-new-lost.csv` | Weekly off-asset intelligence: rankings and links. Launched assets only. |
| `dataforseo-llm-mentions-*.csv` | AI mention totals from Google and ChatGPT, read every 28 days. Each file's newest `report_date` is the day of the reading. Launched assets only. |
| `dataforseo-competitor-terms.csv` | **What do competitors rank for that we do not?** One row per term and competitor: `competitor_domain`, `competitor_rank`, `competitor_url`, `search_volume`, `keyword_difficulty`. Read every 28 days at most. Only where a competitor report exists. |
| `dataforseo-competitor-questions.csv` | **Where does an AI answer name a competitor and not us?** One row per question and `ai_platform`: `competitor_domain`, `competitor_url` (the page the answer names), `ai_search_volume`. The same question in other words has its own row. Read every 28 days at most. Only where a competitor report exists. |
| `dataforseo-ai-mode.csv` | **Does Google AI Mode link to us, and to whom instead?** One row per tracked query of a weekly reading: `answer_given`, `site_cited`, `cited_url` (our first linked page), `cited_pages`, `other_domains` (separated by a vertical bar), `unresolved_links` and `google_links`. An empty `answer_given` is unknown, never "no"; `provider_status` says why a search failed. `site_cited` is false only for an answer that does not link to us, and empty when there is no answer or it is unknown. Only where the settings [name the report](08-seo-geo-signals.md#google-ai-mode-report). |
| `dataforseo-serp-panel.csv` | The tracked-query result-page panel (doc 08 §S1b). Configured assets only. **Two rows per term** — one per `device` (`mobile`, `desktop`); never sum or average across them. `query_label` groups the rows by the **bet** each query measures, where the panel defines one. |
| `index-coverage.csv` | **How many of our pages are indexed, and is that number moving?** Bing's own count, one row per measured day, plus the sitemap URL counts we submitted. **Derived** from families already archived — no collector, no quota. See the contract below: it is Bing's index, it is asset-level, and it has no data about any single URL. |
| `clarity-url-3d.csv` | Behavior rankings from Microsoft Clarity. Configured projects only; an asset that moved to PostHog keeps it as history. |
| `posthog-web-daily.csv` | **How many people used the asset each day?** One row per `date`: `pageviews`, `people` (unique within that day), `sessions`. Trailing 28 days per read; a repeated day resolves to the newest read. PostHog projects only — see [the PostHog families](#the-posthog-families-product-data) below. |
| `posthog-events.csv` | **Which actions happen, and by how many people?** One row per `event` over the read's window: `count`, `people`, `first_seen`, `last_seen`. Top 500 by count, trailing 14 days; the rarest names of a product with more are left out. |
| `posthog-exceptions.csv` | **What breaks in the browser, and for how many people?** One row per exception `message` (200 characters at most): `count`, `people`, `sessions`, `max_per_session`, `has_source_file`, `top_path`, `top_browser`. Top 100 by count, trailing 14 days. |
| `posthog-rageclicks.csv` | **Which controls frustrate people?** One row per page + element (`path`, `tag`, `text`, `attr`): `clicks`, `people`, clicks by device, and `page_people` — the people who viewed that page in the window, the denominator. Top 100 by people, trailing 14 days. |
| `posthog-web-vitals.csv` | **How fast is the asset for real visitors?** One row per page + `device` + `os`: 75th-percentile `lcp_p75`, `inp_p75`, `fcp_p75` (ms) and `cls_p75`, plus `measurements`. The 20 most-measured pages, trailing 14 days. |
| `posthog-inp-targets.csv` | **Which control makes a tap slow, and where does the time go?** One row per page + `device` + `os` + `target` (the CSS selector of the element behind each page view's slowest interaction) + `interaction_type` (`pointer` or `keyboard`): `measurements` (page views), `inp_p75` and its parts `input_delay_p75`, `processing_p75`, `presentation_delay_p75` (ms). The same 20 pages as `posthog-web-vitals.csv`, trailing 14 days. An empty `target` means the event carried no element: unknown. |
| `crux-page-speed.csv` | **Is the asset getting faster or slower for real Chrome visitors?** One row per `report_date`, address and `device` (`mobile`, `desktop`): 75th-percentile `lcp_p75`, `inp_p75` (ms) and `cls_p75`. `scope` is `site` for the whole asset or `page` for one of its five most visited pages. Each reading covers the 28 days from `period_start` to `period_end`, so neighboring days share most of their visits. `state` is `measured`, `not-enough-data` (Chrome holds too few visits) or `not-read` (no answer that day); the last two leave the figures empty, never zero. The last 90 days, from the store's daily readings ([doc 11](11-integrations.md#chrome-ux-report)). A day with no reading has no row, and the file is missing until the first reading. |
| `posthog-funnels.csv` | **Where do people drop out of a journey?** One row per configured funnel step: `funnel_id`, `name`, `step`, `event`, `path`, `people`, ordered-step conversion inside a trailing 7-day window. `definition_id` is what the row measured, as JSON: the counting rule, the window's length in days and the ordered steps. It is empty in archives written before it was kept. Each read is kept beside the one before it for the week-over-week comparison. |
| `executive.json` | A **deterministic** reading of the above by fixed rules — findings with source, evidence window, exact facts, confidence, and limitation. Not an LLM summary. |
| `summary.json` | Row counts per family, the archive manifest behind them, and the collection caveats. |

Not every asset has every file. An asset with DataForSEO collection may still
have no `clarity-url-3d.csv`; that file exists only where a Clarity project
token is provisioned. **A missing family is unknown, not zero** — check
`summary.json` before concluding anything from a missing file.

Every CSV is comma-separated with a header row. A value or column name that
holds a comma, a double quote or a line break is wrapped in double quotes, and
a double quote inside it is written twice. DuckDB's `read_csv` guesses the
format from a file's first rows, so a file whose first quoted value comes later
fails to load; read the files with `delim = ','`, `quote = '"'` and
`escape = '"'`, as `query_panel` does.

## The `bing-ai` family: the one nobody collects

The five `bing-webmaster-ai-*.csv` files are the only families in this
directory that **no cron produces**. Bing Webmaster Tools' AI Performance report
— which questions Microsoft's assistants answered using this asset, and which
pages they cited — exists in the dashboard and behind an Export button, and
nowhere on the documented API surface
([doc 11 §Bing AI Performance boundary](11-integrations.md#bing-ai-performance-boundary)).
Scraping the dashboard is ruled out on principle. So a person downloads a file
and one command imports it as evidence.

| | |
|---|---|
| **Provider** | Bing Webmaster Tools, AI Performance report (public preview). Same account and same verified asset as the other `bing-webmaster-*` families — that is why they share the integration id. |
| **How it arrives** | An operator downloads the CSVs and drops them on Bing Webmaster Tools on the Tower's **Integrations** page, or runs `pnpm bing-ai:import <file>`. Five exports exist: the daily overview series, the grounding-query report, the page report, the topic portfolio and the top opportunity queries. |
| **Grain** | `ai-overview` — one row per calendar day (`provider_date`), citations and cited pages. `ai-queries` — one row per grounding query for the export period. `ai-pages` — one row per cited page for the export period. `ai-topics` — one row per topic, with volume, query and site ranges. `ai-opportunity-queries` — one row per opportunity query, with its topic and citation range. A range is a bucket, not a count: never sum `*_low` or `*_high` across rows. |
| **Its date** | `report_date` is the day the FILE was exported, for all five. Four of the exports carry no date column at all; the query and page totals are period figures whose period Bing does not state. Do not read `report_date` as a measurement day, and do not difference two `ai-queries` exports as if they covered disjoint periods. |
| **Repeat exports** | Never additive. A second export of the daily series re-sends every day it overlaps; the flattener resolves an overlapping day to the newest export, because a repeated Bing snapshot is a revision. Query, page, topic and opportunity exports append as a **dated series** — one set of rows per export date — so a query's rise over two exports is a real comparison of two snapshots, not of two periods. |
| **What absence means** | **Nobody has imported that export yet.** An empty or missing file is never "Bing's assistants cite nothing". |
| **How you know how old it is** | `freshness.json` `uncollected[]`, one row per family, aged from that family's own newest `report_date`; without a row of their own the nightly `bing-webmaster` API collection would mark them fresh and the reader would need to know already which families it does not cover. They are outside the top-level `fresh` — they have no cadence to miss — so read `uncollected[]`, not just the top-level `fresh`. A family nobody has ever imported has no row at all: a missing row means the file was never imported, not that an old file is stale. |
| **Where the originals are** | Every imported file is archived byte-identical (base64, inside the gzip JSON archive in private R2) alongside the parse, so any later reader can parse it again without needing a download that may no longer be available. |

## Ordered journeys

An asset's Journeys tab shows ordered GA4 user counts, completion, the largest
number of people lost between steps, and complete weekly history. Definitions
are saved in `config/value-events.json` under the asset's `journeys` list.
Each step has a business label and one or more event alternatives. Alternatives
may require an exact page path or exact event parameter values. A destination
step may set a time limit from the preceding step.

The scheduled GA4 archive job collects active funnel definitions through
Google's `v1alpha` `runFunnelReport` method. It requests 7-day and 28-day totals,
their preceding periods, and eight complete Monday–Sunday weeks directly.
Rolling periods end two calendar days before collection in the property's
reporting time zone. Weekly unique users are never added to produce a rolling
total. A missing property time zone prevents collection.

Archives preserve the definition identity, property, time zone, collection time,
ordered `activeUsers` counts, provider response and quality metadata. Dynamic
request reports are grouped as `ga4-journeys` in the panel. Requests use a
separate Funnel quota budget and stored results are reused before a provider
request. Recent windows are checked again until the settlement period ends.
The Tower reads the published snapshot; opening the page makes no provider
request.

An operator can run one Journey collection through
`POST /api/integrations/ga4/collect` with
`{"assets":["example.com"],"families":["journeys"]}`. It collects only active
funnels for the named assets, honors the saved archive-job pause, reuses cached
windows and retains the 96-request limit. It does not collect traffic or search
reports. The response lists each asset's stored report count and any collection
failure. The scheduled panel refresh publishes the stored results to the Tower.

Changed measurement rules start a separate history. Comparisons require the
same definition, property, time zone and user identity, with adjacent periods
of equal length. Sampled, thresholded, incomplete and unavailable results do
not receive improvement or regression colours. Counts are GA4 active users,
not visits, attempts or a cross-provider person count.

Planned definitions do not collect reports. A saved session exploration stays
in the Journeys list, where it can be removed or changed to an ordered funnel;
no chart is drawn for it.

## The PostHog families: product data

Search data shows how people
arrive; PostHog shows **what they do once they are on the asset, and where it
breaks** — funnels, errors, rage clicks and real-visitor speed. It is collected
per asset (each has its own PostHog project, host and read-only key,
connected on the Tower's Integrations page) and is written here as seven
`posthog-*.csv` files.

| | |
|---|---|
| **Provider** | PostHog, one project per asset. Every read is an aggregate PostHog computes server-side; raw events never leave PostHog. |
| **Grain** | Every family except `web-daily` is a **window aggregate**: one row per event, message, page element, page segment or funnel step, over the read's own window. `web-daily` is one row per day. `row_grain` records which. |
| **Its dates** | `window_start`–`window_end` (inclusive, in the PostHog project's timezone, `project_time_zone`) is what a row measures. `report_date` is the window's end. **Read the window from the row**, never from `report_date`: a manual collection can end on the same day as the daily read over a different window. |
| **Windows on the daily read** | `web-daily` 28 days; `events`, `exceptions`, `rageclicks`, `web-vitals`, `inp-targets` 14 days; `funnels` 7 days. |
| **Repeat reads** | Consecutive daily reads overlap almost completely. **Read one `report_date` at a time** and never add rows across report dates. `web-daily` is resolved for you: a day re-sent by a later read keeps only the newest read's row. `funnels` keeps every read, so a funnel can be compared with the read that ended seven days earlier. **Compare two reads only when their `definition_id` is the same**: a funnel's steps can be edited under the same `funnel_id`. For a row without one, compare the steps and the window. `executive.json` sets `changedSincePrior` and gives no earlier figures when they differ. |
| **People counts do not add** | `people` is PostHog's unique-person count over that row's window. It does not add across rows (one person can hit three errors), across days, or across report dates. |
| **Row limits** | Each family is cut at a row limit (above). `provider_truncated=true` means the limit was reached, so the file is a top-N read and any total built from it is a floor. `row_limit` records the limit. |
| **What absence means** | An **empty** file (header only) means PostHog returned no rows for that window — for example, no rage clicks captured. A **missing** file is a family nobody collected for this asset. Neither is a measured zero for the asset: see the honesty rules below. |
| **Rules applied to it** | `executive.json` contains five deterministic PostHog rules — rage-click clusters, error concentration with noise set aside, once-only events that repeat, real-visitor speed against Google's thresholds, and each funnel's largest drop (the step where the most people stop) — plus a `product` block the Tower's Growth tab reads. Each rule reports *fired*, *clear*, *not enough data* (naming the floor it missed) or *not collected*. |

## The GA4 visitor reports: telling bots from people

`ga4-visitor-devices.csv` and `ga4-visitor-landings.csv` describe visits by
properties that a page's own script can also read in the browser: screen size,
browser, operating system and language. Automated visits often share one
combination that people rarely have, or arrive on one page with no engagement.
A combination found here can become a rule in the asset's own filter.

| | |
|---|---|
| **Collected** | Daily with the other GA4 reports: the newest completed day, and once more on day four. In customer mode, where `customer-runtime.json` has `googleDaily` and `extendedArchives` set to `true`. |
| **Size** | At most 151 and 251 rows a day per asset. `row_grain=detail` rows are the day's rows with the most sessions. One `row_grain=remainder` row sums all the others: every dimension reads `(remaining rows)`, and `combinations` is how many rows it stands for. It is absent on a day with nothing left out. A day is read up to 250,000 rows; past that, `provider_truncated=true` and the `remainder` row leaves out the rows that were not read. |
| **Adding up** | Each `report_date` holds that one day, and all four metrics add up across rows and days. Keep the `remainder` row in a total. A total that includes a `provider_truncated=true` day is a floor. The two files count the same sessions, so never add one to the other. The `sessions` total is the sum of GA4's own rows, which can differ from the total GA4 shows for the property: a session recorded with two values, such as two screen sizes, can be in two rows. |
| **Shares** | A share computed from `detail` rows is a minimum, because the remainder can hold more of the same visitors. Report the remainder's share of sessions beside it. Leave `provider_truncated=true` days out of a share: their total is too low, so the share is not a minimum. |
| **Average engagement** | `sum(userEngagementDuration) / sum(sessions)` is seconds per session. Never average the rows. |
| **Direct visits** | Both files have the channel: filter to `sessionDefaultChannelGroup = 'Direct'`. A remainder row has no channel, so this filter leaves it out. |
| **What they cannot show** | GA4 has already dropped the bots it knows. A combination that stands out is evidence of automation, not proof. [Bot Detector](#bot-detector) checks it against the other signs. |

Compare two periods by sessions per day, and leave out provisional days:

```sql
SELECT screenResolution, browser, operatingSystem, languageCode,
  sum(sessions) FILTER (report_date BETWEEN DATE '2026-09-01' AND DATE '2026-09-14') / 14.0 AS before_per_day_at_least,
  sum(sessions) FILTER (report_date BETWEEN DATE '2026-09-15' AND DATE '2026-09-28') / 14.0 AS after_per_day_at_least
FROM ga4_visitor_devices
WHERE provisional = 0 AND row_grain = 'detail' AND sessionDefaultChannelGroup = 'Direct'
GROUP BY ALL
ORDER BY coalesce(after_per_day_at_least, 0) - coalesce(before_per_day_at_least, 0) DESC
LIMIT 25
```

Both numbers are minimums, because sessions in a `remainder` row belong to no
listed combination. An empty number means the combination was not among the
listed rows in that period, not that it had no sessions. Before reading a
combination as new, compare the `remainder` row's share of sessions in both
periods.

An operator can collect past days of these two reports, and of no other GA4
report, for one asset and at most 31 days at a time:

```bash
pnpm os:collect -- --asset example.com --families visitor-devices,visitor-landings --start 2026-09-01 --end 2026-09-28
```

### Bot Detector

`executive.json` holds `botDetector`: the visits of each day sorted into people,
likely bots, unclear, and visits without device details. The rules are in
`scripts/bot-detector.mts`. The data shape, a range of days, a person's
corrections and the result of a fix are in
`packages/contract/src/bot-detector.mts`. Every page, alert and finding that
states a bot count reads them there.

Calling people a bot is worse than missing one. So a verdict of `bot` needs
things that people are not known to produce together. An old browser, one page
per visit, a missing source, many rarely visited pages, many browser versions, a
shared network, one popular page and a large number of visits are never enough,
alone or together. Neither is low engagement. Visits are not called people
either when nobody stayed: they are `unclear`.

A group is a `bot` only when all of this is true:

- Nobody stays, and at most one visit in twenty opens a second page.
- On one day at least, it makes more visits than all visitors from known sources
  together, by the device report. That day has at least 100 visits of the group
  and 20 from known sources, and GA4 did not cut it.
- Its device is one of the two in this table.

| Device | What else it takes | `high` certainty |
|---|---|---|
| One phone-size screen that changes its system | Shortened Chrome, Edge or Opera versions that were old when they came: three in four known visits of the two weeks up to that day had a newer one. Within a week it names at least three systems, one of them Windows or a Chromebook. Three of them switch between at least three versions, or two when one is Chrome on an iPhone, because Chrome [does not shorten its version there](https://www.chromium.org/updates/ua-reduction/). Every visit opens another page, while visitors from known sources share pages. | At least one visit in ten claims to be Chrome on an iPhone with a shortened version. |
| A square computer screen, or one at least 8,000 pixels tall | A shortened version such as `148.0.0.0`, on a site where few known visitors have one. An old version is not enough. At most one visit from a known source for each hundred of the group has the screen, and at least 200 visits from known sources say so. Where GA4 lists the group's pages, every visit opens another page too. | The size cannot come from a square screen in Notice's list at any text size from 100% to 500%. |

`high` also needs 50 visits and days that GA4 has finished counting. Every other
bot is `medium`. A group that is odd, and that people could explain, is
`unclear`, and `leaning` says which way it looks.

An old version is not enough because streamers show a website in
[OBS](https://obsproject.com/kb/browser-source), in any size that they type. Its
browser is often an older Chrome, and it states the full version: OBS
[puts it into the browser's name](https://github.com/obsproject/obs-browser/blob/master/obs-browser-plugin.cpp).

Square screens are sold in several sizes. Notice's list has 480, 720, 800, 1080,
1440, 1920, 2048 and 2160 pixels, such as the displays of
[720 × 720](https://www.waveshare.com/product/4inch-hdmi-lcd-c.htm),
[1080 × 1080](https://docs.waveshare.com/7inch_1080x1080_LCD) and
[2048 × 2048](https://www.eizo.com/products/atc/sq2826/). These sizes, and
what a system makes of them with text at 125%, 150%, 175% or 200%, are never a
bot. A size that only another percentage explains, which
[Windows lets people type in](https://pureinfotech.com/set-custom-scale-size-windows-11/),
is at most `medium`. Other square screens can exist too.

Windows rounds 2048 pixels at 150% to 1366. A Mac has
[no such percentage](https://www.eizoglobal.com/support/compatibility/dpi_scaling_settings_mac_os_x)
and offers resolutions in whole pixels. So 1366 × 1366 is a known size on
Windows and not on a Mac.

- **People with the same phone** as a bot are not counted into it. Only visits
  that carry the evidence belong to the group: an old, shortened version, on a
  day on which the screen also says something that no phone says.
- **What is usual is measured at the time.** Versions are compared with the two
  weeks that end with the day of a visit, and a screen with the visits up to the
  group's last day. So more weeks of data do not turn an unclear group into a
  bot.
- **A group's pages are known only when GA4 lists them.** It lists the largest
  rows of a day. When it lists under half of a group's visits, `pages.basis` is
  `unknown`, no evidence speaks of its pages, and no verdict rests on them.
- **Many rarely visited pages on one day** are a group of their own when no
  device explains them: at least 200 more than usual, three times the usual
  number, at most three visits each. They are always `unclear`, because people
  who each look something up leave the same trace. Where the site's known
  visitors spread out in the same way, `leaning` is null. No report names both the
  device and the page, so these can be the visits of a device group of that day.
  Only what is more than such groups made is counted once more.
- **An unusual browser version** is measured on the site itself. It is a
  shortened version such as `148.0.0.0`, where at most 10% of the visits from
  known sources have one, or an old version that at most 2% of them have. With
  fewer than 50 such visits the site cannot tell, and the sign is not used.
- **Twelve browser versions or more** on one rare screen within a week are
  `unclear`. Computers that are updated at different times do that too.
- **Nobody stays** means at most 3 seconds per visit and at most 20% engaged,
  and no version, day, system or language of the group in which half of the
  visits were engaged. GA4 counts a visit as engaged after ten seconds, so a
  program that waits stays `unclear`.
- **Both sides of an unclear group** are in `couldBeBot` and `couldBePeople`, each
  in full sentences. `why` joins them. A bot that Notice names has neither.
- **A very large empty group** stays `unclear`, and `couldBeBot` starts with its
  size. It does so when nobody stays, `leaning` is `bot`, and the groups with its
  browser, system and screen made more visits than all visitors from known
  sources that GA4 describes by device, in the whole report. Every such
  comparison counts those visitors only, and its sentence says so.
- **A visit with a source** is not a person because of it: programs can send
  made-up visits to Google Analytics that
  [name a source](https://www.metricswatch.com/blog/ga4-ghost-referral-spam). At
  least 100 visits on one device and from one channel in which nobody stays are
  unclear.
- **Every visit is in one place only.** No report names a device, a page and a
  source together, so the same visits can show up in several ways. Notice puts
  each in the first of these that fits, and in no other:
  1. The group of its device, when it has no known source or an odd device.
  2. The campaign of its source, when it has one and nobody stayed. This is one
     group of the kind `campaign` for each source, such as **Visits from
     example.net that read nothing**, whatever devices it used. Sources with fewer
     than 100 such visits are one group for their channel.
  3. The crowd of its page or source, and else of its busy day, when it came on
     top of the usual number.
  A day adds up because of this, and an answer about one group or crowd cannot
  change another. What a page crawl or a crowd has is worked out from the page
  report. Visits that the device report does not have are taken off it, and never
  off the other people of the day.
- **`notChecked`** counts the visits that GA4 adds up without describing the
  device. They belong to no other number, so a bot count is a minimum.
- **A day without device data** has `basis: "pages"`. `people` is null there,
  because nothing says who visited. A share never mixes such a day with days
  that have device data. Bots on days that the share cannot hold are in
  `outsideShare` with the reason, and the share is null rather than zero beside
  them.
- **Missing visits** are in `missingVisits` of a day on which the page report
  holds over a quarter more visits than the device report, and at least 20 more.
  Such a day counts as cut, so no share and no verdict is made of the rest.
- **Days that are missing, cut off or still being counted** are named, in
  `missingDates`, `truncatedDates` and `provisionalDates`. A period with only
  such days has the state `not-known-yet`.
- **Pages of a group** are `read` when the page report names a screen that only
  this group has. They are `concluded` when a rise in rarely visited pages has
  the size of the group and its screen is not listed on one page, and `unknown`
  otherwise.
- **A group keeps its `id`** from panel to panel. It is made of the browser, the
  system, the screen and the language, so two bots with one screen are two
  groups. Browser versions and dates are not part of it. A group is not called
  gone while as many visits go on with its browser and screen, nor when the
  device report ends before the page report. It is `gone` after five counted days
  without it, or twice its longest pause. The result of a fix uses the same
  number of days.
- **`fix`** offers a rule by itself only for a bot with `high` certainty, for one
  exact screen size. It states how many other listed visits have that size, how many
  the rule would leave out, and how many visits GA4 does not describe. A browser or
  system whose name Notice does not know is never in a rule. Without a rule
  `conditions` is null and `text` has the reason. `ruleCanFollow` is true when only
  the days that GA4 is still counting stand in the way. `fixIfBot` is what `fix`
  becomes when a person calls the group a bot. When the rule matches only a part of
  the group's visits, `ruled` holds that part with its own days and status, and the
  result of a fix is read from it.
- **The report stays under about 500 kB**, because Notice stores an analysis of at
  most 1 MB. When the groups of a long history do not fit, the bots get
  their rows first and then the unclear groups, the largest first, and one that
  does not fit is passed over. Those without a row are only counted in
  `groupsNotListed`, and their visits stay in the days.
- **A person's answer** replaces the verdict in every number: the days, the
  share, the alert and the finding about direct visits. It is stored with what
  the group or crowd looked like in the report that the person saw. On that report
  it decides exactly the visits that the row showed: `visits` of a group, and for a
  crowd `extra` of its days, the visits above the usual number. It is not stored
  when the newest report no longer has the group, or shows it with another verdict,
  size, version, engagement or other pages. So `POST /api/assets/:id/decisions`
  needs the id of the report on the page, the `snapshot_id` of the stored analysis,
  in `report`. The `key` of an answer has a code of the same id before the id of the
  group or crowd (`botAnswerKey`). The replies are:
  - `409 bot_answer_outdated` with the `reason` and a `message` for the person.
    Nothing was stored. The reasons are `gone`, `changed`, `report-not-found`, and
    `check-failed` when Bot Detector could not read the newest visits, so that
    nobody knows whether these are gone.
  - `422 invalid_decision` with `field: "report"` when no report is named, and with
    `field: "key"` when that report has no such group or crowd, or the key has the
    code of another report or none.
  - Taking an answer back needs its `key` and no report.
- **An answer is about kinds and days.** "People" finds them in every row, and "Bot"
  counts in its own row only. `kinds` of a group or crowd lists what GA4 names in its
  visits, the largest first: a kind of device (browser, system, screen and language), a
  source or, without one, a page. Each has the `code` of its cleaned name and its visits
  on each day. A kind is listed when at least one row has five of its visits
  (`LEAST_KIND_VISITS`), because one person can make fewer. The visits of the others are
  only counted, in `unlisted`. Each answer is worked out by itself, from the report and
  its own note.
  - In a row the newest answer that reaches a visit decides it, by `updatedAt` of the
    decision. Only visits that "Bot" decides without a code, and those that come to a
    device in `GOES_ON` later, go to an older "People" first.
  - Of two answers about one row, only the newest counts on a day that both saw, except
    for a kind that only an older "People" had there.
  - "People" decides all visits of its kinds on the days that the person saw, also
    those that GA4 adds later. Of a busy page or day it decides in other rows at most
    as many as it showed.
  - "Bot" decides on each day at most as many visits of a kind as the row showed. In any
    other row they count as Notice says, until a person answers about that row, or as
    people where "People" has their kind. Only a device in `GOES_ON` (see "Later days")
    also gets the visits that GA4 adds to such a day later, when no other answer is about
    them.
  - A row that the person saw beside the answered one had other visits. Of each of its
    kinds "People" gets only what came since. `beside` in the stored answer has the
    number for each kind. When its visits are in a row with another id
    later, or in the answered row, nothing tells them apart. So "People" gets them too,
    also those that "Bot" was about, and also on later days. Two rows had 100 and 60 visits
    of one device. The person called the 100 people and the 60 a bot, and then all 160 are
    in one row: all count as people. The reports would look the same if 60 of the people
    had moved and the bot had taken their place.
  - After "People", visits in `unlisted` can be of a kind that the answer names and that no
    row lists any more. Four a day for each such kind are `unclear` in the row of a bot,
    because a row has no more of a kind that is not listed. In other rows than its own
    this ends when none came for more than five days. They cannot be of a kind when the
    ids of both rows name another browser, system, screen or language, and those that
    stood beside the answered row (`beside`) are not meant.
  - Two "People" about busy pages or days can be about the same visits. So another row has
    as many `people` as one answer vouches for: its own visits, and those of rows that stood
    beside it (`beside`) and were called people too. The largest number counts, and in the
    row of a bot the others are `unclear`. So two pages with 125 visits each, answered on
    one report, are 250 `people` in one later row. In two later rows with 150 and 100
    visits they are only 150, because each answer uses up its own number in the first row.
  - A row in which an answer decides only a part keeps Notice's verdict, and names the
    answer in `earlierAnswers`. There `visits` has all that the answer decides. Some of
    them can be others than the person saw, so the page says that they count because of the
    answer, and not what the person called them. The days of the row have the decided
    visits in `people` or `bots`. A bot with visits of people has at most the
    certainty `medium` and no rule.
- **A second answer about the same row** is stored beside the first one when it is
  given on a later report. It decides what the row has on that report. A first "People"
  goes on deciding the visits that are in other rows by then, and the first answer holds
  for the row again when the second one is taken back. So no answer removes another one,
  except an answer on the same report.
- **No report says which device opened which page.** So when visits that a person
  called people are in no row of their kind any more, they can be in the row of a bot
  that is new or has more visits than on the page that the person saw (`near` in the
  stored answer). The missing ones are counted for each kind by itself. As many visits
  of that row are `unclear` and not a bot, until a person answers about it. `unsure` in
  `earlierAnswers` is their number. The same holds for visits without a name in the row
  that the person answered about. Only what the row has more than before shows this. When
  50 of the bot's own visits leave it and 100 confirmed readers come, 50 of these are
  `unclear` and 50 count as a bot.
- **People can leave a row and come back.** 38 visits were called people and 30 of them
  left the row. The person then called the other 8 a bot. When all 38 are in the row
  again, the newer "Bot" decides 8, and 30 are `unclear`, or a bot when Notice itself calls
  the row one.
- **Later days** are treated differently for the two answers:
  - "People" goes on when more come, when their browser is updated, and when the
    same kind of device is in another group within five days. It ends on days on
    which nobody stays any more, or on which each visit opens its own page, if that
    was different before. It does not go on in a row that the person saw beside it.
  - "Bot" goes on only in its own row, and only for a device with a sign that
    ordinary readers do not have: a square screen, a phone's screen on Windows or
    Chrome OS, a screen as long as a page, or one screen that names several systems.
    `GOES_ON` in `packages/contract/src/bot-detector.mts` lists these signs. It goes
    on without a pause of more than five days and while the size, version,
    engagement and pages stay about the same, and never to days before those that
    the person saw.
  - "Bot" about any other row decides only the days that the row showed. These rows
    are ordinary devices, also with an old browser, a hidden browser version or
    almost no page views, campaigns, page crawls and busy times. Real people who come
    later, or on a day in between, can look the same: readers open a newsletter after
    the mail scanners did, and a school has the same laptops as a bot. So the person
    is asked again when such a bot goes on.
  - The `id` of a crowd has its first day, and newer numbers can move that day. So an
    answer about a crowd is found by its page, source or kind and its days. When one
    crowd becomes two, both follow the answer. When two answered crowds become one,
    each answer keeps its days, and the row follows the newest. `answeredAs` of a
    group or crowd has the id of the answer that it follows, and `follows` is set when
    that one was given about another row.
- **What an answer leaves out.** Visits of a group that the answer does not cover are
  `unclear`, and those of a crowd stay where they were. `outdatedCorrection` has the
  first day with any and how many they are. A new answer covers them too, except for
  `noRoom` of them, for which its note has no room. This is measured with the row as it
  is now, because it can have fewer days and kinds than it had then. When `noRoom` is
  all of them, the page offers only **Undo**. When "Bot" leaves out fewer than 20 visits
  of a row that does not go on, nobody is asked about them: the usual number of a busy
  day moves by a few each morning.
- **The stored answer** is a note of at most 2,000 characters. It has codes and no
  names, and it leaves out each kind with fewer than five visits, because one person
  can make that many. Their number is in `rest`, and they are decided only in the
  answered row. When the note is too long, it loses `near`, then the numbers of the
  smallest kinds, and then the oldest days (`fitBotMark`). Each step makes the answer
  cover less. Of the kinds that have a code and no number, "People" decides all visits
  in the answered row and none in others. "Bot" does not decide them, because nobody
  knows how many of each the person saw, except in the row of a device in `GOES_ON`,
  where it decides every visit. With only one such kind, its number is what the other
  kinds and `rest` leave of `shown`. `onlyHere` is the number of visits that "People"
  decides only in its own row. "Bot" decides nothing when its note is missing or
  damaged, which `check` in the note shows. "People" then still decides its row.
- **Page addresses, browser names and sources** are written by visitors.
  `scripts/visitor-text.mts` cleans all of them in one place before they reach
  the report: no query, no email address, token or long number, nothing after a
  part that contains a word such as `reset`, `verif`, `magic` or `login`, and no
  character that could make a link, HTML or Markdown.
- **`crowds`** lists busy days, pages and sources that could be mistaken for a
  bot, with the reasons they are people. Two reasons are needed, read from the
  visits above a usual day. A day is compared with the same weekday of the other
  weeks, and it is not busy when two other weeks were about as busy. A crowd is
  not `people`, and leans to nobody, when at most 20% of its visits were engaged,
  when Google Analytics names no device for half of them, or when it does not
  state whether they stayed. Its `why` then says that Notice cannot tell who they
  were. Where nobody stayed, the day counts these visits as `unclear`, and
  `days[].unclear` of the crowd has the number. `days[].notChecked` has those for
  which GA4 names no device, and the rest of `extra` is in `people`. A crowd
  whose visits are all in groups is not listed. Its sentence stays in `notes`, and
  `ref` names the group that has most of them.
- **On a small site** a group under 20 visits is always `unclear`, and a period
  under 100 visits has no share.
- **The alert** has the rule `bot-burst`. Its days come from
  `packages/contract/src/bot-bursts.mts`, and what raises and closes it from
  `packages/contract/src/bot-alert.mts`. Ingest settles it whenever a panel is
  published, and the Tower when a person answers
  ([what raises it](tower/alerts.md#alerts-about-bots)). The report and the answer
  are stored first. When the alert fails, the service logs `bot_alerts_failed`,
  and the next report settles it.
- **A fault in Bot Detector** costs this section only. The rest of the analysis is
  stored, `state` is `failed` with no days and no groups, and the analysis logs
  `bot_detector_failed` with the reason. It is not "no bots": a summary of any
  range is `failed` too, and the alerts stay as they are.

### Direct visits beside other channels

`executive.json` holds `directTraffic`, one comparison of direct sessions with
every other attributed channel's sessions on the same landing pages, over up to
28 settled days. Each landing page counts by the smaller of its two session
counts. Read `state` first:

| `state` | Meaning |
|---|---|
| `fired` | Direct sessions were engaged at least 30 percentage points less often. The `direct-engagement-gap` finding carries the figures. |
| `clear` | The two were compared and the difference is smaller. |
| `not-enough-data` | Fewer than 100 matched sessions, or no settled day yet. `detail` says which. |
| `not-collected` | No landing pages by channel, or none that state engaged sessions. |

`detail` states both rates, the matched sessions and the window. `missing` lists
what the comparison leaves out, such as direct sessions on pages no other channel
reached. The finding measures a difference in behavior and does not establish
its cause. `automated` repeats what [Bot Detector](#bot-detector) says about the
direct visits, and the finding's `Automated visits` row shows it. The finding
makes no bot verdict of its own.

Without a checkout it is `~/noticeos/noticeos collect` with the same options
and no `--`, in standalone and customer mode. Days already saved are not read
again. The command names the days still missing, and running it again collects
only those. The next panel build includes the days it collected, even when they
are older than the panel's reading window, and later builds keep them.

## `index-coverage.csv`: the one family nobody collected

`gsc-page.csv` and `bing-webmaster-pages.csv` list pages that received
**impressions** — a strict subset of the indexed set, with no row for a page
that is indexed but gets no impressions. So an operator seeing an asset's
traffic fall could not tell **"we lost rankings" from "we lost the index"**,
which are different emergencies with different fixes. This family covers the
second question, using data the nightly Bing collection already archived.

| | |
|---|---|
| **Provider** | **Bing Webmaster Tools**, and only Bing. Derived from the `crawl-stats` and `feeds` families this directory already carries — `GetCrawlStats` reports `InIndex`, Bing's count of this asset's pages in its index, and `GetFeeds` reports each submitted sitemap's `UrlCount`. **Google has no Index Coverage API**; its per-URL Inspection endpoint would need a separate, quota-limited collection that Notice does not have yet. |
| **Cost** | Zero. No request, no quota, no credential: it is a view over archives the `15 12 * * *` cron already wrote. |
| **Grain** | Two, separated by `row_grain`. `site-day` — one row per day Bing measured: `pages_in_index`, `pages_crawled`, `crawl_errors`, `blocked_by_robots_txt`. `sitemap` — one row per submitted sitemap from the **newest collection only**: `urls_submitted`, `sitemap_status`, `sitemap_last_crawled`. |
| **Refresh** | Daily, with the Bing collection. Bing re-sends the whole daily series every collection, so a repeated day is a **revision**: the newest collection is kept and nothing is summed across runs. |
| **No ratio** | The file computes no "coverage %". The index count is dated to a measured day; the sitemap count is "as of the last collection". A single percentage would look exact while combining two dates; if you divide them yourself, account for the different dates. |
| **What absence means** | **UNKNOWN — never "not indexed".** A missing file means the Bing collection returned nothing for this asset (unverified asset, failed family, pre-launch), not an empty index. A URL you cannot find here is not absent from the index: this family is **asset-level** and lists no URLs at all. And it is Bing's count — Google indexes different things, so a healthy `pages_in_index` is not evidence about Google, and a falling one is a reason to check Search Console, not proof of a problem. |

## Weekly search review workflow

### Who picks up a review

A new review has a due date and no assignee. Name one reader for each asset, a
person or an agent, and one fixed day a week for the check. Collection runs on
Mondays, so Tuesday leaves six days before the review is due. Write the reader and
the day in a task that comes back every week, so that a missed check is visible.

On that day, the reader does this for each asset:

1. **Find the open reviews.** In the asset's own project in Ntasks, list the open
   tasks with the label `panel-review`.
2. **Claim the newest one** before reading the panel. The claim shows other people
   and agents that the review is taken.
3. **Close the older ones.** Where the newest review covers the same evidence, close
   each older one with a link to it. Where an older review holds evidence that the
   newest one lacks, read that part first and record the result on the older task.
4. **Do the review** with the steps below and close it the same day. If it cannot
   be finished, write on the task what is missing and who continues.

An asset without a reader still gets reviews. An overdue review appears on the
Tower's **Home** page with a link to its task.

### How to review

1. **Check the evidence.** Open the version pinned in the review task with
   `get_panel` and read its attention list. Use `get_search_review` when
   available, or use `query_panel` on that version. Check freshness and coverage
   for the tracked panel, ranked inventory, backlinks, both AI mention
   families, and the asset's Search Console, GA4 and Bing reports. Compare
   equal, complete measured periods at the same level of detail. Note
   provisional days, caps, gaps and suspicious fields. For tracked terms,
   count expected and observed term/device pairs against the roster saved for
   that collection when available. Report expected coverage as unknown if the
   roster was unavailable. Assess organic results and AI Overview citations
   separately. If full coverage arrives with implausible organic domains, hold
   rank and competitor conclusions, link the issue in the Notice tracker,
   and continue with independent evidence.
2. **Read due experiments and check protections.** Find the asset's open
   measurement readbacks and standing protections. Check `git log` on the
   content sources for each candidate surface. Put evidence on the existing
   readback while a measurement window or recent change makes a verdict
   premature. Cite the measurement state and last content ship date and
   commit for newly filed work.
3. **Select up to three actions, including zero.** Group by page or search
   intent. Prioritize observed lost or attainable clicks and relevant outcomes,
   such as downloads or completions, over modeled demand. For each selected
   action give the evidence, upside range, confidence, effort, smallest test,
   success measure and stop rule. Use a dollar estimate only where measured
   outcomes support it. Link existing work or file a task when the action is
   distinct. Consider routing intent to an existing resource before proposing
   new copy or a new page.
4. **Close with compact evidence.** Record the panel version, covered sources
   and dates, decision and readback links, grouped reasons for no action, and
   material exceptions. The review can close with zero rank actions when the
   rank evidence is suspect. Keep routine backlink and domain mention coverage
   brief and inspect detail when an exception could change a decision. Use
   periodic roster reviews to identify terms that rarely change a decision.
   When a decision depends on how a few searches rank over time, read
   `search_terms`, then propose the searches with `propose_search_terms`: the
   terms, the decision they inform and, when the question has one, an end date.
   Record the proposal's link and its weekly and monthly cost in the review.
   The owner accepts or declines it on the asset's Settings tab.

For example, if comparable weeks show a sustained loss on a guide and its
download events support the same concern, check the query intent before testing
a link to the guide from a related page. Record the baseline clicks and
downloads, the evaluation window, the minimum increase worth keeping and the
condition for reverting. A protected guide in an open measurement window
receives a readback annotation while other eligible actions proceed.

## Answering "what happened in search this week"

Each file below is a `query_panel` table named after it
(`signal-trend-daily.csv` is `signal_trend_daily`).

1. `get_panel` — is the panel current, and which report families need attention?
2. `signal-trend-daily.csv` — filter to `integration=gsc`, `metric=clicks` and
   `metric=impressions`, take the last 7 complete days against the 7 before.
   **Ignore rows with `provisional=1` when computing a change**: those are days
   the provider had not finished reporting, and they will rise.
3. `gsc-query.csv` and `gsc-page.csv` — which queries and pages account for the change.
   `gsc-page-query.csv` joins the two.
4. `bing-webmaster-rank-traffic.csv` — did Bing move the same way? A move on one
   search engine only is usually a ranking change; a move on both is usually the asset.
   If both moved, `index-coverage.csv` next: filter to `row_grain=site-day` and
   read `pages_in_index` across the drop. A falling index is a different
   emergency from falling rankings — and a flat one rules that emergency out for
   Bing, though never for Google.
5. `executive.json` — what the deterministic rules already flagged, with their evidence.
6. `dataforseo-serp-panel.csv`, where present — did an AI Overview appear on a
   tracked query? Read `aio_present`/`aio_cites_us` as **three-state**: empty is
   *unknown* and must never be read as `false`. **Read it per `device`**: the
   same term is collected on a phone and on a desktop, and a term with an AI
   Overview on one device and none on the other is the finding, not a
   contradiction. Filter to one device before counting anything. Then group by
   `query_label` to ask the question of a *bet* rather than of a term ("are the
   calculators gaining — and on which device?"), where the asset's panel
   defines its clusters.

`get_panel` returns `serpOrganicQuality` separately from collection health.
It reports `unassessed` when fewer than five distinct queries have a row with
three usable top-result domains. Otherwise, it reports `suspect` when the
newest report date meets all three conditions:

- The tracked asset has zero recorded ranks.
- At least five distinct queries have a qualifying row.
- At least 90% of the query and device rows qualify.

A qualifying row lists Google search domains in all three organic slots.
Rows where all three URLs are known Google-hosted destinations are excluded.
Use organic rank and competitor domain evidence for ranking decisions only
when its quality is clear. AI Overview fields keep their three-state meaning.
If the legacy quality query fails or reaches its limit, `get_panel` adds an
`organic-quality-unchecked` attention entry.

A tracked search that DataForSEO could not answer keeps its row with an empty
result, which means *unknown*, not *not ranked*. When the newest report date has
such rows, `get_panel` adds an `unanswered-searches` attention entry with their
number and names up to ten of them.

The `top3_reported_domains`, `top3_url_domains` and `top3_google_url_kinds`
columns preserve corresponding organic slots in order. Empty positions
preserve alignment. These fields record the declared host, the host from the
URL and whether the URL points to a Google search/redirect or hosted content.
They omit paths, query strings and destination parameters. Older versions
can still show the collapse from `top3_domains`, with the original host source
unknown.

## The honesty rules (they are the contract)

These rules are the terms on which the data may be used. Each is enforced
upstream by the collector and the flattener; breaking them downstream produces
wrong conclusions that look certain.

- **A missing value is unknown, not zero.** A missing row, a missing file, or an
  empty CSV means *the provider did not report it*, which includes the case where
  the collector could not request it. Only
  `signal-trend-daily.csv` carries values you may treat as counts.
- **Provisional days are marked, not hidden.** `provisional=1` means the provider
  was still filling that day in when it was last collected. It is a real
  observation that will be revised upward. A later collection that reports the
  same number still settles the day.
- **A GA4 day is provisional until two days after it.** GA4
  keeps attributing a day after it ends, and its API does not report when it
  has finished, so a GA4 day stays `provisional=1` until it has been collected on
  day D+2 — in `signal-trend-daily.csv`, in the three attribution files
  (`ga4-traffic-acquisition.csv`, `ga4-traffic-sources.csv`,
  `ga4-landing-page-acquisition.csv`) and in the two visitor files. The
  newest GA4 day is therefore always provisional: read at D+1, a day can show
  ten times its normal "Unassigned" sessions and Organic Search well under
  Search Console's clicks. An "Unassigned" or `(data not available)` share
  above ~20% on a GA4 day marked `provisional=0` means this two-day rule is
  too short: file it in the OS's own task project. `executive.json`'s rules
  read only the `provisional=0` days of those three files: an unsettled day is set aside rather than labelled,
  a card built beside one lists it in a `Provisional days set aside` evidence
  row, and a file holding only unsettled days raises no card until they settle.
  So a `measurement-integrity` card about unattributed sessions is already about
  settled days, and it counts both halves of that signal: "Unassigned" /
  `(not set)` and `(data not available)`. GA4 writes
  `(data not available)` in the source/medium column, so it shows up in
  `ga4-traffic-sources.csv` rather than the channel file. Before reading the
  card as a tagging fault, check the per-day share in
  `ga4-traffic-acquisition.csv` and `ga4-traffic-sources.csv` against the ~20%
  threshold above.
- **GSC page/query exports are top-row.** They omit anonymized and low-volume
  queries by design, so their totals do not reconcile with the asset totals in
  `signal-trend-daily.csv`, and never will.
- **Bing weekly snapshots are revisions, not increments.** Summing two collection
  runs double-counts.
- **The `bing-ai-*` families are only as current as the last file a person
  imported.** They have no collector that could flag a missing export, so
  `freshness.json` `uncollected[]` records each one's age from its own newest
  export. Their `report_date` is an export day, not a measurement day.
- **GA4 rows are aggregate/modelled reports**, not raw event or session
  sequences.
- **DataForSEO values are provider models** — search volume, difficulty,
  estimated traffic and cost. They are for prioritizing review; they are not
  ROI, sessions, or users.
- **`best_rank` empty means "not inside the tracked depth"**, never "does not
  rank".
- **`query_label` is what the COLLECTION recorded, not what the config contains
  today.** The cluster is archived with each observation, so renaming a cluster
  in the stored `serp-panel` document changes the collections that follow and never the
  ones already stored — and an empty cell means that row was collected before its
  panel defined clusters (or that query has none), never "unclustered". History is
  not backfilled, and an asset that has never labelled a panel has no such
  column at all.
- **PostHog records only browsers that load it.** A browser or extension that
  blocks PostHog is not recorded, so PostHog's people and page views run **below
  GA4's**, and the gap is not a tracking bug.
- **PostHog drops known bots; GA4 does not.** PostHog's browser library filters
  known crawlers before they are counted, so a spike that shows in GA4 and not
  in PostHog can be a crawler rather than people.
- **Signed-in events are a floor.** On one asset, events from signed-in pages
  (`/my`) reach PostHog only after the account holder consents, so their counts
  and funnel steps are floors, never totals.
- **Server-side and browser people do not join.** Events sent from the server
  (`$lib` = that asset's worker, e.g. `example-worker`) carry account ids; browser events
  carry anonymous ids until consent. A unique-people count that spans the two
  counts one human twice — never add or compare them as one population.
- **An event with no properties is a design choice.** That asset sends its
  own events to PostHog **by name only** (a privacy rule in its
  `src/lib/analytics.ts`), so an absent property is correct, not a collector
  defect — do not file one.

## Do not re-pull

An asset repo must not call GA4, GSC, Bing, DataForSEO or PostHog's query API
about itself (its PostHog browser snippet, which SENDS events, is the asset's
own and stays). That is
a hard architectural rule (`docs/01-architecture.md`, `docs/09-onboarding-a-site.md`
design decision 1), not a preference, and with the panel tools, following it
costs nothing:

- **Credentials.** The provider credentials live in the OS's secret store. A
  asset that pulls its own analytics needs a copy of them, and a portfolio
  where five repos each hold Google service-account keys has five times the
  exposure if a key leaks, for no new information.
- **Quota and money.** DataForSEO is metered against a portfolio-wide $25/month
  data cap (`config/constants.json` `monthly_caps.data_usd`) with a fail-closed
  budget gate. Clarity allows ten calls per project per day. A repo that pulls
  independently spends from a shared budget without anyone tracking that repo's
  spending.
- **One measurement channel.** Analytics pipelines are a `forbidden` surface on
  the autonomy ladder because an agent that can change how results are measured
  will eventually do so. Reading a panel does not change measurement; adding a
  second collector does.

If the panel does not contain something you need, **file a task in the OS's own
task project** requesting the family. That is how `ga4-js-errors.csv` and the
tracked SERP panel were added.

## The stanza for an asset repo

Paste this into the asset's `AGENTS.md`, adjusting the asset id. The stanza
links to this doc instead of copying it, so it does not need to change when this
doc changes.

```markdown
## Search, traffic and product data come from Notice

Never call GA4, Search Console, Bing Webmaster, DataForSEO, PostHog or Clarity
about this asset. Notice collects them centrally and rebuilds this asset's
panel every day. Read it through the `notice` MCP server's panel tools:
`get_panel` with `asset: "<asset>"` first (its `attention` list names what is
failing, missing or old), then `query_panel` for SQL over its tables. Cite the
panel version you read in any finding.

Absent rows are unknown, never zero; `provisional=1` days are still filling in;
read one `report_date` at a time and never add `people` across rows.
Full contract and reading rules: docs/20-signal-panels.md in the Notice repository.
Missing a report family you need? File it in the OS's own task project — do not
add a collector here.
```

## How the panels are produced (for the curious, and for whoever debugs it)

- **Collection** is already on the OS's crons: `15 12 * * *` archives GA4, GSC
  and Bing Webmaster to private R2 with a manifest row in the store; `45 12 * * 1` archives the
  weekly DataForSEO families behind a fail-closed spend gate; `30 4 * * *`
  archives Clarity.
- **Somebody is asked to read it.** Every asset whose weekly DataForSEO
  collection arrives gets one `panel-review` task in its **own** tracker, filed
  by the runner within the hour and due seven days after the collection day
  (`scripts/runner/panel-review.mjs` writes the task after publication). The
  [asset's named reader](#who-picks-up-a-review) claims it. Both
  forms use the [weekly search review workflow](#weekly-search-review-workflow).
  Assets with a tracked panel also review term and device coverage. One
  collection day creates one review across devices.
- **An asset that launched today can be collected before Monday.**
  `pnpm signals:collect -- --asset <id> [--families serp-panel]` (on a Compose
  installation, `pnpm os:collect -- --asset <id> [--families serp-panel]`)
  collects that one asset now, through the ingest's operator-authed
  `POST /api/signal-collect`. It runs the same collector the weekly cron runs,
  scoped — same spend gate, same retries — so the result is identical to a
  Monday collection and this refresh reads it without a special case. It pays
  only for that asset's families, which is why the command exists: firing
  the weekly cron early would pay for the whole portfolio's collection again.
- **A file the operator imports goes through the same path.** `pnpm bing-ai:import <path>`
  reads Bing's own filename for the asset and the export date, POSTs the file
  through the ingest's operator-authed `POST /api/bing-ai-export`, and refreshes
  that asset's panel dir in the same run. Files dropped on the Tower's
  **Integrations** page rebuild each imported asset's panel dir once, after the
  last file ([doc 11](11-integrations.md#bing-ai-performance-boundary)). The archive is content-addressed
  over the file, so re-running it returns `unchanged` instead of double-counting;
  to check whether an import succeeded, run it again. A file with an
  unrecognized header is rejected with an error that lists the three supported
  exports. The parser accepts only the exact header rows of real exports,
  because guessing which column is which could corrupt data without any error.
- **The refresh** — the part this doc is about — runs at 13:10 UTC daily
  (`scripts/runner/config.mjs` `CONFIG.panelRefreshCron`), after the daily archive
  collections have started. The weekly search collection can end hours later. When
  it ends, the refresh runs once more, unless the next one is due within the
  hour. It goes through each asset in the stored `signal-panels`
  roster, reads the stored reports in place, publishes Parquet history and
  analyzes that exact generation in a bounded DuckDB child. Reports,
  `signal-trend-daily.csv`, `crux-page-speed.csv` and `freshness.json` become
  visible together at
  `reports/<asset>/`. The previous completed generation remains available if
  analysis fails. Earlier plain `analysis/<asset>/` folders remain untouched.
  Before the first asset, the pass reads the installation's collection health
  once (`GET /api/integrations/health` on the Tower, the read behind the
  Integrations page) and records each family's state in that asset's
  `freshness.json`; a failed read is recorded as unavailable and the panel
  still publishes.
- **It keeps no copy of a report.** Notice stores every collected report
  compressed, and the refresh reads it from there. An earlier version also kept
  each report as a plain file under `.local/signal-dumps/downloads/<asset>/`.
  After a refresh has published an asset's panel, it deletes those files: each
  one only after the stored report was read again and had the same content. Every
  other file stays. The panel uses such a file only where the store cannot give
  its report.
- **It costs nothing.** A pass makes **zero provider calls**. Every byte it
  writes was already fetched by the collectors above; the refresh reads them
  back out of R2 and Postgres through the running ingest Worker
  (`GET /api/panel-source`, `GET /api/panel-object`, operator-authed, loopback
  only). So the cadence is chosen for the freshness target, not for the budget —
  daily across the whole portfolio moves monthly data spend by **$0.00**.
- **It uses the ingest boundary.** The refresh needs no database credentials.
  The hand path uses the same boundary (`signals:download` reads
  `GET /api/signal-archives`, `signals:publish-insights` writes
  `POST /api/insight-snapshot`), so a panel dir built by hand and one built by
  the cron come from the same runtime and the same rows.
- **A new cron takes effect on the app's next start.** The runner reads its
  schedule at startup, so a new cron takes effect after `pnpm os:update` or
  `pnpm os:restart`.

## Who edits the roster: the Tower's Settings tab

Both stored documents this doc points at, `signal-panels` and `serp-panel`, are edited from
one place in the Tower — the **Tracked search terms** card on the asset's own
**Settings** tab (`/assets/<id>/settings`). The **Search** tab shows the results:

| What | Stored document | What the surface may do |
|---|---|---|
| **Tracked queries** — the terms for which the weekly DataForSEO collection buys a result page | `serp-panel` `/assets/<id>/queries`, seeded from [`config/serp-panel.json`](../config/serp-panel.json) | add, relabel, set or remove an end date, remove, one changeset each with Undo. The FIRST term creates the asset's whole entry (a JSON-pointer write never creates structure) and the LAST removal deletes it again, because an empty `queries` array is a config error there while absence is a valid state |
| **Panel refresh** — this roster's own row | `signal-panels` `/assets/<id>`, seeded from [`config/signal-panels.json`](../config/signal-panels.json) | change `enabled`, `reason`, `task`, `since`. Never remove — a row is removed with its asset, through the Settings tab's Delete — and Add only when the row is missing, which repairs the membership invariant rather than growing the roster |
| **Proposed search terms** — the terms an agent asked to track with `propose_search_terms` | `serp-panel` `/proposals/<id>` | **Accept**, which adds the terms to the tracked list, or **Decline**, which adds nothing; one changeset each with Undo ([rules](../config/serp-panel.README.md#proposed-terms)) |

Neither file can be written whole: both stay out of the config write path's
`ALLOWED_FILES`, and the card's edits are permitted by the register
declarations in `scripts/config-registers.mts`, which the write path also
checks to reject any other edit. The days of history a refresh reads and
`freshnessMaxAgeDays` are edited on `/settings`; the cadence is set in
`scripts/runner/config.mjs`.

**The two are handled differently on purpose.** Turning the roster on costs
nothing — a refresh pass makes zero provider calls, at any cadence — while
adding a tracked query is a standing weekly bill *and* a standing weekly review
obligation, so the card shows the cost of that one: a meter above the Add
control shows the panel's weekly cost and its size against the query limit, and
the card names the spending cap that already exists (the portfolio's
`monthly_caps.data_usd`, on `/settings`) rather than adding a second one.

## What this does not carry yet

- **"Is THIS page indexed?"** `index-coverage.csv` shows *how many* of our
  pages are indexed — Bing's count, asset-level. It lists no URLs, so this
  directory has no data for the per-page question, and a page's absence from any
  file in this directory remains **unknown**, never "not indexed". Google has no
  Index Coverage API; the endpoint that reports per URL is its URL Inspection
  endpoint, which is metered per property (2000/day, 600/minute) and so needs a
  page roster and a rotation policy before it can exist.
- An asset is off the roster until its collectors go live, so that an empty dir
  is never mistaken for an asset whose traffic fell to zero.

## Product data from an asset

A supplemental pull endpoint with `format: "product-data"` collects the asset's
aggregate JSON document with its existing asset bearer token. It is disabled
until the owner approves its first live read. The collector accepts at most
2 MiB, 20,000 aggregate rows and 64 scalar columns per row, with a 30-second
request timeout. Redirects are refused.

The `product-data-metrics.csv` report retains the complete document in
`document_json`. Named aggregate blocks produce
`product-data-metrics-<block>.csv` (with names such as
`first-results`, `first-results-by-intent` and `new-accounts-daily`): `headline`, `cohorts`, `adoption`,
`weeklyActive`, `firstLogWeeks`, `trackerDaily`, `emailContactSync`,
`firstResults`, `firstResultsByIntent` and `newAccountsDaily`. Each report
retains the source columns and adds `generated_at` alongside the archive
provenance columns. The report date comes from the document's `generatedAt`;
collecting an old document does not make its measurements current. Collection
failures create failed archive attempts and retain previous successful reports.
`product-data-metrics-collection.csv` records the latest collection outcome and
attempt time, including archive-write failures; its date never contributes to
measurement freshness. A collection failure remains visible beside the prior
measurements. Availability is read from the most recently collected document,
even when that document has an older source timestamp.

`product-data-metrics-availability.csv` records one row per supported block:
`available` with its row count, `null` with an unknown row count, or `missing`
with an unknown row count. An available empty block has zero rows. Null or
missing blocks are unknown; they are never zero measurements. The per-family
freshness record retains this availability separately from collection failures. New source
fields remain in the raw document even when no normalized report supports them.

The source defines each count, denominator and time window. In particular,
first-result paths can overlap, weekly first results and all-time signup-intent
counts cover different windows, and current stored-account counts can change
after account or result deletion. Read the archived `definitions` before
comparing them. The collector calculates no conversion or retention rates.

## GA4 content groups

GA4 content groups include only events carrying `content_group`. Missing values
remain `(not set)`. Sessions may appear in more than one group and must not be
summed across groups.
