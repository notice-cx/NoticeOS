---
title: "Budgets and the kill switch"
description: "The one spending cap Notice enforces today, the alert thresholds to tune, and how to stop things when you need to."
---

# Budgets and the kill switch

This page lists what Notice caps, what it only reports, and what you stop by hand.

## What is enforced today

Notice enforces **one hard cap**: the monthly metered data spend.

- The setting is **Monthly data cap**, under **Settings** > **General** > **Budget**. The product default is **$25** a month.
- Before every paid DataForSEO read, the amount is reserved against the cap. If the reservation would cross the cap, the read does not happen and the job records that it paused. The cap fails closed: an unreadable cap means no spend.
- The Budget section shows a meter of this month's metered spend against the cap, and what happens when it is reached.
- Erasing a removed asset's history does not lower this month's spend. The amount stays counted without the asset's name.

On standalone installations, [Portfolio briefing](/tower/workflows#portfolio-briefing) uses the **OpenAI-compatible model** connected on **Integrations**. Refreshing the briefing can incur provider charges. Set a limit with the provider. Notice does not cap model use or measure provider bills and local computing costs. Disconnecting the model prevents new briefings.

## Other budget settings

Under **Settings** > **General** > **Budget** you also set the **operator rate**: what a minute of your time costs the ledger, in dollars per minute. The default is $2. It prices your own effort in the same currency as revenue and costs, so a change's full cost can be compared with its value.

The same section has [**Smallest finding to show**](/tower/settings#general): a product's Overview hides the findings estimated under that many dollars a month. The default is $25. It limits what the list shows and stops no spending.

Under **Settings** > **Alert rules** you tune when an anomaly is worth an alert:

| Setting | Default | What it means |
| --- | --- | --- |
| Anomaly sensitivity | 0.01 | How unlikely a reading must be, against its recent average, before it is flagged |
| Longest window | 14 days | The most days a quiet series is pooled over. Each series is tested over the fewest whole days in which a run of zeros could raise an alert, so low-volume assets do not raise false alarms; a series too quiet for this many days is not tested |

Alerts are not enforcement. They notify you; they stop nothing.

## Spending on demand

Two actions spend money outside the schedule, and both show the cost first:

- **Start collecting** on a connection's panel runs a provider's first collection now. A metered step shows its price before you confirm.
- In the terminal, `pnpm os:collect -- --asset example.com` (`noticeos collect --asset example.com` when Notice runs from Docker alone) collects one asset now and prints what it cost. `--families` narrows it to the report families named. It goes through the same cap.

## The kill switch

On a standalone installation, **stop the agent in the tool that runs it**. Notice collects reports and performs scheduled checks. It cannot stop your external agent.

Pausing a schedule stops that collection job. It leaves external agents running.

In a customer workspace, [**Pause all agent work**](/tower/agents#work-history) makes Notice refuse agents' results and proposals until you resume. The agent's program keeps running until you stop it in its own app.

::: info Planned internal agents
Live maintenance and shipping by agents running inside Notice are planned. A tested way to stop them is required before live execution.
:::

## What to stop, and where

| To stop | Do this |
| --- | --- |
| One job | **System health** > **Background operations** > the job > **Edit schedule** > **Paused** |
| One provider's spend | **Integrations** > the connection > **Disconnect**; or pause its job |
| All metered spend | Set the Monthly data cap to the amount already spent this month |
| What agents submit to a customer workspace | **Agents** > **Pause all agent work**, or **Pause work on** one product |
| One agent's access to a customer workspace | **Settings** > **Connected agents** > **Disconnect** |
| The whole installation | `pnpm os:stop` |

Stopping the installation stops collection and notifications; it does not touch your assets or any external service.

## What Notice will never do by itself {#what-noticeos-will-never-do-by-itself}

Some settings are permanently yours alone: authentication, billing, security headers, database migrations, consent surfaces, analytics pipelines, holdout assignments and the three alert thresholds. No automation inside Notice changes them, and none can ever be made eligible for automation.

Related: [Scheduled jobs](/operate/scheduled-jobs), [Settings](/tower/settings), [Tasks and agents](/concepts/tasks-and-agents). The requirements for metered inference and automated execution, including the gateway, loop detectors and velocity limits, are in [doc 06, Operations & self-observability](../06-operations.md#budget-enforcement-hard-caps-alerts-are-not-enforcement).
