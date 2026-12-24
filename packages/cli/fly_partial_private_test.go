package main

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Reproduce the private-app response observed after an interrupted
// deployment. Both CLI executables and the renderer are local fixtures.
func TestFlyPrivateStagedResume(t *testing.T) {
	c, args, base := partialFlyFixture(t)
	p := sampleDeployment(t)
	gh := filepath.Join(base, "gh")
	body, err := os.ReadFile(gh)
	if err != nil {
		t.Fatal(err)
	}
	created := time.Now().UTC().Truncate(time.Second).Add(-time.Minute)
	body = bytes.ReplaceAll(body, []byte("2025-01-01T00:00:00Z"), []byte(created.Format(time.RFC3339)))
	if err := os.WriteFile(gh, body, 0700); err != nil {
		t.Fatal(err)
	}
	flyFault(t, base, "hold")
	const before = "create marker stage v4 v6 volume"
	if c.deploy(args) == nil || flyWrites(t, base) != before {
		t.Fatal("failure before launch expected")
	}
	if err := os.Remove(filepath.Join(base, "hold")); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"NHUB_GITHUB_CLIENT_ID", "NHUB_GITHUB_CLIENT_SECRET", "NHUB_GITHUB_APP_SLUG", "NHUB_GITHUB_SECURITY_LOG", "NHUB_GITHUB_CREATION_LOG"} {
		t.Setenv(key, "")
	}
	args = append(args, "--resume")
	change := func(scenario string) {
		t.Helper()
		b := bytes.ReplaceAll(body, []byte("scenario=live"), []byte("scenario="+scenario))
		if err := os.WriteFile(gh, b, 0700); err != nil {
			t.Fatal(err)
		}
	}
	change("gone")
	var notes bytes.Buffer
	c.stderr = &notes
	if err := c.deploy(args); err == nil || !strings.Contains(err.Error(), "--confirm-private-callback") || flyWrites(t, base) != before {
		t.Fatalf("expected actionable refusal on a registered private app, got %v", err)
	}
	if !strings.Contains(notes.String(), "Resume reserved Fly app "+p.app) || strings.Contains(notes.String(), "New Fly app") {
		t.Fatal("resume should identify the existing reservation")
	}
	proof := filepath.Join(base, "creation.json")
	line := fmt.Sprintf(`{"action":"integration.create","user_id":2,"application_client_id":"fixture-client-identifier","created_at":%d}`, created.UnixMilli()+123)
	if err := os.WriteFile(proof, []byte(line+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	confirm := append(append([]string{}, args...), "--confirm-private-callback", p.origin()+"/auth/callback")
	refuse := func(argv []string) {
		t.Helper()
		if c.deploy(argv) == nil || flyWrites(t, base) != before {
			t.Fatal("unverified mutation")
		}
	}
	refuse(confirm)
	t.Setenv("NHUB_GITHUB_CREATION_LOG", proof)
	refuse(append([]string{"fly", "--confirm-private-callback", p.origin() + "/auth/callback"}, args[1:len(args)-1]...))
	refuse(args)
	refuse(append(args, "--confirm-private-callback", p.origin()+"/wrong"))
	refuse(append(confirm, "--confirm-private-callback", p.origin()+"/auth/callback"))
	t.Setenv("NHUB_GITHUB_APP_SLUG", "nhub-test-app")
	refuse(confirm)
	t.Setenv("NHUB_GITHUB_APP_SLUG", "")
	retired := filepath.Join(base, "deleted.json")
	if err := os.WriteFile(retired, []byte(strings.NewReplacer("integration.create", "integration.destroy", "user_id", "actor_id").Replace(line)), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("NHUB_GITHUB_SECURITY_LOG", retired)
	refuse(confirm)
	t.Setenv("NHUB_GITHUB_SECURITY_LOG", "")
	// A visible but different app cannot be overridden by a matching log.
	if err := os.WriteFile(gh, bytes.ReplaceAll(body, []byte("fixture-client-identifier"), []byte("another-client-identifier")), 0700); err != nil {
		t.Fatal(err)
	}
	refuse(confirm)
	for _, scenario := range []string{"wrong-owner", "throttled", "proxy", "malformed"} {
		change(scenario)
		refuse(confirm)
	}
	change("gone")
	for _, fault := range []string{"swapped", "replaced", "new-marker", "rotated", "machine", "wrong-type"} {
		flyFault(t, base, fault)
		refuse(confirm)
		if err := os.Remove(filepath.Join(base, fault)); err != nil {
			t.Fatal(err)
		}
	}
	if err := c.deploy(confirm); err != nil || flyWrites(t, base) != before+" deploy" {
		t.Fatalf("confirmed private app resume should deploy once without a second staging or volume, got %v", err)
	}
	if c.deploy(confirm) == nil || flyWrites(t, base) != before+" deploy" {
		t.Fatal("replayed deployment")
	}
}

func TestFlyPrivateCreationEvidence(t *testing.T) {
	p := sampleDeployment(t)
	created := time.Now().UTC().Add(-time.Hour).Truncate(time.Second)
	const client = "fixture-client-identifier"
	g := githubRegistration{Origin: p.origin(), Owner: 2, App: 1, Slug: "nhub-test-app", State: "registered", ClientDigest: vcSHA([]byte(client)), Created: created}
	base := t.TempDir()
	path := filepath.Join(base, "security.json")
	save := func(s string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(s), 0600); err != nil {
			t.Fatal(err)
		}
	}
	row := fmt.Sprintf(`{"action":"integration.create","user_id":2,"application_client_id":"%s","created_at":%d}`, client, created.UnixMilli()+971)
	other := strings.Replace(row, client, "fixture-another-client", 1)
	meta := func(s string) string { return "{" + s + "," + row[1:] }
	nested := fmt.Sprintf(`{"action":"integration.create","created_at":%d,"data":{"actor_id":2,"application_client_id":"%s","integration_id":1}}`, created.UnixMilli(), client)
	for _, valid := range []string{row, nested, "[" + row + "," + other + "]", other + "\n" + row + "\n", strings.Replace(row, "user_id", "actor_id", 1), meta(`"actor_id":2`), meta(`"data":{"application_client_id":"fixture-client-identifier"}`)} {
		save(valid)
		if !g.privateCreation(path) {
			t.Fatal("valid creation proof rejected")
		}
	}
	invalid := map[string]string{
		"duplicate event": row + "\n" + row, "duplicate client key": meta(`"application_client_id":"invalid"`), "duplicate user key": meta(`"user_id":3`), "incomplete stream": row + "\n{", "app ID": meta(`"integration_id":42`), "no owner": strings.Replace(row, "user_id", "other", 1), "null actor": meta(`"actor_id":null`), "conflicting actor": meta(`"actor_id":31`), "conflicting client": meta(`"data":{"application_client_id":"fixture-other-client"}`), "wrong nested account": meta(`"data":{"user_id":17}`), "wrong action": strings.Replace(row, "integration.create", "integration.destroy", 1), "unrelated client": other,
		"mismatched time": strings.Replace(row, fmt.Sprint(created.UnixMilli()+971), fmt.Sprint(created.UnixMilli()+1000), 1), "non-object": row + "\nnull", "large": row + strings.Repeat(" ", 1<<20),
	}
	for name, bad := range invalid {
		save(bad)
		if g.privateCreation(path) {
			t.Fatalf("accepted %s", name)
		}
	}
	save(row)
	link := path + ".link"
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	if g.privateCreation(link) || g.privateCreation("security.json") || g.privateCreation(base) {
		t.Fatal("unexpected proof path")
	}
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatal(err)
	}
	if g.privateCreation(path) {
		t.Fatal("non-private evidence")
	}
	if err := os.Chmod(path, 0600); err != nil {
		t.Fatal(err)
	}
	for _, delta := range []time.Duration{-16 * time.Minute, time.Minute} {
		ts := time.Now().Add(delta)
		if err := os.Chtimes(path, ts, ts); err != nil {
			t.Fatal(err)
		}
		if g.privateCreation(path) {
			t.Fatal("stale or future export")
		}
	}
	g.Created = created.Add(-24 * time.Hour)
	save(strings.Replace(row, fmt.Sprint(created.UnixMilli()+971), fmt.Sprint(g.Created.UnixMilli()), 1))
	if g.privateCreation(path) {
		t.Fatal("old creation accepted")
	}
}

