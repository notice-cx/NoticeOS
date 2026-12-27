---
title: "Workflows"
description: "What Notice runs on its own for your assets and your work, when each one runs next, and how its runs went."
---

# Workflows

A **workflow** has a purpose, a trigger and a history of runs. Saved analyses can run manually or weekly. Existing automatic workflows run outcome checks, update tasks, file review tasks and deliver notifications. **System health** > **Background operations** lists collection and backups.

In a customer workspace, **Workflows** opens your saved analysis workflows. Select **Workflow activity** for existing automatic workflows, or **Background operations** for collection and backups. Standalone installations open the activity list directly.

## Saved analysis workflows

- Select **Create workflow**, choose **Weekly search review** or **SEO & AI search visibility**, then select products and a manual or weekly trigger. With more than eight products, use **Find products** to narrow the list. Your selections stay in place as you search. **Review template steps** lists the steps and reports used. Weekly runs use the workspace time zone.
- **Start run** saves the template version and the evidence available for those assets. Open a run to read its steps, source dates and coverage. Follow **Check background operations** to investigate a missing report.
- Select **Assign analysis** to create a review task in a connected task project. The task and its run stay linked, and the task has the steps for [an agent that reviews the run](/guides/connect-an-agent#let-an-agent-review-a-saved-run). Record findings with citations from the run, a reason to take no action, insufficient evidence, or the reason the analysis could not complete.
- **What this run cost**, on a run, shows the costs that name it, or why no amount is known ([Money](/tower/financials#what-notice-cost-and-achieved)).
- Workspace owners and operators create, pause and run analyses, assign reviews and record results. Viewers can open saved workflows and runs.

### When a run waits

Each workspace includes a fixed amount of agent work every calendar month (UTC), and more with each product. A run takes its share when it starts and gives back what it did not use when its result is recorded. A run without a result keeps its whole share, because its cost is not known yet.

The scheduled weekly search reviews still due that month keep their share first, and the first retry of a failed run is already counted. Other runs start only from what is left. A run that does not fit is not lost:

- The list shows **Run waiting** or **Retry waiting** with the reason, and the workflow's page shows when more is included.
- Notice checks every hour and starts what fits: search reviews first, then retries, then **SEO & AI search visibility** runs, each in the order they were requested. A run that waited uses the reports of the day it starts.
- When a person requested the run, or a search review would be missed, the workflow's page asks the workspace owner whether to start it now with extra work, up to an amount. **Allow up to** that amount starts the run. **Keep waiting** leaves it waiting, and the owner is not asked about it again that month.

The answer covers that run, that amount and that month. It gives no permission to change or publish a product. This release charges nothing for extra work: Notice records the answer. A scheduled **SEO & AI search visibility** run waits without asking. Pausing a workflow cancels the scheduled run that waits.

## What you see

**The summary.** **1 of 5 workflows failed** counts the known failures and comes first, also while the scheduler is silent. With none, **Workflow status is unknown** means no state can be confirmed, with the reason under it and **Check system health**; **Status unknown for 1 of 5 workflows** counts the ones that cannot. Otherwise it reads **No workflows need attention**. The line under it counts every other state once, such as **3 succeeded · 1 paused**. A workflow whose state cannot be confirmed still shows a failure on record: **Failed for** with the names of the products it failed for, or **Last run failed** or **An earlier run failed** when the failed run names no product. The header shows which time zone every time on the page is in: **Times in** your browser's zone.

**Two tabs.** **Activity** shows the last 24 hours; **Schedule** (`/workflows/schedule`) shows the next 24.

**The list.** One row per workflow, grouped by category (**Outcomes**, **Tasks**, **Notifications** and the rest), each group heading counting its states:

| Column | What it holds |
|---|---|
| **Workflow** | its name, which opens its page |
| **State** | its latest state, such as **Succeeded**, **Failed** or **Paused**. On a customer server, where a job runs once per asset, it is **Failed** while any asset's own latest run failed, with those assets named under it, until each one's next successful run |
| **Hourly activity** | on **Activity**: the last 24 hours as one bar an hour, green when its runs succeeded, red when one failed and grey when they were skipped; a low line is an hour with no runs. Under it, how long ago the latest run started |
| **Now** to **+24h** | on **Schedule**: when it will run over the next 24 hours |
| **Next run / trigger** | when it runs next, or **On new alerts** for event-triggered delivery; its schedule or recovery cadence appears below |

A count under the list shows how many of the installed workflows are listed.

**A workflow's page.** Its name and state, then **Schedule · Local time**, **Next run** and **Category**. **Steps** draws the steps of one run, with its state, start time, how long it took and whether you started it by hand (**Manual**); **Run** selects which run is shown. **Recent runs** lists the latest 10, each opening its stages. The page opens on the run in progress, then on an asset's failure that is still open or its run that was cut off, then on the latest run.

## What you can do

- Search by name, and narrow the list by **State** (**Needs attention**, **Failed**, **Running**, **Succeeded**, **Inactive**) and by category.
- **Sort** by **Latest run**, **Needs attention**, **Next run** or **Name**; **Group** by **Category** or **None**. Every choice is in the page's address, so a link includes it.
- Select a workflow to open its page, or the age under its bar to open its latest run.
- **Run now** starts the selected workflow or background operation through its existing runner. The action shows progress and the result, then opens the new execution marked **Manual**. Paused or already running jobs cannot start, and provider limits and budgets still apply. An unavailable action shows its reason.
- **Edit schedule** on a workflow's page: turn it **Enabled** or **Paused** and pick **Every few minutes**, **Hourly**, **Daily** or **Weekly** with a time, then **Save schedule**. **Restore default** puts back the product's schedule. Pausing stops future runs and their catch-up after downtime.
- Pick a run under **Run**, or in **Recent runs**, to read what each stage did.

## States and labels

- **Succeeded**, **Failed**, **Running**, **Skipped** (it ran and had nothing to do), **Paused** (its schedule is off), **No runs** (it has never run) and **Awaiting approval**.
- **Unknown** means Notice cannot confirm the state: the scheduler has not reported recently, or the run history could not be read. It counts as needing your attention, because Notice never treats an unconfirmed state as fine.
- A banner over the list shows why a state is unconfirmed, such as **Live operation is unconfirmed. The scheduler has not reported recently.**, with **Check system health**.
- **Next run** shows **Unconfirmed** when the scheduler has not confirmed the schedule, **No upcoming run** when the workflow is paused, and **Saved change pending** when a schedule you saved has not reached the scheduler yet.
- **No workflows run here yet.** means none is installed; **No workflows match these filters.** means your filters hide them.
- **This run is no longer in the history.** means a link pointed to a run old enough to have been dropped from the page's history.

## Portfolio briefing

On a standalone installation, open **Workflows** > **Portfolio briefing** > **View latest briefing**. Reading a saved briefing makes no model request. Choose **Back to Home** to return to your decisions.

The briefing shows up to three findings, one at a time. **Next** shows the suggested action. Open **Details** to see the evidence and reasoning. Select a dot to pause on a finding.

Choose **Refresh AI insights** to request new findings using the model connected on **Integrations**. If needed, choose **Connect a model** first. A remote provider may charge for a refresh. The model can return no findings if the evidence is insufficient. A failed refresh leaves the last useful findings visible with a warning.

## Weekly search review

**Search review tasks** checks hourly for a fresh DataForSEO collection. It files one Ntasks assignment after the published panel includes that collection and skips reviews already filed for the same asset and collection date. A successful execution records the filing check. If a collected report still has no review task after 36 hours, the nightly **Search accessibility checks** job raises the alert **No review task for the … search report**. Run **Search review tasks** to file it. Open the assignment to see its report version, the reviewer’s findings and any follow-up. The workflow detail links to the [search runbook](../20-signal-panels.md#weekly-search-review-workflow), which starts with [who picks up a review](../20-signal-panels.md#who-picks-up-a-review).

## Notification delivery

**Operator notifications** runs when an error alert opens or a data source changes
to failing. The standalone runner groups events for one second and delivers up
to ten per message. Repeated failed calls during one failure episode do not send
additional notifications; a success followed by a failure starts a new episode.

The workflow shows **On new alerts**, its recovery schedule, and **Event** or
**Recovery** on runs with observed trigger context. **Manage delivery** changes
the recovery schedule or pauses all delivery, including event-triggered sends.
The schedule view shows event-triggered delivery instead of timed execution bars.

Failed sends retry from persisted deadlines, starting after 30 seconds and
backing off to 15 minutes; a provider's retry delay can extend that to an hour.
A recovery check runs at five minutes past each hour by default, and startup and
listener reconnection recover missed events. The sender suppresses conditions
that have resolved, been acknowledged, been replaced, or recovered before sending.
Pending events expire after 24 hours. Only delivered events receive a notification
receipt; events beyond the message limit remain pending.

Delivery is at least once: if Discord accepts a message and the process stops
before its receipt commits, recovery may send it again. The queue and receipts
remain scoped to one workspace. The synthetic hosted demo runs recovery checks
without sending external notifications.

## Related guides

- [Scheduled jobs](/operate/scheduled-jobs), every job with its default time and its catch-up after downtime
- [System health](/tower/health), where the background operations run
- [Attribution and measurement](/concepts/attribution-and-measurement), for what the outcome checks read
- The design in [doc 22, Workflows](../22-workflows-research-and-design.md)
