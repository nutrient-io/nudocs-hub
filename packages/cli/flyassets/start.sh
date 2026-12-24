#!/bin/bash
# Single Machine only. Never log the environment or place credentials in command arguments.
set -euo pipefail
umask 077
fail() { echo "hub-start: $1" >&2; exit 1; }
[[ ${AUTH_MODE:-} == oidc ]] || fail 'OIDC authentication is required'
[[ ${PG_BOOT:-} =~ ^[a-fA-F0-9]{64}$ && ${PG_APP:-} =~ ^[a-fA-F0-9]{64}$ && $PG_BOOT != "$PG_APP" ]] ||
  fail 'PG_BOOT and PG_APP must be distinct 64-character hex values'
mountpoint -q /data || fail 'persistent volume missing at /data'
readonly data=/data/pg
install -o postgres -g postgres -m 700 -d "$data"
install -o node -g node -m 700 -d /data/blobs
install -o root -g root -m 700 -d /run/nhub
rm -f /run/nhub/{pid,retire,drained}

# The database never inherits Hub or Fly credentials. Only the dedicated app role is used by Hub.
pg() {
  exec env -i PATH="$PATH" HOME=/var/lib/postgresql LANG=C.UTF-8 \
    setpriv --reuid=postgres --regid=postgres --init-groups --no-new-privs "$@"
}
if [[ ! -f $data/PG_VERSION ]]; then
  # The inner pipe belongs to postgres, so initdb can reopen /dev/stdin after dropping privileges.
  printf '%s\n' "$PG_BOOT" | pg bash -euo pipefail -c \
    'cat | initdb -U postgres -D /data/pg --pwfile=/dev/stdin --auth-local=peer --auth-host=scram-sha-256 --no-instructions' >/dev/null
fi
unset PG_BOOT
[[ $(< "$data/PG_VERSION") == 15 ]] || fail 'unsupported PostgreSQL volume version'

db=
hub=
stop_hub_services() {
  trap - EXIT
  trap '' TERM INT
  local code=0
  if [[ $hub ]] && kill -TERM "$hub" 2>/dev/null; then wait "$hub" || code=1; fi
  # Fast shutdown flushes a checkpoint after the HTTP server has drained its pool.
  if [[ $db ]] && kill -INT "$db" 2>/dev/null; then wait "$db" || code=1; fi
  if ((code)); then exit 1; fi
}
trap 'stop_hub_services' EXIT
trap 'exit 0' TERM INT
pg postgres -D "$data" -h 127.0.0.1 -k "$data" -c shared_buffers=40MB -c max_connections=35 &
db=$!
for ((i=0; i<60; i++)); do
  kill -0 "$db" 2>/dev/null || fail 'PostgreSQL stopped during boot'
  if (pg pg_isready -q -h "$data" -U postgres); then break; fi
  sleep 1
done
((i<60)) || fail 'PostgreSQL did not become ready'

# Safe to resume if the first launch stopped between role and database creation.
# Avoid echoing SQL that contains the password, including on bootstrap errors.
{
  echo "SET log_min_error_statement = panic; SET log_statement = 'none';"
  echo "SELECT 'CREATE ROLE hub LOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname='hub')"
  echo '\gexec'
  printf "ALTER ROLE hub PASSWORD '%s';\n" "$PG_APP"
  echo "SELECT 'CREATE DATABASE hub OWNER hub' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname='hub')"
  echo '\gexec'
} | pg psql -Xq -h "$data" -U postgres -v ON_ERROR_STOP=1 >/dev/null 2>&1 || fail 'database bootstrap failed'
export DATABASE_URL="postgres://hub:$PG_APP@127.0.0.1:5432/hub"
unset PG_APP
export NODE_ENV=production PORT=8080 HOST=:: MIGRATE_ON_START=1
export BLOB_DRIVER=fs BLOB_ROOT=/data/blobs BLOB_VOLUME_ROOT=/data/blobs HOME=/home/node
setpriv --reuid=node --regid=node --init-groups --no-new-privs node --import tsx src/server.ts &
hub=$!
echo "$hub" >/run/nhub/pid
# Only root can request maintenance. An orderly application exit stops
# HTTP and scheduled work before the final export. Keep Postgres alive
# until the CLI stops this Machine. A restart clears all maintenance state.
if wait -n -p finished "$hub" "$db"; then
  if [[ $finished == "$hub" && -f /run/nhub/retire ]]; then
    hub=
    touch /run/nhub/drained
    wait "$db" || true
    db=
  fi
fi
stop_hub_services
fail 'a service stopped unexpectedly'
