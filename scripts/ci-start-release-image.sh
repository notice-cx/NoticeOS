#!/usr/bin/env bash
set -euo pipefail

# Check a pushed app image as people get it: pulled from the registry, before
# the tags they pull name it. The installations below run it, each with generated
# credentials and its own Postgres, and must report every service healthy:
#
#   a new one, set up by the image's own launcher, as with Docker alone; a
#   scheduled job then starts pnpm inside the running app
#   an existing one, set up from the older image's own checkout, which then
#   pulls main and runs the update's --prepare and --apply
#   with an older image named, one that image's launcher set up, as with Docker
#   alone, which then updates and rolls back with its own command
#
# Everything made here is removed at the end. Run it from the checkout the
# image was built from; HEAD must be the image's commit.
#
#   bash scripts/ci-start-release-image.sh <image> [older image] [tower port]
image=$1
older=${2:-}
port=${3:-25173}
work=$(cd "$(mktemp -d)" && pwd -P)
project=noticeos-start-check-$(openssl rand -hex 6)
dir=$work/noticeos

finish() {
  local status=$? own container
  trap - EXIT
  set +e
  for own in "$project" "$project-update" "$project-launcher"; do
    if [[ $status -ne 0 ]]; then
      for container in $(docker ps --all --quiet --filter "label=com.docker.compose.project=$own"); do
        docker inspect --format '{{.Name}}: {{.State.Status}}, exit code {{.State.ExitCode}}, {{.RestartCount}} restarts' "$container"
        docker logs --tail 60 "$container" 2>&1
      done
    fi
    docker ps --all --quiet --filter "label=com.docker.compose.project=$own" | xargs -r docker rm --force --volumes >/dev/null
    docker volume ls --quiet --filter "name=^${own}_" | xargs -r docker volume rm >/dev/null
    docker network ls --quiet --filter "name=^${own}_" | xargs -r docker network rm >/dev/null
  done
  if [[ $status -ne 0 ]]; then
    tail -n 60 "$work/checkout/.local/stack-deploy/failed-app.log" 2>/dev/null
    echo "The image failed the start check; it must not be published." >&2
  fi
  # The backup worker writes its folders as root.
  docker run --rm --user 0:0 --network none --volume "$work:/work" --entrypoint rm "$image" -rf /work/noticeos /work/updated /work/launched
  docker image rm "$project:older" >/dev/null 2>&1
  rm -rf "$work"
  exit "$status"
}
trap finish EXIT

label() { docker image inspect --format "{{index .Config.Labels \"${2:-org.opencontainers.image.revision}\"}}" "$1"; }

docker pull --quiet "$image"
id=$(docker image inspect --format '{{.Id}}' "$image")
commit=$(label "$image")
if [[ "$(docker image inspect --format '{{json .Config.Healthcheck}}' "$image")" == null ]]; then
  echo "The pulled image has no health check, so Docker cannot say whether the app works." >&2
  exit 1
fi
# The app runs as whoever runs this. Only another user than the image's own shows
# that an installation's user can read what the image holds.
if [[ $(id -u) == "$(docker run --rm --entrypoint id "$image" -u)" ]]; then
  echo "Run this as another user than the image's own." >&2
  exit 1
fi

docker run --rm "$image" launcher > "$work/launcher"
NOTICEOS_IMAGE=$image sh "$work/launcher" setup --dir "$dir" --project "$project" --tower-port "$port"
# A new app first catches up on the schedules it missed, and skips a request for
# a job it still has to catch up on.
tries=0
until "$dir/noticeos" run-job --id panel-refresh; do
  if (( ++tries == 12 )); then exit 1; fi
  sleep 5
done
echo "A new installation starts: every service is healthy and a scheduled job ran pnpm."

# Update from the older image when this one follows it and keeps the Postgres
# roles, which no update changes. Otherwise, or with none named, update from this
# version under another ID.
if [[ -n $older ]] && docker pull --quiet "$older" && from=$(label "$older") &&
  git merge-base --is-ancestor "$from" "$commit" && git diff --quiet "$from" "$commit" -- db/postgres/roles.sql; then
  echo "Updating an installation of ${from:0:12} to ${commit:0:12}."
else
  echo "Updating an installation of ${commit:0:12} to this build of it."
  from=$commit
  older=$project:older
  docker build --quiet --label cx.noticeos.check=older --tag "$older" - <<< "FROM $image"
fi
checkout=$work/checkout
git clone --quiet "$(git rev-parse --show-toplevel)" "$checkout"
git -C "$checkout" checkout --quiet -B main "$from"
node "$checkout/scripts/os-setup.mjs" --dir "$work/updated" --project "$project-update" --tower-port "$((port + 1))" \
  --image "$(docker image inspect --format '{{.Id}}' "$older")"

git -C "$checkout" checkout --quiet -B main "$commit"
prepare() { node "$checkout/scripts/stack-deploy.mjs" --prepare --image "$id"; }
# A version that carries a migration is updated to once it is applied.
if ! plan=$(prepare); then
  node "$checkout/scripts/os-migrate.mjs" --apply --confirm noticeos
  plan=$(prepare)
fi
node "$checkout/scripts/stack-deploy.mjs" --apply "$(sed -n "s/.*--apply '\(.*\)'$/\1/p" <<< "$plan")"
if [[ "$(docker inspect --format '{{.Image}} {{.State.Health.Status}}' "$project-update-noticeos-1")" != "$id healthy" ]]; then
  echo "The update finished, but the installation does not run the image." >&2
  exit 1
fi
echo "An existing installation updates to the image."

# A checkout is not how an installation with Docker alone updates: its own
# command does it, from the older image's launcher. Only a release names an older
# image; a pull request leaves this out.
[[ -n ${2:-} ]] || exit 0
launched=$work/launched
docker run --rm "$older" launcher > "$work/older-launcher"
NOTICEOS_IMAGE=$older sh "$work/older-launcher" setup --dir "$launched" --project "$project-launcher" --tower-port "$((port + 2))"
for command in "$launched/notice" "$launched/noticeos"; do
  if [[ -f $command ]]; then break; fi
done
database() { docker exec --user postgres "$project-launcher-postgres-1" psql -X -A -t -d noticeos -c "$1"; }
database 'CREATE TABLE public.update_check AS SELECT 42 AS kept'
# runs <image ID> <what was done>: the app is healthy on that image and the row is still there.
runs() {
  if [[ "$(docker inspect --format '{{.Image}} {{.State.Health.Status}}' "$project-launcher-noticeos-1")" != "$1 healthy" ]]; then
    echo "$2, but the installation does not run that image." >&2
    exit 1
  fi
  if [[ "$(database 'SELECT kept FROM public.update_check')" != 42 ]]; then
    echo "$2, but the installation lost its data." >&2
    exit 1
  fi
}
schema=cx.noticeos.schema
migrates=$([[ "$(label "$older" $schema)" == "$(label "$image" $schema)" ]] || echo yes)
if [[ -n $migrates ]]; then NOTICEOS_IMAGE=$image "$command" migrate --apply --confirm noticeos; fi
NOTICEOS_IMAGE=$image "$command" update --confirm update
runs "$id" "The installation updated with its own command"
# A rollback refuses to run older code on a changed database.
if [[ -n $migrates ]]; then
  echo "An installation updates to the image with its own command. This version changes the database, so there is no rollback to check."
  exit 0
fi
"$command" rollback --confirm rollback
runs "$(docker image inspect --format '{{.Id}}' "$older")" "The installation rolled back with its own command"
echo "An installation updates to the image with its own command, and rolls back."
