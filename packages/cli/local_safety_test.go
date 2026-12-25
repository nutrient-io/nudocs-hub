package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestLocalDockerBoundsInheritedOutput(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("requires a POSIX shell")
	}
	// Docker reports success, but a plugin still holds its output pipes.
	// The finite sleep lets the regression fail without hanging the suite.
	dir := t.TempDir()
	const docker = "#!/bin/sh\n/bin/sleep 9 &\necho partial\nexit 0\n"
	if err := os.WriteFile(filepath.Join(dir, "docker"), []byte(docker), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	out, err := localDocker(t.Context())("", "compose", "version")
	if out != "" || err == nil || !strings.Contains(err.Error(), "output stayed open") {
		t.Fatalf("expected an output timeout and no partial result, got %q, %v", out, err)
	}
}

func TestDockerPluginEnvironment(t *testing.T) {
	keys := strings.Fields("ProgramFiles ProgramData ProgramW6432 SystemDrive windir PATHEXT ComSpec")
	for _, key := range keys {
		t.Setenv(key, "local-test-"+key)
	}
	env := strings.Join(dockerEnv(), "\n") + "\n"
	for _, key := range keys {
		if !strings.Contains(env, key+"=local-test-"+key+"\n") {
			t.Errorf("missing %s", key)
		}
	}
}

func TestManagedLoopbackConflicts(t *testing.T) {
	for _, host := range []string{"0.0.0.0", "::1", "::"} {
		t.Run(host, func(t *testing.T) {
			network := "tcp6"
			if host == "0.0.0.0" {
				network = "tcp4"
			}
			l, err := net.Listen(network, net.JoinHostPort(host, "0"))
			if err != nil {
				t.Skip("address family unavailable")
			}
			defer l.Close()
			_, port, _ := net.SplitHostPort(l.Addr().String())
			f, c := newLocalFixture(t)
			if err := c.local("doctor", []string{"--port", port}, f.docker); err == nil {
				t.Error("doctor missed active listener")
			}
			if host == "::1" {
				conn, err := localHTTP.DialContext(t.Context(), "tcp", "hub.localhost:"+port)
				if err == nil {
					conn.Close()
					t.Fatal("managed hostname should never dial ::1")
				}
			}
		})
	}
}

func TestLocalPublishingDestination(t *testing.T) {
	for _, test := range []struct{ name, env, token, want string }{
		{"stored", "", "", "https://company.example"},
		{"env", "https://ci.example", "ignored-environment-value", "https://ci.example"},
		{"invalid override", "https://ci.example", "", "HUB_URL"},
		{"token without URL", "", "ignored-environment-value", "HUB_TOKEN"},
	} {
		t.Run(test.name, func(t *testing.T) {
			f, c := newLocalFixture(t)
			var notices bytes.Buffer
			c.stderr = &notices
			t.Setenv("HUB_URL", test.env)
			t.Setenv("HUB_TOKEN", test.token)
			old := config{URL: "https://company.example", Token: "aht.ignored-test-value"}
			raw, _ := json.Marshal(old)
			path := filepath.Join(c.configDir, "config.json")
			if err := os.WriteFile(path, raw, 0600); err != nil {
				t.Fatal(err)
			}
			if err := c.local("up", []string{"--port", f.port}, f.docker); err != nil {
				t.Fatal(err)
			}
			after, err := os.ReadFile(path)
			log := notices.String() + c.stdout.(*bytes.Buffer).String()
			if err != nil || !bytes.Equal(raw, after) || c.auth != nil || !strings.Contains(log, test.want) || !strings.Contains(log, "nhub login --url http://hub.localhost:"+f.port) || strings.Contains(log, "ignored-") {
				t.Fatalf("wrong destination warning or login modified")
			}
		})
	}
}

