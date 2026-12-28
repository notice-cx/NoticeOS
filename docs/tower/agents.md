---
title: "Agents"
description: "Changes shipped, active work and completed tasks grouped by model, with eight weeks of velocity."
---

# Agents

The Agents page shows changes shipped, work in progress, blocked work and completed tasks, grouped by model. It ranks no model and gives no award: closes, close times and runs of days are counts an agent can raise by splitting or rushing work.

## Work history {#work-history}

A customer workspace shows **Work history** first. It lists saved analysis runs, tasks an agent holds or recently closed, and the briefings Notice writes with a connected model, for every product. **Stalled**, **Active**, **Waiting** and **Finished** group them. Open an entry for its purpose, changed files, evidence, checks, approval limits, spending and next step. Facts Notice does not receive say **Not reported to Notice**.

| State | What Notice knows |
| --- | --- |
| **Reported in progress** | The agent opened the run in the last hour, or its task changed in the last 24 hours |
| **No recent report** | That time passed without another call or change. The agent may still be running |
| **Status unknown** | The task snapshot is out of date, or a Notice run ended without a record |
| **Stop requested** | A person asked for a stop. The agent has not confirmed it |
| **Confirmed stopped** | The agent working on the run answered the request and ended it. If more than one agent opened the run, this state is not used |
| **Reported finished**, **Reported unfinished** | The agent's own result or close |
| **Verified by Notice**, **Checked: missed its target** | An outcome check that names the task closed with that answer |

### Change who does the work

Owners and operators can change a saved analysis run. Every run has an assignment number, which goes up when the work changes hands. An agent submits its result under the number it read, and Notice refuses an earlier one in the same database transaction that would save it.

- **Ask to stop** refuses the agent's result from then on. The agent reads the request the next time it calls Notice. Until you take the run over or hand it on, **Assign analysis** files no task for it.
- **Take over** ends the agent's assignment at once. You then record the result on the run.
- **Redirect**, or **Hand to an agent** after you took over, starts a new assignment with an optional direction. Choose one of your connected agents or leave it open to any that may submit reviews.
- **Start again** replaces an open run with a new one from the same saved evidence. **Retry** does the same for a run that ended unfinished. Sending an interrupted retry again starts no second run.
- **Pause all agent work** and **Pause work on** a product refuse results and search term proposals from agents until you resume. An approved [first check](/guides/keep-tasks-in-ntasks#hand-a-first-check-to-an-agent) is not sent until then, and **Assign analysis** files no task. A task that Notice was already sending to Ntasks when you paused can still arrive there. A result you record yourself is still accepted. The pause does not stop work that Notice does itself, such as the **AI portfolio review**.
- **End an agent's access** opens [**Settings** > **Connected agents**](/tower/settings#connected-agents). Disconnecting refuses the agent's next call. It does not confirm that the agent stopped.

Notice cannot stop, pause or redirect the program running an external agent, or work held in Ntasks. Do that in the agent's app, and assign the task to someone else in Ntasks. None of these controls lets an agent publish.

## What you see

Where there is no **Work history**, the page starts with each agent's current tasks. When an agent is blocked, open **Review decision** to see the pending request holding up that task. If no request can be identified, **Review blocked task** opens the task itself. Select another assignment to see its progress. Pause or redirect the agent in the app running it.

The weekly summary shows changes shipped in the last 7 days compared with the 7 days before, plus **In progress**, **Blocked** and **Time to finish**. A change is shipped when it merged or went live, and a pull request counts once however many tasks closed with it. Where the task source records no merges, the page shows tasks closed in their place and no shipped column. Time to finish is the median task duration across the history, calculated from valid claim and close times.

**Tasks closed each week** shows the last 8 calendar weeks, including the current week. The three models with the most closes have named segments; the rest share **Other**. Historical closes remain in this chart even when the model has no recent activity. Beside the title, the chart says how many of its closes were tasks created and closed the same day, in UTC, and each week's details say the same for that week. A task source that does not count them shows neither.

**Who's working** shows one row per model, in name order with **Other** last, for each model with closes or changes shipped in the last 7 days, work in progress or blocked work. Assigned open and deferred tasks do not add rows. Each row shows the changes shipped with one of the model's tasks, current work counts, daily closes, total closes, median claim-to-close time and blocked tasks. A change with tasks of two models counts once in each row and once in the weekly summary.

**Connect an agent**, shown in a customer workspace, opens [**Settings** > **Connected agents**](/tower/settings#connected-agents) with the steps for Claude Code and Codex.

**Review tasks →** opens [Tasks](/tower/tasks), where task pages show descriptions, comments and close evidence.

## Model groups

The model recorded at a close takes precedence over the claimed model when its attribution matches that close. Otherwise the claimed model is used. Case, separators, provider prefixes, dates and runtime effort suffixes are normalized. Different versions and model variants remain separate. Random agent names do not create groups. Missing and unrecognized models share **Other**, whose work is included in totals, tables and charts.

All close reasons count, including **Done**, **Won't do**, **Duplicate**, **Can't reproduce** and **Already handled**. Epics and gates do not count as completed tasks.

## Data and availability

The assignment list uses the latest task snapshot. A failed or outdated snapshot shows **Status unknown**. The weekly summary uses a separate statistics request. The server reads work in progress, blocked tasks and eight weeks of closes; it skips ready lists, epic progress and actor catalogs. The response contains aggregates and chart coordinates, without individual task bodies, comments or metadata. Task writes refresh the statistics when the page is open.

The MCP tool `get_agent_stats` returns the same statistics. Omit `project` for workspace totals, or pass a project ID from `list_projects`.

- If Ntasks is disconnected, **Set up Ntasks** opens **Settings** > **Task projects**. When no project is available, **Manage task projects** opens the same page.
- A deployment with only the read-only snapshot shows **Not available in the read-only snapshot**.
- Projects that could not be read are named in a banner; their work is absent from the figures, which are marked incomplete.
- A failed refresh keeps the last successful read and shows **Couldn't refresh agent statistics**.
- With no current or recent work, the table shows **No work in progress or closed in the last 7 days**.

## Related guides

- [Tasks](/tower/tasks)
- [Tasks and agents](/concepts/tasks-and-agents)
- [Connect an agent](/guides/connect-an-agent)
