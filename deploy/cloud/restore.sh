#!/bin/sh
# Loads one complete backup into a new, empty packaged installation, and can
# return that installation to its empty state. The app stays stopped afterwards:
# it would start collecting while the original installation may still do so.
#
#   sh restore.sh load <installation folder> <backup folder>
#   sh restore.sh undo <installation folder>
#
# The backup folder is one dated folder, with its recovery folder.
set -eu
umask 077

fail() { echo "$1" >&2; exit 1; }
usage() { echo 'Usage: restore.sh load <installation folder> <backup folder> | undo <installation folder>' >&2; exit 2; }
setting() { sed -n "s/^$1=\"\{0,1\}\([^\"]*\)\"\{0,1\}\$/\1/p" "$folder/installation.env" | tail -n 1; }
sql() {
  database=$1; shift
  docker exec -i -u postgres "$postgres" psql --host=/var/run/postgresql --username=postgres -X -A -t -q -v ON_ERROR_STOP=1 -d "$database" "$@"
}
# The host may have no Node or jq, so JSON is read with the app's own image.
json() { docker run --rm -i --network none --entrypoint node "$image" -e "$1"; }
exists() { [ "$(sql postgres -c "SELECT count(*) FROM pg_database WHERE datname = '$1'")" = 1 ]; }
newest_migration() { sql "$1" -c 'SELECT max(version) FROM noticeos_migrations.applied'; }

[ "$#" -ge 2 ] || usage
action=$1
folder=$(cd "$2" && pwd -P)
[ -f "$folder/installation.env" ] || fail 'The first folder is not an installation.'
[ "$(id -u)" = "$(setting NOTICEOS_APP_UID)" ] || fail 'Run this from the account that owns the installation.'
project=$(setting COMPOSE_PROJECT_NAME)
image=$(setting NOTICEOS_APP_IMAGE)
postgres="$project-postgres-1"
files="$folder/state/.wrangler/state/v3/r2"
secrets="$folder/state/workers/ingest/.dev.secrets.json"
names="$folder/state/installation/resource-names.json"

start_postgres() {
  docker start "$postgres" >/dev/null
  tries=0
  until docker exec "$postgres" pg_isready -q --host=/var/run/postgresql 2>/dev/null; do
    tries=$((tries + 1)); [ "$tries" -lt 60 ] || fail 'Postgres did not start.'
    sleep 1
  done
}

stop_app() {
  docker stop "$project-noticeos-1" "$project-backup-1" >/dev/null
  echo 'Stopped the app and its backup worker. Postgres keeps running.'
}

undo() {
  start_postgres
  exists noticeos_empty || fail 'There is no loaded backup to undo.'
  [ ! -f "$folder/state/installation/customer-runtime.enabled" ] || fail 'Customer mode is on. Follow "Try again" in owner-move.md.'
  stop_app
  sql postgres <<'SQL'
DROP DATABASE IF EXISTS noticeos WITH (FORCE);
ALTER DATABASE noticeos_empty RENAME TO noticeos;
SQL
  if [ -d "$files.empty" ]; then rm -rf "$files"; mv "$files.empty" "$files"; fi
  if [ -f "$secrets.empty" ]; then mv "$secrets.empty" "$secrets"; rm -f "$names"; fi
  echo 'The installation is empty again. The backup folder was not changed.'
}

