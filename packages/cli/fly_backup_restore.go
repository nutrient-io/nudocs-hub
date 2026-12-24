package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"filippo.io/age"
)

const flyRestoreImage = "postgres:15-bookworm@sha256:d779f60c7ab018259d986f11f14f5ab741e76f94d2d8781019d1b946bb4bd4f7"

var flyRestoreName = regexp.MustCompile("^[a-z][a-z0-9-]{0,52}$")
var flyRestoreID = regexp.MustCompile("^[a-f0-9]{64}$")

func (c *cli) flyRestore(ctx context.Context, args []string) error {
	o, e := parse(args, "backup* identity* keep* sha256*")
	if e != nil || len(o.args) != 0 || o.get("backup") == "" || o.get("identity") == "" || (o.has("keep") && !flyRestoreName.MatchString(o.get("keep"))) || (o.has("sha256") && !recoverySHA.MatchString(o.get("sha256"))) {
		return usageError("fly restore --backup FILE.age --identity KEYFILE [--sha256 TRUSTED_DIGEST] [--keep NEW_CONTAINER_NAME]")
	}
	for _, values := range o.flags {
		if len(values) != 1 {
			return usageError("duplicate restore option")
		}
	}
	return c.restoreChecked(ctx, nil, o.get("backup"), o.get("identity"), o.get("keep"), false, "", o.get("sha256"))
}

func (c *cli) verifyFlyBackup(ctx context.Context, m *managedFly, path, key string) error {
	if m == nil {
		return errors.New("missing expected deployment")
	}
	return c.restoreFlyArchive(ctx, m, path, key, "", false)
}

// Only for release after the caller verifies the pinned retirement receipt,
// including the archive hash, stopped instance identity and update time.
func (c *cli) verifyRetiredFlyBackup(ctx context.Context, m *managedFly, path, key string) error {
	if m == nil || !m.Cordoned || m.State != "stopped" {
		return errors.New("expected a stopped, cordoned deployment")
	}
	return c.restoreFlyArchive(ctx, m, path, key, "", true)
}

func readFlyKey(path string) (*age.X25519Identity, error) {
	invalid := errors.New("expected a private, regular age identity file (mode 0600)")
	info, e := os.Lstat(path)
	if e != nil || !info.Mode().IsRegular() || (runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0) || info.Size() > 8192 {
		return nil, invalid
	}
	f, e := os.Open(path)
	if e != nil {
		return nil, invalid
	}
	defer f.Close()
	check, e := f.Stat()
	if e != nil || !os.SameFile(info, check) {
		return nil, invalid
	}
	return parseFlyIdentity(f)
}

func parseFlyIdentity(f io.Reader) (*age.X25519Identity, error) {
	invalid := errors.New("expected exactly one valid recovery identity")
	raw, e := io.ReadAll(io.LimitReader(f, 8193))
	defer clear(raw)
	if e != nil || len(raw) > 8192 {
		return nil, invalid
	}
	var key *age.X25519Identity
	for line := range strings.Lines(string(raw)) {
		s := strings.TrimSpace(line)
		if s == "" || strings.HasPrefix(s, "#") {
			continue
		}
		if key != nil {
			return nil, invalid
		}
		key, e = age.ParseX25519Identity(s)
		if e != nil {
			return nil, invalid
		}
	}
	if key == nil {
		return nil, invalid
	}
	return key, nil
}

// Resolve and pin the same local engine throughout the drill, including cleanup.
func flyLocalDocker(ctx context.Context) (string, error) {
	host := os.Getenv("DOCKER_HOST")
	if host == "" || os.Getenv("DOCKER_CONTEXT") != "" {
		out, e := exec.CommandContext(ctx, "docker", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}").Output()
		if e != nil {
			return "", errors.New("recovery requires a running local Docker engine")
		}
		host = strings.TrimSpace(string(out))
	}
	if !strings.HasPrefix(host, "unix:///") && !(runtime.GOOS == "windows" && strings.HasPrefix(host, "npipe:////./pipe/")) {
		return "", errors.New("use a local Docker context for recovery")
	}
	return host, nil
}

func runRecoveryDocker(ctx context.Context, host string, in io.Reader, out io.Writer, args ...string) error {
	cmd := exec.CommandContext(ctx, "docker", append([]string{"--host", host}, args...)...)
	cmd.Stdin, cmd.Stdout = in, out
	cmd.WaitDelay = 5 * time.Second
	return cmd.Run()
}

// Use two anonymous volumes only on explicit --keep. Verification uses tmpfs,
// no exposed ports, no host directories, no container logs or network interface.
const flyRecoveryStart = `set -eu
install -d -m 700 -o postgres -g postgres "$PGDATA" /blobs
exec setpriv --reuid=postgres --regid=postgres --init-groups --no-new-privs bash -ec '
  if ! test -f "$PGDATA/PG_VERSION"; then
    initdb --auth-local=peer --auth-host=reject --no-instructions >/dev/null
  fi
  exec postgres -h "" -k /var/run/postgresql
'`
const flyRecoverySetup = `set -eu
for ((i=0;i<60;i++)); do
 if pg_isready -q; then
  psql -Xq -v ON_ERROR_STOP=1 -c "CREATE ROLE hub LOGIN" -c "CREATE DATABASE hub OWNER hub"
  exit 0
 fi
 sleep 1
done
exit 1`

