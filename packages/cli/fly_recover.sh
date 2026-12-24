#!/bin/bash
# Runs on a fresh managed-2 recovery target only. No credentials in argv.
set -euo pipefail
shopt -s inherit_errexit
umask 077
cd /
export PATH=/usr/lib/postgresql/15/bin:/usr/bin:/bin
mountpoint -q /data
[[ -d /data/blobs && ! -L /data/blobs && -d /data/pg && ! -L /data/pg ]]
[[ $ADMIN_EMAILS == "$GITHUB_ALLOWED_EMAILS" && ${ADMIN_EMAILS#*@} == "$ALLOWED_EMAIL_DOMAINS" ]]
[[ $ADMIN_EMAILS =~ ^[a-z0-9._+-]+@[a-z0-9.-]+$ ]]
pg() {
  env -i PATH="$PATH" LANG=C.UTF-8 setpriv --reuid=postgres --regid=postgres --init-groups --no-new-privs "$@"
}
super() {
  pg psql -XqAt -v ON_ERROR_STOP=1 -U postgres -h /data/pg "$@"
}
as_hub() (
  [[ $PG_APP =~ ^[a-fA-F0-9]{64}$ ]]
  export PGPASSWORD="$PG_APP"
  unset PG_BOOT PG_APP SESSION_SECRET OIDC_CLIENT_SECRET
  exec setpriv --reuid=node --regid=node --init-groups --no-new-privs "$@"
)
stage() {
  as_hub psql -XqAt -v ON_ERROR_STOP=1 -w -h 127.0.0.1 -U hub -d nhub_recovery "$@"
}
supported() {
  local ok
  ok=$(as_hub psql -XqAt -v ON_ERROR_STOP=1 -w -h 127.0.0.1 -U hub -d "$1" <<'SQL'
SELECT current_setting('server_version_num')::int / 10000 = 15 AND
  ({{LEDGER}}) AND
  pg_database_size(current_database()) + coalesce((SELECT sum(size) FROM public.blobs),0) <= {{LIMIT}};
SQL
  )
  [[ $ok == t ]]
}
empty() {
  local entry
  entry=$(find /data/blobs -mindepth 1 -print -quit)
  [[ -z $entry ]]
  supported hub
  # One boot-created empty org and abandoned login handshakes are permitted.
  super -d hub <<'SQL'
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
DO $guard$
DECLARE n bigint; t record;
BEGIN
 IF (SELECT encode(sha256(string_agg(convert_to(schemaname||'.'||tablename,'UTF8'),
      decode('00','hex') ORDER BY (schemaname||'.'||tablename) COLLATE "C")),'hex')
     FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema'))
     IS DISTINCT FROM '{{TABLES}}'
    OR EXISTS(SELECT FROM pg_class c JOIN pg_namespace s ON s.oid=c.relnamespace
              WHERE c.relkind IN ('m','f') AND s.nspname NOT IN ('pg_catalog','information_schema'))
    OR EXISTS(SELECT FROM pg_largeobject_metadata)
    THEN RAISE EXCEPTION 'unknown database content'; END IF;
 IF (SELECT count(*) FROM public.orgs)>1 OR EXISTS(SELECT FROM public.orgs WHERE name <> 'NuDocs Hub')
    OR EXISTS(SELECT FROM public.users) OR EXISTS(SELECT FROM public.items)
    OR EXISTS(SELECT FROM public.blobs) THEN RAISE EXCEPTION 'target in use'; END IF;
 FOR t IN SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename NOT IN ('orgs','oidc_transactions')
 LOOP
   EXECUTE format('SELECT count(*) FROM (SELECT 1 FROM public.%I LIMIT 1) s',t.tablename) INTO n;
   IF n<>0 THEN RAISE EXCEPTION 'target data present'; END IF;
 END LOOP;
END $guard$;
COMMIT;
SQL
}
storage_guard() {
  # Distinguish an unused target from a partially activated recovery. No
  # extra databases, staging directories, unknown files or hidden links.
  entry=$(find /data -mindepth 1 -maxdepth 1 ! -name pg ! -name blobs ! -name lost+found ! -name .nhub-export.lock ! -name nhub-recovery -print -quit)
  [[ -z $entry ]]
  if [[ $1 == fresh ]]; then
    [[ ! -e /data/nhub-recovery && ! -L /data/nhub-recovery ]]
    [[ $(super -d postgres -c "SELECT count(*)=4 AND bool_and(datname IN ('hub','postgres','template0','template1')) FROM pg_database") == t ]]
  else
    [[ -d /data/nhub-recovery && ! -L /data/nhub-recovery ]]
    [[ $(super -d postgres -c "SELECT count(*)=5 AND bool_and(datname IN ('hub','postgres','template0','template1','$1')) FROM pg_database") == t ]]
  fi
  if [[ -e /data/lost+found || -L /data/lost+found ]]; then
    [[ -d /data/lost+found && ! -L /data/lost+found ]]
    entry=$(find /data/lost+found -mindepth 1 -print -quit)
    [[ -z $entry ]]
  fi
  if [[ -e /data/.nhub-export.lock || -L /data/.nhub-export.lock ]]; then
    [[ ! -L /data/.nhub-export.lock && -f /data/.nhub-export.lock && $(stat -c '%u:%s:%h' /data/.nhub-export.lock) == 0:0:1 ]]
  fi
  # Only the pinned PostgreSQL 15 bootstrap layout is eligible. In particular
  # do not exempt an entire database directory from the orphan check.
  for dbname in postgres template1; do
    [[ $(super -d "$dbname" -c "SELECT NOT EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind IN ('r','p','m','f') AND n.nspname NOT IN ('pg_catalog','information_schema')) AND NOT EXISTS (SELECT FROM pg_largeobject_metadata)") == t ]]
  done
  entry=$(cd /data/pg && find . -regextype posix-extended -mindepth 1 \
    ! \( -user postgres \( \
      \( -type d -regex './(base(/[0-9]+)?|global|pg_(commit_ts|dynshmem|logical(/(mappings|snapshots))?|multixact(/(members|offsets))?|notify|replslot|serial|snapshots|stat|stat_tmp|subtrans|tblspc|twophase|wal(/archive_status)?|xact))' \) -o \
      \( -type s -path './.s.PGSQL.5432' \) -o \
      \( -type f -links 1 \( \
        -regex './(PG_VERSION|pg_hba\.conf|pg_ident\.conf|postgresql\.auto\.conf|postgresql\.conf|postmaster\.opts|postmaster\.pid|\.s\.PGSQL\.5432\.lock)' -o \
        -regex './(base/[0-9]+|global)/([0-9]+(_fsm|_vm)?|pg_filenode\.map|pg_internal\.init|PG_VERSION|pg_control)' -o \
        -regex './pg_(wal/[0-9A-F]{24}|logical/replorigin_checkpoint|(multixact/(members|offsets)|subtrans|xact|notify)/[0-9A-F]{4})' \
      \) \) \) \) -printf x -quit)
  [[ -z $entry ]]
}
if [[ $1 == discard || $1 == discard-drained ]]; then
  storage_guard fresh
  empty
  if [[ $1 == discard-drained ]]; then
    test -f /run/nhub/drained
    [[ $(super -d hub -c "SELECT count(*) FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()") == 0 ]]
  fi
  echo EMPTY
  exit
fi
if [[ $1 == inspect || $1 == prepare ]]; then
  storage_guard fresh
  empty
  if [[ $1 == inspect ]]; then echo EMPTY; exit; fi
fi
if [[ $1 == proof-before || $1 == proof-after || $1 == proof-live ]]; then
  database=nhub_recovery
  before=0
  if [[ $1 == proof-live ]]; then database=hub; fi
  if [[ $1 == proof-before ]]; then before=1; fi
  supported "$database"
  { printf '\\set nhub_recovery_admin %s\n' "$ADMIN_EMAILS"; cat; } |
    as_hub psql -XqAt -v ON_ERROR_STOP=1 -v nhub_before="$before" -w -h 127.0.0.1 -U hub -d "$database"
  exit
fi
[[ $(stat -c '%u:%a' /run/nhub) == 0:700 ]]
exec 9</run/nhub
flock -n 9

# Keep a root-only record outside the volume, valid for this drained boot
# only. Check the complete prior state before each write. A partial write
# cannot mint a new checkpoint. A full logical dump catches same-count edits,
# login changes, unknown rows, DDL and sequence changes. Never export it.
record=/run/nhub/recovery
snapshot() {
  local other=nhub_recovery entry
  # The supervisor recreates this root-owned marker on each writer drain.
  # A later maintenance session on the same instance cannot reuse the proof.
  local -a options=()
  if [[ $1 == handoff ]]; then
    # A redirect probe creates an abandoned login handshake. The live SQL
    # proof independently rejects any that remain usable.
    options+=(--exclude-table-data=public.oidc_transactions)
  else
    cat /proc/sys/kernel/random/boot_id
    stat -c '%d:%i:%z' /run/nhub/drained
  fi
  if [[ $1 == activate || $1 == handoff ]]; then other=nhub_before_recovery; fi
  storage_guard "$other"
  entry=$(find /data/blobs /data/nhub-recovery ! -type d ! \( -type f -links 1 \) -print -quit)
  [[ -z $entry ]]
  for database in hub "$other"; do
    pg pg_dump -U postgres -h /data/pg -d "$database" --restrict-key="$intent" "${options[@]}" | sha256sum
  done
  tar --format=gnu --sort=name --mtime=@0 --exclude='nhub-recovery/finished' -C /data -cf - blobs nhub-recovery | sha256sum
}
finished=/data/nhub-recovery/finished
if [[ $1 == handoff || $1 == complete ]]; then
  read -r intent retry
  [[ $intent =~ ^[a-f0-9]{64}$ ]]
  # Retain evidence only in this boot's root-owned directory. A lost DONE
  # can be retried with a matching local completion receipt and live proof.
  ack=/run/nhub/completed-$intent
  matches() {
    [[ ! -L $1 && -f $1 && $(stat -c '%u:%a:%h:%s' "$1") == 0:600:1:65 && $(cat "$1") == "$intent" ]]
  }
  if [[ -e $finished || -L $finished ]]; then
    matches "$finished"
  else
    [[ $retry == completing && ! -e /run/nhub/drained ]]
    matches "$ack"
  fi
  if [[ $1 == complete ]]; then
    [[ $retry == completing && ! -e /run/nhub/drained ]]
    if [[ ! -e $ack && ! -L $ack ]]; then ( set -C; printf '%s\n' "$intent" >"$ack" ); fi
    matches "$ack"
    if [[ -f $finished ]]; then rm -- "$finished"; fi
    echo DONE
    exit
  fi
  current=$(snapshot handoff | sha256sum)
  state=LIVE
  if [[ -e /run/nhub/drained ]]; then state=DRAINED; fi
  echo "$state ${current%% *}"
  exit
fi
test -f /run/nhub/drained
[[ ! -e $finished && ! -L $finished ]]
[[ $(super -d postgres -c "SELECT count(*) FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()") == 0 ]]
case "$1" in
  prepare)
    [[ ! -e $record && ! -L $record ]]
    read -r intent
    [[ $intent =~ ^[a-f0-9]{64}$ ]]
    ;;
  database|blobs|reconcile|activate|failed|seal|finish|checkpoint)
    [[ ! -L $record && -f $record && $(stat -c '%u:%a:%h' "$record") == 0:600:1 ]]
    read -r intent phase digest <"$record"
    [[ $intent =~ ^[a-f0-9]{64}$ && $digest =~ ^[a-f0-9]{64}$ ]]
    [[ $phase =~ ^(prepare|database|blobs|reconcile|activate)$ ]]
    current=$(snapshot "$phase" | sha256sum)
    [[ ${current%% *} == "$digest" ]]
    case "$1:$phase" in
      database:prepare|blobs:database|reconcile:blobs|activate:reconcile) ;;
      failed:*|seal:*|finish:activate|checkpoint:activate)
        read -r expected
        [[ $expected == "$intent" ]]
        if [[ $1 == checkpoint ]]; then
          current=$(snapshot handoff | sha256sum)
          echo "${current%% *}"
          exit
        fi
        if [[ $1 == finish ]]; then
          ( set -C; printf '%s\n' "$intent" >"$finished" )
        fi
        if [[ $1 != failed ]]; then mv -T "$record" "$record.closed"; fi
        if [[ $1 == finish ]]; then echo CLOSED; else echo ISOLATED; fi
        exit;;
      *) exit 2;;
    esac
    ;;
