---
title: "System health"
description: "Whether Notice itself is working: its connections, its scheduled jobs, the sources no provider account collects, expiring credentials and data spend."
---

# System health

**System health** shows the results of Notice's checks on itself. Every other page shows the numbers that arrived; this one shows whether they arrived: whether each connection is collecting, whether the scheduled jobs ran, which credentials are about to expire and how much of the month's data budget is spent. Open it when Home's **System** row is red, or when a number looks stale.

The System health page shows whether Notice is working, and if not, what broke and where.

![The System health page in the synthetic demo: a product whose nightly report is late at the top, the integrations summary, the checks of each product, and the state of the connections.](../images/tower-health.webp)

## What you see

Two tabs: **Overview** (`/health`) and **Background operations** (`/health/operations`). **Manage integrations** in the header opens Integrations.

### Overview

**System status** shows the most serious known issue and the checks that still need attention. **Needs attention** appears only when a provider on **Connections** has a problem; a problem with one product’s own report is named instead, such as **Weeknight Pantry · Nightly report is late**. A revenue source, a late visitor or search source, or a project's tasks that could not be fully read is listed here too, with a link to where it is fixed: the product's data sources, or the provider when several products share the problem. Up to three failed operations open their exact runs. **View background operations** opens the full list. If the connection report is old or unavailable, **Retry** requests a fresh one.

**System health** in the menu shows a dot while any of these is true for a product that is not archived:

- Google Analytics, Google Search Console, Bing, PostHog, Microsoft Clarity, DataForSEO, uptime monitoring, Mediavine, AdSense or Stripe is failing.
- Google Analytics, Google Search Console, Bing or PostHog is overdue, and its last daily read is more than 24 hours old.
- Mediavine, AdSense or Stripe is overdue, or a Tempo scan is failing or overdue, and a day of revenue is missing from the month Home shows, or from yesterday.
- Mediavine skipped a day of that month or yesterday, or Google Analytics or Google Search Console skipped one of the last 28 days.
- The last completed read of Ntasks could not open the product's task project, or Ntasks refused every project. On a hosted workspace, a disconnected Ntasks counts too while a product still links to a project there; remove the links under **Settings** > **Task projects** to clear it.

Any other late source, such as Microsoft Clarity, is marked under **Connections** only. Task counts from an old read keep their number and say **outdated**. A day of revenue missing from an earlier month is named on **Money** only.

**Product health** puts problems first. Each product opens its own health page. An amber dot in a column marks the check that needs attention. A late nightly report has no column, so its dot is beside the words **No report for 2 days**. The first five rows and every problem are visible immediately. Use **Show all** for the rest.

**Connections** lists the status of each provider and the time of each product's last successful check. **Review connections** jumps here from the status summary when a connection needs attention.

**How the System runs.** One diagram of Notice's own parts: the connected providers feeding the **Collectors**, the collectors filling the **Store**, the store serving the **Tower and Wall** and copied by the **Backups**, and the **Scheduled runs** driving the collectors. A failed part is outlined in red and one at risk in amber; a part that nothing measures yet is shown as idle, not as healthy. A failed backup is shown on **Backups** only. **Scheduled runs** covers every other job. When some skipped their latest run, none failed and the schedule is still running, it shows how many skipped. **Backups** shows the age of the newest completed backup (**last good copy 12d ago**, or **no good copy yet**), amber after one failed scheduled backup and red after two, dated from the first failure. A run that saved a complete backup and then failed names the step that failed.

![How the System runs: Mediavine, Google and Bing feed the collectors, the collectors fill the store, and the store serves the Tower and Wall; dashed lines mark the working connections, and the one part at risk, Scheduled runs with one skipped, is outlined in amber.](../images/health-flow.webp)

