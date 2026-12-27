---
title: "Add your first product"
description: "Connect a website or app to Notice, set its first goal and check the reasoning behind the suggested work."
---

# Add your first product {#add-your-first-asset}

Add a website or app, choose what should improve and review the first suggested check.

Choose **Website (marketing/landing)**, **Web app (SaaS)** or **Mobile app** as the **Product type**. Each uses a domain. To change the type later, open the product’s **Settings** → **Identity**.

## Before you begin

- Your product's domain, such as `example.com`.

## Add the product {#add-the-asset}

1. Open **Home**. On a new installation, Home shows **Add your first product**, **Connect a source** and **Check for data**.
2. Select **Add your first product** to open the **Add a product** dialog.
3. Enter a plain domain such as `example.com` in **Domain**.
4. Check the name in the preview. **From the home page** and **From the domain** tell you where it came from.
5. Choose **Product type**, or keep **Website (marketing/landing)**. For a product still in development, select **Not launched yet**.
6. Select **Add product**. The new product's **Data sources** tab opens.

::: tip
Home also shows a **Use \<zone>** button that sets your device's time zone in one press. Every daily figure, including which day counts as "yesterday", is calculated in that zone. You can change the zone at any time under **Settings** > **General**.
:::

### Where the name comes from

Notice checks the public home page for a name and icon. If the page does not respond or has no usable title, Notice uses the domain to suggest a name. To change it, open the product's **Settings** tab and find **Identity**.

### What "Not launched yet" does

A product marked **Not launched yet** starts in a pre-launch stage. Paid collection and the nightly-report freshness check skip it, so Notice raises no alerts and spends nothing on paid collection for a product with nothing to measure yet. Use **Begin monitoring** on the product's **Settings** tab under **Lifecycle** to release that hold.

### What the product's Settings tab holds {#what-the-assets-settings-tab-holds}

Each product has its own **Settings** tab. It includes the following sections.

- **Identity** — the name, product type, domain and which legal entity owns the product.
- **Lifecycle** shows the product's stage. Select **Begin monitoring** when a product marked **Not launched yet** goes live.
- **Automation** — what Notice is allowed to do automatically for this product.
- **Data collection** shows where Notice gets nightly reports, whether collection is enabled and the last report received.
- **Alert rules in force** — which anomaly rules apply to this product.
- **Tracked search terms** — the search queries Notice tracks for this product.
- **More sections** — the step that adds **Journeys**, **Search** or **Product funnels** to this product.

For portfolio settings, including your time zone, open [Settings](/tower/settings). See [Onboarding a site](../09-onboarding-a-site.md) for deployment details.

## Set a first goal

1. On **Data sources**, review **What should improve first?** Notice suggests a goal from a saved customer journey, a known action such as a signup, enough Google Search Console or Google Analytics history, or the product type.
2. Edit **Product goal** to describe what success looks like. For a booking site, try “Help people finish their first booking.”
3. Under **Who is it for?**, choose the people the goal is about. This changes the first check and the proposed work.
4. Under **What shows progress?**, keep the suggested measurement, choose another or select **No measurement**.
5. Review **Baseline**, the target and **Check on**, and change the target or date if needed.
6. Select **Save goal**. If reports are missing, select **Continue without more sources** to review the first check on **Overview**.

After you save, **Proposed work** on **Data sources** lists one item to keep the product working and one to improve it. Both follow the goal’s wording and who it is for. Each says whether it can start now or what it waits for. Notice does not file or start either one.

### Where the numbers come from

- **Baseline** is an average over the last 28 days of reports. A newer source can use 21 or 14 days. Visitors are per day. Search clicks and actions are per week.
- The line under it names the source, the dates and how many of those days were reported. A day without a report is left out, not counted as zero.
- The target is the best week in that period, if that week is up to 25% above the baseline. Otherwise it is about 10% above the baseline.
- **Check on** leaves time for as many new days as the baseline used, plus three days for reports to settle.
- The baseline stays as saved. It starts again when you change the goal's wording or choose another measurement.
- If you choose a group other than **Everyone**, the count still includes everyone. The page says so.

