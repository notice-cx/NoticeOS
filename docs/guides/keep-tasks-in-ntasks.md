---
title: "Keep tasks in Ntasks"
description: "Connect the Ntasks task hub that holds an installation's tasks, so the Tasks pages and the runner read and change them there, and connect agents to Ntasks directly."
---

# Keep tasks in Ntasks

[Ntasks](https://github.com/notice-cx/Ntasks) is a task hub that runs as a Cloudflare Worker. An installation's tasks live in the Ntasks it is connected to, and the installation reads and changes them there:

- the **Tasks** pages;
- the runner's task snapshot, which the Home and the TV dashboard show, and the reviews and comments the runner files.

These steps cover a standalone installation. [Connect the agent](#agents) directly to Ntasks for tasks and to Notice for reports.

## Before Ntasks is connected

A new installation from `pnpm os:setup` has no task service; setup takes no Ntasks address or credential. Until one is connected:

- each **Tasks** page shows **Connect Ntasks**, and **Go to Task projects →** opens **Settings** > **Task projects**;
- the runner files no task snapshot, no panel review and no outcome review;
- Notice's MCP server lists no task tools, and its instructions and its `get_task_guide` name **Settings** > **Task projects**;
- the nightly backup holds no tasks.

## Before you begin

- Ntasks has a project for each site whose tasks this installation shows, with the site's task prefix.
- From Ntasks, a **service credential** made after the tasks are loaded, with access to each project this installation uses. Ntasks fixes the credential's project access when it is made. A site added later needs a credential that also reaches its project.
- For a local customer profile with backups configured, the Ntasks workspace ID and a second credential with only the backup choice (`"backup": true`). A standalone installation can continue using one credential with project access and the backup choice.
- The address Ntasks answers at. HTTPS is required, except for a local address such as `http://host.docker.internal:8787`.

## Connect

1. In **Settings** > **Task projects**, choose **Connect** beside **Ntasks**.
2. Enter the **Ntasks address** and the **Service credential**. With a separate backup credential, also enter the **Ntasks workspace ID** and the **Backup credential**. Choose **Connect**. The panel shows how many projects the service credential reaches.
3. In **Projects**, add a row for each site; a new installation has none. See [Connect a task project](/guides/connect-a-task-project#save-the-project). Each row's **Ntasks project** column shows the Ntasks project that holds that site's tasks. A site maps to the Ntasks project with the same task prefix. **No project with this prefix** means the credential reaches no project with that prefix: make a new credential in Ntasks that also reaches that project and replace the old one with **Manage**, or correct the row's **Task prefix**.

The credentials are kept encrypted in the installation's store, like every other connection on **Integrations**. The app opens each credential for the operation it authorizes. **Manage** replaces or disconnects the connection. The **Tasks** pages show **Connect Ntasks** when the service is disconnected.

## Agents

The Notice server (`pnpm os:mcp` or the Tower's `/api/mcp`) provides reports. Its `get_task_guide` tells the agent where tasks live. For task tools, add the Ntasks address followed by `/api/mcp`. In Claude Code, replace the example address with your own.

```sh
claude mcp add --scope user --transport http ntasks https://ntasks.example.com/api/mcp
```

On first use, a person must allow the agent in Ntasks. Notice's server keeps its asset report, panel and journey tools; its instructions and its `get_task_guide` name the Ntasks endpoint, and a task tool an agent listed before the switch is refused with the same address.

## File a finding as a task

Findings and alert rows can each become one task in Ntasks. Both ways start from the same title, labels and metadata.

- **File task** opens a draft in the app. A person reviews it and files it. A finding estimated in US dollars fills in **Predicted change, a month**.
- **Copy Markdown** copies the evidence and a **File this task** section for an agent connected to Ntasks. The copied text holds data for the agent's MCP tools and no shell command.

The copied section gives the agent these steps:

1. On the Notice MCP server, read `get_task_guide` for the connected Ntasks address. When none is connected, the owner connects one in **Settings** > **Task projects**.
2. On Ntasks, call `list_workspaces`, choose the matching workspace and read its `get_task_guide`.
3. Call `list_projects` and take the `projectId` of the project whose `prefix` is the site's **Task prefix** in **Settings** > **Task projects**. The folder or repository the agent works in does not decide the project.
4. Call `list_tasks` first. Add a comment to matching work with `comment_on_task`; otherwise call `create_task` with the copied fields.
5. Put the task ID in the commits, call `claim_task` before starting, and call `close_task` with evidence when the work is done.

The labels and the five `noticeos_*` metadata fields connect the task to the row it came from, so keep them as copied. [Handoff metadata](https://github.com/notice-cx/NoticeOS/blob/main/config/beads.README.md#handoff-metadata) lists them.

## Hand a first check to an agent

In a hosted workspace, **Your goal** on a product's **Overview** shows a suggested check. An owner or operator selects **Approve and send to an agent**. Notice saves the approval and then creates one Ntasks task in the project whose prefix matches the product's **Task prefix**. The button is absent when the suggestion already has a task or says to wait.

The task holds the check, the goal, the evidence shown at the time, the correction in force with its note, the number of changes being measured, and a link to the product. It allows investigation only: the agent must not publish, deploy, merge or change the product, and closes the task with its result.

Each saved goal has one task. Selecting the button again, reloading, a second tab or a second person shows the same task. A check for an earlier goal is listed below it.

| The page shows | What to do |
|---|---|
| **Approved, not sent** | The approval is saved. The next sentence names what is missing: a connection, a valid service credential, the product's row in **Settings** > **Task projects**, access to its project, or write access. Fix it, then select **Send to an agent**. If agent work is paused for the product, resume it on [**Agents**](/tower/agents#work-history) first. |
| **Sending this check to Ntasks…** | Wait. The page updates by itself. |
| **Sent, not confirmed** | Ntasks did not confirm the task. Select **Check again**. Notice first searches Ntasks for the task and sends the same request again only when Ntasks answers that it has none. |
| **This check waits for a correction.** | The correction in force conflicts with the check. Send the correction's own check, or undo the correction. |
| **The goal or its correction changed after a check was approved.** | Nothing was sent. Read the current check and approve it. |

A service credential with read access cannot create the task. Ntasks fixes a credential's access when it is made, so make one with write access to the project and replace the saved one with **Manage**.

On a standalone installation the button is absent: its goals stay in the browser, so there is no saved approval to share.

## Who Ntasks records

The Tower and the runner make their changes through the installation's one credential. Each request names who it is for, and Ntasks records the change as `service:<credential name>/<name>`: a change made on the Tower's pages is recorded as `service:noticeos/tower`. The Tower's task boards, task pages and Wall show such a change under the name after the credential's, `tower`, and the task's history in Ntasks keeps the full name. An agent connected to Ntasks is recorded under its own Ntasks sign-in, such as `agent:Claude Code (ntasks)`. The Tower and the Wall show every spelling of one agent under one name, such as Claude Code or Codex, and every spelling of one model under one name, such as Claude Opus 5.5 for `claude-opus-5-5`, by the naming rule Ntasks applies; each task keeps the actor and model as recorded.

## Decisions and approvals

Ntasks takes an answer, a choice, a dismissal, an approval or a dispute only from a person signed in to Ntasks, never from the installation's credential. The Tower registers itself in Ntasks as a [connected app](https://github.com/notice-cx/Ntasks/blob/main/docs/sign-in.md#connected-apps), and each person signs in to Ntasks from the **Tasks** page once in each browser. The **Tasks** page is the Ntasks web app ([Tasks](/tower/tasks)), and every read and decision on it is sent from their browser to Ntasks with their own sign-in, and Ntasks records each one under their name and the Tower's client ID. The Tower's server never holds a person's sign-in.

### Register the Tower in Ntasks

The first **Sign in to Ntasks** on an installation registers the Tower in Ntasks as a connected app, with the installation's service credential, and saves the Tower's client ID with the connection. **Sign in** on the **Tasks** page and **Sign in to Ntasks** on the **Ntasks** row of **Settings** > **Task projects** both do it. Registering the Tower needs Ntasks with service registration of connected apps ([Ntasks sign-in](https://github.com/notice-cx/Ntasks/blob/main/docs/sign-in.md#registering-an-app-from-a-service)). The Tower registers the address the browser is on, followed by `/tasks/signed-in`, as its redirect address, so each address the Tower is opened at, such as `http://localhost:5173` and `http://tower.local:5173`, is its own app in Ntasks, and each browser keeps the one for its address. That address uses `https`; `http` works on `localhost`, `127.0.0.1` and `[::1]`, and on a home network: a `.local` name or a private IP address. Ntasks holds a home-network `http` address until a workspace owner allows it: the owner presses **Sign in to Ntasks** at that address and chooses **Allow** on the Ntasks page that opens ([Ntasks: an app on a home network](https://github.com/notice-cx/Ntasks/blob/main/docs/sign-in.md#an-app-on-a-home-network)). Until then the **Tasks** page and **Settings** > **Task projects** show where the owner allows it under **Sign in to Ntasks**. When Ntasks answers the registration with an error, the Tower shows a sentence naming the cause and saves nothing.

For an Ntasks that cannot register the Tower, **Register the Tower by hand** on the **Ntasks** row shows the redirect address to copy:

1. In Ntasks, as an owner of the workspace the service credential belongs to, open **Settings** > **Connected apps**, choose **Register app**, name the app, paste the redirect address and register it. Copy its **client ID**.
2. Back in **Settings** > **Task projects**, choose **Manage** beside **Ntasks**, then **Replace connection**, and enter the **Ntasks address**, the **Service credential** and the **Tower client ID**, then **Connect**.

### Sign in and decide

- A browser not signed in sees **Sign in to see your tasks** on the **Tasks** page. **Sign in** there, or **Sign in to Ntasks** in **Settings** > **Task projects**, opens Ntasks's page that names the Tower and what it may do; after **Allow**, the browser returns to the page it started from. Sign-in needs Ntasks with HTTP API version 2 or later, including after the Tower registers itself.
- In a Notice Cloud workspace the **Tasks** pages open without this sign-in. **Sign in to Ntasks** shows on a task that waits for a person and on the list of waiting requests. The first press at an address registers that address in Ntasks and replaces a client ID saved for another one, such as the address of an installation the workspace was moved from.
- In a Notice Cloud workspace an owner or operator can use **File task** without this sign-in. A viewer sees the button disabled, with the reason.
- The sign-in lasts in that browser across reloads. The **Ntasks** row of **Settings** > **Task projects** shows the person's Ntasks name and **Sign out of Ntasks**, which removes the sign-in from that browser. Revoking the Tower's access for everyone stays on Ntasks's **Connected apps** page.
- When Ntasks no longer accepts the sign-in, such as after **Revoke**, the **Tasks** page asks to sign in again.
- Ntasks stops a decision sent through the Tower's own task routes with the installation's credential, and the Tower shows Ntasks's refusal.

## While Ntasks does not answer

- The **Tasks** pages show the copy Ntasks last gave, with **Ntasks is not answering** and the time it was read. They offer no actions until it answers.
- **File a task** keeps the draft when Ntasks does not answer. The refusal ends with **The change may have been saved. Send it again unchanged; Ntasks saves it only once.** Pressing **File task** again with the same draft gives the task that was already saved, or files it. **Nothing was saved.** appears when the request never reached Ntasks, such as when none is connected.
- A change Ntasks answers but does not offer yet is refused with **Ntasks does not accept this change yet, so nothing was saved.**
- While the installation's ingest has not said where its tasks live, a change is refused and the runner files no task snapshot.
- The runner files no new task snapshot, so Home keeps the last one with the time it was taken.

The copies are kept under `.local/task-cache` in the installation's home folder.

## The nightly backup

While Ntasks is connected, the nightly backup and `pnpm os:backup` export the connected Ntasks workspace and keep it in the backup set as `ntasks-tasks.json` (`ntasks/backup.json` in a set saved before that name). The set's `RESTORE.md` and the backup report list the rows of each table.

Notice requests `ntasks-backup-v3` on every page so the backup includes Goals, Projects and their links. It uses an older format only when an older server explicitly rejects the format parameter or value on the first request. The set's `RESTORE.md` names the format it received.

If **Task hub** fails, Notice keeps independent copies in an incomplete set and reports a failed run. The task export is absent. A complete set is required for full recovery. Common causes include the following.

- Ntasks does not answer.
- Ntasks requires a newer backup format or the export omits a required table.
- The credential was not made with the backup choice.
- Ntasks changed during each export attempt. Notice restarts from the first page after a delay, up to five attempts. Run `pnpm os:backup` again when agents are quiet.

Notice retries an interrupted page up to three times across the export. The export has a four-minute retry budget. A 401 or 403 stops it immediately. A 503 during credential verification can be retried with the same credential. The backup record and the runner log name the reason.

To restore, use an Ntasks checkout of the version the backup was taken from: `node tools/migrate/src/cli.ts restore --from ntasks-tasks.json --store restored.sqlite` loads the file into a new store copy and compares the two.

## How the snapshot stays current

Once a minute the runner reads Ntasks's change feed from where it last stopped, at most 1,000 changes per minute. It rereads the boards of each project the feed names, and of any project whose boards are more than 15 minutes old, together with every task of that project carrying a handoff or panel-review label, closed at any time. The task snapshot is built from those reads, so a finding card shows its task and a site shows its panel triage. Where Ntasks does not answer the label read, the card shows the task as not asked.

The change feed also says when an agent or a person claimed a task. **Live feed** on the TV shows the claim at that time, and the snapshot keeps the newest 300 claims, so a restart loses none and repeats none. A task whose claim the feed has not named shows no claim line.

While Ntasks is connected, the runner files panel reviews and outcome reviews in Ntasks and posts each outcome's result as a comment there, recorded as `service:<credential name>/os-up-panel-filer`, `/outcome-review-filer` and `/outcome-task-updates`. A panel review filed there carries its due date, so the connected Ntasks must take `dueAt` on a new task; one that does not refuses the filing, and the runner logs the refusal. While the installation's ingest has not said where its tasks live, the runner files nothing and results stay queued.
