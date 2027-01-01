# Delete a customer's workspace or a person's account

[`delete-customer.sh`](delete-customer.sh) deletes one workspace, or one
person's account, from a [Cloud server](server.md) for good. The app keeps
running, and every other workspace keeps collecting, saving and answering. The
one thing another workspace can lose is a refresh of the calendar events or
visitor numbers on its pages, and the next refresh replaces it. Use the script
when a customer or a person asks for it.

**On a real server, every step needs the owner's approval first, including
`check`.**

The steps name `~/noticeos`, the folder of a server set up before the folder was
called `notice`. On a newer server, use `~/notice` and its command
`~/notice/notice`.

To remove one product of a workspace, use **Settings** on the product instead.

## What is deleted and what stays

| | A workspace | A person's account |
| --- | --- | --- |
| Deleted | Products, readings, settings, notes, money entries, history, connections and their keys, members, invitations, job permissions, report files, the copies the server keeps of its own Cloudflare databases, the calendar events and visitor numbers the app keeps on disk to show its pages quickly, and what an earlier restore saved of it | The account with its email address, sign-ins, codes, memberships, invitations to the address, saved display choices, and the agents they allowed |
| Also deleted | The account of each member who is in no other workspace and invited to none | The Google and AdSense connections that are signed in with the address |
| Canceled at Google | Its Google and AdSense sign-ins, unless another workspace may use the same Google account | The same sign-ins |
| Stays | The id and the web address, so that nobody else can get it. Its tasks in Ntasks, which is a separate service | The workspaces they were in. An id number in the record of past changes, and their address where a change wrote it down, such as [a handover after a lost mailbox](lost-mailbox.md) |

