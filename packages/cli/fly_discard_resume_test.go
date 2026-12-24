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

func TestStoppedDiscardRetry(t *testing.T) {
	for _, scenario := range []string{"attached", "detached", "drift", "new-volume", "expired", "no-ack", "missing-proof", "replay"} {
		t.Run(scenario, func(t *testing.T) {
			githubFixtureCLI(t, "gone")
			dir := os.Getenv("PATH")
			m, app, x, v := opTarget(t)
			x[0].State = "stopped"
			*x[0].Cordoned = true
			x[0].ImageRef.Labels["io.nudocs.hub.fly-runtime"] = "managed-2"
			if e := m.checkTarget(app, x, v); e != nil {
				t.Fatal(e)
			}
			vol := detachVolume{flyVolumeRecord: v[0], Zone: "z", HostStatus: "ok", Created: "2026-12-20T12:00:00Z"}
			c := cli{configDir: dir, stdout: io.Discard, stderr: io.Discard}
			g := githubRegistration{Origin: m.origin(), Owner: 2, State: "registered", Slug: "nhub-test-app", ClientDigest: vcSHA([]byte("fixture-client-identifier")), Created: time.Now().Add(-time.Minute).UTC(), App: 1}
			if e := g.save(dir, true); e != nil {
				t.Fatal(e)
			}
			write := func(name string, value any) {
				b, e := json.Marshal(value)
				if e != nil || os.WriteFile(filepath.Join(dir, name), b, 0600) != nil {
					t.Fatal("fixture")
				}
			}
			write("events", []githubDestroyEvent{{Action: "integration.destroy", ActorID: 2, Created: time.Now().UnixMilli(), ClientID: "fixture-client-identifier"}})
			if scenario != "missing-proof" {
				t.Setenv("NHUB_GITHUB_SECURITY_LOG", filepath.Join(dir, "events"))
			} else {
				t.Setenv("NHUB_GITHUB_SECURITY_LOG", "")
			}
			if e := os.Mkdir(filepath.Join(dir, "deployments"), 0700); e != nil {
				t.Fatal(e)
			}
			op := flyRemoval{target: &m, receipt: filepath.Join(dir, "deployments", m.App+".retired."), discardSecrets: recoveryCommitment(map[string]string{"ADMIN_EMAILS": "x", "GITHUB_ALLOWED_EMAILS": "y", "ALLOWED_EMAIL_DOMAINS": "z"}), callback: func(context.Context, string) error { return errGitHubReceipt }}
			if e := op.recordDiscard(t.Context(), vol); !errors.Is(e, errGitHubReceipt) {
				t.Fatal("expected a post-stop interruption", e)
			}
			var saved stoppedDiscard
			if readPrivateReceipt(op.discardPath(), &saved) != nil {
				t.Fatal("missing journal")
			}
			if scenario == "detached" || scenario == "new-volume" || scenario == "replay" {
				if e := op.armDetach(saved); e != nil {
					t.Fatal(e)
				}
				vol.Attached = ""
				x = []flyMachineRecord{}
			}
			if scenario == "replay" {
				write("deployments/"+filepath.Base(op.discardPath())+".deleting", "uncertain")
			}
			if scenario == "drift" {
				x[0].InstanceID = "restart"
			}
			if scenario == "new-volume" {
				vol.Zone = "other"
			}
			if scenario == "expired" {
				saved.Requested = time.Now().Add(-time.Hour)
				write("deployments/"+filepath.Base(op.discardPath()), saved)
			}
			write("status", app)
			write("machines", x)
			write("volumes", []detachVolume{vol})
			vol.Attached = ""
			write("detached", []detachVolume{vol})
			script := `#!/bin/bash
set -eu
cd "${0%/*}"
case "$1 $2" in
 'status --json'|'machines list'|'volumes list') /bin/cat "$1";;
 'secrets list') echo '[{"Name":"ADMIN_EMAILS","Digest":"x","Status":"Deployed"},{"Name":"GITHUB_ALLOWED_EMAILS","Digest":"y","Status":"Deployed"},{"Name":"ALLOWED_EMAIL_DOMAINS","Digest":"z","Status":"Deployed"}]';;
 'machine destroy') echo machine >> actions; echo '[]' >machines; /bin/cat detached >volumes;;
 'volumes destroy') echo volume >> actions; echo '[]' >volumes;;
 *) echo unexpected >>actions; exit 1;;
esac
`
			if e := os.WriteFile(filepath.Join(dir, "flyctl"), []byte(script), 0700); e != nil {
				t.Fatal(e)
			}
			args := []string{"remove", "--app", m.App, "--org", m.Org, "--discard-empty", "--confirm", m.App, "--confirm-volume", m.Volume, "--oauth-retired", m.origin() + "/auth/callback", "--resume-discard"}
			if scenario != "no-ack" {
				args = append(args, "--unchanged-since-stop")
			}
			e := c.flyDispatch(args, false)
			data, _ := os.ReadFile(filepath.Join(dir, "actions"))
			want := map[string]string{"attached": "machine volume", "detached": "volume"}[scenario]
			if (want == "") != (e != nil) || strings.Join(strings.Fields(string(data)), " ") != want {
				t.Fatalf("wanted %q, actions %q, error %v", want, data, e)
			}
		})
	}
}
