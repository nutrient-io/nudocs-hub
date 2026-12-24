package main

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestGitHubAttestationAloneCannotRetireWorkers(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	c := cli{stdout: io.Discard, stderr: io.Discard, configDir: t.TempDir()}
	p := cfInstall{
		cloudflareProject: cloudflareProject{App: "nhub-" + strings.Repeat("1", 24), Subdomain: "example"},
		Carrier:           vercelProject{ProjectID: "prj_test"},
		Stage:             "removing",
	}
	o, err := parse([]string{"--confirm", p.App, "--confirm-project", p.Carrier.ProjectID, "--writers-stopped", "--oauth-retired", p.workerURL() + "/auth/callback", "--discard-empty"}, "confirm confirm-project writers-stopped! oauth-retired discard-empty!")
	if err != nil {
		t.Fatal(err)
	}
	if err := c.retireWorkers(t.Context(), &p, o, t.TempDir()); err == nil || !strings.Contains(err.Error(), "GitHub") {
		t.Fatalf("accepted callback attestation without independent GitHub evidence and advanced into retirement: %v", err)
	}
}

// Exercise the actual subprocess boundary. Do not pass real gh credentials
// to a fixture or expose any account data in test output.
func githubFixtureCLI(t *testing.T, scenario string) {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("PATH", dir)
	t.Setenv("GH_TOKEN", "")
	t.Setenv("GITHUB_TOKEN", "")
	t.Setenv("NHUB_GITHUB_CLIENT_SECRET", rand.Text())
	script := `#!/bin/sh
set -eu
test "$1 $2 $3 $4 $5 $6" = "api --hostname github.com --method GET --include"
test -z "${NHUB_GITHUB_CLIENT_SECRET:-}"
echo private-diagnostic >&2
scenario=` + scenario + `
reply() {
  printf 'HTTP/2.0 %s\r\nX-GitHub-Request-Id: test\r\n\r\n%s\n' "$1" "$2"
  test "$1" = 200
}
case "$9" in
  user)
    if test "$scenario" = wrong-owner; then reply 200 '{"id":3,"type":"User"}'; else reply 200 '{"id":2,"type":"User"}'; fi ;;
  user/emails?per_page=100)
    case "$scenario" in
      no-scope) reply 404 '{"message":"Not Found"}' ;;
      unverified) reply 200 '[{"email":"owner@example.test","primary":true,"verified":false}]' ;;
      *) reply 200 '[{"email":"owner@example.test","primary":true,"verified":true},{"email":"other@example.test","primary":false,"verified":true}]' ;;
    esac ;;
  apps/nhub-test-app)
    case "$scenario" in
      gone|wrong-owner) reply 404 '{"message":"Not Found"}' ;;
      live) reply 200 '{"id":1,"owner":{"id":2,"type":"User"},"slug":"nhub-test-app","client_id":"fixture-client-identifier","external_url":"https://nhub-lab.fly.dev","created_at":"2025-01-01T00:00:00Z"}' ;;
      throttled) reply 403 '{"message":"rate limited"}' ;;
      proxy) printf 'HTTP/2.0 404\n\n{"message":"Not Found"}'; exit 1 ;;
      malformed) reply 404 '{"message":"Not Found"}{}' ;;
      *) exit 1 ;;
    esac ;;
  *) exit 1 ;;
esac
`
	if err := os.WriteFile(filepath.Join(dir, "gh"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
}

func TestGitHubOwnerAndExistingApp(t *testing.T) {
	for _, tc := range []struct {
		scenario, admin string
		allowed         bool
	}{
		{"live", "Owner@example.test", true},
		{"live", "", true},
		{"live", "other@example.test", false},
		{"unverified", "owner@example.test", false},
		{"no-scope", "owner@example.test", false},
	} {
		githubFixtureCLI(t, tc.scenario)
		id, err := githubOwner(t.Context(), tc.admin)
		if (err == nil) != tc.allowed || err == nil && id != 2 || err != nil && (strings.Contains(err.Error(), "@") || strings.Contains(err.Error(), "private-diagnostic")) {
			t.Fatal("invalid preflight decision or sensitive diagnostic")
		}
	}
	githubFixtureCLI(t, "live")
	t.Setenv("NHUB_GITHUB_APP_SLUG", "nhub-test-app")
	if _, err := existingGitHubApp(t.Context(), testFlyOrigin, 2, "fixture-client-identifier"); err != nil {
		t.Fatal(err)
	}
	if _, err := existingGitHubApp(t.Context(), testFlyOrigin, 2, rand.Text()); err == nil {
		t.Fatal("accepted the wrong preconfigured client")
	}
}

func TestGitHubWrongAdminStopsBeforeFly(t *testing.T) {
	githubFixtureCLI(t, "live")
	t.Setenv("NHUB_GITHUB_CLIENT_ID", "")
	t.Setenv("NHUB_GITHUB_CLIENT_SECRET", "")
	var output bytes.Buffer
	c := cli{configDir: t.TempDir(), stdout: &output, stderr: &output}
	if c.run([]string{"deploy", "fly", "--org", "example", "--admin", "other@example.test", "--yes"}) == 0 || !strings.Contains(output.String(), "verified primary") || strings.Contains(output.String(), "@") {
		t.Fatal("owner mismatch did not stop deployment before provider access or leaked an address")
	}
}

func TestGitHubActivationRejectsDifferentClient(t *testing.T) {
	p := sampleDeployment(t)
	original := flyHTTP
	t.Cleanup(func() { flyHTTP = original })
	id := rand.Text()
	for _, param := range []string{id, rand.Text(), id + "&client_id=" + rand.Text()} {
		flyHTTP = &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }, Transport: rendererTransport(func(r *http.Request) (*http.Response, error) {
			if r.URL.Path == "/api/me" {
				return &http.Response{StatusCode: 401, Body: http.NoBody}, nil
			}
			if r.URL.Path == "/auth/login" {
				location := "https://github.com/login/oauth/authorize?state=x&code_challenge_method=S256&redirect_uri=" + p.origin() + "/auth/callback&client_id=" + param
				return &http.Response{StatusCode: 302, Header: http.Header{"Location": {location}}, Body: http.NoBody}, nil
			}
			return &http.Response{StatusCode: 500, Body: http.NoBody}, nil
		})}
		err := checkManagedSignIn(t.Context(), p.origin(), p.frame(), vcSHA([]byte(id)))
		if err == nil || errors.Is(err, errManagedFrameBinding) != (param == id) {
			t.Fatal("only the sole registered client should reach the frame check")
		}
	}
}

