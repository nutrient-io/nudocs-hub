package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

func TestProjectIntentResume(t *testing.T) {
	for _, suffix := range []string{".vercel.app", ".example.workers.dev"} {
		dir := t.TempDir()
		origin := "https://nhub-" + strings.Repeat("b", 24) + suffix
		if e := reserveGitHub(dir, origin, "awaiting-project", 3); e != nil {
			t.Fatal(e)
		}
		if validateGitHubResume(dir, origin, "prj_wrong", "database", 3) == nil || validateGitHubResume(dir, origin, "prj_wrong", "reserved", 4) == nil {
			t.Fatal("unsafe bind")
		}
		if e := validateGitHubResume(dir, origin, "prj_target", "reserved", 3); e != nil {
			t.Fatal("cannot resume recorded reservation", e)
		}
		if validateGitHubResume(dir, origin, "prj_wrong", "reserved", 3) == nil {
			t.Fatal("changed project accepted")
		}
	}
}

func TestRegistrationClockTolerance(t *testing.T) {
	g := githubRegistration{Origin: "https://nhub-" + strings.Repeat("a", 24) + ".fly.dev", Owner: 1, State: "registered", App: 1, Slug: "test", ClientDigest: strings.Repeat("a", 64), Created: time.Now().Add(10 * time.Second)}
	if !g.valid() {
		t.Fatal("rejected a small clock offset")
	}
	g.Created = time.Now().Add(time.Minute * 3)
	if g.valid() {
		t.Fatal("unbounded clock offset")
	}
}

func TestFlyShortConsentWindow(t *testing.T) {
	dir := t.TempDir()
	origin := "https://nhub-" + strings.Repeat("2", 24) + ".fly.dev"
	if e := reserveGitHub(dir, origin, "", 3); e != nil {
		t.Fatal(e)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 11*time.Minute)
	defer cancel()
	if _, e := beginGitHub(ctx, dir, origin, "", 3); e == nil {
		t.Fatal("insufficient Fly budget accepted")
	}
	r, e := readGitHubRegistration(dir, origin, "")
	if e != nil || r.State != "reserved" {
		t.Fatal("should still be reserved")
	}
}
func TestFailedDiscardOptions(t *testing.T) {
	m := removalTarget()
	args := []string{"--discard-recovery", "--confirm", m.App, "--confirm-volume", m.Volume, "--oauth-retired", m.origin() + "/auth/callback", "--backup", "fixture.age", "--identity", "fixture.key", "--source-app", "nhub-" + strings.Repeat("f", 24), "--sha256", strings.Repeat("0", 64)}
	if _, err := flyRemovalOptions(m, args); err != nil {
		t.Fatal(err)
	}
	for _, v := range []string{"--release", "--keep-volume", "--retire", "--discard-empty", "--plan", "--discard-recovery"} {
		if _, err := flyRemovalOptions(m, append(args, v)); err == nil {
			t.Fatal(v)
		}
	}
	for i, bad := range map[int]string{2: "wrong", 4: "wrong", 6: "wrong", 8: "-", 10: "-", 12: m.App, 14: "invalid"} {
		copyArgs := append([]string{}, args...)
		copyArgs[i] = bad
		if _, err := flyRemovalOptions(m, copyArgs); err == nil {
			t.Fatalf("bad argument %d", i)
		}
	}
}
func TestFlyRetireCordonVisibility(t *testing.T) {
	for _, drift := range []bool{false, true} {
		synctest.Test(t, func(t *testing.T) {
			m := removalTarget()
			dir := t.TempDir()
			backup := errors.New("reached backup")
			calls := 0
			op := flyRemoval{target: m, options: options{flags: map[string][]string{"backup": {filepath.Join(dir, "new.age")}}},
				healthy: func(context.Context) error { return nil },
				run: func(_ context.Context, _ []byte, a ...string) ([]byte, error) {
					if a[1] != "cordon" {
						t.Fatal("unexpected mutation")
					}
					return nil, nil
				},
				refresh: func(context.Context) error {
					calls++
					if drift {
						m.InstanceID = "changed"
					}
					m.Cordoned = calls >= 3
					return nil
				},
				drained: func(context.Context) error {
					if !m.Cordoned {
						t.Fatal("not cordoned")
					}
					return nil
				},
				backup: func(context.Context) error { return backup },
			}
			err := op.retire(t.Context())
			if drift {
				if calls != 1 || err == nil || errors.Is(err, backup) {
					t.Fatal("failed to stop on drift")
				}
			} else if calls != 3 || !errors.Is(err, backup) {
				t.Fatalf("stale route blocked backup after %d checks: %v", calls, err)
			}
		})
	}
}
func TestNeonOnlyVersionGuard(t *testing.T) {
	p, dir := vcRemovalFixture(t)
	p.BlobID, p.DeploymentID, p.DeploymentURL = "", "", ""
	for _, name := range []string{"blob", "blobLinked", "deploy"} {
		if e := os.Remove(filepath.Join(dir, name)); e != nil {
			t.Fatal(e)
		}
	}
	if e := os.WriteFile(filepath.Join(dir, "version"), []byte("66.1.0"), 0600); e != nil {
		t.Fatal(e)
	}
	err := p.remove(t.Context(), func() error { t.Fatal("removal checkpoint before version validation"); return nil })
	if err == nil || !strings.Contains(err.Error(), "54.15.1") {
		t.Fatal("incompatible CLI not rejected", err)
	}
	if _, e := os.Stat(filepath.Join(dir, "dbLinked")); e != nil {
		t.Fatal("binding modified")
	}
}
