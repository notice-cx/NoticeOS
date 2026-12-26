#!/bin/sh
# Prints the sizes, versions and counts needed to plan moving a packaged
# installation to a server. It only reads. It prints no credentials, site names,
# tasks or report data.
#
#   sh inventory.sh installation <installation folder>   on the machine to move
#   sh inventory.sh server                               on the server
#   sh inventory.sh tables <installation folder>         one line per table, to
#                                                        compare two databases
#
# Each also runs from standard input: sh -s -- server < inventory.sh
set -u
export LC_ALL=C

# The first path segments the app keeps (scripts/identity-protocol.mts).
RESERVED='api system demo agent-access sign-in auth oauth cdn-cgi brand fonts assets'
PROBLEMS=0

section() { printf '\n%s\n' "$1"; }
row() { printf '  %-44s %s\n' "$1" "${2:-unknown}"; }
problem() { PROBLEMS=$((PROBLEMS + 1)); printf '  NOT READ: %s\n' "$1"; }
usage() { echo 'Usage: inventory.sh installation <folder> | server | tables <folder>' >&2; exit 2; }
# Bytes, followed by the same size in MB.
bytes() { printf '%s\n' "${1:-}" | awk '/^[0-9]+$/ { printf "%s (%.1f MB)", $1, $1 / 1000000; next } { printf "unknown" }'; }
folder_bytes() { du -sk "$1" 2>/dev/null | awk 'END { if (NR) printf "%.0f", $1 * 1024 }'; }
file_bytes() { if [ -f "$1" ]; then wc -c < "$1" | tr -d ' '; fi; }
free_bytes() { df -Pk "$1" 2>/dev/null | awk 'NR == 2 { printf "%.0f", $4 * 1024 }'; }
yes_no() { if "$@"; then echo yes; else echo no; fi; }

address_verdict() {
  case "$1" in ''|-*|*[!a-z0-9-]*) echo 'not usable: needs a-z, 0-9 and hyphens, starting with a letter or number'; return;; esac
  if [ "${#1}" -gt 63 ]; then echo 'not usable: longer than 63 characters'; return; fi
  for name in $RESERVED; do
    if [ "$1" = "$name" ]; then echo 'not usable: the app keeps this address for itself'; return; fi
  done
  echo 'usable as a permanent address'
}

docker_versions() {
  row 'Docker' "$(docker version --format '{{.Server.Version}}' 2>/dev/null)"
  row 'Docker Compose' "$(docker compose version --short 2>/dev/null || echo 'not installed')"
  row 'Docker storage driver' "$(docker info --format '{{.Driver}}' 2>/dev/null)"
  row 'Docker processors and memory' "$(docker info --format '{{.NCPU}} processors, {{.MemTotal}} bytes, {{.Architecture}}' 2>/dev/null)"
}

# Every query runs in a transaction that Postgres itself keeps read-only.
query() {
  docker exec -u postgres -e PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=300s -c timezone=UTC' \
    "$POSTGRES" psql -X -A -t -q -v ON_ERROR_STOP=1 -F ' ' -d noticeos -c "$1" 2>/dev/null
}
query_row() {
  if value=$(query "$2"); then row "$1" "${value:-none}"; else problem "$1"; fi
}
query_list() {
  if value=$(query "$2"); then
    row "$1" "$(printf '%s\n' "$value" | awk 'NF { printf "%s%s", separator, $0; separator = ", " } END { if (!separator) printf "none" }')"
  else problem "$1"; fi
}

