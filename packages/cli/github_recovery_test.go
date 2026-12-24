package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/cookiejar"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestGitHubResumeBeforeProvision(t *testing.T) {
	githubFixtureCLI(t, "live")
	t.Setenv("NHUB_ADMIN_EMAIL", "")
	temp := t.TempDir()
	t.Setenv("PILOT_TEST_MARKER", filepath.Join(temp, "provider-operation"))
	tool := filepath.Join(temp, "provider")
	script := `#!/bin/sh
case "$*" in
  "--version --scope team") echo 54.15.1 ;;
  "blob delete-store --help") echo 'vercel blob delete-store [storeId] --yes' >&2; exit 2 ;;
  *) echo unexpected > "$PILOT_TEST_MARKER"; exit 1 ;;
esac
`
	if err := os.WriteFile(tool, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("NHUB_VERCEL_CLI", tool)
	t.Setenv("NHUB_WRANGLER_CLI", tool)
	p := vercelProject{App: "nhub-" + strings.Repeat("1", 24), ProjectID: "prj_123456", TeamID: "team_123456", Scope: "team"}
	for _, provider := range []string{"vercel", "workers"} {
		t.Run(provider, func(t *testing.T) {
			dir := t.TempDir()
			if err := os.Chmod(dir, 0700); err != nil {
				t.Fatal(err)
			}
			c := &cli{configDir: dir, stderr: io.Discard, stdout: io.Discard}
			args := []string{"--resume", "--app", p.App, "--scope", p.Scope, "--state-dir", dir, "--yes"}
			v := vercelInstall{vercelProject: p, Admin: "owner@example.test", Stage: "reserved"}
			deploy, save, origin := c.deployVercel, v.record, v.origin()
			if provider == "workers" {
				w := cfInstall{cloudflareProject: cloudflareProject{App: p.App, Subdomain: "example", AccountID: strings.Repeat("1", 32)}, Carrier: p, Stage: v.Stage, Admin: v.Admin}
				args = append(args, "--account", w.AccountID, "--subdomain", w.Subdomain)
				deploy, save, origin = c.deployCloudflare, w.record, w.workerURL()
			}
			if err := save(dir); err != nil {
				t.Fatal(err)
			}
			if err := deploy(args); !errors.Is(err, errGitHubReceipt) {
				t.Fatal("missing receipt should block before storage", err)
			}
			if err := reserveGitHub(dir, origin, p.ProjectID, 3); err != nil {
				t.Fatal(err)
			}
			if err := deploy(args); !errors.Is(err, errGitHubReceipt) {
				t.Fatal("wrong owner should block before storage", err)
			}
			if _, err := os.Stat(os.Getenv("PILOT_TEST_MARKER")); !os.IsNotExist(err) {
				t.Fatal("unexpected provider operation")
			}
		})
	}
}

func TestGitHubPublishBudget(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Minute)
	next, stop, err := vcAfterConsent(ctx)
	cancel()
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	end, ok := next.Deadline()
	if !ok || time.Until(end) < 19*time.Minute || time.Until(end) > 20*time.Minute || next.Err() != nil {
		t.Fatal("publishing did not get its own bounded window")
	}
	if _, _, err := vcAfterConsent(ctx); err == nil {
		t.Fatal("ignored cancelled operation")
	}
}

