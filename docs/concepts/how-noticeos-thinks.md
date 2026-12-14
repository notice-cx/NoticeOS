---
title: "How Notice works"
description: "The five-step loop Notice runs for your assets, what it never changes on its own, and why an unknown number is never recorded as zero."
---

# How Notice works {#how-noticeos-works}

A Product Harness connects what you want to achieve with the work your agents do and the results you can measure.

## One loop, five steps

Start with one product, its goal and the evidence you have. The same five steps apply when you add more products.

![The five steps of the loop in a circle: Sense, Attribute, Decide, Act and Learn, each with the Tower page where it appears, around the ledger of revenue and cost.](../images/noticeos-loop.svg)

Take `example.com`, a recipe asset whose revenue comes from ads.

1. **Sense.** Every night `example.com` sends Notice a short report of the counts its own servers recorded: recipes saved, newsletter sign-ups, comments. Notice also collects the asset's data from outside services: Google Analytics, Search Console, Bing, ad revenue. All of it is saved in one store, by asset and by day.
2. **Attribute.** Notice compares results with the target you chose. To tell whether a change caused a difference, you also need a suitable comparison group.
3. **Decide.** Review the proposed change and the evidence for it. Answer any requests that need your approval.
4. **Act.** You or an authorized external agent can make the change. Your repository and deployment service control publishing. Link the release to its Ntasks task and register an outcome check.
5. **Learn.** Use the measured result to decide whether to keep, reverse or investigate a change. If the evidence is inconclusive, collect more before repeating it.

The order matters. A tool that only collects data and proposes changes has no record of whether its proposals worked. The loop is complete only when each outcome is recorded and used in the next decision.

The full design is in [doc 01, Architecture](../01-architecture.md) and the money model in [doc 00, Objective and ROI](../00-objective-and-roi.md).

## What you see of the loop

Each step appears in the Tower, Notice's web app.

- **Sense** is the **Portfolio** list, an asset's **Overview**, **Growth** and **Search** tabs, and **Alerts**.
- **Attribute** is an asset's **Activity** tab, where you log a change and register an outcome check against it.
- **Decide** and **Act** are **Tasks**: one shared board where you, your team and your AI agents see the same work.
- **Learn** is the verdict on each outcome check, posted back to the task that caused the change.
- **Money** is the ledger, the record everything else is measured against.

## The ledger

The ledger is the one place Notice records money. It has two kinds of row: revenue and cost, per asset, per month. Ad revenue arrives through a connected ad network; other revenue and your costs arrive as uploaded exports.

A row, once written, never changes. If an ad network restates July after the payout clears, Notice writes a new row that replaces the old one and keeps both. Both the figure recorded at the time and the corrected figure stay visible.

**Money** shows this ledger month by month, as revenue and **Net P&L**. The current month is marked "Month to date" because its figures are not final yet.

Traffic, rankings and sign-ups are not in the ledger. They are inputs that may lead to money. Notice does not count them as results, because the most visited page on `example.com` is not always the one that brings in the most revenue.

## An unknown number is never recorded as zero

When Notice has no value for a number, it shows the number as unknown instead of writing zero.

- A day Google has not finished counting is shown hollow and labelled as still counting. It is not an alert.
- A nightly report that did not arrive raises an error alert. The missing day stays blank; it is not a day with no sign-ups.
- A search query Google did not report for a day is a missing row, not a day with no clicks.
- A change whose effect cannot be told apart from noise is recorded as "could not be measured". It is never recorded as "worked" or "did nothing".

This is why some screens show "unknown" or "could not be measured" where another tool would show a precise-looking figure. That figure would be invented, and a system that chooses its changes by invented figures gets steadily worse while reporting success.

## What Notice never touches on its own {#what-noticeos-never-touches-on-its-own}

Some parts of an asset are off limits to automation, permanently. No record of correct predictions makes them eligible for automation. They are:

- sign-in and accounts
- billing
- security headers
- database migrations
- consent banners and privacy surfaces
- analytics and tracking code
- which pages are held out of experiments
- the thresholds the guardrails use

The last three are what results are measured with. If the system being measured could edit how it is measured, it would eventually do so. So only you can change them.

On a self-hosted installation, you start and stop your agents. The Product Harness design also includes Notice running agents for maintenance and shipping within limits you set. See [Tasks and agents](/concepts/tasks-and-agents).

## What this means for you

- Expect alerts to be rare and specific. When there are no alerts, usually nothing unusual happened; the checks still ran. See [Alerts](/concepts/alerts).
- Expect "could not be measured" to be a normal result, especially on a smaller asset. See [Attribution and measurement](/concepts/attribution-and-measurement).
- Start on [Home](/tower/home) to see the most pressing problem or decision.
- Check what each agent may publish in your repository and deployment service.

## Related

- [Alerts](/concepts/alerts)
- [Attribution and measurement](/concepts/attribution-and-measurement)
- [Tasks and agents](/concepts/tasks-and-agents)
- [Money](/tower/financials)
