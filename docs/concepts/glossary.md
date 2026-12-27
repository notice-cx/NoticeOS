---
title: "Glossary"
description: "The words you meet on Notice screens and in these docs, each in a sentence or two."
---

# Glossary

This page defines the words used on Notice screens and in these docs, so other pages do not have to define them again.

**Agent**
: An AI coding agent, such as Claude Code, connected to your installation. It reads and works the same tasks you see and reads asset reports; approving work stays with you. See [Connect an agent](/guides/connect-an-agent).

**Alert**
: A record that a number on an asset is unlikely to be normal, with the evidence attached. Every alert has a severity and a kind. See [Alerts](/concepts/alerts).

**Anomaly**
: An alert kind: a number moved in a way it should not have. Most alerts are anomalies.

**Archived asset**
: An asset taken out of collection and off the Tower's pages, with its history, settings and domain kept. Restoring it returns it to the state it had when it was archived.

**Removed asset**
: An archived asset whose settings were cleared with **Remove product…**. No list in the Tower includes it, and `list_properties` does not return it to an agent. Its stored history, files and domain are kept until **Erase history** deletes that history and those files; adding its domain again opens it at **Restore**, which starts its settings again.

**Automation enabled / Monitor only**
: The Automation setting on an asset's Settings tab. Monitor only marks the asset as observed only, with no automation on it.

**Baseline**
: The days before a change that an outcome check compares against, or the recent average an alert rule tests today's count against.

**Bet**
: An earlier name for an outcome check. You can find **Outcome checks** on a product’s **Results** tab.

**Bootstrap secret**
: One of the few secrets that start an installation, kept in its secrets file rather than entered in the product. Every other credential is connected on Integrations. See [Secrets and credentials](/operate/secrets-and-credentials).

**Change**
: An event you log on a product’s **Results** tab, such as a release, an incident or a search engine update. You can link an outcome check to a change.

**Checkout**
: A copy of a code repository on your machine, made with `git clone`. You need a checkout of Notice only to install from source or work on Notice; an asset's checkout is where people and agents work on that asset's code.

**Cohort**
: A group of comparable pages treated as one unit so a change to the group can be compared with a group like it. Notice does not assign cohorts today.

**Connect (an agent)**
: The page where you allow an AI agent to read tasks and asset reports and to work tasks in your workspaces. Your own role still limits it.

**Could not be measured**
: An outcome check verdict: the data was not enough to reach a result. It never means the change did nothing.

**Data source**
: Something Notice collects about an asset: Google Analytics, Search Console, Bing, an ad network, or the asset's own nightly report. Listed on an asset's Data sources tab.

**Error / Warning / Info**
: The three alert severities. Error means broken or missing; warning means an unlikely move; info means worth knowing, nothing to do.

**Evidence**
: The numbers behind a figure or an alert, one click away. Also what closes a task: a commit, a test run, a URL, never prose alone.

**Gate**
: A hold on a task that keeps it out of the ready list until you resolve it. Approval is a gate you open.

**Got worse**
: An outcome check verdict: the decline threshold was met. It raises a warning alert.

**Holdout**
: A slice of an asset you leave unchanged on purpose, to compare against. Which pages are held out is never changed by automation.

**Home**
: The first page: what needs your attention today, across every asset.

**Improved past the goal**
: An outcome check verdict: the improvement threshold was met. It raises an opportunity alert. Without a comparison it does not show that the change caused the improvement.

**Installation**
: One running copy of Notice, on your machine or server, with its own data and settings. Setup makes a new one; nothing is shared between two installations.

**Installation folder**
: The folder setup makes for an installation, `~/noticeos` by default. It holds the installation's settings, its secrets and its launcher.

**Integration**
: A connected provider account, managed on the Integrations page. Credentials are entered there, not in files.

**Kind**
: The second label on an alert: anomaly, opportunity or milestone.

**Launcher**
: The `noticeos` command in the installation folder, such as `~/noticeos/noticeos status`. It runs status, logs, apply, update and the rest without a checkout; from a checkout the same commands are `pnpm os:status` and so on.

**Ledger**
: The record of money: revenue and cost rows per asset per month. A row never changes; a correction is a new row that replaces it. Shown on the Money page.

**Lifecycle stage**
: An asset's stage: Onboarding before collection has recorded data, then Live. Pre-launch and Retired record explicit launch-hold and archive decisions. Active stages are computed from stored collection history.

**MCP**
: The Model Context Protocol, an open standard that lets an AI agent use a service's tools. The Tower serves Notice's tools at `/api/mcp`.

**Measurement window**
: The baseline days plus the check days of an outcome check. The surfaces it measures should stay unchanged while it is open.

**Milestone**
: An alert kind for a number reaching a set level. Always info severity, never urgent.

**Money**
: The page that shows the ledger month by month, with Net P&L. Also an asset's own Money tab.

**Month to date**
: The current month on the Money page, whose figures are not final yet.