Backups hold the deleted data until they expire. See
[When the backups are clean](#when-the-backups-are-clean).

## Before you begin

- The server runs a version that has this command, and its backup worker is on.
- `delete-customer.sh` from the commit of the server's version, in a folder of its
  own on the server.
- The request came from an owner of the workspace, or from the person's own
  email address.
- For a workspace: its id. List them:

  ```sh
  docker exec -u postgres noticeos-postgres-1 psql -X -d noticeos \
    -c 'SELECT workspace_id, display_name, status FROM noticeos.workspaces ORDER BY 2'
  ```

## Delete a workspace

```sh
WORKSPACE=<workspace id>
```

1. See what would be deleted. This changes nothing:

   ```sh
   sh delete-customer.sh check ~/noticeos "$WORKSPACE"
   ```

   **Check** the name, the products and the accounts it lists. It also counts the
   report files, the copies of the customer's Cloudflare databases, and the
   calendar events and visitor numbers kept for the customer's pages. The
   databases at Cloudflare stay as they are.

2. Delete it. The command shows the same list and asks for the workspace's name:

   ```sh
   sh delete-customer.sh delete ~/noticeos "$WORKSPACE"
   ```

   It closes the workspace, waits up to 20 minutes for its running jobs and
   database copies, and cancels its Google sign-ins. Then it waits for a moment
   when no other workspace runs a job or copies a database, because the app
   cannot save a file while files are deleted. It deletes the files, and then the
   records in one step.

   After that it always waits 60 seconds, and says so. A page that somebody
   opened just before can still be fetching calendar events or visitor numbers,
   and the app saves them when they arrive. The slowest such fetch has 20 seconds
   to sign in at Google, 10 seconds for each of two reports, and 10 seconds to
   reach the database. The other 10 seconds are room for saving it. After the
   wait, nothing new of the workspace can arrive.

   Last, it deletes the kept calendar events and visitor numbers. The other
   workspaces keep theirs in the same index, and the app cannot save one while the
   index is locked. So the command waits up to 20 minutes for a moment when the
   app seems to fetch none, and locks the index for about a millisecond per 100
   entries.

   - **If it is interrupted,** run the same command again. The workspace stays
     closed until then. When its records were already deleted, as during the
     60 seconds, the command asks for the workspace's address, because the name is
     gone. The list it shows first has the address.
   - **If it says that the stored files could not be opened,** nothing was
     changed. Give the account that owns the installation access to the folder in
     the message, and run the same command again. In `~/noticeos/state`, `/cache`
     is `.wrangler/state/v3/cache`, `/files` is `.wrangler/state/v3/r2` and
     `/reports` is `.local/compose-customer/customer/reports`. `/restored` is
     `~/noticeos/restored-workspaces`.
   - **If Google does not answer,** no record or file is deleted and the workspace
     is open again. The message names each sign-in that Google had already ended:
     its collection has stopped. Try again soon, or add `--without-google` and ask the customer to remove
     Notice at <https://myaccount.google.com/connections>.
   - **If it has no rule for some stored files,** nothing was changed. This version
     cannot tell whose the files in the named folder are, so it could leave some of
     the customer's behind. Use a version that has the rule.
   - **If it says that a sign-in was not canceled** because another workspace may
     use the same Google account, ask the customer to remove Notice at that
     address. Google then ends the other workspace's sign-in too, so tell its
     owner first when it is not the same customer.

3. When the list named `customer-runtime.json`, change that file:
   [The server's settings file](#the-servers-settings-file).

4. Do [After each deletion](#after-each-deletion).

**A workspace that was deleted with an older version** can still have data on the
server, because the command did not delete it then:

- Calendar events and visitor numbers kept for its pages, when the list that the
  command showed did not count them.
- Copies of its Cloudflare databases, when the version was from before December
  27, 2026.

Run `check` with the id of each such workspace. When it counts any, run the
deletion again, which removes them. It asks for the workspace's address, because
the name is gone.

## Delete a person's account

1. See what would be deleted. The command asks for the email address, so that it
   does not stay in the shell's history:

   ```sh
   sh delete-customer.sh check ~/noticeos person
   ```

   It refuses while the person is the only owner of a workspace. Make another
   member an owner in **Settings → People**, or delete the workspace.

   **Check** the connections it lists. A connection signed in with this address
   goes with the account, and the workspace's collection stops. To keep it
   going, ask an owner to connect another Google account first. A connection whose
   Google address is not recorded stays. The command names it, so that you can ask
   an owner whose it is.

2. Delete it. The command asks for the address twice:

   ```sh
   sh delete-customer.sh delete ~/noticeos person
   ```

   Records that somebody wrote the address into, such as a note, stay. The
   command names them, so that an owner can change them. Nobody edits the record
   of past changes, so an address in it stays until the workspace is deleted.

3. Do [After each deletion](#after-each-deletion).

## After each deletion

1. Write on the customer's request what the command prints at the end: the
   workspace's id and the time of the deletion. For a person, write the time, and
   keep the request until the backups are clean: after a restore the command asks
   for the address again.
2. Make a backup, so that the newest one no longer has the data:

   ```sh
   ~/noticeos/noticeos backup
   ```

3. Find the copies that no cleanup removes. Delete those older than the
   deletion, with approval:

   - On the server, in `~/noticeos/state/.local/backups`, folders you renamed, such
     as `keep-<date>`, and folders with a date that have no `RESTORE.md`.
   - On the server and in the offsite folder, sets whose `backup.json` is damaged,
     missing or not recognized, or whose archived history can't be checked. They can
     still hold the deleted data, and no cleanup removes them. While a set is damaged,
     the backup in step 2 fails on **Retention** and prints no list of the offsite
     folders that stay. The report names the damaged set. Delete that folder here, do
     not rename it. Then make the backup again.
   - When the server has an offsite folder, the folders there that no cleanup
     removes. When the backup in step 2 succeeded, it printed how many there are
     and their oldest known date, or nothing when there are none. The report
     `~/noticeos/state/.local/backup-report.json` names them under
     `offsiteLeftovers`, also the sets that the server made but cannot remove, for
     example because their `backup.json` is missing or not recognized. This prints
     the paths of the others. Compare the two lists. `OFFSITE` is the folder that
     `setup --offsite` got:

     ```sh
     OFFSITE=<offsite folder>
     find "$OFFSITE"/backups -mindepth 1 -maxdepth 1 -type d | while read -r set; do
       ls "$set/." > /dev/null || continue
       if [ -f "$set/RESTORE.md" ] && basename "$set" | grep -Eq '^[0-9]{4}(-[0-9]{2}){2}(-[0-9]{6}|-incomplete-[0-9a-f-]+)?$'; then
         mark=$(sha256sum < "$set/RESTORE.md" | cut -c1-64)
         grep -q "$mark" ~/noticeos/state/.local/backup-offsite-sets.json
         [ $? -eq 1 ] || continue
       fi
       echo "$set"
     done
     ```

     It prints what the server does not know as one of its sets:

     - A set that it made before it was last restored onto another machine, or
       that had no local copy when the server was updated to the version that
       keeps a list of its sets. The name starts with the date.
     - A folder that you or a sync client renamed, such as `keep-<date>`.
     - The rest of an unfinished copy or removal. Its name starts with `.backup-`
       or `.removing-`, or it has no `RESTORE.md`. Delete it whatever its date.

     An error means that a folder, a file or the list could not be read. Correct
     that and run it again. If another installation uses the same folder by mistake,
     its folders are printed too. Leave those. When you are not sure whose it is,
     leave it and ask.
   - If the server no longer uses an offsite folder, delete its sets by hand.
4. Tell the customer that it is done, and the day the backups are clean.

## When the backups are clean

With the backup settings from
[step 3 of the move](owner-move.md#3-install-the-empty-app-on-the-server), the last nightly backup that has the
data is removed at most 7 days after the deletion, on the server and in the
offsite folder. This assumes that each nightly backup completes, because a
failed one removes no older copy. It also assumes that step 3 above is done: the
copies it finds stay until you delete them.

An installation that sets `analyticalHistoryDirectory` in `host-backup.json`
also keeps the deleted workspace's archived rows in that folder and in its
backups. No command removes them there. Notice Cloud sets it to `null`.

## After a restore of an older backup

A backup from before a deletion brings the deleted data back. When you
[restore the server](server.md#restore-onto-another-machine), run the same
deletion again for each request that was answered after that backup. Do it
before the app starts: the command needs only the database.

## The server's settings file

`~/noticeos/state/installation/customer-runtime.json` lists workspaces and people
by hand, and the command does not change it. Change it on the same day:

- Remove the entries that name the deleted workspace, and a deleted person's
  address from the mailbox recipients.
- `workspaces` needs exactly one customer. When you deleted that one, put the next
  customer there. When there is none, stop the server with
  `~/noticeos/noticeos stop`. No nightly backup then replaces the old ones, so
  delete the backup folders that hold the customer by hand, with approval.
- Set `operatorEmail` to the address of the person who runs the server. While
  `workspaces` still names a deleted customer, the app emails that address when a
  nightly backup fails. One email covers every failed night until a backup
  finishes. A version of the app that does not know this setting does not start
  with it, so take it out before `~/noticeos/noticeos rollback`.

Then restart the app and check it:

```sh
~/noticeos/noticeos restart noticeos
~/noticeos/noticeos customer-check
```

**If the app starts before you change the file,** it leaves the deleted workspace
out and puts another active customer in its place. `~/noticeos/noticeos status`
says so until you change the file. Until then, backups hold the database and the
report files, without the copies of Ntasks tasks and Cloudflare databases.
On a server without a backup worker, `status` and the app's container log say
that it makes no backups.

The server runs its nightly backup at 04:00 UTC and still backs up before an
update. The replacement customer's schedule has no effect on those backups.
If the backup worker is still busy after 15 minutes, the app reports a failed
backup and stays unready until a copy succeeds. It keeps retrying.
Check the app's container log for `"job":"backup"` and the result in `ok`.
Until you name a workspace and restart, customers see no backup runs, including
earlier ones. Afterwards only the workspace you named shows them.

**The app still does not start** in these cases:

- No other customer is active.
- The records of the workspace are missing and this command did not delete it. The
  command writes what it deletes into
  `state/.local/compose-customer/deleted-workspaces.json`. Backups do not hold that
  list, so on a [restored server](server.md#restore-onto-another-machine) change the
  settings file before the first start.

## Old sign-in records

Nobody needs to run anything for these. The app deletes them once an hour:

| Record | Deleted |
| --- | --- |
| A sign-in, with its time, browser name and network address | 30 days after it ended. A sign-in ends by itself 7 days after the person last used Notice in that browser |
| A sign-in that the person signed out of. Its browser name and network address go at once, and its time stays | 30 days after the sign-out |
| An emailed code | One day after it expired |
| A request counter, with the network address it counted | One day after the last request |

## Measured time

Two invented customers with 300,000 readings and 1,000 report files each, on
throwaway containers on a Mac laptop. `check` took 0.5 seconds. The work of
`delete` took 0.8 seconds, without the wait for running jobs. The other customer
saved a note through the app every 100 ms the whole time. Every note was saved,
the slowest in 0.2 seconds, and its records, readings and files were the same
afterwards.

That was measured before the command had its wait of 60 seconds. A deletion now
takes at least a minute, because the app can need almost that long to save the
last calendar events or visitor numbers it was still fetching.
