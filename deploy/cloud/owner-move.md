# Move an installation to the Cloud server

This runbook moves one installation, packaged or
[run from a checkout](#an-original-that-runs-from-a-checkout), with its sites, history, reports
and saved connections, from the machine it runs on to a Linux server that
already runs the [demo-only preview](README.md#start-a-demo-only-preview). At the
end the owner signs in at the server's public address, the demo stays at
`/demo`, and the original installation is stopped but unchanged.

The full app is installed beside the preview, on another local port. Visitors
keep using the preview until the last step changes where the tunnel sends them.
Going back is the same change in reverse.

**Every step on a real machine needs the owner's approval first, including the
read-only ones.** Stop at the first check that fails. Run the commands of a step
one at a time: the launcher reads its terminal, so it can take in lines pasted
after it.

| Step | Where | Takes the original offline | Undo |
| --- | --- | --- | --- |
| 1. Measure | Both | No | Nothing to undo |
| 2. Put both on one version | Original | Restarts it | `noticeos rollback` |
| 3. Install the empty app | Server | No | Remove the new installation |
| 4. Prepare the report files | Original | No | Nothing to undo; the originals stay |
| 5. Last backup, then stop | Original | **Yes, from here on** | `noticeos start` |
| 6. Copy and load the backup | Server | Yes | `restore.sh undo` |
| 7. Set up the owner | Server | Yes | [Try again](#try-again) |
| 8. Start with sign-in on | Server | Yes | Stop it; `noticeos start` on the original |
| 9. Add the demo | Server | Yes | [Try again](#try-again) |
| 10. Send visitors to it | Tunnel | Yes | Point the route back |
| 11. Watch, then retire | Both | Yes | [Go back](#go-back) |

Only one installation may collect at a time. From step 5 the original stays
stopped, or the two would both fetch reports and send notices.

## Before you begin

Have these ready. Nobody needs to paste a credential into a chat or a task.

- The server's public address and the owner's email address.
- An SMTP relay that can send the sign-in code
  ([Deliver sign-in codes to an inbox](../compose/README.md#deliver-sign-in-codes-to-an-inbox)).
- In Ntasks: the workspace ID, a project-scoped service credential that can
  write, and a separate credential with only backup access
  ([Keep tasks in Ntasks](../../docs/guides/keep-tasks-in-ntasks.md)).
- For step 7, one more service credential with exactly one project, set to read
  and change, and that project's ID. `activate` refuses a credential that
  reaches more than one project, so the saved one fits only an original with a
  single task project. Notice checks this credential once and does not save it.
- The service and backup credentials saved in **Integrations > Ntasks** on the
  original. Owners and operators on the server see every project the service
  credential reaches. Viewers see only the projects linked to sites in
  **Settings > Task projects**, and the Wall and Home count only those.
- `inventory.sh` and `restore.sh` from this folder.

### An original that runs from a checkout

An original set up from a checkout has no `noticeos` launcher in its folder.
The checkout's `.local/stack.json` selects it instead. On that original, run
each `~/noticeos/noticeos <command>` of this runbook as
`pnpm os:<command> -- --config <checkout>/.local/stack.json`, and
`rollback` as `pnpm os:rollback`. Run them from a separate clone whose `main`
is the commit of step 2, and leave the original checkout as it is:

```sh
git clone --no-checkout <checkout> ~/notice-at-commit
git -C ~/notice-at-commit checkout -B main <commit>
```

A worktree of the checkout will not do: it shares the checkout's `main`, and
`pnpm os:update` runs only where `HEAD` is `main`. Without a terminal, confirm
`migrate` with `--apply --confirm <database>`, using the database name
`migrate` prints. Prepare the update with `pnpm os:update -- --prepare --config …`,
then apply the plan it prints with `pnpm os:update -- --apply <plan>`.

## 1. Measure both machines

`inventory.sh` only reads. Postgres refuses any write from it, and it prints no
credentials, site names, tasks or report data.

```sh
# On the original machine
sh inventory.sh installation ~/noticeos
# On the server
sh inventory.sh server
```

**Check**

- `Saved address` is `usable as a permanent address`. It becomes the owner's
  links, `/<address>/…`, and migration 40 prevents changing it.
- `Workspaces by status` is `active 1`, and both `People who can already sign in`
  and the sign-in setups are `0`.
- `Newest complete backup` is recent and includes the saved keys.
- `Ntasks connected, with a backup credential` is `yes yes`.
- `Files stored under an unknown name` is `0`.
- The server has the disk and memory from [What the server needs](#what-the-server-needs).
- Port 15173 is free on the server.

**Stop** if any of them is different. A reserved address needs a decision and a
code change before the move.

## 2. Put both machines on one version

The backup loads only into an app with the same database version, and the
server's new installation gets the newest database version of its image. So
update the original, including its database changes, to the commit the server
will run. Use a version that includes `restore.sh`. Update in the usual way
([Update and roll back](../../docs/start/install-with-docker.md#update-and-roll-back)).
When `update` stops at database changes, take a backup, run `migrate --apply`,
then `update` again. Read the commit from `App version` in the inventory.

**Check** that `~/noticeos/noticeos status` shows every service healthy and
`database: has every migration this code carries`, then take a backup with
`~/noticeos/noticeos backup`.

**Undo** with `~/noticeos/noticeos rollback`. After `migrate --apply`, rollback
refuses, because the older code would run on the newer database. Stay on the
new version, or load the backup taken before the migration into a new
installation of the older version.

## 3. Install the empty app on the server

Use the original's commit and the public address. Run every server command in
this runbook from one account that can use Docker, in one terminal session.

```sh
export NOTICEOS_IMAGE=ghcr.io/notice-cx/noticeos:<commit>
HOST=cloud.example.com
docker pull "$NOTICEOS_IMAGE"
docker run --rm "$NOTICEOS_IMAGE" launcher | sh -s -- setup --tower-port 15173

printf '%s\n' '{"offsiteBackupDir":null,"retention":{"daily":2,"weekly":1},"analyticalHistoryDirectory":null,"assetBackups":[]}' > ~/noticeos/backup/profile/host-backup.json
chmod 600 ~/noticeos/backup/profile/host-backup.json

sed -i "s/^TOWER_ALLOWED_HOSTS=.*/TOWER_ALLOWED_HOSTS=\"$HOST\"/" ~/noticeos/installation.env
~/noticeos/noticeos apply --confirm apply
```

The second command keeps two daily backups and one weekly: the last two nights
and the Monday of the current week. That is also how late damage can be noticed
and still be undone. On a Monday or Tuesday only the last two nights exist, so
damage from before them cannot be undone. The longest is a Sunday, when the
oldest backup is six days old. Without the command, backups are kept for 30
days. Set the address now, while the app is empty: `apply`
starts the app, and on loaded data that would start collecting.

**Check** that `~/noticeos/noticeos status` shows every service healthy, that
`docker image ls` shows one new version, and that the public address still shows the demo.

**Stop** if setup chose another port, or if free disk is below the remaining
part of the formula.

**Undo**: `~/noticeos/noticeos stop`, then remove the project's containers, its
two volumes and the folder. The preview has its own project and volumes.

## 4. Prepare the report files

Older report files need a second copy under the workspace's own prefix before
customer mode can read them. The original keeps running.

```sh
~/noticeos/noticeos customer-archive --plan
~/noticeos/noticeos customer-archive --prepare <workspace-id> --backup-bytes <size of the newest complete backup>
```

**Check** that the last line has `complete: true`. A postponed move can repeat
this step; it copies only what was added since.

## 5. Take the last backup and stop the original

Choose a minute when no job is running. The backup needs the app, so stop the
app straight after it and record what the database holds. The backup copies the
database first. When it takes longer than a minute, the jobs that run every
minute write a few rows after that copy; step 6 lists the tables they change.

```sh
~/noticeos/noticeos customer-archive --plan
~/noticeos/noticeos backup
docker stop noticeos-noticeos-1
sh inventory.sh tables ~/noticeos > original.tables
~/noticeos/noticeos stop
```

**Check** that the plan has `complete: true` and the backup ends with
`All configured stores backed up`.

**Undo** with `~/noticeos/noticeos start`.

## 6. Copy the backup and load it

Copy the whole folder of the backup from step 5 to `~/incoming/<date>` on the
server over a private connection, with its `recovery` folder. That folder holds
the key that opens the saved connections. The backup is in
`~/noticeos/state/.local/backups/<date>`, or in `<date>-<HHMMSS>`
when that day already had a complete one. `Newest complete backup` in
`sh inventory.sh installation ~/noticeos` is its name. Check that `started`
below it is the time of the backup in step 5. If it is not, because the clock of
that machine was changed, use the folder in `locations.local.path` of
`~/noticeos/state/.local/backup-report.json`, which the last backup wrote.

```sh
chmod -R go= ~/incoming
sh restore.sh load ~/noticeos ~/incoming/<date>
sh inventory.sh tables ~/noticeos > server.tables
diff original.tables server.tables && echo same
```

`restore.sh` checks the backup first and refuses an installation that already
has sites, connections or an owner. It leaves the app stopped.

**Check** that the comparison prints `same`, or that it lists only tables the
jobs that run every few minutes write:

| Table | Holds |
| --- | --- |
| `integration_capability_state` | The latest result of each provider check |
| `integration_leases` | Short-lived collection locks |
| `job_runs` | One record per job run |
| `live_traffic_readings` | The live visitor minutes the server reads every 20 minutes, kept two days for the Wall's **Today** chart |
| `realtime_traffic_readings` | Minute-by-minute visitor readings; customer mode keeps none |
| `task_snapshots`, `task_daily_counts` | Copies of the Ntasks task list and the day's task counts |
| `workspace_counters` | The last number handed out for numbered rows |

None of them holds sites, reports, report files, connections or settings, so
the move can go on. A repeat of step 5 differs the same way whenever the backup
takes longer than a minute. If any other table differs, a job ran between the
backup and the stop: undo, start the original and repeat step 5.

**Undo** with `sh restore.sh undo ~/noticeos`.

## 7. Set up the owner

The commands run from the app's image, so the server needs no checkout.

```sh
MOVE=$HOME/move
mkdir -p -m 700 "$MOVE"
notice_tool() {
  docker run --rm -i --init --user "$(id -u):$(id -g)" --group-add "$(stat -c %g /var/run/docker.sock)" \
    --network host --env HOME=/tmp -v /var/run/docker.sock:/var/run/docker.sock \
    -v "$HOME/noticeos:$HOME/noticeos" -v "$MOVE:$MOVE" --entrypoint node "$NOTICEOS_IMAGE" "$@"
}
roles() { notice_tool scripts/customer-postgres-roles.mjs "$1" --config "$HOME/noticeos/stack.json" --plan "$MOVE/roles" --confirm noticeos; }
roles prepare && roles apply && roles status
```

Write two private files in `~/move`, mode `0600`. `customer-mail.json` is the
SMTP relay file. `move.json` holds the choices:

```json
{
  "towerOrigin": "https://cloud.example.com",
  "ownerEmail": "owner@example.com",
  "ntasks": { "origin": "https://tasks.example.com", "workspaceId": "<uuid>", "projectId": "<uuid>" }
}
```

`projectId` is the one project of the step 7 credential from
[Before you begin](#before-you-begin).

Then write the owner plan and enroll the owner. `verify-code` reads the code
from standard input, and `activate` reads the one-project credential; end each
with Ctrl-D. A code works for 5 minutes and allows 3 tries, so run `send-code`
and `verify-code` in one sitting, in a terminal the owner types into. Running
`send-code` again sends another email.

```sh
WORKSPACE=$(docker exec -u postgres noticeos-postgres-1 psql -XAtq -d noticeos -c 'SELECT workspace_id FROM noticeos.workspaces')
notice_tool - "$MOVE" "$WORKSPACE" <<'JS'
const fs = require('node:fs'); const [, , folder, workspaceId] = process.argv;
const read = name => JSON.parse(fs.readFileSync(`${folder}/${name}`, 'utf8'));
const { towerOrigin, ownerEmail, ntasks } = read('move.json'); const logins = read('roles/credentials.json');
fs.writeFileSync(`${folder}/owner-plan.json`, JSON.stringify({ format: 'noticeos-standalone-owner/1', workspaceId,
  intendedEmail: ownerEmail, trustedOrigin: towerOrigin, identityDatabaseUrl: logins.noticeos_identity.loopback,
  platformDatabaseUrl: logins.noticeos_platform.loopback, identitySecret: require('node:crypto').randomBytes(48).toString('base64url'),
  ntasks, mailDelivery: 'customer-mail.json' }, null, 2), { mode: 0o600, flag: 'wx' });
JS
owner() { action=$1; shift; notice_tool scripts/standalone-owner.mjs "$action" "$MOVE/owner-plan.json" "$@"; }
owner prepare
owner send-code <enrollment-id>
owner verify-code <enrollment-id>
owner activate <enrollment-id> | tee "$MOVE/activated.json"
```

**Check** that `activated.json` holds a `workspaceId` and a `serviceId`.

**Stop** if no code arrives. The relay must work before anyone depends on it.

**Undo** with [Try again](#try-again).

## 8. Start with sign-in on

Write the customer settings. They start with everything outside the server off.

```sh
notice_tool - "$MOVE" "$HOME/noticeos/state/installation" <<'JS'
const fs = require('node:fs'); const [, , folder, target] = process.argv;
const read = name => JSON.parse(fs.readFileSync(`${folder}/${name}`, 'utf8'));
const { towerOrigin, ntasks } = read('move.json'); const logins = read('roles/credentials.json');
const { workspaceId, serviceId } = read('activated.json');
fs.copyFileSync(`${folder}/customer-mail.json`, `${target}/customer-mail.json`); fs.chmodSync(`${target}/customer-mail.json`, 0o600);
fs.writeFileSync(`${target}/customer-runtime.json`, JSON.stringify({ format: 'noticeos-compose-customer/1', towerOrigin,
  database: { identity: logins.noticeos_identity.internal, grant: logins.noticeos_service_grant.internal },
  identitySecret: read('owner-plan.json').identitySecret, workspaces: [{ workspaceId, serviceId }],
  mailDelivery: 'customer-mail.json', ntasksOrigin: ntasks.origin }, null, 2), { mode: 0o600, flag: 'wx' });
fs.writeFileSync(`${target}/customer-runtime.enabled`, 'noticeos-compose-customer/1\n', { mode: 0o600, flag: 'wx' });
JS
```

Turn on every source in `Collected in the last 8 days, with sites`, from the
original's inventory in step 1. The number after each source is how many sites it
collected. Do not start from `Sources that are on`: it leaves out sites that the
original collects but does not mark as live. `ga4` and `gsc` are Google, and
`product-data` is a pulled site report. A number marked `failed` counts sites where
every report failed in those 8 days. Find out why: turning the source on does not
fix them.

That line counts only sources that save report files. It leaves out daily traffic
and search totals, Mediavine, Stripe, AdSense, Mercury, Tempo, page speed, live
traffic, counters, site checks and the reports sites send. To find those, list every
job that ran on the original in the last day, from **Workflows** or from its job
history in the loaded database.

```sh
docker exec -u postgres noticeos-postgres-1 psql -X -q -At -d noticeos \
  -c "SELECT job, count(*) FROM noticeos.job_runs WHERE outcome = 'ran' AND started_at > now() - interval '1 day' GROUP BY 1 ORDER BY 1"
```

Neither list shows a source that ran only before the days it covers. So then read
`Sources that are on` in the inventory: for each source there that is in neither
list, ask the owner whether to turn it on.

For DataForSEO, list the sites and reports that the original requested in the last
35 days, which covers its monthly reports. These are the `asset` and `families`
values for its approval. The owner approves the final list:

```sh
docker exec -u postgres noticeos-postgres-1 psql -X -q -At -d noticeos \
  -c "SELECT asset_id, string_agg(DISTINCT report, ', ' ORDER BY report) FROM noticeos.archive_runs WHERE integration = 'dataforseo' AND finished_at > now() - interval '35 days' GROUP BY 1 ORDER BY 1"
```

| The original has | Add to `customer-runtime.json` |
| --- | --- |
| Google | `"googleDaily": true` |
| Extra Google or Bing reports | `"extendedArchives": true` |
| Mediavine, Stripe, Bing, PostHog, Clarity | Their names in `"collectorProviders"` |
| Mercury, AdSense, page speed | `mercury`, `adsense` or `crux` in `"collectorProviders"` |
| Tempo | `tempo-mpp` in `"collectorProviders"`, and each product's HTTPS origin in `"siteChecks"`. Then save each product's token on the **Tempo MPP** page: the ones in `ASSET_TOKENS` are not used for sale records |
| DataForSEO | `"paidDataForSeo"`, with its approved monthly limit, and the sites and reports from the list above |
| Sites that send their own reports | `"siteReports": true`, which lets the public address take them, and each site's releases, with that site's own token |
| Calendar feeds on the Wall | `"calendars"`, with each feed's HTTPS origin |
| A model for Home's AI briefing | `"models"`, at a public HTTPS address; a model on the original's computer cannot be reached |
| Pulled site reports and product counters, site checks, messages to a webhook, automatic tasks | `"sitePulls"`, `"siteChecks"`, `"revenueNotices"`, `"taskFollowups"` |

[Customer mode](../compose/README.md#customer-mode-on-the-existing-app-service)
describes each one. Then start it and take its first backup. The first command
starts nothing if the customer settings are missing: without them the app would
run with no sign-in and collect on the owner's data.

```sh
test -f ~/noticeos/state/installation/customer-runtime.enabled && ~/noticeos/noticeos start
~/noticeos/noticeos customer-check
~/noticeos/noticeos backup
curl -sS -o /dev/null -w '%{http_code}\n' -H "Host: $HOST" -H 'X-Forwarded-Proto: https' http://127.0.0.1:15173/sign-in
```

**Check** that the app is healthy, the check passes, the backup is complete and
the last command prints `200`. Copy that backup folder to a private place off
the server: it is the last copy with one workspace.

**Stop** if the app is not healthy after two minutes. It needs the Ntasks
connection with its separate backup credential, and an answer from Ntasks. It
checks again by itself, so a short outage passes.

**Undo**: `~/noticeos/noticeos stop` on the server, `~/noticeos/noticeos start` on the original.

## 9. Add the demo

```sh
DEMO=$(cat /proc/sys/kernel/random/uuid)
notice_tool scripts/provision-cloud-demo.mjs --owner "$WORKSPACE" --demo "$DEMO" > "$MOVE/demo.sql"
docker exec -i -u postgres noticeos-postgres-1 psql -X -q -v ON_ERROR_STOP=1 -d noticeos < "$MOVE/demo.sql"
notice_tool - "$HOME/noticeos/state/installation/customer-runtime.json" "$DEMO" <<'JS'
const fs = require('node:fs'); const [, , file, demoWorkspaceId] = process.argv;
fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), demoWorkspaceId }, null, 2));
JS
~/noticeos/noticeos restart noticeos
for page in / /sign-in /demo; do
  curl -sS -o /dev/null -w "$page %{http_code}\n" -H "Host: $HOST" -H 'X-Forwarded-Proto: https' "http://127.0.0.1:15173$page"
done
```

**Check** that all three print `200`. From here the app cannot return to the
standalone mode on this database.

**Undo** with [Try again](#try-again).

## 10. Send visitors to it

The owner changes one value: the tunnel's route for the public hostname, from
`http://127.0.0.1:16449` to `http://127.0.0.1:15173`. The route must keep the
original Host header, as it does now. Leave the preview running.

**Check** in a browser, with a private window for the visitor:

1. `/` shows the welcome with **Sign in** and the demo link.
2. A demo tab that was open before the change still works after a reload, and
   **Sign in** in its bar opens the welcome.
3. A saved link to `/<address>/assets` asks for sign-in, then opens that page.
4. The owner sees their own sites, reports and connections, and every address
   starts with `/<address>/`.
5. The private window is refused at the same link and sees only the demo.
6. **Add a product** opens an empty form. It has no sample products.

**Undo** by setting the route back to port 16449. See [Go back](#go-back).

## 11. Watch it, then retire the old copies

Keep the original stopped and the preview running for the agreed period. Each
day, check `~/noticeos/noticeos status`, the newest backup and free disk.

Before retiring anything, set up a copy of the backups off the server. The
offsite copy leaves out the `recovery` folder, so store one privately as well;
without its key the saved connections cannot be opened.

Other things that pointed at the original need the new address: agents connected
over MCP, scripts that send site reports, and bookmarks. To reconnect Google or
AdSense, or replace an expired sign-in, use **Integrations** at the public
address. The Google client must list the two public redirect addresses
([Customer mode](../compose/README.md#customer-mode-on-the-existing-app-service)).

With separate approval, then remove `~/incoming`, everything in `~/move` except
`roles`, the empty database `noticeos_empty`, the `*.empty` copies under
`~/noticeos/state`, the preview and unused images. `~/move/roles` holds the
logins that [renew the yearly collection permission](server.md#renew-the-yearly-collection-permission).

## Go back

1. The owner points the tunnel's route back to `http://127.0.0.1:16449`. The demo
   works again at once; the owner's links stop working.
2. On the server, run `~/noticeos/noticeos stop` so that it stops collecting.
3. On the original machine, run `~/noticeos/noticeos start`.

The original continues from step 5. Anything entered on the server since then
stays there and does not come back with it, except tasks, which live in Ntasks.
Keep the server's copy until the owner has read what they need from it.

## Try again

This empties the server's full app, so nothing entered there remains. The
preview is not touched. Define `MOVE`, `notice_tool` and `roles` as in step 7.

```sh
~/noticeos/noticeos stop
rm -f ~/noticeos/state/installation/customer-runtime.enabled ~/noticeos/state/installation/customer-runtime.json ~/noticeos/state/installation/customer-mail.json
rm -rf ~/noticeos/state/.local/compose-customer
docker start noticeos-postgres-1
roles rollback
sh restore.sh undo ~/noticeos
rm -rf "$MOVE/roles" "$MOVE/owner-plan.json" "$MOVE/activated.json" "$MOVE/demo.sql"
```

Then continue at step 6 with the same backup, or at step 4 for a new one after
the original has run again.

## What the server needs

Fill in the letters from the inventory. `D`, `A`, `L` and `S` come from the
original machine. `S` is the size of a complete backup; add `L` to it when the
report files were not prepared yet.
Backups on one machine share the report files that did not change, so counting
`S` for each of them is the most they can take.

| Part | Free disk |
| --- | --- |
| The app's version, with its download (0.5 GB more if the preview runs another Postgres version) | 2.6 GB |
| The next version and the one to go back to | 2 × 2.6 GB |
| Database and its log | `D` + 1 GB |
| Report files | `A` on disk + `L` |
| The copied backup | `S` |
| Backups: 2 daily, 1 weekly and the one being written | 4 × `S` |
| Backups taken by hand: a day keeps up to 3 sets, so 2 more on each of the 2 days | 4 × `S` |
| A year of growth | 12 × (files added in 30 days × 2 + database growth a month) |
| Room to work | 3 GB |

**Free disk before step 3 = 11.8 GB + `D` + `A` + `L` + 9 × `S` + growth.**

Memory, beside the preview's fixed limit of 1.5 GB: up to 2.1 GB for the app in
the minute after it starts (0.7 GB once sign-in is on), 0.3 GB for Postgres,
0.1 GB for the backup worker and 0.5 GB for the system. That is **4.5 GB as the
minimum**. Reports over a long history can use up to 4 GB more while they are
prepared, so **8 GB is the safe size**. The full app sets no memory limit of its
own.
