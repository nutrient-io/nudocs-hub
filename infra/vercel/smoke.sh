#!/bin/bash
# Requires the workspace dependencies, pnpm build:web, npm ci in infra/vercel,
# a local postgres:17 image and timeout or gtimeout. Uses synthetic identities.
set -euo pipefail
umask 077
cd "$(dirname "$0")"
if ! command -v timeout >/dev/null && ! command -v gtimeout >/dev/null; then
  echo "Install timeout or gtimeout before running the Vercel smoke test." >&2
  exit 1
fi
limit=$(command -v timeout || command -v gtimeout)
host=${DOCKER_HOST:-}
if [[ -z "$host" || -n "${DOCKER_CONTEXT:-}" ]]; then
  host=$(docker context inspect --format '{{.Endpoints.docker.Host}}')
fi
[[ "$host" = unix:///* ]] || { echo "Use a local Docker daemon." >&2; exit 1; }
unset DOCKER_CONTEXT
export DOCKER_HOST="$host"
build=$(mktemp -d "${TMPDIR:-/tmp}/nhub-vercel.XXXXXXXX")
id=""
cleanup() {
  rm -rf -- "$build"
  if [[ -n "$id" ]]; then docker stop -t 2 "$id" >/dev/null; fi
}
trap cleanup EXIT
export NHUB_BUILD_VERSION=0.0.0-smoke NHUB_BUILD_SHA=1a2b3c4d5e6f7890abcdefff0123456789abcdef
node build.mjs "$build"
node "$build/helper.cjs" schema | cmp - ../../packages/core/drizzle/0000_init.sql
POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export POSTGRES_PASSWORD
id=$(docker run --pull=never -d --rm -e POSTGRES_PASSWORD -p 127.0.0.1::5432 postgres:17)
address=$(docker port "$id" 5432/tcp)
[[ "$address" =~ ^127[.]0[.]0[.]1:[0-9]+$ ]] || { echo "Expected a loopback port." >&2; exit 1; }
DATABASE_URL="postgres://postgres:$POSTGRES_PASSWORD@$address/postgres"
export DATABASE_URL
for attempt in {1..25}; do
  if docker exec "$id" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  if [[ "$attempt" == 25 ]]; then echo "PostgreSQL did not become ready." >&2; exit 1; fi
  sleep 1
done
"$limit" 90 node smoke.mjs "$build" 2>&1 | python3 -c 'import sys,os;print(sys.stdin.read().replace(os.environ["POSTGRES_PASSWORD"],"REDACTED"))'
export TEST_DATABASE_URL="$DATABASE_URL"
cd ../../apps/hub
"$limit" 120 pnpm exec vitest run test/managed-{vercel,fly,cloudflare}.test.ts 2>&1 | python3 -c 'import sys,os;print(sys.stdin.read().replace(os.environ["POSTGRES_PASSWORD"],"REDACTED"))'