# A backup copies the database while its own run is still open, and other jobs may
# be in the middle of one. Nothing runs on the copy yet, so every open run ends
# here: the backup that made this complete set as succeeded, and any other the way
# the app ends an interrupted run, with its line in the activity feed (runOnce and
# publishAttempts in scripts/hosted-job-runner.mts).
end_open_runs() {
  sql noticeos -v taken="$1" -v names="$2" <<'SQL'
WITH made_this_set AS (
  SELECT o.workspace_id, o.lane, o.occurrence
    FROM noticeos.hosted_job_occurrences o JOIN noticeos.hosted_job_attempts a USING (workspace_id, lane, occurrence, attempt)
   WHERE o.lane = 'backup' AND o.state = 'running'
     AND a.started_at <= :'taken'::timestamptz AND o.lease_expires_at > :'taken'::timestamptz
   ORDER BY a.started_at DESC LIMIT 1
), runs AS (
  UPDATE noticeos.hosted_job_occurrences
     SET state = CASE WHEN (workspace_id, lane, occurrence) IN (TABLE made_this_set) THEN 'succeeded'
                      WHEN effect_step IS NOT NULL THEN 'uncertain' WHEN attempt >= 5 THEN 'exhausted' ELSE 'retryable' END,
         updated_at = greatest(updated_at, :'taken'::timestamptz)
   WHERE state = 'running'
  RETURNING workspace_id, lane, occurrence, state
), attempts AS (
  UPDATE noticeos.hosted_job_attempts a SET state = r.state, finished_at = greatest(a.started_at, :'taken'::timestamptz)
    FROM runs r
   WHERE (a.workspace_id, a.lane, a.occurrence) = (r.workspace_id, r.lane, r.occurrence) AND a.finished_at IS NULL
  RETURNING a.workspace_id, a.lane, a.state, a.started_at, a.finished_at
)
INSERT INTO noticeos.job_runs (workspace_id, job, started_at, finished_at, outcome, detail, recorded_at)
SELECT workspace_id, named.job, started_at, finished_at, CASE state WHEN 'succeeded' THEN 'ran' ELSE 'failed' END,
       'hosted:' || state, clock_timestamp()
  FROM attempts JOIN jsonb_each_text(:'names'::jsonb) AS named(lane, job) USING (lane)
ON CONFLICT (workspace_id, job, started_at) DO NOTHING;
SQL
}

has_sha256() { [ "$(sha256sum "$1" | cut -d ' ' -f 1)" = "$2" ]; }

# Every listed file is under this folder and unchanged. The list of a backup
# without report files is empty, which sha256sum itself refuses.
has_listed_files() { [ ! -s "$list" ] || (cd "$1" && sha256sum -c "$list" >/dev/null 2>&1); }

# Only what the list names: opening the folder on a Mac adds a file of its own.
copy_listed_files() {
  mkdir -p "$1/report-files"
  [ ! -s "$list" ] || (cd "$set_folder" && cut -c 67- "$list" | tar -cf - -T -) | tar -xf - -C "$1"
}

