---
title: "Backups and restore"
description: "What the nightly backup captures, where it goes, how long it is kept, and how to rehearse a restore."
---

# Backups and restore

This page covers the nightly backup and how to rehearse a restore before you need one.

## Before you begin

- An absolute offsite folder that already exists and that a sync client (Google Drive, Dropbox, iCloud Drive, a mounted share) copies off the machine. Give each installation an offsite folder of its own. Two machines save their backups under the same dates, and a sync client can mix two folders of one name. If two installations share a folder by mistake, each one removes only the backups it made, with two exceptions: an earlier version removes the backups of both, and a clone also removes the ones from before it was cloned.
- The stack's backup worker (`deploy/compose/backup.compose.yaml`), which `pnpm os:setup` includes unless given `--without-backup`. Its contract is on GitHub: https://github.com/notice-cx/NoticeOS/blob/main/deploy/compose/backup.README.md.

### What is backed up

One backup run captures every store of the installation into a dated folder, `.local/backups/<YYYY-MM-DD>/`:

| Part | What it holds |
| --- | --- |
| `noticeos-database.dump` | A `pg_dump` of the operational database, in custom format, mode 0600 |
| `report-files/` | The raw provider archive: report files plus their index. The offsite copy holds it as one gzip-compressed tar file, `report-files.tar.gz` |
| `report-files.sha256` | The SHA-256 of each of those files, as `sha256sum -c` reads it |
| `ntasks-tasks.json` | While Ntasks is connected: every row of the Ntasks task store, read through its backup route ([Keep tasks in Ntasks](/guides/keep-tasks-in-ntasks#the-nightly-backup)). With none connected the set holds no tasks |
| `asset-databases/<asset>/` | Production database exports for assets you have explicitly approved, in one folder per asset named by the asset's id. A Cloudflare D1 database selected in **Integrations** is `<database>.sql.gz` with `<database>.receipt.json` beside it |
| `recovery/` | The key that decrypts stored provider credentials, the database passwords and the saved task projects. Only the local set has it: the offsite copy leaves it out, so keep a copy of this folder in a password manager |
| `RESTORE.md` | Generated instructions: what the set is, how each part went, how to restore it |
| `backup.json` | The completeness record, written last. It also records the number of report files, the SHA-256 of `report-files.sha256` and, in the offsite copy, the size and SHA-256 of `report-files.tar.gz` |

`<database>` follows the rule under [Asset database file names](#asset-database-file-names).

Report files do not change once they are written. In a local set, a file that an earlier set already holds is a hard link to that copy, so the `report-files/` of a new set takes space only for the files that arrived since and for its own copy of the index. Every set still holds all of its files: removing one set removes nothing from another. On a disk without hard links, each set holds its own copies.

The offsite copy shares nothing. It holds every report file in its one `report-files.tar.gz`, so a sync client uploads one file for them each night and the copy restores without the other sets.

An earlier version of Notice kept `report-files.tar.gz` in the local set too, without `report-files.sha256`. A set saved before the names above holds the same parts under earlier names:

| Part | Earlier name |
| --- | --- |
| `noticeos-database.dump` | `postgres/noticeos.dump` |
| `report-files/` | `r2/` |
| `ntasks-tasks.json` | `ntasks/backup.json` |
| `asset-databases/<asset>/` | `assets/<asset>/`, and `cloudflare-d1/<account>/<database id>/` holding `export.sql.gz` and `receipt.json` |

Each store is captured separately. If a part fails, Notice keeps the successful copies locally and in the configured sync folder. Check `backup.json` for `complete: false` and the list of failed parts. Only use verified individual items from an incomplete set. For a full restore, choose a complete set.

A second complete backup on the same UTC day keeps the first. The day's first set is in `<YYYY-MM-DD>`, and each later complete one is in `<YYYY-MM-DD>-<HHMMSS>`, named by the UTC time it started. If the server clock went back, the new set gets the name after the day's newest set instead, so the complete sets of a day always sort by age; `startedAt` in `backup.json` is the time by the clock. A day keeps its three newest complete sets. To keep a set longer than retention does, rename its folder so that the name does not start with the date; Notice never removes such a folder.

An incomplete run cannot replace an existing dated set or prune older copies. If a folder for that day already exists, Notice adds `-incomplete-<id>` to the new folder name. The backup report lists the local and sync paths separately. A later complete run replaces an incomplete `<YYYY-MM-DD>` set. If cleanup of failed output or writing the recovery instructions fails, the worker withholds the set.

The first recorded failure opens an alert. The hourly check also looks for a missed enabled backup after allowing 15 minutes for completion. The alert names the cause and the date of the last complete backup. That date moves on when a scheduled run saves a complete backup and only its offsite copy or its cleanup fails; after a failed offsite copy the alert adds that the backup is only on this machine. The alert closes when a later backup finishes every step. Each alert sends one message. When a night saves no complete backup after one that did, a new alert replaces the open one, so you get another message. Under **Settings → Notifications → Manage webhooks**, choose a default channel or assign **Backup failures and missed backups** to a specific webhook. See [notification routing](../11-integrations.md#what-the-notification-channel-carries).

On a server for several customers, one workspace shows the backups and gets these alerts: the one named in `customer-runtime.json`. When that workspace is deleted, the nightly backups go on without a restart, but no workspace shows them until you name another. Until then the app emails you when a nightly backup fails. Set `operatorEmail` in `customer-runtime.json` to your address and restart the app. The email goes through the server's mail relay and names no customer. You get one, and the next only when a backup fails after one that finished. If you change the address while backups fail, the new address gets an email after the restart. An older version of the app does not start with this setting, so take it out before you roll back.

### Asset database file names

A Cloudflare D1 database's export is `<database>.sql.gz`. Notice makes `<database>` from the name it saved for the database:

1. Each run of characters other than the letters A to Z and a to z, digits, dots, hyphens and underscores becomes one hyphen, and repeated hyphens become one. `Blog posts (prod)` becomes `Blog-posts-prod`, `a--b` becomes `a-b`, and `café` becomes `caf`.
2. Hyphens and dots at the start and the end are removed.
3. The result is cut to 80 characters.

The file is named by the database's id instead in each of these cases:

- No name is saved for the database.
- Nothing is left of the name after the steps above.
- Another selected database of the same asset gets the same file name, compared without case. `a b` and `a-b` both become `a-b`, so both files are named by id.
- The file name is the id of a selected database.

Notice reads a database's name from Cloudflare's database list after an export of that database completes with no name saved, and saves it. A backup run reads the saved names before it exports any database, so a database's first export is named by its id. A read that fails, is cancelled or does not list the database leaves the name unsaved: the next export is also named by the id, and Notice reads the name again after it. Once a name is saved, Notice does not read it from Cloudflare again, so a database renamed at Cloudflare keeps its file name. A database with a saved name is still named by its id in the last three cases above.

`<database>.receipt.json` identifies the export whatever its file name: `receipt.databaseId` holds the database's id, `receipt.asset` the asset's id, `gzip.file` the export's file name, and `databaseName` the saved name as Cloudflare gave it.

### When it runs

The stack takes a backup nightly at **04:00 UTC**; `pnpm os:backup` takes one now.

### After a power cut

On a Linux server whose disk keeps what it reports as written, Notice keeps every saved change. On a Mac, changes from the last moments before the cut can be lost, because the container app decides when they reach the drive. If the database does not start afterwards, restore the latest backup: you lose what changed since it was taken, up to one day when the last nightly run succeeded. [What this rests on](https://github.com/notice-cx/NoticeOS/blob/main/db/postgres/host/README.md#after-a-power-cut).

## Set where it goes and how long it is kept

The backup settings are `host-backup.json` in the installation folder's `backup/profile/`, beside the worker's profile. `pnpm os:setup -- --offsite <folder>` writes one; inside the worker, that folder is `/backup-offsite`. Without it, the product default has no offsite folder. To copy the backups to another folder on this machine, change `NOTICEOS_BACKUP_OFFSITE_PARENT` in `installation.env` and run [`pnpm os:apply`](/start/run-with-docker#change-a-setting).

1. In `host-backup.json`, set the offsite folder and the retention:

   ```json
   {
     "offsiteBackupDir": "/backup-offsite/backups",
     "retention": { "daily": 2, "weekly": 2 },
     "analyticalHistoryDirectory": null,
     "assetBackups": []
   }
   ```

2. Leave the service running. The file is read at every run; an edit applies at the next backup without a restart.

- `offsiteBackupDir` is the folder, by its path inside the worker, that the sync client copies off the machine. Each finished set is copied there under the name of its local folder. The names can differ when the two folders hold different sets of that day, for example `<YYYY-MM-DD>` in one and `<YYYY-MM-DD>-<HHMMSS>` in the other. The backup report lists both paths. Its **parent must already exist**; a missing sync mount fails the run instead of creating a local folder that is never synced. `null` means no offsite copy, and the record shows that.
- `retention` keeps the sets of the latest `daily` days that have a complete one, and one set from the first such day of each of the latest `weekly` weeks, in both the local and offsite trees. Each of the daily days can have three complete sets, so allow disk for 3 × `daily` + `weekly` sets, and one more while a backup runs, when you take backups by hand. With `analyticalHistoryDirectory` set, this is not a maximum: allow more for older sets, which stay while they hold history files that no kept set has. Without `retention`, sets older than 30 days are removed.
- In the offsite folder, both limits count only the sets that this installation made. A server that you restored onto another machine is a new installation, so the sets of the old one stay there until you delete them. After the update to this version, an older offsite set without a copy in the local backups folder stays too. An installation folder that you moved whole goes on removing its own old sets. Every backup [counts the folders that stay](#folders-that-no-cleanup-removes).
- [**Erase history**](/tower/sites) changes no backup. The erased asset's records and files leave with the last set that holds them, which can be an older set that stays for its history files. Restoring such a set brings them back, so erase the asset again after that restore.

::: warning Retention runs only after success
Sets of older days are removed only after every stage, including the offsite copy, succeeds. A run that captures every store but fails later still removes that day's oldest complete set when the day has more than three.
:::

## Change the time or run one now

1. Open **System health** > **Background operations** > **Backups** and select **Edit schedule** to change the time.
2. To run one now, in the checkout, run:

   ```sh
   pnpm os:backup
   ```

## Add asset production exports

1. In `host-backup.json`, list under `assetBackups` each repository whose own `backup:prod` script exports a production database into the set. Each entry pins the script's hash, so a changed script fails before it runs.
2. For Cloudflare D1 databases, open **Integrations** > **Cloudflare**, connect the account and select the databases there instead.

Adding a repository to Tasks never authorizes a production export; only this file or that page does. Review the impact on the live database before enabling either.

**Back up selected** stores an on-demand D1 export in Notice object storage. It does not immediately copy that export to the sync folder. A full backup creates fresh exports for the saved selection under `asset-databases/`, then copies the completed set to the configured sync folder.

## Rehearse a restore

Restore into **isolated stores first**, never over the live ones.

1. In the dated folder, open `RESTORE.md`. It lists each part and its result.
2. **Postgres:** prepare the roles and an empty owner-owned database, then restore the dump into it **without** applying migrations first. The exact steps are on GitHub: https://github.com/notice-cx/NoticeOS/blob/main/db/postgres/host/README.md#backup-and-restore.
3. **Raw archive:** work in the dated folder. If the set holds `report-files.tar.gz`, unpack it. This creates `report-files/`:

   ```sh
   tar -xzf report-files.tar.gz
   ```

   Check the report files. The check names every missing or changed file:

   ```sh
   sha256sum -c report-files.sha256
   ```

   On a Mac without `sha256sum`, run `shasum -a 256 -c report-files.sha256`.

   Then copy the contents of `report-files/` as one complete tree to the folder that `RESTORE.md` names. Copy them, do not move them: another set can share them.

   A set of an earlier version has no `report-files.sha256`. If it holds `report-files.tar.gz`, the output of `sha256sum report-files.tar.gz` must show the value of `reportFiles.sha256` in its `backup.json`. If it holds the folder `r2/`, copy the contents of `r2/` instead.
4. **Tasks:** restore `ntasks-tasks.json` into a new Ntasks store copy, as `RESTORE.md` shows ([Keep tasks in Ntasks](/guides/keep-tasks-in-ntasks#the-nightly-backup)).
5. Check row counts, ledger totals and archive references before you point an app at the restored stores.

Replacing the live stores is a separate operator decision: stop the stack first (`pnpm os:stop`), restore, then start it again (`pnpm os:start`). A restore does not run migrations and a migration does not restore; keep the two steps apart.

For a demo installation, the procedure is a stopped backup of its four volumes; see [Try the demo](/start/try-the-demo).

## Verify

- The dated folder holds `backup.json`, written last, and `RESTORE.md` lists the result of each part.
- The finished set is copied under `<offsiteBackupDir>`, at the sync folder path that the backup report lists. Its name can differ from the local one.
- Open **System health** > **Background operations** > **Backups** and select a run. Its contents table shows captured counts, selected asset and task database identifiers, omissions, and separate local-set and sync-folder results. The destination panels show the folders recorded during that run. On a customer server the page shows the same results without folder names and paths, because the members of a workspace cannot open the server's folders.

New backup workers attach this metadata to execution history. An older run can show the latest private backup report only when its timestamps match that run. Missing contents or host paths remain unavailable; the page does not substitute today's settings. Workers without recorded host paths display their internal paths instead. **Run details** expands the recorded stages.

A complete set does not prove the offsite copy is synchronized or restorable; a completed offsite handoff proves the local copy was made, not that the sync client finished uploading. Only your rehearsal proves a restore. A backup never deletes any source rows; a complete backup is never a reason to delete rows from the store.

## Folders that no cleanup removes

A backup removes from the offsite folder only the sets that this installation made. Any other folder stays there until you delete it:

- a set of another installation, or one that this server made before it was restored onto another machine;
- an older set without a copy in the local backups folder, from before the update to the version that lists its sets;
- a set that you or a sync client renamed, such as `keep-<YYYY-MM-DD>`;
- a set of this installation that the cleanup does not recognize, because its `backup.json` is missing, damaged or not recognized, because its archived history can't be checked, or because its date is still to come;
- the rest of an unfinished copy or removal, whose name starts with `.backup-` or `.removing-`;
- a folder that the backup was not allowed to read. The backup can still succeed, and it does not know what that folder holds.

When there are any, the page of the backup run shows how many, their oldest known date and how many could not be read, for example **2 folders stay in the sync folder until you delete them**. The backup command prints the same. On a customer server everyone who can open the run sees these numbers and the date, without a folder name or path. The page asks them to send this guide to the server's administrator, who follows the steps below. A run whose offsite copy or cleanup failed does not count them.

1. Read the names in the backup report, `state/.local/backup-report.json` in the installation folder, under `offsiteLeftovers`. The ones it could not read are also under `unreadableNames`: correct their permissions, and the next backup reads them. The folders are in the sync folder that the page shows under **Sync-folder copy**, without the last part of that path. On a customer server they are in the `backups` folder in the offsite folder that you set.
2. Look at the date and the contents of each folder. Recent dates that you cannot explain usually mean that another installation still saves here. Do not delete those. Leave the older dated folders too until you know whose they are: the other installation keeps older sets as well. Give each installation its own folder. If you can open the other installation's report: a set that only your report names was made by the other one. Leave any folder you are not sure about.
3. Delete the folders you no longer need. A set holds the data of its day, also what you erased or deleted in Notice since then.

Folders that a sync client or the file system keeps there, such as `.tmp.drivedownload`, `@eaDir` or `lost+found`, are not counted. Files, links and other hidden folders are not counted either. They can hold old backups too, such as `2026-08-01.zip` or the folder in which a sync client keeps what was deleted.

## If it didn't work

- Start with the backup report, `state/.local/backup-report.json` in the installation folder. It lists each part's result and the reason a part failed. Every run replaces it; it is readable only by the installation's owner and is never copied into a backup set.
- A failed run's page shows the reason the run recorded. For an asset database export that Cloudflare answered with an error, the reason includes Cloudflare's HTTP status and, when Cloudflare returned a numeric error code, that code. The Cloudflare connection on **Integrations** shows the same values on that database until its next export. A backup worker older than the app records neither value; when it names no reason, the run records the part that failed.
- The backup failed on **Offsite handoff**: the folder in `host-backup.json` has no existing parent; usually the sync mount is missing. Fix the mount. The local set is kept.
- The backup failed on **Retention**, and the backup report names a set whose `backup.json` is damaged or missing, or whose archived history can't be checked: a file is cut off, changed or missing, for example because a sync client stopped halfway through it. Today's set is saved. Notice keeps the damaged set, does not count it as a complete one and still removes the other sets that are past their time. Every backup fails on **Retention** until this is solved:
  1. When a sync client is still copying the set, let it finish. When a file that the report calls missing is there, the disk did not show it for a moment. In both cases the next backup accepts the set.
  2. Find the folder. In the report, `item` gives its path. In a container installation, `/state/.local/backups` is `state/.local/backups` in the installation folder, and `/backup-offsite/backups` is the `backups` folder in the offsite folder that you set.
  3. Delete that folder only when a whole set has every `.parquet` file that is in this folder's `history/data`, and either the copy of that day in the other backup folder is whole or you no longer need that day. A set of that day with another name can be a different backup. The report lists at most eight errors, those of the local folder first, so a set that it does not name can be damaged too. In any other case, rename the folder so that its name does not start with the date, for example `keep-<YYYY-MM-DD>`. Notice then leaves it alone. Its other files can still be good: check each one before you use it.
     - A folder named `.backup-previous-<YYYY-MM-DD>` is an incomplete set of that day. A backup that was cut off left it there. Delete it when the set `<YYYY-MM-DD>` beside it is whole and has every `.parquet` file that is in this folder's `history/data`. In any other case, rename it too.
     - When the report says that nothing shows that a set is complete, `.backup-previous-<YYYY-MM-DD>` is still beside that set. If you delete or rename the set, the next backup gives the other folder its name.
  4. Run a backup again. The report can then name more sets.
- The backup failed on **Task hub**: Ntasks gave no export. The backup's record names why ([Keep tasks in Ntasks](/guides/keep-tasks-in-ntasks#the-nightly-backup)).
- A concurrent attempt fails before copying: a backup does not run while another is in progress. Wait for it to finish.

More symptoms are in [Troubleshooting](/operate/troubleshooting). The operation's full contract is on GitHub: https://github.com/notice-cx/NoticeOS/blob/main/scripts/README.md#backups--restore and https://github.com/notice-cx/NoticeOS/blob/main/config/host-backup.README.md.

## Next steps

- [Scheduled jobs](/operate/scheduled-jobs)
- [Daily operations](/operate/daily-operations)
- [Upgrade](/start/upgrade)
