package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"filippo.io/age"
)

func TestMissingCloudArchive(t *testing.T) {
	p := filepath.Join(t.TempDir(), "absent.age")
	_, e := vcLoad(p, "", strings.Repeat("0", 64), "nhub-"+strings.Repeat("a", 24))
	if e == nil || !strings.Contains(e.Error(), "backup file not found") || strings.Contains(e.Error(), p) {
		t.Fatal("expected specific missing file advice without private path")
	}
}

func TestVercelDataGuard(t *testing.T) {
	valid := "postgresql://nhub:dummy@ep-example.us-east-1.aws.neon.tech/test?sslmode=require&channel_binding=require"
	if _, e := vcCredentials(valid); e != nil {
		t.Fatal(e)
	}
	for _, bad := range []string{strings.Replace(valid, "ep-example.", "ep-example-pooler.", 1), strings.Replace(valid, "neon.tech", "neon.tech.attacker.test", 1), strings.Replace(valid, "dummy", "bad%0A", 1), strings.Replace(valid, "/test", "/test%0A", 1), "", strings.Replace(valid, ".tech/", ".tech:123/", 1), valid + "#invalid"} {
		if _, e := vcCredentials(bad); e == nil {
			t.Fatal("unsafe endpoint accepted")
		}
	}
	a := vcArchive{App: "nhub-" + strings.Repeat("1", 24), Org: "org", ProjectID: "project", Admin: "owner@example.test"}
	d := vercelData{App: "nhub-" + strings.Repeat("2", 24), Org: a.Org, ProjectID: "other", Admin: a.Admin}
	if !a.matchesTarget(d) {
		t.Fatal("valid target refused")
	}
	for _, edit := range []func(*vercelData){
		func(d *vercelData) { d.App = a.App }, func(d *vercelData) { d.ProjectID = a.ProjectID },
		func(d *vercelData) { d.Org = "foreign" }, func(d *vercelData) { d.Admin = "other@example.test" },
	} {
		wrong := d
		edit(&wrong)
		if a.matchesTarget(wrong) {
			t.Fatal("wrong target accepted")
		}
	}
}

