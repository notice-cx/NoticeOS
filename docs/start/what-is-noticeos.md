---
title: "What is Notice?"
description: "How the Notice Product Harness connects your products, goals and agents on a self-hosted installation."
---

# What is Notice? {#what-is-noticeos}

Notice is a **Product Harness**. It connects your goals, product data and AI agents so you can decide what matters and check whether a change helped.

## One screen for your whole portfolio

On a self-hosted installation, connect your websites and apps to Notice. Your agents can use reports to suggest improvements. You run the agents and control what they can release through your repository and deployment service.

![The Tower's Home page on a desktop browser and on a phone, with the synthetic demo's assets.](../images/tower-devices.webp)

*Some screenshots show an earlier release under the name NoticeOS.*

It shows four things:

- **What needs attention.** Start on [Home](/tower/home) with the most urgent problem or decision.
- **What makes money.** Recorded revenue and costs are shown side by side, with their dates and coverage kept visible.
- **What is in progress.** Connect Ntasks to see what your agents are working on and what needs your approval.
- **What changed.** Register an outcome check to compare the result of a release with your target.

## The Tower and the Wall

The **Tower** is the web app you use to review your portfolio and manage your workspace. Open **Portfolio** to compare your assets or review their combined finances on **Money**. Each asset also has its own page. See [the Tower’s pages](/tower/).

The **Wall** is a Tower view built for a TV or a second screen. It fits one 1920×1080 screen with nothing to scroll. Open it at `/wall` and choose its layout in **Settings** > **TV dashboard**.

![The Wall on a TV, from the synthetic demo: the loop's five steps, the last 24 hours of problems, one row per asset, October's revenue and the live feed.](../images/wall-tv.webp)

Both show the same data. You make changes on the Tower's pages; the Wall only displays data. Terms these docs use without explaining them are defined in the [Glossary](/concepts/glossary).

## Missing data is never shown as zero

Notice never turns missing data into a zero.

When a collector fails, a provider is late, or a day is not yet final, the number stays **unknown** and the screen marks it as unknown. A chart stops at the last reported hour instead of drawing a flat line at zero. A revenue estimate is labelled an estimate until it is reconciled.

For you this means two things. A zero on a card is a real zero that a source reported. A gap on a card means the data is missing, not that the value fell. Open [System health](/tower/health) to see which collection is late and why.

## Who it is for

Notice is for people running one or more products with AI agents. Install and update the self-hosted version from a terminal. Open the app in a browser for everyday work.

**Keep your standalone installation private.** It has no user login. Anyone who can reach it can read and change its data. Use a private network, a VPN or an access proxy.

## What you get today

- A **standalone installation**, with a Postgres database for reports and settings, set up with one Docker command or from source. See [Install with Docker](/start/install-with-docker) and [Install from source](/start/install-from-source).
- An **application container** for an installation you have already prepared. See [Run with Docker](/start/run-with-docker).
- A **public demo package** with synthetic assets and ongoing simulated activity, for a read-only preview on a Linux server. See [Try the demo](/start/try-the-demo).
- Provider credentials connected **in the product** on the Integrations page, encrypted in the store. See [Secrets and credentials](/operate/secrets-and-credentials).
- A **Tasks** page backed by [Ntasks](/guides/keep-tasks-in-ntasks). On a fresh install it shows **Connect Ntasks**. Open **Settings** > **Task projects** to connect it. You can read reports before connecting.
- **Portfolio** lists each asset and its reports. **Money**, **Tasks**, **Workflows**, **Agents**, **Alerts** and **System health** cover the whole portfolio. See [Find a report](/guides/choose-your-view).
- An **MCP server** at the Tower's `/api/mcp`, where a coding agent reads reports. Connect the agent separately to the Ntasks server for task tools. See [Connect an agent](/guides/connect-an-agent).

## What is not available yet

- Notice does not offer **customer account hosting** or invitation-based onboarding in this preview release.
- Notice does not have installable agent skills and hooks, or connections to tools such as Jira or Linear, yet. Agents use MCP. People sign in to Ntasks on the Tasks page.
- You run and stop your own agents. Your repository and deployment service control what they can publish. The Product Harness design also includes Notice running agents to maintain products and ship approved kinds of changes. That capability is planned for live products. See [Tasks and agents](/concepts/tasks-and-agents#what-ai-agents-do-in-noticeos-today).

## Where to go next

The first useful view is an asset's Overview after one data source is connected. [Install in five minutes](/start/quickstart) has the steps to get there; [Install with Docker](/start/install-with-docker) describes what its one command creates.

For the design behind all of this, read the architecture note in [doc 01, Architecture](../01-architecture.md).
