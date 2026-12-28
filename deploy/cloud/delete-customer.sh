#!/bin/sh
# Deletes one customer's workspace, or one person's account, while the server
# keeps running for everyone else. delete-a-customer.md explains the steps.
#
#   sh delete-customer.sh check  <installation folder> <workspace id>
#   sh delete-customer.sh delete <installation folder> <workspace id> [--without-google]
#   sh delete-customer.sh check  <installation folder> person
#   sh delete-customer.sh delete <installation folder> person [--without-google]
#
# check changes nothing. delete shows the same list first and asks for the
# workspace's name, or for the person's address again. It can be repeated.
set -eu
umask 077

fail() { echo "$1" >&2; exit 1; }
usage() { sed -n '5,8p' "$0" | sed 's/^# *//' >&2; exit 2; }
# What is below a folder that this account cannot open looks missing, and would
# stay without a word. So this stops for such a path, and not for a missing one.
reach() {
  above=${1%/*}
  while [ ! -d "$above" ]; do above=${above%/*}; done
  [ -x "$above" ] || fail "This account cannot open $above. Nothing was changed."
}
setting() { sed -n "s/^$1=\"\{0,1\}\([^\"]*\)\"\{0,1\}\$/\1/p" "$folder/installation.env" | tail -n 1; }

[ "$#" -ge 3 ] || usage
action=$1
folder=$(cd "$2" && pwd -P)
subject=$3
shift 3
case "$action $#" in
  # Only a deletion reaches the internet, to cancel the sign-ins at Google.
  'check 0') network=none ;;
  'delete 0') network=bridge ;;
  'delete 1') [ "$1" = --without-google ] || usage; network=none ;;
  *) usage ;;
esac

[ -f "$folder/installation.env" ] || fail 'The first folder is not an installation.'
[ "$(id -u)" = "$(setting NOTICEOS_APP_UID)" ] || fail 'Run this from the account that owns the installation.'
project=$(setting COMPOSE_PROJECT_NAME)
image=$(setting NOTICEOS_APP_IMAGE)
socket="${project}_pg-backup-socket"
docker volume inspect "$socket" >/dev/null 2>&1 || fail 'This installation has no backup worker, so this command cannot reach its database.'
[ -z "$(docker ps --all --quiet --filter "name=^/$project-restore\$")" ] || fail 'A restore is running on this server. Wait until it has finished.'

state="$folder/state"
stored="$state/.wrangler/state/v3"
cache="$stored/cache"
app="$state/.local/compose-customer"
reports="$app/customer/reports"
settings="$state/installation/customer-runtime.json"
reach "$settings"
if [ "$subject" != person ]; then reach "$cache"; reach "$reports"; fi
# A server that was just restored has no such folder before the app's first start.
if [ "$action" = delete ] && [ -f "$settings" ]; then mkdir -p "$app"; fi
# With this folder, a deletion also sees what the app saves in the meantime.
if [ "$action" = delete ] && [ "$subject" != person ]; then mkdir -p "$cache"; fi
[ -d "$app" ] || app=
[ -d "$cache" ] || cache=
[ -d "$reports" ] || reports=
[ -d "$folder/restored-workspaces" ] && restored="$folder/restored-workspaces" || restored=
[ -f "$settings" ] || settings=

# The app's image has the tool, the Postgres client and SQLite. It reaches the
# database through its socket. The app's state folder keeps the list of deleted
# workspaces, which the app reads at its next start. The cache folder is always
# named, also when there is none yet: the tool stops when a script leaves it out.
exec docker run --rm --init --interactive --network "$network" --user "$(id -u):$(id -g)" --env HOME=/tmp \
  -v "$socket:/live:ro" -v "$stored/r2:/files" -v "$state/workers/ingest/.dev.secrets.json:/secrets.json:ro" \
  ${cache:+-v "$cache:/cache"} ${app:+-v "$app:/app"} ${reports:+-v "$reports:/reports"} ${restored:+-v "$restored:/restored"} ${settings:+-v "$settings:/settings.json:ro"} \
  --entrypoint node "$image" --disable-warning=ExperimentalWarning scripts/customer-delete.mjs \
  "$action" "$subject" --live /live --files /files --cache /cache --secrets /secrets.json \
  ${app:+--deleted /app/deleted-workspaces.json} ${reports:+--reports /reports} ${restored:+--restored /restored} ${settings:+--settings /settings.json} "$@"