// Exercise the same stdin envelope and PostgreSQL certificate verification
// as a direct provider connection, against a loopback-only disposable server.
func TestVercelDataTLS(t *testing.T) {
	if os.Getenv("NHUB_BACKUP_DOCKER") != "1" {
		t.Skip("set NHUB_BACKUP_DOCKER=1 for the isolated TLS test")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
	defer cancel()
	host, err := flyLocalDocker(ctx)
	if err != nil {
		t.Fatal(err)
	}
	start := strings.NewReplacer("--auth-host=reject", "--auth-host=scram-sha-256", `-h ""`, `-h 127.0.0.1 -c ssl=on -c ssl_cert_file=/blobs/public.crt -c ssl_key_file=/blobs/server.pem`).Replace(flyRecoveryStart)
	start = strings.Replace(start, "exec setpriv", `openssl req -x509 -days 1 -newkey rsa:2048 -nodes -subj /CN=localhost -keyout /blobs/server.pem -out /blobs/public.crt >/dev/null 2>&1
chown postgres /blobs/server.pem
chmod 600 /blobs/server.pem
exec setpriv`, 1)
	var out bytes.Buffer
	if runRecoveryDocker(ctx, host, nil, &out, "run", "-d", "--rm", "--network", "none", "--log-driver", "none", "--tmpfs", "/var/lib/postgresql", "--tmpfs", "/tmp", "--tmpfs", "/blobs", "--entrypoint", "timeout", vcImage, "120s", "bash", "-c", start) != nil {
		t.Fatal("TLS fixture startup")
	}
	id := strings.TrimSpace(out.String())
	if !flyRestoreID.MatchString(id) {
		t.Fatal("container ID")
	}
	defer runRecoveryDocker(ctx, host, nil, nil, "rm", "-fv", id)
	run := func(input string, args ...string) (string, error) {
		var b bytes.Buffer
		e := runRecoveryDocker(ctx, host, strings.NewReader(input), &b, append([]string{"exec", "-i", id}, args...)...)
		return strings.TrimSpace(b.String()), e
	}
	pass := randomFlyHex(24)
	if _, err = run("ALTER ROLE postgres PASSWORD '"+pass+"';\n", "bash", "-ec", `for i in {1..30};do if pg_isready -q -U postgres;then exec setpriv --reuid=postgres --regid=postgres --init-groups psql -Xq -v ON_ERROR_STOP=1;fi;sleep 1;done;exit 1`); err != nil {
		t.Fatal("TLS fixture readiness")
	}
	cert, err := run("", "cat", "/blobs/public.crt")
	if err != nil {
		t.Fatal("TLS fixture cert")
	}
	script := "localhost\npostgres\npostgres\n" + pass + "\n" + base64.StdEncoding.EncodeToString([]byte(cert+"\n")) + "\n" + vcSettings + "SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid();\n"
	if got, err := run(script, "bash", "-c", vcRemotePSQL); err != nil || got != "t" {
		t.Fatal("verified TLS envelope failed")
	}
	if _, err := run(strings.Replace(script, "localhost", "127.0.0.1", 1), "bash", "-c", vcRemotePSQL); err == nil {
		t.Fatal("wrong TLS identity accepted")
	}
}

func TestVercelDataDocker(t *testing.T) {
	if os.Getenv("NHUB_BACKUP_DOCKER") != "1" {
		t.Skip("set NHUB_BACKUP_DOCKER=1 for isolated PostgreSQL 18 verification")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Minute)
	defer cancel()
	host, e := flyLocalDocker(ctx)
	if e != nil {
		t.Fatal(e)
	}
	dir := t.TempDir()
	schema, e := os.ReadFile("../core/drizzle/0000_init.sql")
	if e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(filepath.Join(dir, "schema"), schema, 0600); e != nil {
		t.Fatal(e)
	}
	helper := filepath.Join(dir, "helper.cjs")
	code := `const fs=require('node:fs')
const [action,key]=process.argv.slice(2)
const p=__dirname+'/'+process.env.BLOB_READ_WRITE_TOKEN
switch(action){
case 'schema':process.stdout.write(fs.readFileSync(__dirname+'/schema'));break
case 'get':process.stdout.write(fs.readFileSync(p));break
case 'put':fs.writeFileSync(p,fs.readFileSync(0),{flag:'wx'});break
case 'list':process.stdout.write(JSON.stringify(fs.existsSync(p)?['occupied']:[]));break
default:process.exit(1)
}`
	if e = os.WriteFile(helper, []byte(code), 0600); e != nil {
		t.Fatal(e)
	}
	data := make([]byte, vcMaxObject)
	copy(data, []byte("Synthetic binary \\n \n \x00 file"))
	digest := vcSHA(data)
	key := "org_fixture/sha256/" + digest[:2] + "/" + digest[2:4] + "/" + digest
	if e = os.WriteFile(filepath.Join(dir, "source"), data, 0600); e != nil {
		t.Fatal(e)
	}
	d := vercelData{App: "nhub-" + strings.Repeat("a", 24), ProjectID: "prj_source", Org: "org", Admin: "owner@example.test", Helper: helper, BlobToken: "source"}
	dest := d
	dest.App = "nhub-" + strings.Repeat("b", 24)
	dest.ProjectID = "prj_target"
	dest.BlobToken = "target"
	var snapshot *vcArchive
	init := string(schema) + fmt.Sprintf("\nCREATE SCHEMA drizzle; CREATE TABLE drizzle.__drizzle_migrations(id serial PRIMARY KEY, hash text NOT NULL, created_at bigint); INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES('%s',%s);\n", flyBetaLedgerHash, flyBetaLedgerTime) + reconcileFixture +
		fmt.Sprintf("\nINSERT INTO blobs(org_id,sha256,size,media_type,storage_key) SELECT id,'%s',%d,'application/octet-stream','%s' FROM orgs;\n", digest, len(data), key) +
		"UPDATE comments SET body=E'slashes, (tuples), tab\\t, line\\n, end\\n\\\\.\\n, ''quotes'', \"columns\", unicode ✓';\n"
	e = vcWithLocal(ctx, host, func(db vcDB) error {
		if _, err := db.run(ctx, init); err != nil {
			return fmt.Errorf("fixture setup: %w", err)
		}
		var err error
		snapshot, err = vcExport(ctx, db, d)
		if err != nil {
			return fmt.Errorf("export: %w", err)
		}
		if err = os.WriteFile(filepath.Join(dir, "source"), []byte("corrupt"), 0600); err != nil {
			return err
		}
		if _, err = vcExport(ctx, db, d); err == nil {
			return fmt.Errorf("corrupt blob accepted")
		}
		if _, err = db.run(ctx, "UPDATE users SET signed_in_at=NULL;\n"); err != nil {
			return err
		}
		if _, err = vcExport(ctx, db, d); err == nil {
			return fmt.Errorf("ineligible owner accepted")
		}
		return nil
	})
	if e != nil {
		t.Fatal(e)
	}
	t.Log("Snapshot captured 47 tables and a 4 MiB blob. Corruption and signed-out owner refused.")
	identity, e := age.GenerateX25519Identity()
	if e != nil {
		t.Fatal(e)
	}
	id := filepath.Join(dir, "identity")
	if e = os.WriteFile(id, []byte(identity.String()+"\n"), 0600); e != nil {
		t.Fatal(e)
	}
	out := filepath.Join(dir, "backup.age")
	pin, e := snapshot.save(out, identity.Recipient().String())
	if e != nil {
		t.Fatal(e)
	}
	if _, e = snapshot.save(out, identity.Recipient().String()); e == nil {
		t.Fatal("overwrote existing archive")
	}
	if _, e = vcLoad(out, id, strings.Repeat("0", 64), d.App); e == nil {
		t.Fatal("wrong pin accepted")
	}
	if _, e = vcLoad(out, id, pin, dest.App); e == nil {
		t.Fatal("wrong source accepted")
	}
	ciphertext, e := os.ReadFile(out)
	if e != nil {
		t.Fatal(e)
	}
	tampered := out + ".corrupt"
	ciphertext[len(ciphertext)-1] ^= 1
	if e = os.WriteFile(tampered, ciphertext, 0600); e != nil {
		t.Fatal(e)
	}
	if _, e = vcLoad(tampered, id, vcSHA(ciphertext), d.App); e == nil {
		t.Fatal("corrupt age stream accepted")
	}
	var logs bytes.Buffer
	c := cli{stdout: &logs, stderr: &logs, configDir: t.TempDir()}
	retrieved := filepath.Join(t.TempDir(), "from-scheduler.age")
	if e = os.WriteFile(retrieved, ciphertext, 0600); e != nil {
		t.Fatal(e)
	}
	verify := func(source, sha string) int {
		return c.run([]string{"vercel", "verify", "--source-app", source, "--backup", retrieved, "--identity", id, "--sha256", sha})
	}
	if verify(d.App, pin) == 0 {
		t.Fatal("accepted a damaged download")
	}
	ciphertext[len(ciphertext)-1] ^= 1
	if e = os.WriteFile(retrieved, ciphertext, 0600); e != nil {
		t.Fatal(e)
	}
	if verify(dest.App, pin) == 0 || verify(d.App, strings.Repeat("0", 64)) == 0 {
		t.Fatal("CLI accepted a mismatched source or receipt")
	}
	logs.Reset()
	if verify(d.App, pin) != 0 {
		t.Fatal("CLI verification failed in empty settings directory", logs.String())
	}
	if !strings.Contains(logs.String(), "1 blobs, 1 items, 2 versions, 1 comments, 1 approvals") {
		t.Fatal("wrong counts")
	}
	t.Log("CLI vercel verify passed in a fresh profile using a separately retrieved copy and exact --source-app and --sha256. Wrong target, damaged download and incorrect digest refused.")
	a, e := vcLoad(out, id, pin, d.App)
	if e != nil {
		t.Fatal(e)
	}
	e = vcWithLocal(ctx, host, func(db vcDB) error {
		changed := *a
		changed.Proof = strings.Repeat("0", 64)
		script, err := vcImportSQL(&changed)
		if err != nil {
			return err
		}
		if err = vcImport(ctx, db, &changed, script); err == nil {
			return fmt.Errorf("mismatched proof committed")
		}
		script, err = vcImportSQL(a)
		if err != nil {
			return err
		}
		busy := dest
		busy.BlobToken = "source"
		if err = vcRecoverRemote(ctx, db, busy, a, script); err == nil || !strings.Contains(err.Error(), "empty private Blob store") {
			return fmt.Errorf("occupied storage should be refused")
		}
		if err = vcRecoverRemote(ctx, db, dest, a, script); err != nil {
			return err
		}
		if err = vcRecoverRemote(ctx, db, dest, a, script); err == nil {
			return fmt.Errorf("overwrote occupied target")
		}
		return nil
	})
	if e != nil {
		t.Fatal(e)
	}
	t.Log("Fresh target restored and reset after rollback. Second import refused.")
}
