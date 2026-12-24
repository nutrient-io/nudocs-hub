package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"testing"
)

func sampleDeployment(t *testing.T) flyPlan {
	t.Helper()
	p := flyPlan{app: "nhub-" + strings.Repeat("a", 24), org: "example", region: "iad", admin: "Owner@Example.test"}
	if err := p.validate([]string{"viewer@sample.test", "owner@example.test"}); err != nil {
		t.Fatal(err)
	}
	return p
}
func TestFlySignInGuidance(t *testing.T) {
	p := sampleDeployment(t)
	var note bytes.Buffer
	c := cli{stderr: &note}
	old := oauthBrowser
	t.Cleanup(func() { oauthBrowser = old })
	var opened []string
	oauthBrowser = func(url string) { opened = append(opened, url) }
	c.flyNextStep(p, true)
	if len(opened) != 0 || !strings.Contains(note.String(), "stay signed out") || strings.Contains(note.String(), "nhub login") {
		t.Fatal("replacement must remain empty", note.String())
	}
	note.Reset()
	c.flyNextStep(p, false)
	if len(opened) != 1 || opened[0] != p.origin()+"/auth/login" || !strings.Contains(note.String(), "nhub login --url "+p.origin()) {
		t.Fatal("normal sign-in guidance missing")
	}
}

func TestFlyPipedDeploymentHelp(t *testing.T) {
	t.Setenv("NHUB_ADMIN_EMAIL", "")
	var log bytes.Buffer
	c := cli{stdout: &log, stderr: &log, configDir: t.TempDir()}
	if c.run([]string{"deploy", "fly", "--save-profile", "team"}) != 2 {
		t.Fatal("expected noninteractive usage error")
	}
	for _, expected := range []string{"terminal", "--org", "NHUB_ADMIN_EMAIL", "--yes", "charges"} {
		if !strings.Contains(log.String(), expected) {
			t.Fatalf("missing %q in %q", expected, log.String())
		}
	}
}

func TestFlyStandalone(t *testing.T) {
	p := sampleDeployment(t)
	dir := t.TempDir()
	if err := p.prepare(dir); err != nil {
		t.Fatal(err)
	}
	checkFlyOverlay(t, dir)
	a, e := flyAssets.ReadFile("flyassets/frames.json")
	b, f := os.ReadFile("../../infra/fly-renderer/frames-v2.json")
	if e != nil || f != nil || !bytes.Equal(a, b) {
		t.Fatal("CLI renderer manifest is stale")
	}
	config := p.config()
	for _, s := range []string{"@", "SESSION_SECRET", "PG_APP", "CLIENT_SECRET", "AUTH_MODE = \"dev\"", "/fixture"} {
		if strings.Contains(config, s) {
			t.Fatal("sensitive or development config")
		}
	}
	if len(p.accounts) != 2 || len(p.domains) != 2 || !strings.Contains(config, p.origin()) {
		t.Fatal("wrong allowlist or origin")
	}
	var steps []string
	testSecret := randomFlyHex(20)
	run := func(stdin string, args ...string) error {
		line := strings.Join(args, " ")
		steps = append(steps, line)
		if strings.Contains(line, testSecret) || strings.Contains(line, "@") {
			t.Fatal("sensitive argv")
		}
		if args[0] == "secrets" {
			if !strings.Contains(stdin, "OIDC_CLIENT_SECRET="+testSecret+"\n") || !strings.Contains(stdin, "GITHUB_ALLOWED_EMAILS=owner@example.test,viewer@sample.test\n") {
				t.Fatal("missing secrets")
			}
		} else if stdin != "" {
			t.Fatal("unexpected stdin")
		}
		return nil
	}
	if p.stage(run, "clientid", testSecret) != nil || p.launch(run) != nil || len(steps) != 2 || !strings.Contains(steps[1], "--ha=false") {
		t.Fatal("provisioning failed")
	}
	n := 0
	if p.launch(func(string, ...string) error { n++; return errors.New("fault") }) == nil || n != 1 {
		t.Fatal("did not stop at first failure")
	}
}
func TestFlyRefuse(t *testing.T) {
	for _, bad := range []string{"*", "a@example.b", "x@test.12", "\nowner@example.test\nADMIN_EMAILS=everyone", "a@a", "name <a@a.io>", "a@bad-.com", "a@a.com,b@b.com"} {
		p := sampleDeployment(t)
		if p.validate([]string{bad}) == nil {
			t.Fatal("accepted malformed address")
		}
	}
	t.Setenv("NHUB_GITHUB_CLIENT_ID", "")
	t.Setenv("NHUB_GITHUB_CLIENT_SECRET", "")
	var out, stderr bytes.Buffer
	c := cli{stdout: &out, stderr: &stderr, configDir: t.TempDir(), startUpdateCheckFn: func(context.Context) <-chan string { t.Fatal("unexpected update check"); return nil }}
	if c.run([]string{"deploy", "fly", "--plan"}) != 0 || !strings.Contains(out.String(), "/auth/callback") {
		t.Fatal("plan failed")
	}
	if c.run([]string{"deploy", "fly", "--app", "../bad", "--plan"}) != 2 {
		t.Fatal("unsafe app")
	}
	if c.run([]string{"deploy", "fly", "--admin", "test@example.test", "--org", "--bad"}) != 2 {
		t.Fatal("bad org")
	}
}

type rendererTransport func(*http.Request) (*http.Response, error)

func TestFlyLockAndEnv(t *testing.T) {
	p := sampleDeployment(t)
	dir := t.TempDir()
	lock, err := p.lock(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if _, e := p.lock(dir); e == nil {
		t.Fatal("overlapping installer accepted")
	}
	for _, key := range []string{"NHUB_GITHUB_CLIENT_SECRET", "HUB_TOKEN", "GITHUB_TOKEN", "FLY_APP"} {
		t.Setenv(key, "fixture")
		if strings.Contains(strings.Join(flyEnv(), "\n"), key+"=fixture") {
			t.Fatal("sensitive environment passed to provider")
		}
	}
}

func (f rendererTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
func TestFlyRejectSubstitutedFrame(t *testing.T) {
	p := sampleDeployment(t)
	old := flyHTTP
	defer func() { flyHTTP = old }()
	flyHTTP = &http.Client{Transport: rendererTransport(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Header: http.Header{"Content-Security-Policy": {"frame-ancestors " + p.origin() + " *"}}, Body: io.NopCloser(strings.NewReader("data-app-origin=\"" + p.origin() + "\""))}, nil
	})}
	if p.checkFrames(context.Background()) == nil {
		t.Fatal("accepted substituted frame")
	}
}
