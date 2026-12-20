#!/usr/bin/env bash
set -euo pipefail

# Start a built app image before it is published. The image's own launcher sets
# up a new installation with generated credentials and its own Postgres, as a
# person installing with Docker alone does, and setup returns only once every
# service passes its health check. A scheduled job then starts pnpm inside the
# running app. Everything made here is removed at the end.
#
#   bash scripts/ci-start-release-image.sh <image> [tower port]
image=$1
port=${2:-25173}
work=$(cd "$(mktemp -d)" && pwd -P)
project=noticeos-start-check-$(openssl rand -hex 6)
dir=$work/noticeos

finish() {
  local status=$?
  trap - EXIT
  set +e
  local containers
  containers=$(docker ps --all --quiet --filter "label=com.docker.compose.project=$project")
  if [[ $status -ne 0 ]]; then
    for container in $containers; do
      docker inspect --format '{{.Name}}: {{.State.Status}}, exit code {{.State.ExitCode}}, {{.RestartCount}} restarts' "$container"
      docker logs --tail 60 "$container" 2>&1
    done
    echo "The image did not start; it must not be published." >&2
  fi
  if [[ -n $containers ]]; then docker rm --force --volumes $containers >/dev/null; fi
  docker volume ls --quiet --filter "name=^${project}_" | xargs -r docker volume rm >/dev/null
  docker network ls --quiet --filter "name=^${project}_" | xargs -r docker network rm >/dev/null
  # The backup worker writes its folders as root.
  docker run --rm --user 0:0 --network none --volume "$work:/work" --entrypoint rm "$image" -rf /work/noticeos
  rm -rf "$work"
  exit "$status"
}
trap finish EXIT

# The app runs as whoever runs this, so that user must not be the image's own.
test "$(id -u)" != "$(docker run --rm --entrypoint id "$image" -u)"
docker run --rm "$image" launcher > "$work/launcher"
NOTICEOS_IMAGE=$image sh "$work/launcher" setup --dir "$dir" --project "$project" --tower-port "$port"
"$dir/noticeos" run-job --id panel-refresh
echo "The image starts: every service is healthy and a scheduled job ran pnpm."
