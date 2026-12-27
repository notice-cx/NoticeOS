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

1. On **Data sources**, review **What should improve first?** Notice uses a saved customer journey, a known action such as a signup, or the product type to suggest a starting point.
2. Edit **Product goal** to describe what success looks like. For a booking site, try “Help people finish their first booking.”
3. Select **Save goal**. If reports are missing, select **Continue without more sources** to review the first check on **Overview**.

## Inspect and correct the advice

Open **Why this check?** under **Your goal**. When available, the panel shows dated code checks, usage, customer feedback and a previous decision. **Proposed agent instructions** shows what the agent would check. Saving a goal or a correction does not start an agent or approve publication.

If the advice misses something, choose **Correct this**:

1. Select what happened, who it affects and how long the correction applies: **One day**, **Seven days**, **30 days** or **90 days**. You can add a note in your own words.
2. Read **What saving changes**. It shows the end date, the next check, and which open tasks would pause, continue or stop being paused.
3. Select **Save correction**.

Use **Edit correction** or **Undo correction** to change it. **Correction history** keeps the earlier corrections, their end dates and notes. An urgent customer problem can still take priority. The correction's own check then appears as **After that**.

A correction applies to one goal. Select **Edit goal** to change the goal itself.

### Tasks a correction pauses

On **Overview**, **Paused by the correction** lists the open tasks that wait, each with the reason. They stop being paused when the correction ends or you undo it.

- Notice checks the open tasks filed from this product's findings and alerts. Tasks filed any other way are not checked.
- A task pauses only if it could affect the people you selected. Notice reads that from the words of its finding or alert. A task that names nobody pauses too, because it could include them.
- **People get stuck before finishing** pauses proposed changes and leaves checks of reported problems running. The other two reasons pause both.
- A task about an open error alert is never paused.
- Notice does not change the task in Ntasks or stop an agent that is already working on it. On a hosted workspace, an agent that reads `property_report` sees the correction and the paused tasks under `productGoal`.

A correction or its note never approves a release.

In a hosted workspace, owners and operators share the goal and corrections across sign-ins. The product keeps the most recent 100 corrections, including edits and reversals. Only corrections for the current goal appear in **Correction history**. If another person changes the goal while you edit it, reload and review their changes before saving.

On a standalone installation, goals and corrections stay in the current browser.

## Send the first check to an agent

In a hosted workspace, an owner or operator can select **Approve and send to an agent** under the suggested check on **Overview**. This creates one task in the product's Ntasks project. The task asks an agent to investigate and report. It does not allow a release.

The product page then shows the task, who works on it, whether the work stopped, and the result. See [Hand a first check to an agent](/guides/keep-tasks-in-ntasks#hand-a-first-check-to-an-agent) for the brief and for what to do when Ntasks cannot take the task.

## Verify

- **Data sources** shows which sources are connected and which need attention.
- After you save a goal, reload **Overview**. **Your goal** shows the saved wording and a suggested check.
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