load() {
  set_folder=$(cd "$1" && pwd -P)
  dump="$set_folder/noticeos-database.dump"
  archive="$set_folder/report-files.tar.gz"
  list="$set_folder/report-files.sha256"
  keys="$set_folder/recovery/bootstrap.json"
  for file in "$set_folder/backup.json" "$dump" "$keys"; do
    [ -f "$file" ] || fail "The backup has no ${file##*/}."
  done
  # A set from the machine's own backups folder holds the report files as a
  # folder. An offsite copy, and a set of an older version, holds one archive.
  # The older sets have no list of their files.
  saved=$(json 'const b = JSON.parse(require("fs").readFileSync(0)); if (b.complete === true) console.log(b.reportFiles.files, b.reportFiles.sha256 ?? "-", b.reportFiles.list?.sha256 ?? "-")' < "$set_folder/backup.json")
  [ -n "$saved" ] || fail 'The backup is not complete. Use a complete one.'
  file_count=${saved%% *}; list_sha=${saved##* }; archive_sha=${saved#* }; archive_sha=${archive_sha% *}
  if [ "$list_sha" != - ]; then
    [ -f "$list" ] || fail "The backup has no ${list##*/}."
    has_sha256 "$list" "$list_sha" || fail 'The list of report files differs from the backup record. Copy the backup again.'
  fi
  if [ "$archive_sha" != - ]; then
    [ -f "$archive" ] || fail "The backup has no ${archive##*/}."
    has_sha256 "$archive" "$archive_sha" || fail 'The report files differ from the backup record. Copy the backup again.'
  else
    [ "$list_sha" != - ] || fail 'The backup has no record of its report files.'
    [ -d "$set_folder/report-files" ] || fail 'The backup has no report-files folder.'
    has_listed_files "$set_folder" || fail 'Some report files are missing or differ from the backup record. Copy the backup again.'
  fi
  taken=$(json 'console.log(new Date(JSON.parse(require("fs").readFileSync(0)).startedAt).toISOString())' < "$set_folder/backup.json") \
    || fail 'The backup does not say when it was taken.'
  # The feed names a job as the app does, so the names come from the app's image.
  job_names=$(json 'import("./scripts/scheduled-jobs.mjs").then(({ ALL_SCHEDULED_JOBS, jobRunName }) => console.log(JSON.stringify(Object.fromEntries(ALL_SCHEDULED_JOBS.map(job => [job.id, jobRunName(job)])))))' < /dev/null) \
    || fail 'The app image has no job list.'
  json 'if (!JSON.parse(require("fs").readFileSync(0)).CREDENTIALS_KEY) process.exit(1)' < "$keys" || fail 'The backup has no key for the saved connections.'

  start_postgres
  if exists noticeos_empty; then fail 'A backup was already loaded here. Run undo first.'; fi
  [ ! -f "$folder/state/installation/customer-runtime.enabled" ] || fail 'Customer mode is on. Load a backup only into a new installation.'
  [ "$(sql noticeos -c 'SELECT (SELECT count(*) FROM noticeos.workspaces) || (SELECT count(*) FROM noticeos.assets WHERE NOT is_os)::text || (SELECT count(*) FROM noticeos.integration_connections) || (SELECT count(*) FROM noticeos_identity.platform_enrollment)')" = 1000 ] \
    || fail 'This installation already has sites, connections or an owner. Load a backup only into a new one.'
  expected=$(newest_migration noticeos)

  stop_app
  sql postgres <<'SQL'
ALTER DATABASE noticeos RENAME TO noticeos_empty;
CREATE DATABASE noticeos OWNER noticeos_owner TEMPLATE template0;
REVOKE CONNECT ON DATABASE noticeos FROM PUBLIC;
GRANT CONNECT ON DATABASE noticeos TO noticeos_app, noticeos_maint;
SQL
  mv "$files" "$files.empty"
  cp -p "$secrets" "$secrets.empty"
  echo 'Loading the database.'
  docker exec -i -u postgres "$postgres" pg_restore --host=/var/run/postgresql --username=postgres --no-password \
    --dbname=noticeos --exit-on-error < "$dump" || fail 'The database did not load. Run undo.'
  sql noticeos -c ANALYZE
  restored=$(newest_migration noticeos)
  [ "$restored" = "$expected" ] || fail "The backup has database version $restored and this app needs $expected. Run undo, then use the same app version on both machines."
  end_open_runs "$taken" "$job_names" || fail 'The job history did not load. Run undo.'

  echo 'Loading the report files.'
  unpacked="$files.unpacked"
  rm -rf "$unpacked"; mkdir "$unpacked"
  if [ "$archive_sha" != - ]; then tar -xzf "$archive" -C "$unpacked"; else copy_listed_files "$unpacked"; fi
  if [ "$list_sha" != - ]; then has_listed_files "$unpacked" || fail 'Some report files are missing or changed. Run undo.'; fi
  mv "$unpacked/report-files" "$files"; rmdir "$unpacked"
  [ "$(find "$files" -type f | wc -l | tr -d ' ')" = "$file_count" ] || fail 'Some report files are missing. Run undo.'

  # The saved connections open only with the original key. This installation
  # keeps its own database login and operator token.
  { printf '['; cat "$secrets"; printf ','; cat "$keys"; printf ']'; } | json 'const [own, { DATABASE_URL, OPERATOR_TOKEN, ...moved }] = JSON.parse(require("fs").readFileSync(0)); process.stdout.write(JSON.stringify({ ...own, ...moved }, null, 2) + "\n")' > "$secrets.next"
  mv "$secrets.next" "$secrets"
  if [ -f "$set_folder/recovery/resource-names.json" ]; then cp "$set_folder/recovery/resource-names.json" "$names"; fi
  echo "Loaded. Database version $restored, $file_count report files. The app is stopped. Continue with the next step in owner-move.md."
}

case "$action" in
  load) [ "$#" -eq 3 ] || usage; load "$3" ;;
  undo) [ "$#" -eq 2 ] || usage; undo ;;
  *) usage ;;
esac
