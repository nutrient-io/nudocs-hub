package main

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestFlyReadinessBoundaries(t *testing.T) {
	for _, size := range []int{flyBetaMaxBytes * 4 / 5, flyBetaMaxBytes*4/5 + 1, flyBetaMaxBytes} {
		if (checkFlyHeadroom([]byte(fmt.Sprintf("15|t|%d\n", size))) == nil) != (size <= flyBetaMaxBytes*4/5) {
			t.Fatal("backup headroom", size)
		}
	}
	for _, size := range []int{flyBetaMaxBytes / 2, flyBetaMaxBytes, flyBetaMaxBytes + 1, flyBetaMaxBytes * 2} {
		if (checkFlyReadiness([]byte(fmt.Sprintf("15|t|%d\n", size)), true) == nil) != (size <= flyBetaMaxBytes) {
			t.Fatal("size policy", size)
		}
	}
	for _, input := range []string{"", "15|t|-1", "15|t|0", "15|t|1\n15|t|1", "16|t|100", "15|t|18446744073709551616", "15|f|16384", "15||16384"} {
		if checkFlyReadiness([]byte(input), false) == nil {
			t.Fatal("invalid result accepted", input)
		}
	}
	dir := t.TempDir()
	if probeFlyOutput(dir) != nil || probeFlyOutput(filepath.Join(dir, "missing")) == nil {
		t.Fatal("path preflight failed")
	}
	entries, e := os.ReadDir(dir)
	if e != nil || len(entries) != 0 {
		t.Fatal("probe leaked")
	}
}

func TestFlyReadinessJournal(t *testing.T) {
	var j struct {
		Entries []struct {
			Tag  string
			When int64
		}
	}
	data, e := os.ReadFile("../core/drizzle/meta/_journal.json")
	if e != nil || json.Unmarshal(data, &j) != nil || len(j.Entries) != 1 || fmt.Sprint(j.Entries[0].When) != flyBetaLedgerTime {
		t.Fatal("requalify the migration family")
	}
	data, e = os.ReadFile("../core/drizzle/" + j.Entries[0].Tag + ".sql")
	if e != nil || fmt.Sprintf("%x", sha256.Sum256(data)) != flyBetaLedgerHash {
		t.Fatal("pinned SQL and ledger differ")
	}
}

func TestFlyReadinessDocker(t *testing.T) {
	if os.Getenv("NHUB_BACKUP_DOCKER") != "1" {
		t.Skip("enable the disposable PostgreSQL fixture")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 90*time.Second)
	defer cancel()
	host, e := flyLocalDocker(ctx)
	if e != nil {
		t.Fatal(e)
	}
	run := func(in string, args ...string) string {
		t.Helper()
		p := exec.CommandContext(ctx, "docker", append([]string{"--host", host}, args...)...)
		p.Stdin = strings.NewReader(in)
		b, e := p.CombinedOutput()
		if e != nil {
			t.Fatalf("isolated %s fixture: %v %s", args[0], e, b)
		}
		return strings.TrimSpace(string(b))
	}
	db := run("", "run", "--pull", "never", "-d", "--network", "none", "--tmpfs", "/data", "--tmpfs", "/var/lib/postgresql/data", "-e", "PGDATA=/data/pg", "--entrypoint", "bash", flyRestoreImage, "-ec", strings.NewReplacer("/var/run/postgresql", "/data/pg", "/blobs", "/data/blobs").Replace(flyRecoveryStart))
	if !flyRestoreID.MatchString(db) {
		t.Fatal("unexpected Docker ID")
	}
	defer run("", "rm", "-fv", db)
	run("", "exec", "--user", "postgres", "-e", "PGHOST=/data/pg", db, "bash", "-ec", flyRecoverySetup)
	sql := func(s string) {
		t.Helper()
		run(s, "exec", "-i", "--user", "postgres", db, "psql", "-Xq", "-h", "/data/pg", "-d", "hub", "-v", "ON_ERROR_STOP=1")
	}
	migration, err := os.ReadFile("../core/drizzle/0000_init.sql")
	if err != nil {
		t.Fatal(err)
	}
	sql("SET ROLE hub;\n" + string(migration) + "\nCREATE SCHEMA drizzle;CREATE TABLE drizzle.__drizzle_migrations(id serial primary key,hash text NOT NULL,created_at bigint);INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES('" + flyBetaLedgerHash + "'," + flyBetaLedgerTime + ");")
	probe := func(want string) {
		t.Helper()
		line := run(flyReadinessScript, "exec", "-i", db, "bash", "-s")
		e := checkFlyReadiness([]byte(line), true)
		if want == "" && e != nil || want != "" && (e == nil || !strings.Contains(e.Error(), want)) {
			t.Fatalf("readiness got %s %v, want %s", line, e, want)
		}
		t.Logf("PG15 readiness %s, verdict %v", line, e)
	}
	probe("")
	sql("INSERT INTO orgs (id,org_id,name) VALUES ('00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000001','Fixture'); INSERT INTO blobs(org_id,sha256,size,media_type,storage_key) VALUES('00000000-0000-4000-8000-000000000001',repeat('0',64),536870912,'text/plain','fixture');")
	probe("256 MiB")
	sql("DELETE FROM blobs;INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES('added',1796864180552);")
	probe("migration ledger")
	sql("DELETE FROM drizzle.__drizzle_migrations WHERE hash='added';UPDATE drizzle.__drizzle_migrations SET hash='changed';")
	probe("migration ledger")
}

