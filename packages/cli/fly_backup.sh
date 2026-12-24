#!/bin/bash
# Send only the logical Hub database and its referenced, immutable files.
# The client runs this with a hard timeout, a clean environment and no PTY.
set -euo pipefail
pg() {
  cd /
  exec setpriv --reuid=postgres --regid=postgres --init-groups --no-new-privs "$@"
}
db=(-U postgres -h /data/pg -d hub)
sql=(psql -XqAt -v ON_ERROR_STOP=1 "${db[@]}")
mountpoint -q /data
[[ -d /data/blobs && ! -L /data/blobs ]]
umask 077
[[ ! -L /data/.nhub-export.lock ]]
if [[ -e /data/.nhub-export.lock ]]; then
  [[ -f /data/.nhub-export.lock && $(stat -c '%u:%s:%h' /data/.nhub-export.lock) == 0:0:1 ]]
fi
exec 9>>/data/.nhub-export.lock
flock -n 9

# Keep one live transaction across pg_dump and the entire blob export. Include the
# migration ledger. If it dies, the final marker is withheld and the backup fails.
version=$(pg_dump --version)
coproc LOCK { pg "${sql[@]}" -v pg_dump_version="$version"; }
locker=$LOCK_PID
infd=${LOCK[1]}
outfd=${LOCK[0]}
cat >&"$infd" <<'SQL'
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL idle_in_transaction_session_timeout='10min';
SELECT format('LOCK TABLE %I.%I IN SHARE MODE',schemaname,tablename) FROM pg_tables
WHERE schemaname NOT IN ('information_schema','pg_catalog') AND schemaname !~ '^pg_' ORDER BY 1
\gexec
SELECT 'ready' FROM (SELECT count(*) FROM public.blobs) AS checked;
SQL
read -r answer <&"$outfd"
[[ $answer == ready ]]
# {{ORPHANS}}
echo NHUB2
cat >&"$infd" <<'NHUBSQL'
{{MANIFEST}}
NHUBSQL
IFS= read -r manifest <&"$outfd"
printf '%s\n' "$manifest"
# Compare the streamed dump with the exact producer-side bytes. Only a
# digest, not the plaintext dump, is ever materialized in the scratch dir.
tmp=$(mktemp -d)
trap 'rm -f "$tmp/pipe" "$tmp/hash"; rmdir "$tmp"' EXIT
mkfifo "$tmp/pipe"
sha256sum < "$tmp/pipe" > "$tmp/hash" &
hasher=$!
pg pg_dump --no-owner --no-acl -Fc "${db[@]}" | tee "$tmp/pipe" | base64 -w0
wait "$hasher"
echo
cd /data/blobs
# Copy canonical keys only, never upload scratch files, symlinks or purge leftovers.
pg "${sql[@]}" -c 'SELECT storage_key, sha256, size FROM public.blobs ORDER BY storage_key COLLATE "C"' |
while IFS='|' read -r name hash bytes; do
  [[ $name =~ ^[[:alnum:]][[:alnum:]_-]{0,127}/sha256/[0-9a-f]{2}/[0-9a-f]{2}/[0-9a-f]{64}$ ]]
  [[ $name == */sha256/"${hash:0:2}"/"${hash:2:2}"/"$hash" && -f $name && $(realpath -e -- "$name") == "/data/blobs/$name" ]]
  [[ $(stat -c %s -- "$name") == "$bytes" && $(sha256sum -- "$name") == "$hash  $name" ]]
  printf '%s\0' "$name"
done | tar --no-recursion --hard-dereference -cf - --null -T - | base64 -w0
echo
cut -d ' ' -f1 "$tmp/hash"
# Bash closes a coprocess's descriptors as soon as it exits. Verify the
# lock holder while it is still waiting for input, then release it.
echo "SELECT 'held';" >&"$infd"
read -r answer <&"$outfd"
[[ $answer == held ]]
printf '%s\n' 'COMMIT;' '\q' >&"$infd"
wait "$locker"
echo END
