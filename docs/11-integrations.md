# 11 — Integrations & their economics

*Agents are only as effective as the data they can actually reach. A plan
made from out-of-date or invented data is not based on evidence, so every
third-party integration is listed here with its access mode, cost model,
actual quota limits, the stage that uses it, and what happens when it fails.
Two hard rules: (1) **hypothesis cards must cite their data sources** from
this catalog ([doc 10](10-control-tower.md)'s "why this rank" expander shows them); an agent
that couldn't reach a source says so in its contract report — it never guesses
([doc 05](05-execution-and-accountability.md)). (2) Every metered integration
has a budget line on Notice's own ledger and fails closed as described in
[doc 06](06-operations.md).*

## The catalog

| Integration | Provides | Consumed by | Access | Cost model | Quota / limits in practice | On failure |
|---|---|---|---|---|---|---|
| **GSC API** | live collector: daily Google-search clicks, impressions, CTR, average position; daily archive: ten report families ([doc 02](02-signal-contract.md#central-signals)) | Sense (S2), Attribute | service account; Full-user grant per property; read-only API scope | Free | live total query runs 96/day/site; the archive adds 40 base requests/day/property (ten report families × four dates), search-appearance expansion, and pagination. Search Analytics exposes at most 50k rows/day/search type and does not guarantee every row, so an archive is analysis-grade evidence, not a complete log | retain last good snapshot/archive, record the failed report manifest, suppress dependent flags |
| **GA4 Data API** | daily active users, sessions, page views and events; scheduled realtime distinct users in trailing 30- and 5-minute windows and retained per-minute activity; daily report archives ([doc 02](02-signal-contract.md#central-signals)) | Sense, Attribute | service account or Google sign-in; Viewer grant per property; read-only API scope | Free tier, separate token quotas per property and request category | daily-series queries run up to 24/day/property; realtime makes two requests/property/minute independently of open displays and slows when quota is low; browser reads use saved data; the Wall refreshes today’s Core minute history hourly and reuses last week’s comparison for the rest of the day; archives collect the newest completed date and a later revision | retain successful readings; failed or missing collection leaves gaps; show Core and Realtime quota warnings separately in remaining tokens; no sum of minute counts becomes a daily unique-user total |
| **Bing Webmaster Tools API** | live: asset-level daily clicks/impressions; archive: six report families ([doc 02](02-signal-contract.md#central-signals)). The separate AI Performance UI report is not exposed by the documented API | Sense (S2 complement), Attribute | user-level API key on one central BWT account; sites verified per asset (GSC import supported) | Free | one live request/site/day plus one shared site-list request and four archive requests/verified site/day — six on the day the two weekly families come due. Microsoft publishes no read-quota figure; query/page reports update weekly, are collected weekly, and can lag behind the current date | retain last good live snapshot; record each failed archive family independently; never fill an absent trailing day with zero or relabel undifferentiated impressions as AI citations |
| **MS Clarity data-export API** | session behavior aggregates (rage/dead clicks, quickbacks, script errors, scroll) | Sense (UX signals), hypothesis grounding | API token per project | Free, but **10 calls/project/DAY hard cap**; trailing 72h only; ≤3 dims; 1,000 rows, no pagination | one call returns ALL metric blocks per dimension split, so URL + Device = full read in 2 calls; ALWAYS snapshot to store and analyze from disk; counts only — element detail needs dashboard replays; `clarity.ms` is adblock-DNS-listed (undercounts ~15–25%, rankings stay valid; can also block Notice's own probes) | optional data source — degrade without an error, flag staleness |
| **PostHog query API** ([below](#posthog)) | product behaviour: daily visits, event taxonomy, errors, rage clicks, real-visitor page speed (LCP/INP/CLS/FCP p75), declared funnels | Sense (UX and product signals), Decide (hypothesis grounding) | one read-only personal API key for the account (Project, Insight and Query read), connected on `/integrations`; region, projects and saved funnels discovered | Free per query | 2,400 requests/hour, 240/minute, 3 concurrent queries, a 10-second execution cap and an hourly bytes-read budget per project; seven bounded, server-aggregated queries per asset per day, run one at a time | keep the last archive, mark the source degraded, record the rejected or skipped family; a 429 stops the run and stores a project retry delay; missing rows are not zeros |
| **Chrome UX Report API** ([below](#chrome-ux-report)) | page speed by origin: the 75th percentile of LCP, INP and CLS that real Chrome users saw over the trailing 28 days, for phones and desktops | Sense (S5 asset checks) | one Google Cloud API key with the Chrome UX Report API enabled, connected on `/integrations` | Free | 150 queries/minute per Google Cloud project; two queries per asset per day, four when the bare domain has no data and its `www.` host is asked, and two for each of at most five pages | keep the last reading; an asset with too little Chrome traffic is recorded as no data, never as zero; a refused key stops the run |
| **DataForSEO** | top ranked keywords with demand/difficulty/CPC/SERP features, backlink stock + 90-day new/lost movement, Google/ChatGPT mention metrics, and live result pages for an operator-chosen head-term panel | Sense (S1/S1b/S3/S4), Decide (opportunity sizing, the AI-Overview gate) | one shared API login/password; launched domains are discovered from Postgres; tracked terms from `config/serp-panel.json` | Metered: roughly $0.26–$0.29 per asset per weekly run, plus at most $0.0024 per tracked panel term per device; each report records exact provider cost | five bounded calls/week/launched asset plus one per tracked query **per device**; the asset's saved market (United States · English by default), phone and desktop; up to 1,000 ranked keywords in one call (the largest page the provider returns), a 31-term panel ceiling and a 20-result panel depth. A $0.25/report reserve makes the $25/month portfolio data cap fail closed before a call, and the provider card shows how much of that cap is left this month, counted from the costs the reports themselves recorded, plus the prepaid account credit with the date it was read — refreshed by ONE free `appendix/user_data` read at the end of every successful sweep, which is metered spend of zero and is never retried | retain the latest stored snapshot, mark the data source degraded, and never interpolate missing rankings, links, AI mentions, or AI-Overview state |
| **Ahrefs** | DR (free tier), asset metrics (plan-gated) | Decide (sizing), Attribute (links) | MCP (existing) | Plan-dependent; many endpoints return 403 on the current plan | treat as best-effort enrichment only | fall back to DataForSEO backlinks |
| **Cloudflare** | R2 (raw archives), Analytics Engine (the default report counter for assets without a database), D1 asset-database backups ([below](#cloudflare-d1-backups)); GraphQL analytics (edge traffic, crawler hits); **AI Gateway** (budget enforcement, fallbacks); health checks | everything; Act (deploys); doc 06 (caps) | API tokens, scoped per account | Infra ≈ free tier today; AI Gateway free (and its budget enforcement prevents overspend) | AE free tier covers the report counters' volume; GraphQL analytics rate-limited but generous | infra failure = incident, not degradation |
| **GitHub App** | PR create/read, checks, deploy webhooks, file contents | Act, Sense (deploy annotations) | App private key (the most sensitive credential — doc 06 rotation) | Free | 5k req/hr/installation — ample | Act pauses; Sense keeps running |
| **Model providers (via AI Gateway)** | builder/verifier/judge inference | Act, Decide sweeps | keys behind the gateway only | Metered per token; **the dominant OS cost** | per-run/day/month caps, velocity breaker (doc 06) | fallback chain → pause Act |
| **Ad networks** | revenue reporting → shared financial reads | Sense (revenue collection) | Mediavine and AdSense daily collectors; CSV for other providers | Free reporting | provider estimates stay estimated until payment reconciliation | keep saved history; missing reports are not zero |
| **Mercury** ([below](#mercury)) | deposit-account balances and recent bank activity → Money, separate from revenue and costs | Sense (cash collection) | a Read Only API token connected on `/integrations` | Free | hourly; at most 10 pages of 1,000 rows per endpoint, over the last 35 days | retain the previous complete observation when a page fails or a limit is reached |
| **Stripe** ([below](#stripe)) | Daily net receipts by mapped product and asset | Sense (revenue collection) | one restricted key on **Integrations**, with read access to the account, products and payment records | Free | reads completed UTC days, starting with up to 35 days | retains saved receipts and records transactions without a single asset in the job’s unassigned count |
| **Affiliate networks** (CJ, Amazon) | commissions, EPC → ledger; **CJ product feed** (GraphQL `ads.api.cj.com`: live prices/sale prices/images/tracked deep links) + link-search promos → placement data | Sense (revenue collection), Act (placement refresh) | CJ: PAT + CID (developer portal); transaction reports filter by SID = per-placement conversion attribution | Free | a CJ feed is best read through a deterministic tool (doc 05): feed → committed catalog with accuracy checks (14-day price staleness ⇒ the card is marked degraded automatically; no promo without a real end date); Amazon reporting is degraded with a 60-day lag | wide intervals; book on payment |
| **Uptime** | up/down per asset, with when it was last checked | Sense, incident detection | none — no account and no connect step: the ingest GETs each asset's home page itself (`runUptimeChecks`, `workers/ingest/src/hygiene.ts`) on the hourly tick, reusing the nightly served-layer check and its `hygiene_checks` reading | Free | one request per asset per hour; an asset read in the last 30 minutes is skipped | a failed home page is requested again 45 seconds later; if the retry works, nothing is raised and the row shows Up · 1 failed try. If both fail and either got an HTTP error, `hygiene-home-unreachable` is raised at error at once. If neither got any HTTP response, the row shows Not checked, and a second failed check 30 minutes to two hours later raises it. A check that reads the page ends the wait or resolves the alert. When Notice itself cannot reach the network, no asset is marked down (the egress gate) and the row shows Not checked |
| **Notification webhooks** ([below](#what-the-notification-channel-carries)) | Backup failures, other errors, data source failures and, when enabled, daily revenue from all sources | ingest → operator | Named HTTPS webhooks under **Integrations** | Provider plan | Default channel and per-type routing | Retry at the chosen destination |
| **Web search API** | grounded scouting (categories 1–4, [doc 13](13-opportunity-scouting.md)) | Scout sweeps | API key | Metered, cheap per query | budgeted per category; results cached in the store | the category skips that cycle |
| **Deep-research runs** | bounded multi-source investigations for high-stakes scout finds | Scout (categories 1/3/5) | via model gateway | **The most expensive item** — per-run cap mandatory | few runs/month; each run must name the find it investigates | skip; never substitute a shallow guess |
| **Google Trends** | demand timing/seasonality for scout finds | Scout, Decide sizing | public/unofficial API | Free | rate-limited; directional only | omit trend dimension |
| **Wayback / End-of-Term archives** | orphaned-demand mining | Scouting category 1 | public APIs | Free | slow; send requests in small, spaced batches | the category pauses |
| **Update/volatility trackers** | Google update calendar + SERP volatility for doc-02 `external` annotations + doc-03 confound hygiene | Sense, Attribute, Scouting category 2 | scrape/RSS | Free | secondary sources; corroborate before annotating | manual entry fallback |
| **Marketplace feeds** (Flippa-class) | acquisition monitoring against portfolio buy criteria | Scouting category 5 (quarterly) | RSS/alerts | Free tier | low frequency by design | the category stays inactive |
| **HN (Algolia API)** | news intake: tech/AI/industry signal, front-page + keyword queries | Scout news intake (collect tier) | public API | Free | generous; poll daily, not live | gap in news intake; record it |
| **News/RSS aggregation** | news intake: curated industry + AI-announcement feeds | Scout news intake (collect tier) | RSS | Free | select feeds strictly — every added feed adds noise | remove feeds that no longer publish |
| **shadcn MCP + skills** | component registry browse/install + guidance on composing components for Tower UI work ([doc 14](14-design.md)) | Act (UI builds) | MCP server | Free | registry-driven — agents assemble registry components instead of writing their own | build from in-repo components only |

## OpenAI-compatible model {#local-model}

On **Integrations**, connect **OpenAI-compatible model** with the server's API
base URL and an API token when required. Select **Load models**, choose a
**Model**, then connect. Model discovery reads the server's `/models` endpoint
without saving credentials or generating text. Changing the URL or token clears
the model selection. An empty list requires making a model available on the
server and loading the list again.

Both local servers and remote HTTPS endpoints are supported. Enter the API
base path supplied by the provider, commonly `/v1`; custom base paths also work.
The server must be reachable from the Notice application container. For
LM Studio on the Docker host, use `http://host.docker.internal:1234/v1`, replacing
the port with the one configured in LM Studio. `localhost` inside the container
refers to the container itself. HTTP is accepted for local addresses; remote
endpoints require HTTPS. Redirects are rejected. This connection is available
in standalone installations.

The connection test confirms that the selected model is listed; it does not
prove that a model can generate a useful briefing. Connection
errors distinguish timeouts, access denial, missing endpoints and invalid responses.
Other network errors show **Connection failed** because the runtime cannot reliably
identify their cause. Check the API address and whether the server is reachable
from the Notice application container. The **Portfolio briefing** operation runs
only on request. Select **Refresh AI insights** on Home, or open **System health** >
**Background operations** > **Portfolio briefing** and select **Run now**.
Opening Home reads the saved briefing and makes no model request. Overlapping
refresh requests cannot start a second generation.

The model receives a context packet capped at 24 KB, with space reserved for
each area below. Queries use stored observations with one refresh cutoff; they
make no provider requests. Daily series become aligned comparisons before
inference, and missing values remain unknown.

| Area | Context used for judgment |
|---|---|
| Finance | Current accounting and costs, the previous two completed months, currency and booking status, and aligned traffic/revenue estimates. |
| Acquisition | Separate Google, Bing and analytics comparisons, including search visibility, clicks, click-through rate and usage. |
| Product | Recent funnel steps, errors affecting people and slow segments, with each source's reporting window. |
| Delivery | Current progress, comparable weekly activity, explicit decision dependencies and recent recorded changes. |
| Outcomes | Open measurement checks, upcoming readbacks and recently recorded verdicts with their metric and scope. |
| Operations | Recent failed runs, reporting coverage, backup observations and today's metered spending. |

Every area includes availability and omission counts. The packet favors recent
observations and explicit relationships while sharing space across assets.
Credentials, task comments and raw provider archives are excluded. An eligible
observation allows model judgment; it does not require a finding.

Results contain at most three findings and 360 words. Home shows one full-width
finding and its next action at a time. **Details** expands its observation and
reasoning. Sentences stay short, with timeframes in the narrative. Findings
rotate every 7 seconds; vertical dots select a finding and pause rotation.
Interaction and open Details pause it; a new result resets rotation.
Reduced-motion preferences disable automatic rotation, with manual navigation
still available. An overall headline and summary are not requested or shown.
Missing evidence, static totals and unchanged revenue
concentration do not establish an insight. The model can return no findings.
It cannot execute actions; task completion does not establish business impact,
and temporal coincidence does not establish a cause.

Home shows useful findings with contextual action links and no evidence
inventory or routine timestamps. An empty result uses its ordinary summary.
A failed refresh retains prior guidance with a concise warning. Disconnecting
or replacing the connection hides its previous briefing. Saved briefings persist in Postgres through application restarts.

The server must support OpenAI-compatible `/chat/completions`, such as
LM Studio's [chat endpoint](https://lmstudio.ai/docs/developer/openai-compat/chat-completions).
The model writes plain text with short section labels; JSON-schema output is
not required. Notice builds the cards, checks source references and adds
reporting periods from the cited observations. Generation has a ten-minute
timeout. Missing sections, unknown sources, incompatible periods and incomplete
responses have separate failure messages.

**Generation budget** limits output tokens, including the model's thinking and
final answer. The default is 8,192 tokens; the connection accepts 1,024–32,768.
The model connection's budget can be changed without replacing its API address,
token or selected model. Higher budgets can take longer and increase remote
provider charges. The briefing itself remains limited to 360 words. Notice
leaves sampling temperature at the server's default.
Legacy environment connections must be replaced in Integrations before their
budget can be edited there.

If the model spends the full budget on thinking and returns no final answer,
the run identifies that failure. Increase **Generation budget** or reduce
thinking in the model server, then retry.

The selected stage under **Run details** contains collapsed **Inputs**
and **Output** sections. They include the model request, supplied
context, raw response and validation error when captured. Diagnostic text is
bounded and redacted; truncation is marked. Older runs without captured text
cannot recover their inputs or output.

**Settings → AI → AI portfolio review** selects the products included in the
briefing. **All products** includes future additions. Select **Choose products**
to save a specific list. Choosing none stops model generation. Product records,
task context and accounting comparisons follow the selection; global system
health and operational spending still cover the installation. Changing the
selection hides guidance generated for the old scope. The list and the
briefing leave out a removed asset, and **Remove** on an asset's Settings tab
takes its id out of a saved selection
([doc 10](10-control-tower.md)).

The selected server receives the portfolio and task summaries described above.
A remote provider may charge for each requested generation. Notice does not meter
these charges or enforce an inference spending cap. Configure a limit with the
provider. Disconnecting the model prevents generation.

## Ntasks {#ntasks}

In **Settings** > **Task projects**, connect **Ntasks** with the address of an
Ntasks Worker and a service credential from it. Ntasks then holds the
installation's tasks: the **Tasks** pages and the runner read and change them
there, through the ingest Worker, which adds the credential to each call.
Agents connect to Ntasks's own MCP endpoint, and Notice's MCP server lists
no task tools. The connection test lists the projects the service credential reaches.
Local customer backups use a separate backup-only credential for that Ntasks
workspace. A standalone connection can use a service credential that also has
the backup choice. HTTPS is required except for local addresses. The app refuses
redirects.
The **Tower client ID** is the Tower's client ID as a connected app of that
Ntasks; with it, people sign in to Ntasks on the **Tasks** pages and their
decisions are recorded under their own names. The first **Sign in to Ntasks**
registers the Tower and saves it, so the field is filled by hand only for an
Ntasks that cannot register the Tower. A browser at another address of the
Tower signs in with the app Ntasks registers for that address.
[Keep tasks in Ntasks](/guides/keep-tasks-in-ntasks) covers the credential,
mapping sites to projects, registering the Tower for sign-in, connecting agents
and what the Tower shows while Ntasks does not answer.

## AdSense

Google AdSense collects daily **Estimated earnings** for the sites you map to
assets. The first run reads the previous calendar month and this month through
yesterday on Google’s Pacific reporting calendar. Later runs refresh the same
window so Google’s revisions reach **Money**. Dates with no figure stay blank.
The **Daily revenue** panel shows the last reported date.

AdSense leaves out days without earnings, so each completed read also saves the
first and last day it asked for. A day that was read and has no figure earned
nothing. A day that was never read turns the month's estimated revenue into a
dash, and the 28-day and 90-day totals that include it. Days before the asset's
first earnings do not count as missing, even when no read asked for them.

When you map an asset to another AdSense site or set it to **Not using**, the
next scheduled collection saves its own day as the day the asset left the old
site, and reads that site one last time, up to the day before. What the old
site earned until then counts for the asset, and the move leaves no missing
day. **Collect now** reads only the site the asset uses now and leaves that
last read to the schedule.

From the saved day on, the days of a break do not count as missing, even when
the last read fails or AdSense is disconnected. Archiving an asset also ends
its use of the site, without a last read. When another asset uses the old site
by then and the first one never earned anything there, the site's earnings go
to the asset that uses it now.

An asset that returns to a site counts as back from the first collection that
works there. When collection fails after the return until the asset stops using
the site again, or for so long that a later collection no longer reaches those
days, the days between count as part of the break. They are not shown as
missing, and the total can be too small.

A day stays missing when:

- Collection fails or is paused until the day is older than the previous calendar month. The same happens when you disconnect AdSense and do not set the asset to **Not using**.
- The last read of the old site fails. Each later collection tries again, until 28 days after the site was last read.

To fill the missing days of an old site, do both steps on the same day, Pacific
time, while those days are in this calendar month or the previous one:

1. Under **Manage → Product mappings**, map the asset to the old site. Select **Choose what to collect**, then **Collect now**.
2. Map the asset to the new site and collect it the same way.

If another asset uses the old site now, set that asset to **Not using** before
step 1 and map it to the site again after step 2. When the other asset already
has earnings from the old site, these steps cannot fill the days: a site's
earnings stay with one asset.

A reconciled payment replaces the dash of its month. The 28-day and 90-day
totals keep theirs.

1. Open **Integrations → Google AdSense → Connect**.
2. Create a Google Cloud project dedicated to Notice AdSense and enable **AdSense Management API** using the setup link. Enter **Notice** as the **App name** when Google asks for the app's details. In **Google Auth Platform → Data Access**, add `https://www.googleapis.com/auth/adsense.readonly`.
3. Create an OAuth client with **Application type** set to **Web application**. Paste the callback address shown in Notice into **Authorized redirect URIs**. Leave **Authorized JavaScript origins** empty and **Use this client for an AI-powered agent** unchecked.
4. Download the client's JSON file from Google Cloud and select or drop it into Notice. This is the installation's one-time client setup. AdSense uses its own client, stored separately from the Analytics and Search Console client.
5. Select **Continue with Google**, choose the account that can read your AdSense domains, and grant read-only access. Notice exchanges the authorization code and stores the refresh token encrypted.
6. Review the domain matches and select **Start collecting**. The asset's **Money** tab shows collected figures. **Manage → Product mappings** changes a match, and **Collection schedule** changes when collection runs.

Publish the external app under **Google Auth Platform → Audience** for recurring collection. While the app is in Testing, add your Google account under **Test users**. Google's Testing grants expire after seven days. If Google displays an unverified-app screen, continue only for the client you created for this installation. Publishing removes Testing's seven-day refresh-token expiry. Google's verification requirements depend on the app's audience and requested scopes.

AdSense requires OAuth authorization from a person. Its API does not support service accounts or API-key access to earnings. Notice requests the read-only AdSense scope together with account identity. Existing connections made with a client ID, secret and refresh token continue collecting. **Manage → Reconnect with Google** replaces that connection through sign-in. Disconnect removes the stored grant and attempts revocation at Google. Google applies revocation across all OAuth clients in that project for the same Google account, so the AdSense project must be separate from projects containing Analytics, Search Console or other Google sign-in clients. [Google’s token revocation documentation](https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke) describes this scope.

For a manual import of an older month, set the revenue source to
`adsense-report`. When the collected daily figures cover at least the same
dates, the monthly ledger uses the daily figures. Reconciled entries keep
their precedence.

## Mediavine revenue

Mediavine ships with Notice as `packages/mediavine`; no separate installation,
Go binary, browser automation, or external CLI dependency is required. Its
private publisher GraphQL interface is isolated in that package. Notice
handles the credential store, scheduling, retries, settings, and financial
reads. This is the pattern for bundled integrations: a provider client with a small typed
interface, plus an adapter to the existing Notice services. A general plugin
loader is unnecessary for this integration.

1. On **Integrations**, Mediavine's **Connect** (or the asset's **Ad revenue**
   row's Connect) opens the connect panel: your publisher email and password,
   then **Connect**. Notice signs in and lists the account's assets before it
   saves the login; a rejected login is never stored.
   Credentials and access/refresh tokens use the existing encrypted credential
   store and key rotation, and the session and asset list the sign-in produced
   are kept with them, so showing the list that follows makes no further
   request to Mediavine.
2. Each asset is matched to the Mediavine site on its own domain and ticked; a
   Mediavine site in the account that matches no Notice asset is listed
   below them.
   **Start collecting** saves the asset id on the asset's ad revenue entry — the
   only field it writes — and runs the first sync at once: the current month
   so far (before 06:10 Pacific, through the day before yesterday).
3. An asset with a saved Mediavine site id syncs daily until its Data sources row
   is set to **Not using**; `mediavineSyncOn` in `packages/contract/src/mediavine.ts`
   is that one rule, read by the sync, the row and the monitoring. Financials,
   Home, the TV dashboard, and asset revenue all read the same saved figures.

The scheduled target is **06:10 Pacific time**, including daylight saving
changes. Yesterday is requested explicitly, regardless of portal presets. The
06:00 availability observation comes from the operator; missing/null days are
treated as incomplete and retried, never recorded as zero. Mediavine also
reports $0 for a day it has not published yet, so a $0 for yesterday is not
stored: the days before it are stored and yesterday stays unknown. A $0 for an
earlier day is stored as zero. Scheduler ticks at minutes 10, 30 and 50 merely
check whether work is due. A successful day causes no more automatic provider
calls that day. After downtime, collection catches up missing days in one
bounded request (at most 366 days).

An incomplete report, yesterday's $0 included, is requested again once an hour
until Mediavine's reporting day ends at midnight Pacific. The next 06:10 run
requests the day again with the new yesterday, and stores the day as Mediavine
then reports it, a $0 included. Other failures allow at most three automatic
report attempts per day and back off
20 then 40 minutes, with provider `Retry-After` taking precedence. Authentication
failure stops automatic attempts until reconnection. Manual attempts are at
least 15 minutes apart. Asset discovery caches successful results for 15 minutes
and also delays repeated failed probes. One durable, renewed lease serializes
discovery, authentication, collection, and credential/settings changes.

Access tokens are reused and refreshed only when due or rejected; password login
is reserved for a missing/rejected refresh session. The provider supplies access
expiry; refresh-token lifetime is not assumed. Page views and status reads never
contact Mediavine. Not using stops an asset's collection; Disconnect deletes the
encrypted credentials and session and leaves each asset's saved Mediavine site
id as it was. Both retain financial history. Connecting again lists those
assets as already mapped, and Start resumes them. An asset with stored revenue remains assigned to its
original asset, preventing the same asset's history from appearing twice.

Each changed day is filed in the revenue ledger (`revenue_observations`, the
one table every revenue collector writes) under the source `mediavine-journey`,
"Mediavine Journey ad revenue", in integer USD cents, naming the Mediavine site
and the run that reported it. `mediavine_runs` keeps attempted ranges,
outcome, and the portal summary versus the daily sum. Daily sums drive the
shared `financial_ledger` view, the same way for every source. A reported
summary discrepancy is shown, not distributed across dates. Missing or partial
responses preserve the last complete data. Daily estimates replace an older
Mediavine CSV estimate only once they cover its recorded window; unknown CSV
coverage requires the full month. Reconciled payments, including their
superseding lineage, take precedence. Original ledger rows are never rewritten.

Use **Backfill or recheck dates** to retrieve older reports or revisions. The
small command-line interface uses the same Notice collector and session:

```sh
pnpm mediavine status --asset example.com
pnpm mediavine sites
pnpm mediavine sync --asset example.com
pnpm mediavine sync --asset example.com --start 2026-08-01 --end 2026-08-31
```

All commands return JSON; `--url` selects a different Notice origin. Credentials
are configured in the UI. The earlier standalone `mediavine-cli` is a prototype,
not a Notice runtime dependency. The tables are included in the
[Postgres schema](../db/postgres/migrations/0001_baseline.sql); schema changes
follow the operator-only maintenance sequence in
[AGENTS.md](../AGENTS.md#local-os-health-and-recovery).

### Why Notice reads earnings only

Mediavine's dashboard also shows session RPM, page RPM, sessions and page views.
Notice does not collect them, because they would not explain a change in ad
revenue better than the data it already has:

- **RPM is a division Notice can already make.** Mediavine defines session RPM
  as earnings per 1,000 sessions and page RPM as earnings per 1,000 page views.
  With GA4 connected in Mediavine, its sessions are GA4's sessions. Notice
  stores the same earnings and reads the same GA4 property.
- **It arrives later.** Mediavine's help pages say RPM and traffic generally
  appear a day after earnings.
- **It says that the rate moved, not why.** Mediavine's own explanations are the
  price advertisers pay, how many ads a visit is shown, the season, and visits
  that see no ad at all.

**Monetizable sessions** are the one figure Notice cannot compute: sessions in
which at least one ad was served. Compared with all sessions, they show whether
more visits see no ad, for example because of ad blockers, a consent choice or
bots. Collecting them needs a separate approval, because no response saved so
far proves that the figure is filled in for every asset.

Definitions:
[monetizable metrics](https://help.mediavine.com/understanding-monetizable-metrics-in-your-dashboard),
[GA4 reporting in the Mediavine dashboard](https://help.mediavine.com/ga4-reporting-mediavine-dashboard) and
[why RPM changes](https://www.mediavine.com/blog/why-does-my-rpm-change/).

### Wall revenue outlook

The Wall replaces its daily-users headline with **Projected ad revenue**
for the current month. It shows the projected total, estimated earnings per
remaining day, and the projected change against the previous complete month.
The headline's hover text includes reported earnings and their date.
The existing daily traffic bar chart, comparisons, and date labels stay intact;
only its headline shows the revenue projection and pace.
Projections never become financial-ledger entries or reconciled revenue.

The model reads saved Mediavine reports and GA4 sessions; viewing the Wall
does not contact either provider. Backfill about twelve weeks of revenue for
initial calibration and a complete previous-month comparison. At least 21
matched traffic/revenue days and two observations of every weekday are needed.
GA4 sessions are converted once, from the GA4 property's time zone to the days the
revenue source reports. A revenue day is left out of the calibration while any of
its GA4 hours can still change.
Each weekday uses its latest four traffic observations, weighted toward recent
weeks. Earnings use the median revenue per session from up to seven days with
similar traffic in the last eight weeks. Weekend behavior is estimated from the
asset's observations, with no asset-specific coefficients.

Under **Ad revenue → Forecast holiday calendar**, choose US, Canada, both, or
weekday patterns only. Public holiday dates come from
[date-holidays](https://github.com/commenthol/date-holidays) (ISC code;
CC BY-SA 4.0 calendar data). Holiday traffic is compared with nearby normal
occurrences of the same weekday; a multiplier is estimated only after two
distinct holidays have observations. It can represent an increase or a decrease.
School vacations, private closures, and other unobserved events are not inferred.

When an upcoming holiday lacks enough evidence, current-month reports are
missing, traffic is stale, or traffic is far outside the earnings history, the
projection is hidden and the reason is displayed. The prior-month comparison
also appears only once that entire month is reported. Reported earnings remain
visible while a projection is unavailable. Forecasts assume recent patterns
continue; they are estimates, not guarantees of payment.

## How to connect one

Every provider is connected in the product, on the Tower's `/integrations`
page; `/health` shows what each data source is producing. How the credential
store works (encryption, store before environment, what a run records, the
legacy environment fallback and **Import from this machine**) is written once,
in the [ingest README](../workers/ingest/README.md#credential-store-one-key-every-provider).

What **Test connection** costs is shown on the card. Most probes are a free
read-only call. Three are not, and the card shows this before the button is
pressed. Testing notification webhooks posts a real message to each listed channel, and the OAuth app's and Clarity's make
no call.

| Provider (id) | Fields | Probe the *Test connection* button makes |
|---|---|---|
| Mediavine (`mediavine`) | publisher email and password | permitted-asset discovery; session reuse and a 15-minute cache/cooldown are shared with collection |
| Google (`google`) | **either** a sign-in (`GOOGLE_OAUTH_REFRESH_TOKEN`, written by the flow — see [Connecting Google](#connecting-google)) **or** `GOOGLE_SIGNAL_ACCOUNTS`, the account-label → `{service_account_b64, properties}` map | gets a read-only token, then Search Console `sites.list` and one GA4 `properties/{id}/metadata` read. Identical for both ways to connect; only the error message differs, because "add the robot as a Full user" and "check which account you signed in with" are different instructions. No day of data is requested and no reporting token is spent |
| AdSense OAuth app (`adsense-oauth-app`) | `ADSENSE_OAUTH_CLIENT_ID`, `ADSENSE_OAUTH_CLIENT_SECRET` | a client-ID format check. The AdSense setup stores these from the downloaded web-client JSON file. Google sign-in verifies the client through authorization |
| Google OAuth app (`google-oauth-app`) | `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET` | a format check only, on purpose: no free Google call can verify a client id and secret without sending a person through a consent screen, so the accurate result is *looks right, now sign in*. **Not a card of its own** — the Google card has fields for it |
| Bing Webmaster (`bing-webmaster`) | `BING_WEBMASTER_API_KEY` | `GetUserSites` — the same call the collector makes first |
| DataForSEO (`dataforseo`) | `DATAFORSEO_LOGIN`, `DATAFORSEO_PASSWORD` | `appendix/user_data`; free, and it returns the credit left before the metered collection stops — recorded with the time it was read so the card shows it with its date without any button press; the budget line beside it shows the monthly cap |
| Google Calendar (`calendar`) | `CALENDAR_FEEDS` — name → secret ICS url | one bounded GET per feed, reported **by label**; the url is the credential and never appears in a test result |
| Chrome UX Report (`crux`) | `CRUX_API_KEY` | one `records:queryRecord` call on the first asset the daily job reads (a reserved origin before any asset exists, and in the connect panel). Both a record and "no data for this origin" accept the key |
| Mercury (`mercury`) | `MERCURY_API_TOKEN`, a Read Only API token | one `GET /api/v1/accounts?limit=1&order=asc`; account details are discarded and nothing is changed at Mercury |
| Stripe (`stripe`) | `STRIPE_API_KEY`, a restricted key | one `GET /v1/balance`: no money moves and nothing is written. A key without the Balance read grant is refused like a wrong key |
| Notification webhooks (`discord`) | `DISCORD_WEBHOOK_URL` keeps the default address. `NOTIFICATION_WEBHOOKS` holds the named destinations and assignments. | Posts one labelled test message to each listed webhook. Only a successful test of every address saves the connection. The Tower receives labels, formats and assignments. It never receives stored addresses or provider error bodies. |

### What the notification channel carries

Open **Settings → Notifications → Manage webhooks**. Give each webhook a channel name and paste its HTTPS address. Choose **Discord, Fluxer or compatible** for endpoints that accept Discord messages, or **Slack or compatible** for Slack incoming webhooks.

Use **Add webhook** for another destination. Set the **Default channel** and choose a channel for each notification type that needs a different audience. Backup failures and missed runs have their own selection. Several types can use the same destination. Choosing **Default** follows any later change to the default channel.

**Test and save** posts a test message to each listed webhook. Saved addresses stay private. Use **Replace webhook URL** to change one. Reassign a channel before removing it. Each delivery attempt uses the current assignment, including retries. A failed send never falls back to another channel.

- **Alerts and failures.** The notification connection lists the two notifications
  it sends by default, a new open **error** alert and a data source that changes
  to **Failing**.
- **Daily revenue.** Turn on **Daily revenue** under
  **Settings → Notifications**. Mediavine's first saved figure for an asset and
  reporting date sends one notification. An asset without Mediavine revenue
  sends none. The card shows the day's amount, collection time, change from the
  same weekday seven days earlier and the month's total through that date.
  - For an asset with more than one revenue source in US dollars, such as
    Mediavine and Stripe, these amounts add every source together and the card
    lists each one. A source without a figure for the day reads **not reported
    yet**. One still collecting the day reads **so far**, and the card leaves
    out the weekly change.
  - Amounts keep the date each source reported. They add up to **Yesterday** on
    the TV Wall when your time zone matches the sources' reporting time zone.
    Otherwise the Wall estimates your calendar day from the reported days.
  - The projected total adds an estimate for each remaining day of the month to
    the reported days. Each estimate is the day's predicted sessions multiplied
    by the median revenue per session on days with similar traffic. The card
    reads **Pending** while a revenue report or recent traffic is missing, or
    until at least 21 days have both revenue and traffic. Stripe amounts
    received so far are added without projecting more.
  - If the other sources cannot be read, the card shows the Mediavine amounts
    for the day and month and says so. Rechecks and revised figures do not create another
    notification for the same asset and date.
- **Event-triggered delivery.** Source transactions save pending events in
  `notification_events`. The standalone runner listens for committed wake-ups,
  groups events for one second, and sends up to ten events per message.
- **Once per failure episode.** Repeated failed provider calls do not create
  additional notifications. A successful call followed by a failure starts a
  new episode. An alert has one delivery per channel.
- **Durable retries.** Failed sends retry after 30 seconds, with exponential
  backoff capped at 15 minutes and the provider's retry delay honored up to an
  hour. Startup, reconnection and the hourly `:05` recovery check collect missed
  events. Unsent backup alerts remain eligible while the problem is open.
  Other unsent events expire after 24 hours. Notice checks again before
  delivery and suppresses resolved, acknowledged or replaced conditions.
- **Delivery history.** The same event row records its type, source, channel
  and delivery state. Only events included in a successful message are marked
  sent. Overflow remains pending for another message. A real delivery also
  records the credential's outcome.
- **At least once.** A crash after a webhook accepts a message but before its
  sent state commits can cause a duplicate. Leases prevent concurrent consumers
  from sending the same claimed batch.
- **Operator-controlled migrations.** Migration `0030_unify_notifications.sql`
  copies the queue and delivery history into one table. The two previous table
  names remain available as views during the app update. Apply pending migrations
  before updating an existing installation. [Database migrations](../scripts/README.md#database-migrations)

### Clarity: the one per-asset credential

- **One connection, one map.** Clarity issues a token per project, so its
  credential is an `asset-map` field (asset id → that asset's token) on the
  provider's one connection. *Per-asset* changes the form (one input per asset)
  and the card (which assets have a key), not the store.
- **Calls left today, per asset**, counted from the `archive_runs` rows the
  export wrote (one per call, a failed call included) in UTC days. Reading it
  costs no provider call.
- **Test connection makes no provider call.** With ten calls a day and no free
  endpoint, the test reports which assets hold a token and leaves `last_ok_at`
  unchanged; only a successful 04:30 export sets it.

### DataForSEO: the month's cap and the account's credit

- **The bar shows the cap**: month-to-date metered spend against
  `monthly_caps.data_usd`, the reserve that fails closed before a call. One bar
  for the portfolio, not one per asset; the cap is edited in `/settings`.
- **The credit is shown beside it with the date it was read**, from the free
  `appendix/user_data` read that **Test connection** makes and the weekly sweep
  repeats once after a successful run (never retried). It is stored as
  `balance_usd` and `balance_seen_at` on `noticeos.integration_connections` and
  shown as *Account credit $18.72 · seen 2h ago*. A reading older than
  fourteen days is shown in the warn colour; an unparseable one is dropped; a
  key rotation clears it. A viewer of a customer workspace sees the connection's
  state and the month's spend, and is not sent the credit.
- **One sum.** The card, `/health`, `/settings`, the Wall's pace and the
  collector's own cap gate all read `loadMeteredDataSpend` in
  [`packages/contract`](../packages/contract/src/metered-spend.ts): each
  collected report's `provider_cost_usd` plus the
  [`research_log`](../db/postgres/migrations/0001_baseline.sql) rows bought one
  question at a time, disjoint by `actor`. **Erase history** deletes the rows
  an asset's share is summed from and records that share of the current month
  in `research_log` as one amount that names no asset.

## Connecting Google

Google is the one provider with two ways to connect, and **both stay valid**:
an install running on a service account does not have to switch. The
service-account path requires an operator to create a service account (the
"robot") in a cloud console, download a JSON key and grant that account access
on every property one at a time; signing in does the same job with one
consent screen. The card shows which one is in use.

The operator's steps are the [Connect Google](guides/connect-google.md) guide;
how the round trip, the signed state, the expiry and the revoke are built is in
[the ingest README](../workers/ingest/README.md#two-ways-in-for-google).

**What it costs.** Nothing at Google: the sign-in, *Test connection* and the
property listing are free read calls, and no reporting token is spent until a
collector runs (the [catalog](#the-catalog) rows list those quotas). Notice
requests exactly two read-only scopes plus the operator's address:
`analytics.readonly`, `webmasters.readonly` (deliberately **not**
`webmasters`, which can also verify and delete assets) and `openid` + `email`,
so the card can show *Connected as ops@example.com*, which is the only way
to notice a sign-in with the wrong Google account.

**How it fails, and what the operator sees:**

- **A box unticked on the consent screen.** A grant missing either read scope
  is rejected, not stored; otherwise a credential that reads Analytics but not
  Search Console would look connected and fail one collection a day later.
- **`redirect_uri_mismatch` or a rejected http address.** The redirect URI is
  derived from the address the browser is on, never configured, and Google
  rejects plain http except on loopback. A Tower reached by a LAN address
  links to its `127.0.0.1` address instead; a deployed Tower on https needs
  neither.
- **The seven-day expiry.** A consent screen left in Testing expires every
  refresh token seven days after it is granted, and Google publishes no API
  that reports whether a screen is published. The card shows a countdown (in
  the warn colour inside 14 days, so from the moment a seven-day grant is
  made) and has an *it does not expire* option for the operator to choose. **Publishing the app is the
  real fix**; the read-only scopes are not sensitive enough to need
  verification for a standalone install.
- **A revoked or expired grant** returns `invalid_grant`; the card and
  `last_error` show the one fixed sentence *Google revoked this sign-in*
  instead of reporting a network error, and the fix is to sign in again.
- **Signed in, nothing mapped.** A sign-in returns the GA4 properties and
  Search Console sites the account can access; **the operator chooses which
  asset each belongs to**, on the asset's Data sources tab. Until one is mapped
  the collector collects nothing and logs this once per pull instead of
  failing.
- **Disconnect** revokes the grant at Google first, best effort, then deletes
  it.

## Grounding rules (why this doc exists)

- **Tool access is via MCP/gateway from the agents' side** — agents query live
  data during sweeps and builds (a title-change proposal cites the actual GSC
  CTR series it read; a reclamation card cites the actual backlink rows). The
  integration layer lets an agent base a task on evidence instead of writing
  plausible fiction.
- **Freshness requirements per use:** Decide may use day-old data; Attribute
  must respect the finalization windows ([doc 02](02-signal-contract.md)
  distortions table); Act's verifier re-queries rather than trusting the
  card's snapshot when the decision depends on the data.
- **Cost attribution:** metered calls made *for* a change bill to that
  change-id; sweep calls bill to `os-overhead`. The monthly integration
  budget (target: **≤ low tens of dollars/mo** for the data plane at current
  scale; inference is by far the largest cost) is a budget on Notice's own
  ledger with the same fail-closed treatment as inference.
- **Setup state is tracked in the Tower** (asset detail → integrations tile):
  `live | degraded | needs-setup | skipped | not-applicable` per asset per
  integration (`skipped` = relevant but operator-declined for now, reason
  required; `not-applicable` = the catalog marks it as never applying to
  this asset). Release claims cite these states instead of personal judgement. Bing AI
  Performance data is imported from operator exports because the documented
  API does not expose that report.

  **Clarity's secret.** `CLARITY_TOKENS` maps each asset to its project token.
  `pnpm creds:check --lane clarity` tests the first token in the map. It runs only
  when requested explicitly, because it uses 1 of that project's 10 daily calls.

  **Connecting it.** Clarity connects in the
  Integrations connect panel with one row per asset: a token pasted on an asset's
  row is saved at once (`PUT /api/integrations/clarity/site-token`, merged into
  `CLARITY_TOKENS` inside the ingest by `workers/ingest/src/site-tokens.ts`, so
  one paste never replaces another asset's token), and the row shows the asset's
  status. There is still no free call to verify a token, so the first export is
  an explicit **Run now · 1 of 10** — the 04:30 job's own step (`collectNow` on
  the `clarity` job), for the assets that have a token and calls left, each
  spending one of that asset's ten daily calls.

## Credential naming — the `ASSET_TOKEN` convention

**The scheme, in one sentence.** Every asset holds ONE secret named
`ASSET_TOKEN` — it gates that asset's metrics/self-report endpoint and
authenticates that asset's pushes to the ingest Worker — and the ingest Worker
holds ONE map, `ASSET_TOKENS` `{ "<asset-id>": "<token>" }`, which it checks
inbound pushes against and sends as the bearer on outbound pulls. The inbound
pushes are the nightly report (`POST /api/pulse`), the codebase report and its
history (`POST /api/codebase-report` and `POST /api/codebase-history`,
[doc 27](27-codebase-health.md)) and the asset's own deploys
(`POST /api/annotations`, [Record your releases](guides/record-your-releases.md));
the same token authenticates all of them. On that last route it records deploys
of that one asset and nothing else: every other kind of event, every other asset
and every other operator route refuses it. **No other
credential names exist between an asset and Notice.** A third-party provider
credential (GA4, Bing, Clarity, DataForSEO) is a different thing entirely and
keeps its own slot; this section covers only the tokens Notice and its own
assets use with each other.

**One token per asset covering *both* directions is deliberate**, not an
oversight. The accepted tradeoff: a leaked `ASSET_TOKEN` lets the holder forge
that asset's nightly and codebase reports and add false deploys to its timeline,
as well as read its counts-grade metrics. That
risk is accepted — the possible damage is limited to one asset's counts,
one asset's ledger of daily numbers, both re-derivable from the asset
itself, and one asset's deploys. The flags a forged report could raise are visible
to the operator on the Wall. A false deploy sent to that last route is dated when
it arrives, never earlier, so it changes, closes and removes nothing that is
there. When the newest release was imported without a deployment time, a deploy of
its commit shows as that deployment. It does count as a release of the task it
names. It can open that task's outcome check too early.
If it opened none and the real release comes more than 28 days later, the check
does not open by itself, and a person opens it on the asset's **Results** tab. A
false deploy can also take the released commit first and name no task. The real
release then adds nothing: no check opens, **Deploys with no outcome check** does
not list the task, and only the release's own log says so. The
note of every such deploy says that the asset's key recorded it. The codebase
history is the one way to add a release with a past date. Such a release names no
task, so it opens, moves and closes no check, and **Results** shows it with the
**Source** it was sent with. On the page it can take the place of another imported
release, one it lists after **Replaces** or an earlier one of the same commit;
nothing stored is changed or removed. [Replacing the
key](guides/record-your-releases.md#replace-the-key) ends all of it. Splitting the directions again to limit that damage would bring
back exactly the second map this scheme deleted, with two secrets per asset
that must be rotated together and that get out of sync without any error when
they are not. **If you are about to propose a separate pull credential, you are
proposing `PULL_TOKENS` again — read this paragraph first.**

**Retired names.** A search for one of these names, or an old note that
mentions one, should lead here, not to a live credential:

| Retired name | Was | Now |
|---|---|---|
| `PULL_TOKENS` (ingest Worker) | a second per-asset map holding the outbound scrape bearers | deleted — `ASSET_TOKENS` serves both directions |
| `METRICS_SCRAPE_TOKEN` (one asset) | the per-asset secret gating `GET /api/internal/metrics` | renamed to that asset's `ASSET_TOKEN` |
| `ADMIN_TOKEN` (another asset), and the copy of it the OS kept under its own name | the secret gating `GET /api/admin/overview`, shared with Notice so a cron could read it | renamed to that asset's `ASSET_TOKEN`; the OS's copy is gone (`scripts/pulse-relay.mjs` reads that asset's `ASSET_TOKENS` entry for both hops) |

**Onboarding a new asset — three steps.**

1. **Create** a strong `ASSET_TOKEN` on the asset's own worker
   (`openssl rand -hex 32`, then `wrangler secret put ASSET_TOKEN`), and gate its
   self-report endpoint on it.
2. **Register** the same value in the ingest Worker's one map: add the `"<asset-id>":
   "<token>"` entry to `ASSET_TOKENS` (`.dev.secrets.json` locally,
   `wrangler secret put ASSET_TOKENS` on a deployed ingest).
3. **Prove** it with a real call: `pnpm creds:check --lane pull` for the pull
   direction, and — if the asset pushes — one `POST /api/pulse` that returns
   `201`. A checkmark alone does not prove it; the probe prints the counters
   the endpoint actually returned.

**Rotation is the same three steps with new values**, in that order: the asset's
secret first, the map second, the probe third. Between steps 1 and 2 that
asset's pull fails closed with `asset-pull-failed`, and the alert resolves
automatically on the next successful pull — no other asset is affected.

**Worked example — a pull-only asset.** The asset has no push cron of its
own; the OS reads its envelope from `GET /api/admin/overview` on the nightly
pull. `scripts/pulse-relay.mjs` (`pnpm pulse:relay`) does that same read when run
manually and then forwards the envelope through `POST /api/pulse` — so it sends
`ASSET_TOKENS["example.org"]` on **both** hops, outbound to the asset and inbound to
ingest, and one entry satisfies both. The asset's `ASSET_TOKEN` is meanwhile
pre-documented in its `wrangler.jsonc` as the future push credential, which is
the whole point of the convention: the token an asset already has for being read
is the token it will send when it starts pushing. Nothing is created, renamed,
or added to the map on that day.

**Where this is implemented.** The mechanics are in
[`workers/ingest/README.md`](../workers/ingest/README.md) — the **Pulse** entry
of its Auth model and the pull's `Auth — env.ASSET_TOKENS` section — which link
back here for the rationale instead of repeating it. `scripts/creds-check.mjs`
names this section in its fix messages when a property rejects Notice's
bearer token.

## Central Google signal collector

What the GA4 and GSC collector gathers is defined in the
[signal contract](02-signal-contract.md#central-signals); how it is built
(the account map, token reuse, provisional days, append-only runs) is in
[the ingest README](../workers/ingest/README.md#google-signals-ga4--gsc).

**What it costs.** Scheduled Search Console and GA4 collection each make
one daily-series request per property per hour in normal operation. Each
normally requests seven dates and reads 97 dates for initial collection,
gap recovery, and the weekly history check. GA4 requests include the
provider’s quota readings
([GA4 quota](../workers/ingest/README.md#ga4-quota--what-the-heavy-lanes-are-spending)).

**How it fails.** The Tower never calls Google; it reads the latest run for
source health and the latest successful values for the charts, so a failed
pull turns the source red while the chart keeps the last good values. The GSC
headline figure is the latest completed day, so a partial current day cannot
look like a collapse. A permission-denied
attempt before a property's grant stays in the append-only history; the latest
success determines health. A credential-label rename applies only from then
on: rows under the old label stay as historical evidence.

### GA4 realtime read path

The **Realtime traffic** schedule collects two Realtime reports per property
per minute: the exact 5- and 30-minute distinct-user counts, and users per
minute. Saved observations supply every display and retain today's chart
with an hourly Core minute-history backfill for today. The first successful
backfill of the day also reads the same weekday last week. Later backfills
reuse that comparison while the property and reporting clocks match. The collector runs with either service-account
or Google sign-in authentication. More displays add no provider calls.

Quota is measured from Google's responses. Core and Realtime use separate
budgets per property. The collector slows as headroom falls, and quota warnings
show remaining tokens rather than estimating capacity from the latest request's
cost. The saved schedule can be paused in the Google connection's Manage panel.
See [the ingest README](../workers/ingest/README.md#ga4-realtime-rpc).

The Wall retains recent numbers through normal refreshes and transient failures.
After three minutes without a fresh observation, it shows their age. Missing
minutes remain gaps; the current incomplete minute is omitted. The chart
shows hourly averages of minute activity, with a dashed prior-week line.
Live pace compares matching observed minutes and excludes gaps. It is
provisional activity pace, not distinct hourly or daily users. Daily totals
still come from daily reports.

## Daily provider analysis archive

Which GSC, GA4 and Bing Webmaster report families the 12:15 UTC archive keeps,
and what each may be used to conclude, is the
[signal contract](02-signal-contract.md#central-signals); how the archive job is built
(revision window, probe mode, weekly families, content-hash dedupe) is
[the ingest README](../workers/ingest/README.md#analysis-grade-provider-signal-dumps);
the commands that collect and read it back are in
[`scripts/README.md`](../scripts/README.md); what an asset repo may conclude
from the panel files is [doc 20](20-signal-panels.md).

**What it costs.** Every call is free; the limits are request and row counts:

- **GSC** usually makes two base requests per family per day, for the newest
  completed date and the day-four revision. Early empty reports are revisited
  on day three. Missing dates, failed requests, search-appearance expansion
  and pagination can add requests. An always-empty Discover family makes one
  scheduled request for the date four days ago.
- **GA4:** Daily report families read the newest completed date and a final
  revision on day four. Missing or failed dates can add recovery requests.
  When the installation was down from the day a date's final revision was due
  until that date left the seven-day recovery window, a later run reads the date
  again, for dates up to 35 days back. This also applies to Search Console.
  The rolling 28-day aggregate runs once per day. Pagination adds requests
  when the response spans multiple pages. Custom-dimension reports depend
  on the property’s registrations.
  The two visitor reports store at most 151 and 251 rows a day. An operator
  can also collect their past days, at one request per report and day
  ([doc 20](20-signal-panels.md#the-ga4-visitor-reports-telling-bots-from-people)).
  A day of more than 5,000 rows takes one request per 5,000. The load stops
  between two requests once Google's remaining allowance is at its reserve, and
  the unfinished day stays in the missing list.
- **Bing Webmaster:** one shared site-list request, repeated once when it gets
  no answer, then four requests per
  verified asset a day, six on the asset's own seventh day, because the
  top-query and top-page reports are weekly snapshots.
- **Ceilings:** 8 MiB per provider response, 32 MiB per archive, 50k rows per
  GSC report/day and 250k per GA4 report/day. A capped report is stored as
  `provider_truncated=1`, never described as complete. A GA4 report whose page of
  25,000 rows is larger than 8 MiB is read again in pages of 5,000. The ceilings follow
  Google's
  [Search Analytics extraction guidance](https://developers.google.com/webmaster-tools/v1/how-tos/all-your-data)
  and the [GA4 Data API pagination contract](https://developers.google.com/analytics/devguides/reporting/data/v1/basics).

**One operator step.** The GA4 `js-errors` family reads event parameters, which
return data only after an operator registers them as custom dimensions in GA4 admin
and are never backfilled. Registration is operator work (the analytics pipeline
is operator-only per [AGENTS.md](../AGENTS.md#hard-invariants)), recorded in
[`config/ga4-custom-dimensions.json`](../config/ga4-custom-dimensions.json);
until then the family is skipped or records `ga4_custom_dimension_unregistered`
([details](../workers/ingest/README.md#ga4-event-parameters-need-operator-registration)).

**How it fails.** Each family fails on its own manifest row; the Tower combines
the Bing data source's families into one status, so a weekly family that was
not due never turns it red. A refresh of the local panel files makes **zero**
provider calls: it materializes archives the cron jobs already paid for.

## Microsoft Clarity export

`workers/ingest/src/clarity-dumps.ts` runs at **04:30 UTC**, last in the nightly
chain because it depends on nothing the earlier slots write. It is the
portfolio's hardest-capped provider — **10 calls per project per DAY**, trailing
72 hours only, ≤3 dimensions, 1,000 rows and no pagination — and every design
choice follows from that cap:

- **One call per asset per day**, one dimension (`URL`), archived verbatim to
  R2 under one `archive_runs` row (`integration = 'clarity'`, `report =
  'url-3d'`). Analysis re-reads the stored object; re-reading
  must never cost one of the ten. A second dimension split is a second call and
  therefore a separate budget decision, not a free addition.
- **An asset with no token is skipped** — no call, no manifest row, no error.
  The run log counts them as `skippedNoToken` so an all-skipped run cannot be
  mistaken for a clean run. This is the same rule the SERP panel applies to an asset
  with no configured queries: absence of config is not a failed collection.
- **Failures split by the operator action they need**:
  `clarity_token_rejected` (401/403), `clarity_daily_cap_reached` (402/429 — the
  ten are spent), `clarity_invalid_response` (the call was spent and the response
  held nothing recognizable — a failed observation, never an asset with no
  behavior), `clarity_http_<status>` otherwise.
- **A block on the 1,000-row cap is `provider_truncated`.** There is no
  pagination past it, so the number is a floor.

The flattened family is `clarity-url-3d.csv`, written **long** — one row per
(metric, URL) — because the blocks genuinely do not share a schema: `Traffic`
counts sessions and bots, `EngagementTime` reports seconds, `ScrollDepth` a
single average. `Traffic` also has a null URL for its unattributed
aggregate, which stays empty rather than becoming a URL of `""`. Sessions are
sampled and `clarity.ms` is adblock-DNS-listed (undercounts ~15–25%), so these
are behavior **rankings**, never population counts — the caveat is recorded
in `summary.json`.

**The manifests determine the data source's health.** The
Tower reads each asset's newest `clarity` manifest the way it reads DataForSEO's
and PostHog's (`apps/tower/worker/integration-evidence.ts`): a success inside two
days is Working, a failed export (a rejected token, the ten calls spent, an empty
response) or one older than two days is degraded with the stored reason, and no
manifest at all is not set up. That status sets the Clarity mark on the
source strip (Wall, Home, asset header), the integrations matrix and the asset's
Data sources tab, so it matches the ingest's own health read on `/health`. A
data source declared `skipped` or `not-applicable` keeps that setting. An asset that
moved to another behavior source should be declared `skipped` and lose its
token, so the 04:30 export stops spending a call on it; the Tower does not infer
that from dates.

## Chrome UX Report

*Daily page-speed reading. Collector: `workers/ingest/src/crux.ts`.*

The Chrome UX Report (CrUX) API returns, for one origin, how fast pages
loaded and responded for real Chrome users over the trailing 28 days. The key
names the Google Cloud project whose free quota the calls count against; the
data is public, so one key serves every asset and connecting it lists no assets.
Create the key on the Google Cloud console's **Credentials** page, enable the
Chrome UX Report API on the same project, and paste the key into the **Chrome
UX Report (page speed)** card on `/integrations`.

**What runs, and when.** The **Page speed** job runs daily at **04:15 UTC**
(`15 4 * * *`). For each asset the hygiene checks read (a domain, not retired,
not the System) and whose Data sources row does not say **Not using**, it asks
CrUX for the asset's origin twice, phones then desktops, and keeps the 75th
percentile of Largest Contentful Paint (ms), Interaction to Next Paint (ms) and
Cumulative Layout Shift. When CrUX has no data for the bare domain, the `www.`
host is asked once. The run stores one reading per asset per day in
`hygiene_checks` (check `crux-vitals`): `value_num` is the phone LCP, or the
desktop LCP where CrUX has no phone data, and `detail` holds both form factors
and the dates CrUX aggregated. **Page speed**, under **Page checks** on the
asset's **Health** tab, shows the newest reading.

After every asset has its reading, the job asks the same two questions about
each asset's five most visited pages, and adds the answers to `detail.pages`.
The pages come from the nightly page check's stored list, ranked by visits or
search clicks, so choosing them calls no provider. A list taken from the sitemap
ranks nothing and is not used, and an asset without data for the whole site is
not asked about its pages. A run makes at most 120 calls in any minute, site and
page calls together, to stay under the free limit of 150. The first page call
without an answer ends the page calls for that run; the pages left are stored as
not read. When the job runs again the same day, or two runs overlap, a page
keeps the figures already stored that day until CrUX answers for it again.

The asset's panel lists these readings by day, address and device as
`crux_page_speed`
([doc 20](20-signal-panels.md#what-is-in-the-directory)).

**What it does not do.** No alert rule reads the readings yet. With no key
connected the job records `crux_not_connected` and asks nothing. A key CrUX
refuses (HTTP 400, 401 or 403) stops the run, stores nothing and marks the
credential failed; a throttle or a server error fails only that asset. When this
machine cannot reach the network, the assets are named on the one
`os-egress-down` alert, as for every other collector.

## Stripe

*Daily cash receipts by product. Collector: `workers/ingest/src/stripe.ts`.*

Connect a live restricted key on **Integrations → Stripe**. Grant **Read** on
**Accounts**, **Balance**, **Charges and Refunds**, **Products**, **Checkout Sessions**, and **Invoices**.
Select **Map products** and choose the Notice asset that earns each product’s
revenue. **Manage** opens the saved mappings. The asset’s **Stripe** row in
**Data sources** shows its collection status and links to the integration.

To list the products, Notice reads the balance, then the account, then the
products. If one read fails, the panel names it with Stripe's HTTP status and
request ID. For HTTP 403 it also names the permission the key lacks. **Accounts**
and **Accounts v2** are separate permissions in Stripe, and Notice needs
**Accounts**. Find the request ID in Stripe's request logs to see Stripe's own
reason; Notice does not show or save Stripe's error text.

Notice uses product IDs on Checkout or invoice line items, including
one-time contributions paid through Stripe Payment Links. All paid lines
must map to the same asset before Notice credits the receipt. The job
reports a count of transactions it could not assign. Refunds follow their
original receipt, including after you move or unassign a product.
The asset’s **Money** tab shows gross sales, refunds, fees, and net receipts.

The **Stripe revenue** job runs at 20 minutes past each hour and checks for
completed days. A UTC day is complete from 01:00 UTC. The first run reads up
to 35 completed days. Later runs start after the newest saved day for that
account and never go back more than 35 days. After a longer outage the older
days stay unread. Estimated revenue is a dash for a month with such a day, and
for an **Overview** range that includes one. Saved receipts retain their
original assignments. An asset with no mapped activity on
a collected day has zero mapped revenue for the day.

**Existing whole-account assignments.** Saving a product mapping switches the
account to collection by product for its next uncollected day. Previously
recorded revenue stays with its asset. While an existing installation keeps
its whole-account assignment, the job also reads the account’s subscriptions
once per UTC day using the key’s **Subscriptions: Read** permission.
The asset's **Growth** and **Money** tabs show MRR, paid-plan customer counts,
trials, past-due subscriptions and scheduled cancellations. Fixed licensed
monthly and annual prices are normalized by quantity and billing interval;
active and past-due subscriptions count, trials and canceled/unpaid/paused plans
do not. MRR is a recurring run rate before payment fees, separate from cash
receipts. Annual cash payments are not annual MRR.

Discounts, metered or tiered pricing, quantity transforms, inclusive or unspecified tax behavior, manual tax rates,
other currencies, fractional unit prices, daily/weekly billing and truncated
item lists are unmeasured. If any included subscription is unmeasured, MRR,
paid-plan customer counts and growth comparisons are unavailable; status counts
remain visible. These definitions do not replicate configurable Stripe Dashboard
analytics. Customer IDs are retained for comparisons on the server; browser
payloads contain only aggregates. Names, emails, payment details and subscription
metadata are not saved. The subscription report uses the legacy assignment’s `Stripe-Account` header and a pinned API version.

The 7-, 28- and 90-day comparisons require snapshots at both boundaries (the
opening observation may be at most one day earlier). They show new and lost
paid-plan customers, MRR additions/losses, expansion, contraction and net change.
Opening customer churn is the number of opening paid-plan customers absent at
the closing observation divided by the opening count. It is unavailable for a
zero opening count. These are endpoint comparisons: a customer who cancels and
reactivates between snapshots is not counted as lost. No historical MRR is
inferred from cash transactions; history starts at the first successful read.
Reports older than 36 hours are marked overdue. Missing reports remain explicit.

A subscription read failure preserves successful cash collection, records its
own integration-health failure, and retries on the next scheduled run. An old
restricted key may need **Subscriptions: Read** added. Cash composition excludes
payouts, disputes, transfers and separately charged account fees; the figures
are payment receipts, not recognized revenue, a bank balance or total profit.

**What it does not do.** With no key connected the job records
`stripe_not_connected` and asks nothing. A key Stripe refuses (HTTP 401 or 403)
stops the run, saves nothing and marks the credential failed. An account whose
balance holds more than one currency is not collected. The run's log line
counts assets and names failures by code; it carries no amount and no key.

## PostHog

*Product analytics archive. Collector: `workers/ingest/src/posthog-dumps.ts`.
Archive contract: `packages/contract/src/posthog.ts`.*

Search data shows who arrives. PostHog data shows what they do once they are
on the page: which steps of a journey they finish, which errors they hit, where they
rage-click, and how fast the page is on their own device.

**What runs, and when.** A daily run at **12:30 UTC** (`30 12 * * *`). It
starts after the 12:15 Google/Bing archives and before the 13:10 local summary
rebuild. For each launched asset that has both a key and a saved region and
project, the run reads the project's timezone. It then runs seven queries, one at
a time, each ending on the last complete day in that timezone:

| Family (report) | Window | One row is | Bound |
|---|---|---|---|
| `web-daily` | trailing 28 days | one day: pageviews, unique people that day, sessions | 28 rows |
| `events` | trailing 14 days | one event name: count, unique people, first and last day seen | top 500 by count |
| `exceptions` | trailing 14 days | one error type + message (first 200 characters): count, people, sessions, most in one session, whether any stack frame names a source file, top page, top browser | top 100 by count |
| `rageclicks` | trailing 14 days | one page + element (tag, text, name-or-id attribute): clicks, people, desktop/mobile/tablet clicks, people who viewed that page | top 100 by people |
| `web-vitals` | trailing 14 days | one page × device × OS: 75th-percentile LCP, INP, CLS, FCP and the measurement count | top 20 pages by measurements, all their segments, at most 300 rows |
| `inp-targets` | trailing 14 days | one page × device × OS × the element behind each page view's slowest interaction (its CSS selector, first 200 characters) × pointer or keyboard: page views, 75th-percentile INP and its three parts (input delay, processing, presentation delay) | the same top 20 pages, at most 300 rows by page views |
| `funnels` | trailing 7 days | one step of a declared funnel: people who reached it in order within the window | the declared steps |

**Top lists.** `events`, `exceptions`, `rageclicks` and `inp-targets` are ranked
top lists, not full inventories. A product with more than 500 event names has
its 500 most frequent ones in `events`, and the rarest names are in no archive.
Reaching the bound is therefore a healthy collection: the archive is marked
`truncated` and no alert is raised. `web-vitals` at its 300 rows is reported as
incomplete, because segments of its top pages are missing.

**Window grain, not day grain.** Unique people and percentiles cannot be
added across days, so a 14-day total built from daily rows would be wrong. So `events`, `exceptions`, `rageclicks`, `web-vitals`,
`inp-targets` and `funnels` are one row per item over the whole window. Only `web-daily` has one
row per day, and its `people` is unique within that day. The archive body records
its own window (`window.start`/`window.end`, inclusive, in the project's
timezone), so a reader never has to assume one.

**Where it is stored.** Each family is saved as one R2 object per asset and window
end, through the ordinary signal-dump path. Every attempt adds one report run
(`noticeos.archive_runs`: `integration = 'posthog'`, `report` = family,
`report_date` = window end). The object is the
standard envelope with one page. That page's `response` is the contract body,
checked against its zod schema before anything is stored. The body's own
`collectedAt` is left out of the content hash, so re-reading a settled window
is recorded as `unchanged`.

**Read-only, bounded, budget-aware.** The collector calls exactly two
endpoints:

- `GET /api/projects/{id}/` reads the project's timezone.
- `POST /api/projects/{id}/query/` sends one `HogQLQuery`.

Both use `Authorization: Bearer <key>`. Every query:

- aggregates inside PostHog;
- filters event names and `timestamp` in `PREWHERE`, before reading event properties; property filters remain in `WHERE`;
- ends in an explicit `LIMIT` of the bound plus one (the extra row is how
  truncation is detected; it is then dropped and the archive marked
  `truncated`);
- never uses `OFFSET`, which PostHog rejects for personal keys.

PostHog allows 3 concurrent queries per project and an hourly bytes-read
budget. Families therefore run one after another, and
`X-PostHog-Query-Budget-Remaining-Bytes` is read on every response. A **429 stops
the whole run.** The rejected family gets an error row:
`posthog_query_budget_exceeded` for the budget, `posthog_rate_limit` for the
request rate. Every family not yet requested is listed as skipped on the completion
line, with no request made and no row written.

The provider's `Retry-After` is stored per region and project in
`integration_leases`. It accepts a seconds value or an HTTP date; an absent or
invalid delay waits one hour. A successful response with no remaining query
budget also starts a wait. Daily and on-demand collection send no request for
that project during the wait, including its timezone read, even after a restart
or a change of API key. Skipped results and the completion log include
`nextAttemptAt`. On-demand requests during that wait return
`429 posthog_query_cooldown` and `Retry-After`, rather than reporting a
successful collection of zero reports. No failure row is created for a request that was skipped. A
stored wait on one project does not block another project on a later run.

The [PostHog query API](https://posthog.com/docs/api/queries#hourly-read-budget)
meters bytes read as well as request count. Early filtering reduces reads
without changing report windows, aggregations, event capture or the selected
plan. It does not establish that every report fits the remaining provider
budget.

**One run per asset at a time.** Every run takes the asset's lease before its
first PostHog request: the daily run, the runner's `runScheduled` and
`signals:collect` alike. The lease is one `integration_leases` row,
`provider = 'posthog:<asset>'`, so no migration is involved. It is released
when the run ends, however it ends. A run that crashed leaves it in place for at
most `POSTHOG_LEASE_MS` (30 minutes), more than four times the longest possible
run. A run that finds the asset's lease taken sends PostHog no request for it.
On demand that returns `409 collection_in_flight`, with when the other run
started and when the lease expires. The daily run skips that asset with the
reason `in-flight` and continues with the others.

**Skipped, with the reason recorded.** In each of these cases there is no call and
no row:

- no key and no project;
- a project saved but no key (`no-key`);
- a key but no saved region or project (`mapping-missing`);
- a saved region or project that is not valid (`mapping-invalid`);
- no funnels declared (only the funnels family is skipped);
- another run already collecting that asset (`in-flight`, above).

**Failures.** Each failure's code shows what to fix:

- A key PostHog rejects (401 or 403) is `posthog_access_denied`. It is written
  for every family that was due and never crashes the run.
- A project that is not in that region is `posthog_mapping_project_not_found`.
- A response whose columns or values do not match the query is
  `posthog_invalid_response`.
- A response this machine could not save (a Postgres or R2 failure while archiving
  it) is `local_store_failed`, on every archive collection, not just PostHog. The Integrations page shows it as Notice's fault, not the
  provider's. PostHog's key status does not count it, and the daily run never requests
  it again: the provider already responded.

**An offline night.** When a PostHog call gets no response, the collector
first checks Notice's egress gate. When this machine is the one offline, no
row is written for the window and it is listed on the one `os-egress-down`
alert instead. A window end listed on that alert, or whose latest attempt
failed at the network (`posthog_request_failed`, `posthog_timeout`), is
requested again by the next daily run: up to six a run per asset, oldest first.
A rejected key (401/403) is not retried daily. Details:
[workers/ingest/README.md](../workers/ingest/README.md).

**A temporary error from PostHog.** A window for which PostHog returned
a 5xx, a malformed response or a 429 is requested once more by the next daily
run, within the same six and order. The same kind of response twice for one
window is treated as final and stays on the Integrations page. A 429 still
stops the whole run. The windows it did not request, on this asset and every
asset after it, are requested by the next run too: the 429's own row records
the stopped run, so no other record is written.

**Configuration: everything the operator sets, and where.**

| Setting | Where | Notes |
|---|---|---|
| Key (`POSTHOG_API_KEY`: one personal API key for the account) | `/integrations`, the connect panel | Create the key under PostHog → account settings → Personal API keys, with read access to Project, Insight and Query. Connect sends it to the US and EU clouds at once and saves it only where it is accepted; that cloud is the region. An install that connected a key per asset before (`POSTHOG_KEYS`: asset → key) keeps collecting with it — an asset with its own key uses it, every other asset the account key; the Tower no longer has a field for a per-asset key. The env bindings of the same names are the legacy fallback. |
| `host` (`us` or `eu`) and `projectId` (digits) | Discovered: the connect panel lists the region's projects, matched to assets by the domain each project records (its app URLs, then its recording domains, then a name that is a domain), and Start saves them on the asset's Data sources entry | Editable in **Integrations** → **Manage** → **Product mappings**. The collector requires a region and project. |
| `funnels` (list of `{ id, name, steps: [{ event, path? }] }`, 2–10 steps each, at most 10 funnels) | Imported on first collection. The asset's **Funnels** section in PostHog's **Product mappings** adds or removes them. Changing projects replaces the funnel selection with the new project’s saved funnels. | A saved funnel is imported only when the archive counts it as PostHog does: people, through named events in order, each optionally on one exact `$pathname`, with at least 7 days to finish. The **Funnels** section lists every other saved funnel under **Not picked up from PostHog** with the setting that differs, such as a filter on every step, an exclusion, another step order, a shorter time limit, a breakdown or a sample (`workers/ingest/src/posthog-saved-funnels.ts`). Imported funnels also pass `posthogFunnelsRefusal`, the same rule the store save runs. |

**When the panel calls PostHog.** Only after Connect is pressed (two
`GET /api/projects/` reads, one per region, at once) and when the panel lists
or refreshes its project list (the project list, then each project's details and saved
insights, at most 20 projects). Every read is bounded at 10 seconds; a rejection
in both regions shows "PostHog rejected this key", anything else "No response
from PostHog", with Try again (`workers/ingest/src/posthog-account.ts`).

**Connection test.** The Test button reads each mapped asset's project settings
once (the account key's project list when no asset is mapped yet). No query
runs, so none of the hourly budget is spent.

**Running it on demand.**

```sh
pnpm os:collect -- --asset example.com --families 'posthog-*' [--start 2026-09-08 --end 2026-09-22]
```

`pnpm os:collect` runs `pnpm signals:collect` inside the app container, where
the ingest's door is; in a checkout that runs Notice without Docker, run
`pnpm signals:collect` with the same arguments.

Quote `posthog-*` in zsh, or write `posthog`. With `--start`/`--end`, every
family uses that one inclusive window (at most 28 days), so a past manual
reading can be reproduced. A run with a fixed window shares its `report_date`
with the daily run that ends on the same day. Read `window` from the body.
Without a fixed window, the run also requests the earlier windows still due
for the asset, as the daily run does. The body lists them in `retried` and
counts the ones left for the next run in `retryNotAsked`.

**Event notes.**

- First-party events reach PostHog by name only. A missing property is a
  privacy choice, not missing data.
- Events behind consent arrive only after consent, so they are a floor.
- Events whose `$lib` is the asset's own worker (e.g. `example-worker`) are server-side and use different ids.
- Public browser sampling is carried by each event's `sample_weight`, an
  integer inverse inclusion probability from 1 to 999999. Missing, zero,
  negative, fractional, nonnumeric or larger values count as 1. The additive
  estimates sum this weight: `estimatedPageviews`, `estimatedCount` and the
  rage-click `estimated*Clicks` fields. Original counts stay observed, and
  `sampledEvents` records how many rows carried a valid weight above 1.
  Old archives have no estimate fields and continue to show observed counts.
- Daily `estimatedSessions` deduplicates nonempty session IDs within each day
  and includes sessions with a page view. Its weight is the minimum valid
  page-view weight in that session: a fully collected page view gives the
  session weight 1; otherwise the sampled session contributes its inverse inclusion
  probability once. This requires a stable browser sampling draw and session
  ID, with a common inclusion probability within a sampled session. It is an
  estimate, not an exact visitor count. Missing session IDs stay uncounted.
- The Product daily strip and PostHog traffic summary use the additive daily
  estimates and show “Estimated” when the displayed data includes sampled
  page views. People remain observed; person IDs can merge multiple browsers
  and fully collected signed-in events, so event weights alone cannot recover
  unique-person inclusion probabilities. Funnel steps, rates and web-vitals percentiles remain unscaled. A
  `sampledEvents` count on funnel rows records sampling across the selected
  funnel event set. If any selected event is sampled, observed step counts
  remain available, while conversion, largest-drop findings and prior-window
  comparisons are unavailable; fully collected funnels also exclude a sampled
  prior window from comparison. A sampled public step followed by
  a fully collected signed-in step does not establish a weighted conversion.
  Sampling changes can therefore affect observed people and funnel comparisons.
- `people` is `uniq(person_id)`, PostHog's approximate count of observed unique people. A manual
  reading that counts `distinct_id` instead differs slightly wherever PostHog
  has merged a person across ids.
- Web-vitals percentiles use `quantileExact`, so a re-run gives the same
  result. PostHog's own dashboards use an approximate percentile.
- `inp-targets` reads the attribution PostHog's browser library keeps for INP
  by default (`$web_vitals_INP_event.attribution`: `interactionTarget`,
  `interactionType`, `inputDelay`, `processingDuration`, `presentationDelay`).
  An event from a library version that kept none has an empty element and
  empty parts: unknown, not a fast interaction.

**Checklist, filled.**

- Purpose: product behaviour.
- Consuming stages: Sense and Decide.
- Auth: one read-only personal API key for the account in the credential
  store (doc 06); an older per-asset key map still collects.
- Cost: none per query. The only limit is PostHog's hourly budget.
- Quota and distortions: above, plus adblock undercount and consent floors.
- Degradation: keep the last archive, mark the source degraded, record the
  rejected family, and never fill a missing row with zero.
- Tower: collector-backed. The Data sources tab shows working or degraded from real
  runs.

## Weekly DataForSEO search-intelligence archive

`workers/ingest/src/dataforseo-dumps.ts` runs Mondays at 12:45 UTC for each
non-OS asset whose lifecycle is neither `pre-launch` nor `retired`. The
canonical domain comes from Postgres. Each report family is stored on its own, so
one that fails does not discard the others. The families are weekly unless the
list says otherwise, and the tracked panel runs only where an operator has chosen
head terms:

- `ranked-keywords`: up to the top 1,000 current Google results in the asset's saved market
  (United States · English by default), ordered by
  estimated search volume, with rank, URL, demand, CPC, difficulty, intent,
  SERP features, estimated visits/cost, rank-change fields, and AIO references;
- `backlinks-summary` and `backlinks-new-lost`: current authority/link stock
  plus DataForSEO's weekly-grouped 90-day movement series;
- `llm-mentions-google` and `llm-mentions-chatgpt`, every 28 days: platform totals
  and the leading source domains from the current target-metrics endpoint;
- `keyword-ideas` and `serp-competitors`, every 28 days: searches related to the
  tracked head terms, and the sites that rank for the same searches as the asset
  ([doc 08](08-seo-geo-signals.md)). An asset without head terms gets no
  `keyword-ideas` report;
- `competitor-terms` and `competitor-questions`, every 28 days at most: searches
  that one of the three closest competitors ranks for and the asset does not, and
  questions where an AI answer names the closest competitor and not the asset. An
  asset without a competitor report from an earlier day is skipped without an
  error ([how they work and what they cost](08-seo-geo-signals.md#paid-reports-about-competitors));
- `ai-mode`, only where the settings name it: one Google AI Mode answer for each
  tracked head term, on one device, with the pages it links to. It runs after the
  tracked panels of every asset ([how it works and what it
  costs](08-seo-geo-signals.md#google-ai-mode-report));
- `serp-panel` ([doc 08 §S1b](08-seo-geo-signals.md)): one result page in the asset's saved market
  (United States · English by default) per tracked head term **per device**, with the asynchronous AI Overview
  requested, read to depth 20. The panel comes from
  [`config/serp-panel.json`](../config/serp-panel.json) — the one place a
  tracked-query list is written down, capped at 31 per asset. Each request names
  the check that restores replaced organic results
  (`resolve_poisoned_results: true`). An asset with **no panel is
  skipped without an error**: no call,
  no manifest row, no attempt, because absence of config is not a failed
  collection. One request asks for one search and the
  device is a property of the search, so a panel is (terms × devices) searches stored
  in **one** archive under **one** manifest row — which is why the second device
  needs no migration, no second family and no second review task: `device` is
  stored in the archived request body and comes out as a CSV column. A term the
  provider accepts but returns no result for is archived with the others instead
  of the run being discarded, and a panel whose every term failed is an error, not an
  empty success. Every panel run is flagged truncated, because each result page
  continues past depth 20; the flag stays on the run as a fact and the
  collection counts as complete. A search that runs out of time at DataForSEO is
  asked again up to twice. A panel that still has unanswered terms is recorded as
  an incomplete report, and `get_panel` names those searches
  ([doc 20](20-signal-panels.md)).

Responses use the same immutable gzip-JSON R2 envelope and append-only Postgres
manifest as the daily provider archive. Every provider response retains its
exact cost. The manifest also indexes that compact cost so
the scheduler can stop before a call could cross the existing $25/month data
cap; a conservative $0.25 reserve is required before every report. A tracked
panel, the terms competitors rank for and the AI Mode report need room for all of
their searches at the planned price instead. Missing
credentials, budget exhaustion, provider errors, and partial runs are shown
explicitly as red/degraded in the same asset integration icon. A tracked panel
costs at most $0.0024 per term and device ($0.10 a week for a 20-term panel;
[how the price is made up](08-seo-geo-signals.md#cost-envelope)). A
malformed panel fails that one asset with `config_invalid` while every other
asset still collects.

The cron only starts a check; it does not mean the same snapshot is bought
again. Every family declares its `cadenceDays`, 7 or 28, in the collector's
machine-readable report registry, exported as
`DATAFORSEO_REPORT_CADENCE_DAYS`. An automated cron or startup catch-up checks
the newest `success`/`unchanged` manifest for each asset and family, skips it
until that cadence is due, logs the skipped family with its next due date, and
writes no placeholder attempt. Thus a later successful sweep satisfies a missed
Monday job even when the runner's job record shows that original invocation
failed. A collection that runs late, after an outage or a restart, files its
reports under the day it was due, so the next Monday is collected as scheduled.
Once a week has passed since that day, it counts as the new week's collection
and the next Monday does not buy it again. A collection that a person starts is
filed under the day they started it, and a Monday less than seven days later
skips what it collected. A failed family remains due. The explicitly scoped operator command is
the deliberate exception: it may force only the named asset/families for a
new baseline or repair, while the collection lock still prevents concurrent
rebuying. It cannot force `competitor-terms` or `competitor-questions`: each is
bought at most once every 28 days for each product, whoever asks.

The weekly collection hands the searches of the search panels in to DataForSEO's
queue, which is cheaper than asking for them live, and fetches the answers when they
are ready: after five minutes on average and 45 at most. Until then the asset shows
last week's results. A search that has no answer three hours after it was handed in is
left out, and the report is recorded as incomplete. When DataForSEO has the answer but
refuses to give it, the daily recovery asks again each day, and on the last day of the
week the panel is stored without it. When DataForSEO gave no answer at all by then, no
panel is stored, and the recovery goes on for up to a week more or until a newer panel is
stored. When the reply to a hand-in is lost,
the collection looks the search up in DataForSEO's list of finished searches before it
sends it again. A person who collects a panel by hand gets it live, at up to $0.008 a
search ([how the queue is used](../workers/ingest/README.md#the-panel-through-dataforseos-queue)).

On a customer server one run of the collection may take 15 minutes, and a live
search can take a minute or more. A run therefore starts no search in its
last five and a half minutes, keeps each paid answer, and leaves the rest to the
next part, which starts after the other jobs that are due. Parts follow each
other until every asset is done, also after a restart: a search that was paid for
is read from its saved answer, and a live request whose price DataForSEO never
confirmed is not sent again that week, also not by the **Missed search reports**
job after an outage. A panel with such a search is archived with the answers it has and
recorded as an incomplete report; a report that is a single request is missing
until the next Monday. A part ends early when the server has no
connection, or after three requests without a usable answer; the next part then
waits 1, 2, 4, 8 and at most 15 minutes. After every three failed parts the next
one starts at the next report, so a site whose searches keep failing is tried
again after the other sites. A part also ends after its current search when
something a person asked for is waiting, such as past days or a briefing; the
collection goes on when that has run. While the job is paused nothing is bought,
and the collection goes on once the job is on again. A second collection starts only when
the one before it has ended.

Every part files its reports under the day the collection was due, and
**Workflows** shows each part with the number of reports **Still to collect**. The
last part also counts the reports that earlier parts recorded as failed.
Twenty-three hours after the due time the collection ends: each report still missing is
recorded as failed, with the interruption as its reason. A search panel or a list of
competitor terms that is half bought by then is recorded so too when a daily recovery
follows, which finishes it. Without one, it is stored with the answers that it has. If
the app is down at that time, its next start records them. A run that an app version
without parts left unfinished is not continued.

On a standalone installation the collection is one run. If the app stops or
crashes during it, the next start runs it again. On the same day (UTC) that run
collects the reports that are still missing and reads the result pages already
paid for from their saved answers or from DataForSEO's queue; only the request the
stop cut off is sent again. On a later day it buys nothing, and records each missing report as failed,
with the interruption as its reason. A report whose paid answer the collector
could not use is not bought again that day. A collection that bought nothing
before the stop is collected on the later day, also when a person collected one
site by hand in between.

On a customer server, a report that was paid for on an earlier day and never
archived is archived from its saved answers, at no cost. Answers that still wait in
DataForSEO's queue are fetched first: for up to 30 days when the failure to store the
report is on record, and else for seven days after the purchase. The daily recovery does
this, and so does the weekly collection when it starts. Until it has worked, no
scheduled collection buys the report again before its next regular date, and a run
that leaves it out for this reason is marked as failed.

When the saved answers cannot be read, because the storage or the database fails, nothing
is recorded as lost. The weekly collection then leaves a report out only when the purchase
records show a payment for it under an earlier day, or cannot be read either. It counts
that report as **Still to collect**, and a later part looks again.

Each saved answer names all searches of its report, so a search term or a competitor that
changed since makes no difference to the searches that were paid for. An answer that an
earlier version saved does not name them, and the current settings then decide which
searches belong to the report. A site that has no tracked search term left has no search
panel, and none is archived for it.

What this section says about an unfinished search panel also holds for the Google AI Mode
report, which asks for the same search terms. That report also lists its searches without
an answer, and shows each of them as **Unknown**.

The report is archived without these searches, and recorded as incomplete:

- a search whose paid answer was lost or cannot be used
- a search of a tracked term that a later collection of the same day added, when it was
  sent and no answer was saved for it
- a search that DataForSEO refused as invalid
- in a search panel, a search for which DataForSEO named an error of its own servers

Any other search without an answer is not known to be paid for. The report is archived
without it only when the current settings ask for no such search: its term has ended or
was taken off the list, and no term was added since. Otherwise the report is bought
again, unless the daily recovery finishes it as described below. It is also bought again
when no usable answer was saved for it. A list of competitor terms or AI questions that
was paid for in full is not bought again before its 28 days are over.

When a search panel or a list of competitor terms is stopped halfway, the daily recovery
finishes it: it reads the saved answers and buys only the missing searches. It does this
whether the weekly collection, a collection that a person started or an earlier recovery
was stopped. An outage, the end of a collection's time, the monthly cap, a missing,
refused or replaced login, the account's credit or rate limit, an error of DataForSEO's
own servers, or no answer from DataForSEO can stop a report. The recovery tries again
each day for a week from the day the report was due. It works on the reports of one
day at a time and takes the oldest day first, also before reports of a later day that an
outage left owed. When two collections of one report were stopped after something was
paid for, it finishes only the newer one, also when an outage stopped one of them. It
goes by the current search terms: it also buys one that was added since, leaves out one
that was removed, and buys none that has ended. When the **Bet** of a term was changed
since, it neither uses the answers saved for that term nor buys them again, and records
the report as incomplete. A report for which DataForSEO answered no search waits for its
next collection, unless an outage left it owed.

When a report could not be stored, a customer server archives it as described above. On a
standalone installation the daily recovery stores a search panel, a Google AI Mode report
or a list of competitor terms from the answers that were saved. It keeps to the searches
that the report was begun with, also when an earlier recovery of it was stopped, and
records the report as incomplete when an answer is missing. It sends no search again
that is on record as paid for. One that got no answer is sent again, and DataForSEO may
then bill it twice. It buys only the searches of the report that were not sent before, or that the
monthly cap, the credit, the login or a lost connection stopped. It asks for those live, at up to
$0.008 a search, because the weekly collection cannot start while it runs. A search term that was
added since waits for the next weekly collection, and one that was removed since is left
out. The recovery tries for up to two weeks.

A report can hold 32 MiB. When its saved answers are larger together, a customer server
records that date once as failed, with the code `dataforseo_checkpoint_incomplete`, and
does not try it again. The next weekly collection buys the report as usual.

A report that the recovery still has to finish waits for the next one when its purchase
records, its saved answers or the competitor report that it started from cannot be read.
A search panel also waits when the site tracks more than 31 search terms by then. The
recovery buys nothing for a report that waits, and is marked as failed. The log then has
one of two entries:

- `dataforseo_stopped_report_waits` when the recovery finds the cause before it starts on
  the report: the purchase records, the list of saved answers or the competitor report
  cannot be read, or the site tracks too many terms.
- `dataforseo_saved_answers_unread` when it finds the cause while it goes through the
  saved answers, for example because one of them cannot be opened.

On a standalone installation, the entry names the site, the report and an error code. On a
customer server, it gives only the error code, because the log there holds no site names.
With the code `config_invalid`, look for the site that tracks more than 31 terms: the
**Tracked search terms** card on each site's **Settings** tab shows the number.

The recovery goes on with the search panel once the site tracks 31 terms or fewer.

All of this needs a daily recovery that runs. A standalone installation runs it with the
job **Traffic and search archives**, and not while that job or **Search rankings and
backlinks** is paused. On a customer server it is the job **Missed search reports**,
which needs its own approval and does not run while it is paused.

On the last day of that week, the recovery stores the report with the answers that it has,
also when the monthly cap, a refused login, the credit or the rate limit still stops it.
When DataForSEO's own servers still fail that day, a standalone installation stores a
search panel after the first search without an answer, and a customer server after three.
A failure that DataForSEO names on one search does not stop the others.

When no recovery finished the report on that last day, the next one in the week after it
still does, unless a newer report of the same kind was stored before. By default the
first of them runs on a Monday, before the weekly collection. It buys the missing
searches of a list, but none of an old search panel, because the weekly collection buys
the whole panel for the new week. A recovery on a customer server that was due on the
last day and goes on after midnight (UTC) still buys the missing searches of a panel.

A search panel is stored as an incomplete report earlier when DataForSEO fails on some
of its searches, and on a customer server also when some get no answer because of a
server error or a time-out.

A list of competitor terms asks for up to three competitors, one search for each. When
one search fails, the collector still asks for the others. The list then shows as
failed, and the daily recovery asks for each missing competitor once a day. Until the
recovery has finished the list, no collection of the next two weeks buys it, also one that
a person starts. Without a recovery, the list is stored at once with the competitors that
it has. It stays failed when it has none, when the DataForSEO login was replaced during
the collection, or when an outage stopped it on a standalone installation. The next
collection of a later day then buys the whole list again. The same happens when the
recovery is paused before it has finished a list.

The cap, the login, the credit or the rate limit can also stop a search. Once a panel or
a list has an answer, such a stop ends the run, and the daily recovery buys the rest.
While a list has no answer yet, the collector goes on with the next search. A panel does
so only when DataForSEO names the reason on that one search, or, on a customer server,
for the rate limit.

DataForSEO may charge for a search that it does not answer, on each day that it is asked.
A customer server never sends a search again when DataForSEO did not confirm its price,
for example after a time-out, so there the list is stored without that competitor. A
search that failed with a server error and a confirmed price is asked again once a day
there too, until the last day of that week. A competitor that DataForSEO refuses as
invalid, or whose answer cannot be used, is not asked for again. Neither is such a search
of a search panel on a later day.

When DataForSEO answered no search of a list, the list stays failed and the next weekly
collection starts it again, also when DataForSEO charged for the searches. When no
recovery finishes a list within two weeks, for example because it has no connection or no
login, the list is not stored, and the next collection buys the searches already paid for
again. The weekly collection buys a new search panel after one week.

When a paid answer cannot be saved, the collector goes on and stores the report from
the answers it holds. For a search panel or a list of competitor terms it also tries
to save the answer once more at the end, unless another run has saved one by then.
After three such answers it buys no more searches for that report. When neither an
answer nor the report could be stored, the daily recovery does not buy that search again.
When other answers were saved, it stores a search panel or a list of competitor terms with
them: a standalone installation also on the same day, a customer server from the next day
on.

When the app's own storage cannot be read, the collector cannot tell what was paid
for, so it buys nothing for that report, and a scheduled run is marked as failed.
The next part of a weekly collection tries the report again, and so does the next
daily recovery for a report that it still has to finish. Any other run records the
report as failed: with the code `local_store_failed`, or with the code of the login
or the monthly cap when that stopped it. When a person collects the list by its
name, the answer says that it failed and nothing is recorded. A report that was
owed stays owed.

A list of competitor terms or AI questions that failed in the last 28 days may
have been paid for then. While the storage cannot be read, a request to
`/api/signal-collect` that names the list is answered with
`503 saved_report_unreadable`. A request that names no report collects the others
and counts the list as failed in its answer, with the code `local_store_failed`.

When DataForSEO completes a request and the collector cannot use the answer, the
report is recorded as failed and the paid answer is kept in object storage, under
`workspaces/<workspace id>/checkpoints/dataforseo-refused/<site>/<report date>/<report>.json`.
For ranked keywords the recorded error also names the number of rows and the two
counts that DataForSEO gave. No collection reads a kept answer.

The analyzer reads locally retained weekly snapshots. Current executive facts
use the newest snapshot; ranking-movement findings compare the newest two;
backlink momentum uses the stored 90-day provider series. When a genuinely due
response matches its prior archive, the collector appends an `unchanged` row
recording that the provider was queried, and reuses the prior R2 object. Cadence skips
keep the earlier manifest current and write no synthetic row. Analysis therefore
never pays to retrieve historical DataForSEO data again.
Provider search volume, difficulty, estimated traffic/cost, and AI search
volume remain modelled prioritization inputs—not causal ROI, sessions, or
unique people.

The compact asset read model publishes up to 16 useful query rows from the
latest ranked-keyword archive, including current organic position, demand,
difficulty, page, AI Overview presence, and provider-returned AI-reference
position. It is available on the first snapshot. A stored previous organic
position and movement appear only for an exact normalized-query/page match in
the preceding snapshot. Where the tracked panel covers one of those queries, the
row also includes the live result page's AI Overview presence and whether it
cited this asset — three-state, matching by normalized query. The panel is
**additive**: it contributes no rows of its own, and a query it does not cover
(or one whose overview failed to load) stays **unknown**, which every rule
downstream treats exactly as it treated an untracked query before the panel
existed. The Tower merges this with Google/Bing rows by query
for display while keeping the units separate: webmaster
`impressions` are observed asset exposure; DataForSEO `search_volume` is
modelled demand in the asset's saved market (United States · English by default).

`ranked-keywords` asks for up to 1,000 rows in one call, the largest page the
provider returns. When the provider reports more rows than it returned, the
family is marked truncated in the manifest rather than implying complete
keyword coverage. A response whose row counts disagree with its own totals is
recorded as a failed run, not as a short result. DataForSEO bills each call
per task plus per returned row ([pricing](https://dataforseo.com/pricing)); the
budget gate reserves $0.25 per report family before calling (a tracked panel,
`competitor-terms` and `ai-mode`, the planned price of their searches), and each report records the exact cost it was charged.

The analysis tool keeps missing rows unknown and outputs provider dimensions and
metrics without inventing totals. Its `row_grain` column distinguishes the
search-appearance discovery totals from the filtered page rows; those two
grains must never be summed together.

This archive can support opportunity discovery, page-extension/deprecation
reviews, and feature-behavior analysis, but it is not causal evidence by itself.
Decisions still join it to deploy/change annotations, the product's nightly report,
revenue/cost rows, and (where possible) holdouts/cohorts. GSC page/query exports
can omit anonymized or low-volume rows, and GA4 Data API reports are aggregates,
not raw event/session sequences. GA4 BigQuery export remains the later option
for funnels, retention, and user/session paths.

Google's separate
[Search Generative AI report](https://support.google.com/webmasters/answer/16984139)
exposes AI Overview/AI Mode impressions in the Search Console UI, but the
[documented Search Analytics API](https://developers.google.com/webmaster-tools/v1/searchanalytics/query)
has no corresponding report type. Do not label ordinary Web Search rows as
AIO-specific. Until Google adds API access, known assistant referrals come
from GA4, broad AI visibility comes from the weekly DataForSEO Google/ChatGPT
mention snapshots, and exact query-level citation detail comes from the tracked
`serp-panel` above — for the terms on an asset's panel, and no others.
Asset-wide AIO/AI-Mode impression totals still require an operator-downloaded
Search Console generative export.

### Bing AI Performance boundary

Bing Webmaster Tools' public-preview
[AI Performance report](https://www.bing.com/webmasters/help/ai-performance-9f8e7d6c)
adds citations, cited pages, grounding queries, citation-to-page mappings,
time series, and preview intent/topic/citation-share comparisons across
Microsoft Copilot, Bing AI summaries, and participating partner surfaces. The
operator can export it as CSV/Excel from the Bing UI.

Those dimensions are absent from the documented
[`IWebmasterApi` method surface](https://learn.microsoft.com/en-us/dotnet/api/microsoft.bing.webmaster.api.interfaces.iwebmasterapi?view=bing-webmaster-dotnet).
Search Performance impressions can include a chat response, but the standard
API does not identify that subset. Notice therefore keeps AI Performance as
a separate data source that the operator imports, and does not derive AI
citations from ordinary BWT query or traffic rows.

**The import.** The parser is fixed to the formats of five real exports, not
to an assumed format: `workers/ingest/src/bing-ai-exports.ts` reads exactly
these five header rows, in this order, and rejects anything else rather than
mapping columns by position.

| Bing's export | Report | Columns | One row is |
|---|---|---|---|
| `AIPerformanceOverviewStats` | `ai-overview` | `Date`, `Citations`, `Cited Pages` | a day |
| `AISearchQueriesReport` | `ai-queries` | `Grounding Query`, `Intent`, `Topic`, `Citations`, `Citation Share` | a grounding query |
| `AIPageStatsReport` | `ai-pages` | `Page`, `Citations` | a cited page |
| `AITopicsOverallPortfolio` | `ai-topics` | `Topic`, `Volume Range`, `Queries Range`, `Sites Range` | a topic |
| `AITopicsTopOpportunityQueries` | `ai-opportunity-queries` | `Query`, `Topic`, `Citation Range` | a query Bing lists as an opportunity |

The UTF-8 BOM, quoted fields (the opportunity export leaves its header
unquoted), `M/D/YYYY 12:00:00 AM` dates, `12.34%` share strings and
digits-only counts are all part of the fixed format; a thousands separator
causes a rejection, not a conversion. The topic and opportunity exports write
a range in place of a count, such as `0-10`, `500-1K` or `50M-100M`: each end
is a whole number of at most three digits, optionally followed by `K`, `M` or
`B`. The import keeps the range as Bing wrote it and adds its low and high
numbers; a range in any other spelling causes a rejection.

**Importing the files.** On the Tower's **Integrations** page, open Bing
Webmaster Tools (**Connect** or **Manage**) and drop the downloaded CSVs on
**Drop Bing AI Performance CSVs**, or select them there; several files go at
once, and no Bing API key is needed. The Tower reads each file's site and
export date off Bing's own filename (`<site>_<Report>_<M_D_YYYY>.csv` — the
only place four of the five exports include a date at all) and sends each file
on its own to the ingest's import (`/api/integrations/bing-webmaster/ai-exports`),
so one refused file does not stop the others. Each file's row shows
**Imported**, **Already imported** or **Refused** with the import's reason, and
a table under the drop area lists the newest export date held for each report. On a hosted
installation the request needs a signed-in member of the selected workspace and
the files land in that workspace; a site of another workspace is refused as
unknown.

**The rebuild after a drop.** The files of one drop carry one batch id, and each
request says whether another file follows. After the last file, the Tower Worker
has the scheduler rebuild the panels of each asset that got at least one
**Imported** file, once per asset. A file answering **Already imported** or
**Refused** starts none. The rebuild reads the stored archives and calls no
provider.

- A standalone installation's runner runs `pnpm signals:refresh --asset <id>`
  under its **Local research summaries** job (`panel-refresh`). A hosted
  installation's scheduler runs the same job for that asset, in the workspace
  that imported the file; a batch cannot be read from another workspace.
- A rebuild waits for a run of that job that is already in progress, because
  that run may have read the archive before the import. A daily run that comes
  due during such a rebuild runs after it.
- Closing the page does not cancel an import already sent or its rebuild. When
  the last file never arrives, the rebuild starts 60 seconds after the last
  one that did.
- **Local research summaries**, under the file rows, shows each asset as
  **Waiting**, **Rebuilding**, **Rebuilt**, **Rebuild failed**, **Not rebuilt**
  (the asset is archived, or the job is paused or does not cover it) or **Not
  confirmed** (the scheduler did not answer or holds no record of the batch).
- A failed rebuild leaves the imported archive and the previous panel in place.
  The next daily run, or **Run now** on the job, includes the file.
- Requests that have not started are held in memory. A restart drops them, and
  the next daily run includes their files.

As with every panel build, an export dated before the panel's window (35 days by
default) stays archived and does not appear in the panel.

The command imports the same files from a shell and rebuilds the asset's panels
in the same run:

```
pnpm bing-ai:import ~/Downloads/example.com_AISearchQueriesReport_8_4_2026.csv
```

`scripts/bing-ai-import.mjs` reads the asset and the export date from the same
filename, POSTs the bytes to the ingest's loopback endpoint
(`POST /api/bing-ai-export`, operator-authed) and refreshes the asset's panel
dir. That endpoint is on the ingest door, port 8791, which a Compose
installation never publishes outside its app container, so on a Compose
installation's host the command stops and names the Tower page, which reaches
the ingest from inside the app and works there. Both
routes run one import, which holds the size limit and every refusal.
The archive uses the standard format — gzip JSON in private R2 with an append-only
`archive_runs` row, integration `bing-webmaster`, reports `ai-overview` /
`ai-queries` / `ai-pages` / `ai-topics` / `ai-opportunity-queries`,
`data_state='provider-snapshot'`, `report_date` = the
export date — and it holds the original file byte-identical beside the parse, so
the file can always be parsed again. Content addressing makes a re-import `unchanged`
rather than a second copy; a later export appends as the next dated snapshot.
The panel contract (grain, and what an absent family means) is
[doc 20 §The `bing-ai` family](20-signal-panels.md#the-bing-ai-family-the-one-nobody-collects).
Dashboard scraping remains outside scope.

## Central Bing Webmaster collector

`workers/ingest/src/bing-signals.ts` runs once on the existing 02:30 UTC
nightly pull tick because Microsoft updates `GetRankAndTrafficStats` daily.
`BING_WEBMASTER_API_KEY` is a user-level credential: one key lists every asset
verified under the operator's account. The Worker intersects that list with
launched, non-OS portfolio assets, then calls the traffic endpoint once for
each match.

The provider returns daily clicks and impressions without date-range request
arguments. The Worker retains the actual returned dates inside a rolling
97-day retrieval horizon and appends them through the same change-only signal
store used by Google. The Tower renders at most 90 of those dates and uses up
to seven earlier dates only as calculation context. It does not fill missing
dates or the dates after Bing's latest row: unreported provider dates are
unknown, not zero. The Tower reads Google and Bing separately, aligns them by
calendar date on one zero-based Web Search Clicks scale, colors Bing with the
provider-identity blue token, and lets either line end on its own latest date.
Both retain same-weekday-last-week references. Bing's retention reaches back
well past four weeks; a shorter series means a new asset, not a provider
limit. An asset moved to `live` with `sense_only=1` participates in the
launched-asset collectors without enabling an Act loop.

## Cloudflare D1 backups

Connect **Cloudflare** in **Integrations** with the account ID and an
[account-owned API token](https://developers.cloudflare.com/fundamentals/api/get-started/account-owned-tokens/)
restricted to that account. Give it one permission, **Account → D1 → Edit**.
It needs no DNS, Workers or other account permission.

**Edit** is the smallest permission that can export a database. Cloudflare's
[API description](https://github.com/cloudflare/api-schemas) lists the
permissions each request accepts:

| What Notice does | Request | D1 permission it accepts |
|---|---|---|
| List the databases | `GET /accounts/{account_id}/d1/database` | D1 Metadata Read, D1 Read or D1 Write |
| Start an export and ask whether it is ready | `POST /accounts/{account_id}/d1/database/{database_id}/export` | D1 Write only |
| Download the SQL file | the signed URL that the export returns | none; Notice sends no token |

The token page calls **D1 Write** [**D1 Edit**](https://developers.cloudflare.com/fundamentals/api/reference/permissions/).
The same permission also lets the token's holder change, import into or delete the
account's D1 databases. Notice sends only the requests in the table. Create the
token for Notice alone.

Connect and Check read the account's database list. A token with **D1 → Read**
passes both, and its first export then fails with **Review D1 export permission**.
The token uses the existing encrypted workspace store; it is never returned to
the browser. The account connection is separate from any Cloudflare credential
used to host Notice itself.

Choose each D1 database and its portfolio asset in the same connection panel,
then press **Back up selected**. No asset is inferred from a database name.
Token replacement preserves selections; changing accounts requires an explicit
selection for the new account. Hosted calls recheck owner membership in both
Workers; demo visitors cannot list provider databases, select targets, export,
or retrieve private SQL.

An export polls the native API with the original continuation bookmark, then
downloads SQL without sending the API token or following redirects. The current
bounds are 100 selected databases, three minutes per export and 4 GiB per SQL
artifact. SQL streams through 8 MiB multipart buffers with a SHA-256 hash into
the existing private object binding, under workspace/account/database/run IDs.
Receipts are stored in the workspace's provider-coordination row; a transaction checks
the current connection, selection and run lease before publishing completion.
An expired run cannot publish over its successor. A failure keeps the last
complete backup; successful publication retains the current and previous
complete SQL objects. Storage operations with an unknown completion outcome
are not promoted. **Export stored** shows that the bytes were stored; it does
not prove that a restore works.

Downloads accept only HTTPS Cloudflare R2 storage endpoints. Cloudflare's D1
export reference does not guarantee a download hostname; the first approved
account check must confirm that boundary. Other hosts are rejected, not followed.
On standalone installations and the local customer Compose profile, the
saved targets join the existing **04:00 UTC** backup operation. The protected
route checks the installation's bootstrap bearer before store access. In customer
mode it also checks the running backup request and the workspace's service grant.
The backup worker reads no provider token
from the encrypted store and needs no asset checkout or Wrangler login.
It verifies receipt identities, SQL bytes and hashes while streaming gzip into
`asset-databases/<asset>/<database>.sql.gz` in the dated set, in a folder named
by the asset's id. `<database>.receipt.json` beside it carries the compressed
hashes and a REST import pointer; `backup.json` records the whole selected set.
`<database>` is made from the database's saved name, or is the database's id;
[Asset database file names](operate/backups-and-restore.md#asset-database-file-names)
gives the whole rule. After a database's export completes with no name saved,
the app reads the name from Cloudflare's database list and saves it with that
database's export record. The list's requests are cancelled after five seconds.
A list that fails, is cancelled or does not hold the database leaves the name
unsaved and changes no export's result. A saved name is not read from
Cloudflare again. Changed selection, unknown inventory or any
failed target makes the set incomplete. Notice keeps the verified exports
and preserves the previous complete set. Native and legacy exporters covering the same asset
are rejected before either runs. Hosted exports remain manual.
No provider is activated by committing this adapter. A real export needs the
owner's approval for the exact account, database and verification scope:
Cloudflare's running export temporarily blocks queries and must be polled
until completion. The API download URL expires after one hour.

## Provider-reported issues and recommendations

These are not interchangeable with traffic anomalies. A provider finding must
be labeled with provider origin, retain the affected URL/site and provider
evidence, and have first-seen/last-seen lifecycle fields so a disappeared issue
auto-resolves without erasing history.

| Provider | What is actually available | Practical Notice approach |
|---|---|---|
| Bing Webmaster | [`GetCrawlIssues`](https://learn.microsoft.com/en-us/dotnet/api/microsoft.bing.webmaster.api.interfaces.iwebmasterapi.getcrawlissues?view=bing-webmaster-dotnet) returns crawl-issue records for an asset | Implemented in the daily archive. The latest snapshot can produce an executive warning with affected URLs and crawl evidence; promoting it into mutable Needs Attention lifecycle records still requires first-seen/last-seen deduplication |
| Google Search Console | No asset-wide Recommendations/Issues feed appears in the [API surface](https://developers.google.com/webmaster-tools/v1/api_reference_index). [URL Inspection](https://developers.google.com/webmaster-tools/v1/urlInspection.index/UrlInspectionResult) returns indexing/fetch/robots/canonical/mobile/rich-result state for a requested URL | Inspect a bounded, evidence-selected priority URL set; never present it as a whole-asset health scan |
| Google Analytics 4 | The [Data API](https://developers.google.com/analytics/devguides/reporting/data/v1/basics) reports metrics and the [Admin API](https://developers.google.com/analytics/devguides/config/admin/v1) manages configuration/change history; neither documents a Recommendations/Insights feed | Continue deriving anomalies centrally from finalized reporting data; do not claim GA UI recommendations through the API |

GSC URL Inspection should not be added until Notice has an explicit
priority-URL selector and quota budget. GA4 remains an evidence source for OS rules, not a
provider-advice source.

## Adding an integration (the checklist)

Purpose → consuming stage → auth + storage of creds (doc 06) → cost model +
budget line → quota/latency/distortions entry (doc 02 table) → behaviour on
failure (doc 06 table) → Tower setup-state tile → only then may hypothesis
cards cite it.

## Mercury

*Bank balances and activity. Collector: `workers/ingest/src/mercury.ts`.*

Create a **Read Only** token in Mercury’s **Settings → Tokens**, then connect
it on the **Mercury (banking)** card on `/integrations`. Notice checks account
access before storing the token encrypted. The **Test** action repeats this
read. No asset mapping is required: the connection belongs to the workspace.
[Mercury’s token guide](https://docs.mercury.com/docs/getting-started) describes
the available token permissions.

The **Bank balances and activity** job runs at 40 past each hour by default.
Its schedule can be changed or paused in the connection’s Manage panel.
The collector reads deposit accounts and transactions created in the last
35 days through Mercury’s [accounts](https://docs.mercury.com/reference/getaccounts)
and [transactions](https://docs.mercury.com/reference/listtransactions) endpoints.
It follows exclusive cursors, stops after ten pages per endpoint, and saves
nothing if a page is invalid, repeated, unavailable or beyond that bound.
A complete observation contains at most 1,000 owned deposit accounts and
10,000 transactions. Each collection re-reads the window so status changes,
including reversals, appear in the next observation.

The Money page shows the latest collected current and available balances in
USD, their collection time, and up to 25 recent transactions with explicit
statuses. Only active owned deposit accounts contribute to available cash.
External, recipient, Treasury, investment and credit accounts are excluded.
In a customer workspace the server sends balances and payments to owners and
operators, and to no viewer or connected agent.
The balances remain the latest collected values while another accounting
month is selected; transaction dates are creation dates. This view covers
recent cash activity rather than complete historical bank statements.

Bank observations are append-only for the application in `mercury_readings`.
Postgres retains 35 days and each connection's newest reading. Older rows may
leave only after their workspace's analytical export is recorded; the
maintenance role cannot delete recent, unexported or last-known readings.
This defines retention eligibility and does not start an automatic export or
removal job.

Bank observations never create revenue or cost entries, mark revenue reconciled,
or allocate payments to an
asset. A Stripe payout or internal transfer therefore cannot duplicate earned
revenue. Account and routing numbers, addresses, attachments and raw provider
responses are discarded. Failed refreshes preserve the previous observation
and its collection time; System health records the collection failure.
Disconnecting or replacing the connection hides its old observations and
invalidates an in-flight collection.

Existing installations require the operator to apply migrations
`0025_mercury_readings` and `0026_mercury_reading_retention` before collecting
bank data. These migrations are additive; they do not change ledger entries or
existing credentials.
