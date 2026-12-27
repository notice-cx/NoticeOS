---
title: "Scheduled jobs"
description: "What Notice collects and checks on a schedule, where you change those schedules, and what happens after downtime."
---

# Scheduled jobs

This page lists the jobs an installation runs, how to change or pause each one, and what catch-up after downtime does and does not do.

## Before you begin

- A running installation (`pnpm os:status` shows it healthy).

### What runs, and when

Times are the product defaults, in UTC. Your installation shows the saved schedule and the next run beside each job.

| Job | Default | What it does |
| --- | --- | --- |
| Portfolio briefing | Manual | Reviews saved portfolio evidence and generates guidance with the connected model when the evidence supports an insight |
| Realtime traffic | every minute; every 20 minutes on a customer server | Collects live Google Analytics activity for the Wall |
| Live traffic and counters | every 15 minutes; hourly on a customer server | Refreshes counters every 15 minutes and daily Google Analytics and Search Console metrics once per hour. |
| Ad revenue | 10, 30 and 50 minutes past each hour | Checks for a new Mediavine revenue report when one is due |
| Bank balances and activity | 40 past each hour | Records Mercury deposit balances and transactions created in the last 35 days; complete reads remain separate from revenue and costs |
| AdSense revenue | 16:35 | Reads last month's and this month's daily estimated earnings for the sites matched to assets |
| Tempo MPP sales | 22 past each hour | Reads new payments to the saved wallet and books each one once the asset confirms its sale |
| Stripe revenue | 20 past each hour | Records each completed UTC day's sales less refunds for assets mapped to Stripe products |
| Data freshness checks | every hour | Flags an asset whose report is late or whose connection stopped |
| Operator notification recovery | 5 past each hour | Retries pending notifications and recovers missed events; new conditions trigger delivery immediately |
| Nightly reports | 02:30 | Collects the daily provider reports, including Bing Webmaster |
| Notice report | 03:00 | The installation's own report about itself |
| Outcome checks | 03:30 | Reads the follow-up window of each shipped change |
| Search accessibility checks | 04:00 | Robots, sitemap, indexing and security-header checks. Reads each home page’s icons and saves an eligible `og:image` from the same site. Raises an alert when a collected search report still has no review task after 36 hours. |
| Backups | 04:00 | The nightly backup; see [Backups and restore](/operate/backups-and-restore) |
| Page speed | 04:15 | Reads each asset's Chrome UX Report page speed; runs once a Chrome UX Report key is connected |
| Clarity recordings summary | 04:30 | Summarises Microsoft Clarity data |
| Traffic and search archives | 12:15 | Archives the day's Google Analytics, Search Console and Bing reports |
| Product analytics archives | 12:30 | Archives PostHog reports |
| Search rankings and backlinks | Mondays 12:45 | The weekly DataForSEO collection. This one spends money; see [Budgets](/operate/budgets-and-the-kill-switch) |
| Local research summaries | 13:10 | Refreshes each asset's local research files and publishes the summary |
| Task board refresh | every minute | Copies the task service's current tasks into the store for the Tasks page |
| Task service health | every 15 minutes | Checks that the task service responds |
| Search review tasks | 25 past each hour | Files a review task when a new search collection arrives |
| Outcome task updates | 50 past each hour | Updates the tasks that track an outcome window |

On a customer server, a job that reads a provider runs only for a workspace that has connected that provider, and only after the server's administrator has turned the provider on. **Workflows** lists the jobs the server runs for your workspace. When a saved schedule is not one of them, the connection's **Manage** panel says **Not running on this server** under it.

### Catch-up after downtime

While the service is down, a due job is skipped and recorded. At the next start the service runs **at most one** missed run per job, and only when the missed run is recent enough:

| Jobs | Caught up when the last due run is within |
| --- | --- |
| Live traffic and counters | 1 hour |
| Data freshness checks, Operator notifications | 2 hours |
| Daily collections, archives and backups | 36 hours |
| Ad revenue | 36 hours, and only if a report is actually due |
| Search rankings and backlinks (weekly) | 8 days |

