# 02 — The signal contract

*One capability-agnostic contract covering everything the Sense stage
ingests: asset reports, centrally-pulled external signals, revenue & cost, and
timeline annotations. Every asset sends data in the same **shapes**, so adding
an asset means pointing NoticeOS at its report, not writing an integration.*

## Glossary

- **Pulse** (`PulseEnvelope`, the `pulses` table) — the code's name for an
  asset's nightly report: what the asset's own infrastructure can measure
  (worker counters, first-party DB rows, storage counts). It never contains
  client-side analytics or external API data about the asset. From here on,
  this doc uses "report" for it.
- **Signal** — anything NoticeOS pulls centrally about an asset: GSC, GA4,
  SERP panels, backlinks, revenue reports. Signals are joined to reports on
  asset id.
- **Metric** — one named series inside a report or signal.
- **Flag** — a computed anomaly with **severity** (`info | warn | error`) and
  **kind** (`anomaly | opportunity | milestone`) as separate fields, because a
  mixed enum cannot be thresholded; milestone-kind flags are always
  info-severity. The report JSON carries
  flags **in transit**; the central store saves them as separate
  queryable rows with disposition fields (mark-read/ack, snooze, tune,
  incident, hypothesis + `resolved_at`) — the triage loop and per-rule
  false-positive rates need flags in a table, not inside stored JSON.
- **Annotation** — a timeline event: deploy, model-version change, config/
  pricing change, incident, autonomy-tier change. Annotations are stored as
  their own records because attribution ([doc 03](03-attribution.md)) is
  impossible without them.

## The pulse

Capability-agnostic: an asset declares the metric families it can measure and
how (`d1 | analytics-engine | r2 | kv`). Storage is an implementation detail —
Analytics Engine `writeDataPoint()` is the minimum for assets without a
database; assets with D1 keep using D1.

```jsonc
{
  "asset": "example.com",
  "generatedAt": "…",
  "capabilities": ["signups", "plansSaved", "foodLog", "leads", "feedback"],
  "metrics": { "<name>": { "last24h": 0, "avg7d": 0.0, "total": 0,
                           "period": { "start": "…", "end": "…", "complete": true } } },
  "negativeByPage": [ { "page": "/calculator", "count": 3 } ],
  "flags": [ { "severity": "warn", "kind": "anomaly", "metric": "plansSaved",
               "msg": "0 in last24h (avg7d 6.2, P(0)<0.002)" } ]
}
```

### The period a count covers

`period` states which 24 hours `last24h` covers and whether the reporter
measured all of them. It is optional, and a reporter states it per metric.

| The report says | `countCoverage` | How the count is used |
|---|---|---|
| `complete: true`, and the period is about a day long and ended within a day of `generatedAt` | `whole-day` | Judged and used as history. A zero is a real zero |
| `complete: false`, or the period had not ended at `generatedAt` | `incomplete` | Unknown: never judged, never history, never zero |
| `complete: true`, but the period is longer or shorter than a day, or older | `other-period` | Unknown, the same way |
| No `period` | `not-stated` | Judged as sent. Nobody can tell whether it is complete, and the alert's stored inputs say so |

"About" allows one hour, for the days when the clocks change. Daily counts are
added into a longer window only when each period starts where the one before it
ends, so no hour is counted twice or left out.

An unknown count neither raises nor closes an alert on its metric. When a second
report for the same day has an unknown count and the first had a whole one, the
rules keep the first. The product page shows an unknown count as missing.

A reporter whose query failed sends `complete: false`, or leaves the metric out.
It never sends a zero that it did not measure.

### Signed-in users

A product can report `signed_in_users` when it can count distinct accounts
that were active while signed in. Count an account once in `last24h` even
if it used multiple devices or stayed signed in across visits. Use the mean
of daily counts for `avg7d` and the number of distinct accounts active to
date for `total`. Omit the metric when the count is unknown.

The product page shows the report date. Home and Portfolio match that date
to the visitor chart’s latest finished day. The two counts may overlap and
can use different reporting windows. Notice never derives a signed-out
count by subtraction.

### Volume-aware anomaly rules

