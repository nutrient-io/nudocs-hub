package main

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestVercelCommandSafety(t *testing.T) {
	var out bytes.Buffer
	dir := t.TempDir()
	t.Setenv("NHUB_VERCEL_CLI", "/missing")
	t.Setenv("NHUB_ADMIN_EMAIL", "")
	c := cli{stdout: &out, stderr: &out, configDir: dir, startUpdateCheckFn: func(context.Context) <-chan string { t.Fatal("side effect"); return nil }}
	app := "nhub-" + strings.Repeat("a", 24)
	if c.run([]string{"deploy", "vercel", "--plan", "--app", app}) != 0 || !strings.Contains(out.String(), "https://"+app+".vercel.app/auth/callback") {
		t.Fatal(out.String())
	}
	for _, args := range [][]string{
		{"deploy", "vercel", "--app", "wrong", "--plan"},
		{"deploy", "vercel", "--scope", "scope", "--scope", "another", "--plan"},
		{"deploy", "vercel", "--app", app, "--source-app", app, "--plan"},
		{"deploy", "vercel", "--identity", "file", "--plan"},
		{"deploy", "vercel", "--retry-github", "--plan"},
		{"deploy", "vercel", "--retry-github", "--prepare", "--plan"},
		{"deploy", "vercel", "--resume", "--yes"},
		{"vercel", "remove", "--app", app, "--scope", "team", "--yes"},
		{"vercel", "backup", "--app", app, "--scope", "team", "--confirm", app},
	} {
		if c.run(args) == 0 {
			t.Fatal("accepted malformed args", args)
		}
	}
	if files, err := os.ReadDir(dir); err != nil || len(files) != 0 {
		t.Fatal("plan created resources")
	}
	p := vercelInstall{vercelProject: vercelProject{App: app, Scope: "team", TeamID: "team_123456", ProjectID: "prj_123456"}, Stage: "ready", Admin: "owner@example.test"}
	d := filepath.Join(dir, "vercel")
	if err := os.Mkdir(d, 0700); err != nil {
		t.Fatal(err)
	}
	if e := p.record(d); e != nil {
		t.Fatal(e)
	}
	if _, err := loadVC(d, app, "team"); err != nil {
		t.Fatal(err)
	}
	if _, err := loadVC(d, app, "other"); err == nil {
		t.Fatal("changed scope allowed")
	}
	for _, bad := range []string{"https://x.vercel.app", p.origin() + "/", p.origin() + ".example.org", strings.Replace(p.origin(), ".vercel", "-preview.vercel", 1)} {
		if manifestAppOrigin.MatchString(bad) {
			t.Fatal("unsafe origin")
		}
	}
	if !manifestAppOrigin.MatchString(p.origin()) || !strings.HasPrefix(p.frames(), "https://u"+strings.Repeat("a", 24)+"i") {
		t.Fatal("wrong production binding")
	}
	if c.run([]string{"vercel", "remove", "--app", app, "--scope", "team", "--confirm", app}) == 0 {
		t.Fatal("incomplete removal accepted")
	}
	t.Setenv("NODE_OPTIONS", "invalid")
	t.Setenv("GITHUB_TOKEN", "test-only")
	for _, v := range vercelNodeEnv() {
		if strings.HasPrefix(v, "NODE_OPTIONS=") || strings.HasPrefix(v, "GITHUB_TOKEN=") {
			t.Fatal("unsafe helper environment")
		}
	}
}
