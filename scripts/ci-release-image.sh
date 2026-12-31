#!/usr/bin/env bash
set -euo pipefail

# The file the OCI layout keeps a digest in, and a new one from stdin, which
# prints the digest and size that refer to it.
stored() { echo "$layout/blobs/${1/://}"; }
store() {
  local digest
  cat > "$layout/new"
  digest=sha256:$(sha256sum "$layout/new" | cut -d ' ' -f 1)
  jq -nc --arg digest "$digest" --argjson size "$(stat -c %s "$layout/new")" '{$digest, $size}'
  mv "$layout/new" "$(stored "$digest")"
}

# Docker's local store can return Docker manifests even for BuildKit builds.
# Convert both inputs so Buildx can annotate the combined OCI index.
case "$1" in
  platform)
    options=()
    if [[ "$REPOSITORY" == 127.0.0.1:* ]]; then
      options+=(--dest-tls-verify=false)
    fi
    layout=$(mktemp -d)
    trap 'rm -rf "$layout"' EXIT
    skopeo copy --format oci "docker-daemon:$2" "oci:$layout:image"
    # Skopeo's conversion drops the health check the updater waits for. Docker
    # reads one from an OCI image too, so put the image's own back.
    health=$(docker image inspect --format '{{json .Config.Healthcheck}}' "$2")
    if [[ "$health" != null ]]; then
      manifest=$(stored "$(jq -er '.manifests[0].digest' "$layout/index.json")")
      config=$(jq -c --argjson health "$health" '.config.Healthcheck = $health' \
        "$(stored "$(jq -er .config.digest "$manifest")")" | store)
      manifest=$(jq -c --argjson config "$config" '.config += $config' "$manifest" | store)
      index=$(jq -c --argjson manifest "$manifest" '.manifests[0] += $manifest' "$layout/index.json")
      echo "$index" > "$layout/index.json"
    fi
    skopeo copy "${options[@]}" "oci:$layout:image" "docker://$REPOSITORY:$COMMIT-$3"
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
  copy)
    docker buildx imagetools create --tag "$2:$COMMIT" "$REPOSITORY:$COMMIT"
    # Another commit can publish at the same time and move main between the read
    # and the write here. Read it again after each write, so that whichever run
    # writes last leaves the same image as main in both repositories.
    main_digest() { docker buildx imagetools inspect "$REPOSITORY:main" --format '{{json .Manifest}}' | jq -er .digest; }
    copied=
    main=$(main_digest)
    while [[ "$main" != "$copied" ]]; do
      docker buildx imagetools create --tag "$2:main" "$REPOSITORY@$main"
      copied=$main
      main=$(main_digest)
    done
    ;;
  *) exit 2 ;;
esac
