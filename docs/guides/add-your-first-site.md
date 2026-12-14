---
title: "Add your first asset"
description: "Connect a website or app to Notice, set its first goal and check the reasoning behind the suggested work."
---

# Add your first asset

An **asset** is a website or app you want Notice to track. Start with its domain, tell Notice what should improve and review the first suggested check.

Choose **Asset type** when adding the asset: **Website (marketing/landing)** (the default), **Web app (SaaS)**, or **Mobile app**. All three currently use a domain and have the same features. You can change the type later under the asset's **Settings** → **Identity**.

## Before you begin

- The asset's domain, such as `example.com`. It is the only thing you enter.

## Add the asset

1. Open **Home**. On a new installation, Home shows three steps: **Add your first asset**, **Connect a source** and **See your first number**.
2. Select **Add your first asset**. A small **Add an asset** dialog opens over the page.
3. In the **Domain** field, type a plain domain, not a full address.
4. Read the line under the field. It shows the name the asset will be saved under, marked **from the asset** or **from the domain**.
5. Choose **Asset type**, or keep **Website (marketing/landing)**. If the asset has not gone live yet, select **Not launched yet**.
6. Select **Add asset**. The dialog closes and the new asset's **Data sources** tab opens.

::: tip
Home also shows a **Use \<zone>** button that sets your device's time zone in one press. Every daily figure, including which day counts as "yesterday", is calculated in that zone. You can change the zone at any time under **Settings** > **General**.
:::

### Where the name comes from

Notice reads the asset's own home page and uses the title it finds there. If the asset does not respond, or its page has no usable title, the name is made from the domain instead. You can change the name later on the asset's **Settings** tab, in the **Identity** card.

### What "Not launched yet" does

An asset marked **Not launched yet** starts in a pre-launch stage. Paid collection and the nightly-report freshness check skip it, so Notice raises no alerts and spends nothing on paid collection for an asset with nothing to measure yet. Use **Begin monitoring** on the asset's **Settings** tab under **Lifecycle** to release that hold.

### What the asset's Settings tab holds

Each asset has its own **Settings** tab with these sections:

- **Identity** — the name, asset type, domain and which legal entity owns the asset.
- **Lifecycle** — the asset's stage, computed from collection history; **Begin monitoring** releases a pre-launch hold.
- **Automation** — what Notice is allowed to do automatically for this asset.
- **Data collection** — the asset's own nightly report: its endpoint, whether the fetch is enabled, and the last report received.
- **Alert rules in force** — which anomaly rules apply to this asset.
- **Tracked search terms** — the search queries Notice tracks for this asset.

Portfolio-wide settings, such as the time zone and budgets, are on the main **Settings** page. See [Settings](/tower/settings). How an asset is onboarded end to end is in [doc 09, Onboarding an asset](../09-onboarding-a-site.md).

## Set a first goal

1. On **Data sources**, review **What should improve first?** Notice uses a saved customer journey, a known action such as a signup, or the product type to suggest a starting point.
2. Edit **Product goal** to describe what success looks like. For a booking site, try “Help people finish their first booking.”
3. Select **Save goal**. If reports are missing, select **Continue without more sources** to review the first check on **Overview**.

## Inspect and correct the advice

Open **Why this check?** under **Your goal**. When available, the panel shows dated code checks, usage, customer feedback and a previous decision. **Proposed agent instructions** shows what the agent would check. Saving a goal or a correction does not start an agent or approve publication.

If the advice misses something, choose **Correct this**, select what happened and who it affects, then select **Save correction**. Use **Edit correction** or **Undo correction** to change it. **Correction history** keeps the earlier checks. An urgent customer problem can still take priority.

A correction applies to that goal for seven days. Select **Edit goal** to change the goal itself.

In a hosted workspace, owners and operators share the goal and corrections across sign-ins. The product keeps the most recent 100 corrections, including edits and reversals. Only corrections for the current goal appear in **Correction history**. If another person changes the goal while you edit it, reload and review their changes before saving.

On a standalone installation, goals and corrections stay in the current browser.

## Verify

- **Data sources** shows which sources are connected and which need attention.
- After you save a goal, reload **Overview**. **Your goal** shows the saved wording and a suggested check.
- After the first source is working, the asset's **Overview** shows its first number.

## If it didn't work

- The dialog does not accept the domain and shows an **Open example.com** link: the domain already exists, and the link opens the existing asset.
- The **Open example.com** link opens the asset's **Restore** section: you archived the asset earlier. Restore it there instead of adding it a second time.
- The name is marked **from the domain** when you expected the asset's title: the asset did not respond or its page had no usable title. You can change the name later in the **Identity** card.

More symptoms are in [Troubleshooting](/operate/troubleshooting).

## Next steps

- [Connect data sources](/guides/connect-data-sources)
- [Connect Google](/guides/connect-google)
- [Portfolio](/tower/sites)
