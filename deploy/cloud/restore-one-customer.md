# Bring back one customer's workspace

[`restore-workspace.sh`](restore-workspace.sh) puts one workspace of a
[Cloud server](server.md) back to a nightly backup. The app keeps running, and
every other workspace keeps collecting, saving and answering. Use it when one
customer's records were lost or damaged. When the server or the whole database
is gone, use [Restore onto another machine](server.md#restore-onto-another-machine).

**On a real server, every step needs the owner's approval first, including
`check`.**

The steps name `~/noticeos`, the folder of a server set up before the folder was
called `notice`. On a newer server, use `~/notice`.

A product someone removed by mistake needs no backup: **Restore** at the end of
its **Settings** tab brings it back.

## What it does to the workspace

| After the restore | Which records |
| --- | --- |
| As they were in the backup | Products, settings, reports, readings, alerts, notes, revenue and cost entries |
| As they are now | Whether the workspace is open, members, invitations, sign-ins, permissions, connections, collection schedules, spending limits, tasks |
| Kept from both | What ran, what was bought, which messages were sent, who changed what |
| Put back when missing or damaged | Report files. The command checks each existing file against its own recorded digest and keeps a valid newer copy |
| Left erased | The history and files of every product that someone erased with **Erase history** |

So these hold after a restore:

- A person who was removed stays removed, a revoked permission stays revoked,
  and a workspace that was suspended before the restore stays suspended.
- A connection the customer disconnected stays disconnected.
- A paid collection that ran, or may have run, is not bought again. One that was
  due after the backup and has no record counts as bought.
- No message goes out twice. A message that was waiting in the backup is
  cancelled.
- Nothing in another workspace changes.
- An erase wins over a restore. Erased history comes back only for a product you
  name with `--bring-back-erased`.

The command refuses and changes nothing when the backup is incomplete, when its
report files differ from its record, when it does not hold the workspace, when
its copy of a report file that has to come back is damaged or missing, or when a
product was erased after it and then added again.

## Before you begin

- The server runs a version that has this command, and its backup worker is on.
- Free disk for a second copy of the database while the command runs, and 1 GB
  of free memory.
- The workspace's id, and the backup's folder with `backup.json`,
  `noticeos-database.dump`, `report-files/` and `report-files.sha256`. A copy
  from the offsite folder works too. It holds the report files as one file,
  `report-files.tar.gz`, so the command also needs free disk for a copy of this
  customer's report files. `recovery/` is not needed, because the server still
  has its key.
- `restore-workspace.sh` from a merged commit, in a folder of its own on the server.

List the workspaces and the backups:

```sh
docker exec -u postgres noticeos-postgres-1 psql -X -d noticeos \
  -c 'SELECT workspace_id, display_name, status FROM noticeos.workspaces ORDER BY 2'
ls ~/noticeos/state/.local/backups
```

Pick the newest complete backup from before the damage: its `backup.json` has
`"complete": true`. Give its folder a name that does not start with the date.
The nightly cleanup then leaves it alone while you work:

```sh
mv ~/noticeos/state/.local/backups/<date> ~/noticeos/state/.local/backups/keep-<date>
```

## Restore

```sh
WORKSPACE=<workspace id>
BACKUP=~/noticeos/state/.local/backups/keep-<date>
```

1. See what would change. This changes nothing, and people of the workspace can
   keep reading it. What they save waits while the command tries the rows, about
   half a minute in the large measurement below:

   ```sh
   sh restore-workspace.sh check ~/noticeos "$WORKSPACE" "$BACKUP"
   ```

   **Check** the date of the backup, the number of rows before and after, the
   connections it lists, and the report files it names as damaged. Tell the
   customer what they entered since that date and will have to enter again. A
   check leaves an interrupted restore and its files alone. Use `apply`, `undo`
   or `open` to finish recovery.

2. Restore it:

   ```sh
   sh restore-workspace.sh apply ~/noticeos "$WORKSPACE" "$BACKUP"
   ```

   It suspends this workspace, waits up to 20 minutes for its running jobs, saves
   what the workspace has now, and makes the change in one step. People of this
   workspace cannot open it until step 3.

   When report files have to be put back, it also waits, up to 20 minutes, until
   no other workspace runs a job. The app cannot save a file during the few
   milliseconds in which the returned ones are listed.

   **Stop** if it prints an error. The workspace's rows are then as they were.
   When it was closed already, run the same command again, or go to step 3 to
   open it unchanged. If the command stopped after its change was saved, the next
   `apply`, `undo` or `open` says so, and `undo` still works.

   If an erasure changed while the command prepared the restore, the workspace
   stays closed. Run `check` again and review which products stay erased.

3. Open it when the numbers are right:

   ```sh
   sh restore-workspace.sh open ~/noticeos "$WORKSPACE"
   ```

4. Ask the customer to sign in and look at a product they know. The next
   scheduled Google collection asks again for the last four finished days, so
   those figures return by themselves. For the figures sooner, an owner presses
   **Run now** on the job in **Workflows**. Other jobs run at their next
   scheduled time: what was due while the workspace was closed is not caught up.

5. With approval, delete the backup folder you renamed.

A connection that is in the backup and not on the server is listed and left out.
If the customer did not disconnect it, add `--connection <name>`, such as
`--connection google`, in steps 1 and 2. It is put back only if it opens with
this server's key as this workspace's connection. Otherwise the customer
connects it again in **Integrations**.

The backup's copy of a report file can be damaged too, or missing when the server
had lost the file before the backup. `check` reads every copy and names these
files. One that is whole on the server needs nothing. When the server's file is
missing or damaged as well, `apply` refuses before it closes the workspace. Use
another backup from before the damage. If no backup has a whole copy, add
`--without-damaged-files` in steps 1 and 2: everything else comes back, and those
files stay as they are on the server.

A product whose history was erased after the backup stays erased, and the command
prints its id. If the customer asked for that history, add
`--bring-back-erased <product id>` in steps 1 and 2, once for each product. In
the month of the erase, the monthly cap then counts that product's paid searches
twice, so its paid collection can stop earlier that month. Nothing is paid twice.
When the product was erased and then added again, use a backup from after that.

## Undo

```sh
sh restore-workspace.sh undo ~/noticeos "$WORKSPACE"
sh restore-workspace.sh open ~/noticeos "$WORKSPACE"
```

This puts back what the workspace had just before `apply`, and takes away what
`apply` added: records, report files, a connection, and erased history. Three
things stay: the record of the paid collections that ran, so that none is bought
again; a returned report file that the workspace's own records name; and the
schedules and spending limits of now. A damaged report file that `apply` replaced
and no record names is damaged again, as it was before `apply`.

After the workspace was opened again, `undo` refuses and prints when that was. It
deletes what people entered and jobs collected since, and nothing keeps a copy.
Add `--delete-since-open` when the customer agreed to lose that. A product whose
history they erased since then stays erased.

`~/noticeos/restored-workspaces/<workspace id>/` holds those earlier rows, the
damaged files that were replaced, and the record of the restore. It is customer
data that no cleanup removes. Delete it, with approval, once the customer has
confirmed the result. A second restore of the same workspace needs it gone.

## How long it takes and what can be lost

Measured with two invented customers on throwaway containers on a Mac laptop,
while the other customer saved a note through the app every 100 ms. All of its
notes were saved and all of its readings stayed.

| | 300,000 readings and 1,000 report files each | 3,000,000 readings and 5,000 report files each |
| --- | --- | --- |
| Backup size | 6 MB | 50 MB |
| `check` | 6 s | 43 s |
| `apply` | 7 s | 35 s |
| The workspace was closed for | 3 s | 21 s |
| Slowest save of the other customer | 0.2 s | 0.5 s |

On a server, add the time to read the numbers between `apply` and `open`, up to
20 minutes when the workspace is running a job, up to 20 more when files return
and another workspace is running one, and more on a slower disk.
`check` prints the time of each step, so its result on the server is the
estimate to use.

**What the customer loses:** what they entered between the backup and the
restore. Backups run once a day at 04:00 UTC, so that is at most 24 hours plus
the length of a backup when the damage is noticed the same day. It covers notes,
revenue and cost entries, setting changes, products added, and reports a site
sent. Google figures come back with the next collection, and paid reports are
kept.

**How late it can be noticed:** the backup must be from before the damage. With
the settings from step 3 of the move, the server has the last two nights and the
Monday of the current week. On a Monday or Tuesday only the last two nights
exist, and the oldest is one day old. On a Sunday the oldest is six days old.
Damage from before the oldest backup cannot be undone. When someone reports
damage, first rename the backup you need, as above, so that the next night does
not remove it.

## When a customer leaves

- **Deletion:** [Delete a customer's workspace or a person's account](delete-a-customer.md)
  has the command and the day the backups are clean. It also deletes what a
  restore saved in `~/noticeos/restored-workspaces/`.
- **Taking data along:** before the deletion, an owner can save each product's
  figures with **Download CSV** on its **Settings** tab. A backup holds every
  customer of the server, so it never goes to one of them.
- **After a restore:** what the customer removed with **Erase history** stays
  erased. Other records they deleted since the backup come back. Tell them, so
  that they can delete those again.
