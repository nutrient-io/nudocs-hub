package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestWorkersMigrationRetry(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX node fixture")
	}
	for _, tc := range []struct {
		name    string
		script  string
		calls   int
		success bool
	}{
		{"ready", "exit 0", 1, true},
		{"lost-response", "[ -s \"$1.ok\" ] && exit 0; echo committed > \"$1.ok\"; exit 1", 2, true},
		{"repeated-failure", "exit 1", 2, false},
		{"cancelled", "exit 1", 0, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			t.Setenv("PATH", dir)
			code := "#!/bin/sh\n[ \"$2\" = migrate ] || exit 10\necho x >> \"$1.calls\"\necho \"$DATABASE_URL\" >&2\n" + tc.script + "\n"
			if e := os.WriteFile(filepath.Join(dir, "node"), []byte(code), 0700); e != nil {
				t.Fatal(e)
			}
			var stderr bytes.Buffer
			c := cli{stderr: &stderr}
			d := vercelData{App: cfTestApp, DatabaseURL: "sensitive-fixture", Helper: filepath.Join(dir, "helper.cjs")}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			if tc.calls == 0 {
				cancel()
			}
			err := c.migrateWorkerDB(ctx, d)
			b, _ := os.ReadFile(d.Helper + ".calls")
			if strings.Count(string(b), "x") != tc.calls || (err == nil) != tc.success {
				t.Fatalf("expected %d calls and success %v, observed %d and %v", tc.calls, tc.success, len(b)/2, err == nil)
			}
			if tc.calls == 0 && !errors.Is(err, context.Canceled) {
				t.Fatal("context lost")
			}
			if err != nil && tc.calls > 0 && !strings.Contains(err.Error(), "--resume --app "+d.App) {
				t.Fatal("missing recovery instruction")
			}
			if strings.Contains(stderr.String(), d.DatabaseURL) || err != nil && strings.Contains(err.Error(), d.DatabaseURL) {
				t.Fatal("disclosed provider detail")
			}
		})
	}
}
func TestWorkersConsentDeadline(t *testing.T) {
	p := cfInstall{cloudflareProject: *cfFixture(t).p}
	ctx, cancel := context.WithTimeout(context.Background(), 9*time.Minute)
	defer cancel()
	if e := p.consentWindow(ctx); e == nil || !strings.Contains(e.Error(), "--resume --app "+p.App) {
		t.Fatal("short consent window")
	}
	full, done := context.WithTimeout(context.Background(), 19*time.Minute)
	defer done()
	if e := p.consentWindow(full); e != nil {
		t.Fatal(e)
	}
}
func TestWorkersMigrationErrors(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixture")
	}
	for _, tc := range []struct {
		code, category string
		retry          bool
	}{{"70", "ledger", false}, {"71", "connection", true}, {"72", "timed out", true}, {"73", "SQL", false}} {
		cmd := exec.Command("/bin/sh", "-c", "exit "+tc.code)
		msg, again := workerMigrationFailure(cmd.Run(), false)
		if !strings.Contains(msg, tc.category) || again != tc.retry {
			t.Fatal(tc.code, msg)
		}
	}
}
func TestWorkersCancelMigrationBackoff(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixture")
	}
	dir := t.TempDir()
	t.Setenv("PATH", dir)
	if e := os.WriteFile(filepath.Join(dir, "node"), []byte("#!/bin/sh\nexit 71\n"), 0700); e != nil {
		t.Fatal(e)
	}
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	c := cli{stderr: stopOnMessage{stop}}
	if e := c.migrateWorkerDB(ctx, vercelData{App: cfTestApp}); !errors.Is(e, context.Canceled) {
		t.Fatal(e)
	}
}

type stopOnMessage struct{ cancel context.CancelFunc }

func (s stopOnMessage) Write(b []byte) (int, error) { s.cancel(); return len(b), nil }