func TestFlyPrivateResumeRejectsPending(t *testing.T) {
	c, args, base := partialFlyFixture(t)
	p := sampleDeployment(t)
	p.accounts, p.domains = nil, nil
	if e := p.validate(nil); e != nil {
		t.Fatal(e)
	}
	lock, err := p.lock(c.configDir)
	if err != nil {
		t.Fatal(err)
	}
	_, err = p.reserve(t.Context(), t.TempDir(), c.configDir, 2, false)
	if closeErr := lock.Close(); closeErr != nil || err != nil {
		t.Fatal(closeErr, err)
	}
	for _, key := range []string{"NHUB_GITHUB_CLIENT_ID", "NHUB_GITHUB_CLIENT_SECRET", "NHUB_GITHUB_APP_SLUG"} {
		t.Setenv(key, "")
	}
	args = append(args, "--resume", "--confirm-private-callback", p.origin()+"/auth/callback")
	before := flyWrites(t, base)
	if c.deploy(args) == nil || flyWrites(t, base) != before {
		t.Fatal("confirmation must not authorize an unregistered setup")
	}
	if _, e := beginGitHub(t.Context(), c.configDir, p.origin(), "", 2); e != nil {
		t.Fatal(e)
	}
	if err := c.deploy(args); err != errGitHubPending || flyWrites(t, base) != before {
		t.Fatal("pending setup continued", err)
	}
}
