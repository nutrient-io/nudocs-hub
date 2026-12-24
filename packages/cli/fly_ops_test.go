package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func opTarget(t *testing.T) (managedFly, flyAppRecord, []flyMachineRecord, []flyVolumeRecord) {
	t.Helper()
	m := managedFly{App: "nhub-" + strings.Repeat("a", 24), Org: "fixture"}
	a := flyAppRecord{Name: m.App, Hostname: m.App + ".fly.dev", Network: m.App}
	a.Organization.Slug = m.Org
	spec := `{"id":"82d4d75c015758","state":"started","region":"iad","instance_id":"instance","updated_at":"now","cordoned":false,
 "image_ref":{"registry":"registry.fly.io","repository":"APPNAME","digest":"sha256:DIGEST","labels":{"org.opencontainers.image.revision":"REVISION"}},
 "config":{"env":{"APP_ORIGIN":"https://APPNAME.fly.dev","AUTH_MODE":"oidc","OIDC_PROVIDER":"github","MANAGED_FLY_RENDERER":"1","ALLOW_DIRECT_FLY_ORIGIN":"1","CONTENT_ORIGIN_TEMPLATE":"https://{label}.avelyn.app"},
 "image":"registry.fly.io/APPNAME:release-1","mounts":[{"encrypted":true,"name":"hubdata","size_gb":1,"path":"/data","volume":"vol_409qy65mx8k55324"}],"services":[{"internal_port":8080}]}}`
	var x flyMachineRecord
	if err := json.Unmarshal([]byte(strings.NewReplacer("APPNAME", m.App, "DIGEST", strings.Repeat("a", 64), "REVISION", managedBase).Replace(spec)), &x); err != nil {
		t.Fatal(err)
	}
	v := flyVolumeRecord{ID: x.Config.Mounts[0].Volume, Attached: x.ID, Name: "hubdata", Region: x.Region, Encrypted: true, Size: 1, State: "created"}
	return m, a, []flyMachineRecord{x}, []flyVolumeRecord{v}
}
func TestFlyTargetIdentity(t *testing.T) {
	for _, tc := range []string{"valid", "org", "host", "network", "ambiguous", "new machine", "unmounted", "region", "wrong image", "port", "policy", "transition", "missing cordon", "unencrypted", "extra volume", "changed volume"} {
		t.Run(tc, func(t *testing.T) {
			m, a, x, v := opTarget(t)
			if err := m.checkTarget(a, x, v); err != nil {
				t.Fatal(err)
			}
			switch tc {
			case "org":
				a.Organization.Slug = "different"
			case "host":
				a.Hostname = "different.fly.dev"
			case "network":
				a.Network = "default"
			case "ambiguous":
				x = append(x, x[0])
			case "new machine":
				x[0].ID = "88000000555555"
				v[0].Attached = x[0].ID
			case "unmounted":
				x[0].Config.Mounts = nil
			case "region":
				v[0].Region = "fra"
			case "wrong image":
				x[0].ImageRef.Repository = "unrelated"
			case "port":
				x[0].Config.Services[0].Port = 8888
			case "policy":
				delete(x[0].Config.Env, "MANAGED_FLY_RENDERER")
			case "transition":
				x[0].State = "stopping"
			case "missing cordon":
				x[0].Cordoned = nil
			case "unencrypted":
				v[0].Encrypted = false
			case "extra volume":
				v = append(v, v[0])
			case "changed volume":
				v[0].ID = "vol_aaaaabbbbb11111"
				x[0].Config.Mounts[0].Volume = v[0].ID
			}
			if (m.checkTarget(a, x, v) == nil) != (tc == "valid") {
				t.Fatal("incorrect authorization")
			}
		})
	}
}
func TestFlyUpgradeNoChangeWithoutConfirmation(t *testing.T) {
	m, a, x, v := opTarget(t)
	x[0].ImageRef.Labels["io.nudocs.hub.fly-runtime"] = "managed-2"
	if e := m.checkTarget(a, x, v); e != nil {
		t.Fatal(e)
	}
	c := cli{configDir: t.TempDir(), stdout: io.Discard, stderr: io.Discard}
	if err := c.flyUpgrade(t.Context(), &m, "upgrade", nil); err != nil {
		t.Fatal(err)
	}
	for _, change := range []func(*managedFly){
		func(mm *managedFly) { mm.Runtime = "" },
		func(mm *managedFly) { mm.Runtime = "unknown" },
		func(mm *managedFly) { mm.Revision = "08c7bed5b5e767f05e52420999591c413e64584d" },
		func(mm *managedFly) { mm.Revision = "2b36312d2323326fb12b642cd050d9c92ebf9ee1" },
	} {
		other := m
		change(&other)
		if c.flyUpgrade(t.Context(), &other, "upgrade", nil) == nil {
			t.Fatal("accepted an unrelated runtime or previous base")
		}
	}
	if err := c.flyUpgrade(t.Context(), &m, "upgrade", []string{"--confirm", "different"}); err == nil {
		t.Fatal("wrong confirmation")
	}
	r := flyRollbackRecord{App: m.App, Org: m.Org, Machine: m.Machine, Volume: m.Volume, From: "sha256:" + strings.Repeat("b", 64), To: m.Digest}
	if !r.valid(&m) {
		t.Fatal("matching receipt refused")
	}
	r.Volume += "wrong"
	if r.valid(&m) {
		t.Fatal("other volume accepted")
	}
	dir := filepath.Join(c.configDir, "deployments")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := persistRollback(filepath.Join(dir, m.App+".rollback.json.pending"), r); err != nil {
		t.Fatal(err)
	}
	if err := c.flyUpgrade(t.Context(), &m, "upgrade", nil); err == nil {
		t.Fatal("replaced unresolved receipt")
	}
}
func TestFlyRemoteRegistryBinding(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses isolated POSIX executable")
	}
	m, _, _, _ := opTarget(t)
	m.Dir = t.TempDir()
	if err := os.WriteFile(filepath.Join(m.Dir, "flyctl"), []byte("#!/bin/sh\necho fixture\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", m.Dir)
	old := http.DefaultTransport
	defer func() { http.DefaultTransport = old }()
	body := `{"config":{"digest":"sha256:` + strings.Repeat("b", 64) + `"}}`
	hash := sha256.Sum256([]byte(body))
	digest := "sha256:" + hex.EncodeToString(hash[:])
	tag := "nhub-" + strings.Repeat("b", 24)
	for _, test := range []string{"ok", "redirect", "digest mismatch"} {
		http.DefaultTransport = rendererTransport(func(r *http.Request) (*http.Response, error) {
			if r.URL.String() != "https://registry.fly.io/v2/"+m.App+"/manifests/"+tag {
				t.Fatal("unexpected registry URL")
			}
			status := 200
			headers := http.Header{}
			headers.Set("Docker-Content-Digest", digest)
			if test == "redirect" {
				status = 302
				headers.Set("Location", "https://refused.example/")
			}
			if test == "digest mismatch" {
				headers.Set("Docker-Content-Digest", "sha256:"+strings.Repeat("0", 64))
			}
			return &http.Response{StatusCode: status, Header: headers, Body: io.NopCloser(strings.NewReader(body))}, nil
		})
		d, e := m.resolveCandidate(context.Background(), "registry.fly.io/"+m.App+":"+tag)
		if (test == "ok") != (e == nil && d == digest) {
			t.Fatal(test, e)
		}
	}
}
func TestFlyTargetArguments(t *testing.T) {
	name := "nhub-" + strings.Repeat("1", 24)
	for _, bad := range [][]string{{"--app", name}, {"--app", name, "--org", "a", "--org", "b"}, {"--app", "nhub-prod", "--org", "a"}, {"--app", name, "--org", "-extra"}} {
		if _, _, e := flyTargetFlags(bad); e == nil {
			t.Fatal("bad target flags")
		}
	}
}
