#!/usr/bin/env bash
set -euo pipefail

# Docker's local store can return Docker manifests even for BuildKit builds.
# Convert both inputs so Buildx can annotate the combined OCI index.
case "$1" in
  platform)
    options=()
    if [[ "$REPOSITORY" == 127.0.0.1:5000/* ]]; then
      options+=(--dest-tls-verify=false)
    fi
    skopeo copy --format oci "${options[@]}" "docker-daemon:$2" "docker://$REPOSITORY:$COMMIT-$3"
    ;;
  index)
    metadata=$(mktemp)
    trap 'rm -f "$metadata"' EXIT
    docker buildx imagetools create --tag "$REPOSITORY:$COMMIT" --tag "$REPOSITORY:main" \
      --metadata-file "$metadata" --annotation "index:org.opencontainers.image.revision=$COMMIT" \
      "$REPOSITORY:$COMMIT-amd64" "$REPOSITORY:$COMMIT-arm64"
    digest=$(jq -er '."containerimage.descriptor" | select(.mediaType == "application/vnd.oci.image.index.v1+json")
      | .digest | select(test("^sha256:[0-9a-f]{64}$"))' "$metadata")
    echo "digest=$digest" >> "$GITHUB_OUTPUT"
    ;;
  *) exit 2 ;;
esac
