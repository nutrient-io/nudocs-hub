package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

// PostgreSQL's composite text keeps NULL, bytea, array members and JSON
// values distinct. Order every table using
// the same collation and session settings for a before/after content proof.
const vcImage = "postgres:18.1@sha256:1090bc3a8ccfb0b55f78a494d76f8d603434f7e4553543d6e807bc7bd6bbd17f"
const vcSettings = `SET timezone='UTC';
SET datestyle='ISO,YMD';
SET intervalstyle='postgres';
SET bytea_output='hex';
SET extra_float_digits=3;
SET lock_timeout='5s';
SET statement_timeout='60s';
SET search_path=public;
`
const vcRemotePSQL = `set -eu
umask 077
IFS= read -r PGHOST
IFS= read -r PGDATABASE
IFS= read -r PGUSER
IFS= read -r PGPASSWORD
IFS= read -r bundle
printf '%s' "$bundle" | base64 -d >/tmp/roots.pem
export PGHOST PGDATABASE PGUSER PGPASSWORD PGCONNECT_TIMEOUT=15
export PGSSLMODE=verify-full PGSSLROOTCERT=/tmp/roots.pem PGCLIENTENCODING=UTF8
exec psql -XqAtw -v ON_ERROR_STOP=1
`

type vcDB struct {
	host, remote, container string
}

var vcNeonHost = regexp.MustCompile(`^ep-[a-z0-9-]+[.][a-z0-9.-]+[.]neon[.]tech$`)
var vcIdentifier = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,100}$`)

func vcCredentials(raw string) ([]byte, error) {
	fail := errors.New("expected a direct, unpooled Neon URL with TLS for backup and recovery")
	u, e := url.Parse(raw)
	if e != nil || u.User == nil || u.Opaque != "" || u.Fragment != "" || (u.Scheme != "postgres" && u.Scheme != "postgresql") || (u.Port() != "" && u.Port() != "5432") || !vcNeonHost.MatchString(u.Hostname()) || strings.Contains(u.Hostname(), "-pooler.") || !vcIdentifier.MatchString(u.User.Username()) || !vcIdentifier.MatchString(strings.TrimPrefix(u.Path, "/")) {
		return nil, fail
	}
	password, ok := u.User.Password()
	if !ok || password == "" || strings.ContainsAny(password, "\r\n\x00") {
		return nil, fail
	}
	for _, name := range []string{"/etc/ssl/cert.pem", "/etc/ssl/certs/ca-certificates.crt"} {
		if roots, err := os.ReadFile(name); err == nil && bytes.Contains(roots, []byte("BEGIN CERTIFICATE")) {
			return []byte(strings.Join([]string{u.Hostname(), strings.TrimPrefix(u.Path, "/"), u.User.Username(), password, base64.StdEncoding.EncodeToString(roots), ""}, "\n")), nil
		}
	}
	return nil, errors.New("local CA bundle unavailable for Neon TLS verification")
}

// Don't expose DB credentials in Docker metadata, argv, logs, or files.
// Docker attaches stdin directly, and the client container has an inner
// deadline in case the local CLI is interrupted.
func (db vcDB) run(ctx context.Context, sql string) ([]byte, error) {
	var args []string
	var prefix []byte
	if db.container != "" {
		args = []string{"exec", "-i", "--user", "postgres", db.container, "psql", "-XqAtw", "-v", "ON_ERROR_STOP=1", "-d", "postgres"}
	} else {
		var err error
		prefix, err = vcCredentials(db.remote)
		if err != nil {
			return nil, err
		}
		defer clear(prefix)
		args = []string{"run", "--rm", "-i", "--log-driver", "none", "--security-opt", "no-new-privileges", "--tmpfs", "/tmp", "--entrypoint", "timeout", vcImage, "--kill-after=10s", "240s", "bash", "-c", vcRemotePSQL}
	}
	cmd := exec.CommandContext(ctx, "docker", append([]string{"--host", db.host}, args...)...)
	cmd.Stdin = io.MultiReader(bytes.NewReader(prefix), strings.NewReader(vcSettings), strings.NewReader(sql))
	result, err := vcBoundedOutput(cmd, vcMaxSQL)
	if err != nil {
		return nil, errors.New("PostgreSQL operation failed. Check local Docker, direct database access, the schema, record sizes and target state")
	}
	return result, nil
}

func vcBoundedOutput(cmd *exec.Cmd, limit int64) ([]byte, error) {
	cmd.WaitDelay = 5 * time.Second
	out, e := cmd.StdoutPipe()
	if e != nil {
		return nil, e
	}
	if e = cmd.Start(); e != nil {
		return nil, e
	}
	data, readErr := io.ReadAll(io.LimitReader(out, limit+1))
	if readErr != nil || int64(len(data)) > limit {
		_ = out.Close()
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return nil, errors.New("command output exceeded pilot limit or was unreadable")
	}
	if e = cmd.Wait(); e != nil {
		return nil, e
	}
	return data, nil
}

func vcWithLocal(ctx context.Context, host string, fn func(vcDB) error) (err error) {
	var out bytes.Buffer
	if runRecoveryDocker(ctx, host, nil, &out, "run", "-d", "--rm", "--network", "none", "--log-driver", "none", "--security-opt", "no-new-privileges", "--tmpfs", "/var/lib/postgresql", "--tmpfs", "/blobs", "--label", "io.nudocs.hub.recovery=temporary", "--entrypoint", "timeout", vcImage, "--kill-after=10s", "15m", "bash", "-c", flyRecoveryStart) != nil {
		return errors.New("cannot start isolated PostgreSQL 18 rehearsal. Check local Docker")
	}
	id := strings.TrimSpace(out.String())
	if !flyRestoreID.MatchString(id) {
		return errors.New("unexpected Docker container inventory")
	}
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if runRecoveryDocker(cleanup, host, nil, nil, "rm", "-fv", id) != nil {
			err = errors.Join(err, fmt.Errorf("inspect failed cleanup of local verification container %s", id))
		}
	}()
	if runRecoveryDocker(ctx, host, nil, nil, "exec", "--user", "postgres", id, "bash", "-ec", "for i in {1..50}; do if pg_isready -q; then exit 0; fi; sleep 1; done; exit 1") != nil {
		return errors.New("local PostgreSQL rehearsal did not start")
	}
	return fn(vcDB{host: host, container: id})
}

func vcProof(before bool) string {
	v := "0"
	if before {
		v = "1"
	}
	return strings.ReplaceAll(strings.TrimSuffix(strings.TrimSpace(flyRecoveryProofSQL), ";"), ":nhub_before", v)
}

func vercelOwnerReady(ctx context.Context, d vercelData) error {
	if !reviewerAddress(d.Admin) {
		return errors.New("invalid Vercel administrative identity")
	}
	host, e := flyLocalDocker(ctx)
	if e != nil {
		return e
	}
	db := vcDB{host: host, remote: d.DatabaseURL}
	row, e := db.run(ctx, "\\set nhub_recovery_admin "+d.Admin+"\nBEGIN READ ONLY;\n"+vcProof(true)+";\nCOMMIT;\n")
	if e != nil {
		return e
	}
	if !recoverySHA.MatchString(strings.TrimSpace(string(row))) {
		return errors.New("sign in to the source Hub with its original GitHub administrator before export")
	}
	return nil
}