**Scheduled jobs · last 7 days.** One row per background job and one cell per day, with a count of runs, failures and missed days. A failure is the one thing coloured red; a missed day is amber. The number in a cell is that day’s runs; on red, it is the runs that failed. A hatched day is one the history no longer holds; it does not mean the job did not run. When nothing is wrong it shows **Nothing failed or missed**.

**Other sources** covers checks such as uptime, nightly reports and deploy history. Each row names the affected sources and where to fix them.

**Stalest source.** Once three days are recorded, a daily line of how old the stalest source's newest evidence was, failed attempts included, over at most 28 days. The days no snapshot was kept are counted above it. When only one source has a recorded history, its own chart below is that line, and this one is not shown.

**Freshness by source.** Every data source that holds dated evidence, with how long ago its newest evidence is from. A source that needs attention comes first, then the oldest. Once a source has three recorded days, a small daily chart shows how old its newest evidence was.

- Every chart covers the same dates as **Stalest source**. The dates end on the newest recorded day. When neither today nor yesterday has a record, they run to today, so the missing days are visible.
- Each chart has its own height scale. It runs from 0 to that source's oldest age in the period, rounded up to whole days and never less than one day. The top of the scale is printed beside each chart, so compare the printed ages, not the heights. On one shared scale, a source that is weeks behind would reduce every hourly source to a flat line.
- A day without a recorded age is a gap in the line. It is never drawn as zero, and the day before it is not carried over.
- A source with fewer than three recorded days shows how many it has, such as **2 days recorded. A chart needs 3.** Until any source has three, the section shows the current ages only.
- **Unknown** means the source has recorded days in the period but holds no dated evidence now.

Point at a chart, or focus it and use the arrow keys, to read each day's age.

**Sources by product** shows the status of each data source for each product.

**Credential expiry and data costs.** **Expiring**: how many credentials expire within 14 days. **Data spend**: the month's metered spend against the monthly data cap, with **Cap reached** when it is all spent. **Not linked to a product** is spend that names no product: one-off research, and what a product spent this month before its history was erased.

### Background operations

The jobs that keep Notice running: collection, freshness checks, the Notice report, task service checks and backups. It works like [Workflows](/tower/workflows): the summary (**No operations need attention**), **Activity** and **Schedule** tabs, the same filters, and a page per job with its stages and recent runs.

## What you can do

- Select a failed operation, a red cell in **Scheduled jobs**, or a job's name to open its run and see which stage failed.
- **Edit schedule** on a job's page changes when it runs. A collection's schedule is edited with the collection instead: the job's page offers **Edit in Integrations** for one a connection feeds, or **Edit in Settings** for one no connection feeds.
- **Open product sources** or **Open integrations** on an **Other sources** row to fix what it names.
- **Manage integrations** to reconnect a failing provider.
- **Retry** on the **Last recorded snapshot** banner to fetch the data again.

## States and labels

- **Unconfirmed** means Notice has no recent enough report from that part to confirm that it works. It is never shown as fine.
- **Last recorded snapshot**, with its age, means the page is showing an older reading because the latest could not be fetched.
- **Monitoring incomplete** on **Connections** means some connections could not be checked.
- **One connection uses a legacy credential** names a provider whose credential is still stored in the environment rather than in the product; **Manage connection** opens Integrations, and [Secrets and credentials](/operate/secrets-and-credentials#move-credentials-out-of-the-environment) moves it in.
- **Nothing to set up** means every source outside the provider connections is accounted for.
- **No scheduled jobs on this installation** and **Run history could not be read** show why the week of runs is empty.
- A dash for **Expiring** means the credential store has not returned a result.

## Related guides

- [Scheduled jobs](/operate/scheduled-jobs), every job with its default time
- [Troubleshooting](/operate/troubleshooting)
- [Connect data sources](/guides/connect-data-sources)
- [Budgets and the kill switch](/operate/budgets-and-the-kill-switch)
- How each source's health is observed, in [doc 24, Integration monitoring](../24-integration-monitoring.md)
