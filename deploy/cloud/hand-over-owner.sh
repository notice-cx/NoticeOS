#!/bin/sh
# Hands a workspace to a new address when its only owner lost their mailbox, and
# the server's owner decided it in a video call. lost-mailbox.md explains the steps.
#
#   sh hand-over-owner.sh check  <installation folder> <workspace id>
#   sh hand-over-owner.sh start  <installation folder> <workspace id>
#   sh hand-over-owner.sh stop   <installation folder> <workspace id>
#   sh hand-over-owner.sh finish <installation folder> <workspace id>
#
# check changes nothing and writes to nobody. start tells the old address and all
# members. finish works 2 days later at the earliest. stop ends it at an objection.
set -eu
umask 077

fail() { echo "$1" >&2; exit 1; }
usage() { sed -n '5,8p' "$0" | sed 's/^# *//' >&2; exit 2; }
setting() { sed -n "s/^$1=\"\{0,1\}\([^\"]*\)\"\{0,1\}\$/\1/p" "$folder/installation.env" | tail -n 1; }

[ "$#" -eq 3 ] || usage
action=$1
folder=$(cd "$2" && pwd -P)
workspace=$3
case "$action" in
  check|stop) network=none ;;
  # Only these two send mail.
  start|finish) network=bridge ;;
  *) usage ;;
esac

[ -f "$folder/installation.env" ] || fail 'The first folder is not an installation.'
[ "$(id -u)" = "$(setting NOTICEOS_APP_UID)" ] || fail 'Run this from the account that owns the installation.'
project=$(setting COMPOSE_PROJECT_NAME)
image=$(setting NOTICEOS_APP_IMAGE)
port=$(setting NOTICEOS_TOWER_PORT)
socket="${project}_pg-backup-socket"
docker volume inspect "$socket" >/dev/null 2>&1 || fail 'This installation has no backup worker, so this command cannot reach its database.'
[ -z "$(docker ps --all --quiet --filter "name=^/$project-restore\$")" ] || fail 'A restore is running on this server. Wait until it has finished.'

installation="$folder/state/installation"
[ -f "$installation/customer-runtime.json" ] || fail 'This installation has no customer workspaces.'
# An installation without a mail service keeps its messages in this folder.
mailbox="$folder/state/.local/compose-customer/customer/mail"
[ -d "$mailbox" ] || mailbox=

# The app's image has the tool and the Postgres client. It reaches the database
# through its socket, and reads how the app sends mail.
exec docker run --rm --init --interactive --network "$network" --user "$(id -u):$(id -g)" --env HOME=/tmp \
  -v "$socket:/live:ro" -v "$installation:/installation:ro" ${mailbox:+-v "$mailbox:/mail"} \
  --entrypoint node "$image" --disable-warning=ExperimentalWarning scripts/owner-handover.mjs \
  "$action" "$workspace" --live /live --settings /installation/customer-runtime.json \
  ${port:+--address "http://127.0.0.1:$port"} ${mailbox:+--mailbox /mail}