**Net P&L**
: Revenue minus cost for an asset or the portfolio in a month. It is a monthly result, not a return on investment.

**Next up**
: The TV widget that shows how many decisions wait on you, the first of them, and what the agents hold now. On the Tasks page, the ready tasks with nothing blocking them are listed under **Agents, next up**; an agent asking for ready work gets the same list.

**Nightly report**
: The counts an asset's own servers recorded, sent to Notice once a day. An asset never queries outside analytics about itself.

**No clear result**
: An outcome check verdict: neither threshold was met, or none was set. The numbers are shown.

**Ntasks**
: The task hub that holds every project's tasks, outside the installation. The Tower's **Tasks** pages are its web app, and agents use its MCP endpoint. See [Keep tasks in Ntasks](/guides/keep-tasks-in-ntasks).

**Opportunity**
: An alert kind for good news that may deserve action.

**Outcome check**
: A comparison you register before the numbers exist: a change, a metric, a scope, a baseline, check days and thresholds. Notice reads it on the check days and closes it with a verdict. See [Attribution and measurement](/concepts/attribution-and-measurement).

**Overview**
: The first tab on an asset's page: the asset's main figures and what needs your attention. Each figure shows its recent days and opens the tab that draws it in full.

**Owner**
: The person or agent a task is assigned to. An agent claims a task before starting it.

**Portfolio**
: All the assets in one installation, taken together.

**Product Harness**
: A way to connect your goals, product data and AI agents so they can identify useful work and check a release against your target. [What is Notice?](/start/what-is-noticeos) explains which parts you control.

**Project**
: One asset's task list, with its own short prefix on every task id. Added under Settings > Task projects.

**Resolve**
: Marking an alert as fixed. The alert is settled. On an alert about a lasting change, the action reads **This was intended** and accepts the change.

**Scheduled job**
: Something Notice runs on a timer: collecting reports, running outcome checks, filing review tasks. Shown on the Workflows page and under System health.

**Scope**
: What an outcome check measures: the whole asset, one search query, or one page.

**Settled**
: An alert that does not come back: resolved, or marked read. A snoozed alert is not settled.

**Severity**
: The first label on an alert: error, warning or info.

**Asset**
: One website or software product in your Portfolio. Each Asset has a type: Website (marketing/landing), Web app (SaaS), or Mobile app. “Property” names a provider's own object, such as a Google Analytics property.

**Asset status**
: The one status label an asset shows: On track, Monitor only, At risk or Off track. Home, Portfolio, the asset's own page and the Wall all show the same label.

**Snooze**
: Hiding an alert from the open list until a date within 90 days. The same alert comes back on that date.

**Stack**
: The containers an installation runs as, under Docker Compose: the app (the Tower, the data receiver and the scheduler), Postgres for the store, and an optional backup worker. Tasks live in Ntasks, outside the stack. See [Run with Docker](/start/run-with-docker).

**Still counting**
: A day a data source has not finished reporting. Drawn hollow on charts and never tested for alerts.

**Store**
: The installation's own database, in Postgres: every report, reading, ledger row and setting. It keeps history; nothing in it is truncated.

**System**
: The row for this installation of Notice, listed beside the assets: its scheduled jobs, backups and data spend, the shared costs no asset carries (**Overhead** on the Money page) and its own task project. Every page shows it as System, whatever name the store holds for it.

**System health**
: The page that shows whether Notice itself is working: each source's collection, the scheduled jobs, expiring credentials and data spend.

**Task**
: A piece of work on the shared board, for an asset or for the System, with status, owner, priority, blockers and the evidence that closed it. Closing a task records a decision, never a business result.

**Threshold**
: The percent change, in a stated direction, that an outcome check must reach to confirm an improvement or a decline.

**Tower**
: Notice's web app: the pages with the sidebar, and the Wall. See [The Tower](/tower/).

**Tune**
: Changing one of the three alert settings from an alert, with a replay of what would have fired. A tuned alert stays open.

**Unmeasured**
: Shipped, with no value claimed, because the effect could not be told apart from noise. The normal state of most small changes.

**Verdict**
: The result an outcome check closes with: improved past the goal, got worse, no clear result, or could not be measured.

**Wall**
: The TV view: statuses and trends for every asset on one screen, meant to be read from across a room. The sidebar labels it **TV dashboard**.

**Workflow**
: A named automation with a purpose, a schedule and a run history, shown on the Workflows page. Its runs record what happened; they are not business results.

**Workspace**
: The boundary that contains a portfolio's assets, evidence, connections and work. You may belong to several without sharing data between them.

**Your decisions**
: The section at the top of the Tasks page: tasks and gates that need a decision from you and nobody else.

## Related

- [How Notice works](/concepts/how-noticeos-thinks)
- [Alerts](/concepts/alerts)
- [Attribution and measurement](/concepts/attribution-and-measurement)
- [Tasks and agents](/concepts/tasks-and-agents)
