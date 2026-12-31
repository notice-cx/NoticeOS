# Run the Cloud server

This page covers one Linux server that runs the full app with sign-in on, behind
a Cloudflare Tunnel: what it runs, where its backups go, how to restore it onto
another machine or bring back one customer, how to renew a yearly permission,
and how to update and roll it back.
[Move an installation to the Cloud server](owner-move.md) sets it up from an
existing installation.

**On a real server, every step needs the owner's approval first, including the
read-only ones.**

## What runs on it

- One packaged installation in `~/noticeos`, made by `setup`
  ([step 3 of the move](owner-move.md#3-install-the-empty-app-on-the-server)):
  Postgres, the backup worker and the app. The app listens on
  `127.0.0.1:15173` only. When the server's folder is `~/notice`, use it and the
  command `~/notice/notice` in every step here.
- Sign-in, from `state/installation/customer-runtime.json` and the
  `customer-runtime.enabled` file beside it
  ([Customer mode](../compose/README.md#customer-mode-on-the-existing-app-service)).
- The demo, as a second workspace in the same database, at `/demo`
  ([step 9 of the move](owner-move.md#9-add-the-demo)). It has no scheduled jobs.
- The Cloudflare Tunnel connector, on the same machine. Its route for the
  public hostname is `http://127.0.0.1:15173` and keeps the original Host
  header. The owner of the Cloudflare account sets the route.
- The daily image cleanup from [Remove old images every day](README.md#remove-old-images-every-day).

The server needs Linux on amd64 or arm64, Docker Engine with Compose, and one
account that can use Docker. Size its disk and memory with
[What the server needs](owner-move.md#what-the-server-needs).

## Backups

The backup worker takes a complete set every night at 04:00 UTC into
`~/noticeos/state/.local/backups/<date>/`. With the `host-backup.json` from
step 3 of the move it keeps the sets of two days and one weekly set. A set taken
with sign-in on holds:

- `noticeos-database.dump`: both workspaces, the sign-in accounts and the job
  history.
- `report-files/`: the stored provider reports, with their SHA-256 hashes in
  `report-files.sha256`. A report that did not change is a hard link to the copy
  in an earlier set, so each set takes space only for what is new.
- `ntasks-tasks.json`: the rows of the connected Ntasks.
- `recovery/`: the key that opens the saved connections (`bootstrap.json`), the
  sign-in settings (`customer-runtime.json`) and the SMTP relay file
  (`identity-mail/`).

A second complete backup on the same UTC day does not replace the first. It goes
to `<date>-<HHMMSS>/`. The names of a day sort by age. `<HHMMSS>` is the UTC time
the backup started, unless the server clock went back; `startedAt` in the set's
`backup.json` is the start time by the clock. A day keeps its three newest
complete sets, and a day kept only as the weekly set keeps its newest one. While
backups succeed, that is at most seven complete sets, and one more while a backup
runs. Incomplete sets have `-incomplete-` in their name, or
`"complete": false` in `backup.json`, and are not counted here.

To keep a copy off the server, give `setup` an `--offsite <folder>` that a sync
client or a mounted network share carries off the machine, and set
`offsiteBackupDir` in `host-backup.json` to `/backup-offsite/backups`, which is
the `backups` folder in it
([Offsite copy](../../config/host-backup.README.md#offsite-copy)). The offsite
copy leaves out `recovery/`. Keep the newest `recovery/` folder in a password
manager or another private place, and copy it again after a change to the
sign-in settings, the relay or the saved connections. Without its key the
saved connections cannot be opened.

**Check** each day that `~/noticeos/noticeos status` shows every service healthy
and that the newest set's `backup.json` has `"complete": true`.

## Restore onto another machine

These steps load a set taken with sign-in on into a new, empty installation and
turn sign-in on again. People keep their accounts, and the demo stays at
`/demo`.

1. On the new machine, install the empty app with the same version and the same
   public address, as in [step 3 of the move](owner-move.md#3-install-the-empty-app-on-the-server).
2. Choose the set. A day with several has one folder for each: `<date>` is the
   first, and the `<date>-<HHMMSS>` folders after it sort by age. To choose by
   time, read `startedAt` in each set's `backup.json`. Copy the folder with its `recovery` folder to `~/incoming/<date>` over a private
   connection. Take `restore.sh` from the version you installed in step 1: a copy
   from another version can stop before it loads anything. Then load the set:

   ```sh
   chmod -R go= ~/incoming
   sh restore.sh load ~/noticeos ~/incoming/<date>
   ```

   When the old machine still runs, stop its app straight after the backup and
   compare the tables as in steps 5 and 6 of the move. Up to five tables differ:
   `job_runs`, `hosted_job_attempts`, `hosted_job_occurrences`,
   `hosted_job_days` and `workspace_counters`. The backup records its own finish
   after it copied the database, so `restore.sh` lists that backup as finished on
   the copy, at the time it started. Any other job that was running then shows as
   failed there, or as unknown when it had already called another service.
3. Define `MOVE`, `notice_tool` and `roles` as in
   [step 7 of the move](owner-move.md#7-set-up-the-owner), then make new
   database logins for sign-in. Logins belong to the Postgres server, so a
   backup does not carry them.

   ```sh
   roles prepare && roles apply && roles status
   ```

4. Write the sign-in settings from the backup with the new logins, and the
   relay file beside them:

   ```sh
   rm -rf "$MOVE/recovery" && cp -R ~/incoming/<date>/recovery "$MOVE/recovery"
   notice_tool - "$MOVE/recovery" "$MOVE/roles/credentials.json" "$HOME/noticeos/state/installation" <<'JS'
   const fs = require('node:fs'); const [, , recovery, credentials, target] = process.argv;
   const saved = JSON.parse(fs.readFileSync(`${recovery}/customer-runtime.json`, 'utf8'));
   const logins = JSON.parse(fs.readFileSync(credentials, 'utf8'));
   fs.writeFileSync(`${target}/customer-runtime.json`, JSON.stringify({ ...saved,
     database: { identity: logins.noticeos_identity.internal, grant: logins.noticeos_service_grant.internal } }, null, 2), { mode: 0o600, flag: 'wx' });
   if (saved.mailDelivery) {
     fs.copyFileSync(`${recovery}/identity-mail/${saved.mailDelivery}`, `${target}/${saved.mailDelivery}`);
     fs.chmodSync(`${target}/${saved.mailDelivery}`, 0o600);
   }
   fs.writeFileSync(`${target}/customer-runtime.enabled`, 'noticeos-compose-customer/1\n', { mode: 0o600, flag: 'wx' });
   JS
   ```

   The settings keep their sign-in secret, workspaces, demo and approved
   collection. When the public address changes, edit `towerOrigin` in
   `customer-runtime.json` and `TOWER_ALLOWED_HOSTS` in `installation.env`
   before the next step.

5. When a customer or a person was deleted after this backup was taken, the
   backup brings their data back:
   [delete them again](delete-a-customer.md#after-a-restore-of-an-older-backup)
   first. Then start the app and check it:

   ```sh
   HOST=cloud.example.com
   ~/noticeos/noticeos start
   ~/noticeos/noticeos customer-check
   ~/noticeos/noticeos backup
   for page in / /sign-in /demo; do
     curl -sS -o /dev/null -w "$page %{http_code}\n" -H "Host: $HOST" -H 'X-Forwarded-Proto: https' "http://127.0.0.1:15173$page"
   done
   ```

   **Check** that the app is healthy, the check passes, the backup is complete
   and all three pages print `200`.

6. The owner points the tunnel's route at the new machine. Then sign in at the
   public address, and check that a private window sees the demo and is sent to
   **Sign in** at a workspace link.
7. When the server has an offsite folder, the sets that the old machine made stay
   in its `backups` folder: the new one removes only its own. The command in step 3
   of [After each deletion](delete-a-customer.md#after-each-deletion) prints them.
   With approval, delete them once the new machine has the backups you want to keep,
   and each one at the latest when it is 7 days old.

**Undo** with [Try again](owner-move.md#try-again). Keep the old machine stopped
while the new one runs: two copies of one database would both collect and send
messages.

## Bring back one customer

When one workspace's records were lost or damaged,
[`restore-workspace.sh`](restore-workspace.sh) puts that workspace back to a
nightly backup while every other workspace keeps running. Follow
[Bring back one customer's workspace](restore-one-customer.md).

## Delete a customer or a person

When a customer or a person asks for it, [`delete-customer.sh`](delete-customer.sh)
deletes one workspace or one account while the server keeps running. Follow
[Delete a customer's workspace or a person's account](delete-a-customer.md).

## Let a customer's only owner back in

When the only owner of a workspace has lost their mailbox for good,
[`hand-over-owner.sh`](hand-over-owner.sh) makes their new address the owner. It
takes a video call, your approval of that one case, and two days of waiting.
Follow [Let a customer's only owner back in after a lost mailbox](lost-mailbox.md).

## Renew the yearly collection permission

The scheduled jobs of a workspace run under a permission that ends one year
after the workspace was set up. After that date they stop. The workspace that
was moved here shows an alert from 30 days before. Customers added later get no
alert, so step 1 lists every date.

1. List the permissions, the next one to end first:

   ```sh
   docker exec -u postgres noticeos-postgres-1 psql -X -d noticeos -c "SELECT w.display_name, g.workspace_id, g.service_id, g.expires_at::date AS ends, g.actions
     FROM noticeos_platform.workspace_service_grants g JOIN noticeos.workspaces w USING (workspace_id) WHERE g.revoked_at IS NULL ORDER BY g.expires_at"
   ```

   A workspace that files tasks by itself has a second permission, with
   `tasks.write`. Renew it the same way.

2. Define `MOVE` and `notice_tool` as in
   [step 7 of the move](owner-move.md#7-set-up-the-owner), then renew one with
   the two ids from its line:

   ```sh
   NOTICEOS_IMAGE=$(sed -n 's/^NOTICEOS_APP_IMAGE=//p' ~/noticeos/installation.env | tr -d '"')
   notice_tool --input-type=module - "$MOVE/roles/credentials.json" "$HOME/noticeos/state/installation/customer-runtime.json" <workspace_id> <service_id> <<'JS'
   import { readFileSync } from 'node:fs';
   import { openPlatformProvisioning } from './packages/postgres/src/platform-provisioning.mts';
   const [, , credentials, runtime, workspaceId, serviceId] = process.argv;
   const logins = JSON.parse(readFileSync(credentials, 'utf8')), settings = JSON.parse(readFileSync(runtime, 'utf8'));
   const provisioning = openPlatformProvisioning({ platformConnectionString: logins.noticeos_platform.loopback,
     identityConnectionString: logins.noticeos_identity.loopback, trustedOrigin: settings.towerOrigin,
     sessionSecret: settings.identitySecret, verifyProject() { throw new Error('A renewal checks no task project.'); } });
   try { console.log(await provisioning.renewServiceGrant({ workspaceId, serviceId })); } finally { await provisioning.close(); }
   JS
   ```

**Check** that `expiresAt` is one year from today. Keep the printed
`previousExpiresAt` and `expiresAt` as the record. Nothing needs a restart, and
the alert closes within an hour. The command refuses a revoked permission and a
workspace that is not active.

It needs `~/move/roles`, which holds the database logins for sign-in, so keep
that folder. On an installation that runs from a checkout, use
[`pnpm db:adopt-owner`](../../scripts/README.md#renew-a-workspaces-scheduler-grant).

## Update

1. Check that every service is healthy and see whether a new version is
   published:

   ```sh
   ~/noticeos/noticeos status
   ```

2. The version that is running takes the next backup, and some older versions
   replace a complete set from the same UTC day. If today's `<date>` folder exists,
   rename it first, with the `mv` command at the end of this step, if either is true:

   - Its `RESTORE.md` has no line starting `A UTC day keeps its 3 newest complete sets`.
   - You went back to an earlier version after that set was made.

   When you rename it and the server has an offsite folder, rename today's `<date>`
   folder in its `backups` folder too: such a version replaces that copy as well.

   Take a backup, and keep it until the update is checked:

   ```sh
   ~/noticeos/noticeos backup
   ls ~/noticeos/state/.local/backups
   ```

   An earlier complete backup from the same UTC day stays, so a second update on
   one day keeps the set from before the first. The new set is in `<date>`, or in
   `<date>-<HHMMSS>` when the day already had one: the last of the day by name.

   - The day keeps its three newest complete sets. A fourth backup on that day
     removes the oldest.
   - The second nightly backup after that day removes the day's sets, or all but
     the newest when the day holds the weekly set.

   To keep a set longer, rename its folder so that the name does not start with
   the date. Backups never remove such a folder; remove it yourself when the
   update no longer needs it.

   ```sh
   mv ~/noticeos/state/.local/backups/<folder> ~/noticeos/state/.local/backups/before-update-<folder>
   ```

3. Read the plan, then type `update` to apply it:

   ```sh
   ~/noticeos/noticeos update
   ```

   If it stops because the disk is too full, nothing was fetched and the app
   still runs. `sh prune-images.sh --dry-run` lists the unused images
   [`prune-images.sh`](prune-images.sh) would remove. It keeps every image a
   container uses and the version before it, and never touches volumes. Remove
   them with `sh prune-images.sh`, then update again. If it says that this was
   its first run, it removed nothing yet: run it once more.

   If it stops at database changes, apply them, then run `update` again
   ([Apply database changes first](../../docs/start/install-with-docker.md#apply-database-changes-first)):

   ```sh
   ~/noticeos/noticeos migrate             # lists what is pending, read-only
   ~/noticeos/noticeos migrate --apply
   ~/noticeos/noticeos update
   ```

4. **Check** that `status` shows every service healthy and
   `database: has every migration this code carries`, that
   `~/noticeos/noticeos customer-check` passes, and that the three pages in step
   5 of the restore print `200`. Then sign in at the public address.

The app is unavailable while it restarts. Update keeps the Postgres rule that
lets the sign-in logins connect.

## Roll back

```sh
~/noticeos/noticeos rollback
```

It returns to the version before the last update, after you type `rollback`,
and is checked like an update. It refuses when the database changed since that
version, and the last line of `update` says so. Which way back is left depends on
the older version.

**It can run on the changed database**, as it can when migration 0045 is the only
change. The top of a migration's file in
[`db/postgres/migrations/`](../../db/postgres/migrations/) usually says what it
means for an older version; `update` does not check that. Go back with `update`,
pinned to the older version's image. The data stays as it is.

1. In `~/noticeos/state/installation/customer-runtime.json`, take every report
   name that only the newer version knows out of the `families` lists, such as
   `competitor-terms` and `competitor-questions`. The older version does not start
   with a name it does not know, and `update` then returns to the newer one.
2. Read the older version's commit, then put it in place of `<commit>`:

   ```sh
   grep revision ~/noticeos/stack-apply/previous-version.json
   NOTICEOS_IMAGE=ghcr.io/notice-cx/noticeos:<commit> ~/noticeos/noticeos update
   ```

3. Check it like an update.

**It cannot, or you are not sure.** Load the backup from step 2 of the update into
a new, empty installation of the older version, as in
[Restore onto another machine](#restore-onto-another-machine). What was recorded
after that backup is lost.
