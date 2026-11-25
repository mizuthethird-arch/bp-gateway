#!/bin/sh
# Runs a pnpm command in Docker on the bp-platform network so Verdaccio is reachable. Usage: scripts/docker-test.sh "pnpm coverage"
docker run --rm --network bp-platform_default \
  -v /var/run/docker.sock:/var/run/docker.sock -v "$PWD:/app" -w /app \
  -e TESTCONTAINERS_HOST_OVERRIDE=host.docker.internal -e TESTCONTAINERS_RYUK_DISABLED=true -e CI=true \
  node:22-alpine sh -c "npm i -g pnpm@12.21.0 >/dev/null && pnpm install --store-dir /tmp/pnpm-store && $1"
