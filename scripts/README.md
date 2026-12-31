<!-- scripts-index:start -->

### Run the installation

| `pnpm …` | What it does | Runs |
|---|---|---|
| `os:setup` | Set up a new Notice installation on this Docker host and start it. | `scripts/os-setup.mjs` |
| `os:convert-legacy` | Convert a legacy installation, one that runs from Compose files of its own, into the installation folder layout, after you confirm the plan. | `scripts/os-convert-legacy.mjs` |
| `os:apply` | Apply your edits to installation.env to the running stack, after you confirm the plan. | `scripts/stack-apply.mjs` |
| `os:status` | Where the installation is, what runs, its health, the database's migrations, and whether main is ahead. | `scripts/stack-control.mjs status` |
| `os:logs` | Recent logs; `-- --follow`, `-- --lines N` or `-- <service>` narrow them. | `scripts/stack-control.mjs logs` |
| `os:start` | Start the stack: Postgres, then backup, then the app, each healthy first. | `scripts/stack-control.mjs start` |
| `os:stop` | Stop the app, then backup, then Postgres. | `scripts/stack-control.mjs stop` |
| `os:restart` | Restart the stack in the same order, waiting for each layer's health. | `scripts/stack-control.mjs restart` |
| `os:restart:noticeos` | Restart only the app, waiting for its health. | `scripts/stack-control.mjs restart noticeos` |
| `os:restart:backup` | Restart only the backup worker, waiting for its health. | `scripts/stack-control.mjs restart backup` |
| `os:restart:postgres` | Restart Postgres, with the app and backup worker stopped until it is healthy again. | `scripts/stack-control.mjs restart postgres` |
| `os:update` | Move the app to main's image, show the plan, and apply it after you confirm. | `scripts/stack-deploy.mjs` |
| `os:rollback` | Move the app back to the previous image, after you confirm. | `scripts/stack-deploy.mjs --rollback` |
| `os:migrate` | What is applied and pending; `-- --apply` applies it after you type the database's name. | `scripts/os-migrate.mjs` |
| `os:dev` | Run the app from this checkout's live source; edits refresh it. | `scripts/stack-development.mjs` |
| `os:prod` | Run the app from the prepared image it ran before. | `scripts/stack-development.mjs --disable` |
| `os:backup` | Run one backup now, inside the app container. | `scripts/stack-control.mjs backup` |
| `os:run-job` | Run one allowed local job with `--id <job-id>`, or fire one cron expression now. | `scripts/stack-control.mjs run-job` |
| `os:collect` | Collect one asset's report families now, with the collector the schedule runs; DataForSEO calls are billed. | `scripts/stack-control.mjs collect` |
| `os:capacity` | The store's size and growth per table; `-- --json` for the raw inventory. | `scripts/stack-control.mjs capacity` |
| `os:customer-check` | Check the prepared customer configuration in the app container before switching profiles. | `scripts/stack-control.mjs customer-check` |
| `os:customer-google-setup` | Temporarily serve the customer Tower on the host’s loopback address for Google sign-in. | `scripts/stack-control.mjs customer-google-setup` |
| `os:refresh-anomalies` | Re-evaluate current count alerts from stored reports, with no provider calls. | `scripts/stack-control.mjs refresh-anomalies` |
| `os:refresh-comparison` | Read every GA4 property's last-week activity comparison now instead of at its next hourly attempt; two Google requests per site. | `scripts/stack-control.mjs refresh-comparison` |
| `os:customer-archive` | Estimate scoped copies of the running standalone installation's historical archive. | `scripts/stack-control.mjs customer-archive` |
| `os:mcp` | The MCP server an agent on this machine starts, over stdio; at a terminal it prints how to connect it. | `scripts/stack-control.mjs mcp` |
| `os:codebase-report` | Measure one asset's codebase with the codebase report image and send the report to this installation's ingest. | `scripts/codebase-report.mjs` |
| `os:codebase-history` | Preview Git-history snapshots and release records offline; measure a pinned image, or explicitly import a prepared bundle. | `scripts/codebase-history.mjs` |

### Change the database

| `pnpm …` | What it does | Runs |
|---|---|---|
| `db:prepare-customer-roles` | Preview, enable or reverse the dedicated Postgres logins for a local customer workspace. | `scripts/customer-postgres-roles.mjs` |
| `db:new-migration` | Write the next numbered migration file. | `scripts/postgres-migrate.mjs new` |
| `db:adopt-owner` | Enroll the verified first owner of an explicitly selected standalone workspace. | `scripts/standalone-owner.mjs` |
| `db:provision-workspace` | Prepare a new local customer workspace and enroll its verified first owner. | `scripts/local-workspace-owner.mjs` |
| `db:try-migrations` | Run the migrations on a throwaway development database. | `scripts/postgres-migrate.mjs` |
| `db:try-tower` | Run Tower locally with a disposable standalone store or persistent customer workspaces. | `scripts/start.mjs` |
| `db:shadow-export` | Preview or export selected workspace evidence from a private offline PostgreSQL backup. | `scripts/customer-shadow-export.mjs` |
| `db:shadow-import` | Import a verified evidence bundle into an already activated private shadow. | `scripts/customer-shadow-import.mjs` |
| `db:shadow-target` | Prepare, enroll, activate or serve a separate local PostgreSQL target for the read-only customer shadow. | `scripts/customer-shadow-target.mjs` |
| `db:shadow-serve` | Serve one already activated local target without starting a job runner. | `scripts/local-customer-shadow.mjs` |
| `db:create-secrets` | Write the Postgres service's secret files, once, before the service's first start. | `scripts/postgres-secrets.mjs` |
| `db:seed-demo` | A throwaway development database filled with invented history. | `scripts/db-seed.mjs` |
| `db:consumers` | Which source reads and writes each table. | `scripts/postgres-docs.mjs --consumers` |

### Settings and credentials

| `pnpm …` | What it does | Runs |
|---|---|---|
| `config:apply` | Apply a config changeset in the operator's terminal. | `scripts/config-apply.mjs` |
| `config:seed` | Load the config documents into the store. | `scripts/config-seed.mjs` |
| `config:export` | Write the store's config documents into this installation's folder. | `scripts/config-export.mjs` |
| `creds:check` | Prove each credential the OS is using with one cheap real probe per lane. | `scripts/creds-check.mjs` |
| `creds:rotate-key` | Re-seal every stored credential under a new CREDENTIALS_KEY. | `scripts/creds-rotate-key.mjs` |

### Signals and imports

| `pnpm …` | What it does | Runs |
|---|---|---|
| `signals:collect` | Collect one asset's DataForSEO families now, instead of waiting for Monday — or its PostHog families, `--families 'posthog-*'`, with an optional fixed `--start/--end` window — or past days of the two GA4 visitor reports. | `scripts/signal-collect.mjs` |
| `signals:download` | Download the latest immutable raw-signal object for each selected report day. | `scripts/signal-dumps-download.mjs` |
| `signals:history` | The provider history as analytical files. | `scripts/signal-history.mjs` |
| `signals:scratch` | Estimate the temporary files left by interrupted report jobs for one asset. | `scripts/panel-scratch.mjs` |
| `signals:analyze-history` | The analysis, read from the history files. | `scripts/signal-history-analyze.mjs` |
| `signals:refresh` | Keep every rostered asset's panel dir current. | `scripts/signal-panels-refresh.mjs` |
| `signals:publish-insights` | Publish one compact executive snapshot into the store's presentation boundary. | `scripts/signal-insights-publish.mjs` |
| `signals:event-params` | GA4 event-parameter report for one asset: the manual companion to the daily GA4 archive lane, for event params the archive does not export. | `scripts/ga4-event-params.mjs` |
| `bing-ai:import` | Import Bing AI Performance exports from a shell; the Tower's Integrations page takes the same files. | `scripts/bing-ai-import.mjs` |
| `reclamation:import` | Load a campaign's static target CSV into the store's link-outreach targets, carrying whatever send state the campaign recorded elsewhere. | `scripts/reclamation-import.mjs` |
| `reclamation:open-targets` | An asset's OPEN link-outreach targets, written to the file the reclamation-match rule reads (`pnpm signals:analyze-history -- --reclamation-targets <file>`, scripts/signal-insights.mjs). | `scripts/reclamation-open-targets.mjs` |
| `mediavine` | The Mediavine publisher-portal client in the terminal: status, sites and a revenue sync for one site. | `scripts/mediavine.mjs` |
| `cost:import-inference` | Book a model provider's usage export into the ledger as inference costs. | `scripts/inference-cost-import.mjs` |
| `pulse:relay` | Relay a pull-mode asset's live pulse into the LOCAL ingest worker. | `scripts/pulse-relay.mjs` |

### Check the code and the screens

| `pnpm …` | What it does | Runs |
|---|---|---|
| `check:neutral` | Product code names no installation's own assets, accounts or clock. | `scripts/neutral-code-gate.mjs` |
| `tower:verify` | Open one Tower page on a throwaway server at desktop and phone sizes, fail on errors, and save two screenshots. | `scripts/tower-verify.mjs` |

### Tests