esac
db=(-w -h 127.0.0.1 -U hub -d nhub_recovery)
case "$1" in
  prepare)
    mkdir -m 711 /data/nhub-recovery
    install -d -o node -g node -m 700 /data/nhub-recovery/blobs
    super -d postgres -c "CREATE DATABASE nhub_recovery OWNER hub TEMPLATE template0"
    ;;
  database)
    base64 -d | as_hub pg_restore "${db[@]}" --no-owner --no-acl --exit-on-error --single-transaction
    supported nhub_recovery
    ;;
  blobs)
    base64 -d | as_hub tar -xf - --no-same-owner -C /data/nhub-recovery/blobs
    ;;
  manifest)
    stage -v pg_dump_version=verification
    ;;
  verify)
    supported nhub_recovery
    cd /data/nhub-recovery/blobs
    stage -c 'SELECT storage_key,sha256,size FROM public.blobs' |
    while IFS='|' read -r name hash bytes; do
      [[ $name =~ ^[[:alnum:]][[:alnum:]_-]{0,127}/sha256/[0-9a-f]{2}/[0-9a-f]{2}/[0-9a-f]{64}$ ]]
      [[ -f $name && $(realpath -e -- "$name") == "/data/nhub-recovery/blobs/$name" ]]
      [[ $(stat -c %s -- "$name") == "$bytes" && $(sha256sum -- "$name") == "$hash  $name" ]]
    done
    stage -c 'SELECT (SELECT count(*) FROM public.blobs), (SELECT count(*) FROM public.items), (SELECT count(*) FROM public.versions), (SELECT count(*) FROM public.comments), (SELECT count(*) FROM public.version_approvals)'
    ;;
  reconcile)
    # The value is validated above. SQL interpolation uses psql literal quoting.
    { printf '\\set nhub_recovery_admin %s\n' "$ADMIN_EMAILS"; cat; } | stage >/dev/null
    ;;
  activate)
    supported nhub_recovery
    empty
    # Retain the original fresh database and empty file directory. A partial
    # switch stays cordoned. Never drop or replace the source installation.
    mv -T /data/blobs /data/nhub-recovery/before
    mv -T /data/nhub-recovery/blobs /data/blobs
    super -d postgres -c 'ALTER DATABASE hub RENAME TO nhub_before_recovery'
    super -d postgres -c 'ALTER DATABASE nhub_recovery RENAME TO hub'
    ;;
  *) exit 2;;
esac
case "$1" in
  prepare|database|blobs|reconcile|activate)
    current=$(snapshot "$1" | sha256sum)
    printf '%s %s %s\n' "$intent" "$1" "${current%% *}" >"$record.new"
    mv -T "$record.new" "$record"
    ;;
esac
