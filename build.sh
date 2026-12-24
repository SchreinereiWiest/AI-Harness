#!/usr/bin/env bash

set -Eeuo pipefail

readonly project_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly registry="ghcr.io/schreinereiwiest/ai-harness"
readonly image_source="https://github.com/SchreinereiWiest/AI-Harness"
readonly frontend_image="${registry}/frontend:latest"
readonly backend_image="${registry}/backend:latest"

cd "${project_root}"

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

docker push "${backend_image}"
docker push "${frontend_image}"