**No baseline yet** means no source has enough recent reports for that goal. The text says what is missing and links to the step that would provide it. You can save the goal without a baseline. The improvement then waits for one.

From the check date, **Check due** replaces **Check on**, and **Since then** shows the average over the 28, 21 or 14 most recent days that come after the baseline. Comparing the two does not show what caused a difference.

### Confirm or reject a source

Open **Sources for this product** under the goal to see what Notice found: visitors, search, customer feedback, code checks and a linked task project. Each source shows what it reads.

- A search source for the product's own address is used. If its address is different, or covers a whole domain that can include other products, Notice does not use its history until you select **Use it**.
- Select **Not this product** to reject a source. Its numbers and findings stop counting toward the goal, the first check, the proposed work and the comparison on **Portfolio**. Alerts from it still appear. Collection does not change.
- Select **Undo** to use it again. If the source is later pointed somewhere else, your earlier answer no longer applies.

The list also names what was not found. The first check can start without it.

## Inspect and correct the advice

Open **Why this check?** under **Your goal**. When available, the panel shows dated code checks, usage, customer feedback and a previous decision. **Proposed agent instructions** shows what the agent would check. Saving a goal or a correction does not start an agent or approve publication.

If the advice misses something, choose **Correct this**:

1. Select what happened, who it affects and how long the correction applies: **One day**, **Seven days**, **30 days** or **90 days**. You can add a note in your own words.
2. Read **What saving changes**. It shows the end date, the next check, and which open tasks would pause, continue or stop being paused.
3. Select **Save correction**.

Use **Edit correction** or **Undo correction** to change it. **Correction history** keeps the earlier corrections, their end dates and notes. An urgent customer problem can still take priority. The correction's own check then appears as **After that**.

A correction applies to one goal. Select **Edit goal** to change the goal itself.

### Tasks a correction pauses

On **Overview** and **Data sources**, **Paused by the correction** lists the open tasks that wait, each with the reason. They stop being paused when the correction ends or you undo it.

- Notice checks the open tasks filed from this product's findings and alerts. Tasks filed any other way are not checked.
- A task pauses only if it could affect the people you selected. Notice reads that from the words of its finding or alert. A task that names nobody pauses too, because it could include them.
- **People get stuck before finishing** pauses proposed changes and leaves checks of reported problems running. The other two reasons pause both.
- A task about an open error alert is never paused.
- Notice does not change the task in Ntasks or stop an agent that is already working on it. On a hosted workspace, an agent that reads `property_report` sees the correction and the paused tasks under `productGoal`.

A correction or its note never approves a release.

In a hosted workspace, owners and operators share the goal, its source answers and corrections across sign-ins. The product keeps the most recent 100 corrections, including edits and reversals. Only corrections for the current goal appear in **Correction history**. If another person changes the goal while you edit it, reload and review their changes before saving.

On a standalone installation, goals, source answers and corrections stay in the current browser.

## Send the first check to an agent

In a hosted workspace, an owner or operator can select **Approve and send to an agent** under the suggested check on **Overview**. This creates one task in the product's Ntasks project. The task asks an agent to investigate and report. It does not allow a release.

The product page then shows the task, who works on it, whether the work stopped, and the result. See [Hand a first check to an agent](/guides/keep-tasks-in-ntasks#hand-a-first-check-to-an-agent) for the brief and for what to do when Ntasks cannot take the task.

## Verify

- **Data sources** shows which sources are connected and which need attention.
- After you save a goal, reload **Overview**. **Your goal** shows the saved wording, who it is for, its baseline, target and check date, and a suggested check.
- **Check for data** opens **Overview**. When the first measurement arrives, Home switches from setup to your portfolio.

## If it didn't work

- If the domain already exists, select **Open example.com** to view the existing product.
- If the link opens **Restore**, you archived that product earlier. Restore it there to use it again.
- If you see **From the domain**, the home page did not respond or had no usable title. Change the name in **Identity**.

More symptoms are in [Troubleshooting](/operate/troubleshooting).

## Next steps

- [Connect data sources](/guides/connect-data-sources)
- [Connect Google](/guides/connect-google)
- [Portfolio](/tower/sites)
