---
title: "Try the demo"
description: "Open a decision in the Notice demo workspace and see how your answer changes the work agents can do."
---

# Try the demo

[Open the demo workspace](https://cloud.notice.cx/demo). In this demo, you’re the founder of two fictional products. You decide which changes the simulated agents can make. The demo uses the same Notice pages with sample reports. Your choices stay in this browser tab.

In **Welcome to Notice**, select **Start tour** to follow a decision from Trail Notes to **Agents** and try another one for Pinwell. The tour highlights each question with its choices and shows the agent’s related work. On short screens, select the step number to expand the tip. Use the highlighted controls or select **Next** to look around without answering. Close the guide with **Esc** or **End tour**. Select **Take a tour** to start again with your answers intact.

Select **Explore on my own** to go straight to **Home**. Open a decision there. Read the proposal in **Tasks** and choose an answer.

- [Trail Notes](https://cloud.notice.cx/demo/tasks/tn-map1?project=trailnotes.example) is a hiking app with directions and route maps. The agent proposes moving the map preview above the directions in the Bluff Trail guide. The test measures the share of guide readers who open the full map over 28 days.
- [Pinwell](https://cloud.notice.cx/demo/tasks/pw-help?project=pinwell.example) is a personal library for research papers. The link to the guide on saving papers from the web is broken. The agent found a replacement.

Open [Agents](https://cloud.notice.cx/demo/agents) to see which work can proceed and which decisions still block an agent. Explore [both products](https://cloud.notice.cx/demo/assets) to check their reports. Choose **Reset demo** and then **Reset now** to clear this tab’s choices and see the welcome screen again.

The [Notice Cloud welcome](https://cloud.notice.cx/) introduces Notice. **Explore the demo** opens the sample workspace at `/demo`. When a server also hosts member workspaces, the welcome page includes email sign-in. A demo-only server explains that sign-in is unavailable.

## Present a change locally

The [private presenter](../../scripts/presenter/start.mjs) uses disposable product pages and a local Ntasks workspace. With a local model available, you can watch it choose a replacement guide for Pinwell, inspect the task and verify the repair. Resetting that rehearsal replaces its local pages and tasks. Keep the presenter link private.

## Host the legacy simulator

The rest of this guide applies only to the older `deploy/demo` package. For the current Cloud workspace, see the [Cloud setup guide](../../deploy/cloud/README.md). Cloud visitors read a product catalog. Their visits require no simulator grant or renewal.

### Before you begin

The legacy simulator updates five fictional products, their traffic, search counts, revenue estimates, tasks and workflows. A banner shows when it last generated data. Visitors can explore Portfolio, Money, Tasks, Workflows, Integrations, Settings and the Wall in read-only mode.

- **Money** includes synthetic Mercury operating and tax reserve accounts from the first page load. A rolling 35-day bank history includes subscription and ad payouts, bills, transfers, refunds and pending or failed payments. The simulator refreshes the balances and activity hourly. Bank activity stays separate from revenue and costs.
- **Integrations** shows Google (Analytics and Search Console), Bing, the ad network and Mercury as connected through demo connections. A demo connection uses the runs that the simulator records. A failed run shows that source failing until the next success.
- **Workflows** shows three workflows, each run once as the demo starts and then every hour, so their runs are there from the first minute.

The demo package runs the compiled app, Postgres and the demo's own [Ntasks](https://github.com/notice-cx/Ntasks), which holds its tasks, on a Linux server or VM, including a Proxmox VM, behind an HTTPS reverse proxy you provide. To run the legacy package, prepare the following resources.

- Docker with Compose, and at least 8 GiB free **after** about 4 GiB for the first build.
- An exact 40-character source commit, built from the history-free public source export for that commit.
- A public HTTPS origin and a TLS reverse proxy on the same VM, or in a container sharing the ntasks service's network namespace. The proxy must pass the exact `Host` header and browser `Origin` through.
- Network access to GitHub during the build to fetch the pinned Ntasks commit.

Only the app's HTTP port is published, on the host's loopback. Postgres has no host port.

### Explore the reports

Open a product in **Portfolio** to see its traffic and journeys. **Money** shows portfolio earnings and costs. **TV dashboard** opens the demo’s saved Wall layout.

### Configure

1. Copy `deploy/demo/example.json` and `deploy/demo/example.env` to a private folder outside the checkout, for example `/operator/`.
2. In the JSON, set the full source commit, an exact UTC cutoff (`YYYY-MM-DDTHH:mm:ss.sssZ`, not in the future) and a future `serviceExpiresAt` within 366 days. This expiry controls the legacy simulator’s permission to update its data. Restarting the simulator does not extend it.
3. In the env file, set the exact image tag, the absolute config path and an unused loopback port. These examples use `demo-preview`, `/operator/demo.env` and port `16448`.
4. Choose a **new** Compose project name. Never reuse an existing installation's project or volumes.

### Build and start

1. In the checkout, build the image and check the Compose file:

   ```sh
   docker build --build-arg NOTICEOS_SOURCE_COMMIT=FULL_SOURCE_COMMIT -f deploy/demo/Dockerfile -t noticeos-demo:FULL_SOURCE_COMMIT .
   docker compose --env-file /operator/demo.env -p demo-preview -f deploy/demo/compose.yaml config --quiet
   ```

2. Prepare, start the stores, run setup, then start the app:

   ```sh
   docker compose --env-file /operator/demo.env -p demo-preview -f deploy/demo/compose.yaml run --rm --no-deps prepare
   docker compose --env-file /operator/demo.env -p demo-preview -f deploy/demo/compose.yaml up -d --wait postgres ntasks
   docker compose --env-file /operator/demo.env -p demo-preview -f deploy/demo/compose.yaml run --rm setup
   docker compose --env-file /operator/demo.env -p demo-preview -f deploy/demo/compose.yaml up -d --wait app
   ```

Setup applies the schema to its new empty store, creates the demo workspace, seeds the scenario and writes private runtime configuration.

::: tip Counting visitors
Set `NOTICEOS_DEMO_STATCOUNTER=project:security` in the private env file to add a Statcounter tag, then recreate the app. When it is unset, the pages include no analytics.
:::

### Stop, restart and update

1. To stop without deleting data, run:

   ```sh
   docker compose --env-file /operator/demo.env -p demo-preview -f deploy/demo/compose.yaml stop app ntasks postgres
   ```

   Allow up to 90 seconds.

2. To restart, run the `up` commands from Build and start again, without running preparation or setup.
3. To update, keep a copy of `deploy/demo/update.sh` outside the checkout and run it on the demo host:

   ```sh
   /operator/update.sh --env /operator/demo.env --source /operator/src
   /operator/update.sh --env /operator/demo.env --source /operator/src --commit FULL_SOURCE_COMMIT
   ```

A compatible release changes only the image tag and recreates the ntasks service and the app. A release with a different scenario version or schema creates a new project with fresh volumes. The script seeds the new project and starts it on the same port. Back up the demo before updating it.

Each build adds an image of about 2 GB, and each stopped generation keeps its image and its four volumes, so the script removes what no deploy needs. After a healthy update it removes every stopped generation except the one that update replaced, then demo images no container uses, keeping the new release and the one it replaced, and unused build cache. Before building it needs 12 GiB free for Docker. With less, it removes those unused images and the build cache, then every stopped generation. If that is still not enough it stops before building, leaves the running demo unchanged and prints `docker system df`. It never removes the running generation.

### Back up a demo

1. Stop the app, the ntasks service and Postgres.
2. Back up all four named volumes together into a new private folder with mode `0700`. Use the commands in the [legacy deployment guide](../../deploy/demo/README.md).
3. Restore only into a **new project with four new empty volumes**, never over an existing store.

### Verify

1. On the demo host, run the health check:

   ```sh
   curl --fail --header 'Host: demo.example.com' http://127.0.0.1:16448/__noticeos_health
   ```

   A healthy demo returns `{ "ok": true }`.

2. Open the demo through your HTTPS proxy. Every page shows the synthetic-data banner with the time the data was last generated.

### If it didn't work

- If setup fails, keep the volumes for diagnosis.
- If the new generation fails its health check after an update, the script starts the previous generation again.
- If the app rejects the hostname, check that the proxy passes the exact `Host` header and browser `Origin` through. See [Troubleshooting](/operate/troubleshooting).

## Next steps

- [What is Notice?](/start/what-is-noticeos)
- [Install from source](/start/install-from-source)
- [Upgrade](/start/upgrade)
