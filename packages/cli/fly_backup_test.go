package main

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"filippo.io/age"
)

func backupTarget() *managedFly {
	return &managedFly{App: "nhub-" + strings.Repeat("a", 24), Org: "synthetic", Machine: "abcde12345678", Volume: "vol_111111111111", Cordoned: true}
}

func TestFlyBackupNoOverwrite(t *testing.T) {
	var output bytes.Buffer
	c := cli{stdout: &output, stderr: io.Discard}
	path := filepath.Join(t.TempDir(), "identity")
	if e := c.flyBackupKey([]string{"--out", path}); e != nil {
		t.Fatal(e)
	}
	k, e := readFlyKey(path)
	if e != nil || strings.TrimSpace(output.String()) != k.Recipient().String() {
		t.Fatal("expected public recipient only")
	}
	if e := c.flyBackupKey([]string{"--out", path}); e == nil {
		t.Fatal("private key overwritten")
	}
	if x, _ := readFlyKey(path); k.String() != x.String() {
		t.Fatal("private key changed")
	}
	failed := path + ".partial"
	if e := flyNewFile(failed, func(w io.Writer) error { _, _ = w.Write([]byte("discard")); return io.ErrUnexpectedEOF }); e == nil {
		t.Fatal("failed output installed")
	}
	if _, e := os.Stat(failed); !os.IsNotExist(e) {
		t.Fatal("incomplete output left behind")
	}
}

func TestFlyBackupVerification(t *testing.T) {
	k, e := age.GenerateX25519Identity()
	if e != nil {
		t.Fatal(e)
	}
	m := backupTarget()
	m.Digest = "sha256:" + strings.Repeat("a", 64)
	a := flyArchive{1, m.App, m.Org, m.Machine, m.Volume, m.Image, m.Digest, true, time.Now().UTC(), ""}
	var tarball bytes.Buffer
	tw := tar.NewWriter(&tarball)
	body := bytes.Repeat([]byte{0, 1, 2, 3}, 60000)
	hash := fmt.Sprintf("%x", sha256.Sum256(body))
	key := "org_test/sha256/" + hash[:2] + "/" + hash[2:4] + "/" + hash
	if tw.WriteHeader(&tar.Header{Name: key, Size: int64(len(body)), Mode: 0600}) != nil {
		t.Fatal("header")
	}
	if _, e := tw.Write(body); e != nil {
		t.Fatal(e)
	}
	if tw.Close() != nil {
		t.Fatal("tar")
	}
	var archive bytes.Buffer
	seal := func(meta flyArchive) {
		archive.Reset()
		w, e := age.Encrypt(&archive, k.Recipient())
		if e != nil {
			t.Fatal(e)
		}
		if e = json.NewEncoder(w).Encode(meta); e != nil {
			t.Fatal(e)
		}
		if meta.Format == 1 {
			fmt.Fprintln(w, "NHUB1")
			fmt.Fprintln(w, base64.StdEncoding.EncodeToString(append([]byte("PGDMP"), body...)))
			fmt.Fprintln(w, base64.StdEncoding.EncodeToString(tarball.Bytes()))
			fmt.Fprintln(w, "END")
		} else {
			fmt.Fprint(w, strings.Join(manifestWire(t), "\n"))
		}
		if e = w.Close(); e != nil {
			t.Fatal(e)
		}
	}
	path := filepath.Join(t.TempDir(), "file.age")
	check := func(b []byte, target *managedFly, ok bool) {
		t.Helper()
		if e := os.WriteFile(path, b, 0600); e != nil {
			t.Fatal(e)
		}
		f, e := os.Open(path)
		if e != nil {
			t.Fatal(e)
		}
		defer f.Close()
		if _, e := flyCheckArchive(f, k, target, false); (e == nil) != ok {
			t.Fatalf("unexpected verification result %v", e)
		}
	}
	seal(a)
	b := archive.Bytes()
	check(b, nil, true)
	check(b, m, false)
	check(b[:len(b)-1], nil, false)
	check(append(bytes.Clone(b), 0), nil, false)
	b[len(b)/2] ^= 1
	check(b, nil, false)
	a.Format = 2
	seal(a)
	b = archive.Bytes()
	check(b, m, true)
	wrong := *m
	wrong.Volume += "a"
	check(b, &wrong, false)
	wrong = *m
	wrong.Cordoned = false
	check(b, &wrong, false)
	wrong = *m
	wrong.Digest = "sha256:" + strings.Repeat("b", 64)
	check(b, &wrong, false)
	check(b[:len(b)-1], m, false)
	check(append(bytes.Clone(b), 0), m, false)
	b[len(b)/2] ^= 1
	check(b, m, false)
	a.Created = time.Now().Add(-time.Hour)
	seal(a)
	check(archive.Bytes(), m, false)
	check(archive.Bytes(), nil, true)
	f, e := os.Open(path)
	if e != nil {
		t.Fatal(e)
	}
	_, e = flyCheckArchive(f, k, m, true)
	f.Close()
	if e != nil {
		t.Fatal("verified retired archive unexpectedly expired")
	}
	if (&cli{}).verifyRetiredFlyBackup(t.Context(), m, path, "") == nil {
		t.Fatal("live target accepted for release")
	}
	a.Created = time.Now().Add(time.Hour)
	seal(a)
	check(archive.Bytes(), m, false)
}