backup_sets() {
  sets="$1/state/.local/backups"
  count=0; complete=0; newest=''; newest_complete=''
  for set in "$sets"/[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*; do
    # <date>, or <date>-<HHMMSS> for a later set of the same day, oldest first.
    case ${set##*/} in ??????????|??????????-[0-9][0-9][0-9][0-9][0-9][0-9]) ;; *) continue ;; esac
    [ -d "$set" ] || continue
    count=$((count + 1)); newest=$set
    if grep -q '"complete": *true' "$set/backup.json" 2>/dev/null; then complete=$((complete + 1)); newest_complete=$set; fi
  done
  row 'Dated backups kept' "$count, $complete of them complete"
  row 'Size of all backups kept' "$(bytes "$(folder_bytes "$sets")")"
  row 'Newest backup' "${newest##*/}"
  row 'Newest complete backup' "${newest_complete##*/}"
  if [ -n "$newest_complete" ]; then
    row '  started' "$(sed -n 's/.*"startedAt": *"\([^"]*\)".*/\1/p' "$newest_complete/backup.json" | head -n 1)"
    row '  total size (S)' "$(bytes "$(folder_bytes "$newest_complete")")"
    row '  database copy (P)' "$(bytes "$(file_bytes "$newest_complete/noticeos-database.dump")")"
    if [ -d "$newest_complete/report-files" ]; then reports=$(folder_bytes "$newest_complete/report-files")
    else reports=$(file_bytes "$newest_complete/report-files.tar.gz"); fi
    row '  report files copy (R)' "$(bytes "$reports")"
    row '  report files counted' "$(sed -n 's/.*"files": *\([0-9]*\).*/\1/p' "$newest_complete/backup.json" | head -n 1)"
    row '  saved keys included (recovery folder)' "$(yes_no test -f "$newest_complete/recovery/bootstrap.json")"
  fi
  report="$1/state/.local/backup-report.json"
  if [ -f "$report" ]; then
    row 'Last run finished' "$(sed -n 's/^  "finishedAt": *"\([^"]*\)".*/\1/p' "$report")"
    row 'Last run succeeded' "$(sed -n 's/^  "ok": *\([a-z]*\).*/\1/p' "$report")"
    # Stage names and their outcome; the errors can hold private paths.
    row 'Last run by part' "$(awk '/^    "[A-Za-z0-9]+": \{/ { split($0, part, "\""); name = part[2] }
      /^      "status":/ { split($0, part, "\""); printf "%s%s %s", separator, name, part[4]; separator = ", " }' "$report")"
    # The report has this part only when there are such folders. Their names stay out.
    left() { sed -n "/^  \"offsiteLeftovers\"/,/^  }/s/^    \"$1\": \"\{0,1\}\([0-9-]*\).*/\1/p" "$report"; }
    oldest=$(left oldest)
    if [ -n "$(left folders)" ]; then
      row 'Offsite folders that no cleanup removes' "$(left folders), $(left unreadable) of them not readable, oldest known date ${oldest:-none}"
    fi
  else row 'Last run' 'no record'; fi
  profile="$1/backup/profile"
  if [ -f "$profile/host-backup.json" ]; then
    row 'Backups kept (own setting)' "$(tr -d '\n ' < "$profile/host-backup.json" | sed -n 's/.*"retention":{\([^}]*\)}.*/\1/p' | tr -d '"')"
  else row 'Backups kept (default)' "$(sed -n 's/.*"retentionDays": *\([0-9]*\).*/\1 days/p' "$profile/profile.json" 2>/dev/null)"; fi
}

# Finds the installation's containers from its own settings.
select_installation() {
  folder=${1%/}
  if [ ! -f "$folder/installation.env" ]; then echo "No installation.env in that folder." >&2; exit 2; fi
  setting() { sed -n "s/^$1=\"\{0,1\}\([^\"]*\)\"\{0,1\}\$/\1/p" "$folder/installation.env" | tail -n 1; }
  project=$(setting COMPOSE_PROJECT_NAME)
  host=$(sed -n 's/.*"dockerHost": *"\([^"]*\)".*/\1/p' "$folder/stack.json" 2>/dev/null)
  if [ -n "$host" ]; then export DOCKER_HOST="$host"; fi
  container() { docker ps -a --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$1" --format '{{.Names}}' 2>/dev/null | head -n 1; }
  POSTGRES=$(container postgres); app=$(container noticeos)
}

# The checksum adds up one hash per row, so row order does not matter.
tables() {
  select_installation "$1"
  list=$(query "SELECT n.nspname || '.' || quote_ident(c.relname) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'r' AND n.nspname LIKE 'noticeos%' ORDER BY 1") \
    || { echo 'The database could not be read.' >&2; exit 1; }
  for table in $list; do
    query "SELECT '$table', count(*), coalesce(sum(hashtextextended(t::text, 0)), 0) FROM $table t" || { echo "$table could not be read." >&2; exit 1; }
  done
}

installation() {
  select_installation "$1"

  section 'Machine'
  row 'System' "$(uname -s) $(uname -r) $(uname -m)"
  row 'Free disk at the installation' "$(bytes "$(free_bytes "$folder")")"
  docker_versions

  section 'App'
  row 'Compose project' "$project"
  row 'App container' "$(docker inspect --format '{{.State.Status}}{{if .State.Health}}, {{.State.Health.Status}}{{end}}' "$app" 2>/dev/null)"
  row 'App version (source commit)' "$(docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$app" 2>/dev/null)"
  row 'App database version label' "$(docker inspect --format '{{index .Config.Labels "cx.noticeos.schema"}}' "$app" 2>/dev/null)"
  row 'App image processor' "$(docker image inspect --format '{{.Architecture}}, {{.Size}} bytes' "$(docker inspect --format '{{.Image}}' "$app" 2>/dev/null)" 2>/dev/null)"
  row 'App memory now' "$(docker stats --no-stream --format '{{.MemUsage}}' "$app" 2>/dev/null)"
  row 'Postgres memory now' "$(docker stats --no-stream --format '{{.MemUsage}}' "$POSTGRES" 2>/dev/null)"
  row 'Sign-in for customers already on' "$(yes_no test -f "$folder/state/installation/customer-runtime.enabled")"
  row 'Allowed web addresses set' "$(yes_no test -n "$(setting TOWER_ALLOWED_HOSTS)")"

  section 'Database'
  if [ -z "$POSTGRES" ] || ! query 'SELECT 1' >/dev/null; then
    problem 'the database (is the installation running?)'
  else
    query_row 'Postgres version' "SELECT current_setting('server_version')"
    query_row 'Database size in bytes (D)' "SELECT pg_database_size('noticeos')"
    query_row 'Postgres log size and limit' "SELECT (SELECT sum(size) FROM pg_ls_waldir()) || ' bytes, limit ' || current_setting('max_wal_size')"
    query_row 'Migrations applied, newest' "SELECT count(*), max(version) FROM noticeos_migrations.applied"
    query_row 'Migration 40 (permanent address) applied' "SELECT CASE WHEN count(*) > 0 THEN 'yes' ELSE 'no' END FROM noticeos_migrations.applied WHERE version = 40"
    query_row 'Largest tables' "SELECT string_agg(name || ' ' || size, ', ') FROM (SELECT relname AS name, pg_size_pretty(pg_total_relation_size(c.oid)) AS size FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'r' AND n.nspname LIKE 'noticeos%' ORDER BY pg_total_relation_size(c.oid) DESC LIMIT 5) t"

    section 'Workspace'
    query_list 'Workspaces by status' "SELECT status, count(*) FROM noticeos.workspaces GROUP BY status ORDER BY status"
    if slugs=$(query "SELECT slug FROM noticeos.workspaces ORDER BY created_at"); then
      for slug in $slugs; do row "Saved address: $slug" "$(address_verdict "$slug")"; done
    else problem 'Saved address'; fi
    query_row 'People who can already sign in' "SELECT count(*) FROM noticeos_identity.auth_member"
    query_row 'Owner sign-in setups started, finished' "SELECT count(*), count(activated_at) FROM noticeos_identity.platform_enrollment"
    query_list 'Sites by status' "SELECT status, count(*) FROM noticeos.assets WHERE NOT is_os GROUP BY status ORDER BY status"
    query_list 'Connections saved' "SELECT provider || CASE WHEN count(*) > 1 THEN ' ' || count(*) ELSE '' END FROM noticeos.integration_connections GROUP BY provider ORDER BY provider"
    query_row 'Ntasks connected, with a backup credential' "SELECT CASE WHEN bool_or(field_names ? 'NTASKS_TOKEN') THEN 'yes' ELSE 'no' END, CASE WHEN bool_or(field_names ? 'NTASKS_BACKUP_TOKEN') THEN 'yes' ELSE 'no' END FROM noticeos.connection_secrets"
    query_row 'Task projects linked to a site' "SELECT coalesce((SELECT count(*) FROM noticeos.config_documents d, jsonb_array_elements(CASE jsonb_typeof(d.body::jsonb->'spokes') WHEN 'array' THEN d.body::jsonb->'spokes' ELSE '[]' END) WHERE d.document_key = 'beads'), 0)"
    query_list 'Sources by state, over all sites' "SELECT source.value->>'status', count(*) FROM noticeos.config_documents d, jsonb_each(d.body::jsonb->'assets') site, jsonb_each(site.value) source WHERE d.document_key = 'integrations' GROUP BY 1 ORDER BY 1"
    query_list 'Sources that are on, with sites' "SELECT source.key, count(*) FROM noticeos.config_documents d, jsonb_each(d.body::jsonb->'assets') site, jsonb_each(site.value) source WHERE d.document_key = 'integrations' AND source.value->>'status' IN ('live', 'degraded') GROUP BY 1 ORDER BY 1"
    # Collectors also read sites that are not marked live, so this comes from the
    # reports they saved. Two kinds of saved report do not show a collection:
    # 'metrics-collection' records an attempt even when it failed, and a person
    # uploads the 'operator-export' ones.
    query_list 'Collected in the last 8 days, with sites' "SELECT integration, count(*) FILTER (WHERE collected) || CASE WHEN bool_and(collected) THEN '' ELSE ' (' || count(*) FILTER (WHERE NOT collected) || ' failed)' END FROM (SELECT integration, bool_or(status <> 'error') AS collected FROM noticeos.archive_runs WHERE finished_at > now() - interval '8 days' AND report <> 'metrics-collection' AND credential_ref <> 'operator-export' GROUP BY workspace_id, asset_id, integration) site GROUP BY integration ORDER BY integration"
    echo '    Failed: sites where every report failed. Sources that save no report files,'
    echo '    such as Mediavine and Stripe, are not in this line.'

    section 'Report files'
    query_row 'Files and bytes recorded (A)' "SELECT count(*), coalesce(sum(object_bytes), 0) FROM noticeos.archive_objects"
    query_row 'To prepare: files and bytes' "SELECT count(*), coalesce(sum(object_bytes), 0) FROM noticeos.archive_objects WHERE object_key LIKE 'raw/%' OR object_key LIKE 'signals/%'"
    query_row 'Space their copies need in bytes (L)' "SELECT coalesce(sum(object_bytes + 8192), 0) FROM noticeos.archive_objects WHERE object_key LIKE 'raw/%' OR object_key LIKE 'signals/%'"
    query_row 'Files stored under an unknown name' "SELECT count(*) FROM noticeos.archive_objects WHERE object_key NOT LIKE 'raw/%' AND object_key NOT LIKE 'signals/%' AND object_key NOT LIKE 'workspaces/' || workspace_id || '/raw/%'"
    query_row 'Files added in the last 30 days, bytes' "SELECT count(*), coalesce(sum(object_bytes), 0) FROM noticeos.archive_objects WHERE first_stored_at > now() - interval '30 days'"
  fi

  section 'Folders'
  row 'Report files on disk' "$(bytes "$(folder_bytes "$folder/state/.wrangler/state/v3/r2")")"
  row 'Other stored state' "$(bytes "$(folder_bytes "$folder/state/.wrangler/state/v3/d1")")"
  row 'Browser build cache (rebuilt, not moved)' "$(bytes "$(folder_bytes "$folder/state/.local/vite-cache")")"
  row 'Whole state folder' "$(bytes "$(folder_bytes "$folder/state")")"
  row 'Folders that sites report from' "$(find "$folder/spokes" -mindepth 1 -maxdepth 1 2>/dev/null | wc -l | tr -d ' ')"

  section 'Backups'
  backup_sets "$folder"
}

server() {
  section 'Machine'
  row 'System' "$(uname -s) $(uname -r) $(uname -m)"
  row 'Processors, load' "$(nproc 2>/dev/null), $(cut -d ' ' -f 1-3 /proc/loadavg 2>/dev/null)"
  awk '/^(MemTotal|MemAvailable|SwapTotal|SwapFree):/ { sub(":", "", $1); printf "  %-44s %.0f (%.1f MB)\n", $1 " in bytes", $2 * 1024, $2 * 1024 / 1000000 }' /proc/meminfo 2>/dev/null || problem 'memory'
  row 'This account' "number $(id -u), can use Docker: $(yes_no docker info --format ok 2>/dev/null | tail -n 1)"

  section 'Disk'
  root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null)
  for place in / "$HOME" "${root:-/var/lib/docker}"; do
    [ -d "$place" ] || [ "$place" = "$root" ] || continue
    label=$place; [ "$place" = "$HOME" ] && label='home folder'
    row "$label: size, used, free bytes" "$(df -Pk "$place" 2>/dev/null | awk 'NR == 2 { printf "%.0f, %.0f, %.0f", $2 * 1024, $3 * 1024, $4 * 1024 }')"
    row "$label: file slots, free" "$(df -Pi "$place" 2>/dev/null | awk 'NR == 2 { print $2 ", " $4 }')"
  done

  section 'Docker'
  docker_versions
  if ! docker info >/dev/null 2>&1; then problem 'Docker (run this from the account that runs the app)'; return; fi
  docker system df 2>/dev/null | sed 's/^/  /'

  section 'Images'
  docker system df -v --format '{{range .Images}}{{printf "%s:%s %.19s" .Repository .Tag .ID}}, {{.Size}}, of it not shared {{.UniqueSize}}, containers {{.Containers}}{{println}}{{end}}' 2>/dev/null | sed '/^$/d; s/^/  /'

  section 'Volumes'
  docker system df -v --format '{{range .Volumes}}{{.Name}}, {{.Size}}, containers {{.Links}}{{println}}{{end}}' 2>/dev/null | sed '/^$/d; s/^/  /'

  section 'Containers'
  # `index` reads a part that a container may lack, such as a health check:
  # once Docker reads a template from the raw answer, naming one is an error.
  for name in $(docker ps -a --format '{{.Names}}'); do
    if entry=$(docker inspect --format '{{.Name}}, {{.State.Status}}{{with index .State "Health"}} ({{.Status}}){{end}}, restarts {{.RestartCount}}, stopped by low memory {{.State.OOMKilled}}, memory limit {{.HostConfig.Memory}}
  image {{printf "%.40s" .Config.Image}}, version {{with index .Config "Labels"}}{{with index . "org.opencontainers.image.revision"}}{{.}}{{else}}not labelled{{end}}{{else}}not labelled{{end}}
  ports {{range $port, $hosts := index .HostConfig "PortBindings"}}{{range $hosts}}{{.HostIp}}:{{.HostPort}} {{end}}{{else}}none{{end}}' "$name" 2>/dev/null); then
      printf '%s\n' "$entry" | sed 's#^/##; s/^/  /'
    else problem "container $name"; fi
  done
  docker stats --no-stream --format '{{.Name}} memory {{.MemUsage}}, processor {{.CPUPerc}}' 2>/dev/null | sed 's/^/  /'
  section 'Ports already in use on this machine'
  { ss -Hltn 2>/dev/null || netstat -ltn 2>/dev/null; } | awk '{ print $4 }' | grep -E ':[0-9]+$' | sort -u | tr '\n' ' ' | sed 's/^/  /'
  echo
}

case "${1:-}" in
  installation) [ "$#" -eq 2 ] || usage; installation "$2" ;;
  server) [ "$#" -eq 1 ] || usage; server ;;
  tables) [ "$#" -eq 2 ] || usage; tables "$2"; exit 0 ;;
  *) usage ;;
esac
printf '\nNothing was changed. Values that could not be read: %s\n' "$PROBLEMS"