func TestGitHubRegistrationAndRetirement(t *testing.T) {
	name := "nhub-" + strings.Repeat("1", 24)
	for _, domain := range []string{"fly.dev", "vercel.app", "example.workers.dev"} {
		t.Run(domain, func(t *testing.T) {
			ctx := t.Context()
			dir := t.TempDir()
			origin, project := "https://"+name+"."+domain, "prj_123456"
			if domain == "fly.dev" {
				project = ""
			}
			verify := func(unpublished bool) error {
				return verifyGitHubRetired(ctx, dir, origin, project, unpublished)
			}
			t.Setenv("NHUB_GITHUB_SECURITY_LOG", "")
			if verify(true) == nil || reserveGitHub(dir, origin, project, 2) != nil || reserveGitHub(dir, origin, project, 2) == nil {
				t.Fatal("legacy receipt, creation or replacement safety")
			}
			if verify(false) == nil || (verify(true) == nil) != (project != "") {
				t.Fatal("never-started evidence only applies to an unpublished project")
			}
			pending, err := beginGitHub(ctx, dir, origin, project, 2)
			if err != nil || verify(true) == nil {
				t.Fatal("interrupted handoff must block release")
			}
			if _, err := beginGitHub(ctx, dir, origin, project, 2); err == nil {
				t.Fatal("second registration would lose track of a previous callback")
			}
			app := githubApp{ID: 1, Owner: githubAccount{ID: 3, Type: "User"}, Slug: "nhub-test-app", ClientID: rand.Text(), ExternalURL: origin, Created: time.Now().Add(-time.Minute)}
			if pending.capture(dir, app, app.ClientID) == nil {
				t.Fatal("accepted a different browser owner")
			}
			app.Owner.ID = 2
			if err := pending.capture(dir, app, app.ClientID); err != nil {
				t.Fatal(err)
			}
			record, err := os.ReadFile(pending.path(dir))
			if err != nil || strings.Contains(string(record), app.ClientID) || strings.Contains(string(record), "@") || verify(true) == nil {
				t.Fatal("receipt retained sensitive details or skipped retirement checks")
			}
			if verifyGitHubRetired(ctx, dir, origin, "wrong-project", true) == nil {
				t.Fatal("wrong project")
			}
			path := filepath.Join(t.TempDir(), "security.json")
			t.Setenv("NHUB_GITHUB_SECURITY_LOG", path)
			event := githubDestroyEvent{Action: "integration.destroy", ActorID: 2, Created: time.Now().UnixMilli(), ClientID: app.ClientID}
			write := func(events ...githubDestroyEvent) {
				t.Helper()
				data, err := json.Marshal(events)
				if err != nil || os.WriteFile(path, data, 0600) != nil {
					t.Fatal("write filtered export")
				}
			}
			githubFixtureCLI(t, "gone")
			for _, change := range []func(*githubDestroyEvent){
				func(e *githubDestroyEvent) { e.Action = "integration_installation.destroy" },
				func(e *githubDestroyEvent) { e.Action = "integration.update" },
				func(e *githubDestroyEvent) { e.ActorID++ },
				func(e *githubDestroyEvent) { e.Created = app.Created.UnixMilli() - 1 },
				func(e *githubDestroyEvent) { e.Created += 3600000 },
				func(e *githubDestroyEvent) { e.ClientID = rand.Text() },
				func(e *githubDestroyEvent) { e.Data.ClientID = rand.Text() },
			} {
				bad := event
				change(&bad)
				write(bad)
				if verify(false) == nil {
					t.Fatal("an unrelated event and a missing slug allowed release")
				}
			}
			write(event, event)
			if verify(false) == nil {
				t.Fatal("accepted ambiguous events")
			}
			write(event)
			for _, scenario := range []string{"live", "wrong-owner", "throttled", "proxy", "malformed", "offline", "gone"} {
				githubFixtureCLI(t, scenario)
				if err := verify(false); (err == nil) != (scenario == "gone") {
					t.Fatalf("unexpected decision for %s: %v", scenario, err)
				}
			}
			event.Data.ClientID, event.ClientID = event.ClientID, ""
			write(event)
			if err := verify(false); err != nil {
				t.Fatal("nested personal export rejected", err)
			}
			if os.Chmod(path, 0644) != nil || verify(false) == nil {
				t.Fatal("accepted readable security log")
			}
		})
	}
}
