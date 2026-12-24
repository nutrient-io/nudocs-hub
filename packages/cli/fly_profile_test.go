package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"filippo.io/age"
)

func TestFlyProfileCommandsOffline(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("local profiles require POSIX owner checks")
	}
	var output bytes.Buffer
	c := &cli{configDir: t.TempDir(), stdout: &output, stderr: &output, startUpdateCheckFn: func(context.Context) <-chan string { t.Fatal("management command started update check"); return nil }}
	login := filepath.Join(c.configDir, "config.json")
	if err := os.WriteFile(login, []byte("preserve"), 0600); err != nil {
		t.Fatal(err)
	}
	if c.run([]string{"profile", "list"}) != 0 {
		t.Fatalf("profile discovery failed: %s", output.String())
	}
	for _, name := range []string{"status", "reviewers", "backup", "upgrade", "rollback", "remove", "recover"} {
		output.Reset()
		if c.run([]string{name}) == 0 || !strings.Contains(output.String(), "profile") {
			t.Fatalf("%s should require a target: %s", name, output.String())
		}
	}
	cfg, err := os.ReadFile(login)
	if err != nil || string(cfg) != "preserve" {
		t.Fatal("existing login changed")
	}
}

func profileFixture(t *testing.T) (*cli, *managedFly, string, *bytes.Buffer) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixture")
	}
	m, a, ms, vs := opTarget(t)
	if err := m.checkTarget(a, ms, vs); err != nil {
		t.Fatal(err)
	}
	var log bytes.Buffer
	c := &cli{configDir: t.TempDir(), stdout: &log, stderr: &log, startUpdateCheckFn: func(context.Context) <-chan string { t.Fatal("attempted update during management"); return nil }}
	root, e := c.profileDir()
	if e != nil {
		t.Fatal(e)
	}
	return c, &m, root, &log
}

func TestFlyProfileSelectionAndNoSecretPersistence(t *testing.T) {
	c, m, root, log := profileFixture(t)
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	private, err := age.GenerateX25519Identity()
	if err != nil {
		t.Fatal(err)
	}
	if c.saveFlyProfile(root, flyProfile{Name: "test", BackupDir: dir, Recipient: private.String()}, m) == nil {
		t.Fatal("accepted private material")
	}
	profile := flyProfile{Name: "test", BackupDir: dir, Recipient: private.Recipient().String()}
	if err = c.saveFlyProfile(root, profile, m); err != nil {
		t.Fatal(err)
	}
	if c.saveFlyProfile(root, profile, m) == nil {
		t.Fatal("profile overwritten")
	}
	data, err := os.ReadFile(filepath.Join(root, "test.json"))
	if err != nil || strings.Contains(string(data)+log.String(), private.String()) {
		t.Fatal("local storage error")
	}
	if _, _, _, e := c.resolveFlyTarget("remove", nil, true); e == nil {
		t.Fatal("implicit activation")
	}
	if c.run([]string{"profile", "use", "test"}) != 0 {
		t.Fatal(log)
	}
	if c.run([]string{"profile", "list"}) != 0 || !strings.Contains(log.String(), "* test  "+m.Org+"/"+m.App) {
		t.Fatal(log)
	}
	selected, args, _, e := c.resolveFlyTarget("backup", nil, true)
	if e != nil || selected.Volume != m.Volume || selected.Machine != m.Machine || selected.Region != m.Region || selected.App != m.App {
		t.Fatal("target binding")
	}
	opts, e := parse(args, "out recipient")
	if e != nil || opts.get("recipient") != profile.Recipient || filepath.Dir(opts.get("out")) != dir || !strings.HasSuffix(opts.get("out"), ".age") {
		t.Fatal("backup destination")
	}
	for _, action := range []string{"upgrade", "rollback", "remove", "status", "reviewers"} {
		target, _, _, e := c.resolveFlyTarget(action, nil, true)
		if e != nil || target.Org != m.Org || target.App != m.App {
			t.Fatal(action, e)
		}
	}
	if _, _, _, e := c.resolveFlyTarget("reviewers", []string{"add", "unit@example.com", "--apply"}, true); e == nil {
		t.Fatal("scripted implicit change")
	}
	if _, _, _, e := c.resolveFlyTarget("recover", nil, true); e == nil {
		t.Fatal("implicit recovery target")
	}
	if _, _, _, e := c.resolveFlyTarget("recover", []string{"--profile=test"}, true); e != nil {
		t.Fatal(e)
	}
	if _, _, _, e := c.resolveFlyTarget("remove", nil, false); e == nil {
		t.Fatal("explicit long command implicitly used active profile")
	}
	for _, bad := range [][]string{{"--profile", "test", "--app", m.App}, {"--profile", "test", "--profile", "test"}, {"--org", m.Org}, {"--app", m.App}, {"--profile", "../test"}, {"--profile", "missing"}, {"--", "--apply"}} {
		if _, _, _, e := c.resolveFlyTarget("remove", bad, true); e == nil {
			t.Fatal("unsafe target accepted", bad)
		}
	}
	if c.run([]string{"profile", "unset"}) != 0 {
		t.Fatal(log)
	}
	if _, _, _, e := c.resolveFlyTarget("remove", nil, true); e == nil {
		t.Fatal("active profile not cleared")
	}
	if c.run([]string{"backup", "verify", "--keep", "unsafe"}) != 2 || !strings.Contains(log.String(), "cannot retain") {
		t.Fatal(log)
	}
}