func readinessFixture(t *testing.T, row string) (*cli, *managedFly) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("local POSIX fixture")
	}
	m, a, x, v := opTarget(t)
	x[0].ImageRef.Labels["io.nudocs.hub.fly-runtime"] = "managed-2"
	if err := m.checkTarget(a, x, v); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	m.Dir = dir
	put := func(key string, data []byte) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, key), data, 0700); err != nil {
			t.Fatal(err)
		}
	}
	for name, obj := range map[string]any{"status": a, "machines": x, "volumes": v} {
		b, e := json.Marshal(obj)
		if e != nil {
			t.Fatal(e)
		}
		put(name, b)
	}
	put("flyctl", []byte(`#!/bin/sh
case "$1" in
  status|machines|volumes) /bin/cat "$1" ;;
  ssh) input=$(/bin/cat)
       case "$input" in
         *INVENTORY_OK*) echo INVENTORY_OK ;;
         *) /bin/cat result ;;
       esac ;;
  *) echo "unexpected mutation" >mutated; exit 1 ;;
esac
`))
	put("result", []byte(row+"\n"))
	put("docker", []byte("#!/bin/sh\nexit 0\n"))
	t.Setenv("PATH", dir)
	t.Setenv("DOCKER_HOST", "unix:///fixture")
	t.Setenv("DOCKER_CONTEXT", "")
	prev := flyHTTP
	t.Cleanup(func() { flyHTTP = prev })
	flyHTTP = &http.Client{CheckRedirect: prev.CheckRedirect, Transport: rendererTransport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Path != "/healthz" {
			t.Fatal("did not stop before image preparation")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"ok":true}`))}, nil
	})}
	c := &cli{stdout: io.Discard, stderr: io.Discard, configDir: dir}
	if err := os.Mkdir(filepath.Join(dir, "deployments"), 0700); err != nil {
		t.Fatal(err)
	}
	return c, &m
}

func TestFlyRetireNeedsRecoveryOwner(t *testing.T) {
	c, m := readinessFixture(t, "15|t|1024")
	key := filepath.Join(m.Dir, "key")
	if e := c.flyBackupKey([]string{"--out", key}); e != nil {
		t.Fatal(e)
	}
	k, err := readFlyKey(key)
	if err != nil {
		t.Fatal(err)
	}
	err = c.flyRemove(t.Context(), m, []string{"--retire", "--confirm", m.App, "--backup", filepath.Join(m.Dir, "test.age"), "--identity", key, "--recipient", k.Recipient().String()})
	if err == nil || !strings.Contains(err.Error(), "recovery owner") {
		t.Fatalf("expected refusal before cordon for missing owner, got %v", err)
	}
	if _, e := os.Stat(filepath.Join(m.Dir, "mutated")); !os.IsNotExist(e) {
		t.Fatal("unexpected Fly mutation")
	}
	if files, e := os.ReadDir(filepath.Join(m.Dir, "deployments")); e != nil || len(files) != 0 {
		t.Fatal("unexpected retirement receipt")
	}
}

func TestFlyReadinessBeforeChanges(t *testing.T) {
	for _, tt := range []struct{ label, row, reason string }{
		{"over-budget", "15|t|536870912", "256 MiB"},
		{"ledger", "15|f|1024", "migration ledger"},
		{"unsupported", "16|t|1024", "PostgreSQL 15"},
	} {
		for _, action := range []string{"upgrade", "retire"} {
			t.Run(tt.label+"/"+action, func(t *testing.T) {
				c, m := readinessFixture(t, tt.row)
				key := filepath.Join(m.Dir, "key")
				file := filepath.Join(m.Dir, "test.age")
				var err error
				if action == "upgrade" {
					err = c.flyUpgrade(t.Context(), m, "upgrade", []string{"--confirm", m.App, "--identity", key, "--backup", file})
				} else {
					if err = c.flyBackupKey([]string{"--out", key}); err != nil {
						t.Fatal(err)
					}
					k, e := readFlyKey(key)
					if e != nil {
						t.Fatal(e)
					}
					err = c.flyRemove(t.Context(), m, []string{"--retire", "--confirm", m.App, "--backup", file, "--identity", key, "--recipient", k.Recipient().String()})
				}
				if err == nil || !strings.Contains(err.Error(), tt.reason) {
					t.Fatalf("missing fail-closed preflight: %v", err)
				}
				for _, path := range []string{file, filepath.Join(m.Dir, "mutated")} {
					if _, e := os.Lstat(path); !os.IsNotExist(e) {
						t.Fatal("mutated before checks")
					}
				}
			})
		}
	}
}

// Drive the automatic recovery path with simulated provider state. The
// candidate is unhealthy. Only a compatible ledger permits an image swap.
func TestFlyReadinessRollback(t *testing.T) {
	for _, tt := range []struct {
		name                   string
		removePending, replace bool
	}{
		{"restored", true, true},
		{"unchanged", true, false},
		{"unhealthy", false, true},
		{"migrated", false, false},
		{"incompatible-after", false, true},
		{"foreign-image", false, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			row := "15|t|1024"
			if tt.name == "migrated" {
				row = "15|f|1024"
			}
			_, m := readinessFixture(t, row)
			r := flyRollbackRecord{App: m.App, Org: m.Org, Machine: m.Machine, Volume: m.Volume, From: m.Digest, To: "sha256:" + strings.Repeat("b", 64)}
			pending := filepath.Join(m.Dir, "rollback.json.pending")
			if err := persistRollback(pending, r); err != nil {
				t.Fatal(err)
			}
			if tt.name != "unchanged" {
				m.Digest = r.To
			}
			if tt.name == "foreign-image" {
				m.Digest = "sha256:" + strings.Repeat("a", 63) + "c"
			}
			script := `#!/bin/sh
case "$1" in
  status|machines|volumes) /bin/cat "$1" ;;
  ssh) /bin/cat result ;;
  machine)
    echo "$5" >mutated
    if [ -f drift ]; then echo '15|f|1024' >result; fi ;;
  *) exit 1 ;;