Central business-count alerts use eight complete, weekday-aligned historical
periods and a prediction interval for the next observation. Low-volume or
variable activity can remain unjudged. Uptime, report freshness and other
technical failure checks keep their existing timing.

- Test complete windows from one day through `max_window_days` (default 14).
  Each window uses eight earlier windows of the same length, ending on the
  same weekday and spaced ⌈window days ÷ 7⌉ weeks apart. These windows overlap
  neither one another nor the tested window. Select the shortest window that
  supports an alert. A missing or invalid count is unknown; a real zero stays
  zero. Missing required comparisons stop longer candidates; shorter complete
  candidates remain available.
  A complete window needs a usable count for every day in it (see
  [the period a count covers](#the-period-a-count-covers)). For a report that
  states no period, the detector cannot tell a partial count from a whole one.
  It never reconstructs absent reports as zeros.
- The System's own `openFlagsError`, `openFlagsWarn` and `openFlagsInfo` count
  the alerts that are open. They are work left to do, not activity, so these
  rules never judge them: a fall means that alerts were closed.
- Fit a linear recent trend to `log1p(count)`. Use a Student-t future-observation
  interval with six residual degrees of freedom, including both residual
  variability and uncertainty in the fitted trend. A count-noise variance floor
  and the largest available weekday-specific residual variance can only widen
  the interval. At least four complete weekday fits are required. The fitted
  trend reference is not an arithmetic expected count.
- Allocate `alpha / (2 × max_window_days)` to each tail of each candidate
  interval. A decline must also pass a Poisson Chernoff noise filter using the
  smaller of the fitted reference and historical mean. The two filters are
  dependent; their probabilities are not multiplied. The log-count model is an
  approximation. These settings provide no universal false-alarm guarantee
  across repeated daily checks, assets or arbitrary seasonal patterns.
- A window is eligible only if a zero count could support an alert under both
  filters. A wide range that includes zero cannot produce a warning. Sparse
  activity may need several days, or remain unjudged through the maximum.
  The model handles matching weekdays and recent trends; it does not explicitly
  fit annual seasonality or holidays.
- The first daily prediction needs eight matching periods plus enough prior
  weekdays to estimate variability, at least 59 days. The default maximum
  history read is 131 days. Longer windows need more history. Asset-supplied
  `avg7d` never replaces missing central history.
- Every new alert stores its model version, comparison dates and counts,
  observation window, predicted range and decision inputs. The Tower displays
  that stored range. Older Poisson alerts retain their original interpretation;
  unknown model versions receive no inferred range. Replay uses the same
  historical assembly and scoring, and displays the selected window and why
  a day could not be judged.
- A new report resolves prior untouched central count warnings for its metrics,
  then records any current warning. Recognized legacy asset count warnings are
  replaced only when their arithmetic matches their owning report. Arbitrary
  asset warnings and technical failures remain unchanged. Active recognized
  legacy snoozes suppress replacement warnings until expiry or recovery;
  acknowledged and resolved operator history is preserved.
- Sensitivity and maximum observation length remain operator-controlled in
  **Alert rules**. The synthetic rolling benchmark in
  `packages/contract/test/count-detection-simulation.test.ts` checks warning
  days, warning episodes, eligibility, incident detection and detection delay
  against frozen seeds and acceptance criteria. It does not establish live
  outcome performance.
- Provider reporting-timezone changes do not alter these asset-reported
  counters. Displayed provider-bucketed daily series use the operator-selected timezone.
  Boundary days and gaps introduced by a timezone change use estimated averages;
  timezone changes do not disable comparisons or forecast calibration.

The future-observation interval includes residual and fitted-trend uncertainty
([NIST](https://www.itl.nist.gov/div898/handbook/pmd/section5/pmd512.htm)).
Rolling validation trains only on observations before each tested window
([Forecasting: Principles and Practice](https://otexts.com/fpp3/tscv.html)).

### Refresh count alerts from stored reports

After a rule rollout, an operator can preview a refresh for one active asset:

```sh
pnpm os:refresh-anomalies -- --asset example.com
```

The preview reads the latest stored report, its historical comparisons, current
settings and relevant alert decisions. It lists alerts to retire, preserve or
create, and metrics with insufficient evidence. It makes no provider requests
and writes nothing. The latest report must be no older than the report-age
limit; historical dates are comparisons, never new current observations.

Apply by repeating the command with `--apply` followed by the printed
`applyToken`. The token expires after ten minutes. Apply rechecks the report,
history, settings, evidence and operator decisions under a shared lock with
report ingestion. A changed input or a snooze expiring during review requires
a new preview. The token identifies the reviewed state; existing operator
authentication authorizes the request.

Apply retires only recognized count warnings and records replacements against
the original report and generation time, with stored-report provenance.
Acknowledged and resolved history, active snoozes, unsupported evidence,
independent warnings and technical checks remain intact. Expired snoozes can
be retired while their disposition history remains stored. Reports, arrival
times, source health and notification scheduling remain unchanged. Merge,
restart and update do not run this refresh.

Each request allows at most 64 metrics and 200 candidate count-alert rows.
Input rows are bounded to 64 KiB, report and alert collections to 2 MiB each,
and the result to 512 KiB. Database statements and lock waits have five-second
timeouts. Limits cause refusal, never a partial apply. Alert changes and the
receipt commit together. Retrying an applied token returns its receipt without
duplicating changes; receipts follow `job_runs` retention, and an expired token
with no receipt cannot apply again. The standalone installation launcher also
supports `noticeos refresh-anomalies --asset example.com`.

Both the preview read and apply against an existing installation require
specific operator approval under the production-access policy.

### Codebase report

A second report an asset sends about itself: one measurement of its
repository at one commit, sent to `POST /api/codebase-report` with the same
`ASSET_TOKENS` bearer as the nightly report and stored in
`noticeos.codebase_reports`. The schema is `CodebaseReport` in
`packages/contract/src/codebase.ts`; the measures and their labels are in
`packages/contract/src/codebase-measures.ts`. Why these measures:
[doc 27](27-codebase-health.md).

```jsonc
{
  "asset": "example.com",
  "generatedAt": "2026-10-15T03:12:44Z",
  "repository": { "remote": "github.com/example/site", "ref": "main",
                  "commit": "0123456789abcdef0123456789abcdef01234567",
                  "committedAt": "2026-10-14T22:01:00Z" },
  "paths": ["apps/site"],
  "tools": { "image": "ghcr.io/notice-cx/noticeos-codebase-report@sha256:…",
             "scc": "3.7.0", "jscpd": "5.4.0", "lizard": "1.24.0" },
  "measures": { "code_lines": 48210, "duplication_percent": 4.0, "unused_files": 9,
                "complex_functions": 23, "test_ratio": 0.19, "commits_30d": 84 },
  "unmeasured": { "unused_dependencies": "Unused packages are not measured yet." },
  "byLanguage": [ { "language": "TypeScript", "files": 300, "code_lines": 40000 } ],
  "findings": {
    "duplicates": [ { "lines": 48, "files": [ { "path": "src/a.ts", "startLine": 10 },
                                              { "path": "src/b.ts", "startLine": 88 } ] } ],
    "complexFunctions": [ { "path": "src/x.ts", "name": "render", "line": 120, "complexity": 41, "length": 210 } ],
    "unused": [ { "kind": "file", "path": "src/old.ts" } ],
    "largestFiles": [ { "path": "src/big.ts", "code_lines": 2400 } ]
  }
}
```

- **Every measure is optional, and an absent measure is unmeasured.** It is
  never stored or read as 0; `unmeasured` may give the reason the Tower shows
  beside "Not measured", and a rule whose input is absent does not run.
- **Paths, never source text.** Findings carry repository-relative paths, line
  numbers and function names. Lists are bounded (20 repeated blocks of at most
  10 files, 20 functions, 50 unused items, 10 largest files, 12 languages, 20
  measured paths), a path is at most 512 characters with no `..`, and the body
  is at most 256 KiB.
- **Units are checked.** Counts are whole numbers of 0 or more, a percent is 0
  to 100, a ratio or an average is 0 or more, and a pass (`build_passed`,
  `tests_passed`) is 1 for passed or 0 for failed. The measuring image never
  builds or tests the code, so the two passes and `vulnerable_dependencies`
  are present only when the sender's own build, test and audit steps pass
  them in.
- **A resend appends.** A second report on the same UTC day is the next
  revision of that day; `noticeos.current_codebase_reports` is the newest
  revision of each asset and day.
- **Tool versions travel with the numbers.** `tools` names the versions that
  produced them, so a step on a version change reads as the tools, not the code.
- **A report raises no alert.** The nightly asset check closes the alerts that
  earlier releases raised from codebase reports.

## Central signals

GSC, GA4, DataForSEO ranking/SERP/LLM signals, backlinks and CrUX, pulled by
NoticeOS crons with portfolio credentials, plus the revenue and cost data
below.

The ingest Worker collects the latest seven dates of Search Console
(`clicks`, `impressions`, `ctr` and `position`) and GA4 daily metrics
(`active_users`, `sessions`, `page_views` and `event_count`) once an hour.
It requests all 97 dates on initial collection, after a gap the seven-day
window cannot cover, or when the last full read is a week old. Stored history
supplies 90 visible asset-detail dates plus seven dates for the first
prior-week comparison.
The 02:30 UTC nightly run
lists the non-retired portfolio assets verified under the central Bing
Webmaster key and pulls their daily `clicks` and `impressions`, including
read-only collection for Sense-only pre-launch assets. It keeps up to
the same 97 days of history from the dates Bing actually returns. Every
attempt appends a run; an observation is appended only when a provider value
changes.
Google
service-account credentials are stored once and tagged with the properties
they give access to; one Bing user-level key covers all verified assets.

The separate 12:15 UTC analysis job archives the newest completed date and its
day-four revision for Search Console and GA4, and the current Bing Webmaster
snapshots. It also recovers missing and retryable failed dates and revisits
early empty Search Console reports on day three. It preserves bounded
provider responses in the private/local
`RAW_SIGNALS` R2 bucket. The families are below; their request costs and
ceilings are in [doc 11](11-integrations.md#daily-provider-analysis-archive)
and the job's mechanics in the
[ingest README](../workers/ingest/README.md#analysis-grade-provider-signal-dumps).

| Provider | Families |
|---|---|
| GSC (`dataState=final`) | web search `page-query`, `page`, `query`, `country`, `device`, `page-country`, `page-device`; `search-appearance-pages` (two-step: the appearance types, then the pages under each); `image-page-query`; `discover-page` |
| GA4 (completed days) | `pages-screens`, `landing-pages` (sessions and the page views of those sessions), `traffic-acquisition`, `traffic-sources` (source/medium × campaign), `events`, `page-events` (page × event), `event-source` and `event-state` (event × its `source` or `state` parameter), `js-errors` (message × source × page), `purchases` (purchases, revenue and refunds × `purchase_kind`), `landing-page-acquisition` (landing page × source and channel, including `AI Assistant` referrals), `visitor-devices` (screen size × browser × browser version × operating system × language × device type × channel) and `visitor-landings` (landing page × screen size × channel × source/medium), each kept as a day's largest rows plus one sum of the rest; plus `events-28d`, one rolling 28-complete-day event-user aggregate per run |
| Bing Webmaster | `rank-traffic`, `crawl-stats`, `crawl-issues`, `feeds` daily; `queries` and `pages` weekly, because Microsoft rebuilds those top-result snapshots weekly |

`js-errors`, `event-source`, `event-state` and `purchases` read GA4 **event
parameters**, which the Data API returns only for parameters an operator has registered as custom dimensions and which GA4 never
backfills. `config/ga4-custom-dimensions.json` records where that registration
has happened, and an asset it does not cover is skipped without a manifest
row; where the API does reject the field, the attempt is recorded as
`ga4_custom_dimension_unregistered`, never as an empty success. The analyzer
reads only the latest Bing query/page snapshot and never adds rows from
repeated collection runs.

The archive manifest (`archive_runs`) appends one row per report attempt;
unchanged re-fetches point at the prior content-addressed object instead of
duplicating bytes. This makes the deeper data available to offline scripts
without turning the store into a document store or making the Tower wait on Google.
The analyzer emits a bounded executive snapshot with its evidence, an optional
exact-window product-use snapshot, plus compact Google/Bing query-visibility
movers. The product snapshot uses the provider's aggregate unique-user count
independently per event; it never sums daily unique users or presents events
as one person's sequence. Query movers compare seven reported
dates with the preceding equal-length window and rank only queries present in
both; a query missing from the top rows is never counted as zero. The store
keeps only that compact read model (`asset_insight_snapshots`) for the Tower, never the
raw rows. A warning-style interpretation is not a flag and
does not affect asset health. Mark/dismiss choices in the Tower are
reversible browser display preferences, not mutations of this evidence.
Targeted GSC URL Inspection and GA4 raw event/session sequences remain deferred;
the Data API archive is aggregate reporting, not a substitute for GA4 BigQuery
export. BWT's AI Performance dimensions are available only through the
operator UI export today and are not inferred from standard API impressions.

Provider-reported issues are a distinct future signal class, not a substitute
for OS-derived traffic anomalies:

- Bing Webmaster exposes asset crawl issues through
  [`GetCrawlIssues`](https://learn.microsoft.com/en-us/dotnet/api/microsoft.bing.webmaster.api.interfaces.iwebmasterapi.getcrawlissues?view=bing-webmaster-dotnet).
  The daily archive and executive warning are implemented. A future
  first-seen/last-seen materialization can promote them into lifecycle-managed
  Needs Attention events.
- GSC has no asset-wide Recommendations/Issues feed in its
  [API surface](https://developers.google.com/webmaster-tools/v1/api_reference_index).
  Its [URL Inspection result](https://developers.google.com/webmaster-tools/v1/urlInspection.index/UrlInspectionResult)
  reports indexing, fetch, robots, canonical, mobile, and rich-result state for
  explicitly selected URLs, so it belongs in a bounded collection of priority
  URLs rather than being presented as covering the whole asset.
- GA4's [Data API](https://developers.google.com/analytics/devguides/reporting/data/v1/basics)
  is reporting and its [Admin API](https://developers.google.com/analytics/devguides/config/admin/v1)
  is configuration/change history; neither documents a Recommendations or
  Insights feed. GA4 Needs Attention items therefore remain OS-derived.

Every provider finding must retain `origin=provider`, provider issue type,
affected URL/site, first/last seen, and provider evidence. It must never be
merged indistinguishably with a statistical anomaly.

### Revenue & cost (the ledger feeds — REQUIRED)

- **Revenue**: ad-network reporting (Raptive/Mediavine/AdSense APIs or exports),
  affiliate-network exports (CJ, Amazon), subscription MRR (billing provider),
  licensing invoices. Ingested per asset per period into ledger `revenue` rows
  ([doc 00](00-objective-and-roi.md)).
- **Cost**: the OS measures its own costs — inference spend per run (tagged to
  change-id or `os-overhead`) and external API spend. The cost of operator time
  is an `operator` amount a person enters; nothing measures the minutes
  ([doc 28](28-founder-attention.md)). Without cost data there is no ROI, and
  without ROI the objective cannot be measured.

Ledger amounts are integer minor units of their stated supported uppercase
currency. Uploads may omit `currency` only for legacy USD compatibility. Currency
precision is respected when importing; replay and corrections retain the currency
of the original row. Readers never sum or compare different currencies. Mixed
figures are unavailable, with their constituent rows still readable; no exchange
rate is inferred.

### Known distortions

Signals are distorted in documented ways; Attribute and the alert rules must
apply this table instead of treating any series as exact:

| Signal | Latency / finalization | Known distortions |
|---|---|---|
| GSC | today is always provisional in the live aggregate; the archive requests provider-final rows and revisits each completed date on day four | never alert on incomplete windows; page/query exports are top-row datasets, can omit anonymized/low-volume data, and grouped totals do not always reconcile |
| GA4 | today is incomplete in the daily chart; recent processed values can still be revised for 24–48h, so a day stays marked provisional until it has been collected on day D+2 (`GA4_SETTLE_DAYS`) | never alert on today's partial value; consent-mode config changes step the series (a consent flip can halve reported sessions — config, not reality); AI-Mode strips referrers (a lower bound, not the true count); a session with no known source is filed under Direct, so a rise in Direct does not say who visited; `first_visit` and `user_engagement` counts cover every channel and cannot be divided by, or read as, direct sessions |
| Bing Webmaster | rank-and-traffic data updates daily and currently lags real time by days | stop the series at the latest reported date; never fill the provider-lag tail with zeroes |
| SERP panels | point-in-time, per-locale/device | volatility is not a trend; algorithm-update calendar overlay required |
| Ad revenue | Net-45/60 payouts; estimated → reconciled | seasonality 1.5–2× trough-to-peak (Jan/Jul low, Q4 high) — compare seasonally, book reconciled |
| Affiliate | cookie windows, 60-day payment lag | order-level attribution opaque; wide intervals |

## Annotations

`{ "asset", "at", "kind": "deploy|model-change|config|incident|autonomy-change|external", "ref", "note" }`

- **Deploys**: from the release itself. An asset's release runs one file,
  `deploy/record-deploy/record-deploy.mjs`, after it went live
  ([Record your releases](guides/record-your-releases.md)). Nobody types one in.
- **Model changes are deploys of the OS**: builder/verifier model+version is
  logged on every run; an upgrade is an annotation on every asset timeline,
  because it can change output quality with no other visible change and would
  otherwise confound both attribution and the reliability ledger.
- **External**: Google update calendar entries, network policy changes
  (e.g. eligibility-threshold moves), vendor pricing changes.
- **Writer**: `POST /api/annotations` on the ingest Worker. The operator's
  token records any event. An asset's own token records that asset's deploys and
  nothing else: `ref` must be the whole commit, `at` is refused, the note ends with
  a line that says whose key recorded it, and an existing record or check never
  changes. The
  timeline, alert correlation and freshness readers all depend on this route.
  Backdating is allowed and expected of the operator (an event is recorded at the time
  it happened, not the time somebody remembered it); a future `at` is rejected;
  identity is `(asset, at, kind, ref)`, so a retried post or replayed CI
  webhook returns the existing row instead of duplicating a timeline event. The
  commit of a release that reports itself is the same deploy for as long as it is
  the asset's newest one.
  Archive and Restore events (`lifecycle:` refs) are written by the status
  change itself; the route refuses them.
- **A task's deploy**: a `deploy` whose `ref` is a task id, or whose note has a
  `Refs: <task-id>` line, also registers that task's outcome check when the task
  was filed from a finding that Google clicks for one search or one page can judge
  ([doc 03](03-attribution.md#a-check-registered-from-a-deploy)). The annotation
  is stored either way, and the answer's `check` says what came of the check.

## Central store

One Postgres database (the frozen schema in `db/postgres/`, the helper in
`packages/postgres/`): `(asset, date)` report rows (`pulses`) + normalized signal
tables + raw-object manifests + compact insight snapshots + the ledger +
annotations + pre-registered watch windows
(`watch_windows`, [doc 03](03-attribution.md)). The private
`RAW_SIGNALS` R2 bucket holds gzip provider-response archives; locally it is
persisted under `.wrangler/state`. Both stores are
append-only; history is the input to trends, baselines, attribution, and
calibration. An open flag is the one row whose summary changes: a scheduled
job that keeps one open flag for a lasting condition (the nightly pull's
`asset-pull-failed`) updates its `message` and `rule_inputs` to the latest
run, because the alert must describe the latest night, and appends every
run's own reading to `flag_evidence` — the summary is a current view, never
the only copy. The store's own ingest freshness is a Tower metric
([doc 06](06-operations.md)) — a push cron that stopped three weeks ago with
no alert must raise an `error` flag on NoticeOS's own asset (`is_os`), not be
found later by chance.

## Session exploration

Assets can include daily session-path aggregates in their existing report envelope. They are checked and stored with the report, and no page draws them. The [session exploration contract](reference/session-exploration.md) defines the session denominator, category paths and limits. Ordered GA4 user funnels retain their separate counting unit.

Assets can also report the daily step counts of their own ordered funnels, such as offer → checkout → payment, in `firstPartyFunnels`. The [first-party funnel contract](reference/first-party-funnels.md) defines the counting rules, corrections and periods.
