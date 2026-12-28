#!/bin/sh
# Puts one customer's workspace back to a backup while the server keeps running
# for everyone else. restore-one-customer.md explains when and how to use it.
#
#   sh restore-workspace.sh check <installation folder> <workspace id> <backup folder> [options]
#   sh restore-workspace.sh apply <installation folder> <workspace id> <backup folder> [options]
#   sh restore-workspace.sh undo  <installation folder> <workspace id> [options]
#   sh restore-workspace.sh open  <installation folder> <workspace id>
#
# Options:
#   --connection <name>            also put back this connection, such as google
#   --bring-back-erased <product>  the customer asked for this product's erased history
#   --without-damaged-files        restore the rest when the backup's copy of a file is damaged or missing
#   --delete-since-open            undo a workspace that was opened again after apply
#
# check changes nothing. apply and undo leave the workspace closed; open opens it.
set -eu
umask 077

fail() { echo "$1" >&2; exit 1; }
usage() { sed -n '5,8p' "$0" | sed 's/^# *//' >&2; exit 2; }
setting() { sed -n "s/^$1=\"\{0,1\}\([^\"]*\)\"\{0,1\}\$/\1/p" "$folder/installation.env" | tail -n 1; }

[ "$#" -ge 3 ] || usage
action=$1
folder=$(cd "$2" && pwd -P)
workspace=$3
shift 3
case "$action" in
  check|apply) [ "$#" -ge 1 ] || usage; set_folder=$(cd "$1" && pwd -P); shift ;;
  undo) set_folder= ;;
  open) [ "$#" -eq 0 ] || usage; set_folder= ;;
  *) usage ;;
esac

[ -f "$folder/installation.env" ] || fail 'The first folder is not an installation.'
[ "$(id -u)" = "$(setting NOTICEOS_APP_UID)" ] || fail 'Run this from the account that owns the installation.'
project=$(setting COMPOSE_PROJECT_NAME)
image=$(setting NOTICEOS_APP_IMAGE)
socket="${project}_pg-backup-socket"
docker volume inspect "$socket" >/dev/null 2>&1 || fail 'This installation has no backup worker, so this command cannot reach its database.'

record="$folder/restored-workspaces"
mkdir -p "$record"
copy="$project-restore"
copy_socket="$project-restore-socket"

clean_up() {
  docker rm --force --volumes "$copy" >/dev/null 2>&1 || true
  docker volume rm "$copy_socket" >/dev/null 2>&1 || true
}

# The app's image has the tool, the Postgres client and SQLite. It reaches the
# two databases through their sockets and has no network.
tool() {
  docker run --rm --init --network none --user "$(id -u):$(id -g)" --env HOME=/tmp \
    -v "$socket:/live:ro" -v "$record:/work" -v "$folder/state/.wrangler/state/v3/r2:/files" \
    -v "$folder/state/workers/ingest/.dev.secrets.json:/secrets.json:ro" \
    ${set_folder:+-v "$copy_socket:/copy:ro" -v "$set_folder:/backup:ro"} \
    --entrypoint node "$image" --disable-warning=ExperimentalWarning scripts/workspace-restore.mjs \
    "$action" --workspace "$workspace" --live /live --work "/work/$workspace" --files /files --secrets /secrets.json \
    ${set_folder:+--copy /copy --set /backup} "$@"
}

if [ -n "$set_folder" ]; then
  for file in backup.json noticeos-database.dump; do
    [ -f "$set_folder/$file" ] || fail "The backup has no $file."
  done
  # The backup is read in a Postgres of its own, which is removed at the end.
  docker container inspect "$copy" >/dev/null 2>&1 && fail "A restore is running on this server. If none is, run this and try again: docker rm --force --volumes $copy"
  trap clean_up EXIT
  trap 'exit 1' HUP INT TERM
  docker volume create "$copy_socket" >/dev/null
  docker run --detach --name "$copy" --network none --memory 1g --shm-size 128m \
    --env POSTGRES_HOST_AUTH_METHOD=trust --env POSTGRES_INITDB_ARGS='--locale-provider=builtin --builtin-locale=C.UTF-8' \
    -v "$copy_socket:/var/run/postgresql" "$(docker inspect --format '{{.Image}}' "$project-postgres-1")" \
    postgres -c fsync=off -c synchronous_commit=off -c full_page_writes=off >/dev/null
  tries=0
  # Only the finished server answers on an address; the one that prepares it does not.
  until docker exec "$copy" pg_isready -q --host=127.0.0.1 2>/dev/null; do
    tries=$((tries + 1)); [ "$tries" -lt 60 ] || fail 'The separate Postgres did not start.'
    sleep 1
  done
fi
tool "$@"