func TestFlyBackupRejectUnsafeTar(t *testing.T) {
	for _, h := range []*tar.Header{
		{Name: "../../escape"}, {Name: "/absolute"}, {Name: "org/sha256/aa/bb/" + strings.Repeat("a", 64), Typeflag: tar.TypeSymlink, Linkname: "/tmp"},
		{Name: "org/sha256/aa/bb/" + strings.Repeat("a", 64)},
	} {
		var b bytes.Buffer
		w := tar.NewWriter(&b)
		if w.WriteHeader(h) != nil || w.Close() != nil {
			t.Fatal("bad fixture")
		}
		if _, e := flyCheckedTar(&b, io.Discard); e == nil {
			t.Fatal("malformed tar accepted")
		}
	}
}

// Explicit opt-in. Uses only a fresh network-less local Docker database and
// a fake flyctl transporting the real SSH command to that database.
func TestFlyBackupDocker(t *testing.T) {
	if os.Getenv("NHUB_BACKUP_DOCKER") != "1" {
		t.Skip("set NHUB_BACKUP_DOCKER=1 for local recovery drill")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 180*time.Second)
	defer cancel()
	host, e := flyLocalDocker(ctx)
	if e != nil {
		t.Fatal(e)
	}
	docker := func(args ...string) string {
		t.Helper()
		out, e := exec.CommandContext(ctx, "docker", append([]string{"--host", host}, args...)...).CombinedOutput()
		if e != nil {
			t.Fatalf("docker %s: %v", args[0], e)
		}
		return strings.TrimSpace(string(out))
	}
	source := docker("run", "-d", "--network", "none", "--tmpfs", "/data", "--tmpfs", "/var/lib/postgresql/data", "-e", "PGDATA=/data/pg", "--entrypoint", "bash", flyRestoreImage, "-ec", strings.ReplaceAll(strings.ReplaceAll(flyRecoveryStart, "/var/run/postgresql", "/data/pg"), "/blobs", "/data/blobs"))
	if !flyRestoreID.MatchString(source) {
		t.Fatal("source not created")
	}
	defer docker("rm", "-fv", source)
	t.Log("disposable PostgreSQL 15 source", source[:12])
	run := func(sql string) {
		t.Helper()
		p := exec.CommandContext(ctx, "docker", "--host", host, "exec", "-i", "--user", "postgres", source, "psql", "-Xq", "-v", "ON_ERROR_STOP=1", "-h", "/data/pg", "-d", "hub")
		p.Stdin = strings.NewReader(sql)
		if e := p.Run(); e != nil {
			t.Fatal("seed database", e)
		}
	}
	docker("exec", "--user", "postgres", "-e", "PGHOST=/data/pg", source, "bash", "-c", flyRecoverySetup)
	schema, e := os.ReadFile("../core/drizzle/0000_init.sql")
	if e != nil {
		t.Fatal(e)
	}
	run(string(schema))
	org := "00000000-0000-4000-8000-000000000001"
	body := "fictional-blob-canary"
	hash := fmt.Sprintf("%x", sha256.Sum256([]byte(body)))
	key := "org_" + org + "/sha256/" + hash[:2] + "/" + hash[2:4] + "/" + hash
	run(fmt.Sprintf("INSERT INTO orgs(id,org_id,name) VALUES('%s','%s','Canary'); INSERT INTO blobs(org_id,sha256,size,media_type,storage_key) VALUES('%s','%s',%d,'text/plain','%s');", org, org, org, hash, len(body), key))
	docker("exec", source, "bash", "-ec", "cd /data/blobs; mkdir -p "+filepath.Dir(key)+"; printf %s "+body+" > "+key+"; echo scratch > unreferenced")
	m := backupTarget()
	m.Dir = t.TempDir()
	m.Region = "iad"
	target := m.App
	script := `#!/bin/bash
set -eu
case $1 in
 status) echo '{"Name":"APP","Hostname":"APP.fly.dev","Network":"APP","Organization":{"Slug":"synthetic"}}';;
 machines) echo '[{"id":"abcde12345678","instance_id":"instance","updated_at":"now","state":"started","region":"iad","cordoned":true,"image_ref":{"registry":"registry.fly.io","repository":"APP","digest":"sha256:DIGEST"},"config":{"image":"registry.fly.io/APP:local","env":{"APP_ORIGIN":"https://APP.fly.dev","AUTH_MODE":"oidc","OIDC_PROVIDER":"github","MANAGED_FLY_RENDERER":"1","ALLOW_DIRECT_FLY_ORIGIN":"1","CONTENT_ORIGIN_TEMPLATE":"https://{label}.avelyn.app"},"mounts":[{"volume":"vol_111111111111","name":"hubdata","path":"/data","encrypted":true,"size_gb":1}],"services":[{"internal_port":8080}]}}]' ;;
 volumes) echo '[{"id":"vol_111111111111","name":"hubdata","region":"iad","state":"created","attached_machine_id":"abcde12345678","size_gb":1,"encrypted":true}]';;
 ssh) while [[ $1 != -C ]]; do shift; done; exec docker exec -i -e ADMIN_EMAILS=owner@example.test SOURCE bash -c "$2";;
 *) exit 2;;
esac
`
	script = strings.NewReplacer("APP_ORIGIN", "APP_ORIGIN", "APP", target, "DIGEST", strings.Repeat("a", 64), "SOURCE", source).Replace(script)
	if e = os.WriteFile(filepath.Join(m.Dir, "flyctl"), []byte(script), 0700); e != nil {
		t.Fatal(e)
	}
	t.Setenv("PATH", m.Dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	path, keyfile := filepath.Join(m.Dir, "saved.age"), filepath.Join(m.Dir, "identity")
	var output bytes.Buffer
	c := &cli{stdout: &output, stderr: io.Discard, configDir: t.TempDir()}
	if e = c.flyBackupKey([]string{"--out", keyfile}); e != nil {
		t.Fatal(e)
	}
	recipient := strings.TrimSpace(output.String())
	backup := func(path string) error { return c.flyBackup(ctx, m, []string{"--out", path, "--recipient", recipient}) }
	run("CREATE SCHEMA drizzle; CREATE TABLE drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint); INSERT INTO drizzle.__drizzle_migrations (hash,created_at) VALUES ('" + flyBetaLedgerHash + "'," + flyBetaLedgerTime + ");")
	if backup(path+".orphan") == nil {
		t.Fatal("retirement accepted an unclassified file")
	}
	docker("exec", source, "rm", "/data/blobs/unreferenced")
	docker("exec", source, "bash", "-ec", "touch /data/extra")
	if backup(path+".extra") == nil {
		t.Fatal("unexpected extra /data file accepted")
	}
	docker("exec", source, "rm", "/data/extra")
	var warnings bytes.Buffer
	c.stderr = &warnings
	if e = backup(path); e != nil {
		t.Fatal(e)
	}
	if !strings.Contains(warnings.String(), "owner eligibility unconfirmed") {
		t.Fatal("export without a GitHub owner should warn about hosted recovery")
	}
	t.Log("exported encrypted archive from original Hub schema")
	if e = c.verifyFlyBackup(ctx, m, path, keyfile); e != nil {
		t.Fatal(e)
	}
	t.Log("verified disposable restore")
	keep := "nhub-restore-" + randomFlyHex(6)
	if e = c.flyRestore(ctx, []string{"--identity", keyfile, "--backup", path, "--keep", keep}); e != nil {
		t.Fatal(e)
	}
	id := docker("inspect", "--format", "{{.Id}}", keep)
	defer docker("rm", "-fv", id)
	if c.flyRestore(ctx, []string{"--identity", keyfile, "--backup", path, "--keep", keep}) == nil {
		t.Fatal("existing target reused")
	}
	docker("restart", "-t", "15", id)
	docker("exec", "--user", "postgres", id, "bash", "-ec", "for i in {1..15}; do if pg_isready -q; then exit 0; fi; sleep 1; done; exit 1")
	if docker("exec", id, "cat", "/blobs/"+key) != body {
		t.Fatal("wrong restored blob")
	}
	if docker("exec", "--user", "postgres", id, "psql", "-XAtq", "-d", "hub", "-c", "select name from orgs") != "Canary" {
		t.Fatal("wrong restored row")
	}
	if docker("exec", id, "bash", "-ec", "test ! -f /blobs/unreferenced") != "" {
		t.Fatal("unexpected orphan")
	}
	t.Log("retained target refused overwrite, survived restart, matched DB and blob, excluding orphan")
	run("UPDATE orgs SET name='NuDocs Hub'; INSERT INTO users(id,org_id,email,display_name,oidc_issuer,oidc_sub,signed_in_at) SELECT gen_random_uuid(),id,'owner@example.test','Owner','https://github.com','1234',now() FROM orgs;")
	warnings.Reset()
	if e = backup(path + ".bound"); e != nil || strings.Contains(warnings.String(), "owner eligibility unconfirmed") {
		t.Fatal("eligible owner was not verified", e)
	}
	ciphertext, e := os.ReadFile(path + ".bound")
	if e != nil {
		t.Fatal(e)
	}
	receipt, e := c.receiptPath(m.App, fmt.Sprintf("%x", sha256.Sum256(ciphertext)))
	var proof flyExportReceipt
	if e != nil || readPrivateReceipt(receipt, &proof) != nil || !proof.OwnerReadyAtPreflight {
		t.Fatal("missing positive eligibility receipt")
	}
	run("UPDATE users SET signed_in_at=NULL;")
	warnings.Reset()
	if e = backup(path + ".denied"); e != nil || !strings.Contains(warnings.String(), "owner eligibility unconfirmed") {
		t.Fatal("ineligible owner warning missing", e)
	}
	docker("exec", source, "bash", "-ec", "echo trouble > /data/blobs/"+key)
	if e = backup(path + ".bad"); e == nil {
		t.Fatal("accepted broken blob")
	}
	if _, err := os.Stat(path + ".bad"); !os.IsNotExist(err) {
		t.Fatal("partial output committed")
	}
	t.Log("corrupt source refused")
	run("DELETE FROM blobs;")
	docker("exec", source, "rm", "/data/blobs/"+key)
	if e = backup(path + ".empty"); e != nil {
		t.Fatal("empty Hub backup", e)
	}
	if e = c.verifyFlyBackup(ctx, m, path+".empty", keyfile); e != nil {
		t.Fatal("empty Hub verification", e)
	}
	t.Log("empty blob set restores cleanly; retirement refused orphan and unexpected /data files")
	if os.Getenv("NHUB_BACKUP_BOUNDARY") != "1" {
		return
	}
	t0 := time.Now()
	// Measure real PostgreSQL footprint; use a deterministic opaque byte
	// stream for the remaining budget. Tar and age are not compressed.
	getSize := func() int64 {
		s := docker("exec", "--user", "postgres", source, "psql", "-XqAt", "-h", "/data/pg", "-d", "hub", "-c", "SELECT pg_database_size(current_database())+coalesce(sum(size),0) FROM blobs")
		var n int64
		if _, e := fmt.Sscan(s, &n); e != nil {
			t.Fatal(e)
		}
		return n
	}
	n := flyBetaMaxBytes - getSize()
	if n < 220<<20 || n >= flyBetaMaxBytes {
		t.Fatal("unexpected fixture size", n)
	}
	largeHash := docker("exec", source, "bash", "-ec", fmt.Sprintf("truncate -s %d /data/blobs/fixture; sha256sum /data/blobs/fixture|cut -d ' ' -f1", n))
	if !recoverySHA.MatchString(largeHash) {
		t.Fatal("fixture digest")
	}
	largeKey := "org_" + org + "/sha256/" + largeHash[:2] + "/" + largeHash[2:4] + "/" + largeHash
	docker("exec", source, "bash", "-ec", "cd /data/blobs; mkdir -p "+filepath.Dir(largeKey)+"; mv fixture "+largeKey)
	run(fmt.Sprintf("INSERT INTO blobs(org_id,sha256,size,media_type,storage_key) VALUES('%s','%s',%d,'application/octet-stream','%s');", org, largeHash, n, largeKey))
	size := getSize()
	if size != flyBetaMaxBytes {
		t.Fatal("source fixture drifted from exact size", size)
	}
	if err := backup(path + ".limit"); err != nil {
		t.Fatal(err)
	}
	t.Logf("size %d = actual PG database + %d file bytes. Export %s", size, n, time.Since(t0))
	t1 := time.Now()
	if e = c.verifyFlyBackup(ctx, m, path+".limit", keyfile); e != nil {
		t.Fatal(e)
	}
	t.Logf("exact 256 MiB source restore verified in %s", time.Since(t1))
}