The pass runs cheapest job first, so a reboot is not a burst of provider calls. It never replays every missed run: one missed day of a 15-minute job is one refresh, not 96. A failed run still counts as a run, so catch-up never loops on a failure.

Some things are never caught up, by design: database migrations, restores, settings imports, deployments and any change to alert rules or measurement. Those are your explicit actions and stay that way.

## Change a schedule

1. Open **System health** > **Background operations** (`/health/operations`).
2. Select the job, then **Edit schedule**.
3. Change the frequency, local time or weekday, or set the job to **Paused**. The editor previews the next three runs and saves with Undo. **Restore default** removes your override.

On a server that hosts customers, an owner can also switch a whole source off for their workspace, under **Settings** > **Data collection** > [Sources](/tower/settings#data-collection).

A collection fed by a provider connection is changed with that connection: open **Integrations**, select the connection, and use its **Manage** panel. A collection no connection feeds is changed under **Settings** > **Data collection**.

The [Workflows](/tower/workflows) page (`/workflows`) lists operator automations with their history. For Operator notifications, **Manage delivery** edits the recovery schedule; **Paused** stops event-triggered delivery and recovery. Other workflow schedules are edited the same way. Saved schedules are kept across restarts and deploys. A time you save uses your browser's time zone; the product default is UTC.

::: tip Pausing fully stops a job
A paused job does not run on its schedule, is not caught up after downtime, and blocks **Run now** and **Start collecting** until you resume it.
:::

## Run one job by hand

1. Open **System health** > **Background operations**, or **Workflows** for operator automations.
2. Select the job, then **Run now**. The action is available when the installation's runner supports that job and its schedule is enabled.
3. Review the result and the selected execution. The history marks the run **Manual** and shows its stages, including why work was skipped or failed.

Manual runs use the same job as scheduled runs and do not change the next scheduled time. A job already running cannot start a second time. Provider limits, budgets and freshness checks still apply, so a job may have nothing new to collect. On standalone installations, [Portfolio briefing](/tower/workflows#portfolio-briefing) runs only on request. **View latest briefing** opens the saved results. **Refresh AI insights** requests a new briefing and may incur provider charges. Search data collection uses the configured budget.

On a hosted server, owners and operators can run every job the server schedules for their workspace, except backups. One job runs at a time in a workspace. If another is running, the page says **Starts after the jobs already running**. When the job is paused, or stops collecting a site, before that run starts, its history shows the run as **Skipped** with the reason.

Backups use the installation's existing backup worker and retention settings. A deployment without manual execution support shows a disabled action with its reason.

For scheduled and manual runs, **Execution details** shows each recorded stage's
**Inputs** and **Output**, including returned results and errors. Text is
copyable, size limits are marked, and credential fields are redacted. Older
runs show when inputs or output were not captured.

From a checkout, run a named job through the same runner:

```sh
pnpm os:run-job -- --id portfolio-brief
```

The existing cron-expression command is also available:

   ```sh
   pnpm os:run-job -- "15 12 * * *"
   ```

A connection's **Start collecting** button runs that provider's first collection at once and previews the cost of a metered step first.

## Verify

- The job's row under **Background operations** shows the saved schedule and the next run.
- The selected job's **Recent runs** lists manual executions and their results.
- `pnpm os:logs -- noticeos` shows each job firing, including what the catch-up ran after a restart.
- `pnpm os:run-job` prints the jobs it runs when you pass an expression.

## If it didn't work

- `pnpm os:run-job` rejects the expression and prints it: no job runs on it. Use one of the expressions the command prints.
- **Start collecting** is blocked on a connection panel: the job is **Paused**. Resume it under **Background operations** first.
- A provider job records **paused before the monthly data cap**: the metered spend would cross the cap. Raise it under **Settings** > **General** > **Budget**, or wait for next month. See [Troubleshooting](/operate/troubleshooting).

The runner's contract, including the port map and the exact recovery policy, is on GitHub: https://github.com/notice-cx/NoticeOS/blob/main/scripts/README.md#bounded-catch-up-after-downtime.

## Next steps

- [Backups and restore](/operate/backups-and-restore)
- [Budgets and the kill switch](/operate/budgets-and-the-kill-switch)
- [Settings](/tower/settings)
