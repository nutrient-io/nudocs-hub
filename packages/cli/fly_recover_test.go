package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"filippo.io/age"
)

func TestFlyRecoveryQuarantineWithoutInventory(t *testing.T) {
	m := backupTarget()
	m.Dir = t.TempDir()
	const saved = "0123456789abcd"
	script := "#!/bin/sh\n[ \"$1 $2 $3 $4 $5\" = \"machine cordon " + saved + " -a " + m.App + "\" ] || exit 1\ntouch cordoned\n"
	if err := os.WriteFile(filepath.Join(m.Dir, "flyctl"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", m.Dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	original := errors.New("inventory failed")
	if err := m.quarantineRecovery(saved, original); !errors.Is(err, original) || strings.Contains(err.Error(), "request failed") {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(m.Dir, "cordoned")); err != nil {
		t.Fatal(err)
	}
}

func TestFlyRecoveryRoute(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		lag := true
		if err := waitRecoveryRoute(t.Context(), true, func(want bool) error {
			if !want {
				t.Fatal("cordon expected")
			}
			if lag {
				lag = false
				return errRecoveryRoutePending
			}
			return nil
		}); err != nil || lag {
			t.Fatal("failed to await cordon", err)
		}
		calls := 0
		if err := waitRecoveryRoute(t.Context(), false, func(want bool) error {
			if want {
				t.Fatal("uncordon expected")
			}
			calls++
			if calls < 3 {
				return errRecoveryRoutePending
			}
			return nil
		}); err != nil || calls != 3 {
			t.Fatal("failed to await uncordon", err)
		}
		fatal := errors.New("target changed")
		calls = 0
		if err := waitRecoveryRoute(t.Context(), false, func(bool) error { calls++; return fatal }); err != fatal || calls != 1 {
			t.Fatal("retried target drift")
		}
		calls = 0
		if err := waitRecoveryRoute(t.Context(), false, func(bool) error { calls++; return errRecoveryRoutePending }); err != errRecoveryRoutePending || calls != 10 {
			t.Fatal("missing bounded timeout")
		}
	})
}

func TestFlyRecoveryGuards(t *testing.T) {
	m := backupTarget()
	src := "nhub-" + strings.Repeat("1", 24)
	hash := strings.Repeat("f", 64)
	args := []string{"--source-app", src, "--sha256", hash, "--backup", "archive.age", "--identity", "key"}
	if _, e := flyRecoverArgs(m, append(args, "--confirm", m.App, "--finalize")); e != nil {
		t.Error("no guarded recovery handoff resume", e)
	}
	if _, e := flyRecoverArgs(m, append(args, "--finalize")); e == nil {
		t.Error("accepted finalize without target confirmation")
	}
	for _, tail := range [][]string{nil, {"--plan"}, {"--confirm", m.App}} {
		if _, e := flyRecoverArgs(m, append(args, tail...)); e != nil {
			t.Fatal(e)
		}
	}
	for _, tail := range [][]string{{"--confirm", src}, {"--confirm", m.App, "--plan"}, {"--confirm", m.App, "--confirm", m.App}, {"--source-app", m.App}, {"--sha256", hash}} {
		if _, e := flyRecoverArgs(m, append(args, tail...)); e == nil {
			t.Fatal("accepted ambiguous args")
		}
	}
	args[1] = m.App
	if _, e := flyRecoverArgs(m, args); e == nil {
		t.Fatal("accepted self-restore")
	}
	args[1] = src
	args[3] = "missing"
	if _, e := flyRecoverArgs(m, args); e == nil {
		t.Fatal("missing trusted digest")
	}
	a := flyArchive{Format: 2, App: src, Org: m.Org, Machine: "abdef0123456", Volume: "vol_12345678901234", Digest: "sha256:" + hash, Image: "registry.fly.io/" + src + ":deployment-x"}
	if e := recoverySource(m, src, a); e != nil {
		t.Fatal(e)
	}
	for _, mutate := range []func(*flyArchive){
		func(a *flyArchive) { a.Volume = m.Volume }, func(a *flyArchive) { a.Machine = m.Machine },
		func(a *flyArchive) { a.Org = "other" }, func(a *flyArchive) { a.Image = "example.test/fake" },
		func(a *flyArchive) { a.App = "nhub-" + strings.Repeat("e", 24) },
	} {
		b := a
		mutate(&b)
		if recoverySource(m, src, b) == nil {
			t.Fatal("wrong source accepted")
		}
	}
}

