package main

import (
	"context"
	"errors"
	"os"
	"strconv"
	"strings"
	"time"
)

// Drizzle records the migration timestamp and digest of the exact SQL bytes.
// This runtime family has only one migration. Require the entire ledger to match
// that journal, not just an image label or the latest migration's timestamp.
const (
	flyBetaMaxBytes   = 256 << 20
	flyBetaLedgerHash = "8988414fa89f5fe4d628a43cbd8e986e1322d64be8212bef61929913507b5831"
	flyBetaLedgerTime = "1796864180551"
	flyLedgerOK       = "SELECT count(*)=1 AND bool_and(created_at IS NOT NULL AND created_at=" + flyBetaLedgerTime + " AND hash='" + flyBetaLedgerHash + "') FROM drizzle.__drizzle_migrations"
)

// The beta uses tmpfs for verification and has a bounded export window.
// Database + referenced file bytes is a conservative admission policy,
// not a prediction of compressed size, restore RAM or transfer time.
const flyReadinessScript = `set -euo pipefail
cd /
exec env -i PATH=/usr/lib/postgresql/15/bin:/usr/bin:/bin LANG=C.UTF-8 PGOPTIONS='-c statement_timeout=10000' \
  setpriv --reuid=postgres --regid=postgres --init-groups --no-new-privs \
  psql -XqAt -v ON_ERROR_STOP=1 -w -h /data/pg -U postgres -d hub <<'SQL'
SELECT current_setting('server_version_num')::int / 10000, (` + flyLedgerOK + `),
       pg_database_size(current_database())::numeric + coalesce(sum(size),0)
FROM public.blobs;
SQL
`

func checkFlyReadiness(data []byte, limitSize bool) error {
	fields := strings.Split(strings.TrimSpace(string(data)), "|")
	if len(fields) != 3 || fields[0] != "15" {
		return errors.New("cannot verify PostgreSQL 15 and a single migration ledger result")
	}
	if fields[1] != "t" {
		return errors.New("unexpected migration ledger; image-only rollback cannot reverse schema changes")
	}
	total, err := strconv.ParseUint(fields[2], 10, 64)
	if err != nil || total == 0 {
		return errors.New("invalid Hub size result")
	}
	if limitSize && total > flyBetaMaxBytes {
		return errors.New("database and referenced files exceed the 256 MiB beta limit for upgrades and retirement; take an independent backup and plan a larger recovery environment")
	}
	return nil
}

func (m *managedFly) checkDatabase(ctx context.Context, limitSize bool) error {
	return m.checkDatabasePolicy(ctx, limitSize, false)
}

func checkFlyHeadroom(data []byte) error {
	if err := checkFlyReadiness(data, true); err != nil {
		return err
	}
	size, _ := strconv.ParseUint(strings.Split(strings.TrimSpace(string(data)), "|")[2], 10, 64)
	if size > flyBetaMaxBytes*4/5 {
		return errors.New("over 80% of the beta recovery limit. Keep exporting and plan a larger recovery environment")
	}
	return nil
}

func (m *managedFly) checkDatabasePolicy(ctx context.Context, limitSize, headroom bool) error {
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	out, err := m.ssh(ctx, "bash -s", []byte(flyReadinessScript))
	if err != nil {
		return errors.New("cannot check database size and migration ledger, refusing image change or retirement")
	}
	if headroom {
		return checkFlyHeadroom(out)
	}
	return checkFlyReadiness(out, limitSize)
}

// Reuse the same source eligibility query used by staged recovery. Do not
// transmit the admin address, the subject ID or any user rows back to the CLI.
func (m *managedFly) backupOwnerReady(ctx context.Context) error {
	const check = `set -euo pipefail
cd /
[[ $ADMIN_EMAILS =~ ^[a-z0-9._+-]+@[a-z0-9.-]+$ ]]
{
 printf '\\set nhub_recovery_admin %s\n' "$ADMIN_EMAILS"
 cat <<'PROOF'
` + flyRecoveryProofSQL + `
PROOF
} | env -i PATH=/usr/lib/postgresql/15/bin:/usr/bin:/bin LANG=C.UTF-8 PGOPTIONS='-c statement_timeout=10000' \
 setpriv --reuid=postgres --regid=postgres --init-groups --no-new-privs \
 psql -XqAt -v ON_ERROR_STOP=1 -v nhub_before=1 -w -h /data/pg -U postgres -d hub | grep -Exq '[a-f0-9]{64}'
echo ELIGIBLE
`
	deadline, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	r, e := m.ssh(deadline, "bash -s", []byte(check))
	if e != nil || strings.TrimSpace(string(r)) != "ELIGIBLE" {
		return errors.New("could not confirm recovery owner; check SSH, sign in through GitHub and take another backup")
	}
	return nil
}

// Both the archive and the retirement receipt rely on same-directory
// hard links. Check each filesystem before taking Hub offline.
func probeFlyOutput(dir string) error {
	f, e := os.CreateTemp(dir, ".nhub-probe-*")
	if e != nil {
		return errors.New("cannot write to the backup or retirement receipt directory")
	}
	defer os.Remove(f.Name())
	if f.Close() != nil || os.Link(f.Name(), f.Name()+".link") != nil {
		return errors.New("backup and retirement receipt directories must support hard links")
	}
	return os.Remove(f.Name() + ".link")
}
