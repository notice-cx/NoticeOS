# Notice Cloud demo workspace

The hosted app reads the catalog for `/demo` from a separate, active workspace.
Visitors use the same Notice pages and embedded task board as members.
The image build runs the report queries in a disposable sample database.
The app loads those reports after checking the public product catalog.
Each tab has its own sample tasks and simulated agent activity. Choices
stay in that tab. No customer session or provider credentials are used.
This workspace has no members, invitations, service grants or email enrollment.

## Start a demo-only preview

This profile uses the hosted client, server and Postgres schema. With only
the demo present, the Notice Cloud welcome at `/` explains that workspace
sign-in is unavailable and links to `/demo`. The two example products and
walkthrough appear inside that workspace. Member sign-in,
outgoing mail, agent execution and collection stay off. Adding another
workspace makes the preview fail its readiness check. Use the customer
profile for an installation with members.

Build a [public-source image](../compose/README.md) for the host's CPU.
Load the image on the destination and use its full `sha256:` image ID.
In a new private directory containing only `compose.yaml` and `install.sh`,
choose a new project name, the exact external origin and an unused loopback
port. A live install requires separate approval.

```sh
sh install.sh notice-preview https://cloud.example.com 16449 "$IMAGE_ID"
```

The installer records those settings in `.env`. It creates three new volumes.
Only the initializer and Postgres see the database administrator password.
The app reads two restricted logins. Preserve partially prepared volumes
if a step fails. Never rerun the installer on that project. For a normal
restart, run `docker compose up -d --wait` in the same directory.

Route the full hostname through a tunnel to the loopback HTTP port. Preserve
the original Host header. After confirming the new address and obtaining
permission to retire the previous demo, stop its containers and leave its
volumes intact. To send old links to the new workspace, run
`docker compose --profile redirect up -d redirect`. This uses the old
loopback port (16448 by default, configurable with `NOTICE_OLD_PORT`) and
returns a temporary redirect to `/demo`. It has no volume or database access.

## Remove old images every day

Each release adds an image of about 4 GB, and Docker keeps the old ones.
`prune-images.sh` deletes the images that no container uses, running or
stopped, and keeps the newest unused image of each compose service, so each
project's release before the current one can be started again. For a packaged
installation it keeps the version `noticeos rollback` returns to, which the
installation records in `stack-apply/previous-version.json`. It also deletes
build cache older than a week. It never removes containers, volumes or
networks.

Save it from a merged commit to a folder of its own on the server, then install
the daily run (04:17 server time) from the account that runs the app:

```sh
sh prune-images.sh --dry-run
sh prune-images.sh --install
```

The first run removes nothing. It writes down which images are in use, says so,
and the next run removes.

Each run appends what it removed and the free disk to `prune-images.log` beside
the script. It also keeps `prune-images.services` there: the images it saw in
use and the project and service each ran in, which Docker no longer says once
an image is unused. An unused image missing from that list, such as one
replaced before the first run, counts under its repository name instead.
`crontab -l` shows the scheduled line, and `sh prune-images.sh --uninstall`
removes it.

## Move an existing installation here

[Move an installation to the Cloud server](owner-move.md) is the ordered runbook
for bringing a standalone installation, with its data, beside this preview:
each step's check, where to stop and how to go back. `inventory.sh` measures
both machines without changing them, and `restore.sh` loads a backup into a new
installation.

## Run the full app here

[Run the Cloud server](server.md) covers the full app once sign-in is on: its
backups, restoring it onto another machine, and updating and rolling it back.

## Add the demo to an existing owner installation

Use only after the owner has approved the target and the change. The database
must have one active workspace with a verified owner and no pending owner
enrollment. Use the existing workspace UUID for `OWNER_ID` and a new UUID
for `DEMO_ID`. The command prints a transaction for review.

```sh
node scripts/provision-cloud-demo.mjs --owner "$OWNER_ID" --demo "$DEMO_ID" > demo.sql
```

After verifying the database selection, apply the file as the installation
administrator with `psql -X -v ON_ERROR_STOP=1 -f demo.sql`. It fails if either
the address or ID has been claimed. A second run refuses to replace anything.

Set `demoWorkspaceId` to that new UUID in the hosted configuration. Keep
the existing list of private workspaces unchanged. Activating a live
configuration and testing it require approval for those steps.
