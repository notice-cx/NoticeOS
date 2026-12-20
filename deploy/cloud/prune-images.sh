#!/bin/sh
# Deletes the Docker images that no container uses, running or stopped. The
# newest unused image of each repository stays, so the release before the
# current one can still be started again. Build cache older than a week goes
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
if [ -n "$containers" ]; then used=$(docker inspect --format '{{.Image}}' $containers); fi

# One line per image, newest first: when it was made, its ID and repository.
images=$(docker image ls -a --no-trunc --format '{{.ID}} {{.Repository}}' | awk '!seen[$1]++' |
  while read -r id repo; do
    created=$(docker image inspect --format '{{.Created}}' "$id" 2>/dev/null) && printf '%s %s %s\n' "$created" "$id" "$repo"
  done | sort -r)

kept=' '
while read -r created id repo; do
  [ -n "${id:-}" ] || continue
  if printf '%s\n' "$used" | grep -qxF "$id"; then continue; fi
  what="$(short "$id") ($repo, made ${created%%T*})"
  case "$kept" in
    *" $repo "*) ;;
    *) kept="$kept$repo "; echo "  kept $what as the way back"; continue ;;
  esac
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
