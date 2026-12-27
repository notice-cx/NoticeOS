---
title: "Settings"
description: "The portfolio-wide settings: the time zone, the budgets, the alert rules, collection schedules, the TV, ownership, task projects and the installation."
---

# Settings

The Settings page shows the settings that apply to the whole installation, and where to change them.

## What you see

Settings opens on **General**. Choose a section under **Workspace**, **Monitoring** or **Administration** on the left. On a phone, use the picker at the top. Each section has its own address, such as `/settings/alert-rules`. Older links such as `/settings#task-hub` still open the matching section. Individual products have a separate Settings tab.

### General

**Time zone.** Every daily figure is calculated in one zone, including which date is yesterday's revenue and which month is current. Your device's zone is first in the list, marked **· this device**. The preview shows **Now**, **Yesterday's revenue** and **Current month** in the chosen zone.

Open **Data costs, review time and findings** to limit spending, set what your review time is worth and choose the smallest finding to show.

**Monthly data cap** is the spending limit for metered collection across all products. The meter shows this month’s spending against the cap. It counts scheduled DataForSEO collection and one-off research on the same account. The product ships with $25.

**Value of your time** sets a dollar amount per minute for ranking work by its expected return. The hourly equivalent appears beside it.

**Smallest finding to show** is an amount in US dollars a month. A product’s **Overview** hides the findings whose estimate is under it, behind one line that counts them and opens them. It applies to every product in this workspace. The product ships with $25; zero shows every finding. It changes no alert.

### Alert rules

The **All products** label marks rules that apply across your portfolio. Lower **Anomaly sensitivity** for fewer alerts. **Longest window** sets how many days of data Notice can combine for quieter metrics. The preview shows how the proposed settings would have affected past alerts.

### Data collection

**Sources** is shown in a customer workspace. It lists every outside source the schedule can read, such as **Google Analytics and Search Console**, with the jobs that read it. An owner switches each one **On** or **Off**, with **Undo** beside it; everyone else sees the state. The next scheduled run follows the change. While a source is off, its jobs leave the schedule, so **Run now** does not start them either. What was collected stays, and nothing newer is added. A source also needs its connection on **Integrations**, where you can still test it by hand. **Not available on this server** means that the person who runs the server has not approved the source for your workspace; for paid research, that includes a monthly cap. No switch can go past that.

The schedules of the collections no connection feeds, one row each, such as **Nightly reports** and **Live traffic and counters**. A collection fed by a connection is scheduled on its **Manage** panel on **Integrations**.

Under the schedules, **Search history to read** sets how many days of search history each refresh reads (**Each refresh reads**, **Cost per refresh**), and **Stale after** sets how old a source may get before it is marked stale. **Nightly report pulls** lists each asset whose report the product fetches.

### TV dashboard

