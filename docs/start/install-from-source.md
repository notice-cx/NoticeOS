---
title: "Install from source"
description: "Set up a new Notice installation on any Docker host with one command, and learn what that command creates."
---

# Install from source

Follow this page to go from a clone of the repository to the Tower open in your browser.

As in [Install with Docker](/start/install-with-docker), setup creates `~/notice` and starts a set of Docker containers called the **stack**. One serves the **Tower** web app, another holds your data and one takes backups. For shared tasks, [connect Ntasks](/guides/keep-tasks-in-ntasks) after setup.

From your clone you can control the installation with `pnpm os:*` commands, change the app and build its image yourself.

## Before you begin

You need three things on the machine, and nothing else:

- Node.js 26.15.1, the version in the checkout's `.node-version` file
- pnpm 12.30.1
- Docker: a running local engine with Docker Compose, on `linux/arm64` or `linux/amd64`

The steps that need the PostgreSQL client run inside the app's own image. To run Notice without a checkout, [install with Docker](/start/install-with-docker) instead.

## Set up and start

1. In a terminal, in a clone of the repository on `main`, run the install with the pinned dependencies:

   ```sh
   pnpm install --frozen-lockfile
   ```

2. Set up the installation:

   ```sh
   pnpm os:setup
   ```

3. In your browser, open **http://127.0.0.1:5173/**.

On a Mac, `~/Notice` and `~/notice` are the same folder. If your clone is `~/Notice`, name another folder for the installation: `pnpm os:setup -- --dir ~/notice-data`.

Setup fetches the app image published for `main` or builds it locally if needed. The message `Notice is running` means setup finished. Docker starts these services again after a restart. Use `pnpm os:*` from this checkout to control them. See [Daily operations](/operate/daily-operations).

::: warning Keep it private
A standalone installation has no login. It listens on `127.0.0.1`, so nothing outside your machine can reach it. Before you [open it to a network](/start/run-with-docker#open-the-tower-to-your-network), make sure that network is one you trust, or put a VPN or an access proxy in front of it.
:::

### Options

| Command | What it does |
| --- | --- |
| `pnpm os:setup -- --dir ~/notice-test` | Keeps the installation in another folder. The default is `~/notice`. |
| `pnpm os:setup -- --offsite ~/Sync/Backups` | Copies each night's backup into a folder that a sync client copies off the machine. The folder must exist. Use a different folder for each installation. |
| `pnpm os:setup -- --tower-port 6100` | Serves the Tower on another port. |
| `pnpm os:setup -- --build` | Builds the app image here instead of fetching the published one. |
| `pnpm os:setup -- --without-backup` | Sets up without the backup worker. |

The Tower uses port 5173 and Postgres 5432, both on `127.0.0.1`. Setup checks this machine and Docker for whether each is free, uses the next free port when one is taken and prints the Tower's.

### What setup creates

One installation folder, `~/notice` unless you name another, holds everything that belongs to the installation:

| In the folder | What it holds |
| --- | --- |
| `installation.env` | This installation's choices (ports, image, folders) and the layout derived from them |
| `state/` | The app's state: saved settings, bootstrap secrets, logs and the app's home folder |
| `spokes/` | Folder for older task repository links |
| `postgres-secrets/` | The database logins, made new for this installation |
| `backup/` | The backup worker's settings and working folders |

The database's data is stored in a Docker volume named after the project (`noticeos_postgres-data`). The stack itself is `deploy/compose/stack.yaml` in the checkout; you never write a Compose file. The checkout's `.local/stack.json` points the `os:*` commands at the folder.

Before it makes anything, setup checks that the folder, the Compose project and its volumes are all new. It then applies the committed database schema, creates one workspace, and loads the default settings. The installation starts with no assets, no provider accounts and no task service: its tasks live in Ntasks, connected later under **Settings** > **Task projects** ([Keep tasks in Ntasks](/guides/keep-tasks-in-ntasks)).

## Get your first useful view

1. On **Home**, select **Add your first product**.
2. On the new product's **Data sources** tab, select **Connect** on a source.
3. Open the product's **Overview** to see its first readings.

Use **Tasks** for work and **Wall** for the TV view. Provider credentials go in on the **Integrations** page, where they are encrypted in the store. See [Secrets and credentials](/operate/secrets-and-credentials).

## Verify

- `pnpm os:status` shows `postgres`, `backup` and `noticeos` running and healthy, and the database with every migration.
- **Home** shows **Add your first product**, **Connect a source** and **Check for data**.
- **Tasks** opens before any product exists.

## If it didn't work

- Setup stops before making anything: the folder is not empty, the project already has containers or volumes, or `.local/stack.json` already selects an installation. The error message names which one; a legacy installation moves into the layout with `pnpm os:convert-legacy` ([Run with Docker](/start/run-with-docker#convert-a-legacy-installation)).
- Setup reports that the published image "was not built from this checkout's source": nothing was made. Run `pnpm os:setup -- --build`.
- Setup stops after it started making things: it lists what it made and leaves it in place for you to inspect. `pnpm os:logs` shows what the services logged.
- `pnpm run` stops with an error after you pulled new code: run `pnpm install --frozen-lockfile` again.

[Troubleshooting](/operate/troubleshooting) lists every case where a command stops, with its fix.

## Next steps

- [Add your first product](/guides/add-your-first-site)
- [Connect data sources](/guides/connect-data-sources)
- [Daily operations](/operate/daily-operations)
