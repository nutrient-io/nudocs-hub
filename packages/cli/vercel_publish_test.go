package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestVercelPublishInventoryLag(t *testing.T) {
	p, dir := vcPublishingFixture(t)
	p.PublishIntent = ""
	v := vercelInstall{vercelProject: p, Stage: "configured", Admin: "owner@example.test"}
	// A completed request loses its response. Both inventories are stale
	// throughout the first reconciliation, then agree on the original build.
	fake := strings.Replace(vcProviderFake, "def has(n):return (d/n).exists()", `if args[0]=='deploy':
 with (d/'calls').open('a') as f:f.write('deploy\n')
if args[0]=='api' and args[1].startswith('/v2/teams') and (d/'reads').exists():
 (d/'visible').touch()
if args[0]=='api' and args[1].startswith('/v7/deployments'):
 with (d/'reads').open('a') as f:f.write('inventory\n')
def has(n):
 if n=='deploy' and not (d/'visible').exists():return False
 return (d/n).exists()`, 1)
	if e := os.WriteFile(filepath.Join(dir, "vercel"), []byte(fake), 0700); e != nil {
		t.Fatal(e)
	}
	if e := os.WriteFile(filepath.Join(dir, "fail-publish"), nil, 0600); e != nil {
		t.Fatal(e)
	}
	save := func() error { return v.record(dir) }
	if v.publish(t.Context(), dir, save) == nil {
		t.Fatal("expected missing publish response")
	}
	var e error
	v, e = loadVC(dir, p.App, p.Scope)
	if e != nil {
		t.Fatal(e)
	}
	started := time.Now()
	e = v.publish(t.Context(), dir, save)
	calls, err := os.ReadFile(filepath.Join(dir, "calls"))
	if err != nil || string(calls) != "deploy\n" {
		t.Fatalf("duplicate publication during inventory lag: %q", calls)
	}
	if e != nil || v.Stage != "deployed" || v.DeploymentID != "dpl_123456" {
		t.Fatal("original deployment not recovered", e)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "reads"))
	reads := strings.Fields(string(raw))
	if err != nil || len(reads) != 2 {
		t.Fatal("expected two reads")
	}
	if time.Since(started) < 2*time.Second {
		t.Fatal("reconciliation reads must be spaced apart")
	}
}

func TestVercelPublishInterrupted(t *testing.T) {
	for _, scenario := range []string{"normal", "resume", "discard", "failed", "failed-target", "failed-alias", "save-id", "save-intent", "foreign-marker", "wrong-team", "wrong-project", "wrong-target", "wrong-alias", "building", "preview"} {
		t.Run(scenario, func(t *testing.T) {
			p, dir := vcPublishingFixture(t)
			p.PublishIntent = ""
			v := vercelInstall{vercelProject: p, Stage: "configured", Admin: "owner@example.test"}
			mark := func(name string) {
				if e := os.WriteFile(filepath.Join(dir, name), nil, 0600); e != nil {
					t.Fatal(e)
				}
			}
			switch scenario {
			case "failed", "failed-alias", "failed-target":
				mark("error-id")
				if scenario == "failed-target" {
					mark("failed-target")
				}
			case "normal", "save-id", "save-intent":
			default:
				mark("fail-publish")
			}
			writes := 0
			save := func() error {
				writes++
				if writes == 1 && (v.Stage != "deploying" || !recoverySHA.MatchString(v.PublishIntent)) {
					t.Fatal("missing pre-publish intent")
				}
				if writes == 1 && scenario == "save-intent" || writes == 2 && scenario == "save-id" {
					return errors.New("interrupted save")
				}
				return v.record(dir)
			}
			e := v.publish(t.Context(), dir, save)
			if scenario == "normal" {
				if e != nil || v.Stage != "deployed" || writes != 3 {
					t.Fatal(e, v.Stage, writes)
				}
				return
			}
			if e == nil {
				t.Fatal("expected interruption")
			}
			if scenario == "save-intent" {
				if _, err := os.Stat(filepath.Join(dir, "deploy")); !os.IsNotExist(err) {
					t.Fatal("mutated without durable intent")
				}
				return
			}
			v, e = loadVC(dir, p.App, p.Scope)
			if e != nil || v.Stage != "deploying" {
				t.Fatal(e, v.Stage)
			}
			if scenario == "failed" || scenario == "failed-alias" || scenario == "failed-target" {
				if v.DeploymentID != "dpl_123456" {
					t.Fatal("lost failed ID")
				}
			} else if v.DeploymentID != "" {
				t.Fatal("unexpected retained ID")
			}
			switch scenario {
			case "resume", "save-id":
				if err := v.publish(t.Context(), dir, save); err != nil || v.Stage != "deployed" {
					t.Fatal("failed to resume", err)
				}
			case "discard", "failed", "failed-target":
				if found, err := v.reconcilePublish(t.Context(), save); !found || err != nil {
					t.Fatal("failed to identify target", err)
				}
				if (v.Stage == "publish-failed") != (scenario != "discard") {
					t.Fatal("wrong classified outcome")
				}
				if err := v.vercelProject.retire(t.Context(), save, vcRetirePlan{mode: "empty"}, vcTestChecks); err != nil {
					t.Fatal("failed discard", err)
				}
			default:
				if scenario == "failed-alias" {
					mark("live-alias")
				} else {
					mark(scenario)
				}
				if _, err := v.reconcilePublish(t.Context(), save); err == nil {
					t.Fatal("ambiguous deployment accepted")
				}
				if _, err := os.Stat(filepath.Join(dir, "deletion")); !os.IsNotExist(err) {
					t.Fatal("unknown resource touched")
				}
			}
		})
	}
}

func vcPublishingFixture(t *testing.T) (vercelProject, string) {
	t.Helper()
	p, dir := vcRemovalFixture(t)
	// Publication checkpoints use this directory as private operator state.
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	p.DeploymentID, p.DeploymentURL = "", ""
	p.PublishIntent = randomFlyHex(32)
	if e := os.Remove(filepath.Join(dir, "deploy")); e != nil {
		t.Fatal(e)
	}
	target := filepath.Join(dir, ".vercel", "output")
	if e := os.MkdirAll(target, 0700); e != nil {
		t.Fatal(e)
	}
	if e := os.WriteFile(filepath.Join(target, "config.json"), []byte("{}"), 0600); e != nil {
		t.Fatal(e)
	}
	return p, dir
}

func TestVercelFailedDeploymentID(t *testing.T) {
	p, dir := vcPublishingFixture(t)
	if e := os.WriteFile(filepath.Join(dir, "error-id"), nil, 0600); e != nil {
		t.Fatal(e)
	}
	if e := p.deploy(t.Context(), dir); e == nil {
		t.Fatal("failed deploy accepted")
	}
	if p.DeploymentID != "dpl_123456" {
		t.Fatal("provider returned failed deployment ID, but the CLI discarded it")
	}
}