esac
`
			if err := os.WriteFile(filepath.Join(m.Dir, "flyctl"), []byte(script), 0700); err != nil {
				t.Fatal(err)
			}
			if tt.name == "incompatible-after" {
				if err := os.WriteFile(filepath.Join(m.Dir, "drift"), nil, 0600); err != nil {
					t.Fatal(err)
				}
			}
			var frames struct {
				AppOrigin string
				Docs      map[string]struct {
					Body    string
					Headers map[string]string
				}
			}
			raw, err := flyAssets.ReadFile("flyassets/frames.json")
			if err != nil || json.Unmarshal(raw, &frames) != nil {
				t.Fatal("missing frames")
			}
			flyHTTP.Transport = rendererTransport(func(q *http.Request) (*http.Response, error) {
				status := 200
				body := ""
				h := http.Header{}
				switch q.URL.Path {
				case "/healthz":
					body = `{"ok":true}`
				case "/api/me":
					if tt.name != "unhealthy" {
						status = 401
					}
				case "/auth/login":
					status = 302
					h.Set("Location", "https://github.com/login/oauth/authorize?state=test&client_id=fixture&code_challenge_method=S256&redirect_uri="+m.origin()+"/auth/callback")
				default:
					doc, ok := frames.Docs[q.URL.Path]
					if !ok {
						t.Fatal("unexpected path")
					}
					bind := func(s string) string { return strings.ReplaceAll(s, frames.AppOrigin, m.origin()) }
					for k, v := range doc.Headers {
						h.Set(k, bind(v))
					}
					body = bind(doc.Body)
				}
				return &http.Response{StatusCode: status, Header: h, Body: io.NopCloser(strings.NewReader(body))}, nil
			})
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			err = m.recoverFlyImage(ctx, r, pending)
			if (err == nil) != tt.removePending {
				t.Fatal("incorrect recovery result", err)
			}
			if _, e := os.Stat(pending); os.IsNotExist(e) != tt.removePending {
				t.Fatal("incorrect pending receipt state")
			}
			b, e := os.ReadFile(filepath.Join(m.Dir, "mutated"))
			if tt.replace {
				if e != nil || strings.TrimSpace(string(b)) != "registry.fly.io/"+m.App+"@"+r.From {
					t.Fatal("expected exact original digest")
				}
			} else if !os.IsNotExist(e) {
				t.Fatal("unexpected rollback")
			}
		})
	}
}