**What the TV shows** picks the layout: **Portfolio overview**, **Revenue and visitors**, **Health and decisions**, or **Your layout** when this installation saved one of its own. The line under it names the widgets the layout places. On a standalone installation, **Weather** turns the weather in the **Top strip** on or off and names the services the TV asks for it. **View TV dashboard** opens the TV view. **Products** lists the same products as **Arrange** in Portfolio. Reorder them or change where they appear with the [display switches](/tower/sites#where-each-asset-shows). Changes save immediately and include **Undo**.

### Ownership

**Legal entities** lists each owner and its legal details. **Products by owner** shows what each one owns. To change a product’s owner, open that product’s **Settings** tab and choose **Identity**.

### Task projects

The map from an asset to the project its tasks are stored in: the **Ntasks** connection with **Connect** or **Manage**, the **Task database** status, the **Projects** table (**Asset**, **Prefix**, **Database**, and a **Found** column that marks a database that does not exist), the checklist an **Add** opens, and the **Task database server** line. While Ntasks is connected, the table's last column is **Ntasks project**, the Ntasks project with the row's prefix, and the server line, the **Found** column and the checklist are not shown. Under a marked project, the note **No database named md · task sys-4f2** names the task the hourly check filed, as a link to its page.

### Installation

Shown only on a standalone installation: where it is installed and what it runs, read-only.

- **Folder**: the installation folder; select it to copy the path.
- **Tower**: the address and port it listens on, and who can reach it: **This machine only.**, **Every device on your network.** or **Devices that reach** one address.
- **Databases**: the ports for your own tools, such as **Postgres 5432 · Tasks 3306**.
- **Version**: the commit the app runs; on a development stack, **Live source from a checkout; git updates it.**
- **Updates**: whether a newer version is published.
- **Last good backup**: the age of the newest complete backup, scheduled or started by hand. A scheduled run that saved a complete backup and then failed to clean up old ones, or to copy it to the offsite folder, counts too. A run started by hand counts when every step finished.
- **Commands**: the status command to copy: `pnpm os:status` from a checkout, or `<folder>/noticeos status` without one. Status, logs, apply and update run in a terminal on the machine.

### Customers

Shown only to a person the server's own settings name as its operator, on a server that hosts customers. **New customer workspace** creates a workspace and emails its first owner an invitation. **Customer workspaces** lists each workspace with the state of its owner's invitation, and buttons to send it again, cancel it or send a new one. [Customer workspaces](/operate/customer-workspaces) has the steps.

### Members

Owners can open **Members** in a customer workspace. Enter an email address, choose an owner, operator or viewer role, and select **Invite**. The recipient opens the invitation, verifies their email with a code, and joins the workspace. Select **Refresh access** to see who has joined. Under **People**, choose a new role and select **Save role**, or select **Remove** and **Confirm removal** to end access to this workspace. The last owner keeps the owner role and stays in the workspace.

**Staying signed in.** You stay signed in while you use Notice. A sign-in ends 7 days after you last used Notice in that browser. Use means opening Notice or coming back to its tab, clicking, tapping, typing or scrolling. A [TV dashboard](/tower/wall) that updates itself and an agent you connected do not count.

**Add a second owner.** You sign in with a code from your email, so an owner who loses their email account needs one of these ways back in:

| Your situation | What to do |
|---|---|
| You are still signed in on any browser | Invite your new address as an owner, join with it, and remove the old one. Do it at once: when you are signed out everywhere, you cannot sign in again without your email. |
| The workspace has another owner | They invite your new address as an owner and remove the old one. |
| The address is at your own domain | Create the address again at your email provider and sign in. |
| You are the only owner and signed out everywhere | Write to the people who run Notice. They decide after a video call with you, and they can say no. If they say yes, they write to the old address and to everyone in the workspace and wait at least two days. One objection ends it. |

While a workspace has one owner, **People** shows **Add a second owner.** until another owner joins or is invited.

A viewer reads the workspace's pages, with its revenue and costs, and changes nothing. Bank balances, bank payments and the prepaid credit of a data provider are visible to owners and operators.

### Connected agents

Shown to everyone in a customer workspace. It lists the agents you allowed, such as Claude Code or Codex, and nobody else's. Each row shows the name the agent gave, what it may do in Notice, when you connected it and when Notice last saw it. Notice sees an agent when it signs in, then about once an hour while it works; an agent that never renews its sign-in has no **Last seen**.

Select **Disconnect** and **Confirm disconnect** to end an agent's access to Notice. It ends at once in every workspace you belong to. A panel query that is still waiting or running gets no answer, and a saved analysis run it had not submitted stays open. Your other agents keep working. An agent signs in to Ntasks separately, and you end that sign-in in Ntasks: open its **Settings** > **Agents** and select **End access** ([Ntasks: End an agent's access](https://github.com/notice-cx/Ntasks/blob/main/docs/agents.md#end-an-agents-access)). When the workspace is connected to Ntasks, **Connected agents** links to that page. Ntasks 0.9.0 and earlier do not have it, and the link opens the first page of their **Settings**; [end the sign-in through the Ntasks API](https://github.com/notice-cx/Ntasks/blob/ntasks-v0.9.0/docs/sign-in.md#cutting-a-caller-off) there, or update Ntasks first. To let the agent back in, sign in from it again and select **Allow**.

**Connect an agent**, below the list, has the steps for **Claude Code** and **Codex**: the command that connects Notice, a first question to paste, and the command that connects Ntasks. A viewer gets the same steps, without **Add a product** and **Set up Ntasks**. [Connect an agent](/guides/connect-an-agent#a-hosted-workspace) lists what works on each.

## What you can do

- **Time zone**: picking a zone saves it, with **Saved · Undo** beside the field.
- **Monthly data cap**, **Value of your time** and **Smallest finding to show** have an explicit **Save**; they are never saved automatically.
- **Alert rules**: change the three thresholds after reading the replay.
- **Data collection**: each row is one pick (**Paused**, **Every few minutes**, **Hourly**, **Daily**, **Weekly**, then a time) saved with **Undo** beside it.
- **Sources**: an owner of a customer workspace switches a source on or off.
- **Customers**: the server's operator creates a workspace and invites its owner.
- **What the TV shows** changes the TV's layout, with **Undo** beside it; **Set a countdown** adds the top strip's countdown.
- **Legal entities**: add, edit or remove an entity. Removing one moves its assets to the unowned line and deletes nothing else.
- **Connected agents**: connect Claude Code or Codex, and end the access of an agent you allowed.
- **Task projects**: **Add** maps an asset to a prefix and a database and opens the checklist.
- **Installation**: copy the folder, the status command, and the update command when a newer version is published. Nothing here changes the installation.

## States and labels

- An unresolvable zone shows **Unknown zone · UTC used**.
- **not read yet** means the spend has not been read this session.
- Before any reports exist the alert-rules replay shows **No reports to replay yet**.
- **Stale after** shows **Within the history** when it is no longer than **Search history to read**, or **Longer than the history** when it is.
- **Nightly report pulls** shows each asset as **Enabled** or **Paused**, or **None · assets send their own**.
- **No countdown set.** means the top strip shows none; **Saved countdown is invalid** shows why a saved countdown cannot be drawn.
- Unclaimed assets are marked **No owner**.
- **Ntasks** shows **Checking**, **Connected** with the address, **Not connected**, or **Unknown** when the installation's ingest did not answer. **Ntasks project** shows **No project with this prefix** when the credential reaches no project with that prefix, and **Unknown** before Ntasks has been read.
- **Found** shows **Unknown** when no project could be read, instead of marking every row as found. On a hosted view the Task projects section shows **Read-only here**.
- **Updates** shows **Current**, **Newer version published** with the update command, **Live source** on a development stack, or **Unknown** when the image registry returned no result. From a checkout, a newer version adds **Pull main in the checkout first.**
- **Last good backup** shows **never** before the first completed backup. **Missed** is amber after one scheduled backup fails, **Failed** is red after two, and both clear when a backup completes. When a complete backup was saved and only a later step failed, the label is **Backup cleanup failed** or **Offsite copy failed** instead, and the age is that backup's; after a failed offsite copy it adds **only on this machine**.
- **Folder** shows the apply command, with **Apply the current settings to show the folder and ports here.**, while the app runs without the current stack settings.
- When saves are paused the page shows a notice once at the top and every field shows a lock.

## Related guides

- [Set up the TV dashboard](/guides/arrange-the-wall)
- [Connect a task project](/guides/connect-a-task-project)
- [Keep tasks in Ntasks](/guides/keep-tasks-in-ntasks)
- [Budgets and the kill switch](/operate/budgets-and-the-kill-switch)
- Which settings live in the product and which in files, in [doc 23, Configuration ownership](../23-configuration-ownership.md)
