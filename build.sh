#!/usr/bin/env bash

set -Eeuo pipefail

readonly project_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly registry="ghcr.io/schreinereiwiest/ai-harness"
readonly image_source="https://github.com/SchreinereiWiest/AI-Harness"
readonly frontend_image="${registry}/frontend:latest"
readonly backend_image="${registry}/backend:latest"
readonly adapter_image="${registry}/node-adapter:latest"

cd "${project_root}"

build_only=false
adapter_only=false
for option in "$@"; do
  case "${option}" in
    --build-only) build_only=true ;;
    --node-adapter-only) adapter_only=true ;;
    *)
      printf 'Usage: %s [--build-only] [--node-adapter-only]\n' "$0" >&2
      exit 2
      ;;
  esac
done

if [[ "${adapter_only}" == false ]]; then
  docker buildx build \
    --load \
    --file apps/frontend/Dockerfile \
    --target production \
    --label "org.opencontainers.image.source=${image_source}" \
    --tag "${frontend_image}" \
    .

  docker buildx build \
    --load \
    --file apps/backend/Dockerfile \
    --target production \
    --label "org.opencontainers.image.source=${image_source}" \
    --tag "${backend_image}" \
    .
fi

revision="$(git rev-parse HEAD)"
if [[ -n "$(git status --porcelain --untracked-files=normal)" ]]; then
  revision+=";working-tree-modified"
fi
docker buildx build \
  --load \
  --platform linux/amd64 \
  --provenance=false \
  --file apps/node-adapter/Dockerfile \
  --target production \
  --build-arg "SOURCE_REVISION=${revision}" \
  --label "org.opencontainers.image.source=${image_source}" \
  --tag "${adapter_image}" \
  .

if [[ "${build_only}" == false ]]; then
  if [[ "${adapter_only}" == false ]]; then
    docker push "${backend_image}"
    docker push "${frontend_image}"
  fi
  docker push "${adapter_image}"
fi
