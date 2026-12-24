package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
)

func removalTarget() *managedFly {
	return &managedFly{App: "nhub-" + strings.Repeat("b", 24), Org: "lab", Machine: "abcd0123456789", Volume: "vol_aaaa1111bbbb2222", Region: "iad", SizeGB: 1, InstanceID: "first", UpdatedAt: "started", State: "started", Digest: "sha256:" + strings.Repeat("b", 64)}
}

func TestFlyRemoveImagePreflight(t *testing.T) {
	m := removalTarget()
	m.Runtime, m.Dir = "managed-2", t.TempDir()
	var out bytes.Buffer
	c := &cli{configDir: t.TempDir(), stdout: &out, stderr: &out}
	key := filepath.Join(m.Dir, "private")
	if err := c.flyBackupKey([]string{"--out", key}); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DOCKER_HOST", "unix:///fixture")
	t.Setenv("DOCKER_CONTEXT", "")
	t.Setenv("PATH", m.Dir)
	for name, code := range map[string]string{
		"docker": "test \"$3\" = run || exit 0\n: > \"${0%/*}/attempted\"\nexit 1",
		"flyctl": ": > \"${0%/*}/touched\"\nexit 1",
	} {
		if err := os.WriteFile(filepath.Join(m.Dir, name), []byte("#!/bin/sh\n"+code+"\n"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	err := c.flyRemove(t.Context(), m, []string{"--retire", "--confirm", m.App, "--backup", filepath.Join(m.Dir, "backup.age"), "--recipient", strings.TrimSpace(out.String()), "--identity", key})
	if err == nil || !strings.Contains(err.Error(), "pinned local recovery image") {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(m.Dir, "attempted")); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(m.Dir, "touched")); !os.IsNotExist(err) {
		t.Fatal("Fly touched despite unavailable restore image")
	}
}

func TestFlyRemovePlanAndGuard(t *testing.T) {
	m := removalTarget()
	var out bytes.Buffer
	c := &cli{stdout: &out, stderr: &out}
	if err := c.flyRemove(t.Context(), m, []string{"--retire", "--confirm", m.App, "--backup", "new.age", "--recipient", "unused", "--identity", "unused"}); err == nil || !strings.Contains(err.Error(), "writer shutdown") || !strings.Contains(err.Error(), "RECOVERY.md") || !strings.Contains(err.Error(), "replacement") || strings.Contains(err.Error(), "upgrade before retirement") {
		t.Fatal("must reject a legacy runtime before cordon or key handling")
	}
	if err := c.flyRemove(t.Context(), m, []string{"--plan"}); err != nil || !strings.Contains(out.String(), "RECOVERY.md") || !strings.Contains(out.String(), "replacement") || strings.Contains(out.String(), "--retire") {
		t.Fatal("legacy plan must direct operators to replacement without issuing unusable instructions")
	}
	m.Runtime = "managed-2"
	for _, args := range [][]string{nil, {"--plan"}} {
		out.Reset()
		if e := c.flyRemove(t.Context(), m, args); e != nil || !strings.Contains(out.String(), "Plan only") || !strings.Contains(out.String(), m.Volume) || !strings.Contains(out.String(), m.origin()+"/auth/callback") {
			t.Fatal("expected read-only inventory plan")
		}
	}
	basic := []string{"--confirm", m.App, "--backup", "archive.age", "--identity", "key"}
	release := append([]string{"--release", "--oauth-retired", m.origin() + "/auth/callback", "--offsite-sha256", strings.Repeat("a", 64)}, basic...)
	retire := append([]string{"--retire", "--recipient", "public"}, basic...)
	for _, args := range [][]string{release, retire} {
		if _, e := flyRemovalOptions(m, args); e != nil {
			t.Fatal(e)
		}
	}
	for _, args := range [][]string{
		{"--release"}, {"--yes"}, {"--retire"}, basic, append([]string{"--release"}, basic...),
		append([]string{"--release", "--oauth-retired", m.origin() + "/auth/callback"}, basic...),
		append([]string{"--release", "--oauth-retired", m.origin() + "/auth/callback", "--offsite-sha256", "bad"}, basic...),
		append([]string{"--keep-volume"}, retire...),
		append([]string{"--retire"}, basic...), append([]string{"--release", "--oauth-retired", "https://other.fly.dev/auth/callback"}, basic...),
		append([]string{"--plan"}, release...), append([]string{"--retire"}, release...), append([]string{"--confirm", "wrong"}, release...),
		{"--retire", "--confirm", "wrong", "--backup", "archive", "--recipient", "age", "--identity", "key"},
	} {
		if _, e := flyRemovalOptions(m, args); e == nil {
			t.Fatalf("accepted invalid action: %v", args)
		}
	}
}

func TestFlyRemoveDiscardOptions(t *testing.T) {
	m := removalTarget()
	args := []string{"--discard-empty", "--confirm", m.App, "--confirm-volume", m.Volume, "--oauth-retired", m.origin() + "/auth/callback"}
	if _, e := flyRemovalOptions(m, args); e != nil {
		t.Fatal(e)
	}
	for _, more := range [][]string{{"--release"}, {"--retire"}, {"--plan"}, {"--keep-volume"}, {"--backup", "x"}, {"--identity", "x"}, {"--recipient", "x"}, {"--offsite-sha256", "x"}, {"--discard-empty"}} {
		if _, e := flyRemovalOptions(m, append(args, more...)); e == nil {
			t.Fatal("discard accepted extra options")
		}
	}
	for _, index := range []int{2, 4, 6} {
		wrong := append([]string{}, args...)
		wrong[index] = "wrong"
		if _, e := flyRemovalOptions(m, wrong); e == nil {
			t.Fatal("discard accepted wrong confirmation")
		}
	}
}

// No subprocess or network. Exercise the real gates, archive pinning and
// retirement file with a stateful local replacement for the provider.
func TestFlyRemoveLifecycle(t *testing.T) {
	for _, scenario := range []string{
		"ok", "no-receipt", "busy", "backup-failure", "uncordoned", "restarted",
		"altered-archive", "during-restore", "verification-failed", "archive-swap", "wrong-org",
		"machine-added", "unknown-machines", "volume-added", "volume-reattached",
		"backup-disappears", "machine-failure", "volume-failure", "cancelled",
		"volume-swap", "wrong-image", "cold-restore-failure", "wrong-machine",
		"offsite-mismatch", "missing-offsite", "new-zone-after-destroy", "callback-active", "callback-after-detach",
	} {
		t.Run(scenario, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				m := removalTarget()
				dir := t.TempDir()
				if err := os.Chmod(dir, 0700); err != nil {
					t.Fatal(err)
				}
				path := filepath.Join(dir, "test.age")
				good := func(ctx context.Context) error { return ctx.Err() }
				sentinel := errors.New("refused")
				var verifies, machineDeletes, volumeDeletes int
				op := flyRemoval{
					callback: func(ctx context.Context, origin string) error {
						if origin != m.origin() || verifies != 2 {
							t.Fatal("wrong callback target or timing")
						}
						if scenario == "callback-active" || (machineDeletes == 1 && scenario == "callback-after-detach") {
							return sentinel
						}
						return nil
					},
					target: m, receipt: filepath.Join(dir, "receipt."), options: options{flags: map[string][]string{"backup": {path}}},
					healthy: good, refresh: good, drained: func(context.Context) error {
						if scenario == "busy" {
							return sentinel
						}
						return nil
					},
					backup: func(context.Context) error {
						if !m.Cordoned || m.State != "started" {
							t.Fatal("tried backup before cordoning")
						}
						if scenario == "backup-failure" {
							return sentinel
						}
						return os.WriteFile(path, []byte("fixture"), 0600)
					},
					verify: func(context.Context) error {
						verifies++
						if !m.Cordoned || m.State != "stopped" {
							t.Fatal("verification with live writer")
						}
						if verifies == 1 && scenario == "cold-restore-failure" {
							return sentinel
						}
						if verifies == 2 {
							if scenario == "during-restore" {
								m.InstanceID = "other"
							}
							if scenario == "archive-swap" {
								return os.WriteFile(path, []byte("different"), 0600)
							}
							if scenario == "verification-failed" {
								return sentinel
							}
						}
						return nil
					},
					run: func(ctx context.Context, _ []byte, args ...string) ([]byte, error) {
						if ctx.Err() != nil {
							return nil, ctx.Err()
						}
						switch strings.Join(args, " ") {
						case "machine cordon " + m.Machine:
							m.Cordoned = true
						case "machine stop " + m.Machine + " --signal SIGTERM --timeout 45 --wait-timeout 55s":
							m.State = "stopped"
							m.UpdatedAt = "stopped"
						case "machine destroy " + m.Machine:
							if verifies != 2 || !m.Cordoned || m.State != "stopped" {
								t.Fatal("premature Machine removal")
							}
							machineDeletes++
							if scenario == "machine-failure" {
								return nil, sentinel
							}
							if scenario == "backup-disappears" {
								if e := os.Remove(path); e != nil {
									t.Fatal(e)
								}
							}
						case "status --json":
							info := flyAppRecord{Name: m.App, Hostname: m.App + ".fly.dev", Network: m.App}
							info.Organization.Slug = m.Org
							if scenario == "wrong-org" {
								info.Organization.Slug = "other"
							}
							return json.Marshal(info)
						case "machines list --json":
							if machineDeletes == 0 {
								cordoned := true
								return json.Marshal([]flyMachineRecord{{ID: m.Machine, InstanceID: m.InstanceID, UpdatedAt: m.UpdatedAt, State: m.State, Cordoned: &cordoned}})
							}
							if scenario == "machine-added" {
								return json.Marshal([]flyMachineRecord{{ID: "extra"}})
							}
							if scenario == "unknown-machines" {
								return []byte("null"), nil
							}
							return []byte("[]"), nil
						case "volumes list --json":
							if volumeDeletes > 0 {
								return []byte("[]"), nil
							}
							v := flyVolumeRecord{ID: m.Volume, Name: "hubdata", Region: m.Region, Size: m.SizeGB, State: "created", Encrypted: true}
							if scenario == "volume-added" {
								return json.Marshal([]flyVolumeRecord{v, v})
							}
							if scenario == "volume-reattached" {
								v.Attached = "other"
							}
							if machineDeletes == 0 {
								v.Attached = m.Machine
							}
							zone := "abc"
							if machineDeletes > 0 && scenario == "new-zone-after-destroy" {
								zone = "other"
							}
							return json.Marshal([]detachVolume{{flyVolumeRecord: v, Zone: zone, Created: "2026-12-20T00:00:00Z", HostStatus: "ok"}})
						case "volumes destroy " + m.Volume + " --yes":
							if machineDeletes != 1 {
								t.Fatal("premature volume removal")
							}
							volumeDeletes++
							if scenario == "volume-failure" {
								return nil, sentinel
							}
						default:
							t.Fatalf("unexpected command %v", args)
						}
						return nil, nil
					},
				}
				if scenario == "no-receipt" {
					if e := os.WriteFile(path, []byte("fixture"), 0600); e != nil {
						t.Fatal(e)
					}
				} else {
					e := op.retire(t.Context())
					if machineDeletes != 0 || volumeDeletes != 0 {
						t.Fatal("retirement deleted infrastructure")
					}
					if scenario == "busy" || scenario == "backup-failure" || scenario == "cold-restore-failure" {
						if e == nil {
							t.Fatal("ignored retirement failure")
						}
						if receipts, _ := filepath.Glob(op.receipt + "*"); len(receipts) != 0 {
							t.Fatal("issued proof for an incomplete retirement")
						}
						return
					}
					if e != nil {
						t.Fatal(e)
					}
				}
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				switch scenario {
				case "restarted":
					m.UpdatedAt = "later"
				case "volume-swap":
					m.Volume = "vol_aaaaaaaaaaaa"
				case "wrong-image":
					m.Digest = "sha256:" + strings.Repeat("c", 64)
				case "wrong-machine":
					m.Machine = "abcdefabcdef"
				case "uncordoned":
					m.Cordoned = false
				case "altered-archive":
					if e := os.WriteFile(path, []byte("other"), 0600); e != nil {
						t.Fatal(e)
					}
				case "cancelled":
					cancel()
				}
				if h, e := flyArchiveHash(path); e == nil && scenario != "missing-offsite" {
					if scenario == "offsite-mismatch" {
						h = strings.Repeat("b", 64)
					}
					op.options.flags["offsite-sha256"] = []string{h}
				}
				err := op.release(ctx)
				if (err == nil) != (scenario == "ok") {
					t.Fatalf("unexpected result %v", err)
				}
				expectedMachine, expectedVolume := 0, 0
				switch scenario {
				case "ok", "volume-failure":
					expectedMachine, expectedVolume = 1, 1
				case "machine-added", "unknown-machines", "volume-reattached", "backup-disappears", "machine-failure", "new-zone-after-destroy", "callback-after-detach":
					expectedMachine = 1
				}
				if machineDeletes != expectedMachine || volumeDeletes != expectedVolume {
					t.Fatalf("wrong delete attempts %d %d", machineDeletes, volumeDeletes)
				}
			})
		})
	}
}