const flyRecoveryVerify = `set -euo pipefail
cd /blobs
psql -XqAt -v ON_ERROR_STOP=1 -d hub -c 'SELECT storage_key,sha256,size FROM public.blobs' |
while IFS='|' read -r name hash bytes; do
 [[ $name =~ ^[[:alnum:]][[:alnum:]_-]{0,127}/sha256/[0-9a-f]{2}/[0-9a-f]{2}/[0-9a-f]{64}$ ]]
 [[ -f $name && $(realpath -e -- "$name") == "/blobs/$name" ]]
 [[ $(stat -c %s -- "$name") == "$bytes" && $(sha256sum -- "$name") == "$hash  $name" ]]
done
psql -XqAt -v ON_ERROR_STOP=1 -d hub -c 'SELECT (SELECT count(*) FROM public.blobs), (SELECT count(*) FROM public.items), (SELECT count(*) FROM public.versions), (SELECT count(*) FROM public.comments), (SELECT count(*) FROM public.version_approvals)'`

func (c *cli) restoreFlyArchive(ctx context.Context, m *managedFly, path, key, keep string, retired bool) (retErr error) {
	return c.restoreChecked(ctx, m, path, key, keep, retired, "")
}

func (c *cli) preflightFlyRecovery(ctx context.Context, path, keyPath, admin string) error {
	if !reviewerAddress(admin) {
		return errors.New("expected a verified recovery administrator")
	}
	return c.restoreChecked(ctx, nil, path, keyPath, "", false, admin)
}