func TestLocalRequiresApprovalOnChange(t *testing.T) {
	f, c := newLocalFixture(t)
	if err := c.local("up", []string{"--port", f.port}, f.docker); err != nil {
		t.Fatal(err)
	}
	original := localCompose
	t.Cleanup(func() { localCompose = original })
	localCompose += "# different distribution\n"
	if err := c.local("up", nil, f.docker); err == nil || !strings.Contains(err.Error(), "--upgrade") || f.up != 1 {
		t.Fatal("silent template change")
	}
	if err := c.local("doctor", nil, f.docker); err == nil ||
		!strings.Contains(err.Error(), "Hub "+localHubVersion) ||
		!strings.Contains(err.Error(), "stack.json") || !strings.Contains(err.Error(), "both volumes") {
		t.Fatalf("missing upgrade target or backup guidance: %v", err)
	}
	if err := c.local("up", []string{"--upgrade"}, f.docker); err == nil || f.up != 1 {
		t.Fatal("upgraded while running")
	}
	if err := c.local("stop", nil, f.docker); err != nil {
		t.Fatal(err)
	}
	// Stand in for a stopped managed service. The fixture reuses its HTTP server.
	f.server.Close()
	f2, _ := newLocalFixture(t)
	f2.project = f.project
	f2.port = f.port
	if err := c.local("up", []string{"--upgrade"}, func(input string, args ...string) (string, error) {
		if args[0] == "compose" && len(args) > 5 && (args[5] == "up" || args[5] == "port") {
			return f2.docker(input, args...)
		}
		return f.docker(input, args...)
	}); err != nil {
		t.Fatal(err)
	}
	if err := c.local("up", nil, f2.docker); err != nil {
		t.Fatal(err)
	}
}

func TestPinnedLocalTemplate(t *testing.T) {
	for _, fragment := range []string{
		"postgres:16-alpine@sha256:38fc304aa5b136f221507ef048367b45c83eb46f171b72bb944de128966a79d6\n",
		"BLOB_VOLUME_ROOT: /var/lib/nudocs-hub/blobs\n",
		"ghcr.io/nutrient-io/nudocs-hub-oss@sha256:378a3989bc6b238ec5cbde998decc4e38047b33e9865a3fcead8c137c101f2cb\n",
	} {
		if !strings.Contains(localCompose, fragment) {
			t.Errorf("missing pinned setting %q", fragment)
		}
	}
}

func TestLocalRejectsOtherHubVersion(t *testing.T) {
	f, c := newLocalFixture(t)
	f.server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"ok":true,"version":"0.1.4"}`))
	})
	if err := c.local("up", []string{"--port", f.port}, f.docker); err == nil || !strings.Contains(err.Error(), "0.1.5") {
		t.Fatalf("expected a pinned-version mismatch, got %v", err)
	}
	if err := c.local("doctor", nil, f.docker); err == nil {
		t.Fatal("doctor accepted another Hub version")
	}
	if strings.Contains(c.stdout.(*bytes.Buffer).String(), "Local Hub ready") {
		t.Fatal("advised signing in before the pinned server was ready")
	}
}

func TestInterruptedUpgradeRequiresReviewInBothCLIs(t *testing.T) {
	f, c := newLocalFixture(t)
	if err := c.local("up", []string{"--port", f.port}, f.docker); err != nil {
		t.Fatal(err)
	}
	if err := c.local("stop", nil, f.docker); err != nil {
		t.Fatal(err)
	}
	f.server.Close()
	old := localCompose
	t.Cleanup(func() { localCompose = old })
	localCompose += "# next distribution\n"
	interrupted := errors.New("interrupted after migrations")
	if err := c.local("up", []string{"--upgrade"}, func(input string, args ...string) (string, error) {
		if args[0] == "compose" && len(args) > 5 && args[5] == "up" {
			return "", interrupted
		}
		return f.docker(input, args...)
	}); !errors.Is(err, interrupted) {
		t.Fatalf("expected interrupted upgrade, got %v", err)
	}
	for _, template := range []string{localCompose, old} {
		localCompose = template
		if err := c.local("up", nil, f.docker); err == nil || !strings.Contains(err.Error(), "--upgrade") || f.up != 1 {
			t.Fatalf("unreviewed restart after interrupted migration: %v", err)
		}
	}
}
