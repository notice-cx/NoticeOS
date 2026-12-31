---
title: "Connect an agent"
description: "Give a coding agent on this machine your asset reports and each asset's data panel through MCP, and your tasks through Ntasks."
---

# Connect an agent

A coding agent uses two connections on your standalone installation. Both use MCP (Model Context Protocol), a way for an agent to use another program's tools.

| To do this | Connect the agent to |
| --- | --- |
| Read product reports and explore the data behind a finding | Notice at the Tower's `/api/mcp` |
| Read, file and update tasks | [Ntasks](/guides/keep-tasks-in-ntasks#agents) at its own `/api/mcp` |

You can start with reports. The **Tasks** page shows **Connect Ntasks** until you connect the service in **Settings** > **Task projects**. The agent signs in to Ntasks separately. Only you can give approval.

## Before you begin

You need:

- A running installation. `pnpm os:status`, or `~/notice/notice status` without a checkout, shows the app healthy. In an older installation without a checkout the folder and the launcher are both called `noticeos`: use `~/noticeos/noticeos` wherever this page says `~/notice/notice`.
- The agent on the same machine.
- For tasks, Ntasks connected in **Settings** > **Task projects**. See [Keep tasks in Ntasks](/guides/keep-tasks-in-ntasks).

## Add the server to the agent

The Tower serves MCP at `/api/mcp` on its own address, the one you open the Tower at. Register that address with the agent. `X-NoticeOS-Actor` names the agent: its journey edits are recorded under that name, and without it as `agent`.

```sh
claude mcp add --scope user --transport http notice http://127.0.0.1:5173/api/mcp --header 'X-NoticeOS-Actor: claude'
```

For Codex:

```sh
codex mcp add notice --url http://127.0.0.1:5173/api/mcp
```

`codex mcp add` takes no header. To name Codex on its journey edits, add this line under `[mcp_servers.notice]` in `~/.codex/config.toml`:

```toml
http_headers = { "X-NoticeOS-Actor" = "codex" }
```

You do not need to look up the port: at a terminal, `pnpm os:mcp` (or `~/notice/notice mcp` without a checkout) prints both commands with your installation's port. When it prints a different command, it also prints the reason. In the Claude command, `--scope user` registers the server once for every repository on this machine, so an agent in an asset's own checkout reaches it too.

Any other MCP client that supports HTTP uses the same address and header, for example in a project's `.mcp.json`:

```json
{ "mcpServers": { "notice": { "type": "http", "url": "http://127.0.0.1:5173/api/mcp", "headers": { "X-NoticeOS-Actor": "claude" } } } }
```

### Without the Tower's address

An agent that cannot reach the Tower's address can run the same server itself, over its standard input and output:

```sh
claude mcp add --scope user notice -- node /absolute/noticeos-checkout/scripts/stack-control.mjs mcp --actor claude
```

When Notice was installed with Docker alone, use its folder's launcher instead:

```sh
claude mcp add --scope user notice -- ~/notice/notice mcp --actor claude
```

In an older installation, whose folder holds `noticeos` and no `notice`:

```sh
claude mcp add --scope user notice -- ~/noticeos/noticeos mcp --actor claude
```

### An agent connected as `noticeos`

Earlier versions of this guide named the server `noticeos`. That name is only a label in your agent's settings: the connection keeps working, and you do not need to sign in again. Where these pages say `notice`, use the name you gave it.

### Name the model

Ntasks's instructions ask the agent to pass `model`, the name of the model it runs as, when it files, claims or closes a task. To make sure it does, put the same request in the agent's own instructions, for example a line in the repository's `CLAUDE.md` or `AGENTS.md`:

```md
When you file, claim or close a task, pass `model` with the name of the model you run as.
```

The task records the model beside the agent's name, the Wall's **Live feed** shows it on the agent's lines, and the [Agents](/tower/agents) page groups work by its normalized model name. Missing or unrecognized models share **Other** on that page. The TV's **Agents** widget and Home require a named model.

## What the agent can do

| Tools | What they do |
| --- | --- |
| `list_workspaces` | List the installation's one workspace. It also returns `guideVersion`, the version `get_task_guide` returns now |
| `get_task_guide` | Return where the installation's tasks live: the Ntasks MCP endpoint to connect to, or that no task service is connected. It takes no arguments |
| `list_properties`, `property_report`, `property_history`, `research_lookup` | Read asset reports and stored research. `list_properties` gives each asset's last 28 days in totals: daily revenue per source, each source named with its provider and family, and traffic per provider and metric. `property_history` gives the days behind them for one asset or every asset (`days`, up to 365), and revenue per accounting month by source and booking state (`months`, up to 120) |
| `list_panels`, `get_panel`, `get_search_review`, `query_panel`, `read_panel_document` | Read each asset's published data panel. `get_panel` lists the reports and their freshness. `get_search_review` compares complete weeks and shows tracked-search coverage. `query_panel` runs one read-only SQL `SELECT` against a pinned version. Each version stays readable for 14 days. See [Signal panels](../20-signal-panels.md#how-an-agent-reads-a-panel). |
| `search_terms`, `propose_search_terms` | `search_terms` lists an asset's tracked, ended and proposed Google searches, with their estimated weekly and monthly cost and the room left. `propose_search_terms` asks to track more: the terms, the reason and an optional last day. It returns the estimated cost and tracks nothing until you accept it ([Tracked search terms](/tower/sites#tracked-search-terms)). In a hosted workspace, proposing needs [the access to review](#let-an-agent-review-a-saved-run). The demo has only `search_terms` |
| `read_analysis_run`, `complete_analysis_run` | Hosted workspaces only. `read_analysis_run` returns one saved analysis run: the runbook to follow, its saved evidence with citation IDs, and its result once there is one. `complete_analysis_run` records that result, which cannot be changed afterwards. Both need [the access to review](#let-an-agent-review-a-saved-run) |
| `get_journeys`, `save_journey` | Read and save an asset's Journey definitions. Saving preserves the other journeys and settings. Active funnels join the existing daily GA4 collection; planned journeys are saved without collection. These tools do not fetch provider data. A hosted workspace has only `get_journeys` |

### Set up journeys by asking the agent

For example: “Check the events we already capture and create a journey from calculator start to a completed result.” The agent reads the asset's panel, checks the event meanings, and uses `save_journey`. You can review the saved steps and results on the asset's **Journeys** tab.

`get_journeys` returns saved definitions, their `edit_token` values and event names from saved configuration. Those event names are suggestions; the panel contains the collected event evidence. `save_journey` takes the asset, a journey with exact event conditions, and `edit_token: null` for a new journey. An update takes the token from the current read. The server assigns measurement versions and rejects conflicting edits. `dry_run: true` validates a proposed change without saving it. Repeating an identical saved definition returns `unchanged: true` without another write.

Each journey has a stable `id`, a short `label`, a `goal`, `kind` (`funnel` or `exploration`), `status` (`active` or `planned`), and two to ten `steps`. Each step has an `id`, a `label`, and `alternatives`: exact `eventName` conditions with a possible `pagePath` and exact event `parameters`. A transition's `withinSeconds` limits elapsed time from the preceding step; it does not require the same session. An asset holds up to eight journeys. A funnel the asset counts itself uses `source: "first-party"` and steps with empty `alternatives`; the asset then sends its daily counts as described in [first-party funnel reports](../reference/first-party-funnels.md).

The same standalone operations have HTTP endpoints:

| Request | Behavior |
| --- | --- |
| `GET /api/assets/:asset/journeys` | Return saved definitions, edit tokens and collection behavior |
| `PUT /api/assets/:asset/journeys/:id` | Save `{journey, edit_token, dry_run?}`; the journey's `id` must match the path |
| `POST /api/integrations/ga4/collect` | Collect active funnels for `{assets: ["example.com"], families: ["journeys"]}` through the GA4 archive collector; the panel refresh publishes the results. The request takes no dates |

Saving does not establish that a funnel is measurable. Browser and server events must identify the same person, and a completion event must represent the stated outcome. The Tower draws ordered funnels only; a journey of kind `exploration` is saved without a chart.

Journey writes use the standalone operator's existing configuration access. A hosted MCP connection offers `get_journeys` and not `save_journey`, because an agent may not change what a hosted workspace measures. The demo offers neither.

## Tasks

Ntasks serves the task tools and the rules for task work at its own MCP endpoint ([Keep tasks in Ntasks](/guides/keep-tasks-in-ntasks#agents)). Its `get_task_guide` returns the workflow and how to write and close a task.

A repository's own instructions do not repeat the rules; they point at the tools:

```md
- Asset data comes from the `notice` MCP server. Before task work, call its `get_task_guide`: it returns which MCP server serves the task tools. When it directs you to Ntasks's MCP endpoint, also call `get_task_guide` on the `ntasks` MCP server and use its task tools.
- Never run `bd`, `bv` or `br`: the MCP task tools are the task interface.
```

`pnpm project:prepare -- --repo <checkout> --write` adds that pointer to a repository's `AGENTS.md`.

## What only you control

You run the agent in your own tool. Your repository and deployment service control whether it can publish changes. Connecting either server gives it no new permission to publish.

- **Approvals.** You approve actions on **Tasks**, which is the Ntasks web app, or in conversation. An agent records an answer you gave in conversation with Ntasks's `reconcile_task`, and Ntasks shows who relayed it.
- **Tracked search terms.** An agent can propose them. Only someone who can change settings accepts, declines or keeps them, in the Tower; no tool does.
- **Everything else in [What agents are not allowed to touch](/concepts/tasks-and-agents#what-agents-are-not-allowed-to-touch).**
- **Who may connect.** Anything that reaches the Tower can use its MCP tools, as the Tower's own pages can: this machine by default, and every device on your network once you open the Tower to it. Open it only on a network you trust.

## A hosted workspace

Open **Settings** > [**Connected agents**](/tower/settings#connected-agents), or select **Connect an agent** on the [Agents](/tower/agents) page. Under **Connect an agent**, pick **Claude Code** or **Codex**. The steps give you the commands with your own address filled in.

Install the agent on your computer first, and sign in to it with your own account. Then:

1. **Connect Notice** adds Notice to the agent. The agent opens a page in your browser that shows the access it asks for, with **Allow** and **Don't allow**.
2. **Ask a first question** gives you a question about your products to paste into a new session. A workspace without products shows **Add a product** here instead.
3. **Connect Ntasks** adds your tasks. You sign in to Ntasks as a member of its workspace, and pick the Areas the agent may use. **Set up Ntasks** shows here until the workspace is connected to Ntasks.

The Notice commands, for Claude Code:

```sh
claude mcp add --scope user --transport http notice https://notice.example.com/api/mcp
claude mcp login notice
```

For Codex, adding the server also opens the sign-in page:

```sh
codex mcp add notice --url https://notice.example.com/api/mcp
```

To sign Codex in again later, run `codex mcp login notice`.

If the agent already uses the name `notice` for another address, Claude Code refuses the first command, and the second one signs in to the old address. Codex replaces the old address without saying so. Remove the old one first, with `claude mcp remove --scope user notice`, or pick another name.

What works on each:

| | Claude Code | Codex |
| --- | --- | --- |
| Read product reports and data | With Notice connected | With Notice connected |
| Find, claim and close tasks | With Ntasks connected | With Ntasks connected |
| Open and submit a saved analysis run | With [the access to review](#let-an-agent-review-a-saved-run) | With [the access to review](#let-an-agent-review-a-saved-run) |
| Propose search terms | With the access to review | With the access to review |

An agent with one connection still does that connection's work. Asked for tasks with Notice alone, it reads in Notice's guide that Ntasks is missing, and which command adds it.

The agent gets the same tools as on a standalone installation, except `save_journey`. It also has `read_analysis_run` and `complete_analysis_run`, which a standalone installation does not. One sign-in covers every workspace you belong to: `list_workspaces` lists them, every other tool names one, and your current role there is checked on each call. `get_task_guide` names the Ntasks address the server uses. To end an agent's access to Notice, open **Settings** > [**Connected agents**](/tower/settings#connected-agents) and select **Disconnect**. An agent signs in to Ntasks separately, and you end that sign-in in Ntasks: open its **Settings** > **Agents** and select **End access** ([Ntasks: End an agent's access](https://github.com/notice-cx/Ntasks/blob/main/docs/agents.md#end-an-agents-access)). Ntasks 0.9.0 and earlier do not have that page; [Connected agents](/tower/settings#connected-agents) says what to do there. [Tasks and agents](/concepts/tasks-and-agents#what-ai-agents-do-in-noticeos-today) explains how release permission works.

### Let an agent review a saved run

[**Assign analysis**](/tower/workflows#saved-analysis-workflows) creates a task that names the run and the two tools that open and submit it. Those tools need one more access than an agent asks for at its first sign-in, `analysis:review`. Only owners and operators can use it: a viewer cannot record a result, and signing in again does not change that.

Give the task to your agent. When Notice refuses the call for `analysis:review`, sign the agent in again. For Claude Code, which adds the access Notice last refused it for:

```sh
claude mcp login notice
```

For Codex:

```sh
codex mcp login notice --scopes evidence:read,analysis:review,offline_access
```

`offline_access` lets Codex renew its sign-in by itself.

Both commands use `notice`, the name from the steps above. If your connection has another name, use that one.

Your browser shows **Read saved analysis runs, submit their results and propose search terms to track**. Select **Allow**, then start a new session and give the agent the task again.

Codex signs in as a new agent each time, so [**Connected agents**](/tower/settings#connected-agents) then lists it twice. You can disconnect the older one.

Another program can get this access only if it asks for `analysis:review` after Notice refuses a call, or lets you name the access it asks for.

## Verify

- In the agent, `list_workspaces` returns one workspace, **This installation**, and a `guideVersion` equal to the `version` from `get_task_guide`.
- `get_task_guide` names Ntasks's MCP endpoint, or shows that no task service is connected.
- `list_panels` lists each asset on the panel refresh roster with a version built in the last day.

## If it didn't work

- **The app is not running**: start it with `pnpm os:start` or `~/notice/notice start`.
- **The guide shows that no task service is connected**: connect Ntasks; see [Keep tasks in Ntasks](/guides/keep-tasks-in-ntasks).
- **The agent lists no task tools**. Check `get_task_guide` on the `notice` server. If it names an Ntasks service, reconnect the agent to that service and sign in there. If the service is unknown, wait for the installation to confirm it before filing.
- **The agent lists only the asset report tools, with no panel tools**: the Tower is running a version older than the one that serves every tool. Update it, or restart a development stack with `pnpm os:restart`.
- **The agent lists no tools**: send one message yourself. `curl -s http://127.0.0.1:5173/api/mcp -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"ping"}'` returns `{"jsonrpc":"2.0","id":1,"result":{}}`; any other response contains the error.

## Next steps

- [Tasks and agents](/concepts/tasks-and-agents)
- [Tasks](/tower/tasks)
