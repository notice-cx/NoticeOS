#!/bin/sh
# Run from a new, private release directory containing only the reviewed
# compose.yaml and install.sh. Never adopt an existing Compose project.
set -eu
umask 077
project=${1:?Supply a new project name}
origin=${2:?Supply a public HTTPS origin}
port=${3:?Supply a loopback port}
image=${4:?Supply a local image ID}
case "$project" in ''|*[!a-z0-9-]*|-*) exit 1;; esac
case "$origin" in https://*.*) ;; *) exit 1;; esac
case "${origin#https://}" in *[!a-z0-9.-]*|.*|*.|*..*) exit 1;; esac
case "$port" in ''|*[!0-9]*) exit 1;; esac
[ "$port" -ge 1024 ] && [ "$port" -le 65535 ] || exit 1
case "$image" in sha256:*) ;; *) exit 1;; esac
# Use the same Docker context for collision checks and startup.
engine() {
  env -i PATH="$PATH" HOME="$HOME" docker "$@"
}
actual=$(engine image inspect --format '{{.Id}}' "$image")
[ "$image" = "$actual" ]
containers=$(engine ps -aq --filter "label=com.docker.compose.project=$project")
volumes=$(engine volume ls -q --filter "name=^${project}_")
networks=$(engine network ls -q --filter "name=^${project}_")
if [ -n "$containers$volumes$networks" ]; then
  echo "Choose a fresh project. No existing volumes can be reused." >&2
  exit 1
fi
set -C
printf 'COMPOSE_PROJECT_NAME=%s\nNOTICE_PREVIEW_ORIGIN=%s\nNOTICE_PREVIEW_PORT=%s\nNOTICE_PREVIEW_IMAGE=%s\n' \
  "$project" "$origin" "$port" "$image" > .env
compose() {
  engine compose --env-file .env -p "$project" -f compose.yaml "$@"
}
compose --profile install config --quiet
compose run --rm --no-deps prepare
compose up --wait --wait-timeout 120 postgres
compose run --rm --no-deps initialize
compose up -d --wait --wait-timeout 120 app
