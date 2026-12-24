package main

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestVercelBlobRemoveNeedsGitHubProof(t *testing.T) {
	p, dir := vcRemovalFixture(t)
	v := vercelInstall{vercelProject: p, Admin: "owner@example.test", Stage: "ready"}
	state := t.TempDir()
	if err := os.Chmod(state, 0700); err != nil {
		t.Fatal(err)
	}
	if err := v.record(state); err != nil {
		t.Fatal(err)
	}
	c := cli{stdout: io.Discard, stderr: io.Discard}
	remove := func() error {
		return c.vercel([]string{"remove", "--state-dir", state, "--app", v.App, "--scope", v.Scope, "--confirm", v.App, "--confirm-project", v.ProjectID, "--writers-stopped", "--oauth-retired", v.origin() + "/auth/callback", "--discard-empty"})
	}
	if err := remove(); !errors.Is(err, errGitHubReceipt) {
		t.Fatal("accepted callback text alone", err)
	}
	if err := reserveGitHub(state, v.origin(), v.ProjectID, 123); err != nil {
		t.Fatal(err)
	}
	if err := remove(); !errors.Is(err, errGitHubReceipt) {
		t.Fatal("accepted unused receipt on deployed project", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "deletion")); !os.IsNotExist(err) {
		t.Fatal("attempted deletion")
	}
}

func TestVercelBlobPreflight(t *testing.T) {
	for _, tc := range []struct{ flag, version, want string }{
		{"version", "66.1.0", "54.15.1"},
		{"version", "54.15.1\nfixture-only", "54.15.1"},
		{"no-yes", "", "54.15.1"},
		{"wrong-detail", "", "Blob"},
		{"extra-link", "", "Blob"},
		{"deny-connections", "", "Blob"},
	} {
		t.Run(tc.flag, func(t *testing.T) {
			p, dir := vcRemovalFixture(t)
			if err := os.WriteFile(filepath.Join(dir, tc.flag), []byte(tc.version), 0600); err != nil {
				t.Fatal(err)
			}
			if tc.version == "66.1.0" {
				if err := p.verify(t.Context()); err != nil {
					t.Fatal("status/backup verification must remain available", err)
				}
			}
			err := p.remove(t.Context(), func() error { t.Fatal("checkpoint before preflight"); return nil })
			if err == nil || !strings.Contains(err.Error(), tc.want) || strings.Contains(err.Error(), "fixture-only") {
				t.Fatal("expected sanitized preflight error", err)
			}
			for _, name := range []string{"deletion", "attached"} {
				if _, err := os.Stat(filepath.Join(dir, name)); !os.IsNotExist(err) {
					t.Fatal("provider changed", name)
				}
			}
		})
	}
}

func TestVercelBlobResume(t *testing.T) {
	for _, step := range []string{"refuse-blob", "fail-disconnect-blob", "fail-remove-blob"} {
		t.Run(step, func(t *testing.T) {
			p, dir := vcRemovalFixture(t)
			flag := filepath.Join(dir, step)
			if err := os.WriteFile(flag, nil, 0600); err != nil {
				t.Fatal(err)
			}
			plan := vcRetirePlan{mode: "archive", archive: &vcArchive{Created: time.Now()}, digest: strings.Repeat("a", 64)}
			var saved *vcRetirement
			save := func() error { saved = p.Retirement; return nil }
			err := p.retire(t.Context(), save, plan, vcTestChecks)
			if err == nil || saved == nil || saved.Intent != "blob" || !strings.Contains(err.Error(), "Blob") || strings.Contains(err.Error(), "fixture-only") {
				t.Fatal("lost Blob checkpoint or missing safe recovery hint", err)
			}
			if _, err := os.Stat(filepath.Join(dir, "removed")); !os.IsNotExist(err) {
				t.Fatal("project removed after uncertain result")
			}
			p.Retirement = saved
			if step == "refuse-blob" {
				if err := os.Remove(flag); err != nil {
					t.Fatal(err)
				}
			}
			if step == "fail-disconnect-blob" {
				wrong := plan
				wrong.digest = strings.Repeat("d", 64)
				if err := p.retire(t.Context(), save, wrong, vcTestChecks); err == nil {
					t.Fatal("accepted substituted archive")
				}
				if _, err := os.Stat(filepath.Join(dir, "attached")); !os.IsNotExist(err) {
					t.Fatal("reconnected on invalid receipt")
				}
			}
			if err := p.retire(t.Context(), save, plan, vcTestChecks); err != nil || saved.Intent != "routes" {
				t.Fatal("resume failed", err)
			}
			if _, err := os.Stat(filepath.Join(dir, "attached")); (err == nil) != (step == "fail-disconnect-blob") {
				t.Fatal("wrong reattachment decision")
			}
		})
	}
}

func TestVercelBlobLateConnection(t *testing.T) {
	p, dir := vcRemovalFixture(t)
	if err := os.WriteFile(filepath.Join(dir, "late-link"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := p.remove(t.Context(), func() error { return nil }); err == nil {
		t.Fatal("late connection accepted")
	}
	for _, name := range []string{"db", "dbLinked", "blob", "blobLinked"} {
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			t.Fatal("failed to preserve", name)
		}
	}
}

func TestVercelBlobDeployBlocked(t *testing.T) {
	p, dir := vcFixture(t)
	if err := os.WriteFile(filepath.Join(dir, "version"), []byte("66.1.0"), 0600); err != nil {
		t.Fatal(err)
	}
	c := cli{configDir: dir}
	err := c.deployVercel([]string{"--app", p.App, "--scope", p.Scope, "--admin", "owner@example.test", "--yes"})
	if err == nil || !strings.Contains(err.Error(), "54.15.1") || !strings.Contains(err.Error(), "NHUB_VERCEL_CLI") {
		t.Fatal("missing version remediation before setup", err)
	}
	for _, name := range []string{"project", "db", "blob"} {
		if _, err := os.Stat(filepath.Join(dir, name)); !os.IsNotExist(err) {
			t.Fatal("resource created", name)
		}
	}
}

func TestVercelBlobUnjournaledDisconnect(t *testing.T) {
	p, dir := vcRemovalFixture(t)
	plan := vcRetirePlan{mode: "archive", archive: &vcArchive{Created: time.Now()}, digest: strings.Repeat("a", 64)}
	r := p.retirement("neon", plan)
	p.Retirement = &r
	for _, name := range []string{"db", "dbLinked", "blobLinked"} {
		if err := os.Remove(filepath.Join(dir, name)); err != nil {
			t.Fatal(err)
		}
	}
	if err := p.retire(t.Context(), func() error { return nil }, plan, vcTestChecks); err == nil {
		t.Fatal("unexplained disconnect accepted")
	}
	if _, err := os.Stat(filepath.Join(dir, "attached")); !os.IsNotExist(err) {
		t.Fatal("restored unjournaled binding")
	}
}
