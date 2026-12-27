---
title: "Customer workspaces"
description: "Create a workspace for a customer from the Tower, invite its owner, and follow or repeat the invitation, on a server that hosts customers."
---

# Customer workspaces

This page is for the person who runs a customer server: a Notice server where people sign in by email. It covers creating a workspace for a customer and inviting its owner. A standalone installation has one workspace and no such page.

## Before you begin

Name yourself once, in the server's settings. This is the only step outside the Tower.

1. Add your sign-in email to `installationOperators` in `customer-runtime.json`. The list holds up to 16 addresses:

   ```json
   "installationOperators": ["operator@example.com"]
   ```

2. In the same file, leave out `mailRecipients`. That list limits which addresses the server writes to, so a new owner who is not on it gets no invitation.
3. Restart the app: `pnpm os:restart:noticeos`, or `~/noticeos/noticeos restart` without a checkout.
4. Sign in to the Tower with that address. You need a workspace of your own to sign in to.

**Check** that **Settings** shows **Customers** under **Administration**. Nobody else sees it, including the owner of a workspace, and the server refuses their requests. To take the page away from someone, remove the address and restart.

::: info Alerts are a different setting
`operatorEmail` in the same file is where the server sends its own messages. It gives no access to this page.
:::

## Create a workspace and invite its owner

1. Open **Settings** > **Customers**.
2. Enter the customer's **Name**. **Address** is filled in from it; change it if you want another one. The address is permanent.
3. Enter the **Owner's email** and select **Create and invite**.

The workspace starts empty, with the default settings and permission to run its scheduled jobs for one year. The owner opens the link in the email, confirms their address with a code and is signed in. The invitation lasts 6 days. The server's schedule finds the new workspace within a minute.

You do not become a member, so you cannot read the workspace.

If the page says that the server did not answer, look at the list and select **Create and invite** again with the same details. It continues with the workspace it already made and creates no second one.

## Follow the invitation

The list shows the newest workspace first, with one state for each:

| State | What it means | What you can do |
| --- | --- | --- |
| **Invitation not sent** | The workspace exists, and the mail service did not accept the message. | **Send invitation** |
| **Invitation sent** | The mail service accepted the message, and nobody has joined yet. | **Send again** repeats the same link. **Cancel invitation** ends it. |
| **Invitation expired** | Six days passed without an answer. | **New invitation** |
| **Invitation canceled** | You ended it. | **New invitation**, also to another address |
| **No invitation** | The invitation is gone, for example because its account was deleted. | **New invitation** |
| **Owner joined** | A person has joined as owner. Their address is no longer shown. | Nothing. The owner invites everyone else under **Members**. |
| **No owner** | The workspace was not created on this page and has no owner. | Finish its setup with the command that began it. |

A mistyped address: cancel the invitation first, then send a new one to the right address. One workspace never has two open invitations from this page.

**Suspended** and **Not open yet** under a name mean that the workspace is closed or still being prepared by a command. The page cannot change either.

## What a new workspace can collect

The new owner connects Google and other providers on **Integrations**, and chooses what the schedule reads under **Settings** > **Data collection** ([Sources](/tower/settings#data-collection)). The server's settings remain the limit:

- `googleDaily` and `collectorProviders` apply to every workspace, so a new one can use them at once.
- `siteChecks`, `sitePulls`, `calendars`, `models`, `revenueNotices` and `taskFollowups` name single workspaces. They need an entry in `customer-runtime.json` and a restart before a new workspace has them.
- Paid DataForSEO research stays off until you approve one connection and its monthly cap in `paidDataForSeo`.

## What stays a command

- [Renew the yearly permission](../../deploy/cloud/server.md#renew-the-yearly-collection-permission). A workspace created here gets no alert before its year ends, so check the dates once a month.
- [Delete a customer](../../deploy/cloud/delete-a-customer.md).
- [Help an owner who lost their mailbox](../../deploy/cloud/lost-mailbox.md).
- Naming the server's first workspace in `customer-runtime.json`. The server still needs that one to start, and a workspace named there works as before.

## If something is refused

| Message | Cause and fix |
| --- | --- |
| **The database needs its next update before workspaces can be created here.** | The app is newer than its database. Apply the pending migrations. |
| **Another workspace uses this address, or used it with another name.** | An address is never reused, also after its workspace is deleted. Choose a different one. |
| **This workspace exists, with an open invitation to a different email.** | Cancel that invitation in the list, then send a new one. |
| **The workspace is saved, but the invitation email was not sent.** | Check the mail relay in `customer-mail.json`, then select **Send invitation**. |
