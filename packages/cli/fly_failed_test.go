package main

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

// Exercise the real encrypted archive, local intent and SSH checkpoint
// checks. Simulate only Fly inventory/mutations and GitHub retirement.
func testRecoveryDiscard(t *testing.T, ctx context.Context, c *cli, m *managedFly, o options) {
	t.Helper()
	v := detachVolume{flyVolumeRecord: flyVolumeRecord{ID: m.Volume, Name: "hubdata", Attached: m.Machine, Region: m.Region, Size: m.SizeGB, State: "created", Encrypted: true}, Zone: "a", Created: "2026-12-21T00:00:00Z", HostStatus: "ok"}
	allow := false
	callbacks, drains, deletes := 0, 0, 0
	op := flyRemoval{target: m, options: o, receipt: c.recoveryPath(m) + ".test.", discardSecrets: strings.Repeat("a", 64), refresh: func(context.Context) error { return nil }}
	op.callback = func(_ context.Context, origin string) error {
		if origin != m.origin() {
			t.Fatal("wrong GitHub origin")
		}
		if !allow {
			return errGitHubReceipt
		}
		callbacks++
		return nil
	}
	op.drained = func(context.Context) error {
		if callbacks != 1 || !m.Cordoned || m.State != "started" {
			t.Fatal("drain before retirement or cordon")
		}
		drains++
		return nil
	}
	op.run = func(_ context.Context, _ []byte, args ...string) ([]byte, error) {
		switch strings.Join(args, " ") {
		case "status --json":
			a := flyAppRecord{Name: m.App, Hostname: m.App + ".fly.dev", Network: m.App}
			a.Organization.Slug = m.Org
			return json.Marshal(a)
		case "machines list --json":
			if deletes > 0 {
				return []byte("[]"), nil
			}
			return json.Marshal([]flyMachineRecord{{ID: m.Machine, State: m.State, InstanceID: m.InstanceID, UpdatedAt: m.UpdatedAt, Cordoned: &m.Cordoned}})
		case "volumes list --json":
			if deletes > 1 {
				return []byte("[]"), nil
			}
			return json.Marshal([]detachVolume{v})
		case "machine stop " + m.Machine + " --signal SIGTERM --timeout 45 --wait-timeout 55s":
			if drains != 2 || callbacks != 1 || !allow {
				t.Fatal("unsafe stop")
			}
			m.State, m.UpdatedAt = "stopped", "stopped"
		case "machine destroy " + m.Machine:
			if callbacks != 2 || deletes != 0 || m.State != "stopped" {
				t.Fatal("unsafe Machine removal")
			}
			deletes++
			v.Attached = ""
		case "volumes destroy " + m.Volume + " --yes":
			if callbacks != 3 || deletes != 1 || v.Attached != "" {
				t.Fatal("unsafe volume removal")
			}
			deletes++
		default:
			t.Fatal("unexpected provider action", args)
		}
		return nil, nil
	}
	original := *m
	for _, change := range []func(){func() { m.Cordoned = false }, func() { m.InstanceID = "modified" }, func() { m.Machine = "bbbb0123456789" }, func() { m.Org = "another" }} {
		change()
		if err := c.discardFailedRecovery(ctx, &op); !errors.Is(err, errDiscardRecovery) {
			t.Fatal("accepted changed deployment", err)
		}
		*m = original
	}
	if err := c.discardFailedRecovery(ctx, &op); !errors.Is(err, errGitHubReceipt) {
		t.Fatal("missing GitHub gate", err)
	}
	allow = true
	if err := c.discardFailedRecovery(ctx, &op); err != nil || deletes != 2 {
		t.Fatal("guarded discard failed", err, deletes)
	}
}
