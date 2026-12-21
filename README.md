# Notice

<a id="noticeos"></a>

[![A sunlit desk beside a bay window overlooking the city and water.](docs/images/noticeos-bay-window.png)](https://www.notice.cx/bay-window.webp)

<div align="center">

<a id="your-startup-in-clear-view"></a>

## Product Harness

**Run your products with AI agents.**<br>
Connect your goals and product data, see which decisions need you and check whether a release helped.

[![CI](https://github.com/notice-cx/NoticeOS/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/notice-cx/NoticeOS/actions/workflows/ci.yml)
[![License: AGPL v3](https://img.shields.io/badge/license-AGPLv3-blue.svg)](LICENSE)

**[Documentation](https://docs.notice.cx/)** · **[Install](#install-with-docker)** · **[Try the demo](docs/start/try-the-demo.md)** · **[Contribute](CONTRIBUTING.md)**

</div>

![The Tower's Home page on a desktop browser and on a phone, with the synthetic demo's assets: October's revenue against its projection, yesterday's revenue and visitors, the data sources by asset and the open problems.](docs/images/tower-devices.webp)

*Some screenshots show an earlier release under the name NoticeOS.*

- **Know what needs attention.** See collection failures, unusual traffic and missing evidence.
- **See what makes money.** Compare recorded revenue and costs, with dates and coverage kept visible.
- **Keep work moving.** Track owners, blockers, approvals and completion evidence across projects.
- **Check what changed.** Review the follow-up evidence for a change. Completing work is not proof of a better outcome.

Missing data is shown as unknown, never as zero.

## How it works

![Notice collects reports in Postgres and displays them in the Tower and Wall. Agents read reports through Notice and work on tasks through a separate Ntasks connection.](docs/images/noticeos-how-it-works.svg)

Notice runs on your own machine as one Docker Compose stack. It reads each
source on a schedule, receives the nightly report your own product sends,
raises an alert when a day is unlikely to be normal, and keeps every row it
stores. [How Notice works](https://docs.notice.cx/concepts/how-noticeos-thinks)
describes the loop that uses those readings.

[![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![React 19](https://img.shields.io/badge/React-19-20232A?logo=react&logoColor=61DAFB)](https://react.dev/)
[![PostgreSQL 18](https://img.shields.io/badge/PostgreSQL-18-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![Docker Compose](https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white)](deploy/compose/README.md)

## The Tower and the Wall

The **Tower** is the web app. **Wall** is its TV view. **Portfolio** lists your **Assets**: websites, web apps (SaaS), and mobile apps. Each asset defaults to Website; choose its type when adding it or in Settings → Identity.

The [public demo](docs/start/try-the-demo.md) follows Trail Notes and Pinwell.
The screenshots below show the larger five-product simulator.

<table>
<tr>
<td width="50%"><img src="docs/images/tasks-flow.webp" alt="An epic on the Tasks page drawn as a graph: tasks in their states, with a moving dashed arrow from a task in progress to the task it blocks."><br><b>Tasks</b>: one board for people and agents. An epic is drawn as a graph of what blocks what.</td>
<td width="50%"><img src="docs/images/health-flow.webp" alt="How the System runs on the System health page: providers feed the collectors, the collectors fill the store, the store serves the Tower and Wall; the two parts at risk are outlined in amber."><br><b>System health</b>: how the System runs, with each part's state and any part with a problem outlined.</td>
</tr>
<tr>
<td width="50%"><img src="docs/images/tower-money.webp" alt="The Money page: October's revenue minus cost as the net, the month's days as bars, where the cost goes and each asset's revenue, share and net."><br><b>Money</b>: revenue − cost = net for the month, by day and by asset.</td>
<td width="50%"><img src="docs/images/tower-agents.webp" alt="The Agents page: tasks closed in seven days, eight weeks of velocity split by who closed them, each worker with its models and the week's ranking."><br><b>Agents</b>: who closed what, with which model, week by week.</td>
</tr>
</table>

![The Wall on a TV: the strip with the time and next meeting, the loop's five steps with their counts, the last 24 hours of problems, one row per asset, October's revenue and the live feed.](docs/images/wall-tv.webp)

The **Wall** fits one 1920×1080 screen and updates by itself. More screens are
in [the Tower's documentation](https://docs.notice.cx/tower/).

## Install with Docker

With only Docker on the machine (Docker Desktop or Docker Engine, on
linux/amd64 or linux/arm64), one line sets up a new installation:

```sh
docker run --rm ghcr.io/notice-cx/noticeos:main launcher | sh -s -- setup
```

Open **[http://127.0.0.1:5173/](http://127.0.0.1:5173/)**. Setup makes the
installation folder `~/noticeos` with its own secrets and starts Postgres, the
app and its backup worker as one Docker Compose stack, from main's newest
published image. The folder's launcher runs its commands:
`~/noticeos/noticeos status`, `logs`, `apply`, `update`.
[Install with Docker](docs/start/install-with-docker.md) covers the options,
the commands and updates.

To have your AI agent do it, paste this prompt into Claude Code, Codex or
Gemini CLI. The agent follows [Install with an agent](docs/start/install-with-an-agent.md),
sets up Notice, connects itself to it and hands you the steps that need your
accounts.

```text
Install Notice for me by following https://docs.notice.cx/start/install-with-an-agent
```

## Run from source

To work on Notice or build its image yourself, the machine needs:

| Requirement | Version or setup |
| --- | --- |
| Node.js | 26.15.0 (`.node-version`) |
| pnpm | 12.8.1 |
| Docker | A running local engine with Docker Compose |

From a clone on `main`:

```sh
pnpm install --frozen-lockfile
pnpm os:setup
```

Open **[http://127.0.0.1:5173/](http://127.0.0.1:5173/)**. Setup fetches the app
image published for `main` (or builds it when none is published), makes the
installation folder `~/noticeos` with its own secrets, starts
Postgres, the app and its backup worker as one Docker Compose stack, and points the `pnpm os:*` commands at it. It starts with no user
websites or provider accounts, and existing databases are never changed.

[Install from source](docs/start/install-from-source.md) covers the options;
[Run with Docker](docs/start/run-with-docker.md) covers the folder, changing a
setting with `pnpm os:apply`, moving a legacy installation into it with
`pnpm os:convert-legacy`, and updates. For an
existing installation, read the [upgrade policy](docs/reference/release-policy.md)
before changing its code or database.

## Get your first useful view

1. On **Home**, choose **Add your first product**.
2. Open the product's **Data sources** tab and connect a source.
3. Open **Overview** to see its first readings. Use **Tasks** for work and **Wall** for the TV view.

Add provider credentials in the product, where they are encrypted in the store.
Products that send their own metrics use the [report contract](docs/02-signal-contract.md)
and [bootstrap credential setup](docs/06-operations.md#bootstrap-secrets-vs-integration-credentials).

## One shared place for work

**[Ntasks](https://github.com/notice-cx/Ntasks) holds the tasks.** People and
agents coordinate the same tasks across Notice and the projects it manages,
with status, ownership, dependencies, approval gates and evidence. Connect an
Ntasks in **Settings** > **Task projects**
([Keep tasks in Ntasks](docs/guides/keep-tasks-in-ntasks.md)). New installations
list the System's task project there; Ntasks needs a project with the same
prefix, and [Connect a task project](docs/guides/connect-a-task-project.md)
covers making it and each website's project.

People sign in to Ntasks on the **Tasks** page.
[Connect your agent](docs/guides/connect-an-agent.md) to the Tower's `/api/mcp`
for reports and to Ntasks separately for task tools. You run the agent and
control release access in your repository and deployment service. Notice is
also designed to run agents for maintenance and shipping. That capability,
installable agent skills and hooks, and connections to Jira and Linear are
planned for future releases.

## Deployment status

| Installation | Use it for |
| --- | --- |
| [Standalone](#install-with-docker) | Your own assets, on a trusted network |
| [Docker stack](deploy/compose/README.md) | A prepared installation that keeps running in the background, from an image or a checkout's live source, controlled with `pnpm os:*` or its folder's `noticeos` launcher |
| [Docker demo preview](deploy/demo/README.md) | A shared, read-only demo with synthetic assets and ongoing simulated activity |

Standalone has no user login: anyone who can reach it can operate it. Keep it
behind an access proxy, VPN or private network.

The demo package runs the built app, Postgres and its own Ntasks on a Linux server or VM,
including Proxmox. Put its application port behind an HTTPS reverse proxy.
Visitors explore the same product and task model; they cannot change data or
connect real providers. Follow the demo guide for setup, updates and recovery.

Customer account hosting and invitation-based onboarding are not part of this
preview release. Checks that pass on a local machine do not show that a public
deployment works. See the [workspace ownership contract](docs/23-configuration-ownership.md),
[security policy](SECURITY.md) and [release policy](docs/reference/release-policy.md).

## Contribute

Read [CONTRIBUTING.md](CONTRIBUTING.md) for the code map, isolated tests and
review process. Use the public repository's issues and pull requests when
available; access to the maintainers' private task database is not required.
Report vulnerabilities privately through [SECURITY.md](SECURITY.md).

Useful references: [design docs](docs/README.md) · [operations](scripts/README.md) ·
[repository instructions](AGENTS.md).

## License

Copyright © 2026 Reindex Ventures LLC.

[GNU Affero General Public License, version 3](LICENSE) (`AGPL-3.0-only`).
See [third-party notices](THIRD_PARTY_NOTICES.md) for bundled software and assets.
