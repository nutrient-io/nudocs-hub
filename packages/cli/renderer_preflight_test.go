package main

import (
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestProviderRendererPreflight(t *testing.T) {
	for _, provider := range []string{"vercel", "cloudflare"} {
		t.Run(provider, func(t *testing.T) {
			p, root := vcFixture(t)
			githubFixtureCLI(t, "live")
			state := t.TempDir()
			if e := os.Chmod(state, 0700); e != nil {
				t.Fatal(e)
			}
			t.Setenv("GH_CONFIG_DIR", state)
			t.Setenv("GH_TOKEN", "")
			t.Setenv("GITHUB_TOKEN", "")
			old := flyHTTP
			t.Cleanup(func() { flyHTTP = old })
			checks := 0
			flyHTTP = &http.Client{Transport: rendererTransport(func(req *http.Request) (*http.Response, error) {
				checks++
				if req.Method != "GET" || req.URL.String() != (flyPlan{app: p.App}).frame()+"/__shim/interactive" {
					t.Fatal("unexpected renderer probe")
				}
				return &http.Response{StatusCode: 404, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(""))}, nil
			})}
			c := cli{configDir: root, stdout: io.Discard, stderr: io.Discard}
			args := []string{provider, "--app", p.App, "--scope", p.Scope, "--admin", "owner@example.test", "--yes", "--state-dir", state}
			if provider == "cloudflare" {
				args = append(args, "--account", strings.Repeat("a", 32), "--subdomain", "test")
			}
			if err := c.deploy(append(args, "--plan")); err != nil || checks != 0 {
				t.Fatal("plan reached renderer", err)
			}
			if err := c.deploy(args); !errors.Is(err, errManagedFrameBinding) || checks != 1 {
				t.Fatal("missing renderer preflight", err)
			}
			for _, name := range []string{"project", "db", "blob"} {
				if _, err := os.Stat(filepath.Join(root, name)); !os.IsNotExist(err) {
					t.Fatal("unexpected provider write", name)
				}
			}
		})
	}
}
