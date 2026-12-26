# Container backup worker

`backup.compose.yaml` adds a backup worker to the application and Postgres
services of [`stack.yaml`](stack.yaml); `pnpm os:setup` includes it unless given
`--without-backup`. The application sends one generated request identity
through a private folder. The worker's protected declarations select the operation,
stores, exporter checkouts and handoff folder.

The worker uses the application's pinned image, including PostgreSQL 18.6's client
and SQLite 3.53.4. SQLite is built from the official release source and
its published SHA3-256 checksum in the Dockerfile. Database service pins remain in
their existing host definitions.

## Preparation and custody

The installation folder's `installation.env` sets the variables
`backup.compose.yaml` requires: its folders under `backup/` and the network.
Compose stops with an error when a declaration or bind source is missing. The
application mounts the request folder; the worker also mounts the declared task
project repositories, the Postgres credentials, exporter roots and the private
Postgres socket.

`pnpm os:setup` writes the worker profile folder, `backup/profile/`, mode `0700`
with private files `0600`. Its `profile.json` is exactly:

```json
{"format":"noticeos-backup-worker-v1","retentionDays":30}
```

It writes a private `backup-client.json` into the state folder:

```json
{"format":"noticeos-backup-client-v1","transportDir":"/backup-transport"}
```

The request folder is mode `0700`, owned by the application's declared UID. The
worker profile's owner is the identity that receives the completed private backup
files and directories. How bootstrap credentials are kept is set out in
[the operations contract](../../docs/06-operations.md#bootstrap-secrets-vs-integration-credentials).

This profile requires the worker profile and application client files to have the
same UID and GID. When the identities differ, it stops with an error before
running an exporter; private parent directories remain mode `0700`.

An optional private `host-backup.json` beside the worker profile uses the
[host backup declaration](../../config/host-backup.README.md); `pnpm os:setup --
--offsite <folder>` writes one. An offsite handoff, when declared, names
`/backup-offsite/backups`. Approved exporter repositories name
their prepared paths under `/backup-assets`. Each pinned `backup:prod` task runs as
the application UID with an isolated client home; implicit npm lifecycle hooks are
suppressed. Its platform dependencies and credential adapter must be prepared for
this Linux runtime.

Native D1 targets saved in **Integrations → Cloudflare** need no exporter
checkout. The protected worker connects only to `http://noticeos:5173` on its
declared installation network, using the existing private bootstrap bearer.
The standalone receiver authenticates before opening SQL. The customer receiver
also checks the active worker request and the declared workspace's current
service grant. The app keeps the provider token private. Each selected database is written to the dated set as
a verified gzip file with a private record of its export receipt and restore
steps. Publication requires an unchanged selection and a verified export from every target. A native target and legacy exporter cannot cover
the same asset. Account activation and recurring export impact still require
the owner's specific production approval.

The worker runs with UID 0 to read existing private credentials. Its
capabilities are limited to `DAC_OVERRIDE`, `CHOWN`, `FOWNER`, `SETUID` and
`SETGID`, with a read-only image and explicit mounts. Postgres capture uses the existing socket
superuser authority. The tasks come from the Ntasks export the app takes for
each run ([Keep tasks in Ntasks](../../docs/guides/keep-tasks-in-ntasks.md#the-nightly-backup)).
In customer mode the app checks its separate backup-only Ntasks credential and
keeps a complete export of the one saved Ntasks workspace. The project-scoped
service credential continues to serve the task board.
The profile introduces no SQL grant changes. The app and worker mount no Docker
socket.

## Completion, health and recovery

The existing backup pipeline attempts every store, publishes completion last,
preserves earlier complete sets after a failure, and retains its existing dated,
daily and weekly retention behavior. A complete container set includes Postgres,
R2, the Ntasks export while Ntasks is connected, approved exporter output,
restore instructions and private recovery material. The recovery material
includes the bootstrap bindings, database credentials, the saved task projects
when the installation has exported them, and the worker/exporter declarations.
The recovery folder also keeps `resource-names.json` when the installation uses
a saved archive bucket name.
The local set keeps an existing private customer runtime declaration in
`recovery/customer-runtime.json` in either profile, including after rollback. When the declaration
declares a mail relay, the local set includes its validated file under
`recovery/identity-mail/` with the recorded SHA-256. If a source credential or
declaration changes during capture, the worker removes the recovery folder,
marks the set incomplete and keeps the independent stores. If cleanup fails,
it withholds the set.

In the local set the R2 store is the folder `report-files/`, and a file that did not
change is a hard link to the copy in an earlier set. The worker links only a copy
that already has the operator's ownership and mode `0600`; it copies any other.
`report-files.sha256` lists every file's SHA-256. Each set restores alone: check it
with `sha256sum -c report-files.sha256`, then copy the folder's contents, as its
`RESTORE.md` shows. If a shared copy is damaged on disk, the check fails for every
set that shares it. The next backup compares it with the live file and stores a new
copy. The offsite copy shares nothing with the local sets.

The offsite copy holds the store as one `report-files.tar.gz`, packed from the
finished set and refused when a file differs from that list. It leaves out
`recovery/`; only the local set has it. The copy
creates every file and folder itself and sets its mode and owner through the
descriptor it created, so a sync client that hard-links files while uploading
them does not affect it. Symbolic links and other special files are refused.

The job result the application records names only the first failed stage.
Every run accepted by the backup worker writes each stage's result and redacted errors to
`/state/.local/backup-report.json` (the application's state folder), mode
`0600` and owned by the worker profile's identity, beside the backups folder and
never inside a set. A Cloudflare D1 failure there names an HTTP status, an
error code or the application's error token, never response text. When that
file cannot be written, the job result says so.

`node deploy/compose/health.mjs` reports application health and whether the declared
backup worker is ready. A missing declaration is reported explicitly. Container
health fails when a configured worker stops or its private heartbeat (a regular
signal that the worker is still running) is no longer fresh. In customer mode,
a refused task export or an incomplete backup also makes readiness fail. A
successful manual or scheduled backup restores readiness once the setup permits it.

A backup that a crash or a restart cut off does not block the next one. The
worker holds a lock in the request folder for as long as it runs, and each
backup holds one beside the backups folder. The operating system drops both when
the process ends, so whoever gets the lock next knows that the earlier run is
gone. A new worker then answers the request that was cut off with a failure. The
next backup removes the claim and the partial copy that were left in the backups
folder and makes a complete set. The sets that were already there stay as they
are. A second worker, or a second backup, is refused while the first one runs.

An unfinished offsite copy is a folder named `.backup-` and a unique id. Before
it makes one, the backup writes that id to a file named `.offsite-copy-<id>.json`
in the installation's own backups folder. The next offsite copy renames the
unfinished ones that it finds noted there to `.removing-<id>` and deletes them.
A leftover that is not noted stays until you remove it, such as one from a
version without these files or one in an offsite folder that was replaced.

A set that a limit or a newer set removes is also renamed to `.removing-<id>`
first, with such a file when it is in the offsite folder. When its removal is cut
off, the next backup finishes it, whatever is left in the folder.

Give each installation an offsite folder of its own. Two machines save their sets
under the same dates, and a sync client can mix two folders of one name.

If two installations share a folder by mistake, a backup counts, replaces and
removes there only the sets that its own installation made. It knows them from
`/state/.local/backup-offsite-sets.json`, which holds the SHA-256 of each set's
`RESTORE.md`; that file names its set, and both copies of a set have the same one.
Every backup adds the new set and all local sets, so the first one after an update
recognizes the offsite sets that still have a local copy, also one in a folder you
renamed, and a lost or damaged list is made again from the local sets.
Any other set there stays until you remove it: one of another installation, one
from before this installation was restored, or one without a local copy at the
update. A set that the worker may not read stays too, and the backup still
completes.

`offsiteLeftovers` in the report counts every folder there that no cleanup
removes. `folders` is their number, `unreadable` how many of them the worker
could not read, `oldest` the oldest date in a name or a `RESTORE.md`, and `names`
and `unreadableNames` list up to 200 each. The report has it only when there are
such folders, the offsite copy worked and no cleanup failed. The application
records the two numbers and the date with the job result, never the names.

Two cases are not protected. A version without this list counts and removes every
set in the folder. A clone has the original's list, so it counts the sets from
before it was cloned as its own and removes them by its own limits.

After a client's timeout the request is kept, and the next backup starts once
the worker has finished it.

A leftover stays, and blocks the backup with a message that names the next step,
when nothing proves that its run has ended:

- it was made by a version without these locks;
- its lock file was replaced;
- the machine restarted during the backup, and the folder is not on a disk of its
  own (ext4, XFS, Btrfs, F2FS or ZFS on Linux). A folder that a Mac shares with
  its containers, and a network folder, are not.

To recover by hand, first stop the backup worker and every other backup of this
installation, and confirm that they have stopped. Then remove the
`request.lock` folder from the request folder, and the folders whose names start
with `.backup-claim-` from the backups folder. Leave `.worker.lock`,
`.client.lock` and `backups.lock` in place: they are the locks themselves, and
their presence says nothing about a running backup.

Restore uses a new, proven absent destination. The Postgres restore identity must
receive its own private copy or input stream; the backup's own copy stays mode `0600`.
Restore the archived bootstrap bindings, adapting the endpoint and credentials
selector to the new destination. The Postgres dump contains the workspace,
identity tables and service grants. To start the recovered workspace in customer
mode, restore into the new installation's `noticeos` database, then follow
[Prepare the Postgres logins](../../scripts/README.md#prepare-the-postgres-logins-on-the-existing-local-stack)
for that new stack. The verified plan generates fresh role credentials and
enables their local `CONNECT` access. Copy the protected `customer-runtime.json`
into the new installation, preserving its identity secret and workspace mapping.
Replace `database.identity` and `database.grant` in that copy with the new
plan's `noticeos_identity.internal` and `noticeos_service_grant.internal` URLs.
If the new stack uses a different home-network address, update `towerOrigin`
in the private copy to match its declared Tower address.
Run customer preflight before starting the customer profile.
If present, restore `recovery/resource-names.json` to the new installation's own
settings folder before starting the app. For older sets without this file, keep
the original declaration or set `rawSignalsBucket` to the verified archive
bucket before starting customer mode. If the restore contains several buckets,
verify which physical bucket contains the indexed report objects before choosing
the name.
Restore the mail relay file, if configured, beside `customer-runtime.json` as
a private file owned by the application user before running preflight.

`scripts/container-backup-compose.test.mjs` backs up a packaged installation and
restores it. CI runs it on Linux for a change to `deploy/compose/` or a backup
script, and every night. To run it by hand, set
`NOTICEOS_TEST_CONTAINER_BACKUP=1` and a qualified local
`NOTICEOS_TEST_APP_IMAGE=noticeos-local:backup-proof-…` tag. It requires a local
Docker endpoint and a nonroot operator.
Preserve explicit `DOCKER_CONFIG` when isolating HOME. Run with
`node --import ./scripts/script-tests-setup.mjs --test scripts/container-backup-compose.test.mjs`.
It creates and removes only its own projects and volumes and reserves loopback ports
5900–5949. Add `NOTICEOS_TEST_CONTAINER_CUSTOMER_BACKUP=1` and point
`NOTICEOS_NTASKS_ROOT` at the built [pinned Ntasks checkout](../demo/ntasks.json)
to rehearse the customer schedule, manual backup and rollback on a dedicated
Compose bridge. That fixture runs Ntasks inside the app container on a private
loopback port. Add `NOTICEOS_TEST_CONTAINER_CUSTOMER_LAN=1` to run the same
backup and recovery checks with a private home-network Tower address. Both
modes use a synthetic exporter.

This worker profile does not establish compatibility for a native exporter's
credentials or platform dependencies.