func TestFlyProfileRefusesChangedFilesAndTargets(t *testing.T) {
	c, m, root, _ := profileFixture(t)
	if e := c.saveFlyProfile(root, flyProfile{Name: "dev"}, m); e != nil {
		t.Fatal(e)
	}
	selected, _, _, e := c.resolveFlyTarget("status", []string{"--profile", "dev"}, true)
	if e != nil {
		t.Fatal(e)
	}
	_, a, ms, vs := opTarget(t)
	ms[0].ID = "87654321012345"
	vs[0].Attached = ms[0].ID
	if selected.checkTarget(a, ms, vs) == nil {
		t.Fatal("stale pin accepted")
	}
	p := filepath.Join(root, "dev.json")
	if e := os.Chmod(p, 0644); e != nil {
		t.Fatal(e)
	}
	if c.run([]string{"profile", "use", "dev"}) == 0 {
		t.Fatal("accepted public profile")
	}
	if e := os.Rename(p, p+".original"); e != nil {
		t.Fatal(e)
	}
	if e := os.Chmod(p+".original", 0600); e != nil {
		t.Fatal(e)
	}
	if e := os.Symlink(p+".original", p); e != nil {
		t.Fatal(e)
	}
	if _, e := loadFlyProfile(root, "dev"); e == nil {
		t.Fatal("followed symlink")
	}
}

func TestFlyProfileProofStatus(t *testing.T) {
	c, m, root, log := profileFixture(t)
	at := time.Now().UTC()
	p := flyProfile{Name: "sample", App: m.App, ProofDir: root}
	write := func(name string, obj any) {
		b, e := json.Marshal(obj)
		if e != nil {
			t.Fatal(e)
		}
		if e = os.WriteFile(filepath.Join(root, name), b, 0600); e != nil {
			t.Fatal(e)
		}
	}
	write("latest.json", map[string]any{"app": m.App, "sha256": strings.Repeat("1", 64), "id": "id", "folder": "folder", "bytes": 100, "recoverable": true, "created": at.Add(-10 * time.Minute), "verified": at.Add(-8 * time.Minute)})
	write("status.json", map[string]any{"at": at, "result": "verified"})
	write("escrow.json", map[string]any{"app": m.App, "verified": at, "private_vault": true, "offline_kit": false, "independent_restore": false})
	c.flyProofStatus(p, at)
	for _, s := range []string{"transfer verified", "private vault=true", "offline kit=false", "independent restore=false"} {
		if !strings.Contains(log.String(), s) {
			t.Fatal(log.String())
		}
	}
	log.Reset()
	if c.flyProofStatus(p, at.Add(31*time.Hour)) {
		t.Fatal("stale backup passed readiness")
	}
	if !strings.Contains(log.String(), "stale") {
		t.Fatal(log.String())
	}
	log.Reset()
	p.App = "different"
	c.flyProofStatus(p, at)
	if strings.Contains(log.String(), "verified") || !strings.Contains(log.String(), "unknown") {
		t.Fatal(log.String())
	}
}