| `pnpm …` | What it does | Runs |
|---|---|---|
| `test` | Every workspace's unit tests. | `pnpm -r --if-present run test` |
| `test:scripts` | The root suite: every scripts/*.test.mjs. | `node --import ./scripts/script-tests-setup.mjs --test-global-setup=./scripts/scr…` |
| `test:demo-ntasks` | Test the public demo and local customer workspaces against separate instances of the pinned Ntasks release. | `node --import ./scripts/script-tests-setup.mjs --test-global-setup=./scripts/scr…` |
| `test:journeys` | The Tower's browser journeys. | `pnpm --filter @noticeos/tower run typecheck:journeys && pnpm --filter @noticeos/…` |

### The repository

| `pnpm …` | What it does | Runs |
|---|---|---|
| `lint` | Check structural ESLint invariants. | `eslint .` |
| `typecheck` | Typecheck every workspace. | `pnpm -r --if-present run typecheck` |
| `build` | Build every workspace. | `pnpm -r --if-present run build` |
| `prepare` | Remove broken shared pnpm package folders and install the repository's git hooks on `pnpm install`. | `scripts/after-install.mjs` |
| `generate` | Regenerate every committed file the code writes: the config docs, the command index and the design files. | `scripts/generate.mjs` |
| `project:prepare` | Prepare repository context only. | `scripts/project-context.mjs` |
| `ci:failures` | List what fails in CI on main and in the merge queue, one entry per failing case, with new and returning failures first. | `scripts/ci-failures.mjs` |
| `prs:unreviewed` | List the pull requests whose final commit no reviewer has read, so a change that merged during a CodeRabbit rate limit is reviewed later. | `scripts/review-gaps.mjs` |

Generated by `pnpm generate` from `package.json` and each script's header; `pnpm generate -- --check` fails when this block is stale.

<!-- scripts-index:end -->

# scripts/ — the commands

Every command this repo offers is a `package.json` script; the index above is
generated from that file and each script's own header, so it cannot drift from
the code. A script's `--help` or header comment says what its flags do. The
sections below hold only what a command cannot explain about itself: how the
installation runs, what a cron may catch up, how the store is migrated and
backed up, what the gates refuse.

# Prepare public source

```sh
node scripts/public-source.mjs --commit <full-commit-hash> --destination /absolute/new-public-source
```

The destination's parent must exist; the destination must be new and outside
the source checkout. The exporter reads only the exact committed blobs its
public source policy and [`public-source.settings.json`](public-source.settings.json)
select; dirty and untracked files, private installation records and Git history
are omitted, and `public-source.json` records the commit, file hashes and
executable modes. This prepares files only: it does not sanitize contents,
initialize a public repository, publish or deploy. Review the export for
private data and run the
[release qualification](../docs/reference/release-policy.md#qualify-a-release-candidate)
against that exact source before publication, which needs its own operator
approval.

# A new installation (`os:setup`) or a legacy one converted (`os:convert-legacy`)

```
pnpm install --frozen-lockfile
pnpm os:setup                           # → ~/noticeos, the Tower on http://127.0.0.1:5173/
pnpm os:setup -- --dir <folder>         # the installation somewhere else
pnpm os:setup -- --offsite <folder>     # finished backups handed to a synced folder
pnpm os:setup -- --build                # build main's image here instead of fetching the published one
pnpm os:convert-legacy                  # the stack .local/stack.json selects, moved into the layout after you type `convert`
pnpm os:convert-legacy -- --undo        # back to the stack as it was before
```

The committed `verifyDepsBeforeRun: error` setting makes `pnpm run` refuse
stale dependencies, so install first.

`scripts/os-setup.mjs` makes a new installation on any Docker host that has
Docker, Node and pnpm: an installation folder in the layout
`scripts/installation-layout.mjs` writes, two new data volumes, the stack
from `deploy/compose/stack.yaml` started, and `.local/stack.json` written
last. Its app image is main's published one, checked against this checkout's
source, or built here when none is published
([the image check](#merging-is-not-deploying-osupdate)). It is the
[fresh-install exception](../AGENTS.md#hard-invariants): it refuses existing
folder content, project containers, volumes or network, and an existing
selector, before it makes anything. The frozen schema, the one
workspace and the Notice task project are applied inside a one-off app
container (`scripts/os-setup-container.mjs`).

`scripts/os-convert-legacy.mjs` moves a legacy installation, one with Compose
files of its own, into the same layout. It prints a plan, copies the
installation's own folders, starts from the new folder and rewrites the
selector only once the stack is healthy; an app on live source returns to its
prepared image for the move and follows the checkout again afterwards. It
never changes the old files and never migrates. Both are described in the
[Docker guide](../deploy/compose/README.md).

# Prepare an asset repository's context

Follow [the task project guide](../docs/guides/connect-a-task-project.md), then from the
Notice checkout:

```sh
pnpm project:prepare -- --repo /absolute/project-checkout --check
pnpm project:prepare -- --repo /absolute/project-checkout --write
```

It writes the task instructions block into the project's `AGENTS.md`, and into
`CLAUDE.md` when one exists; it never initializes a database, changes
credentials, saves settings or calls a service, and refuses a project that
tracks `.beads` files or holds conflicting instruction blocks.

# The runner (`os-up`)

The app container runs one plain-Node supervisor, `scripts/os-up.mjs` (no
build step), started by `deploy/compose/entrypoint.mjs`. It brings up **one**
dev server hosting **both** Workers against Postgres and local R2 state, fires
the ingest crons, health-checks the stack's task hub, and takes a nightly
backup with an offsite copy (`config/host-backup.README.md`). Each
responsibility is a module under `scripts/runner/` with its own
`scripts/runner-<module>.test.mjs`. Running it directly on a host is not
supported; the `os:*` commands reach it through the stack
`.local/stack.json` selects ([Docker guide](../deploy/compose/README.md)):

```
pnpm os:status                # each service's state and health, the database's migrations, the app's commit
pnpm os:logs -- --lines 200   # recent redacted output (-- --follow to tail, -- <service> for one)
pnpm os:restart               # the whole stack, in dependency order, waiting for health
pnpm os:restart:noticeos      # only the app (also :backup and :postgres; Postgres restarts with the app and backup worker stopped)
pnpm os:capacity              # store size and growth per table, read-only
pnpm os:backup                # one full backup now (Postgres + R2 + hub, then offsite)
pnpm os:run-job -- "0 * * * *"   # fire the jobs scheduled on one cron expression now
pnpm os:run-job -- --id panel-refresh   # rebuild local research summaries now
pnpm os:collect -- --asset example.com --families posthog-events   # one asset's report families now
pnpm os:refresh-comparison    # every GA4 site's last-week comparison now, instead of at its next hourly attempt
```

`os:backup`, `os:run-job`, `os:collect` and `os:capacity` run inside the app container with
the runner's own environment. The container is `healthy` when the runner
reports itself healthy with a heartbeat at most 60 s old, its Tower ready and
its scheduler armed; a configured backup worker answers; and the Tower and
the ingest door both answer inside the container
(`deploy/compose/health.mjs`). Status never exposes credentials, addresses or
raw database errors.

### Run one local job now

`pnpm os:run-job -- --id <job-id>` runs exactly the named scheduled job inside the
app container through the running scheduler. The job must be registered in
`SCHEDULED_JOBS` and installed in that runner. Provider jobs, Portfolio briefing
and backups use their existing implementations; unknown IDs are rejected.
Backups retain the same worker admission as `pnpm os:backup`.
The existing quoted cron invocation continues to dispatch ingest schedules.

For example, after an approved collection, run
`pnpm os:run-job -- --id panel-refresh` to rebuild the summaries that `get_panel`
reads from already collected archives. This runs no other job and changes no
schedule. The job's existing implementation determines its work and prerequisites.

In the Tower, open **System health → Background operations → Local research
summaries**, then select **Run now**. Each supported job's detail page has the
same action; **Search review tasks** is under **Workflows**. The action displays
progress and the result, then refreshes execution history. The action is
available only when the installation's runner advertises the named job. A
deployment without manual execution support shows a disabled action; the
public demo remains read-only.

Manual execution refreshes saved settings first and rejects a paused job, a
job already running, unavailable settings, an unavailable runtime or shutdown.
Manual, scheduled, startup recovery and first-snapshot runs share the scheduler's
exclusion. Requests enter the supervisor through a private Unix socket in
`.local/runner-jobs.sock`; they start no second scheduler. Jobs keep their
existing execution records, workflow traces and error logs; manual runs are
marked **Manual**. Provider limits, caches, budgets and collection windows still
apply, and a manual run does not reschedule the next automatic run or add an
automatic retry. The command exits nonzero for rejection, failure or a skipped
run. If a caller disconnects or times out, an accepted job retains exclusion
until its execution finishes; check its history before retrying.

Bing AI Performance files imported on the Tower use the same socket to run
`panel-refresh` for the imported assets only. That run waits for one already in
progress instead of being rejected, and a scheduled run that comes due during it
runs after it.

## Shared configuration code

Every module under `scripts/` that browser, Worker or Tower TypeScript imports
is written as `scripts/<name>.mts`, and so are the shared modules in
`packages/contract/src/` and `packages/postgres/src/`. There is no compiled
copy and no build step: Node removes the types as it loads the file, and Vite,
Vitest and Wrangler compile it themselves. A change to a source is a change to
that one file.

- **Import it by its real name, `./x.mts`**, from every file. TypeScript, Vite
  and Wrangler also accept `./x.mjs` for it; Node does not
  (`scripts/typescript-sources.test.mjs` finds one).
- **Use only syntax Node can remove**: no `enum`, no `namespace` with code and
  no `constructor(readonly x: string)`. The typecheck refuses them.
- **Two TypeScript projects check the sources.** `tsconfig.config-contract.node.json`
  covers every one with Node's types. `tsconfig.config-contract.json` lists the
  portable ones, which the browser or a Worker imports, and gives them no
  Node types, so a `node:` import there is an error. The contract package's
  `typecheck` runs both.

## What it does

Frequencies are defaults; local schedules are changed in **System health →
Background operations → Edit schedule**.

- **One runner at a time** — it first checks whether the ingest door already
  answers; if so it starts nothing, prints the `lsof` naming the owner, and
  exits 3.
- **No migrations at startup** — supervision, restart, crash recovery,
  catch-up and `pnpm os:update` never invoke `pnpm os:migrate`; the
  fresh-install exception belongs only to `pnpm os:setup`.
- **Starts on its Postgres, or not at all** — it reads `DATABASE_URL` from
  the installation's secrets file and checks it as the application login,
  read-only (`scripts/runner/database.mjs`); an unusable address or a database behind
  this code's migrations writes one `REFUSING to start` line naming the fix,
  never the address, and exits 5.
- **Supervises one child** — the Tower's `vite` dev server, whose single
  workerd runtime hosts both Workers — restarting it if it dies and giving up
  loudly after 5 rapid restarts within 10 s of each other.
- **Health-checks the task hub** at startup, every 15 min and before every
  snapshot poll; it does not host it.
- **Photographs the task hub every minute** into the central store, which is
  what the Tower's `/tasks` board renders.
- **Schedules the ingest crons** and fires them at its own ingest door.
- **Nightly backup** at 04:00 UTC with host-configured retention, then an
  offsite copy.
- **Clean shutdown** on SIGINT/SIGTERM: stops the schedulers, group-kills the
  child (SIGTERM → SIGKILL), exits 0. The task hub outlives the runner.

Everything is echoed to stdout and appended to the combined runner log, read
through `pnpm os:logs`: secret shapes and the password in a connection URL
are scrubbed before they reach disk and again on read, a line is capped at
64 KiB, the log rotates at 5 MiB, and the scheduled-lane record retains 30
days. Tunable constants are the `CONFIG` block in `scripts/runner/config.mjs`.

## Scheduled job configuration

**Workflows** (`/workflows`) lists the built-in operator automations and
**System health → Background operations** (`/health/operations`) the
collection and maintenance operations, each with purpose, latest execution
state, hourly activity and a Schedule view. **Edit schedule** changes
frequency, local time or weekday, pauses a job, or restores its default,
previewing the next three runs and saving through the guarded config pipeline
with Undo; it creates no arbitrary commands and does not change Cloudflare's
deployed cron triggers. A **collection's** schedule is changed with the
collection: on the **Manage** panel of each Integrations connection that feeds
it (the job's `connections` in `scripts/scheduled-jobs.mts`), or in
**Settings → Data collection** for one no connection feeds.

Overrides live in the stored `config/constants.json` document at `/schedules`:
each known job id maps to `{ "enabled": true, "cron": "0 21 * * *", "timezone": "UTC" }`.
The IANA timezone defaults to UTC; editing timing saves the viewer's timezone;
pausing preserves the prior cron and timezone. Missing entries use the
defaults declared in `scripts/scheduled-jobs.mts`, which
`scripts/scheduled-jobs.test.mjs` holds equal to the ingest triggers and
runner configuration. The constants document must be seeded before scheduling
starts.

The runner reads the config store every 15 seconds and replaces only timers
whose settings changed; if the initial read fails no jobs are armed. Execution
traces are stored locally in `.local/logs/workflow-runs.jsonl`, bounded, with
allowlisted outputs only; whole-run verdicts also live in the 30-day job log,
and missing output is unavailable, never an invented zero
([doc 22](../docs/22-workflows-research-and-design.md)).

## Port map

| Service | Port | Notes |
|---|---|---|
| tower + ingest (`vite`) | **5173** in the app container | one workerd runtime hosting both Workers; published only on the host's `${NOTICEOS_TOWER_BIND}:${NOTICEOS_TOWER_PORT}`, `127.0.0.1` unless the installation chooses otherwise |
| ingest door | **8791** in the app container | a second loopback listener from `apps/tower/vite/runner-door.ts` serving the ingest's routes and cron fires; never published, because the scheduled endpoint is unauthenticated |

The port constants are the `CONFIG` block of `scripts/runner/config.mjs`;
`os:run-job` reads the same constant, and the runner passes the door address
to the dev server as `OS_UP_INGEST_DOOR_HOST` / `OS_UP_INGEST_DOOR_PORT`.

## One runtime

The ingest is an **auxiliary Worker** inside the Tower's dev runtime
(`auxiliaryWorkers` in `apps/tower/vite.config.ts`); one runtime owns local R2
persistence and one runner fires schedules.

- **One runtime, one listener.** The ingest gets a second listener bound to
  loopback, the "ingest door", which the same `vite` process opens on 8791; a
  request there reaches the ingest Worker through the Tower's private `INGEST`
  Service Binding.
- **The boundary is the kernel, not a header.** The door marks the requests it
  created, a guard strips that mark off every other request, and the lane is
  compiled out of a production build (`__RUNNER_LANE__`;
  `apps/tower/test/runner-door.test.ts`, `runner-door-e2e.test.ts`).
- **Debugging it:** `curl http://127.0.0.1:8791/api/runner/scheduled` should
  answer `400 cron_required`; `403 runner_lane_loopback_only` means the mark
  is not reaching the Worker.

- **The scripts go through the door.** A `wrangler … --local --persist-to`
  shell-out starts a second workerd over the same file, so every script that
  needs the store reaches it via `scripts/ingest-door.mjs`;
  `scripts/no-second-runtime.test.mjs` fails on a script that grows the habit.

What to do when one of these checks fails:
[Runtime log lines](../docs/operate/troubleshooting.md#runtime-log-lines).

Standalone has no user login: anyone who can reach the Tower can read and
change its data. Inside the container the Tower listens on the container
interface so Docker can forward the published port; the Compose port binding
keeps the host side on `127.0.0.1` unless `NOTICEOS_TOWER_BIND` in
`installation.env` names `0.0.0.0` or another IPv4 address, and the ingest
door is never published.
Vite's host check stays enabled (`apps/tower/vite/allowed-hosts.ts`; an
operator-managed alias goes in `TOWER_ALLOWED_HOSTS`) and is not user
authentication.

### Standalone access through an SSH tunnel

Use an operator-managed SSH endpoint with verified host keys and public-key
login whose account permits local forwarding only to the Tower's loopback
port (`NOTICEOS_TOWER_PORT`; 5173 below), as `127.0.0.1:5173`
(`AuthenticationMethods publickey`, `PasswordAuthentication no`,
`KbdInteractiveAuthentication no`, `AllowTcpForwarding local`,
`PermitOpen 127.0.0.1:5173`, `GatewayPorts no`, `MaxSessions 0`); Notice
does not configure the machine's SSH service.

```sh
ssh -NT -o ExitOnForwardFailure=yes -L 127.0.0.1:5173:127.0.0.1:5173 account@os-host
```

Open `http://127.0.0.1:5173` in that client's browser; the local forward must
also bind only to loopback. The disposable proof is an opt-in of
`scripts/runner-database.test.mjs` (`NOTICEOS_TEST_ACCESS_TUNNEL=1` with
`NOTICEOS_TEST_SSH_ROOT`), and it qualifies this recipe only.

## One runner at a time

Two runners is a billing event: both arm the same `triggers.crons` and fire
at `127.0.0.1:8791`, so whichever ingest is bound there runs every schedule
twice. The runner therefore probes the door first and refuses with exit code
**3** (2 is "bad flags") if anything answers, printing
`lsof -nP -iTCP:8791 -sTCP:LISTEN`; the dev server likewise exits if it cannot
bind the door. `os:backup` and `os:run-job` run beside the runner in the same
container and arm nothing. The guard is the bound socket, not a pidfile,
because a socket cannot go stale.

## Cron behavior

- The cron list is read from `workers/ingest/wrangler.jsonc` `triggers.crons`
  once, at startup, from the code the runner runs: a new cron arrives with the
  next `pnpm os:update` (or `pnpm os:restart` when the app runs live source),
  and `pnpm os:run-job -- "<expr>"` fires one by hand meanwhile.
- Default expressions run in UTC; stored overrides can name an IANA timezone
  via [`croner`](https://www.npmjs.com/package/croner).
- On each occurrence the runner fires
  `GET http://127.0.0.1:8791/cdn-cgi/handler/scheduled?cron=<url-encoded-expr>`;
  the door calls the ingest Worker's `runScheduled(cron)` over the Service
  Binding, the same dispatch table as the deployed `scheduled()` handler
  (`workers/ingest/src/dispatch.ts`). A non-200 or fetch failure is an ERROR
  line and never crashes the runner.
- The Tower runs its own steps of the same tick on the hourly fire
  (`apps/tower/worker/tower-cron.ts`); a deployed Tower runs the same function
  from its own cron trigger.
- While the runtime is down a due cron is skipped and recorded; the next
  runner start runs the bounded recovery pass below.

### Bounded catch-up after downtime

The job-run record is the cursor. For each lane the runner compares its latest
recorded firing (any outcome) with the schedule's most recent obligation in
its saved timezone; if the obligation is newer and inside the lane's window,
it fires exactly once (`CRON_CATCHUP_POLICIES` in `scripts/job-runs.mjs`):

| Lane cadence | Recovery window | Behavior |
|---|---:|---|
| 15-minute counters + Google signals | 1 hour | one current refresh, never a tick-by-tick replay |
| Hourly freshness, operator notifications, panel review | 2 hours | one latest reconciliation |
| Daily ingest lanes (including the PostHog archive), panel refresh, backup | 36 hours | one latest daily obligation; trailing-window collectors store an unchanged window as `unchanged` |
| Mediavine (`10,30,50 * * * *`) | 36 hours | checks the cutoff and stored coverage; requests a report only when due |
| AdSense (`35 16 * * *`) | 36 hours | refreshes the previous and current months through yesterday |
| Weekly DataForSEO collection | 8 days | one missed weekly collection |

The pass is sequential, cheapest cadence first, so a reboot is not a provider
burst; it holds only the lanes in its own plan and every other lane ticks
normally. A recorded failure counts as a firing. Hub health and the portfolio
snapshot already run at startup and are not replayed. Unknown cron
expressions are excluded (the ingest refuses one as `unknown_cron`, which
`pnpm os:run-job` prints with the expressions it does run). Manual migrations,
seed/config apply, restore, kill-switch, app update, auth/billing/consent,
analytics-pipeline edits, holdout changes and guardrail edits are not
catch-up lanes at all.

Separately from startup recovery, a failed firing of the weekly DataForSEO
collection is fired once more ten minutes later (`retryAfterFailureMs` in
`CRON_CATCHUP_POLICIES`). Its due planner then collects, and pays for, only the
families the failed firing left missing. Every other lane waits for its next
regular tick after a failure.

> ⚠️ Cron firing only happens while the app container runs. Its
> `restart: unless-stopped` policy brings the runner back after a crash or a
> reboot; a stack stopped with `pnpm os:stop` fires nothing until
> `pnpm os:start`.

## The task service

An installation's tasks live in Ntasks
([Keep tasks in Ntasks](../docs/guides/keep-tasks-in-ntasks.md)); the stack
runs no task database. The runner's task lanes, each a module under
`scripts/runner/` with its cadence in `CONFIG`, run only while Ntasks is
connected. With none connected, or while the ingest has not said whether one
is, each lane records a skip and reads or changes nothing:

- **The snapshot poller** (every minute, `taskPollCron`) reads Ntasks's change
  feed and the boards it names, and files one `POST /api/task-snapshot`
  through the ingest door
  ([how the snapshot stays current](../docs/guides/keep-tasks-in-ntasks.md#how-the-snapshot-stays-current)).
- **Task service health** (`taskServiceCheckCron`) records whether a task service
  is connected.

### The panel-review filer

Hourly (`panelFilerCron`), while Ntasks is connected, the runner asks the
ingest what landed (`GET /api/serp-panel-landings`) and, once the asset's
published panel `freshness.json` holds that collection day, files one
`panel-review` task in the asset's Ntasks project, due seven days later, with
`noticeos_panel_asset` / `noticeos_panel_date` metadata. Identity is (asset,
collection day), re-derived every pass from the project's own tasks, so there
is no state file and no duplicate; every failure path writes nothing. Close the task after recording
the evidence version, coverage, and up to three recommended actions. A review
can conclude that no action is warranted. See
[`config/serp-panel.README.md`](../config/serp-panel.README.md).

# Hosted runtime

## The MCP endpoint

**One MCP connection.** The demo deployment answers `POST /api/mcp`
([`hosted-mcp.mts`](hosted-mcp.mts)) with every Notice tool:
`list_workspaces`, `get_task_guide`, the task tools, which it runs in the
demo's own Ntasks as a visitor, and the Tower's read-model tools
([`read-model-tools.mts`](read-model-tools.mts)). A standalone installation
serves the same endpoint with no task tools: its tasks live in Ntasks, whose
own MCP endpoint serves them. Every tool but
`list_workspaces` and `get_task_guide` takes a `workspace` argument, checked
against the person's membership and role on each call
([`mcp-protocol.mts`](mcp-protocol.mts) is the transport). `get_task_guide`
returns the task workflow and rules as Markdown with a version, opening with
the dated lines of `WHATS_CHANGED`, and `list_workspaces` returns the same
version as `guideVersion`; the server's instructions are built from the same
lines (`taskGuide` and `taskInstructions` in
[`hosted-task-mcp.mts`](hosted-task-mcp.mts)). On a standalone installation
the guide names Ntasks's endpoint, or that no task service is connected, and a
task tool a client listed earlier is refused with the same sentence. A hosted
workspace has no task service and lists no task tools.

**Agent sign-in** ([`agent-access.mts`](agent-access.mts)). The MCP endpoint
is an OAuth 2.1 protected resource whose authorization server is
`<origin>/api/auth`: the agent registers dynamically, the person allows it on
the Tower's `/agent-access` page, and a PKCE exchange yields a one-hour access
token and a 30-day refresh token. Scopes `tasks:read`, `tasks:write` and
`evidence:read` map to `tasks.read`, `tasks.write` and `evidence.read`; none
reaches `tasks.decide`, membership or a protected operation, and the person's
role in each workspace bounds the token. Applying `0014_agent_sign_in.sql`
and serving agent sign-in on a public origin are operator steps.

## Hosted runtime composition and recovery

Hosted operation uses explicit server composition; the `os:*` commands
remain standalone adapters. The
[portable demo preview](../deploy/demo/README.md) serves compiled assets and
composes the real Worker, task and simulator handles behind an HTTPS proxy.
Neither entry starts a general hosted scheduler. The deployment owns:

| Component | Server-owned composition and lifetime |
| --- | --- |
| Compiled demo server | [`startHostedDemoServer`](hosted-demo-server.mts) verifies its built artifact inventory and owns Worker, task and simulator lifetimes; [`hosted-demo-setup`](hosted-demo-setup.mts) prepares only new, empty synthetic stores. |
| Scheduled jobs | [`startHostedScheduler`](hosted-scheduler.mts): up to 64 workspace bindings; `close()` stops timers and awaits resource retirement. |
| Persistent demo | [`startHostedDemo`](hosted-demo-runtime.mts): one seeded scenario/workspace, one tick at a time. |

There is no general HTTP provisioning route or environment fallback, and no
`wrangler deploy`, DNS, remote cron or journal-reset command is implied. The
public demo profile and its private simulator are separate handles; the demo
Tower receives `NOTICEOS_DEMO_ACTIVITY_SERVICE_ID` and
`NOTICEOS_DEMO_SCENARIO_HASH` from that composition, never a browser input.
Before starting a prepared composition the operator establishes that
both Worker configurations and the native runtime select the same server
profile and origin (binding names from [`PRODUCT_ENV`](product-env.mts));
that schema and narrow role grants were prepared through the separately
approved maintenance path, with distinct operational, identity,
task-directory and service-grant connections; that task allocations match the
directory and catalog; and that scratch, Worker state and object archives
have explicit deployment custody (physical backups may hold multiple tenants
and cannot become customer downloads). Remote transport, public login and
shared-host backup/restore must be qualified for the exact target before
activation; the [standalone backup procedure](#backups--restore) does not
certify a shared hosted restore.

### Journal inspection and uncertain effects

Workflows exposes the selected workspace's persisted attempts and scheduler
status; a fresh heartbeat means the publisher is current, not that an external
step succeeded, and status older than 45 seconds is stale. The journal records
workspace, lane, occurrence, service, definition/input digests and bounded
output, never raw secrets.

| Recorded state | Meaning and supported response |
| --- | --- |
| `succeeded` | recorded checkpoints are complete; the occurrence does not execute them again |
| `busy` | another live occurrence lease owns dispatch; never invent a different occurrence id |
| `retryable` | the failed step has no uncertain outside effect; the same input may resume within the five-attempt bound; committed checkpoints are not repeated |
| `blocked` | admission refused; restore the approved authority or leave the work blocked |
| `uncertain` | an outside effect or its acknowledgement may have happened; automatic replay is refused |
| `exhausted` | the attempt limit or an unrecoverable state halted work; not a successful skip |

An outside step records its start before dispatch, so an interruption cannot
prove that no effect occurred, and there is no reset, erase or replay command
for uncertain or exhausted occurrences: retain the journal, halt the affected
activity, and obtain a separately reviewed recovery plan. The runner aborts a
step at 30 seconds; demo catch-up is bounded to seven owed dates per tick and
never contacts a real provider.

## Backups & restore

`scripts/host-backup.mjs` owns the operation; `pnpm os:backup` runs it now and
the runner nightly at 04:00 UTC. A run fails if any required store, restore
instruction, local publication, configured offsite handoff or cleanup fails;
one store's failure never prevents attempting the others; a concurrent attempt
fails before copying. [Backup terminology](../CONTEXT.md#backup-evidence)
distinguishes a set, the run, the handoff and restore verification.

- **Postgres:** a custom-format `pg_dump` to
  `.local/backups/<YYYY-MM-DD>/noticeos-database.dump`, mode 0600, through
  the declared `<home>/postgres/profile.json` Compose project; it never
  discovers a project, starts a service or applies a migration
  ([profile and restore contract](../db/postgres/host/README.md#backup-and-restore)).
- **R2:** `.wrangler/state/v3/r2/` is copied into `<date>/report-files/`:
  blobs as plain copies, SQLite metadata through `sqlite3`'s online-backup API (opened read-write because a WAL database cannot be read
  without its `-shm` index; never `?immutable=1`, which exits 0 on a snapshot
  missing committed data). A blob with the same bytes as the copy in the newest
  earlier set is a hard link to that copy (`backup-report-files.mjs`), so a set
  adds only the blobs that arrived since; where a link fails, the blob is copied.
  Each kept file is read back and compared with its source.
  `<date>/report-files.sha256` lists every file's SHA-256, and `backup.json`
  records the number of files, their size and the list's SHA-256.
- **Tasks:** while Ntasks is connected, the export the runner takes from it
  for this run goes to `<date>/ntasks-tasks.json`; with no task service
  connected the set records that it has no tasks.
- **RESTORE.md:** every dated dir carries a generated `RESTORE.md`: what the
  snapshot is, how each store's half went, how to restore each one.
- **Asset databases:** each asset's exports go to `<date>/asset-databases/<asset>/`,
  a folder named by the asset's id. Approved `assetBackups` entries run each
  checkout's fingerprinted `backup:prod` task into `*.sql.gz` there, and each
  Cloudflare D1 target from **Integrations** exports into `<database>.sql.gz`
  with `<database>.receipt.json` beside it. `<database>` is made from the
  database's saved name, or is the database's id
  ([asset database file names](../docs/operate/backups-and-restore.md#asset-database-file-names);
  [setup and task contract](../config/host-backup.README.md#asset-production-exports)).
- **Earlier names:** a set saved before these names holds
  `postgres/noticeos.dump`, the folder `r2/` with the stored files unpacked,
  `ntasks/backup.json`, `assets/<asset>/*.sql.gz` and
  `cloudflare-d1/<account>/<database id>/export.sql.gz` with `receipt.json`.
- **Same-day reruns:** a complete set never replaces another complete one. The
  first set of a UTC day is `<date>`; each later complete one is
  `<date>-<HHMMSS>`, its start time in UTC. When the clock went back and that
  name would not sort after the day's newest set, the name is one second after
  that set's instead, so the complete sets of a day sort by age;
  `backup.json` keeps the start time. After `235959` the names count on from
  `235960` to `235999`. A day keeps its three newest complete sets. A complete set replaces an incomplete `<date>`, which is kept at
  `.backup-previous-<date>` until the replacement succeeds. It is saved beside one
  that is damaged or that holds archived table files it lacks, and beside any in a
  folder where a disk or permission error stopped the cleanup. An incomplete set
  replaces nothing.
- **Offsite:** the finished dir is copied into
  `<offsiteBackupDir>`, the folder named in the installation's `host-backup.json`
  ([`config/host-backup.README.md`](../config/host-backup.README.md)); the
  product default names none. The set's name there can differ from the
  local one when the two folders hold different sets of that day; the backup
  report lists both paths. `report-files/` is packed into one
  `report-files.tar.gz` there (`backup-archive.mjs`), so a sync folder uploads
  one file for the store and the copy needs no other set. The handoff fails when
  a packed file differs from `report-files.sha256` or the archive does not read
  back complete. That copy's `backup.json` records the archive's size and
  SHA-256. A completed handoff proves the local copy, not remote synchronization or a restore.
- **Retention:** after a complete run and handoff, rotation applies to whole
  dated sets in both trees; host settings can keep daily and weekly complete
  sets, else the 30-day cutoff applies. It counts days, not sets. In the offsite
  tree it counts and removes only sets that this installation made
  (`.local/backup-offsite-sets.json`). Failed stages
  block rotation of older days. The limit of three sets a day applies to the
  local tree as soon as a complete set is saved, even if its handoff then fails.


**Restore drill** — restore a completed set into isolated stores first:
prepare the Postgres roles and an empty owner-owned database, then restore its
dump without applying the migrations first
([Postgres procedure](../db/postgres/host/README.md#backup-and-restore));
unpack `report-files.tar.gz` with `tar -xzf` when the set holds one, run
`sha256sum -c report-files.sha256` in the dated folder, and copy the contents of
`report-files/` as a complete tree without stale SQLite sidecars (older sets hold
the archive without that list, or the folder `<date>/r2/`); and
reconcile rows, ledger totals and archive references before enabling the app.
Each store's snapshot is consistent on its own, not as one transaction.
Replacing live stores requires explicit operator approval and a stopped
runner. The set's `RESTORE.md` names the Ntasks command that loads
`ntasks-tasks.json` into a new store copy.

To put one customer of a Cloud server back to a backup while the others keep
running, follow
[Bring back one customer's workspace](../deploy/cloud/restore-one-customer.md).
A backup from before a deletion brings the deleted customer back:
[delete them again](../deploy/cloud/delete-a-customer.md#after-a-restore-of-an-older-backup).

## Merging is not deploying (`os:update`)

A production app runs a prepared image, so a merge to `main` changes nothing
that runs. `pnpm os:update` (`scripts/stack-deploy.mjs`) is the step after a
verified merge:

1. **Prepare**, with services still running: take `main`'s image, labelled
   with its revision, source manifest and Postgres schema fingerprint, and
   write a private, content-addressed plan beside the selector. The image is
   the one CI publishes for every `main` commit that passes CI
   (`ghcr.io/notice-cx/noticeos:<commit>`, `.github/workflows/release-image.yml`),
   used only when its labels match the commit, the schema and the hash of the
   public build inputs this checkout prepares for that commit; a mismatch
   refuses and names `-- --build`. With nothing published for the commit, or
   the registry unreachable, it builds the image here from the allowlisted
   public source and says why; `-- --build` always does. If `main` carries
   a migration the database has not applied, it stops before taking an image
   and names `pnpm os:migrate`; if `main` changes the Postgres roles, that is
   operator maintenance.
2. **Confirm**: it prints the plan and applies it after you type `update`.
   Without a terminal it prints `pnpm os:update -- --apply <plan>` instead.
3. **Apply**: recreate only `noticeos`, with no dependency restart, pull or
   migration, and wait up to 90 s for health. A failed wait restores the
   previous image by itself while the stores and mounts still match.

`pnpm os:rollback` is the same flow back to the recorded previous image, and
is refused across a schema change. `pnpm os:status` shows the commit the app
runs and whether `main` is ahead. The full contract, including the image-only
build and recovery journals, is the
[Docker guide](../deploy/compose/README.md#update-the-app-from-main).

`pnpm os:dev` instead runs the app from this checkout's live source, so UI and
Worker edits refresh without an update; `pnpm os:prod` returns to the image it
ran before, and `pnpm os:update` refuses while development is on
([mounted-source development](../deploy/compose/README.md#follow-a-checkout-during-local-development)).

### Agent recovery contract

1. Run `pnpm os:status`. Do not infer health from a listening port. The app
   is `healthy` only when its runner, scheduler, Tower and ingest door all
   pass the container's health check.
2. Run `pnpm os:logs -- --lines 200`; add `-- --follow` only while
   reproducing, and name one service to narrow it.
3. `pnpm os:restart` is safe for ordinary runner/Tower code already authorized
   by the task: it restarts the stack in dependency order, waits for each
   layer's health, and stops at the first failure. Ask the operator first for
   a forever-forbidden surface or a possibly unapplied migration. Merged work
   reaches a production app only through `pnpm os:update`, under the same
   rule.
4. `pnpm os:migrate -- --apply` is never an agent's step. `pnpm os:start`,
   `pnpm os:stop`, `pnpm os:apply`, `pnpm os:dev`, `pnpm os:prod` and
   `pnpm os:rollback` are operator-directed.

## Notes

- `.local/` (the stack selector, logs, backups, update plans) is runtime state: git-ignored,
  never committed.
- **The root suite never reads the checkout's own `config/`.**
  `pnpm test:scripts` preloads `scripts/script-tests-setup.mjs` into every
    `scripts/*.test.mjs` process, where any read of `config/` is refused; a
  test uses the frozen copies in `scripts/fixture-config/` or a temp repo,
  with the exceptions listed in
  [`test-config-isolation.mts`](test-config-isolation.mts). Run one file with
  the same preload:
  `node --import ./scripts/script-tests-setup.mjs --test scripts/<name>.test.mjs`.
- **No unit test runs a Worker on the checkout's `.dev.vars`.** Wrangler
  reads local secrets from beside the config it is given, so test Workers get
  their configs copied into a new, empty folder
  ([`worker-config-folder.mts`](worker-config-folder.mts)).
- **Every Vite dev server a test starts goes through
  [`test-vite-server.mts`](test-vite-server.mts)**, whose close waits for the
  dependency optimizer; `test-vite-server.test.mjs` fails on a file that
  imports Vite's `createServer` without it.
- **In a test, never pick a port and hope that it stays free.** Between closing a
  probe and using its number, another process can take the port. Listen on
  port 0 and read the number from the server; when the code under test takes
  the number from its settings, use
  [`test-kernel-port.mts`](test-kernel-port.mts).
- **No literal NUL byte in source.** One inside a string makes BSD grep
  classify the file as binary, so a plain `grep -n` finds nothing in it; write
  the escape `\0` (`scripts/grep-visible.test.mjs`).

---

# Database migrations

Postgres is the only operational database.

## Bringing the database up to date (`os:migrate`)

`pnpm os:migrate` (`scripts/os-migrate.mjs`, over the engine in
`scripts/postgres-apply.mjs`) applies `db/postgres/migrations/` to the
installation's own Postgres database. It finds the database itself: the stack
selector `.local/stack.json` (or `--config`) names the Compose files, and the
owner's address is `owner.url` beside the owner's secret file in the stack's
resolved declaration (or in `--secrets <folder>`). From the stack it connects
on the port Compose publishes Postgres on, so a port moved with
`pnpm os:apply` keeps working; `owner.url` keeps the port it was first
written with. It is operator-only; nothing else ever applies a migration, and
neither restart, apply nor update does.
`pnpm os:status` and `pnpm os:update` only read which migrations the database
has, over the Postgres container's own socket, so they need no address.

```sh
pnpm os:status                # what runs, whether main is ahead, whether the database is behind
pnpm os:backup                # a backup you can restore
pnpm os:migrate               # only reads: what is applied, what is pending
pnpm os:migrate -- --apply    # shows the plan, asks for the database's name
pnpm os:update                # then move the app to main
```

The app keeps running while you migrate: migrations are additive unless the
release's own instructions say otherwise
([release policy](../docs/reference/release-policy.md#upgrade-an-existing-installation)).
It runs the development command's own code (`pnpm db:try-migrations`,
development databases only) with the same lock, single transaction and
per-file hashes, refuses a development database, asks for the database's
name, runs as `noticeos_owner` only, and applies only migrations
`db/postgres/frozen-migrations.sha256` lists; nothing at runtime, restart or
update can load it (`scripts/postgres-migrate.test.mjs`).
`pnpm os:migrate -- --bootstrap --slug main --name "My portfolio"` creates the
installation's one workspace, once. The rest is in
[db/postgres/README.md](../db/postgres/README.md#applying-it-to-an-installations-own-database).

## Prepare the Postgres logins on the existing local stack

`db:prepare-customer-roles` prepares the three dedicated logins for the selected
local Compose project. The platform login is for enrollment. The identity and
service grant logins are for customer mode. The command leaves active or
independently prepared credentials in place and stops if it finds them.

1. Replace the example paths with the absolute stack selector and a new plan
   directory under an existing private folder. `prepare` previews the target
   and writes a copy of the host access file and the new credentials into the
   plan.

   ```sh
   role_stack=/absolute/path/to/stack.json
   role_plan=/absolute/private/folder/customer-role-plan
   pnpm db:prepare-customer-roles -- prepare --config "$role_stack" --plan "$role_plan"
   ```

2. Verify a complete, restorable backup using the existing procedure. Review
   the target project, the three roles and the private plan before requesting
   approval for changes to the installation.

3. If `privateMountPrepared` is `true`, the original stack uses a checkout
   template. After approval, use the plan's `stack.with-private-hba.json`
   as the explicit selector for `pnpm os:apply`. The resulting Postgres bind
   starts with the original rules. The apply plan shows the Postgres service
   recreation and dependent service restart. Keep the original selector.
   Set `role_stack` to the staged selector for subsequent stack commands.
   An installation with its own HBA file keeps using its existing selector.

4. Replace `your-compose-project` with the name from the preview. Apply,
   then read back all three logins. This
   updates only the selected database's dedicated roles and adds a SCRAM rule
   for those roles on its directly connected networks. The command reloads
   the file in the existing bind and checks the local logins. It turns the
   logins on only after PostgreSQL can read the changed file, which can take
   Docker half a second or longer on a Mac. If the file does not arrive within
   10 seconds, the command stops, turns nothing on and takes the new rule out
   of the file again. If interrupted, use `status` and retry the same reviewed
   plan. Do not generate different credentials for a partially applied plan.

   In the answer of `status`, `logins` says whether each login works now.
   `roleStates` says whether it is `on`, `off`, or has `other` access that this
   plan did not give, and `ruleInFile` says whether its rule is in the file.
   Logins that are `on` with their rule in the file can work after the next
   restart, even if they do not work now: retry `apply`, or use `rollback`.

   ```sh
   role_project=your-compose-project
   pnpm db:prepare-customer-roles -- apply --config "$role_stack" --plan "$role_plan" --confirm "$role_project"
   pnpm db:prepare-customer-roles -- status --config "$role_stack" --plan "$role_plan"
   ```

5. Read `credentials.json` privately. Use the loopback URLs for the enrollment
   command on the host. Use the identity and service grant internal URLs for
   the customer application. Keep the platform credential in the operator plan.

To reverse this preparation after separately approving the rollback, return the
app to standalone and close sessions using the new logins. Then run the
following with the same plan and selector. Rollback removes the access added
by the plan, reloads the original HBA and verifies the three new logins are
closed. It keeps the original database, stored data and old credentials. If a
private mount was added, an approved `os:apply` using the saved original
selector returns to the original mount afterward.

```sh
pnpm db:prepare-customer-roles -- rollback --config "$role_stack" --plan "$role_plan" --confirm "$role_project"
pnpm db:prepare-customer-roles -- status --config "$role_stack" --plan "$role_plan"
```

## Enroll the owner of an existing standalone workspace

`db:adopt-owner` prepares a selected existing workspace for customer sign-in.
Before migration `0040`, confirm the workspace address (`noticeos.workspaces.slug`)
on the authorized restored copy. From the repository root, replace `main` with
the exact saved address in this offline check.

```sh
node --input-type=module -e 'import { customerAddress } from "./scripts/identity-protocol.mts"; if (!customerAddress(process.argv[1])) throw new Error("Reserved or invalid workspace address")' -- main
```

Stop if the check fails or the address needs to change. Names such as `demo`
and `system` are reserved. Migration `0040` makes the address permanent.
The workspace display name can still change.

Apply the standalone owner handoff migration through the approved operator
migration procedure before enrollment. The command uses the specified local database
and workspace UUID. It keeps the workspace active and preserves its reports
and configuration. Preparation works only for one active standalone
workspace without an owner or other customer authority.

**Enroll the owner before adding another workspace.** On a new host, first
[restore the standalone backup](#backups--restore) into an empty destination.
Check the original workspace ID, product history, report files and settings.
`db:adopt-owner` enrolls the owner of that workspace. It does not copy data.
Both preparation and activation require exactly one workspace in the database,
including inactive workspaces in the count. Finish activation and verify sign-in
before creating the demo or inviting another customer into a new workspace.
Keep collection on one host at a time and retain the original installation for
recovery.

Supply an absolute path to an operator-owned, mode `0600` JSON plan. Set
`format` to `noticeos-standalone-owner/1` and provide `workspaceId`,
`intendedEmail`, `trustedOrigin`, `platformDatabaseUrl`, `identityDatabaseUrl`,
`identitySecret` and `ntasks`. The two connection URLs name the same database
on `postgres` or loopback, using `noticeos_platform` and `noticeos_identity`
respectively. Keep the platform login in the operator plan. Keep the identity
secret consistent with the intended customer deployment. Set `trustedOrigin`
to the exact address the owner uses. On a home-network Tower it matches the
private customer declaration’s `towerOrigin`. Existing Compose
stores require operator-approved login, connection and host access for those
roles and for the customer runtime's `noticeos_service_grant` role. Use local
database access and dedicated credentials for each role. In `ntasks`, give
`origin`, `workspaceId` and `projectId`. Provide the Ntasks service token on
standard input to `activate`. It needs write access to exactly that project.

Set `mailDelivery` to the filename of the private SMTP relay file beside this
plan. Customer sign-in and enrollment can use the same relay file. Existing
plans can use `mail` with `sendmail`, the absolute path to a configured transport,
and `from`, the sender's address. Use one sender and provide the code received
by the intended owner on standard input to `verify-code`.
[Configure the relay file](../deploy/compose/README.md#deliver-sign-in-codes-to-an-inbox).

```sh
pnpm db:adopt-owner -- prepare /absolute/private-owner-plan.json
pnpm db:adopt-owner -- send-code /absolute/private-owner-plan.json <enrollment-id>
pnpm db:adopt-owner -- verify-code /absolute/private-owner-plan.json <enrollment-id>
pnpm db:adopt-owner -- activate /absolute/private-owner-plan.json <enrollment-id>
```

Use the enrollment ID from `prepare`. Repeating preparation with the same
pending plan returns the same ID. After expiry it creates a new enrollment,
which requires a new email code. `activate` verifies the project and publishes
the first owner and `workflows.run` grant in one transaction. If the command
stops before returning its result, repeat it with the same plan and ID before
adding another workspace. It returns the existing grant ID while the database
still has one workspace and the original owner and grant are current.
Use its `workspaceId` and `serviceId` in deployment settings. Starting or
switching the customer runtime is a separate operator step. The grant expires
one year after activation:
[renew it](#renew-a-workspaces-scheduler-grant) before then.

After adding another workspace, the database no longer supports standalone
owner activation or the standalone runtime. For rollback, use the preserved
original installation. Stop collection on the shared host before resuming
it on the original installation.

## Create another workspace on a shared local customer runtime

Use `db:provision-workspace` with the
[attached local customer runtime](#run-the-customer-app-on-a-separately-prepared-local-database).
This command adds a new workspace to the prepared database. The ordinary
Compose customer profile supports one workspace.

Finish any standalone owner adoption started with an older release before
running this command. Use the same current checkout for both owner commands
when they target the same database.

1. Check the attached declaration before preparing a workspace. It can list
   up to 64 `workspaces` and, when used, up to 64 `mailRecipients`. Make sure
   both lists have room for the entries you will add. This command uses a
   separate Ntasks origin of the form `http://127.0.0.1:<port>`. If the Tower
   already declares an `ntasksOrigin`, it must be that same loopback origin.
   Use a port outside the Tower's own ports and the reserved development ports.
   Prepare the team's workspace and project there. Create a service
   credential with write access to exactly the new team's project. Choose
   a project that another Notice workspace has never reserved.
2. Make a separate operator-owned plan file with mode `0600`. Use the fields
   in the [owner plan above](#enroll-the-owner-of-an-existing-standalone-workspace),
   with these values:
   - `format` is `noticeos-local-workspace-owner/1`.
   - `workspaceId` and `serviceId` are new lowercase UUIDs. Keep both in this
     plan.
   - `slug` is a unique lowercase identifier of up to 63 letters, digits or
     dashes, starting with a letter or digit. `displayName` is the team name.
   - `intendedEmail` is the new first owner's private address. Use a local
     mailbox in a rehearsal.
   - `trustedOrigin` is the existing attached Tower's loopback origin. Use its
     identity secret and the identity and platform logins for the same
     already prepared loopback database.
   - `ntasks` identifies the separate loopback Ntasks origin, workspace and
     project. Keep its service credential outside the plan.
3. Run `prepare` and save its enrollment ID privately. Send the code using
   `send-code`. The intended owner supplies the six-digit code on standard
   input to `verify-code`. Then provide the Ntasks credential on standard
   input to `activate`. Use a hidden prompt or redirect from a private file
   when providing either value.

```sh
pnpm db:provision-workspace prepare /absolute/private-owner-plan.json
pnpm db:provision-workspace send-code /absolute/private-owner-plan.json <enrollment-id>
pnpm db:provision-workspace verify-code /absolute/private-owner-plan.json <enrollment-id>
pnpm db:provision-workspace activate /absolute/private-owner-plan.json <enrollment-id>
```

4. After activation the new workspace joins the schedule on the scheduler's
   next tick, and each of its jobs runs at that job's next due time. Sign-in
   mail for its members still reads the attached runtime's
   declaration, so append the plan's `workspaceId` and `serviceId` to the
   attached runtime's `workspaces`. Add the first owner's address if the
   runtime uses an explicit `mailRecipients` list. If `ntasksOrigin` is absent,
   set it to the plan's Ntasks origin. Restart the same local customer
   runtime with its existing Tower address and runtime folder. After the
   restart, each earlier workspace still gets the latest collection it missed
   in the last 24 hours. The new workspace gets none from before its
   activation.
5. The new owner signs in through the Tower and connects the team's
   project-scoped credential under **Integrations → Ntasks**. The first
   team's membership and connection continue to use its existing workspace.

Preparation leaves the workspace inactive. The owner and its scheduler
grant are recorded together after email and project verification. Complete
verification and activation within six days of preparation. Before the
enrollment expires, correct a refused input and repeat that action with the
same enrollment ID. If preparation committed and you lost the ID, use
`pnpm db:provision-workspace recover /absolute/private-owner-plan.json` with
the original plan to retrieve the pending ID.

### Replace an expired enrollment

An expired enrollment opens nothing. The workspace stays inactive, with its
address and Ntasks project reserved. `reissue` gives the same workspace a new
enrollment for six days. It needs the database login of the schema owner,
`noticeos_owner`: provide its connection URL for the plan's database on
standard input, from a hidden prompt or a private file. Keep it out of the
plan.

```sh
pnpm db:provision-workspace reissue /absolute/private-owner-plan.json
```

The plan must still match the waiting workspace: its ID, address, name, owner
email and Ntasks project. The command changes nothing when they differ, when
the enrollment is still valid, or when the workspace already has a member, an
invitation or a grant. It also brings the workspace's starting settings up to
the installed release, which activation checks.

Continue with the enrollment ID it prints: `send-code`, `verify-code`, then
`activate`. The old ID and every code sent for it no longer work.

## Renew a workspace's scheduler grant

A workspace's scheduled jobs run under a grant that expires one year after
activation. When it expires, they stop. `renew` moves the expiry to one year
from today, and also works on a grant that has already expired:

```sh
pnpm db:provision-workspace renew /absolute/private-owner-plan.json <service-id>
```

For a workspace enrolled with `db:adopt-owner`, use
`pnpm db:adopt-owner -- renew` with its own plan. `<service-id>` is the
`serviceId` that `activate` printed. The service ID and what the grant allows
stay the same, so no setting changes and the runtime needs no restart. Keep
the printed `previousExpiresAt` and `expiresAt` as the record of the renewal.

From 30 days before the expiry, the server's log names the workspace once a
day in a `"event":"permission"` line. An installation that began standalone also
gets an alert with the date and the renewal command, and a message in the last
week. Both stop at the next hourly check after the renewal.

The command refuses a revoked grant, another workspace's grant and a workspace
that is not active. To renew the separate grant that files tasks, give its
service ID from `taskFollowups`.

A Cloud server has no checkout. Follow
[Renew the yearly collection permission](../deploy/cloud/server.md#renew-the-yearly-collection-permission).

---

# Dev fixtures

`pnpm db:try-tower` (`scripts/start.mjs`) runs the Tower on a throwaway
development database, for working on screens. It is not an installation;
`pnpm os:setup` makes one. `pnpm db:seed-demo` (`scripts/db-seed.mjs`) fills
that database with invented history
([`db/fixtures/dev-seed.json`](../db/fixtures/dev-seed.json)).

```sh
# Terminal 1: the Tower on a development database, loopback only, in the foreground
pnpm db:try-tower -- --dir <folder> --no-open      # http://127.0.0.1:4747/; --port <n> for another
# Terminal 2: invented history in that database
pnpm db:seed-demo -- --dir <folder>
```

It needs local PostgreSQL server binaries on PATH: it creates its own marked
development cluster, applies every frozen migration and bootstraps one
workspace, with no Docker, task hub or provider lanes. The folder must be
empty or one it made, and it refuses the stack's ports. Ctrl-C removes its
database; the next run creates a fresh one, so run the seed again.

The seed writes every row in one transaction as the application login and
opens no local store file, so it runs beside a started Tower. It refuses,
writing nothing: a folder `pnpm db:try-tower` did not make; a database not
marked `noticeos.profile = 'development'` (`pnpm os:migrate` refuses a marked
one: a database is seedable or real, never both); and a store that already
holds data in `pulses`, `flags`, `ledger_entries`, `counter_readings` or
`annotations`, or an asset on one of the fixture's ids or domains, because a
seeded row is indistinguishable from a real one.

## Run local customer workspaces

```sh
pnpm db:try-tower -- --profile hosted --dir /absolute/new-customer-folder --no-open
```

The hosted profile serves the normal Tower, Wall, and `/api/mcp` on
`http://127.0.0.1:4747`. It requires PostgreSQL 18 on the path and an empty
folder on first start. Open one of the two owner invitations in the private
mail folder printed at startup. Enter the listed `@example.test` address on
the sign-in page and open the new message in that folder to get its code.
Use **Settings** to invite another fixture identity or change its role.
If Postgres is unavailable before the first setup creates a database, retry
with the same folder after installing the tools. On restart, an expired
first-owner invitation for a fixture workspace without members becomes
usable again. Use the message in the private mailbox.

Ctrl-C stops the app and database. Start with the same folder, profile, and
Tower port to reopen the saved workspaces, sessions, and private object
storage. The local setup prepares the two initial workspaces and their owner
invitations. It has no customer backup job, hosted recovery service, or paid
provider credentials. Add `--ntasks-origin http://127.0.0.1:4755` on first
start if a separate local Ntasks is already running at that address. The app's
outbound HTTP is restricted to that configured service. Its authentication
messages are written to the local mailbox.

For each active site enabled in the saved panel settings, the daily report
reads archived signals and runs the same bounded DuckDB analysis used by the
standalone profile. The complete findings appear in the Tower's site report
and its `property_report` agent tool. If analysis or publication fails, those
surfaces continue to serve the previous stored version. Local report files
stay in the workspace's private runtime folder.

Each customer site keeps up to 64 MiB of compressed downloads in the managed
archive cache. The cache prefers later report dates and evicts a copy only
when its checksum and the durable object's version both match. Existing
unqualified files and uncompressed downloads from older versions retain
their contents. The report reuses verified Parquet history for unchanged
archives and reads the durable object if a rebuild needs earlier bytes.
An updated history partition can fetch earlier objects that no longer fit
in the cache. Missing durable bytes stop publication when they are needed.

This launcher cannot adopt a Compose installation. A move from an existing
standalone installation requires a separately tested rollout and rollback
with the installation owner's approval.

### Run the customer app on a separately prepared local database

```sh
pnpm db:try-tower -- --profile hosted --dir /absolute/customer-runtime \
  --customer-config /absolute/customer-runtime.json --port 4747 --no-open
```

Choose a new private runtime folder. Prepare the customer database, its
memberships and its workspace service grants separately before this start.
Use a private settings file outside the runtime folder, readable only by
its owner. The file supplies the existing database connections and keys.

```json
{
  "format": "noticeos-customer-operating/1",
  "database": {
    "app": "postgresql://noticeos_app:PASSWORD@127.0.0.1:16476/customer",
    "identity": "postgresql://noticeos_identity:PASSWORD@127.0.0.1:16476/customer",
    "grant": "postgresql://noticeos_service_grant:PASSWORD@127.0.0.1:16476/customer"
  },
  "identitySecret": "EXISTING_IDENTITY_SESSION_SECRET",
  "credentialsKey": "EXISTING_BASE64_32_BYTE_CREDENTIALS_KEY",
  "workspaces": [
    { "workspaceId": "WORKSPACE_UUID", "serviceId": "WORKFLOWS_RUN_GRANT_UUID" }
  ],
  "mailRecipients": ["owner@example.test"]
}
```

All three roles connect directly to the same loopback database. This start
uses its existing schema, roles, members, and keys. Private mail, new
archives, and reports stay in the runtime folder. The mailbox delivers only
to the configured addresses. Use the Tower's ordinary sign-in and roles,
and read the code in the printed mailbox.

To send invitations and sign-in codes to inboxes, configure `mailDelivery`.
Omit `mailRecipients` to use the prepared workspaces' active members and
pending invitations. Keep the list to limit delivery to specific addresses.
Invitation links from this command use `127.0.0.1:4747`. Open them on the
computer running the Tower.
[Configure the SMTP relay](../deploy/compose/README.md#deliver-sign-in-codes-to-an-inbox).

Provider HTTP starts disabled. Add `ntasksOrigin` for a separately running
Ntasks, as either a loopback HTTP origin or its exact HTTPS origin. Workspace
connections still need project-scoped credentials. Set `googleDaily` to
`true` to allow the scheduled Google Analytics and Search Console report
requests from an existing credential. To connect or reconnect with a
property-scoped service account, use **Integrations → Google → Service
account** in the separately authorized provisioning environment. The
attached runtime uses that saved connection and its existing encryption key.
The runtime permits Google access during due collection and stops redirects.
Customer backups and paid research require their separate controls.

To schedule the existing Mediavine, Stripe and Bing Webmaster collectors,
include their names in `collectorProviders`, using `mediavine`, `stripe` and
`bing-webmaster`. Each uses the workspace’s saved connection, saved source
settings and schedule. The schedule keeps the single Mediavine or Stripe
account read for the workspace, and keeps Bing under **Nightly reports**.
A Stripe account waits when an active mapped site's collection is disabled, so a
later run can still record that site's receipts.

For a site that the standalone app already pulls, add a `sitePulls` entry
with its `workspaceId`, asset ID in `asset`, existing bearer in `token` and the
approved HTTPS endpoints in `urls`. Use the exact URLs saved under the
site’s enabled pull settings, including enabled supplemental URLs. A saved
URL edit needs the same change in this private configuration before the
pull sends its bearer. Both the Prometheus and JSON report formats use the
same importer as standalone.

Set `siteReports` to `true` to allow site credentials and report intake on
the exact loopback Tower address. From the site's settings, a workspace
owner can issue and revoke a credential scoped to that site. Send the report
to the same address using the [site report guide](../docs/guides/send-your-own-report.md).

The scheduler ticks once a minute and holds no database connection between
ticks. The `workspaces` in the configuration are always scheduled. On every
tick the scheduler also reads from the store each active workspace that has
an unrevoked, unexpired grant whose only action is `workflows.run`, and
schedules it beside them. A workspace added to the prepared database is
scheduled on the next tick, with no restart and no edit to this
configuration; one that is suspended, or whose grant is revoked or expires,
leaves the schedule on the next tick. The store lists workspaces once
migration `0039_schedule_service_listing.sql` is applied. Before that only
the configured `workspaces` are scheduled. A backup runs only for a
configured workspace. A configured workspace keeps the `serviceId` in its
declaration: the scheduler does not switch it to another grant the store
lists for the same workspace. If that grant is revoked or expires, the
workspace's jobs are not admitted until the declared `serviceId` is changed
and the app is restarted.

Each scheduled job occurrence is claimed in the store's job journal, so a
second runtime on the same database runs none of them again. Each runtime
runs at most four scheduled jobs at once, one for each workspace and two for
each provider. A runtime counts only the jobs it started, so two runtimes on
the same database can together run up to twice those numbers.

Ctrl-C stops the app. While the database is unreachable the app keeps
running and its scheduled jobs fail. When the database returns, an enabled
Google collection or backup runs its latest missed occurrence. A Google
collection or backup that ends with no outcome recorded in the journal, or
that another runtime has claimed, is requested again after one minute and
then after longer waits of up to 15 minutes, until the journal records its
outcome or the job's next occurrence is due. Restart the
app using the same folder and Tower port. An unchanged, previously enabled
Google setup can pick up its latest missed obligation after downtime. First
activation starts from now. To return to the prior
runtime, stop this profile and reopen the prior runtime using its own
settings and store.

### Preview a workspace from an offline backup

Use PostgreSQL 18 and an explicitly selected, owner-only custom-format
Postgres dump. A Notice backup folder can be selected with `--backup-dir`
instead of `--dump`. Run the command without `--out` to identify the sole
workspace and review the selected evidence counts. For a backup containing
several workspaces, replace `--only-workspace` with `--workspace <uuid>`.

```sh
pnpm db:shadow-export -- --dump /absolute/backup.dump --only-workspace
pnpm db:shadow-export -- --dump /absolute/backup.dump --only-workspace --out /absolute/new-bundle
```

The bundle contains the selected workspace's sites, dated portfolio and
site reports, stored calculations and daily facts where available, the
reporting time zone, operator time rate, saved Wall layout versions, declared
costs, the data cap, daily metered amounts and unknown-price counts. It also
includes approved settings audit entries. Journeys use the saved definitions
for the selected sites and, where needed, their GA4 property or disabled
state. Historical reports cannot restore a deleted journey. The manifest
records row counts, file hashes, and the archive's recorded local creation
time. Saved reports retain their dates and timestamps. The private files can
contain business data. Raw archive objects
and ambiguous legacy archive keys are counted and omitted. The export also
omits credentials, connections, sessions, task snapshots, workflow history, and
other settings. Daily counts omit individual task IDs. Collection runs
retain their status and observation window with private provider details
removed.

Prepare a separate private target with the same workspace UUID and enroll
its first owner before importing. In the target plan, set
`format` to `noticeos-shadow-plan-v1` and provide `bundle`, `workspaceId`,
`ownerEmail`, `slug`, `displayName`, `towerPort` and `databasePort`.
The second owner-only JSON file has `format` set to
`noticeos-shadow-ntasks-v1` and provides `origin`, `ntasksWorkspaceId`,
`projectId` and `serviceToken` for a separately prepared loopback Ntasks.
Read the first owner's code from the private mail folder when prompted.

```sh
node scripts/customer-shadow-target.mjs prepare /absolute/new-target /absolute/plan.json /absolute/local-ntasks.json
node scripts/customer-shadow-target.mjs enroll /absolute/new-target
node scripts/customer-shadow-target.mjs activate /absolute/new-target /absolute/local-ntasks.json
node scripts/customer-shadow-target.mjs serve /absolute/new-target
```

Keep the database running and use a second terminal for the import and Tower.

```sh
pnpm db:shadow-import -- --bundle /absolute/new-bundle --target /absolute/new-target
node scripts/local-customer-shadow.mjs /absolute/new-target/runtime.json
```

The importer verifies the active owner, fresh target, scope and hashes before
committing selected evidence. Importing the same bundle again verifies the
saved data. Prepare a separate private target to load a newer or expanded
bundle. The launcher checks the prepared database before starting the
Tower, which shows **Read-only backup** after sign-in. Stop the Tower with
Ctrl-C, then stop the private database. The original installation is outside
these commands.

### What the synthetic shadow rehearsal copies

The rehearsal uses disposable PostgreSQL 18 databases and the pinned local
Ntasks fixture. It verifies the first owner's email, activates a new workspace
with the source workspace ID, and opens the copied portfolio through the Tower.
The fixture copies an asset, its dated report, one saved reporting time zone
and its audit entry, and one raw archive with a workspace-owned key and
manifest. It checks the report and archive timestamps, the archive content
hash, and the compressed bytes. The shared archive reader rejects an unscoped
legacy key, even when the standalone reader can open it.

The source keeps its provider credentials, sign-in records, other settings,
and job state. The copied portfolio opens with no provider connection and no
job runs. A separate step connects to the fixture Ntasks with a fresh grant.
Closing the shadow returns the test to the ordinary standalone Tower, where
it rechecks the original report, setting, archive, and credential fingerprint.
The test reports row counts for both copies.

`local-customer-ntasks.test.mjs` runs this test-only procedure when
`NOTICEOS_NTASKS_ROOT` points at the local build pinned by
[`deploy/demo/ntasks.json`](../deploy/demo/ntasks.json). An existing
installation still needs an approved, installation-specific transfer and
rollback procedure.

---

# The ingest in isolation (`pnpm --filter @noticeos/ingest dev`)

That command is `node scripts/ingest-dev.mjs`: the ingest Worker standalone
([`workers/ingest/README.md`](../workers/ingest/README.md#local-development)),
only while nothing holds the store open. **It probes the ingest door (8791),
not the standalone Wrangler port**, because the running OS answers there; with
the door free it execs `wrangler dev --persist-to`, extra flags passed
through, and with the door held it spawns nothing and prints what to stop.

---

# Local secret source

The structured secret source is the installation's private
`workers/ingest/.dev.secrets.json` (`/state/workers/ingest/.dev.secrets.json`
in the app container), edited as formatted JSON; object and array values are
serialized to the string bindings the Worker parses. The runner compiles it
to the generated `.dev.vars` beside it at every start, so after an edit run
`pnpm os:restart`. One key never goes there: `DATABASE_URL`, which the runner
and `pnpm db:try-tower` hand to the dev server's environment alone
([doc 06](../docs/06-operations.md#bootstrap-secrets-vs-integration-credentials)).
The Import button on a Legacy env card in **Integrations** moves the legacy
bindings into the store once; there is no import command.

# Credentials (`creds:check`)

`pnpm creds:check` proves every credential with one cheap real call and shows
a live data sample, or the provider's actual error plus the likely fix
([doc 14](../docs/14-design.md) flow C); `--help` lists the lanes and the two
probe-on-request lanes.

**It asks the running OS first, and every row says which source answered.** A
store-held credential is proved by `POST /api/integrations/:provider/test`
inside the ingest (`source: store`), an env-held one by the local probe
(`source: env`), and neither prints `not configured yet`. The script never
learns to decrypt (`CREDENTIALS_KEY` does not leave the Worker); with the OS
stopped the run is the env-only check and says so. It never prints secret
values, only slot names, presence and probe samples.

## The slots

**Connect a provider on `/integrations` first.** These are the legacy
bindings, still read and the fallback for installs that have not moved
([doc 06](../docs/06-operations.md#bootstrap-secrets-vs-integration-credentials)
separates them from the bootstrap secrets); **Import from this machine** on
any Legacy env card moves the file across.

| Slot (env var) | Lane | Where to get it |
|---|---|---|
| `CREDENTIALS_KEY` | all provider credentials | `openssl rand -base64 32`; the bootstrap secret every store-held credential is encrypted under |
| `ASSET_TOKENS` | self-report pull and pulse push | JSON map asset → that asset's `ASSET_TOKEN` ([doc 11](../docs/11-integrations.md#credential-naming--the-asset_token-convention)) |
| `BING_WEBMASTER_API_KEY` | Bing Webmaster | Bing Webmaster Tools → Settings → API access |
| `DATAFORSEO_LOGIN` / `DATAFORSEO_PASSWORD` | DataForSEO | `app.dataforseo.com` → API Access: the API login/password, not the account email |
| `GOOGLE_SIGNAL_ACCOUNTS` | GA4 + Search Console | nested object service-account label → `service_account_b64` + `properties` (each with `ga4_property_id`, `gsc_site_url`, optional `time_zone`); grant the service-account email GA4 Viewer and GSC Full-user access. The runner extracts each key to a generated `GOOGLE_SERVICE_ACCOUNT_<ALIAS>` binding at start; do not add those names yourself. |
| `CLARITY_TOKENS` | Microsoft Clarity | JSON map asset → project data-export token (per asset, no portfolio credential) |
| `POSTHOG_KEYS` | PostHog | JSON map asset → personal API key with read access to Query and Project |
| `DISCORD_WEBHOOK_URL` | Discord | Server Settings → Integrations → Webhooks; the URL is the credential |
| `CALENDAR_FEEDS` | Calendar (Wall meetings) | JSON map feed name → secret ICS URL, or `{url, color?, email?}`; the URL is the credential and the probe never prints it |

`time_zone` under a Google asset is the IANA zone that defines GA4's
reporting day; omitted, the collector uses the saved `os_time_zone` and says
so once per pull. GSC dates are always Pacific by provider contract.

After probing, `creds:check` may print an exact `pnpm config:apply --stdin`
heredoc recording enrollment proof for `config/integrations.json`; it never
applies anything, only proved assets appear, and a store-proved lane
suggests no cell because a provider-level test proves nothing about which
assets it reaches.

## Rotating `CREDENTIALS_KEY` (`creds:rotate-key`)

```sh
pnpm creds:rotate-key                            # the loopback ingest door
pnpm creds:rotate-key --ingest http://127.0.0.1:8791
```

The sweep runs inside the ingest Worker (`POST /api/credentials/rotate-key`),
re-sealing each connection's current `noticeos.connection_secrets` version
under the new key, because a script decrypting those rows in Node would be a
second place the plaintext exists; this script prints counts and provider ids
and nothing else, and exits non-zero when a row could not be re-sealed. The
full runbook (old key in `CREDENTIALS_KEY_PREVIOUS`, restart, run, remove,
restart) is
[workers/ingest/README.md](../workers/ingest/README.md#rotating-credentials_key).

# The config store (`config:apply`, `config:seed`, `config:export`)

`noticeos.config_documents` holds each whole JSON document keyed by its file
name (`config/tower.json` → `tower`), and `noticeos.config_changes` records
the audit ([Postgres model](../db/postgres/model.json)). **Two folders:**
`config/` holds the product's generic defaults a fresh clone seeds;
`installation/` holds this installation's own documents, applied changesets
and host files, found by [`scripts/installation.mts`](installation.mts)
(`NOTICEOS_INSTALLATION_DIR`, default `./installation`).

| Command | Direction | What it will not do |
|---|---|---|
| `pnpm config:seed` | installation's copy, else the default → store | **Never overwrites.** A document already in the store is skipped and reported at its version; `--force <file> --reason <why>` is the deliberate way past it. |
| `pnpm config:export` | store → `installation/` (never `config/`) | Never commits. It writes the bytes a Save writes, so an unchanged store leaves the checkout byte-identical; `--check` writes nothing and exits non-zero when the files are behind. |
| `pnpm config:apply` | changeset → store → `installation/` | Previews the database's current document, saves through the guarded write API, then exports the acknowledged result. Requires the named documents to be seeded; a stale export never supplies an expectation. `--seed-files` edits offline seed files without the running OS; `--remote` is refused. |

All three reach the store through the loopback ingest door; an unavailable
store fails the read and is never treated as unseeded. Document and
asset-column changes use separate changesets because their write paths cannot
commit together ([changeset contract](../config/changesets/README.md#applying)).

# Raw provider signal archive (`signals:*`)

The daily `15 12 * * *` ingest lane keeps analysis-grade GA4/GSC/BWT provider
responses outside Postgres, `30 12 * * *` does the same for PostHog, and the
weekly `45 12 * * 1` lane for DataForSEO. Wrangler's `RAW_SIGNALS` binding is
local by default. Every command here reads and writes through the running
installation's ingest door (`scripts/ingest-door.mjs`); none opens a database
connection or a second Worker, and `--remote` is refused. For a prepared
container, use the
[container operator commands](../deploy/compose/README.md#download-and-publish-stored-signal-reports).

Collect and read back one asset's local archive:

```bash
pnpm os:run-job -- "15 12 * * *"                               # or "45 12 * * 1" for the weekly lane
pnpm signals:download -- --asset example.com                   # --integration / --report / --from / --to filter
pnpm signals:history -- --asset example.com --in .local/signal-dumps/downloads/example.com --out .local/signal-dumps/history/example.com
pnpm signals:analyze-history -- --asset example.com --history .local/signal-dumps/history/example.com --out .local/signal-dumps/reports/example.com
pnpm signals:publish-insights -- --asset example.com --file .local/signal-dumps/reports/example.com/executive.json
```

`signals:download` asks the report runs for the newest successful immutable
object per provider/report/date and writes
`.local/signal-dumps/downloads/<asset>/<integration>/<report>/<date>.json`
plus a `manifest.json` that keeps every report day an earlier download or
`signals:refresh` recorded, so a filtered run never forgets a later
collection. The files are for the commands below: the next `signals:refresh`
deletes each one that equals its stored report. To keep them, name another
folder with `--out`.

`signals:history` publishes that downloads folder as Parquet files DuckDB
reads, one dataset per report family (`scripts/signal-archive.mjs` decides
what an archive means as rows and which row is kept when several describe one
day), each row naming its source archive. Readers see only complete
generations; a run over an unchanged archive writes nothing; the history keeps
every generation published in the last 30 days and the newest
(`KEEP_GENERATIONS_DAYS` in `scripts/history-files.mjs`). To read a
generation, take the highest-numbered manifest under `generations/` and give
DuckDB the files it lists, never a glob of `data/`.

`signals:history` reads only the files in the downloads folder, so download without a
filter first: a report day with no file there is missing from the generation it
publishes. The next `signals:refresh` puts the recorded days back.

A run reads only the archives that are new or changed, and those it needs to
write a changed file again: the same family's archives of that month. It keeps
each archive's inode, size, modification time and change time in
`.archive-marks.json` in the history folder and skips an archive while all four
are the same. The system sets the change time on every write, so an archive
rewritten in place with other bytes is noticed even with its old size and
modification time. The limits:

- An archive written less than 2 seconds before a run is read again by the next
  run.
- `bing-webmaster-ai-overview`, `posthog-web-daily` and `index-coverage` are one
  file each, so a change in one of them reads all archives it is made from.
- A file system that keeps no change time of its own can hide a rewrite that
  keeps both the size and the modification time. If a run later reads that
  archive to write its month, it fails and publishes nothing, and the next run
  reads every archive.

To have every archive read, delete `.archive-marks.json` and run `signals:history`
again. A change to the archive rules does the same.

`signals:refresh` reads stored reports instead of files and keeps no marks. The
first refresh after a run over files reads every stored report again. So does the
refresh after one in which a plain copy stood in because the store failed.

`signals:analyze-history` reads one generation into one CSV per report
family, `executive.json`, `summary.json` and `report.json`, bounded in a
child process (`--memory-mb`, `--duckdb-memory-mb`, `--temp-disk-mb`,
`--time-limit-seconds`) and published by swapping the `--out` link in one
rename. It reads value-event declarations from the running service's
configuration store and refuses a generation whose files changed, that other
archive rules wrote, or that the history no longer keeps. Missing provider
rows stay missing and an empty cell is unknown, never `0` or `false`; serp
panel rows are one per tracked term **per `device`**, so filter to one device
before counting. Column semantics are in the comments of
`scripts/signal-archive.mjs`.

`signals:publish-insights` POSTs the snapshot to `POST /api/insight-snapshot`;
publishing is content-addressed (`insight:<asset>:<first 24 hex of the
SHA-256>`), so an identical rerun inserts nothing twice. The raw archive and
CSVs stay local.

## Collect one asset now (`signals:collect`)

`pnpm os:run-job -- "45 12 * * 1"` fires the whole weekly lane for every
asset; a baseline for one asset on its launch day is collected at its
own price:

```bash
pnpm signals:collect -- --asset example.com --families serp-panel
pnpm signals:collect -- --asset example.com                               # every family it is due, except ai-mode
pnpm signals:collect -- --asset example.com --families 'posthog-*'        # PostHog, through the daily collector
pnpm signals:collect -- --asset example.com --families posthog --start 2026-09-08 --end 2026-09-22
pnpm signals:collect -- --asset example.com --families visitor-devices,visitor-landings --start 2026-09-01 --end 2026-09-28   # past days of the GA4 visitor reports
```

It spends money and says how much; a run with any failed family exits
non-zero. It collects nothing itself: the request goes to
`POST /api/signal-collect` and the ingest runs the same collector the cron
runs, scoped to one asset, so there is no second collector to drift. A
asset the lane does not collect, or a family it is not due, comes back as
a `422`, never as a $0.00 success; re-firing the same day stores identical
content as `unchanged`. `--start`/`--end` pin one window of at most 28 days
for PostHog families; one run is one provider. For the two GA4 visitor reports
they name the past days to collect, at most 31. The command prints how many days
it collected, how many were already saved and which are missing, and exits
non-zero while any is missing. Running it again collects only the missing days.

On a Compose installation the ingest's door is inside the app container, so
from the host the same request is `pnpm os:collect -- <the same arguments>`
(`<folder>/noticeos collect …` without a checkout). It runs this command in
the app container with the runner's environment, after checking the
arguments by this command's own rules; `--door` is not taken there. In customer
mode the app accepts only the two GA4 visitor reports, and only from this
command inside its own container.

## The standing panel refresh (`signals:refresh`)

The commands above are the hand path. `signal-panels-refresh.mjs` refreshes
the files on a schedule (the `panel-refresh` job in
`scripts/scheduled-jobs.mts`, `10 13 * * *` UTC by default, a runner lane
because a Worker cannot write this machine's disk) and publishes each
completed analysis to the Tower. Publication is advisory: it never creates
tasks, dismisses findings or executes changes.

```bash
pnpm signals:refresh                        # every asset in the roster
pnpm signals:refresh -- --asset example.com # one asset, roster flag ignored
pnpm signals:refresh -- --all               # including the deliberately disabled
pnpm signals:refresh -- --no-publish        # local preview; Tower advice unchanged
```

Each pass reads its roster, history window and freshness setting from the
stored `config/signal-panels.json` document through the running ingest, never
a checkout export. For each enabled asset it reads the stored reports in place,
publishes their Parquet history, then analyzes that generation in the bounded
child. The reports publish together with `signal-trend-daily.csv` — the
normalized daily asset-level series, the only file in the panel dir that can be
summed — and `freshness.json`, which grades each integration's newest report
day against `refresh.freshnessMaxAgeDays` (no source grades as not fresh;
families no cron produces, `UNCOLLECTED_FAMILIES`, are graded separately in
`uncollected[]`), and lists each report family with its collection health,
read once per pass from the Tower's `GET /api/integrations/health`. The
completed report directory is a symlink to a version under `<asset>.reports/`
that is never rewritten, so interruption leaves the previous report visible;
one asset's failure does not stop the others. Versions stay for 14 days, the
older ones gzipped (`scripts/panel-versions.mts`), and the MCP panel tools
read them (`scripts/panel-mcp.mts`). It costs nothing: zero provider calls.
What an asset repo may conclude from a panel is
[doc 20](../docs/20-signal-panels.md).

`.local/signal-dumps/downloads/<asset>/manifest.json` records the reports a
panel is made from, also those from before the window. When the store no longer
lists a recorded report, as after a restored database, the record follows the
store's list, and the pass says how many reports left the panel. A day returns
when the store lists it again, with the report the store then has for it. A record
that is damaged, or gone although the asset has a history, is made again from that
list, also when a filtered `signals:download` ran in between. A report the store
lists and cannot give stops that asset's refresh, and the previous panel stays.

An earlier version kept a plain copy of each report beside that file. After the
last asset, a pass deletes the copies of each asset it refreshed, for up to 10
minutes from its start; the next pass goes on with the rest. It deletes a copy
only when the report store has just given the same bytes. It keeps every other
file and says how many copies it kept. `--no-publish` deletes none. An earlier
version reads only those files: after going back to one, run
`signals:download` for each asset before its next refresh, or its panels lack
the days before the window.

## The executive rules

The rules live in `scripts/signal-insights.mjs`: each reads named report
families and emits at most one card, the page sorts `warning →
recommendation → discovery → insight` and keeps the first eight and every later
card with a traffic estimate, and the rest are listed in `executive.json`'s `suppressedItems` rather than
discarded. Every card names its rule in a `rule: <id>` evidence row; a rule
whose family is absent emits nothing. Each rule's condition, thresholds and
what to do about it are stated beside its definition in that file
([doc 13](../docs/13-opportunity-scouting.md)). One rule,
`reclamation-match`, has an input outside the archives: the asset's open
outreach targets, exported with
`pnpm reclamation:open-targets -- --asset example.com` to
`.local/reclamation/<asset>-open.json` and passed to
`signals:analyze-history` as `--reclamation-targets`; without it the rule is
silent.

---

# `signals:event-params` — ad-hoc GA4 event-parameter report

The manual companion to the daily GA4 lane, for event parameters the archive
does not export: one read-only Data API call on the same service-account path
as `creds:check`, nothing written.

```bash
pnpm signals:event-params -- --asset example.com                  # js_error message/source, last 3 days
pnpm signals:event-params -- --asset example.com --days 7 --page  # add the page dimension
pnpm signals:event-params -- --asset example.org --event cta_click --dims label,location
```

Each parameter must be registered as an event-scoped custom dimension in GA4
admin first; values are `(not set)` for events collected before registration.

# `bing-ai:import` — a downloaded Bing AI Performance export becomes evidence

Bing's AI Performance report exists only behind the dashboard's Export
button, so this lane starts with a human downloading a file. The Tower's
**Integrations** page takes the files on Bing Webmaster Tools' panel
([doc 11](../docs/11-integrations.md#bing-ai-performance-boundary)); this
command imports the same files from a shell and rebuilds the asset's panels.
It posts to the ingest door (8791), which a Compose installation does not
publish to its host ([Port map](#port-map)), so there the command stops and
names the Tower page:

```bash
pnpm bing-ai:import ~/Downloads/example.com_AISearchQueriesReport_8_4_2026.csv
```

The format is decided by the header row against five pinned shapes
(`workers/ingest/src/bing-ai-exports.ts`); the asset and export date are
read off Bing's own filename, and a renamed file is refused with the two flags
that fix it. The bytes go through `POST /api/bing-ai-export` into the house
archive (integration `bing-webmaster`, report `ai-overview` / `ai-queries` /
`ai-pages` / `ai-topics` / `ai-opportunity-queries`), carrying the original
file byte-identical beside the parse;
re-importing the same export answers `unchanged`.

# `reclamation-import.mjs` — load an outreach campaign into the store

Loads a campaign's static target CSV into the store's link-outreach targets:
the touch log that makes the no-double-pitch rule enforceable.

```bash
pnpm reclamation:import -- --asset example.com --csv <targets.csv> --dry-run
pnpm reclamation:import -- --asset example.com --csv <targets.csv>
```

The header must be exactly
`tier,segment,domain,referring_page,links_to_dead,replace_with,contact,notes`.
The list goes to `POST /api/reclamation-targets` in one transaction. It is
idempotent: a page is stored once, keyed on asset, domain and page, and a
status only moves forward in the funnel, never touching a terminal `won` /
`skip` / `dead` a person set. A trailing `SKIP` line imports as one `skip` row
per slash-separated domain. Campaign state that predates the table lives in
the installation's `reclamation-overlay.json` (`--no-overlay` imports the list
alone); an overlay entry matching no row, or more than one, throws. There is
no `bounced` status: a hard bounce stays `sent` with the bounce in
`outcome_note`.

---

# The pre-commit hook

The root `prepare` script (`scripts/install-git-hooks.mjs`) runs on every
`pnpm install` and points `core.hooksPath` at `.githooks/`, whose `pre-commit`
runs the neutral-code gate below on staged files. It does nothing in CI, in a
checkout that is not a git work tree, or when `core.hooksPath` already points
somewhere else (it says so and leaves that alone). A pre-existing
`.git/hooks/pre-commit` is chained, not lost.

# Neutral-code gate — product code names no installation's own assets

A stranger's installation must not carry somebody else's assets or behave
differently because of them. `scripts/neutral-code-gate.mjs` fails when
product source, a product default in `config/`, or a document that ships with
the product names one of this installation's own asset ids, domains, asset
display names or Google accounts, or any time zone.

**The list comes from the installation, never from the gate.** It is read
from the documents `pnpm config:export` writes into the installation folder
(every register in `scripts/config-registers.mts` keyed by an asset id or a
domain), from the `neutral-names.json` inventory there, and from the Google
account each source's `ref` in `integrations.json` routes through.
`pnpm check:neutral -- --names` prints the list and where each name was read.

**What it reads.** Product source (`apps/tower/{src,shared,worker,vite}`,
`workers/ingest/src`, `packages/contract/src`), the product defaults in
`config/` and the prose beside them, `scripts/`, every operator document that ships (`docs/**/*.md`,
the READMEs, `CONTEXT.md`) except the dated records in `docs/reports/` and
`docs/artifacts/`, and the test code, judged for names
only. `-- --files <paths>` judges each named file by the rule it falls under.

**How a name matches.** A domain, an asset id or an account matches wherever
it is not part of a longer word, including inside a URL or a path segment; a
display name matches as a whole word; the OS asset's dot-less id matches only
where it stands alone, never as the product's namespace. **Time zones:** any
IANA zone except UTC fails in product code; the installation's clock is the
saved `os_time_zone`, and the one place a zone may be named is a provider's
documented reporting zone, `reportingTimeZones` in
`packages/contract/src/integrations.ts`.

| When | How |
|---|---|
| Commit | `.githooks/pre-commit` → `node scripts/neutral-code-gate.mjs --staged` (a staged config document or migration rechecks every product and test file) |
| CI | `scripts/neutral-code-gate.test.mjs` in `pnpm test:scripts`: zero offenders on the checkout, and planted names fail |
| By hand | `pnpm check:neutral`, or `-- --files <paths>` |

There is no baseline and no allowance file: a name that must appear is read
from the store with a generic default.

## Estimate direct service costs

Run `node scripts/service-economics.mjs` for one synthetic month per customer.
Use `--json` for measured counts of simulated activities, estimated amounts in
USD cents, missing costs and the next review date for queued work. To change
unit costs, edit a copy of [the rate sheet](service-economics.rates.json) and
pass `--rates FILE`. A zero is a known free unit. A `null` price is unknown.

The model compares hypothetical subscriptions for one product ($19 or $49)
and five products ($49 or $129). It assumes processing costs 3% of the
subscription. Hosting, three support minutes, one storage allowance per
product, monitoring and standby recovery capacity count even with no work.
The customer pays a separate external tool whose bill is unknown by default.
No actual customer records, invoices, payments or queues are used.

Each group of four synthetic problems includes one failed first attempt and
retry, one inconclusive comparison and one harmful change that needs
restoration and another check. Only the two improvements confirmed by the
simulated comparison count toward cost per result. The model also reports
the cost of the same work with zero improvements.

The pilot starts up to four or twelve jobs, one at a time. It first reserves
the cost of a full attempt, retry, two checks and restoration within a target
of 40% of the price for direct costs. Unknown managed costs or insufficient
room defer new work until the next review. The final two columns instead
show the amount left at both prices if every requested job runs. These
estimates exclude development, acquisition and company overhead.

## Take the documentation's pictures

`scripts/docs-pictures.mjs` takes the pictures of the Tower and the Wall that
the README and `docs/` show. It starts the five-product demo on this machine
with a throwaway Postgres and the demo's own Ntasks, photographs it and removes
it, also when it is interrupted. All of the data is invented. It takes no
address and ignores every database address and state folder the shell or an
`.env` file names, so it cannot reach an installation. It needs PostgreSQL 18
and the testing browser (`pnpm --filter @noticeos/tower run journey:install`):

```sh
node scripts/demo-ntasks-build.mjs --out /absolute/new-ntasks
node scripts/docs-pictures.mjs --ntasks /absolute/new-ntasks
```

It writes to `docs/images`. `--out <folder>` writes elsewhere, and
`--only tower-money,wall-tv` takes only those pictures. Every picture shows
2:30 PM UTC, whenever it is taken (`PICTURE_HOUR`). `PICTURES` in the script lists
each picture with its page and size. After retaking one, read its alt text
against the new picture.

## One bounded local demo replay

`scripts/demo-replay.mjs` serves one completed synthetic installation while it
makes one explicit new-generation attempt. Both installations must use the
same verified public release; it never retries, adopts an interrupted
attempt, or resets an existing database. Name an absent next folder and
control folder, an exact release, seed/cutoff, and distinct loopback ports:

```sh
node scripts/demo-replay.mjs --current-dir /absolute/completed-demo \
  --next-dir /absolute/new-demo --control-dir /absolute/new-replay-custody \
  --release <exact-commit> \
  --port 6400 --current-port 6402 --next-port 6404 --seed-port 6410 \
  --seed local-example --cutoff 2026-09-30T00:00:00.000Z
```

Each reader reserves its next port; the seed port reserves its next two.
The gateway binds only `127.0.0.1`. A visit lasts at most fifteen minutes;
expired APIs return 410 and an expired page offers **Open current demo**. The
launcher lasts at most twelve hours (`--duration-ms` may shorten it), with one
generation attempt limited to ten minutes. A failed candidate keeps the
current generation; uncertain retirement stops the launcher and retains
custody. No cloud publication, live installation, provider or scheduler is
used.
