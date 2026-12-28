# Host backup sources, destination and retention

`installation/host-backup.json` is this host's own backup setting;
`config/host-backup.json` is the product's default, read only when the
installation has none. It is read by Node services
only — the nightly backup in
[`scripts/host-backup.mjs`](../scripts/host-backup.mjs) — never seeded into
`config_documents`, exported from the store, or compiled into the deployed
Tower. The copy exists so a backup survives the host; the backup operation,
restore and the drill are in
[`scripts/README.md`](../scripts/README.md).

```json
{
  "offsiteBackupDir": "/Users/you/Sync/Backups/noticeos",
  "retention": { "daily": 2, "weekly": 2 },
  "analyticalHistoryDirectory": null,
  "assetBackups": []
}
```

The file is read at every backup, so an edit applies at the next run without
a restart. Unreadable or malformed settings fail by name; store snapshots are
still attempted, but a complete set is not published. A valid file with an
invalid offsite path fails only the handoff.

## Offsite copy

`offsiteBackupDir` is an absolute folder that a sync client (Google Drive,
Dropbox, iCloud Drive, a mounted network share) carries off the machine. After
each set is finished under `.local/backups/<date>/`, it is copied to
`<offsiteBackupDir>/<date>/`, with its report files packed into one
`report-files.tar.gz`, and retention applies there too. A later complete
set of the same UTC day is in `<date>-<HHMMSS>/`. The two names can differ
when the two places hold different sets of that day; the backup report lists
both paths. `null` — the default — takes no offsite copy, and the record says so
(`Offsite handoff: not_configured`). The folder's **parent must already
exist**: a missing sync mount fails the run rather than creating a local folder
that only looks offsite.

The resolved destination must be outside the installation folder, including
when a symlink points into it. A destination equal to or nested under that
folder fails the offsite handoff before any copy or replacement there and
blocks retention of older local and offsite sets. Complete local snapshots
can still be published. Legacy conversion rejects a plan that would put a
declared offsite destination inside the new installation folder; an unused
mount with offsite copying disabled does not fail that check.

In the backup container, `/state` and `/backup-offsite` are separate mounts.
The check also compares the declared host installation folder
(`NOTICEOS_HOST_FOLDER`) and offsite parent
(`NOTICEOS_HOST_BACKUP_OFFSITE_PARENT`); missing host paths fail the handoff.
Host paths must describe the resolved mount sources: the container cannot
resolve symlinks in the host's filesystem. An external folder alone does not
prove remote storage or completed synchronization; the operator must configure
and check that separately.

## Retention

`retention` keeps the latest `daily` complete dates and the first complete date
of each of the latest `weekly` UTC Monday weeks; a weekly anchor that is
also daily is kept once. Keeping the first set of each week preserves
an older recovery point while daily copies rotate. If missed days make the
prior week's anchor less than seven days old, an older anchor stays in that
slot until its replacement is at least seven days old. An absent retention
setting preserves the existing 30-day policy; invalid counts fail retention
rather than silently selecting a different policy.

Give each installation an offsite folder of its own. If two share one by
mistake, retention counts and removes there only the sets that this installation
made, and a clone also those from before it was cloned
([how a backup recognizes its sets](../deploy/compose/backup.README.md)).

Retention counts dates, however many sets a date has. A date keeps its three
newest complete sets, and a date that only a weekly slot holds keeps its newest
one: 3 × `daily` + `weekly` complete sets in each folder, and any older set kept
for its analytical history (below). The limit of three applies at every complete
run, also when its offsite handoff fails. Under the 30-day policy every kept date
can have three.

