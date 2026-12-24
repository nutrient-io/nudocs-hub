#!/bin/bash
# Requires the workspace dependencies, a local postgres:15 image and the
# Wrangler toolchain's node_modules directory. No Cloudflare login is needed.
set -euo pipefail
umask 077
: "${TOOL_DIR:?Set TOOL_DIR to the node_modules directory containing Wrangler and Miniflare}"
TOOL_DIR=$(cd "$TOOL_DIR" && pwd -P)
export TOOL_DIR
[[ -d "$TOOL_DIR/miniflare" ]] || { echo "Expected Miniflare under TOOL_DIR." >&2; exit 1; }
cd "$(dirname "$0")/../.."
host=${DOCKER_HOST:-}
if [[ -z "$host" || -n "${DOCKER_CONTEXT:-}" ]]; then
  host=$(docker context inspect --format '{{.Endpoints.docker.Host}}')
fi
[[ "$host" = unix:///* ]] || { echo "Use a local Docker daemon." >&2; exit 1; }
unset DOCKER_CONTEXT
export DOCKER_HOST="$host"
out=$(mktemp -d "${TMPDIR:-/tmp}/nhub-cloudflare.XXXXXXXX")
id=""
cleanup() {
  rm -rf -- "$out"
  if [[ -n "$id" ]]; then docker stop -t 2 "$id" >/dev/null; fi
}
trap cleanup EXIT
export NHUB_BUILD_VERSION=0.0.0-smoke NHUB_BUILD_SHA=1a2b3c4d5e6f7890abcdefff0123456789abcdef
apps/hub/node_modules/.bin/tsx --test infra/cloudflare/render.test.mjs
node infra/cloudflare/build.mjs "$out"
POSTGRES_PASSWORD=$(openssl rand -hex 24)
export POSTGRES_PASSWORD
id=$(docker run --pull=never -d --rm -p 127.0.0.1::5432 -e POSTGRES_PASSWORD postgres:15)
address=$(docker port "$id" 5432/tcp)
[[ "$address" =~ ^127[.]0[.]0[.]1:[0-9]+$ ]] || { echo "Expected a loopback port." >&2; exit 1; }
export TEST_DATABASE_URL="postgres://postgres:$POSTGRES_PASSWORD@$address/postgres"
for attempt in {1..25}; do
  if docker exec "$id" pg_isready -h 127.0.0.1 -U postgres >/dev/null; then break; fi
  if [[ "$attempt" == 25 ]]; then echo "PostgreSQL did not become ready." >&2; exit 1; fi
  sleep 1
done
apps/hub/node_modules/.bin/tsx infra/cloudflare/smoke.mjs "$out" 2>&1 | python3 -u -c 'import sys,os
for line in sys.stdin: print(line.replace(os.environ["POSTGRES_PASSWORD"],"[redacted]"),end="")'
