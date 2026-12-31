---
title: "Daily operations"
description: "Check, read, restart and update a running Notice installation with its own commands, from a checkout or through its folder's launcher."
---

# Daily operations

This page lists the commands that keep an installation running, and what each health state means.

## The stack

An installation runs as a **stack**: a few Docker containers that start and stop together. The app, `noticeos`, serves the Tower, receives reports and runs the scheduled jobs; `postgres` holds the store, your data; and an optional `backup` worker takes the nightly backup. Tasks live in Ntasks ([Keep tasks in Ntasks](/guides/keep-tasks-in-ntasks)). [Run with Docker](/start/run-with-docker) describes each one.

Every `pnpm os:*` command acts on the stack that `.local/stack.json` selects; `pnpm os:setup` writes it. Run them from the checkout.

| Command | What it does |
| --- | --- |
| `pnpm os:status` | Shows each service's state and health, the migrations and the app's commit. |
| `pnpm os:logs -- --lines 200` | Shows the recent logs, with secrets redacted. |
| `pnpm os:logs -- --follow` | Follows the logs while you reproduce something. |
| `pnpm os:logs -- noticeos` | Shows the logs of one service only. |
| `pnpm os:capacity` | Shows the store's size and growth per table, read-only. |
| `pnpm os:restart` | Restarts in dependency order and waits for health. |
| `pnpm os:apply` | Applies your edits to `installation.env`, after you confirm. |
| `pnpm os:update` | Moves the app to `main` after a verified merge. |

An installation [set up with Docker alone](/start/install-with-docker) has no checkout. Run the same commands through its folder's launcher, with the same options and no `--`:

```sh
~/notice/notice status
~/notice/notice logs --lines 200
~/notice/notice restart
~/notice/notice apply
~/notice/notice update
```

In an older installation the folder and the launcher are both called `noticeos`: run `~/noticeos/noticeos status`.

`os:logs` shows 200 lines unless you pass `-- --lines N`. `os:restart` stops at the first step whose health check does not pass. `os:apply` recreates only the services your edit changes; see [Change a setting](/start/run-with-docker#change-a-setting).

`pnpm os:stop` and `pnpm os:start` take the whole stack down and bring it back: the app first on the way down, the databases first on the way up. Use them deliberately; the daily commands are the ones above. The [command reference](/reference/commands) lists every command.

## What status shows

`pnpm os:status` prints the installation folder, one line per service, then:

| Line | What it means |
| --- | --- |
| `noticeos: running, healthy` | The scheduler is running and its heartbeat (a regular signal that it is still running) is recent, the Tower and the data receiver respond, and a configured backup worker responds. |
| `noticeos: running, starting` | The app is still starting or the scheduler has not yet set its timers. |
| `noticeos: running, unhealthy` | One of those checks failed. Read the logs. |
| `database:` | `has every migration this code carries`, or how many migrations it is behind and what to do. |
| `settings:` | Shown only when a service does not run as `installation.env` declares. `pnpm os:apply` shows the change. |
| `app source:` and `main:` | The commit the app runs and the commit `main` is on. Without a checkout, `main:` is the newest published commit, read from the image registry. |
| `backup source:` | The commit the backup worker's code is from. When it differs from the app's, the line says so. |
| `update:` | `current`, `main differs; pnpm os:update moves the app to it`, or `unknown`. Without a checkout, the launcher's `update` is named. |

A port that responds does not show that the installation is healthy. For what to do about anything other than `healthy`, see [Service states](/operate/troubleshooting#service-states).

## Development and production

In production the app runs a prepared image, so merging code never changes what runs. `pnpm os:update` fetches the image CI published for `main`, or builds it here when none is published yet, shows the plan and applies it after you type `update`. `pnpm os:rollback` goes back to the previous image.

Without a checkout, `~/notice/notice update` moves the installation to main's newest published version, and `rollback` returns to the one before. See [Install with Docker](/start/install-with-docker#update-and-roll-back).

On a development stack, `pnpm os:dev` runs the app from this checkout's live source, so edits appear at once. `pnpm os:prod` returns it to the image. Status shows `mode: development` while it runs live source. The backup worker keeps its own image; `pnpm os:dev -- --backup` moves it to this checkout's code.

## In the Tower

- [System health](/tower/health) (`/health`) shows the service's own report: data freshness per asset, connection states and, under **Background operations**, every scheduled job with its latest run. See [Scheduled jobs](/operate/scheduled-jobs).
- **Workflows** (`/workflows`) lists the operator automations and their history.
- **Integrations** (`/integrations`) shows each provider connection and its last test.
- **Settings** > **Installation** (`/settings/installation`) shows the folder, the ports, the version, whether a newer one is published, the last backup and the status command to copy. It is read-only; the commands change the installation.

## A daily routine

1. Check the Wall or Home for anything flagged.
2. Open **System health** if a card shows a gap. A gap is unknown data, never a zero.
3. Run `pnpm os:status` if the Tower itself is slow or down.
4. After merging verified code, run `pnpm os:update`. Merging code does not deploy it. Without a checkout, run `~/notice/notice update` when a newer version is published.

::: tip Restart is not an upgrade
`os:restart` keeps the code and settings that are running. Only `os:update` moves the app to new code, and it never applies a database migration. Only `os:apply` applies an edit to `installation.env`. See [Upgrade](/start/upgrade).
:::

Related: [Troubleshooting](/operate/troubleshooting), [Backups and restore](/operate/backups-and-restore). The implementation details are on GitHub: https://github.com/notice-cx/Notice/blob/main/scripts/README.md#the-runner-os-up.