func (c *cli) restoreChecked(ctx context.Context, m *managedFly, path, key, keep string, retired bool, admin string, expected ...string) (retErr error) {
	var k *age.X25519Identity
	var err error
	if key == "-" {
		if m != nil || admin != "" || len(expected) != 1 || !recoverySHA.MatchString(expected[0]) || c.stdin == nil {
			return errors.New("piped identity requires local restore and a trusted SHA-256")
		}
		fi, e := c.stdin.Stat()
		if e != nil || fi.Mode()&os.ModeNamedPipe == 0 {
			return errors.New("pass a recovery identity through a private pipe, never a terminal")
		}
		k, err = parseFlyIdentity(c.stdin)
	} else {
		k, err = readFlyKey(key)
	}
	if err != nil {
		return err
	}
	st, err := os.Lstat(path)
	if err != nil || !st.Mode().IsRegular() {
		return badArchive
	}
	// Keep the ciphertext immutable between digest validation and import.
	tmp, e := os.MkdirTemp("", "nhub-verify-")
	if e != nil {
		return e
	}
	defer os.RemoveAll(tmp)
	copyPath := filepath.Join(tmp, "verify.age")
	if err = flyNewFile(copyPath, func(w io.Writer) error {
		src, err := os.Open(path)
		if err != nil {
			return err
		}
		defer src.Close()
		info, err := src.Stat()
		if err != nil || !os.SameFile(st, info) {
			return badArchive
		}
		n, err := io.Copy(w, src)
		if err != nil || n != st.Size() {
			return badArchive
		}
		return nil
	}); err != nil {
		return err
	}
	f, err := os.Open(copyPath)
	if err != nil {
		return badArchive
	}
	defer f.Close()
	meta, err := flyCheckArchive(f, k, m, retired)
	if err != nil {
		return err
	}
	// The cloud recovery caller already pins its private copy to a separately
	// supplied digest. All other restores require an explicit pin or receipt.
	if admin == "" {
		pin := ""
		if len(expected) == 1 {
			pin = expected[0]
		}
		if err = c.verifyExportPin(f, meta, pin); err != nil {
			return err
		}
	} else if meta.Format != 2 {
		return errors.New("cloud recovery requires a v2 source manifest")
	}
	host, err := flyLocalDocker(ctx)
	if err != nil {
		return err
	}
	args := []string{"run", "-d", "--network", "none", "--log-driver", "none", "--security-opt", "no-new-privileges"}
	if keep == "" {
		args = append(args, "--rm", "--label", "io.nudocs.hub.recovery=temporary", "--tmpfs", "/var/lib/postgresql/data", "--tmpfs", "/blobs")
	} else {
		args = append(args, "--name", keep, "--volume", "/var/lib/postgresql/data", "--volume", "/blobs")
	}
	if keep == "" {
		args = append(args, "--entrypoint", "timeout", flyRestoreImage, "--kill-after=15s", "30m", "bash", "-c", flyRecoveryStart)
	} else {
		args = append(args, "--entrypoint", "bash", flyRestoreImage, "-c", flyRecoveryStart)
	}
	var out bytes.Buffer
	if runRecoveryDocker(ctx, host, nil, &out, args...) != nil {
		return errors.New("could not start the isolated PostgreSQL 15 container; check Docker, image availability and name")
	}
	id := strings.TrimSpace(out.String())
	if !flyRestoreID.MatchString(id) {
		return errors.New("invalid recovery container ID; inspect local Docker resources")
	}
	defer func() {
		if keep != "" && retErr == nil {
			return
		}
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if runRecoveryDocker(cleanup, host, nil, nil, "rm", "-fv", id) != nil {
			retErr = errors.Join(retErr, fmt.Errorf("cleanup failed for recovery container %s, inspect with docker ps -a", id))
		}
	}()
	run := func(in io.Reader, out io.Writer, cmd ...string) error {
		return runRecoveryDocker(ctx, host, in, out, append([]string{"exec", "-i", "--user", "postgres", id}, cmd...)...)
	}
	if run(nil, nil, "bash", "-c", flyRecoverySetup) != nil {
		return errors.New("cannot initialize disposable PostgreSQL")
	}
	again, r, err := flyOpenArchive(f, k)
	if err != nil || again != meta {
		return badArchive
	}
	if run(flyPart(r), nil, "pg_restore", "--no-acl", "--no-owner", "--role=hub", "--exit-on-error", "-d", "hub") != nil {
		return errors.New("database restore failed")
	}
	reader, writer := io.Pipe()
	done := make(chan error, 1)
	go func() {
		e := run(reader, nil, "tar", "-xf", "-", "-C", "/blobs", "--no-same-owner")
		reader.CloseWithError(e)
		done <- e
	}()
	count, err := flyCheckedTar(flyPart(r), writer)
	writer.CloseWithError(err)
	if e := <-done; e != nil || err != nil || flyCheckedEnd(meta, r) != nil {
		return badArchive
	}
	out.Reset()
	if run(nil, &out, "bash", "-c", flyRecoveryVerify) != nil {
		return errors.New("restored files do not match the Hub database")
	}
	var blobs, items, versions, comments, approvals int
	if n, e := fmt.Sscanf(strings.TrimSpace(out.String()), "%d|%d|%d|%d|%d", &blobs, &items, &versions, &comments, &approvals); e != nil || n != 5 || count != blobs {
		return badArchive
	}
	if meta.Format == 2 {
		out.Reset()
		if run(strings.NewReader(flyManifestSQL), &out, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-v", "pg_dump_version=verification", "-d", "hub") != nil {
			return errors.New("cannot verify source manifest")
		}
		if e := verifySourceManifest(meta, out.Bytes()); e != nil {
			return e
		}
	} else {
		c.note("Legacy v1 recovery checks file hashes only; no source manifest.\n")
	}
	if m != nil && !retired && time.Since(meta.Created) > 30*time.Minute {
		return errors.New("backup expired during verification")
	}
	if admin != "" {
		// Run the actual policy reset against the isolated local copy. Do not
		// touch a cloud target if the chosen administrator cannot regain access.
		if err := run(nil, nil, "psql", "-Xq", "-v", "ON_ERROR_STOP=1", "-d", "postgres", "-c", "ALTER DATABASE hub RENAME TO nhub_recovery"); err != nil {
			return errors.New("cannot stage recovery preflight")
		}
		out.Reset()
		pre := "SET ROLE hub;\nSELECT current_setting('server_version_num')::int/10000, (" + flyLedgerOK + "),pg_database_size(current_database())::numeric + coalesce(sum(size),0) FROM public.blobs;\n"
		if run(strings.NewReader(pre), &out, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-d", "nhub_recovery") != nil {
			return errors.New("cannot verify source migration ledger")
		}
		if err := checkFlyReadiness(out.Bytes(), true); err != nil {
			return err
		}
		sql := "SET ROLE hub;\n\\set nhub_recovery_admin " + admin + "\n\\set nhub_before 1\n" + flyRecoveryProofSQL +
			flyReconcileSQL + "\n\\set nhub_before 0\n" + flyRecoveryProofSQL
		out.Reset()
		if run(strings.NewReader(sql), &out, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-d", "nhub_recovery") != nil {
			return errors.New("access reset failed locally. Verify the replacement administrator matches the active GitHub-bound owner in this archive. No target changes requested")
		}
		proofs := strings.Fields(out.String())
		if len(proofs) != 2 || !recoverySHA.MatchString(proofs[0]) || proofs[0] != proofs[1] {
			return errRecoveryProof
		}
	}
	c.out("Restored and verified %s at %s: %d blobs, %d items, %d versions, %d comments, %d approvals.\n", meta.App, meta.Created.Format(time.RFC3339), blobs, items, versions, comments, approvals)
	if keep != "" {
		c.out("Retained isolated local Docker container %s with decrypted database hub and files in /blobs. Remove both volumes with docker rm -fv %s when done.\n", keep, id)
	}
	return nil
}