// Local fake Fly executable and in-memory HTTP responses. No real app calls.
func TestFlyProfileEnrollmentAndStatus(t *testing.T) {
	c, m, _, log := profileFixture(t)
	_, app, ms, vs := opTarget(t)
	vs[0].Scheduled = true
	vs[0].Retention = 14
	dir := t.TempDir()
	t.Setenv("PATH", dir)
	write := func(name string, v any) {
		data, e := json.Marshal(v)
		if e != nil {
			t.Fatal(e)
		}
		if e = os.WriteFile(filepath.Join(dir, name), data, 0600); e != nil {
			t.Fatal(e)
		}
	}
	write("inventory", app)
	write("machines", ms)
	write("volumes", vs)
	script := `#!/bin/sh
set -eu
base=${0%/*}
case "$1 $2" in
 "status --json") /bin/cat "$base/inventory";;
 "machines list") /bin/cat "$base/machines";;
 "volumes list") /bin/cat "$base/volumes";;
 "volumes snapshots") echo '[{"status":"created","created_at":"2026-01-02T00:00:00Z"}]';;
 "ssh console") input=$(/bin/cat)
  case "$input" in
   *"df -Pk"*) echo "17% 1 3";;
   *"pg_database_size"*) if test -e "$base/drift"; then echo "15|f|1024"; else echo "15|t|100"; fi;;
   *) exit 2;;
  esac;;
 "machine start") echo start >> "$base/started";;
 *) exit 3;;
esac`
	if e := os.WriteFile(filepath.Join(dir, "flyctl"), []byte(script), 0700); e != nil {
		t.Fatal(e)
	}
	old := flyHTTP
	defer func() { flyHTTP = old }()
	var frames struct {
		AppOrigin string
		Docs      map[string]struct {
			Body    string
			Headers map[string]string
		}
	}
	raw, e := flyAssets.ReadFile("flyassets/frames.json")
	if e != nil || json.Unmarshal(raw, &frames) != nil {
		t.Fatal("manifest")
	}
	flyHTTP = &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }, Transport: rendererTransport(func(r *http.Request) (*http.Response, error) {
		h := http.Header{}
		status := 200
		body := ""
		switch r.URL.Path {
		case "/healthz":
			body = `{"ok":true}`
		case "/api/me":
			status = 401
		case "/auth/login":
			status = 302
			h.Set("Location", "https://github.com/login/oauth/authorize?state=s&client_id=id&redirect_uri="+m.origin()+"/auth/callback&code_challenge_method=S256")
		default:
			d, ok := frames.Docs[r.URL.Path]
			if !ok {
				t.Fatal(r.URL.Path)
			}
			body = strings.ReplaceAll(d.Body, frames.AppOrigin, m.origin())
			for k, v := range d.Headers {
				h.Set(k, strings.ReplaceAll(v, frames.AppOrigin, m.origin()))
			}
		}
		return &http.Response{StatusCode: status, Header: h, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}
	for _, cmd := range [][]string{{"profile", "add", "example", "--app", m.App, "--org", m.Org}, {"profile", "use", "example"}, {"status"}, {"fly", "status", "--profile", "example"}} {
		if code := c.run(cmd); code != 0 {
			t.Fatal(cmd, code, log.String())
		}
	}
	for _, s := range []string{"17% used", "1 admin(s), 2 reviewer(s)", "2026-01-02", "Database ready", "unknown"} {
		if !strings.Contains(log.String(), s) {
			t.Fatal(log)
		}
	}
	log.Reset()
	if c.run([]string{"status", "--require-backup"}) == 0 || !strings.Contains(log.String(), "no current verified") {
		t.Fatal("missing backup proof did not fail CLI")
	}
	write("drift", true)
	log.Reset()
	if c.run([]string{"status"}) == 0 || strings.Contains(log.String(), "Database ready") {
		t.Fatal("ledger failure reported ready")
	}
	plan := flyPlan{app: m.App, org: m.Org, region: m.Region}
	if e := plan.startCreated(t.Context(), dir); e == nil {
		t.Fatal("requested start on running deployment")
	}
	ms[0].State = "created"
	write("machines", ms)
	if c.run([]string{"fly", "status", "--profile", "example"}) == 0 {
		t.Fatal("ordinary command accepted created state")
	}
	if e := plan.startCreated(t.Context(), dir); e != nil {
		t.Fatal(e)
	}
	*ms[0].Cordoned = true
	write("machines", ms)
	if e := plan.startCreated(t.Context(), dir); e == nil {
		t.Fatal("requested start on cordoned deployment")
	}
	calls, e := os.ReadFile(filepath.Join(dir, "started"))
	if e != nil || string(calls) != "start\n" {
		t.Fatal("wrong start count")
	}
}