Rotation covers the entire dated set — Postgres, R2, task hub, asset exports
and configured analytical history — and runs only after every configured
source, publication and offsite handoff succeeds; a failed run preserves the
copies of older dates. Additional sets stay when they hold table files that no
normally retained, verified set covers. Local sets share unchanged report files as
hard links, so removing a set frees only the files that no kept set holds.
Unrecognized folders, future dates and manual folders are untouched. So is a damaged
set: its `backup.json` is cut off or no JSON, its `backup.json` is gone although its
`RESTORE.md` names it or this run has read it, or its `history/` does not pass the
check below. It never counts as complete or as holding table files, the other sets
rotate without it, and the run saves its new set, fails on Retention and names the
damaged one. The same applies to a set left as `.backup-previous-<date>` by a run
that was killed while it replaced that date's incomplete set. That one goes only
while `<date>` is a complete set with all its archived table files; when nothing
shows whether `<date>` is complete, the run names `<date>` and keeps both. A disk or
permission error on these files stops the removals in that folder instead. On a
`.backup-previous-<date>`, it also keeps the older days in the other folder.
New sets carry a `backup.json` completeness manifest; sets from before it existed
are identified by their generated `RESTORE.md`, which does not name that file. The
earliest count-only reports omitted blob-copy failures, so they stay unverified and
never qualify as complete weekly anchors.

## Analytical history

`analyticalHistoryDirectory` declares a folder relative to the installation
directory (for example `"analytical-history"`); omitted or `null` means no
history source. Absolute paths, traversal and symlink components are refused.
A declared missing, empty, damaged or incomplete source fails the history
stage and prevents complete publication and rotation.

Capture pins every generation published at its start and every Parquet file
those manifests reference; changes or removals of captured references fail
verification. `history/` preserves the generation bytes, schemas, derivations,
row fingerprints and Parquet files, and `custody.json` records their hashes.
The same closure is verified after the offsite copy; a byte mismatch fails the
handoff and preserves the previous offsite set.

Restore the complete `history/` folder independently of the operational dump:
`verifyAnalyticalHistoryBackup` in `scripts/analytical-history-backup.mjs`
checks its manifest closure and every file before the DuckDB history readers
open it. Backup completeness alone is never permission to delete operational
rows; this backup path deletes no source.

## Asset production exports

For native Cloudflare D1 backups, connect the account and choose databases and
their assets in **Integrations → Cloudflare**; standalone and protected
Compose backups include those saved targets automatically. SQL is verified
and streamed into gzip at `asset-databases/<asset>/<database>.sql.gz`, with
hashes and a REST import pointer in `<database>.receipt.json` beside it.
`<database>` is made from the database's saved name, or is the database's id:
[Asset database file names](../docs/operate/backups-and-restore.md#asset-database-file-names)
gives the rule. A missing bootstrap
credential, unavailable Worker, changed selection or failed target prevents
complete-set publication; only an explicitly disconnected account or empty
selection skips native capture. Setup, query-blocking impact and production
approval are in [doc 11](../docs/11-integrations.md#cloudflare-d1-backups).

`assetBackups` remains for legacy exporters: an explicit host inventory,
independent of task-project membership, defaulting to none — adding a
repository to the task hub does not authorize production database access. An
asset cannot be declared in both native D1 selections and this list. Each
entry has:

- `asset` — unique name used for `asset-databases/<asset>/` inside the dated set.
- `repo` — checkout path, absolute or relative to the host checkout.
- `scriptSha256` — SHA-256 of the exact `scripts["backup:prod"]` string in the
  asset's `package.json`. A changed task fails before it runs; review the
  change before updating the fingerprint.
- `args` — explicit arguments appended to
  `npm --ignore-scripts run backup:prod --`. A reviewed Wrangler D1 export
  uses `["--skip-confirmation"]` for unattended execution.

The task must honor the absolute `BACKUP_OUTPUT_DIR` environment variable,
finish within 30 minutes and write nonempty `.sql` files directly into that
directory; the host supplies a private temporary folder per attempt and
streams the SQL through gzip into `asset-databases/<asset>/<filename>.sql.gz`. A
nonzero exit, missing output, empty file, symlink or compression failure fails
that asset while other sources are still attempted. The asset's usual backup
folder is never scanned or cleaned.

Wrangler's remote export can make the database unavailable to serve queries
while exporting
([Cloudflare documentation](https://developers.cloudflare.com/d1/best-practices/import-export-data/)).
Review that impact, the exact production database, task, arguments,
destination, recurrence and deletion scope before enabling a source;
production activation requires the owner's explicit approval. Tests use
scratch repositories and never run an installed asset's task.
