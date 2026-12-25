#!/bin/sh
# Deletes the Docker images that no container uses, running or stopped. The
# newest unused image of each compose service stays, so each project's release
# before the current one can still be started again. An image no earlier run saw
# in use counts under its repository name. Build cache older than a week goes
# too. Containers, volumes and networks are never touched.
#
#   sh prune-images.sh              delete, and print what went
#   sh prune-images.sh --dry-run    print what would go
#   sh prune-images.sh --install    run this file every day at 04:17
#   sh prune-images.sh --uninstall  stop the daily run
set -eu
export LC_ALL=C

MARK='# notice-prune-images'
usage() { echo 'Usage: prune-images.sh [--dry-run | --install | --uninstall]' >&2; exit 2; }
short() { printf '%.19s' "$1"; }
# Replaces the account's crontab with its other lines plus any given here. The
# old lines are read in full first, so the read never races the write.
schedule() {
  others=$(crontab -l 2>/dev/null | grep -vF "$MARK" || true)
  { [ -z "$others" ] || printf '%s\n' "$others"; [ "$#" -eq 0 ] || printf '%s\n' "$1"; } | crontab -
}

dry=0
case "${1:-}" in
  --install|--uninstall)
    [ "$#" -eq 1 ] || usage
    if [ "$1" = --uninstall ]; then schedule; echo 'The daily run is off.'; exit 0; fi
    here=$(cd "$(dirname "$0")" && pwd)/$(basename "$0")
    [ -f "$here" ] || { echo 'Save the script to a file, then install it from there.' >&2; exit 2; }
    # cron reads % as a line break.
    case "$here" in *[\'%]*) echo "Move the script to a path without ' or %." >&2; exit 2;; esac
    schedule "17 4 * * * sh '$here' >> '${here%.sh}.log' 2>&1 $MARK"
    echo "Runs every day at 04:17 and writes to ${here%.sh}.log"
    exit 0 ;;
  --dry-run) [ "$#" -eq 1 ] || usage; dry=1 ;;
  '') ;;
  *) usage ;;
esac

docker info --format '{{.ServerVersion}}' >/dev/null 2>&1 \
  || { echo 'Docker is not reachable from this account.' >&2; exit 1; }
echo "$(date -u '+%Y-%m-%dT%H:%M:%SZ') image cleanup$([ "$dry" = 0 ] || echo ' (dry run)')"

containers=$(docker ps -aq --no-trunc)
used=''
# Container IDs are hex, so word splitting is safe.
# shellcheck disable=SC2086
if [ -n "$containers" ]; then used=$(docker inspect --format '{{.Image}} {{index .Config.Labels "com.docker.compose.project"}}/{{index .Config.Labels "com.docker.compose.service"}}' $containers); fi

# One line per image, newest first: when it was made, its ID and repository.
images=$(docker image ls -a --no-trunc --format '{{.ID}} {{.Repository}}' | awk '!seen[$1]++' |
  while read -r id repo; do
    created=$(docker image inspect --format '{{.Created}}' "$id" 2>/dev/null) && printf '%s %s %s\n' "$created" "$id" "$repo"
  done | sort -r)

# Docker does not say where an unused image ran, and every image loaded without
# a tag has the same repository name, <none>. So each run adds the images in use
# to a list beside the script: "image project/service", one per line.
list=''
if [ -f "$0" ]; then list=${0%.sh}.services; fi
services=$({ printf '%s\n' "$images" | awk 'NF { print "image", $2 }'; printf '%s\n' "$used"; [ ! -f "$list" ] || cat "$list"; } |
  awk '$1 == "image" { here[$2] = 1; next } NF == 2 && $2 != "/" && here[$1] && !seen[$0]++')
if [ "$dry" = 0 ] && [ -n "$list" ]; then printf '%s\n' "$services" > "$list.new" && mv "$list.new" "$list"; fi

kept=' '
while read -r created id repo; do
  [ -n "${id:-}" ] || continue
  if printf '%s\n' "$used" | cut -d' ' -f1 | grep -qxF "$id"; then continue; fi
  names=$(printf '%s\n' "$services" | awk -v id="$id" '$1 == id { print $2 }')
  [ -n "$names" ] || names=$repo
  what="$(short "$id") ($(printf '%s' "$names" | tr '\n' ' '), made ${created%%T*})"
  back=0
  for name in $names; do
    case "$kept" in *" $name "*) ;; *) kept="$kept$name "; back=1 ;; esac
  done
  if [ "$back" = 1 ]; then echo "  kept $what as the way back"; continue; fi
  if [ "$dry" = 1 ]; then echo "  would remove $what"
  elif docker image rm "$id" >/dev/null 2>&1; then echo "  removed $what"
  else echo "  could not remove $what"; fi
done <<EOF
$images
EOF

if [ "$dry" = 0 ]; then docker builder prune --force --filter until=168h >/dev/null 2>&1 || true; fi
root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)
[ -n "$root" ] && [ -d "$root" ] || root=/
echo "  free where Docker keeps images: $(df -Pk "$root" | awk 'NR == 2 { printf "%.1f GB", $4 * 1024 / 1e9 }')"
