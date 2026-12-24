package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Run through target parsing, inventory and the production GitHub gate.
// No registration receipt exists, so an exact URL must not authorize cordon.
func TestFlyDiscardRequiresRegistration(t *testing.T) {
	dir := t.TempDir()
	m, app, machines, volumes := opTarget(t)
	machines[0].ImageRef.Labels["io.nudocs.hub.fly-runtime"] = "managed-2"
	v := detachVolume{flyVolumeRecord: volumes[0], Zone: "a", Created: "2026-12-21T00:00:00Z", HostStatus: "ok"}
	for name, value := range map[string]any{"status": app, "machines": []flyMachineRecord{machines[0]}, "volumes": []detachVolume{v}} {
		b, err := json.Marshal(value)
		if err != nil || os.WriteFile(filepath.Join(dir, name), b, 0600) != nil {
			t.Fatal("inventory fixture")
		}
	}
	script := `#!/bin/bash
set -eu
case "$1 $2" in
  'status --json'|'machines list'|'volumes list') /bin/cat "${0%/*}/$1";;
  'secrets list') echo '[{"Name":"ADMIN_EMAILS","Digest":"x","Status":"Deployed"},{"Name":"GITHUB_ALLOWED_EMAILS","Digest":"y","Status":"Deployed"},{"Name":"ALLOWED_EMAIL_DOMAINS","Digest":"z","Status":"Deployed"}]';;
  'ssh console')
    while [[ $1 != -C ]]; do shift; done
    [[ "$2" == *" -- discard'" ]]
    echo EMPTY;;
  *) : >"${0%/*}/unexpected"; exit 1;;
esac
`
	if err := os.WriteFile(filepath.Join(dir, "flyctl"), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	c := &cli{configDir: dir, stdout: io.Discard, stderr: io.Discard}
	err := c.flyDispatch([]string{"remove", "--app", m.App, "--org", m.Org, "--discard-empty", "--confirm", m.App, "--confirm-volume", v.ID, "--oauth-retired", m.origin() + "/auth/callback"}, false)
	if !errors.Is(err, errGitHubReceipt) {
		t.Fatalf("missing registration did not block removal: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, "unexpected")); !os.IsNotExist(err) {
		t.Fatal("attempted a provider change without a receipt")
	}
}

func TestFlyDiscardEmptyLifecycle(t *testing.T) {
	for _, scenario := range []string{
		"ok", "cordon-lag", "lag-with-drift", "busy", "late-login", "occupied", "bad-runtime", "stopped", "stale-policy",
		"callback-live", "callback-changed", "callback-after-detach", "missing-volume-evidence",
		"wrong-instance", "image-changed", "clock-changed", "stop-failed", "restarted",
		"machine-timeout", "new-zone", "reattached", "volume-timeout", "stop-lag", "stop-drift",
	} {
		t.Run(scenario, func(t *testing.T) {
			m := removalTarget()
			m.Revision, m.Runtime = managedBase, "managed-2"
			v := detachVolume{flyVolumeRecord: flyVolumeRecord{ID: m.Volume, Name: "hubdata", Attached: m.Machine, Region: m.Region, Size: m.SizeGB, State: "created", Encrypted: true}, Zone: "a", Created: "2026-12-21T00:00:00.456Z", HostStatus: "ok"}
			if scenario == "bad-runtime" {
				m.Revision = "unknown"
			}
			if scenario == "stopped" {
				m.State = "stopped"
			}
			refuse := errors.New("refused")
			var callbacks, drains, inspections, machineDeletes, volumeDeletes int
			o, err := flyRemovalOptions(m, []string{"--discard-empty", "--confirm", m.App, "--confirm-volume", m.Volume, "--oauth-retired", m.origin() + "/auth/callback"})
			if err != nil {
				t.Fatal(err)
			}
			// The production discard journal requires an owner-only directory,
			// independent of the caller's umask.
			dir := t.TempDir()
			if err := os.Chmod(dir, 0700); err != nil {
				t.Fatal(err)
			}
			op := flyRemoval{target: m, options: o, receipt: filepath.Join(dir, "receipt."), discardSecrets: strings.Repeat("a", 64)}
			op.callback = func(ctx context.Context, origin string) error {
				callbacks++
				if origin != m.origin() {
					t.Fatal("wrong callback origin")
				}
				if callbacks == 1 && scenario == "callback-live" ||
					callbacks == 2 && scenario == "callback-changed" ||
					callbacks == 3 && scenario == "callback-after-detach" {
					return refuse
				}
				if callbacks == 2 && scenario == "clock-changed" {
					m.UpdatedAt = "other"
				}
				return nil
			}
			pending := 0
			stopping := 0
			op.refresh = func(ctx context.Context) error {
				if stopping > 0 {
					stopping--
					if stopping < 2 && scenario == "stop-drift" {
						t.Fatal("polled after wrong instance")
					}
					m.State = []string{"stopped", "stopping", "started"}[stopping]
				}
				if pending > 0 {
					pending--
					if pending == 0 {
						if scenario == "lag-with-drift" {
							t.Fatal("retried after identity drift")
						}
						m.Cordoned, m.UpdatedAt = true, "cordoned"
					}
				}
				if scenario == "stale-policy" {
					return refuse
				}
				return nil
			}
			op.drained = func(ctx context.Context) error {
				if !m.Cordoned || m.State != "started" {
					t.Fatal("drained outside cordon")
				}
				drains++
				if scenario == "busy" {
					return refuse
				}
				return nil
			}
			op.run = func(ctx context.Context, _ []byte, args ...string) ([]byte, error) {
				switch strings.Join(args, " ") {
				case "status --json":
					a := flyAppRecord{Name: m.App, Hostname: m.App + ".fly.dev", Network: m.App}
					a.Organization.Slug = m.Org
					return json.Marshal(a)
				case "machines list --json":
					if machineDeletes != 0 {
						return []byte("[]"), nil
					}
					return json.Marshal([]flyMachineRecord{{ID: m.Machine, State: m.State, InstanceID: m.InstanceID, UpdatedAt: m.UpdatedAt, Cordoned: &m.Cordoned}})
				case "volumes list --json":
					if volumeDeletes > 0 {
						return []byte("[]"), nil
					}
					if scenario == "missing-volume-evidence" {
						return json.Marshal([]flyVolumeRecord{v.flyVolumeRecord})
					}
					return json.Marshal([]detachVolume{v})
				case "machine cordon " + m.Machine:
					if inspections != 1 || callbacks != 1 || m.Cordoned {
						t.Fatal("cordoned before preflight")
					}
					m.Cordoned, m.UpdatedAt = true, "cordoned"
					if scenario == "cordon-lag" || scenario == "lag-with-drift" {
						pending = 2
						m.Cordoned = false
						if scenario == "lag-with-drift" {
							m.InstanceID = "replaced"
						}
					}
					if scenario == "wrong-instance" {
						m.InstanceID = "different"
					}
				case "machine stop " + m.Machine + " --signal SIGTERM --timeout 45 --wait-timeout 55s":
					if drains != 2 || inspections != 2 || !m.Cordoned {
						t.Fatal("stopped before verification")
					}
					if scenario == "stop-failed" {
						return nil, refuse
					}
					m.State, m.UpdatedAt = "stopped", "stopped"
					if scenario == "stop-lag" || scenario == "stop-drift" {
						stopping = 3
						if scenario == "stop-drift" {
							m.InstanceID = "other"
						}
					}
					if scenario == "restarted" {
						m.InstanceID = "other"
					}
				case "machine destroy " + m.Machine:
					if callbacks != 2 || m.State != "stopped" || !m.Cordoned {
						t.Fatal("unverified Machine destruction")
					}
					machineDeletes++
					if scenario == "machine-timeout" {
						return nil, refuse
					}
					v.Attached = ""
					if scenario == "new-zone" {
						v.Zone = "b"
					}
					if scenario == "reattached" {
						v.Attached = "other"
					}
				case "volumes destroy " + m.Volume + " --yes":
					if callbacks != 3 || machineDeletes != 1 || v.Attached != "" {
						t.Fatal("unverified volume destruction")
					}
					volumeDeletes++
					if scenario == "volume-timeout" {
						return nil, refuse
					}
				default:
					t.Fatalf("unexpected provider command %v", args)
				}
				return nil, nil
			}
			err = op.discardEmpty(t.Context(), func(ctx context.Context, drained bool) error {
				inspections++
				if drained != m.Cordoned || drained != (drains == 1) {
					t.Fatal("incorrect inspection phase")
				}
				if scenario == "occupied" || (drained && scenario == "late-login") {
					return refuse
				}
				if drained && scenario == "image-changed" {
					m.Digest = "sha256:" + strings.Repeat("0", 64)
				}
				return nil
			})
			switch scenario {
			case "occupied", "callback-live", "bad-runtime", "stopped", "stale-policy", "missing-volume-evidence":
				if m.Cordoned {
					t.Fatal("failed preflight took target offline")
				}
			}
			wantMachines, wantVolumes := 0, 0
			switch scenario {
			case "ok", "volume-timeout", "cordon-lag", "stop-lag":
				wantMachines, wantVolumes = 1, 1
			case "machine-timeout", "new-zone", "reattached", "callback-after-detach":
				wantMachines = 1
			}
			if (err == nil) != (scenario == "ok" || scenario == "cordon-lag" || scenario == "stop-lag") || machineDeletes != wantMachines || volumeDeletes != wantVolumes {
				t.Fatalf("unexpected discard result: %v, deletes %d/%d", err, machineDeletes, volumeDeletes)
			}
		})
	}
}
