# Application container

NoticeOS runs as one Docker Compose stack of `noticeos` (this app: the Tower,
the ingest and the runner, `scripts/os-up.mjs` started by
[`entrypoint.mjs`](entrypoint.mjs)), `postgres` and an optional
[`backup`](backup.README.md) worker. Its tasks live in Ntasks, connected in the
Tower ([Keep tasks in Ntasks](../../docs/guides/keep-tasks-in-ntasks.md)); the
stack runs no task database. In production the app runs a prepared
image; in development it runs a checkout's live source
([below](#follow-a-checkout-during-local-development)). The `pnpm os:*`
commands [run the stack](#run-the-stack).

The app starts an **already prepared installation**. It never initializes or
migrates the database.

Every installation runs from one definition, [`stack.yaml`](stack.yaml). It
includes each service's own file (Postgres beside its scripts, the app in
[`compose.yaml`](compose.yaml)) and the small shared files in
[`stack/`](stack): one network that the project creates, and data volumes that
it names but never creates. [`backup.compose.yaml`](backup.compose.yaml) is added on top when the
installation has a backup worker. The installation folder's `installation.env`
supplies every value ([`scripts/installation-layout.mjs`](../../scripts/installation-layout.mjs)
writes it), so nobody writes a Compose file for an installation:

```sh
pnpm os:setup            # a new installation in ~/noticeos (-- --dir <folder>), started
pnpm os:convert-legacy   # the installation .local/stack.json selects, moved into the layout after you confirm
```

`os:setup` needs only Docker, Node and pnpm: it takes main's
[published image](#update-the-app-from-main), checked against this checkout's
source, or builds `main` into the image when none is published (`-- --build`
always builds). It writes the folder and new secrets, creates the Postgres data
volume, starts Postgres, and runs the steps that need psql inside a one-off app
container (`entrypoint.mjs setup`: the frozen schema and one workspace on a
database it proves empty, and the System's asset). It then
starts the app and the backup worker, loads the default settings
(`entrypoint.mjs seed-settings`) and writes `.local/stack.json`. It stops
without making anything when the folder already has content or a project
container, volume or network already exists.

`os:convert-legacy` reads the running stack as Compose resolves it and plans
the same stack from the layout: the same project, image, ports, data volumes,
secrets and folders. It prints every remaining difference, and applies only
after you type `convert`: it stops the stack, copies the installation's own
folders (state, both secrets folders, the backup worker's declaration) with
their modes, checks every copied secret, starts from the new folder, and
rewrites `.local/stack.json` only once that is healthy. If the new stack fails
to start, the command starts the old stack again; `-- --undo` does the same
later. Old files are never changed. An app on live source is planned from the
prepared stack `os:dev` recorded: it returns to that image for the move
(`os:prod`'s step) and runs the checkout's live source again afterwards
(`os:dev`'s).

## Install with Docker alone

An installation needs no checkout, Node or pnpm:

```sh
docker run --rm ghcr.io/notice-cx/noticeos:main launcher | sh -s -- setup
```

The image prints its launcher, [`noticeos`](noticeos) (`entrypoint.mjs launcher`),
and `sh` runs it. `setup` takes `os:setup`'s options (`--dir`, `--offsite`,
`--tower-port`, `--project`, `--without-backup`); `--image` and `--build`
need a checkout. Afterwards the folder's own launcher runs every command:

```sh
~/noticeos/noticeos status    # status, logs, start, stop, restart, apply, backup, capacity, run-job, collect, refresh-anomalies, update, rollback, migrate
```

Each does what the `pnpm os:*` command of the same name does, with the same
options and no `--`, run by
[`scripts/noticeos-cli.mjs`](../../scripts/noticeos-cli.mjs) in a short-lived
container that mounts only the Docker socket and the installation folder at
its own path (setup also the offsite folder), and writes as the host user.
`setup`, `update` and `migrate` run main's newest published image; the other
commands run the image the app runs. `NOTICEOS_IMAGE` names another image for
those three and `NOTICEOS_DOCKER_SOCKET` another socket. The image includes the
Docker CLI and Compose for this; the app itself never connects to Docker.

`noticeos refresh-anomalies --asset example.com` previews current count-alert
changes from stored reports without provider calls. Repeat with `--apply` and
the printed `applyToken` to apply that exact plan within ten minutes. The
checkout command is `pnpm os:refresh-anomalies -- --asset example.com`.
[The signal contract](../../docs/02-signal-contract.md#refresh-count-alerts-from-stored-reports)
describes eligibility, preserved decisions, limits and retry behavior. Both
preview and apply require specific operator approval for an existing installation.

### Prepare existing signal archives for customer mode

Run this step in the running standalone app before switching its profile.
Use an app image that includes `customer-archive` and verify a complete
[installation backup](backup.README.md) before preparing copies.

```sh
~/noticeos/noticeos customer-archive --plan
~/noticeos/noticeos customer-archive --prepare <workspace-id> --backup-bytes <verified-backup-size-in-bytes>
```

With a checkout, use `pnpm os:customer-archive --` with the same arguments.
The plan reports the workspace, the number and compressed size of its
historical objects, and estimates for additional archive and backup space.
Use the verified backup's total size for `--backup-bytes`. Leave room on the
backup destination for another set that includes the added archive bytes.
Preparation checks capacity on the archive volume before writing and
processes a bounded batch at a time. If interrupted, rerun the same command
to resume. Wait for `complete: true` for the selected workspace before switching.
The standalone app keeps collecting afterwards. If it saved more reports, the
plan shows `complete: false` again; the same command then copies only those.

The command verifies the historical objects against their recorded report
identities and copies the compressed bytes into the workspace's own prefix
in the same local archive. The existing reports, database rows and original
archive objects stay in place for standalone rollback. Customer report
processing uses the completed copies. Preparation makes no provider calls.

Setup from the image pins the app to that same image, tests each host port by
having Docker publish it, and adds to the folder the launcher, its
selector `stack.json` and `stack/`, a copy of the stack definition taken from
the image. `migrate` connects to Postgres on the installation's network, and
`status` shows as `main:` the newest published commit, read from the registry.

`noticeos update` ([`scripts/image-update.mjs`](../../scripts/image-update.mjs))
moves the image and the definition copied out of it together, after you type
`update` (`--confirm update` without a terminal). The new definition is staged
in `stack.next/`; `stack/` becomes it, `stack.previous/` keeps the one before,
and `NOTICEOS_APP_IMAGE` names the new image. Every service whose declaration
changed is recreated as `os:apply` recreates it, under the same lock; if a
service does not become healthy, the command returns the definition, the image
line and the services to the version before. It stops without changing
anything when `installation.env` has an unapplied edit, a service is not
healthy, the database lacks migrations (`noticeos migrate --apply` first), the
Postgres roles changed or the image has no commit and schema labels.
`noticeos rollback` returns to the version before; it does not run when the
database schema changed since that version.

To build an image by hand, create the build context with the repository's explicit public source allowlist:

```sh
node scripts/container-context.mjs --destination /absolute/new/context
```

The destination must be new and outside the checkout. The builder rejects
symlinks before copying. It excludes `.git`, `.beads`, installation files,
runtime state, secrets, backups and private artifact roots. Its
`container-source.json` records each copied input's SHA256. Build that context,
never the checkout:

```sh
docker build --platform linux/arm64 --file /absolute/new/context/deploy/compose/Dockerfile --tag noticeos-local:compose-proof-review /absolute/new/context
```

`installation.env` sets these for the app service, among the rest of the layout:

| Variable | Value |
|---|---|
| `NOTICEOS_APP_IMAGE` | The local image ID setup or `os:convert-legacy` recorded; `os:update` pins later ones, and `noticeos update` rewrites this line |
| `NOTICEOS_STATE_DIR` | The installation folder's `state/` |
| `NOTICEOS_SPOKES_DIR` | The folder holding the linked task repositories; `spokes/` unless the installation keeps them elsewhere |
| `NOTICEOS_NETWORK` | The installation network, `<project>_installation`, which the project creates |
| `NOTICEOS_TOWER_BIND` | Where the Tower listens on the host: `127.0.0.1` (this machine only; the default when the line is absent), `0.0.0.0` (every interface) or one IPv4 address |
| `NOTICEOS_TOWER_PORT` | The Tower's host port |
| `NOTICEOS_APP_UID`, `NOTICEOS_APP_GID` | Owner of the private mounted files: the account that ran setup |
| `TOWER_ALLOWED_HOSTS` | Additional hostnames for Tower, separated by commas or spaces |
| `NOTICEOS_COMMANDS` | Only without a checkout: the launcher the commands run through, `${NOTICEOS_INSTALLATION}/noticeos` |

[`compose.yaml`](compose.yaml) also passes the app the installation's
host-side values, `NOTICEOS_HOST_*`: the folder, the Tower's address and port,
the database ports and the launcher. The Tower shows them read-only under
**Settings** > **Installation**; for an app recreated before these values
existed, that page shows the apply command instead.

The state mount appears at `/state`. Settings exports and host task links live
in `/state/installation`; bootstrap secrets use the existing
`/state/workers/ingest/.dev.secrets.json` format described in
[doc 06](../../docs/06-operations.md#bootstrap-secrets-vs-integration-credentials).
Runtime archives, logs and records stay in `/state/.wrangler` and
`/state/.local`. The linked task repositories appear at `/spokes`; host links
must name those stable container paths. The two mounts must already exist; Compose never creates an
empty substitute for them.

The app's home folder is `/state/home`, which the app makes when it is missing.
The Postgres bootstrap address must name `postgres:5432`. Product settings, the
Ntasks connection and provider credentials are connected through the Tower.

Postgres is a separately managed durable service, published on `127.0.0.1`
only. Of the app's ports, only Tower port 5173 is published, on the
host address `NOTICEOS_TOWER_BIND` names (`127.0.0.1` unless the installation
chooses otherwise). The ingest endpoint listens only on loopback inside the
application container and is never published. The app has a read only image.
Tower listens on the container interface so Docker can forward the published
port; the host binding sets which of the host's interfaces can reach it.

To open the Tower to a trusted network, set `NOTICEOS_TOWER_BIND` to `0.0.0.0`
or one IPv4 address of the host and run `pnpm os:apply`
([below](#change-a-setting)); its plan prints a warning that other devices
will be able to reach the Tower. Standalone has no login, so every client that
reaches it can read and change the installation's data. Devices reach it by IP
address; a machine name must be listed in `TOWER_ALLOWED_HOSTS`, because the app
runs in a container and cannot read the host's own name. Keep the hostname allowlist; never set it to
allow every host.

The app has no Docker socket; only the launcher's short-lived containers do. Vite's configuration cache uses an ephemeral
tmpfs; other runtime caches use the state mount. Optional development metadata
and telemetry requests are disabled. The health check requires a fresh,
supervised runner, an armed scheduler, and both internal health endpoints.
The [declared backup worker](backup.README.md) adds portable capture and recovery;
health also reports its availability and fails when a configured worker is unavailable.


## Run the stack

Every `pnpm os:*` command acts on the stack the ignored `.local/stack.json`
selects; `os:setup` and `os:convert-legacy` write it, naming the Compose project,
`stack.yaml` (and the backup layer), the installation's `installation.env` and
the local Docker socket. `-- --config /absolute/stack.json` names another
installation's selector. The stack must already have `noticeos` and
`postgres` containers; `backup` is supported when present. An installation set
up while its tasks were in Dolt keeps its stopped `dolt` container and data
volume, which the commands do not list, start or remove. When the stack has
other unexpected services or replaced containers, the commands stop with an
error.

```sh
pnpm os:status       # each service's state and health, the database's migrations, the app's commit, whether main is ahead
pnpm os:logs         # recent logs; -- --follow, -- --lines N, -- <service>
pnpm os:start        # Postgres, then backup, then the app, each healthy first
pnpm os:stop         # the app, then backup, then Postgres
pnpm os:restart      # the whole stack in dependency order, waiting for health
pnpm os:restart:noticeos   # only the app; :backup only the backup worker; :postgres the database, with the app and backup worker stopped until it is healthy
pnpm os:apply        # edits to installation.env, after you type `apply`
pnpm os:backup       # one backup now, inside the app container
pnpm os:run-job -- "0 6 * * *"   # fire the jobs scheduled on one cron expression now
pnpm os:run-job -- --id portfolio-brief   # run exactly this named job through the live scheduler
pnpm os:collect -- --asset example.com --families posthog-events   # one asset's report families now; DataForSEO calls are billed
pnpm os:refresh-comparison   # every GA4 site's last-week comparison now, instead of at its next hourly attempt
pnpm os:capacity     # the store's size and growth per table; -- --json
pnpm os:mcp          # at a terminal, the line that connects an agent to the Tower's /api/mcp; run by an agent, the same server over stdio; -- --actor <name>
```

Without a checkout, run each as `~/noticeos/noticeos <command>`, with the same
options and no `--` ([above](#install-with-docker-alone)).
For example, `~/noticeos/noticeos run-job --id panel-refresh` rebuilds local
research summaries. The supported IDs, Tower action and refusal behavior are
documented in [Run one local job now](../../scripts/README.md#run-one-local-job-now).

### Customer mode on the existing app service

The app supports a customer profile for a separately enrolled installation, from a prepared image or a mounted development checkout. Standalone is the default. Both profiles use the existing `noticeos` service, published Tower port and Postgres database. Customer mode uses the current `.wrangler/state/v3` archive at its original bucket name. Hosted reads require workspace-prefixed archives. Older unprefixed archives remain available in standalone mode.

The default customer address is the published loopback port. For a Tower already used on a home network, set `towerOrigin` in the private customer declaration to its exact address, such as `http://tower.local:5173`. Its hostname must appear in `TOWER_ALLOWED_HOSTS` and its port must match the existing published port. This opts that installation into browser sign-in over unencrypted HTTP on that network. Use it only on a network where the session can travel over HTTP. The browser cookie belongs to that one host.

For a customer server behind a TLS tunnel on the same machine, set `towerOrigin` in the private declaration to the exact public origin, such as `https://cloud.example.test`. Include only the hostname in `TOWER_ALLOWED_HOSTS`. Keep `NOTICEOS_TOWER_BIND=127.0.0.1` and Google setup mode off. The tunnel must preserve the public Host header when forwarding to `http://127.0.0.1` on the published Tower port. The origin uses standard HTTPS without a path or trailing slash. The app checks the declared address at startup and rejects a different Host, Origin or conflicting forwarded host, port or scheme. Sign-ins through the same tunnel peer share one rate limit. Forwarded client addresses do not change it.

Before switching, complete [Prepare existing signal archives for customer mode](#prepare-existing-signal-archives-for-customer-mode) so older reports are also available in customer mode. Follow [Prepare the Postgres logins on the existing local stack](../../scripts/README.md#prepare-the-postgres-logins-on-the-existing-local-stack) to enable the dedicated logins and add the Postgres access rule before preflight. The role tool requires confirmation of the exact Compose project when applying or rolling back changes.

Prepare `state/installation/customer-runtime.json` as a regular file owned by the application UID with mode `0600`. Set `format` to `noticeos-compose-customer/1`. Its `database` object contains `identity` and `grant`, with URLs for `noticeos_identity` and `noticeos_service_grant` on the same internal `postgres:5432` database the existing app uses. `identitySecret` must match enrollment. The single entry in `workspaces` contains the enrolled `workspaceId` and `serviceId` for its `workflows.run` grant. Configure SMTP delivery or list mailbox recipients as described below. The app reads the existing application role URL and encryption key from its bootstrap file.

For a shared demo rehearsal, set `demoWorkspaceId` to the UUID of an already prepared synthetic workspace on the same database. Keep only the customer in `workspaces`. The customer needs a valid permanent address. The demo needs the permanent address `demo`, active status, no members or pending invitations and the two live products in order, Trail Notes and Pinwell. Existing installations with the original five sample products can keep their database. The public workspace shows only Trail Notes and Pinwell. The server checks both addresses at startup and verifies the catalog on each public read. It never creates the demo or grants a visitor control over it.

This setting adds the welcome screen at `/` and opens the Notice app at `/demo`. The browser reads the verified product catalog at `/demo/data/public` and loads the sample reports packaged in the image. Answers change the sample task board in that tab. Customer sign-in and the private rehearsal cannot enable public writes. Without the setting, Compose requires exactly one workspace.

**Keep a separate single-workspace copy for rollback.** Finish owner enrollment and verify sign-in before adding the demo to the rehearsal copy. Standalone cannot open a database that also contains the demo.

To create more customer workspaces from the Tower, list the sign-in emails of the people who run this server in `installationOperators`, up to 16, and restart the app:

```json
"installationOperators": ["operator@example.test"]
```

Each of them signs in with their own workspace and gets **Settings** > **Customers**, which creates a workspace and invites its owner without a command, a file change or a restart. Without the list the page does not exist. The app compares the list with the verified email of the signed-in account on every request, and owning a workspace gives no access. Leave out `mailRecipients`, which would limit who can be invited. A workspace created this way stays out of `workspaces`: the server finds it in the database, and `workspaces` keeps the one entry it needs to start. The database needs migration `0047_tower_created_workspaces.sql`. [Customer workspaces](../../docs/operate/customer-workspaces.md) has the steps for the operator.

On a home-network Tower, local senders of reports and releases run inside the app container and use its loopback socket on port 5173 with the configured Tower Host header. The LAN listener serves the browser.

Use `siteReports: true` to let sites send their own reports and record their own releases, each with a token that a workspace owner or operator issues for that one site. They are sent to the Tower address: the loopback or home-network one, or with an HTTPS `towerOrigin` the public one. **With an HTTPS `towerOrigin` this opens `POST /api/pulse` and `POST /api/annotations` to the internet**, so a server that holds real data needs its owner's approval first. The token is the whole authority: it names the workspace and must belong to the site the request names. The second address records a deploy, dated when it arrives, and no other event.

A request that the token does not allow gets the same `401`, whether or not the site exists. These cases have other answers:

| Request | Answer |
| --- | --- |
| Another method, or a query in the address | `404` |
| A `Host` or forwarded address that is not the Tower's, or an `Origin` of another site | `400` or `403` |
| A body that is not JSON or is too large, with a token of the right form | `400` |
| The right token, with a report or release whose content is not valid | `422` |
| A refused token after ten refusals with that token and site, or sixty from one address, within 15 minutes | `429` |
| The right token, after 400 reports, 10 MB of reports or 200 releases of that site in 24 hours | `429` |
| More requests at once than the server works on | `503` with `Retry-After` |
| The database cannot be reached | `503` |

The refusal counts are kept in the database and outlast a restart. They never stop the right token. Behind a tunnel every sender has the tunnel's address, so that is also true when the count of that address is full. A request with no token, a malformed one, a cookie or another kind of event is refused without the database and is not counted.

The server works on at most eight of these requests at once, and three for one workspace. Requests with a made-up or malformed token share three places, so they cannot take the database connections that pages and other sites use. The server recognizes the tokens it issues from a mark made with `identitySecret`. The mark only decides where a request waits, never whether it is accepted. A token issued before this version, or before `identitySecret` was changed, still works but waits with the made-up ones; replace it to have it recognized. Put a limit on the number of requests at the tunnel or proxy too: the server still has to answer each one, and very many at once with an issued token, a replaced one included, can make other senders wait or get `503`.

Use `ntasksOrigin` to name the already connected separate Ntasks service. Use `googleDaily: true` to authorize scheduled Google reads for already connected credentials, including service accounts. Both external connections stay off by default.

To give every workspace one Google sign-in app, set `GOOGLE_OAUTH_CLIENT_ID` and `GOOGLE_OAUTH_CLIENT_SECRET` in the bootstrap file, `state/workers/ingest/.dev.secrets.json`, and restart the app. Both values are needed; with one missing, the server has no host app. Register one web client in the Google Cloud console for both sign-ins and list both redirect addresses on it: the address people sign in from followed by `/api/integrations/google/oauth/callback` and by `/api/integrations/adsense/oauth/callback`. With an HTTPS `towerOrigin` that is the public address. Otherwise it is the setup window's `127.0.0.1` address. A workspace that stores no app of its own then has one button, **Continue with Google**, on its Google and AdSense panels. The app passes the two values only to the Workers that start, complete and use those sign-ins, and no workspace can read or change them. A bootstrap file that already holds both values from standalone use supplies the host app from the first start in customer mode. The rule for a workspace that stores its own app is in [Connect Google](../../docs/guides/connect-google.md#which-app-a-sign-in-uses).

To connect or replace Google or AdSense sign-ins after the switch on a server with an HTTPS `towerOrigin`, use **Integrations** at that address. The sign-in finishes there, and an expired one is replaced the same way. A workspace that stores its own Google app needs the two public redirect addresses on that app too. With a home-network or loopback address, [open Google setup on the Tower Mac](#connect-google-and-adsense-on-the-tower-mac).

To continue existing scheduled provider reads, include `mediavine`,
`stripe`, `bing-webmaster`, `posthog`, `clarity`, `mercury`, `adsense`,
`tempo-mpp` or `crux` in `collectorProviders`.
Set `extendedArchives: true` to include the additional archive reports for
authorized Google and Bing connections.

To add Microsoft Clarity, list `clarity` in `collectorProviders` and restart
the app. An owner or operator then pastes each project's token in
**Integrations**, and the Clarity job joins the schedule within the hour. Until
a token is saved, nothing is collected and the preflight says that Clarity
waits for a connection. A token kept as an environment binding in standalone
mode does not carry over, so paste it here.

To collect the bank account, AdSense, Tempo sales or page speed, list
`mercury`, `adsense`, `tempo-mpp` or `crux` in `collectorProviders` and restart
the app. Each job runs once per workspace and only for a workspace that has
connected the source. It joins the schedule within the hour, at the time shown
on the source's **Manage** panel, and until then the preflight says that the
source waits.

| Name | Job | What a workspace needs first | Addresses it may read |
| --- | --- | --- | --- |
| `mercury` | **Bank balances and activity**, hourly | A Read Only token on the **Mercury (banking)** card | Two lists at `api.mercury.com`: accounts and transactions |
| `adsense` | **AdSense revenue**, daily | A Google sign-in on the **Google AdSense** card and a site matched to a product | Sites and earnings reports at `adsense.googleapis.com`, and Google's token renewal |
| `tempo-mpp` | **Tempo MPP sales**, hourly | Saved Tempo settings with **Collect payments automatically** on | Five read-only calls at `rpc.tempo.xyz` and `rpc.moderato.tempo.xyz`, and the sale record address of each approved product |
| `crux` | **Page speed**, daily | A key on the **Chrome UX Report (page speed)** card | One query at `chromeuxreport.googleapis.com` |

A Tempo payment becomes revenue after the product confirms the sale at
`/api/internal/tempo-sales`. Two things allow that read: the product's own
HTTPS origin is listed for it in [`siteChecks`](#site-checks-messages-and-automatic-tasks),
and an owner or operator saves the token the product accepts under **Sale
record tokens** on the **Tempo MPP** page of **Integrations**. The app never
uses a token from `ASSET_TOKENS` for it. Until both are in place, payments are
listed as **Awaiting a sale record** and no revenue is booked.

These settings are the limit for every workspace. Within it, a workspace's owner switches each source on and off under **Settings** > **Data collection** > **Sources**, and the next scheduled run follows the choice without a restart. An owner cannot switch on a source this file does not allow, and paid research stays off until its `paidDataForSeo` entry exists. A workspace whose owner has chosen nothing collects from every source this file allows, as before.

These settings also decide what the buttons in the app reach. An owner or
operator can connect, test and collect from each provider listed in
`collectorProviders`, from Google when `googleDaily` is on, and from the
webhooks in `revenueNotices`. Google and AdSense sign-ins work wherever the
address allows them. DataForSEO connections can be tested once a
`paidDataForSeo` entry exists, and its collections run on their schedule or
with **Run now**, within the approved cap. Any other provider shows **Off on
this server · Its administrator can turn it on**: no request leaves the
server and the saved key keeps its state. Restart the app after a change.

**Run now** on a workflow's page runs the jobs this server schedules for that
workspace, on the same sites and within the same limits. One job runs at a
time in each workspace, and a requested run goes ahead of scheduled work that
is waiting. When its job is paused, or stops collecting a site, before the run
starts, the job's history shows it as **Skipped** with the reason. Viewers
cannot start runs. Backups cover every workspace on the server, so run one by
hand with `noticeos backup`.

`noticeos collect` works in customer mode for one thing: past days of the two
Google Analytics visitor reports, for one site of the one declared workspace and
at most 31 days at a time.

```sh
~/noticeos/noticeos collect --asset example.com --families visitor-devices,visitor-landings --start 2026-09-01 --end 2026-09-28
```

It needs `googleDaily` and `extendedArchives`, runs as the site's own archive
job, and appears in the job log as a manual run. Other scheduled jobs of that
workspace wait until it ends, at most ten minutes for each report. If another job
is still running after three minutes, it collects nothing and says so. The weekly
DataForSEO collection makes room: it pauses after the search it is on, the request
runs, and the collection goes on. The command prints the days still missing. Run
the same command again to collect only those. The app answers it only from inside
its own container.

Each request a job sends waits as long as its own reader allows, such as 20
seconds for a Google Analytics, Search Console or Bing read, and never more
than 60 seconds; a model generation keeps its own limit. A request that runs
out of time is recorded as `request_timeout`, and one that cannot reach the
provider as `request_failed`, each with the error it hit, such as
`Network error after 170 ms: fetch failed getaddrinfo EAI_AGAIN`.

`noticeos logs noticeos` shows one JSON line per event in customer mode:

- `"event":"start"`: the app started, after an update or a restart.
- `"event":"job"`: a run ended. It gives the job, the workspace ID, the
  occurrence (a site appears only as a hash), its `state`, the time it took in
  `ms`, its time limit in `limitMs`, and the counts it returned. A backup adds
  `ok`, and a failed backup its `stage` and `cause`.
- `"event":"egress_failure"`: a request that could not be sent or ran out of
  time, with the Worker, the provider (`other` for a site's own pages),
  `timeout` or `network`, and the same cause the job records.
- `"event":"permission"`: a workspace's scheduled jobs stop within 30 days.
  It gives the workspace ID, the date in `expiresAt` and the days left in
  `daysLeft`, once a day until the
  [permission is renewed](../../scripts/README.md#renew-a-workspaces-scheduler-grant).
- `"event":"worker"`: a warning or error the app wrote, as its event name.

The lines hold no addresses, keys, request or response bodies, email
addresses or site names. The hash that stands for a site is a plain SHA-256 of
its asset ID and, for an archive job, the report. Someone who has the log and
guesses a site can compute the same hash and confirm it, so share the log only
with people who may know which sites the workspace has. `noticeos update`
recreates the container, and the new container starts an empty log.

The app keeps the same lines in the installation's folder, where an update
leaves them. To read what it logged before an update:

```sh
tail -n 200 ~/noticeos/state/.local/compose-customer/app.log
```

Older lines are in `app.log.1` beside it. Each file holds up to 5 MB, and the
two together hold about a month for six sites.

Paid DataForSEO collection requires a separate `paidDataForSeo` entry in the
private customer declaration. Set `workspaceId`, the saved DataForSEO
`connectionId` and its `secretVersion`. In `assets`, list each approved asset
as an object with its `asset` ID and its own `families` array. Only the reports
named there are collected. A release refuses the whole entry when it names a
report that release does not have, so add a new report's name, such as
`competitor-terms` or `competitor-questions`, after the update that brings it,
and remove it before going back to an earlier release. Set `weekly`
and `recovery` independently to approve the regular collection and daily
recovery of reports missed during an internet outage. The same
`approvedMonthlyCapUsd` covers all approved assets and both jobs. Each
request is subject to the lower of that ceiling and the monthly data cap in
Settings, using the UTC calendar month. An unconfirmed charge reserves its
amount for that month. Provider-confirmed completion and cost block another
purchase of the same request for that report date, even when the result
cannot be archived. The preflight checks the workspace, saved connection,
eligible assets and cap without contacting DataForSEO. After replacing or
rotating the credential, review the saved connection and update the private
approval before resuming paid collection. Keep this app release when returning
to standalone after a paid run so it still applies saved reservations and
checks for unconfirmed requests.

With daily recovery enabled, the job also checks paid responses saved before
an archive write failed. It publishes a matching response under its original
UTC report date, using the charge already recorded for that request. Replaying
a saved response makes no DataForSEO request. The job checks recorded archive
failures and up to seven recent days of confirmed purchases for interrupted
writes without a failure record. Recovery checks the currently approved assets
and requires the saved request to match its report settings. An incomplete or
mismatched response stays in storage and leaves a failure for that date.
Temporary copies are removed only after the report is recorded and its
archive is verified.

For each enabled nightly site report or counter feed already pulled by this
app, add a `sitePulls` entry with the
enrolled `workspaceId`, its `asset` ID and the exact approved HTTPS `urls`
from its saved settings. One entry can cover a nightly report and site counter
feed using the same asset bearer. The preflight checks that the existing
`ASSET_TOKENS` map has a bearer for that asset. Keep the bearer in that map.
A workspace owner or operator can change a site's **Metrics endpoint** in its
Settings only to an address listed for that site; any other address is refused
with **This server may not read that address**.

From a checkout, run `pnpm os:customer-check` to check the prepared config, workspace, identity login, schedule grant, network and compiled app before the switch. The current installation launcher exposes the same check as `noticeos customer-check`. The check runs inside the app container. With mounted source, it builds the checkout in a temporary directory and removes that directory after verification.

The app reads `state/installation/customer-runtime.enabled` on startup. To select customer mode in an approved disposable rehearsal, write `noticeos-compose-customer/1` followed by a newline into that file with the same ownership and permissions, then run `pnpm os:restart:noticeos` or the installation launcher's `noticeos restart noticeos`. On a single-workspace database, remove the enable file and restart the app again to return to standalone. Postgres, archives and the connected Ntasks project keep writes made during the rehearsal. The customer scheduler holds no database connection between its minute ticks. Each scheduled job occurrence is claimed in the store's job journal, so a second customer scheduler on the same database runs none of them again. The journal keeps every run in full for 30 days and every run that did not succeed for good. After 30 days, each job's successful runs of one UTC day become one line with their count and last outcome, and the store refuses to run any of them again. Paid jobs (DataForSEO and the portfolio briefing) keep every run. The day lines come with migration 0044: apply it with `noticeos migrate --apply` before updating to this version. Until it is applied, this version removes nothing and runs its jobs as before.

#### What customer mode leaves out

Customer mode answers a fixed list of addresses and refuses the rest. It leaves out the **Installation** panel in Settings, importing keys from an old settings file, the two jobs for the retired local task list, the permanent minute-by-minute visitor history, weather on the Wall and agents saving journeys. The Wall still shows each site's live visitor count and its **Today** chart, which it reads from Google when it asks and every 20 minutes in the background. To fill today's line, the server keeps each site's live minutes for two days in `live_traffic_readings` and deletes older ones automatically; see [Site checks, messages and automatic tasks](#site-checks-messages-and-automatic-tasks). [`customer-mode-routes.ts`](../../apps/tower/test/customer-mode-routes.ts) lists every standalone address and job with what customer mode does with it, including those it does not have yet. Its test fails when a new address or job is not listed.

#### Site checks, messages and automatic tasks

The hourly freshness job records the Tower’s daily source and connection history from the workspace’s stored evidence. For website uptime, search accessibility and icon checks, add an entry to `siteChecks` with `workspaceId`, `asset` and `origins`. List the site’s full HTTPS origin and each canonical host its redirects or sitemap need. The same entry authorizes the two public connectivity checks the collector uses when a site cannot be reached. With `tempo-mpp` in `collectorProviders`, it also authorizes reading that product's Tempo sale records with the token its workspace saved.

With `googleDaily: true`, an owner's or operator's Wall shows two things for each site with Google Analytics. The server reads both from Google when the Wall asks, with that workspace's own Google connection, for the sites in that workspace, and keeps each answer in its cache for every Wall of that workspace:

- The live visitor count: users in the last 30 and the last 5 minutes, over a bar for each of the last 30 minutes. Each answer is kept for two minutes, so a site costs two realtime requests every two minutes while a Wall is open. When Google reports that a property's realtime quota is running low, the server waits 5, 15 or 60 minutes before asking again, and the Wall shows how old the count is.
- The **Today** chart: today's activity hour by hour beside the same weekday last week, as at home. The server asks Google's standard report for today's processed minutes at most once every ten minutes, or once an hour when Google reports that the property's reporting quota is running low, and asks for last week's minutes with the first of the day's reads, and again with the first read that succeeds after Google refused one. The live counts never wait for this report: the Wall draws the last chart it has, and a newer one with its next reading, half a minute later. The first chart of the day arrives the same way. Google processes minutes two to three hours after they happen. To fill those hours, the server keeps each live read's 30 minutes for two days in their own table, `live_traffic_readings`, and deletes older ones automatically when it saves a new read and with each hourly freshness job. The scheduled `ga4-realtime` job makes the same live read every 20 minutes, so the line stays filled while no Wall is open. Google's processed minutes replace the kept ones as they arrive. Time when the server was off shows as a gap in the line, never as zero.

With no Wall open, the server asks Google only for that 20-minute live read: two realtime requests per site every 20 minutes. A refused request is asked again after a minute, or after five minutes when Google answers that it has too many requests (HTTP 429), or later when Google names a later time. Apart from the kept live minutes, nothing these reads return is saved in the database. **Erase history** deletes a removed site's kept minutes with the rest of its history, and backups include them. A viewer's Wall shows neither: its **Today** tile shows the reported daily figure. The table comes with migration 0043: apply it with `noticeos migrate --apply` before updating to this version.

To show upcoming meetings on the Wall, connect the calendar feeds in **Integrations** and add `{ "workspaceId": "...", "origins": ["https://calendar.google.com"] }` to `calendars`, one entry per workspace. List the HTTPS origin of every feed, without its path: the path is a secret and stays in the encrypted connection. A feed at any other address is not requested. Saving or testing one says **This server may not read that address**, and the Wall leaves its meetings out. Workspace owners and operators see the meetings; a viewer does not.

To write Home's AI briefing, add `{ "workspaceId": "...", "baseUrl": "https://models.example.com/v1/" }` to `models`, one entry per workspace. `baseUrl` is the OpenAI-compatible model service the briefing calls, ending in `/`, at a public HTTPS address this server can reach; a model running on someone's own computer cannot be reached from the server. An owner or operator then connects that model in **Integrations**. Listing, testing or saving a model at any other address says **This server may not read that address**, and nothing is sent to it. The briefing runs only when an owner or operator presses **Run now**, on Home or on the workflow's page, and never on its schedule; a remote model service may charge for each one. Viewers read the briefing.

To send error alerts, data source failures, backup failures and daily revenue notices, connect a webhook in **Integrations**, then add `{ "workspaceId": "...", "webhookId": "..." }` to `revenueNotices`. One entry covers every notification type routed to that webhook. Add an entry for each further webhook the workspace routes to. For Discord, the webhook ID is the number after `/api/webhooks/`. For Slack, it is the two segments after `/services/`, such as `T000/B000`. A service that takes Discord-style webhook addresses at its own domain, such as a self-hosted chat server, also needs its address in the entry: `{ "workspaceId": "...", "webhookId": "...", "origin": "https://chat.example.com" }`. That entry accepts only `https://chat.example.com/api/webhooks/<id>/<token>` for that ID, and refuses the same ID at discord.com or any other address. `origin` is an HTTPS address with no port or path. The encrypted connection holds the complete URL. Daily revenue notices also need their switch in Settings.

Messages go out on the **Operator notifications** schedule, five minutes past each hour by default, and a refused message is sent again on the next run. A message routed to a webhook without an entry stays unsent, and the run is listed as failed in **Workflows**. A failed or missed backup raises its alert at the hourly freshness check. The sender drops messages more than 24 hours old, except a backup alert that is still open.

To enable automatic Ntasks search reviews and outcome updates, set `ntasksOrigin`, connect a writable project-scoped service credential and map each asset to its Ntasks project. Add `{ "workspaceId": "...", "serviceId": "..." }` to `taskFollowups`. Use a separate scheduler identity for task writes. A database administrator can create its expiring grant with the following statement after owner enrollment. In a `psql` session for the installation database, set `workspace_id` and `scheduler_id` to the ordinary scheduler’s IDs from the declaration, and `expires_at` to the approved expiration. Save the returned `service_id` with the matching workspace in `taskFollowups`.

```sql
INSERT INTO noticeos_platform.workspace_service_grants (service_id, workspace_id, actions, expires_at)
SELECT gen_random_uuid(), workspace_id, ARRAY['workflows.run', 'tasks.write'],
       least(expires_at, :'expires_at'::timestamptz)
FROM noticeos_platform.workspace_service_grants
WHERE workspace_id = :'workspace_id'::uuid AND service_id = :'scheduler_id'::uuid
  AND revoked_at IS NULL AND expires_at > now() AND :'expires_at'::timestamptz > now()
  AND actions = ARRAY['workflows.run']::text[]
RETURNING service_id, workspace_id, expires_at;
```

Both grants expire. [Renew each one](../../scripts/README.md#renew-a-workspaces-scheduler-grant) before its date.

Preflight checks that the selected webhook matches the saved Discord connection and that the automatic task grant is active. These two checks run against the local database. The search review job checks the published version against the collected reports before it creates a task. Outcome updates use saved measurements. The separate service grant and the selected Ntasks project's write access must both be active. To stop automatic filings, pause **Search review tasks** and **Outcome task updates** in the schedule editor, or revoke the dedicated service grant. Manual task editing uses the existing Tower connection.

With a configured backup worker, the preflight checks the private backup request channel and verifies access to the saved Ntasks workspace's backup route. In **Integrations → Ntasks**, connect the project-scoped **Service credential**, the **Ntasks workspace ID**, and a separate **Backup credential** with only backup access. The readiness check requires the customer schedule, compiled Tower and ingest Workers, and a ready backup worker. If Ntasks or the backup worker does not answer while the app starts, the app repeats the check until both do. `noticeos backup` runs a manual backup alongside the nightly schedule. `noticeos run-job` remains in the standalone profile; in customer mode people use **Run now** in the app. See the [backup and restore procedure](backup.README.md).

Run the isolated full-image test with a prepared local proof image tagged `noticeos-local:compose-proof-<id>`.

```sh
NOTICEOS_TEST_CONTAINER=1 NOTICEOS_TEST_CONTAINER_CUSTOMER=1 \
  NOTICEOS_TEST_APP_IMAGE=noticeos-local:compose-proof-example \
  node --import ./scripts/script-tests-setup.mjs --test scripts/container-compose.test.mjs
```

Add `NOTICEOS_TEST_CONTAINER_CUSTOMER_RESTORE=1` to rehearse
[bringing back one customer](../cloud/restore-one-customer.md) on that stack
instead of its other customer checks. It prints how long each step took.
`NOTICEOS_TEST_CONTAINER_CUSTOMER_DELETE=1` rehearses
[deleting one](../cloud/delete-a-customer.md) in the same way, and
`NOTICEOS_TEST_CONTAINER_CUSTOMER_HANDOVER=1` rehearses
[a handover after a lost mailbox](../cloud/lost-mailbox.md).

To exercise source edits on the same disposable stack, use
`NOTICEOS_TEST_CONTAINER_CUSTOMER_DEVELOPMENT=1` and set
`NOTICEOS_TEST_DEVELOPMENT_IMAGE` to the local image's `sha256:` ID. The proof
uses the image's Linux dependencies and Playwright Chromium on a fixture `.local`
hostname.

#### Connect Google and AdSense on the Tower Mac

A customer server with a home-network or loopback address opens a temporary Google setup window on the Mac running NoticeOS. Other devices lose Tower access until you close setup. A server with an HTTPS `towerOrigin` needs no setup window.

The running app and its Compose settings must both include Google setup. On an older release, follow [the normal update procedure](#update-the-app-from-main). With a mounted checkout, use [the settings review](#change-a-setting) to apply the new app declaration once before opening setup.

1. With the customer Tower running, open Terminal on that Mac. From the installation folder run `./noticeos customer-google-setup open`. From an attached checkout run `pnpm os:customer-google-setup -- open`.
2. Open the printed `127.0.0.1` address in your browser. It uses your existing Tower port. Sign in with your usual Tower account and choose the same workspace.
3. Open **Integrations**, choose **Google** or **AdSense**, and follow the setup steps. If you need to register a Google client, use the redirect address shown in this setup window. With the host's Google app set in the bootstrap file, the panel has one button and no client to register.
4. Restore normal Tower access with `./noticeos customer-google-setup close` from the installation folder or `pnpm os:customer-google-setup -- close` from the checkout. Close setup even if Google denies access or setup is interrupted.

If the usual Tower address does not come back after an interruption, wait until Docker is running, then run the same close command again. It can restore the original app from the saved setup record. Finish closing setup before updating NoticeOS or changing its installation settings.

Google service accounts remain available through **Service account instead** in the Google connection panel.

#### Deliver sign-in codes to an inbox

Choose an SMTP relay that supports implicit TLS and authentication. Use a From address approved by that relay. In `customer-runtime.json`, set `mailDelivery` to `customer-mail.json`. Omit `mailRecipients` to use the workspace membership and invitation records for delivery. Owners can invite people from **Settings → Members** without changing files or restarting the app. Returning users receive codes while they have access to a configured workspace. Invitees use the emailed link until they accept. Keep `mailRecipients` in the file if you want to restrict delivery to those addresses.

Invitation links use the Tower address. With the default loopback address, they open only on the computer running the Tower. Set `towerOrigin` before inviting people who use another device. [Configure the home-network Tower address](#customer-mode-on-the-existing-app-service)

Place `customer-mail.json` beside `customer-runtime.json`. Set its owner to the application UID and mode to `0600`.

```json
{
  "format": "noticeos-identity-smtp/1",
  "url": "smtps://relay.example.test:465",
  "from": "tower@example.test",
  "username": "relay-login",
  "password": "relay-password"
}
```

For Resend, use `smtps://smtp.resend.com:465` for `url`, `resend` for `username`, an API key authorized to send mail for `password`, and a From address on your verified sending domain. [Resend SMTP settings](https://resend.com/docs/send-with-smtp)

The prepared image submits messages using the validated TLS connection. Reuse this file for first-owner enrollment by setting `mailDelivery` in the owner plan beside it. The local backup keeps the private relay file in its recovery folder. Restore it beside the runtime configuration before preflight. Preflight fails if the configured file is missing or invalid. Restart the app after changing the relay settings.

For a disposable offline fixture, omit `mailDelivery`. Codes appear in `state/.local/compose-customer/customer/mail/` for the addresses listed in `mailRecipients`.

### Starting and stopping services

Start, stop and restart never create containers, build or pull images, apply
migrations or remove volumes. A failed step stops the sequence; read status
before retrying. The full command list is in the
[command reference](../../docs/reference/commands.md).

## Change a setting

Edit the installation's `installation.env`, then run `pnpm os:apply`
([`scripts/stack-apply.mjs`](../../scripts/stack-apply.mjs)). It compares each
container's Compose config hash with the hash of its service as declared now
([`scripts/stack-drift.mjs`](../../scripts/stack-drift.mjs)), prints each
change in the operator's terms (ports, settings such as `TOWER_ALLOWED_HOSTS`,
the user, folders) and which services it recreates, and waits for you to type
`apply` (`-- --confirm apply` without a terminal). A pull that changes the
stack definition is listed the same way.

Only the changed services are recreated: the databases first, with the app and
backup worker stopped while the databases restart, then the backup worker, then
the app, each waiting for health. It shares the update lock. Setup, conversion
and each successful apply record `installation.env` as the last settings the
stack ran healthy with (`stack-apply/applied.env` beside the selector); when a
service does not become healthy, `os:apply` returns the stack to those
settings. `installation.env` itself is never rewritten. When there is nothing
to apply, it prints that and records the current settings.

It rejects a change that would point a database at other data (a data volume
name), a project rename, a new port already in use and a declared service with
no container. It builds or pulls no image and applies no migration.
`pnpm os:status` prints a `settings:` line while a service does not run as
`installation.env` declares; `pnpm os:restart` restarts the same containers and
applies nothing. `pnpm os:migrate` reads the Postgres port the stack publishes
from Compose, so a port moved this way needs no other edit.

## Update the app from main

This section is for a checkout. An installation without one updates with
`noticeos update` ([above](#install-with-docker-alone)). For a public server
with sign-in on, [Run the Cloud server](../cloud/server.md) gives the update,
rollback, backup and restore steps.

A production app runs a fixed image. Committing to `main` changes source;
`pnpm os:restart` restarts the existing image. Neither activates new code.
Run `pnpm os:update` after focused independent verification of a clean
checkout at `main`. Full gates remain in CI; this command does not rerun them.

```sh
pnpm os:status
pnpm os:update
```

Preparation reads the selected stack's container/image metadata and Compose
declarations, then takes main's image. CI publishes every `main` commit that
passes CI as `ghcr.io/notice-cx/noticeos:<commit>`, for linux/amd64 and
linux/arm64, with a build provenance attestation
([`release-image.yml`](../../.github/workflows/release-image.yml)), once, on
each platform, a new installation has started from it and an existing one has
updated to it
([`ci-start-release-image.sh`](../../scripts/ci-start-release-image.sh)). Preparation
pulls it and uses it only when its labels name this checkout's main commit,
its schema and the hash of the public build inputs this checkout prepares for
that commit: the image was built from exactly this source. On a mismatch it
stops and prints `-- --build`. When nothing is published for the commit yet
(it appears a few minutes after CI passes on `main`) or the registry is
unreachable, it builds an allowlisted public source context here and prints
the reason. `-- --build` always builds here; a fork's commits are not
published there, so on a fork the command builds here. It leaves services
running. The image records
the exact main revision, source manifest and Postgres schema/role fingerprint. `pnpm os:status` reports the running
source, local main and whether they differ; for an older image without
revision labels it reports unknown. A first update from such an image requires its
recorded full source hash with `-- --baseline-commit COMMIT`. That argument is
the operator's assertion of the old image's source; never infer it from a tag
or date.

If `main` carries migrations the database has not applied, preparation stops
and prints `pnpm os:migrate`; apply them first, then update. If `main` changes
the Postgres roles, that is operator maintenance
([Postgres host guide](../../db/postgres/host/README.md)).

Preparation prints a private, content-addressed plan and waits for you to type
`update` to apply it. Without a terminal, or with `-- --prepare`, it prints
the command to apply it later:

```sh
pnpm os:update -- --apply /absolute/stack-deploy/PLAN_SHA256.json
```

Review the source, target image, previous image, mounts and stack before applying.
For an existing installation, agents require the owner's explicit approval for
the preparation reads and separately for this exact activation and verification.
Apply stops without changing anything when the source, declarations,
containers or image labels have changed. It
recreates only `noticeos`, with no dependency restart, image pull, build or
migration, and waits up to 90 seconds for health. Postgres, backups and their
mounts must keep their identities. The app is briefly unavailable;
startup resumes its existing scheduled jobs.

The selected image is pinned through a private `stack-deploy/current.json`
Compose override beside the selector. The command adds that override to the
selector; it does not edit the installation's original Compose files or env
file. Keep using this selector for later operations. Plans, journals and the
previous image remain available for recovery. The app's health is what Docker
reports; for an image without a health check, the command runs the app's own
(`deploy/compose/health.mjs`) in its container. When the new app does not become
healthy, the command restores the previous app image if identities and mounts
still match. It prints the check that failed, and keeps the new app's last log
lines in `stack-deploy/failed-app.log`, because recovery removes its container.
When the drift is unknown or recovery is interrupted, the command stops, writes
an operator recovery journal and keeps the stack lock. Establish that the
recorded update and its Docker commands have stopped before removing that lock under an approved recovery plan.

Once an update succeeds, and before it releases the stack lock, the command
tells the installation's Ntasks that the merges it installed went live. It
lists the commits on `main` since the checkpoint in
`stack-deploy/delivery.json`, the last commit Ntasks was told every merge up
to. The first update that reports saves the replaced image's revision there
before it changes the app, and stops with nothing changed when it cannot save
it, or when the file is there but cannot be read. The command runs the new app's `report-delivery`
job (`scripts/report-delivery.mjs`) with those commits. The job sends Ntasks's
`report_delivery` tool one `live` signal for repository `notice-cx/NoticeOS`
per 100 commits, through the app's `/api/task-service` route with the service
credential saved under **Settings** > **Task projects**. The checkpoint moves
to the new commit only once Ntasks took every signal; a report that fails
leaves it where it was. A rollback or a failed update reports nothing. A
shallow checkout (`git rev-parse --is-shallow-repository` prints `true`)
reports nothing until `git fetch --unshallow` restores main's history, and a
checkout that lacks the checkpoint's commit reports nothing until `git fetch`
brings it back. When no
task service is connected, Ntasks refuses the signal or Git cannot list the
commits, the update still succeeds and prints `Ntasks was not told about this
update`. When the connection fails or times out after a signal was sent, it
prints `Ntasks may not have been told about this update`, or how many commits
Ntasks confirmed. Either way the next update sends those commits again, and a
repeated signal moves no task back.

Go back to the recorded previous image with:

```sh
pnpm os:rollback
```

It prepares the same kind of plan and applies it after you type `rollback`.
It does not run when the database schema changed since the previous image,
because the older code would run on the newer schema. App update and rollback
never apply migrations.

To prepare the image before approving any installation inspection, build it
without a selector or container access, then reuse its immutable image ID:

```sh
pnpm os:update -- --build-only --docker-host unix:///absolute/docker.sock --platform linux/arm64
pnpm os:update -- --image sha256:IMAGE_ID
```

This artifact-only build reads committed public source and builds/inspects its
new image on the named local engine. It does not inspect containers or contact
application endpoints. Preparation budgets 4 GiB while retaining 8 GiB free;
owned contexts are removed after completion, or retained if a build times out.

After an update, `/wall` reloads when its next request detects the new release
(normally within a minute, because it polls once a minute). The Tower's
other pages show an update prompt instead of reloading, so drafts stay
open. Prepared images disable Vite's development reload
channel so a server reconnect does not override that behavior. A browser
running code from before this feature needs one manual refresh to install it.

For automatic startup, use `restart: unless-stopped` on each service and enable
your Docker engine's startup setting. A service you stop by hand stays stopped
until you start it. Startup before anyone signs in needs an engine managed as a
system service, such as on a Linux host.

## Follow a checkout during local development

`pnpm os:dev` checks migrations before it builds or replaces the app. If it
stops for missing migrations after a pull, check `pnpm os:status` and
`pnpm os:migrate` from the installation's checkout. If migrations are pending,
the operator must verify a backup, review and confirm `pnpm os:migrate -- --apply`,
then verify that `pnpm os:migrate` lists nothing pending. Only then switch to
live source or restart the app.

```sh
pnpm os:dev
pnpm os:status
```

This is an explicit development mode for that installation. The app mounts
the checkout read-only and serves the existing Tower port. In standalone mode,
Vite refreshes UI, styles, Workers and shared source. The Wall shows **DEV**,
the checkout commit and time, and **live source**.

In customer mode, the app builds saved Tower and Worker source changes into
new files in its private installation state. It tracks shared modules imported
by path. It checks the checkout every ten seconds while idle and every two and
a half seconds after a change. A failed build leaves the previous app available.
After each change it also loads the start-up files in a new Node process, as a
restart does, because Vite accepts some imports that Node refuses, such as one
without its file extension. If they do not load, the previous app stays open and
`pnpm os:logs -- noticeos` names the file, so correct it before the next restart.
Prepared images skip this check.
A successful build briefly stops the previous runtime before reopening the same
archive and schedule. The Wall refreshes when
it sees the new version. Other open Tower pages offer the updated app in a new
tab so drafts stay open. The dependency image and Compose app container stay in
place. Run `pnpm os:restart:noticeos` to apply edits to the Node supervisor,
scheduler, backup controller, or the installation's private customer settings.
That restart also applies the Node side of scripts shared with a Worker. Run
`pnpm os:dev` when the checkout's dependency declarations, lockfile or package
patches change.

On the development stack, first run `pnpm os:customer-check` to build
and check the mounted checkout and verify the enrolled workspace. Enable the
customer profile and restart the app as described above. To return to the live
standalone Tower, remove the customer enable file and restart only the app.
`pnpm os:prod` returns to the prepared image. Status reports which checkout the
development container mounts.

Image-scoped Docker volumes keep its Linux dependencies; those volumes hide the
host's `node_modules`. A first switch copies the image's dependencies
once, with 4 GiB headroom while retaining 8 GiB free. Later UI edits copy
nothing. Existing state mounts keep archives and runner records in the
installation; generated Worker configs link to its existing secret file.
The command replaces only the app, preserves the stores,
backups and their volumes, and applies no migration. Its dependency check has
no network or installation mounts. When the checkout's lockfile or package
manifests no longer match the app's image (after a pull, for example), the app
does not start, so it never runs mismatched dependencies, and
`pnpm os:logs -- noticeos` shows the reason. Once the database is current,
`pnpm os:dev` builds the checkout's packages into a new
development image and moves the app onto it, uncommitted edits included.
`pnpm os:dev -- --image sha256:ID` selects an image you built yourself.

Once the app is healthy, the command removes the dependency volumes that earlier
images left in this project, then the development images they came from when no
container and no other installation's volumes use them. Volumes without the
`cx.noticeos.dependency-image` label are never removed, and a failed switch
removes nothing.

The app records the version of workerd, the Workers runtime, in
`.wrangler/workerd-version` under its state folder each time it starts. When the
checkout's packages bring an older one, `pnpm os:dev` stops before it changes
the app and [names both versions](../../docs/operate/troubleshooting.md#older-worker-runtime).

The backup worker runs its own image, so edits and pulls do not reach it. Move
it to the checkout's code, uncommitted edits included, with:

```sh
pnpm os:dev -- --backup
```

The command builds an image of the checkout and replaces only the backup
worker. If the worker does not become healthy, its earlier image returns and its
last output is kept in `stack-development/failed-backup.log` beside the
selector. `installation.env` does not change. Repeat the command after each
change to backup code; `pnpm os:status` names the commit the worker runs. After
`pnpm os:prod` the worker keeps that image until `pnpm os:apply` returns it to
the one `installation.env` names.

The whole checkout is mounted as a directory, so atomic editor saves and Git
checkouts are detected too. Changes to Node runner code need
`pnpm os:restart`; UI and Worker module edits refresh live. Worker
config and dependency changes restart Vite and recheck the dependency image.
In standalone mode, Vite uses native file events. See the
[Docker bind mount contract](https://docs.docker.com/reference/compose-file/services/#volumes)
and [Vite watcher options](https://vite.dev/config/server-options.html#server-watch).

Return to the prepared image it ran before with:

```sh
pnpm os:prod
```

The command first compares the prepared image's frozen migrations with the
applied migration history. If they differ, the app keeps serving the checkout.
After upgrading the database, select a matching prepared release from a clean
`main` checkout at that release. Use the selector for the existing installation
and the full local image ID:

```sh
pnpm os:prod -- --config /absolute/path/to/stack.json --image sha256:ID
```

The command verifies the image's source, revision, schema and platform before
replacing the app. To resume live edits, run `pnpm os:dev` from the checkout
you edit, using the same selector. Its new fallback is the verified release.

The private `stack-development/previous.json` and journal beside the selector
record recovery. The switch shares the update lock and attempts to restore the
old app if startup fails and the stores and declarations still match. When the
previous development app was unhealthy or its packages no longer match the
checkout, a verified switch keeps the new image selected for a retry. If both
attempts fail, [keep the lock and journal for recovery](../../docs/operate/troubleshooting.md#retained-development-lock).
Backup settings applied during development stay in effect when returning to
the prepared image. The application declaration must match the one saved when
development started. Development records created by earlier versions still
require the original `installation.env`.
`pnpm os:update` does not run on a development selector until `pnpm os:prod`
returns it to an image. Neither mode removes the checkout or its dependencies.

Agents record the owner's named local-development designation and routine
access scope in ignored `.local/stack-development/authorization.json`.
That scope removes repeated update approvals for this local app; other
installations retain their approval rules. Live development uses the existing
installation's data and schedules. Automated tests use isolated fixtures.

## Download and publish stored signal reports

For this standalone container profile, run the existing scripts **inside the
running application container**. Use the same Compose project, declarations and
file that started it; replace `your-project` below with that project's name.
The commands read the installation's own bootstrap token from `/state` and
connect to its private ingest endpoint. No token goes on the command line, and no ingest
port needs to be published.

Download stored reports, then generate the local analysis:

```sh
docker compose --project-name your-project --file deploy/compose/compose.yaml exec -T noticeos node scripts/signal-dumps-download.mjs --asset example.com
docker compose --project-name your-project --file deploy/compose/compose.yaml exec -T noticeos node scripts/signal-history.mjs --asset example.com --in /state/.local/signal-dumps/downloads/example.com --out /state/.local/signal-dumps/history/example.com
docker compose --project-name your-project --file deploy/compose/compose.yaml exec -T noticeos node scripts/signal-history-analyze.mjs --asset example.com --history /state/.local/signal-dumps/history/example.com --out /state/.local/signal-dumps/reports/example.com
```

These commands do not collect new provider data. Downloads and reports persist
on the state mount, under `.local/signal-dumps/downloads/example.com` and
`.local/signal-dumps/reports/example.com`. Review `executive.json` in the complete report
folder before publishing its findings to Tower:

```sh
docker compose --project-name your-project --file deploy/compose/compose.yaml exec -T noticeos node scripts/signal-insights-publish.mjs --asset example.com --file /state/.local/signal-dumps/reports/example.com/executive.json
```

Publishing writes a content-addressed insight snapshot; repeating unchanged
content creates no second snapshot. It does not modify raw reports or contact
providers. Download filters and explicit file paths are described in the
[signal commands](../../scripts/README.md#raw-provider-signal-archive-signals).
`--remote` is no longer supported, and the scripts reject it. These are
installation-operator commands for the standalone profile, not a hosted
customer's workspace API. What a hosted service may do is set by
[the tenancy contract](../../docs/23-configuration-ownership.md).

The disposable proof creates a new database volume and prepared settings, runs
the application on ports 5750–5799 with no task service connected, checks that
the task routes answer that none is connected and that the snapshot job files
nothing, and restarts only the app. Its synthetic roster contains only the
System, with no provider connections. Before the app starts, the
proof recreates only its owned network as internal and verifies that flag;
API and store assertions run inside the exact app container. Cleanup removes only its own
project and volumes. The running app uses its bundled tools. Enable it
explicitly with a locally built proof image:

```sh
NOTICEOS_TEST_CONTAINER=1 NOTICEOS_TEST_APP_IMAGE=noticeos-local:compose-proof-review node --import ./scripts/script-tests-setup.mjs --test scripts/container-compose.test.mjs
```

Ordinary root tests run the context, startup and health contracts without
Docker. A passing proof does not qualify the stack for production
hosting.