func TestFlyRecoveryDigest(t *testing.T) {
	m := backupTarget()
	m.Dir = t.TempDir()
	path := filepath.Join(m.Dir, "download.age")
	if e := os.WriteFile(path, []byte("fixture"), 0600); e != nil {
		t.Fatal(e)
	}
	o := options{flags: map[string][]string{"backup": {path}, "sha256": {strings.Repeat("0", 64)}}}
	if _, e := copyRecoveryArchive(m, o); e == nil {
		t.Fatal("accepted tampered download")
	}
	digest, e := flyArchiveHash(path)
	if e != nil {
		t.Fatal(e)
	}
	o.flags["sha256"] = []string{digest}
	saved, e := copyRecoveryArchive(m, o)
	if e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(path, []byte("overwrite"), 0600); e != nil {
		t.Fatal(e)
	}
	if got, e := flyArchiveHash(saved); e != nil || got != digest {
		t.Fatal("archive copy was mutable by original download path")
	}
}

// Run the exact storage protocol through simulated SSH into two disposable
// PostgreSQL containers. Both have no network interfaces beyond loopback.
func TestFlyRecoveryDocker(t *testing.T) {
	if os.Getenv("NHUB_BACKUP_DOCKER") != "1" {
		t.Skip("requires local Docker")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 180*time.Second)
	defer cancel()
	host, e := flyLocalDocker(ctx)
	if e != nil {
		t.Fatal(e)
	}
	t.Setenv("DOCKER_CONTEXT", "")
	t.Setenv("DOCKER_HOST", host)
	docker := func(args ...string) string {
		t.Helper()
		out, e := exec.CommandContext(ctx, "docker", args...).CombinedOutput()
		if e != nil {
			t.Fatalf("test Docker %s: %v", args[0], e)
		}
		return strings.TrimSpace(string(out))
	}
	start := strings.NewReplacer("/var/run/postgresql", "/data/pg", "/blobs", "/data/blobs", "--auth-host=reject", "--auth-host=scram-sha-256", "-h \"\"", "-h 127.0.0.1").Replace(flyRecoveryStart)
	start = "useradd -m node; mkdir -m700 -p /run/nhub; touch /run/nhub/drained; " + start
	t.Setenv("PG_APP", randomFlyHex(32))
	schema, e := os.ReadFile("../core/drizzle/0000_init.sql")
	if e != nil {
		t.Fatal(e)
	}
	sql := func(id, query string) string {
		t.Helper()
		cmd := exec.CommandContext(ctx, "docker", "exec", "-i", "--user", "postgres", id, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-h", "/data/pg", "-U", "postgres", "-d", "hub")
		cmd.Stdin = strings.NewReader(query)
		out, e := cmd.Output()
		if e != nil {
			t.Fatal("sql", e)
		}
		return strings.TrimSpace(string(out))
	}
	fresh := func() string {
		t.Helper()
		id := docker("run", "-d", "--network", "none", "--pull", "never", "--tmpfs", "/data", "--tmpfs", "/var/lib/postgresql/data", "-e", "PGDATA=/data/pg", "-e", "PG_APP", "-e", "ADMIN_EMAILS=owner@example.test", "-e", "GITHUB_ALLOWED_EMAILS=owner@example.test", "-e", "ALLOWED_EMAIL_DOMAINS=example.test", "--entrypoint", "bash", flyRestoreImage, "-ec", start)
		if !flyRestoreID.MatchString(id) {
			t.Fatal("bad container id")
		}
		t.Cleanup(func() {
			closeCtx, stop := context.WithTimeout(context.Background(), 30*time.Second)
			defer stop()
			if runRecoveryDocker(closeCtx, host, nil, nil, "rm", "-fv", id) != nil {
				t.Errorf("could not remove fixture %s", id)
			}
		})
		docker("exec", "--user", "postgres", "-e", "PGHOST=/data/pg", id, "bash", "-ec", flyRecoverySetup)
		sql(id, "ALTER ROLE hub PASSWORD '"+os.Getenv("PG_APP")+"'; SET ROLE hub;\n"+string(schema))
		sql(id, "SET ROLE hub; CREATE SCHEMA drizzle; CREATE TABLE drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint); INSERT INTO drizzle.__drizzle_migrations (hash,created_at) VALUES ('"+fmt.Sprintf("%x", sha256.Sum256(schema))+"',"+flyBetaLedgerTime+");")
		docker("exec", id, "chown", "node:node", "/data/blobs")
		return id
	}
	src, dst := fresh(), fresh()
	sql(src, "SET ROLE hub;\n"+reconcileFixture)
	body := "test file for recovery"
	hash := fmt.Sprintf("%x", sha256.Sum256([]byte(body)))
	dir := "org_abc/sha256/" + hash[:2] + "/" + hash[2:4] + "/"
	sql(src, fmt.Sprintf("INSERT INTO blobs(org_id,sha256,size,media_type,storage_key) SELECT id,'%s',%d,'text/plain','%s' FROM orgs", hash, len(body), dir+hash))
	docker("exec", src, "bash", "-ec", "cd /data/blobs; mkdir -p "+dir+";printf '%s' '"+body+"' >"+dir+hash)
	large := os.Getenv("NHUB_BACKUP_BOUNDARY") == "1"
	if large {
		const target = 250 << 20
		const sizeQuery = "SELECT pg_database_size(current_database()) + coalesce(sum(size),0) FROM blobs"
		var current int64
		if _, e := fmt.Sscan(sql(src, sizeQuery), &current); e != nil || current < 1 || current >= target {
			t.Fatal("unexpected PostgreSQL footprint")
		}
		n := target - current
		digest := docker("exec", src, "bash", "-ec", fmt.Sprintf("head -c %d /dev/urandom > /data/blobs/fixture; sha256sum /data/blobs/fixture|cut -d ' ' -f1", n))
		if !recoverySHA.MatchString(digest) {
			t.Fatal("large test blob digest")
		}
		blob := "org_abc/sha256/" + digest[:2] + "/" + digest[2:4] + "/" + digest
		docker("exec", src, "bash", "-ec", "cd /data/blobs; mkdir -p "+filepath.Dir(blob)+"; mv fixture "+blob)
		sql(src, fmt.Sprintf("INSERT INTO blobs(org_id,sha256,size,media_type,storage_key) SELECT id,'%s',%d,'application/octet-stream','%s' FROM orgs", digest, n, blob))
		if sql(src, sizeQuery) != fmt.Sprint(target) {
			t.Fatal("large source size drifted")
		}
		t.Logf("250 MiB recovery source, including %d random bytes", n)
	}
	started := time.Now()
	secret := filepath.Join(t.TempDir(), "key")
	var out bytes.Buffer
	c := cli{stdout: &out, stderr: io.Discard}
	if e = c.flyBackupKey([]string{"--out", secret}); e != nil {
		t.Fatal(e)
	}
	key, e := readFlyKey(secret)
	if e != nil {
		t.Fatal(e)
	}
	f, e := os.CreateTemp(t.TempDir(), "recovery-*.age")
	if e != nil {
		t.Fatal(e)
	}
	defer f.Close()
	enc, e := age.Encrypt(f, key.Recipient())
	if e != nil {
		t.Fatal(e)
	}
	meta := flyArchive{Format: 2, App: "nhub-" + strings.Repeat("4", 24), Org: "synthetic", Machine: "abcdef12345", Volume: "vol_12345678901234", Digest: "sha256:" + strings.Repeat("a", 64)}
	meta.Image = "registry.fly.io/" + meta.App + "@" + meta.Digest
	meta.Created = time.Now().UTC()
	if e = json.NewEncoder(enc).Encode(meta); e != nil {
		t.Fatal(e)
	}
	dump := exec.CommandContext(ctx, "docker", "exec", "-i", src, "bash", "-s")
	dump.Stdin = strings.NewReader(flyExportScript)
	dump.Stdout = enc
	if e = dump.Run(); e != nil {
		t.Fatal("export", e)
	}
	if e = enc.Close(); e != nil {
		t.Fatal(e)
	}
	meta, e = flyCheckArchive(f, key, nil, false)
	if e != nil {
		t.Fatal("invalid recovery source", e)
	}
	t.Run("plan", func(t *testing.T) {
		target, app, machines, volumes := opTarget(t)
		target.Org, app.Organization.Slug = meta.Org, meta.Org
		machines[0].ImageRef.Labels["io.nudocs.hub.fly-runtime"] = "managed-2"
		if err := target.checkTarget(app, machines, volumes); err != nil {
			t.Fatal(err)
		}
		target.Dir = t.TempDir()
		save := func(name string, b []byte) {
			t.Helper()
			if err := os.WriteFile(filepath.Join(target.Dir, name), b, 0700); err != nil {
				t.Fatal(err)
			}
		}
		for name, row := range map[string]any{"status": app, "machines": machines, "volumes": volumes} {
			b, err := json.Marshal(row)
			if err != nil {
				t.Fatal(err)
			}
			save(name, b)
		}
		save("flyctl", []byte(`#!/bin/bash
set -eu
case "$1 $2" in
  'status --json'|'machines list'|'volumes list') cat "$1";;
  'secrets list') printf '%s\n' '[{"Name":"ADMIN_EMAILS","Digest":"x","Status":"Deployed"},{"Name":"GITHUB_ALLOWED_EMAILS","Digest":"y","Status":"Deployed"},{"Name":"ALLOWED_EMAIL_DOMAINS","Digest":"z","Status":"Deployed"}]';;
  'ssh console')
    while [[ $1 != -C ]]; do shift; done
    case "$2" in
      "env -C "*) cat >/dev/null; cat policy;;
      *" -- inspect'") echo EMPTY;;
      *) touch mutation; exit 1;;
    esac;;
  *) touch mutation; exit 1;;
esac
`))
		t.Setenv("PATH", target.Dir+string(os.PathListSeparator)+os.Getenv("PATH"))
		hash, err := flyArchiveHash(f.Name())
		if err != nil {
			t.Fatal(err)
		}
		// Rehearsal may outlast Fly's idle timeout. Intercept every health
		// request locally and simulate an idle stop during the second plan.
		previous := http.DefaultTransport
		defer func() { http.DefaultTransport = previous }()
		http.DefaultTransport = rendererTransport(func(r *http.Request) (*http.Response, error) {
			if r.URL.String() != target.origin()+"/healthz" {
				return nil, errors.New("unexpected URL")
			}
			if err := os.WriteFile(filepath.Join(target.Dir, "warm"), []byte("ok"), 0600); err != nil {
				return nil, err
			}
			return &http.Response{StatusCode: 200, Body: http.NoBody}, nil
		})
		for _, admin := range []string{"missing@example.test", "owner@example.test"} {
			if admin == "owner@example.test" {
				realDocker, err := exec.LookPath("docker")
				if err != nil {
					t.Fatal(err)
				}
				save("docker", []byte("#!/bin/bash\nif mkdir '"+target.Dir+"/once' 2>/dev/null; then sleep 22; test -f '"+target.Dir+"/warm' || exit 1; fi\nexec '"+realDocker+"' \"$@\"\n"))
			}
			save("policy", []byte(fmt.Sprintf(`{"history":"none","policy":{"admins":%q,"accounts":%q,"domains":"example.test"}}`, admin, admin)))
			out.Reset()
			err := c.flyRecover(ctx, &target, []string{"--plan", "--source-app", meta.App, "--identity", secret, "--backup", f.Name(), "--sha256", hash})
			if _, e := os.Lstat(filepath.Join(target.Dir, "mutation")); !os.IsNotExist(e) || strings.Contains(out.String(), admin) {
				t.Fatal("plan attempted mutation or printed administrator")
			}
			if admin == "missing@example.test" {
				if err == nil || !strings.Contains(err.Error(), "GitHub-bound owner") || strings.Contains(out.String(), "Plan only") {
					t.Errorf("plan failed to reject incompatible owner: %v", err)
				}
			} else if err != nil || !strings.Contains(out.String(), "Plan only") || !strings.Contains(out.String(), "Restored and verified") {
				t.Errorf("plan did not rehearse the compatible archive: %v", err)
			}
		}
	})
	if large {
		t.Logf("export, decrypt, missing-owner refusal and positive Docker reset took %s", time.Since(started))
	}
	m := backupTarget()
	m.Dir = t.TempDir()
	fake := `#!/bin/bash
set -eu
[[ "$1" == ssh ]]
while [[ $1 != -C ]]; do shift; done
exec docker exec -i TARGET bash -c "$2" 2>>"$PWD/test.debug"
`
	if e = os.WriteFile(filepath.Join(m.Dir, "flyctl"), []byte(strings.Replace(fake, "TARGET", dst, 1)), 0700); e != nil {
		t.Fatal(e)
	}
	t.Setenv("PATH", m.Dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	defer func() {
		if t.Failed() {
			b, _ := os.ReadFile(filepath.Join(m.Dir, "test.debug"))
			t.Log(strings.ReplaceAll(string(b), os.Getenv("PG_APP"), "MASKED"))
		}
	}()
	if e = m.inspectEmpty(ctx); e != nil {
		t.Fatal(e)
	}
	sql(dst, "INSERT INTO orgs(id,org_id,name) VALUES('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','NuDocs Hub');")
	if e = m.inspectEmpty(ctx); e != nil {
		t.Fatal("boot org rejected", e)
	}
	t.Run("discard", func(t *testing.T) {
		sql(dst, "INSERT INTO oidc_transactions(state_hash,browser_id_hash,nonce,code_verifier,next_path,expires_at) VALUES('a','b','c','d','/',now());")
		for _, drained := range []bool{false, true} {
			if err := m.inspectDiscard(ctx, drained); err != nil {
				t.Fatal("rejected boot-only target", err)
			}
		}
		for _, change := range []struct{ apply, undo string }{
			{"CREATE TABLE extra(id int)", "DROP TABLE extra"},
			{"CREATE SCHEMA extra; CREATE TABLE extra.hidden(id int)", "DROP SCHEMA extra CASCADE"},
			{"CREATE DATABASE unexpected", "DROP DATABASE unexpected"},
			{"INSERT INTO users(id,org_id,email,display_name) SELECT gen_random_uuid(),id,'exists@example.test','Here' FROM orgs", "DELETE FROM users"},
			{"SET session_replication_role=replica; INSERT INTO agent_tokens(id,org_id,agent_id,name,token_hash,scopes) SELECT gen_random_uuid(),id,gen_random_uuid(),'fixture',repeat('1',64),ARRAY['read'] FROM orgs", "DELETE FROM agent_tokens"},
			{"UPDATE drizzle.__drizzle_migrations SET hash='other'", "UPDATE drizzle.__drizzle_migrations SET hash='" + flyBetaLedgerHash + "'"},
		} {
			sql(dst, change.apply)
			if err := m.inspectDiscard(ctx, true); err == nil {
				t.Fatal("accepted occupied or unknown database")
			}
			sql(dst, change.undo)
		}
		for _, path := range []string{"/data/.hidden", "/data/blobs/other", "/data/nhub-recovery", "/data/.nhub-export.lock", "/data/pg/unknown", "/data/pg/global/hidden"} {
			docker("exec", dst, "bash", "-ec", "echo other > "+path)
			if err := m.inspectDiscard(ctx, true); err == nil {
				t.Fatal("accepted unknown file", path)
			}
			docker("exec", dst, "rm", path)
		}
		docker("exec", dst, "rm", "/run/nhub/drained")
		if err := m.inspectDiscard(ctx, true); err == nil {
			t.Fatal("ignored missing writer shutdown marker")
		}
		docker("exec", dst, "touch", "/run/nhub/drained")
		if err := m.inspectDiscard(ctx, true); err != nil {
			t.Fatal("refused clean target after negative controls", err)
		}
	})
	sql(dst, "UPDATE drizzle.__drizzle_migrations SET hash='unknown';")
	if e = m.inspectEmpty(ctx); e == nil {
		t.Fatal("accepted incompatible schema")
	}
	sql(dst, "UPDATE drizzle.__drizzle_migrations SET hash='"+flyBetaLedgerHash+"';")
	sql(dst, "INSERT INTO users(id,org_id,email,display_name) SELECT gen_random_uuid(),id,'exists@example.test','Already here' FROM orgs;")
	if e = m.inspectEmpty(ctx); e == nil {
		t.Fatal("allowed target with existing user")
	}
	sql(dst, "DELETE FROM users WHERE email='exists@example.test';")
	// Simulate losing every byte of the reconcile input over a transport
	// that still exits successfully. The old count-only check accepted this.
	noOp := fresh()
	broken := strings.Replace(fake, "exec docker exec", `if [[ "$2" == *" -- reconcile'" ]]; then cat >/dev/null; exit 0; fi
exec docker exec`, 1)
	setTransport := func(script, target string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(m.Dir, "flyctl"), []byte(strings.Replace(script, "TARGET", target, 1)), 0700); err != nil {
			t.Fatal(err)
		}
	}
	setTransport(broken, noOp)
	var proof string
	if e = m.stageRecovery(ctx, f, key, meta, strings.Repeat("2", 64), &proof); !errors.Is(e, errRecoveryProof) || proof != "" {
		t.Fatal("successful no-op reconciliation not refused by database proof", e)
	}
	setTransport(fake, dst)
	if !large {
		for _, phase := range []string{"prepare", "database", "reconcile", "activate"} {
			t.Run("disconnect-"+phase, func(t *testing.T) {
				isolated := fresh()
				defer setTransport(fake, dst)
				target := removalTarget()
				target.Org, target.Dir, target.Runtime, target.Revision = meta.Org, m.Dir, "managed-2", managedBase
				hash, err := flyArchiveHash(f.Name())
				if err != nil {
					t.Fatal(err)
				}
				o, err := flyRemovalOptions(target, []string{"--discard-recovery", "--confirm", target.App, "--confirm-volume", target.Volume,
					"--oauth-retired", target.origin() + "/auth/callback", "--source-app", meta.App, "--sha256", hash, "--backup", f.Name(), "--identity", secret})
				if err != nil {
					t.Fatal(err)
				}
				client := &cli{configDir: t.TempDir(), stdout: io.Discard, stderr: io.Discard}
				base := strings.Replace(fake, "[[ \"$1\" == ssh ]]", `if [[ "$1 $2" == 'secrets list' ]]; then
  echo '[{"Name":"ADMIN_EMAILS","Digest":"x","Status":"Deployed"},{"Name":"GITHUB_ALLOWED_EMAILS","Digest":"y","Status":"Deployed"},{"Name":"ALLOWED_EMAIL_DOMAINS","Digest":"z","Status":"Deployed"}]'
  exit
fi
[[ "$1" == ssh ]]`, 1)
				lostReply := strings.Replace(base, "exec docker exec", `if [[ "$2" == *" -- `+phase+`'" ]]; then
  docker exec -i `+isolated+` bash -c "$2" 2>>"$PWD/test.debug"
  exit 1
fi
exec docker exec`, 1)
				setTransport(lostReply, isolated)
				stamps, err := reviewerRevision(ctx, target)
				if err != nil {
					t.Fatal(err)
				}
				intent, err := client.beginRecovery(target, o, stamps)
				if err != nil {
					t.Fatal(err)
				}
				if again, err := client.beginRecovery(target, o, stamps); err != nil || again != intent {
					t.Fatal("lost pre-cordon intent", err)
				}
				stamps["ADMIN_EMAILS"] = "changed"
				if _, err := client.beginRecovery(target, o, stamps); err == nil {
					t.Fatal("accepted changed credentials")
				}
				target.Cordoned = true
				var proof string
				err = target.stageRecovery(ctx, f, key, meta, intent, &proof)
				if phase == "activate" {
					if err != nil {
						t.Fatal(err)
					}
					_, err = target.ssh(ctx, flyRecoveryCommand("activate"), nil)
				}
				if err == nil {
					t.Fatal("missed simulated disconnect")
				}
				if name := docker("exec", isolated, "bash", "-ec", "cut -d' ' -f2 /run/nhub/recovery"); name != phase {
					t.Fatal("wrong failure phase", name)
				}
				setTransport(base, isolated)
				if _, err := target.ssh(ctx, flyRecoveryCommand("failed"), []byte(strings.Repeat("a", 64)+"\n")); err == nil {
					t.Fatal("wrong intent accepted")
				}
				docker("exec", isolated, "touch", "/data/nhub-recovery/other")
				if _, err := target.ssh(ctx, flyRecoveryCommand("failed"), []byte(intent+"\n")); err == nil {
					t.Fatal("accepted unexpected file")
				}
				docker("exec", isolated, "rm", "/data/nhub-recovery/other")
				if phase == "database" {
					docker("exec", isolated, "touch", "/data/pg/unknown")
					if _, err := target.ssh(ctx, flyRecoveryCommand("failed"), []byte(intent+"\n")); err == nil {
						t.Fatal("accepted unexpected PG file")
					}
					docker("exec", isolated, "rm", "/data/pg/unknown")
				}
				testRecoveryDiscard(t, ctx, client, target, o)
				if _, err := target.ssh(ctx, flyRecoveryCommand("failed"), []byte(intent+"\n")); err == nil {
					t.Fatal("replayed sealed cleanup")
				}
			})
		}
	}
	t.Run("failed-prepare", func(t *testing.T) {
		isolated := fresh()
		setTransport(fake, isolated)
		defer setTransport(fake, dst)
		pin := []byte(strings.Repeat("1", 64) + "\n")
		if _, err := m.ssh(ctx, flyRecoveryCommand("prepare"), pin); err != nil {
			t.Fatal(err)
		}
		if got, err := m.ssh(ctx, flyRecoveryCommand("failed"), pin); err != nil || string(got) != "ISOLATED\n" {
			t.Fatal("no guarded cleanup for completed prepare", err)
		}
		docker("exec", isolated, "bash", "-ec", "rm /run/nhub/drained; touch /run/nhub/drained")
		if _, err := m.ssh(ctx, flyRecoveryCommand("failed"), pin); err == nil {
			t.Fatal("accepted new writer session")
		}
	})
	t.Run("handoff", func(t *testing.T) {
		isolated := fresh()
		setTransport(fake, isolated)
		defer setTransport(fake, dst)
		target, app, machines, volumes := opTarget(t)
		target.Org, app.Organization.Slug = meta.Org, meta.Org
		machines[0].ImageRef.Labels["io.nudocs.hub.fly-runtime"] = "managed-2"
		*machines[0].Cordoned = true
		if err := target.checkTarget(app, machines, volumes); err != nil {
			t.Fatal(err)
		}
		target.Dir = m.Dir
		client := &cli{configDir: t.TempDir(), stdout: io.Discard, stderr: io.Discard}
		digest, err := flyArchiveHash(f.Name())
		if err != nil {
			t.Fatal(err)
		}
		args := []string{"--source-app", meta.App, "--sha256", digest, "--backup", f.Name(), "--identity", secret, "--confirm", target.App, "--finalize"}
		o, err := flyRecoverArgs(&target, args)
		if err != nil {
			t.Fatal(err)
		}
		intent, err := client.beginRecovery(&target, o, map[string]string{"ADMIN_EMAILS": "x", "GITHUB_ALLOWED_EMAILS": "y", "ALLOWED_EMAIL_DOMAINS": "z"})
		if err != nil {
			t.Fatal(err)
		}
		var staged string
		if err := m.stageRecovery(ctx, f, key, meta, intent, &staged); err != nil {
			t.Fatal(err)
		}
		if _, err := m.ssh(ctx, flyRecoveryCommand("activate"), nil); err != nil {
			t.Fatal(err)
		}
		pin := []byte(intent + "\n")
		baseline, err := m.ssh(ctx, flyRecoveryCommand("checkpoint"), pin)
		if err != nil || !recoverySHA.Match(bytes.TrimSpace(baseline)) {
			t.Fatal("missing pre-restart recovery fingerprint", err)
		}
		if err := client.saveHandoff(ctx, &target, intent, staged); err != nil {
			t.Fatal(err)
		}
		if got, err := m.ssh(ctx, flyRecoveryCommand("finish"), pin); err != nil || string(got) != "CLOSED\n" {
			t.Fatal("handoff failed", err)
		}
		if _, err := m.ssh(ctx, flyRecoveryCommand("failed"), pin); err == nil {
			t.Fatal("accepted closed handoff")
		}
		save := func(name string, obj any) {
			b, err := json.Marshal(obj)
			if err != nil || os.WriteFile(filepath.Join(m.Dir, name), b, 0600) != nil {
				t.Fatal("inventory fixture")
			}
		}
		save("status", app)
		save("volumes", volumes)
		save("cordoned", machines)
		*machines[0].Cordoned = false
		save("routed", machines)
		// Fail the first restart, first SSH and first uncordon. The only
		// allowed remote operations are handoff proof and routing.
		transport := `#!/bin/bash
set -eu
case "$1 $2" in
  "status --json"|"volumes list") cat "$1";;
  "machines list") if test -f online; then cat routed; else cat cordoned; fi;;
  "secrets list") echo '[{"Name":"ADMIN_EMAILS","Digest":"x","Status":"Deployed"},{"Name":"GITHUB_ALLOWED_EMAILS","Digest":"y","Status":"Deployed"},{"Name":"ALLOWED_EMAIL_DOMAINS","Digest":"z","Status":"Deployed"}]';;
  "machine restart")
    if mkdir restart-failed 2>/dev/null; then exit 1; fi
    docker exec TARGET rm /run/nhub/drained;;
  "machine uncordon")
    if mkdir routing-failed 2>/dev/null; then exit 1; fi
    touch online;;
  "machine cordon") rm -f online;;
  "ssh console")
    while [[ $1 != -C ]]; do shift; done
    case "$2" in
      "node --input-type=module -") cat >/dev/null; if mkdir ssh-failed 2>/dev/null; then exit 1; fi; echo READY;;
      *" -- complete'")
        if mkdir lost-complete 2>/dev/null; then
          docker exec -i TARGET bash -c "$2" >/dev/null 2>>"$PWD/test.debug"
          touch consumed
          exit 1
        fi
        exec docker exec -i TARGET bash -c "$2" 2>>"$PWD/test.debug";;
      *" -- handoff'"|*" -- proof-live'") exec docker exec -i TARGET bash -c "$2" 2>>"$PWD/test.debug";;
      *) touch import-attempt; exit 1;;
    esac;;
  *) touch import-attempt;exit 1;;
esac`
		setTransport(strings.ReplaceAll(transport, "TARGET", isolated), isolated)
		old := flyHTTP
		defer func() { flyHTTP = old }()
		var frames struct {
			AppOrigin string
			Docs      map[string]struct {
				Body    string
				Headers map[string]string
			}
		}
		raw, err := flyAssets.ReadFile("flyassets/frames.json")
		if err != nil || json.Unmarshal(raw, &frames) != nil {
			t.Fatal("manifest")
		}
		signIns := 0
		flyHTTP = &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }, Transport: rendererTransport(func(r *http.Request) (*http.Response, error) {
			header := http.Header{}
			status, body := 200, ""
			switch r.URL.Path {
			case "/healthz":
				body = `{"ok":true}`
			case "/api/me":
				status = 401
			case "/auth/login":
				signIns++
				status = 302
				header.Set("Location", "https://github.com/login/oauth/authorize?state=s&client_id=id&redirect_uri="+target.origin()+"/auth/callback&code_challenge_method=S256")
			default:
				if signIns == 1 {
					return nil, errors.New("renderer unavailable")
				}
				d, ok := frames.Docs[r.URL.Path]
				if !ok {
					t.Fatal("unexpected request")
				}
				body = strings.ReplaceAll(d.Body, frames.AppOrigin, target.origin())
				for k, v := range d.Headers {
					header.Set(k, strings.ReplaceAll(v, frames.AppOrigin, target.origin()))
				}
			}
			return &http.Response{StatusCode: status, Header: header, Body: io.NopCloser(strings.NewReader(body))}, nil
		})}
		resume := func() error {
			if err := target.refresh(ctx); err != nil {
				t.Fatal(err)
			}
			return client.flyRecover(ctx, &target, args)
		}
		for _, marker := range []string{"restart-failed", "routing-failed"} {
			err := resume()
			if _, e := os.Stat(filepath.Join(m.Dir, marker)); e != nil || err == nil {
				t.Fatal(marker, err)
			}
		}
		if err := resume(); err == nil || signIns != 1 {
			t.Fatal("missing renderer failure", err)
		}
		if _, e := os.Stat(filepath.Join(m.Dir, "online")); !os.IsNotExist(e) {
			t.Fatal("not quarantined")
		}
		docker("exec", isolated, "touch", "/data/blobs/unknown")
		if err := resume(); !errors.Is(err, errHandoff) {
			t.Fatal("accepted changed storage", err)
		}
		docker("exec", isolated, "rm", "/data/blobs/unknown")
		sql(isolated, "INSERT INTO oidc_transactions(state_hash,browser_id_hash,nonce,code_verifier,next_path,expires_at) VALUES('tx','b','c','d','/',now()+interval '1 hour');")
		if err := resume(); !errors.Is(err, errRecoveryProof) {
			t.Fatal("accepted active login", err)
		}
		sql(isolated, "UPDATE oidc_transactions SET expires_at=now()-interval '1 hour';")
		if err := resume(); !errors.Is(err, errHandoff) || signIns != 2 {
			t.Fatal("missing lost reply", err)
		}
		if _, e := os.Stat(filepath.Join(m.Dir, "consumed")); e != nil {
			t.Fatal(e)
		}
		completing := client.recoveryPath(&target) + ".completing"
		if e := os.Rename(completing, completing+".saved"); e != nil {
			t.Fatal(e)
		}
		if e := resume(); !errors.Is(e, errHandoff) {
			t.Fatal("accepted missing local proof", e)
		}
		if e := os.Rename(completing+".saved", completing); e != nil {
			t.Fatal(e)
		}
		if err := resume(); err != nil || signIns != 3 {
			t.Fatal("finalization failed", err)
		}
		if _, e := os.Stat(filepath.Join(m.Dir, "import-attempt")); !os.IsNotExist(e) {
			t.Fatal("unexpected recovery write")
		}
		setTransport(fake, isolated)
		if err := target.checkFlyOrphans(ctx); err != nil {
			t.Fatal("completed handoff prevented retirement", err)
		}
	})
	started = time.Now()
	if e = m.stageRecovery(ctx, f, key, meta, strings.Repeat("2", 64), &proof); e != nil {
		t.Fatal(e)
	}
	if e = m.inspectEmpty(ctx); e == nil {
		t.Fatal("accepted partial target")
	}
	if sql(dst, "SELECT count(*) FROM public.users") != "0" {
		t.Fatal("changed applied data before activation")
	}
	if _, e = m.ssh(ctx, flyRecoveryCommand("activate"), nil); e != nil {
		t.Fatal(e)
	}
	if got, e := m.recoveryProof(ctx, "proof-live"); e != nil || got != proof {
		t.Fatal("live proof missing", e)
	}
	pin := []byte(strings.Repeat("2", 64) + "\n")
	if _, err := m.ssh(ctx, flyRecoveryCommand("failed"), pin); err != nil {
		t.Fatal("activated checkpoint missing", err)
	}
	sql(dst, "UPDATE users SET signed_in_at=now() WHERE email='owner@example.test';")
	if _, err := m.ssh(ctx, flyRecoveryCommand("failed"), pin); err == nil {
		t.Fatal("accepted fresh sign-in")
	}
	sql(dst, "UPDATE users SET signed_in_at=NULL WHERE email='owner@example.test';")
	if large {
		t.Logf("250 MiB simulated SSH recovery, staging, activation and proof took %s", time.Since(started))
	}
	sql(dst, "UPDATE org_feature_flags SET enabled=true WHERE flag_key='guest_links';")
	if _, e := m.recoveryProof(ctx, "proof-live"); e == nil {
		t.Fatal("accepted restored guest access")
	}
	sql(dst, "UPDATE org_feature_flags SET enabled=false WHERE flag_key='guest_links';")
	sql(dst, "UPDATE users SET oidc_sub='different' WHERE email='owner@example.test';")
	if got, e := m.recoveryProof(ctx, "proof-live"); e == nil && got == proof {
		t.Fatal("accepted changed owner binding")
	}
	if sql(dst, "SELECT (SELECT count(*) FROM versions),(SELECT count(*) FROM comments),(SELECT count(*) FROM version_approvals),(SELECT count(*) FROM grants),(SELECT count(*) FROM agent_tokens WHERE revoked_at IS NULL)") != "2|1|1|0|0" {
		t.Fatal("restored data incorrect")
	}
	if got := docker("exec", "--user", "node", dst, "cat", "/data/blobs/"+dir+hash); got != body {
		t.Fatal("file mismatch")
	}
	if e = m.inspectEmpty(ctx); e == nil {
		t.Fatal("accepted nonempty target")
	}
	if sql(src, "SELECT (SELECT count(*) FROM grants),(SELECT count(*) FROM agent_tokens WHERE revoked_at IS NULL)") != "3|1" {
		t.Fatal("source changed")
	}
	t.Log("Isolated PostgreSQL, restored v1/v2+comment+approval+blob, previous grants and tokens denied. Rejected no-op, missing owner and changed post-activation access. Source untouched.")
}