func TestGitHubInterruptedConsent(t *testing.T) {
	const project = "prj_123456"
	origin := "https://nhub-" + strings.Repeat("1", 24) + ".vercel.app"
	original := oauthBrowser
	t.Cleanup(func() { oauthBrowser = original })
	for _, scenario := range []string{"short-budget", "unserved", "opened", "served"} {
		t.Run(scenario, func(t *testing.T) {
			dir := t.TempDir()
			if err := reserveGitHub(dir, origin, project, 2); err != nil {
				t.Fatal(err)
			}
			budget := 16 * time.Minute
			if scenario == "short-budget" {
				budget = 11 * time.Minute
			}
			ctx, cancel := context.WithTimeout(context.Background(), budget)
			defer cancel()
			opened := false
			oauthBrowser = func(address string) {
				opened = true
				if scenario == "opened" || scenario == "served" {
					jar, _ := cookiejar.New(nil)
					client := http.Client{Timeout: 2 * time.Second, Jar: jar}
					res, err := client.Get(address)
					if err != nil || res.StatusCode != 200 {
						t.Fatal("registration page unavailable")
					}
					body, err := io.ReadAll(res.Body)
					res.Body.Close()
					if err != nil {
						t.Fatal(err)
					}
					current, e := readGitHubRegistration(dir, origin, project)
					if e != nil || current.State != "reserved" || strings.Contains(string(body), `name="manifest"`) {
						t.Fatal("merely viewing setup exposed a manifest or spent the reservation")
					}
					if scenario == "served" {
						confirmGitHubStart(t, &client, address, string(body))
					}
				}
				cancel()
			}
			c := cli{stderr: io.Discard}
			_, _, err := c.registerFlyGitHub(ctx, dir, origin, project, 2, false)
			if err == nil || opened != (scenario != "short-budget") {
				t.Fatal("unexpected browser launch or success")
			}
			got, loadErr := readGitHubRegistration(dir, origin, project)
			if loadErr != nil {
				t.Fatal(loadErr)
			}
			if scenario == "served" {
				if got.State != "pending" || !strings.Contains(err.Error(), "GITHUB-RECOVERY.md") || verifyGitHubRetired(t.Context(), dir, origin, project, true) == nil {
					t.Fatal("ambiguous registration must block and require reconciliation")
				}
			} else if got.State != "reserved" || !strings.Contains(err.Error(), "--resume") {
				t.Fatal("unused consent must preserve the original receipt and explain resume")
			}
		})
	}
}

func TestGitHubIdleReadyResume(t *testing.T) {
	original := oauthBrowser
	t.Cleanup(func() { oauthBrowser = original })
	app := "nhub-" + strings.Repeat("1", 24)
	for _, suffix := range []string{".fly.dev", ".vercel.app", ".account.workers.dev"} {
		t.Run(suffix, func(t *testing.T) {
			dir := t.TempDir()
			origin, project := "https://"+app+suffix, "prj_123456"
			if suffix == ".fly.dev" {
				project = ""
			}
			if e := reserveGitHub(dir, origin, project, 2); e != nil {
				t.Fatal(e)
			}
			record := (githubRegistration{Origin: origin}).path(dir)
			before, e := os.Stat(record)
			if e != nil {
				t.Fatal(e)
			}
			oauthBrowser = func(string) { t.Fatal("opened browser with --no-open") }
			var out bytes.Buffer
			c := cli{stdout: io.Discard, stderr: &out}
			// Leave only a short interval to click before the 12-minute
			// reserve. No waiting ten real minutes or creating a live app.
			ctx, stop := context.WithTimeout(t.Context(), 12*time.Minute+400*time.Millisecond)
			defer stop()
			_, _, e = c.registerFlyGitHub(ctx, dir, origin, project, 2, true)
			if e == nil || !strings.Contains(e.Error(), "--resume --app "+app) || !strings.Contains(out.String(), "http://127.0.0.1:") {
				t.Fatal("missing no-open instructions or idle timeout")
			}
			after, e := os.Stat(record)
			if e != nil || !os.SameFile(before, after) || validateGitHubResume(dir, origin, project, "awaiting-github", 2) != nil {
				t.Fatal("idle setup modified a receipt")
			}
			oauthBrowser = func(address string) {
				jar, _ := cookiejar.New(nil)
				client := http.Client{Timeout: 2 * time.Second, Jar: jar}
				res, e := client.Get(address)
				if e != nil {
					t.Fatal("failed to open local readiness")
				}
				page, e := io.ReadAll(res.Body)
				res.Body.Close()
				if e != nil || res.StatusCode != 200 {
					t.Fatal("no readiness page")
				}
				confirmGitHubStart(t, &client, address, string(page))
				got, e := readGitHubRegistration(dir, origin, project)
				if e != nil || got.State != "pending" {
					t.Fatal("manifest delivered without durable handoff")
				}
				stop()
			}
			ctx, stop = context.WithTimeout(t.Context(), 16*time.Minute)
			defer stop()
			_, _, e = c.registerFlyGitHub(ctx, dir, origin, project, 2, false)
			if !errors.Is(e, errGitHubPending) || !errors.Is(validateGitHubResume(dir, origin, project, "awaiting-github", 2), errGitHubPending) {
				t.Fatal("interrupted form must remain blocked")
			}
		})
	}
}
