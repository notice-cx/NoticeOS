#!/usr/bin/env bash
set -euo pipefail

# Exercise the runner's actual Docker, Skopeo and Buildx versions with two
# tiny images. Neither architecture needs emulation or a registry account.
export REPOSITORY=127.0.0.1:5000/fixture
export COMMIT="$GITHUB_SHA"
registry=$(docker run --detach --rm --publish 127.0.0.1:5000:5000 registry:2.8.3)
trap 'docker stop "$registry"' EXIT
curl --fail --silent --show-error --retry 5 --retry-connrefused --retry-all-errors http://127.0.0.1:5000/v2/
for arch in amd64 arm64; do
  image="fixture:$arch"
  # The app's image has a health check; the codebase report's has none.
  health='HEALTHCHECK --interval=10s --retries=3 CMD ["/fixture", "a b"]'
  [[ $arch == amd64 ]] || health=
  docker build --platform "linux/$arch" --tag "$image" --label "org.opencontainers.image.revision=$COMMIT" -f - .github <<EOF
FROM scratch
COPY workflows/ci.yml /fixture
$health
EOF
  bash scripts/ci-release-image.sh platform "$image" "$arch"
  published=$(skopeo inspect --config --raw --tls-verify=false "docker://$REPOSITORY:$COMMIT-$arch" | jq -c .config.Healthcheck)
  test "$published" = "$(docker image inspect --format '{{json .Config.Healthcheck}}' "$image")"
done

export GITHUB_OUTPUT="$RUNNER_TEMP/fixture-output"
bash scripts/ci-release-image.sh index
digest=$(sed -n 's/^digest=//p' "$GITHUB_OUTPUT")
for tag in "$COMMIT" main; do
  docker buildx imagetools inspect "$REPOSITORY:$tag" --raw | jq -e --arg commit "$COMMIT" '
    .annotations["org.opencontainers.image.revision"] == $commit and
    ([.manifests[].platform | .os + "/" + .architecture] | sort) == ["linux/amd64", "linux/arm64"]'
  test "$(docker buildx imagetools inspect "$REPOSITORY:$tag" --format '{{json .Manifest}}' | jq -er .digest)" = "$digest"
done
