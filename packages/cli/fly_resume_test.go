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
	"time"
)

func TestFlyResumeInterruptedDelete(t *testing.T) {
	for _, tc := range []string{"ok", "pause", "callback-active", "plan", "no-confirm-volume", "no-attest", "duplicate", "wrong-callback", "bad-digest", "swapped-archive", "missing-proof", "bad-witness", "wrong-app", "profile-machine", "profile-region", "profile-volume", "failed-rehearsal", "sixty-minutes", "clock-reversed", "future", "age-during-check", "new-machine", "same-machine", "nil-machines", "nil-volumes", "multiple-volumes", "attached", "allocated", "unhealthy-host", "dedication", "new-zone", "replacement", "new-volume", "resize", "retention", "unknown-attachment", "new-scheduled", "changed-org", "changed-network", "during-rehearsal", "during-verify-file", "during-verify-witness", "corrupt-after-switch", "failure-after-destroy"} {
		t.Run(tc, func(t *testing.T) {
			target := removalTarget()
			target.Cordoned = true
			target.State = "stopped"
			target.UpdatedAt = "stopped"
			dir := t.TempDir()
			archive := filepath.Join(dir, "copy.age")
			if e := os.WriteFile(archive, []byte("fixture"), 0600); e != nil {
				t.Fatal(e)
			}
			hash, e := flyArchiveHash(archive)
			if e != nil {
				t.Fatal(e)
			}
			original := target.App
			prefix := filepath.Join(dir, "deployments", original+".retired.")
			if e = os.MkdirAll(filepath.Dir(prefix), 0700); e != nil {
				t.Fatal(e)
			}
			wpath := prefix + hash + ".detach.json"
			rpath := prefix + hash + ".json"
			var machineGone, volumeGone bool
			var machineDeletes, volumeDeletes, checks int
			bad := errors.New("simulated provider failure")
			live := detachVolume{flyVolumeRecord: flyVolumeRecord{ID: target.Volume, Name: "hubdata", Attached: target.Machine, Region: "iad", Size: 1, State: "created", Encrypted: true, Scheduled: true, Retention: 14}, Zone: "a", Created: "2026-12-21T00:00:00.456Z", HostStatus: "ok"}
			run := func(ctx context.Context, in []byte, args ...string) ([]byte, error) {
				if ctx.Err() != nil {
					return nil, ctx.Err()
				}
				switch strings.Join(args, " ") {
				case "status --json":
					a := flyAppRecord{Name: original, Network: original, Hostname: original + ".fly.dev"}
					a.Organization.Slug = "lab"
					if machineGone && tc == "changed-org" {
						a.Organization.Slug = "other"
					}
					if machineGone && tc == "changed-network" {
						a.Network = "default"
					}
					return json.Marshal(a)
				case "machines list --json":
					if machineGone && tc == "nil-machines" {
						return []byte("null"), nil
					}
					if machineGone && tc != "same-machine" && tc != "new-machine" {
						return []byte("[]"), nil
					}
					x := flyMachineRecord{ID: target.Machine, State: "stopped", InstanceID: "first", UpdatedAt: "stopped", Cordoned: &target.Cordoned}
					if machineGone && tc == "new-machine" {
						x.ID = "12345678abcd"
					}
					return json.Marshal([]flyMachineRecord{x})
				case "volumes list --json":
					if volumeGone {
						return []byte("[]"), nil
					}
					v := live
					if machineGone {
						v.Attached = ""
						switch tc {
						case "ok":
							b, _ := json.Marshal(v)
							var row map[string]any
							_ = json.Unmarshal(b, &row)
							row["attached_machine_id"], row["attached_alloc_id"] = nil, nil
							return json.Marshal([]map[string]any{row})
						case "nil-volumes":
							return []byte("null"), nil
						case "multiple-volumes":
							return json.Marshal([]detachVolume{v, v})
						case "attached":
							v.Attached = target.Machine
						case "allocated":
							v.Allocation = "other"
						case "unhealthy-host":
							v.HostStatus = "unreachable"
						case "dedication":
							v.HostDedication = "other"
						case "new-zone":
							v.Zone = "c"
						case "replacement":
							v.Created = "2027-01-01T00:00:00Z"
						case "new-volume":
							v.ID = "vol_aaaaaaaaaaaaaaaa"
						case "resize":
							v.Size = 100
						case "retention":
							v.Retention++
						case "new-scheduled":
							v.Scheduled = false
						case "unknown-attachment":
							b, _ := json.Marshal(v)
							var row map[string]any
							_ = json.Unmarshal(b, &row)
							delete(row, "attached_machine_id")
							return json.Marshal([]map[string]any{row})
						}
					}
					return json.Marshal([]detachVolume{v})
				case "machine destroy " + target.Machine:
					machineDeletes++
					if machineDeletes != 1 || machineGone || checks != 1 {
						t.Fatal("machine delete out of order")
					}
					if _, e = os.Stat(wpath); e != nil {
						t.Fatal("no durable witness before machine mutation")
					}
					machineGone = true
					if tc == "pause" {
						return nil, nil
					}
					return nil, bad
				case "volumes destroy " + target.Volume + " --yes":
					volumeDeletes++
					if !machineGone || volumeGone || checks != 2 {
						t.Fatal("unexpected deletion")
					}
					volumeGone = true
					if tc == "failure-after-destroy" {
						return nil, bad
					}
					return nil, nil
				default:
					t.Fatalf("unexpected action %v", args)
				}
				return nil, bad
			}
			callback := func(ctx context.Context, origin string) error {
				if origin != target.origin() {
					t.Fatal("wrong callback target")
				}
				if machineGone && tc == "callback-active" {
					return bad
				}
				return nil
			}
			op := flyRemoval{target: target, receipt: prefix, options: options{flags: map[string][]string{"backup": {archive}, "offsite-sha256": {hash}}}, run: run, callback: callback,
				refresh: func(context.Context) error { return nil },
				verify:  func(context.Context) error { checks++; return nil }}
			if tc == "pause" {
				op.options.flags["keep-volume"] = []string{""}
			}
			proof, err := op.proof(t.Context(), hash)
			if err != nil {
				t.Fatal(err)
			}
			write := func(path string, d any) {
				b, e := json.Marshal(d)
				if e != nil || os.WriteFile(path, b, 0600) != nil {
					t.Fatal("write")
				}
			}
			write(rpath, proof)
			err = op.release(t.Context())
			if (err == nil) != (tc == "pause") || !machineGone || volumeGone || machineDeletes != 1 {
				t.Fatalf("bad interruption state %v", err)
			}
			var w detachReceipt
			if readPrivateReceipt(wpath, &w) != nil {
				t.Fatal("no witness")
			}
			m := managedFly{App: original, Org: "lab"}
			args := []string{"--resume", "--backup", archive, "--identity", "test", "--confirm", original, "--confirm-volume", proof.Volume, "--oauth-retired", target.origin() + "/auth/callback", "--offsite-sha256", hash, "--unchanged-since-detach"}
			switch tc {
			case "plan":
				args = args[:3]
			case "no-confirm-volume":
				args[8] = "other"
			case "wrong-callback":
				args[10] = "https://example.test"
			case "bad-digest":
				args[12] = strings.Repeat("a", 64)
			case "no-attest":
				args = args[:13]
			case "duplicate":
				args = append(args, "--resume")
			case "missing-proof":
				os.Remove(rpath)
			case "bad-witness":
				w.Proof.Instance = "other"
				write(wpath, w)
			case "wrong-app":
				m.App = "nhub-" + strings.Repeat("2", 24)
			case "profile-machine":
				m.Machine = "123456789aaa"
			case "profile-volume":
				m.Volume = "vol_aaaaaaaaaaaaaaaa"
			case "profile-region":
				m.Region = "sjc"
			case "swapped-archive":
				write(archive, 42)
			case "sixty-minutes":
				w.Requested = time.Now().Add(-time.Hour)
				write(wpath, w)
			case "clock-reversed", "future":
				w.Requested = time.Now().Add(time.Hour)
				write(wpath, w)
			}
			verify := func(ctx context.Context, x *managedFly, path, key string) error {
				if key != "test" || path != archive || x.Digest != proof.Digest || x.Machine != proof.Machine || x.Volume != proof.Volume || x.Cordoned != true || x.State != "stopped" {
					t.Fatal("bad restore arguments")
				}
				checks++
				switch tc {
				case "failed-rehearsal":
					return bad
				case "during-rehearsal":
					live.Zone = "b"
				case "during-verify-file":
					write(path, 42)
				case "during-verify-witness":
					w.Created = "other"
					write(wpath, w)
				case "corrupt-after-switch":
					write(rpath, false)
				case "age-during-check":
					w.Requested = time.Now().Add(-time.Hour)
					write(wpath, w)
				}
				return nil
			}
			c := cli{stdout: io.Discard, stderr: io.Discard, configDir: dir}
			err = c.resumeDetached(t.Context(), &m, args, run, verify, callback)
			success := tc == "ok" || tc == "pause"
			if (err == nil) != (success || tc == "plan") || volumeGone != (success || tc == "failure-after-destroy") || machineDeletes != 1 {
				t.Fatalf("incorrect resume result: %v deleted=%t", err, volumeGone)
			}
			if tc == "plan" && checks != 1 {
				t.Fatal("plan triggered verification")
			}
			if volumeGone {
				if c.resumeDetached(t.Context(), &m, args, run, verify, callback) == nil || volumeDeletes != 1 {
					t.Fatal("repeated volume deletion")
				}
			}
		})
	}
}
