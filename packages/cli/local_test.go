package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Exercise the real command orchestration with no access to a Docker daemon,
// registry, saved Hub login or existing data. Only the loopback probe is real.
type localFixture struct {
	t                      *testing.T
	engine, project, issue string
	server                 *httptest.Server
	port                   string
	started, running       bool
	up, stopped            int
}

func newLocalFixture(t *testing.T) (*localFixture, *cli) {
	t.Helper()
	t.Setenv("DOCKER_HOST", "unix:///test.socket")
	t.Setenv("DOCKER_CONTEXT", "")
	f := &localFixture{t: t, engine: "local-engine"}
	f.server = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/healthz" || !strings.HasPrefix(r.Host, "hub.localhost:") || r.Header.Get("Authorization") != "" {
			t.Error("unexpected local probe")
		}
		fmt.Fprint(w, `{"ok":true,"version":"0.1.5"}`)
	}))
	_, f.port, _ = net.SplitHostPort(f.server.Listener.Addr().String())
	f.server.Listener.Close()
	return f, &cli{stdout: &bytes.Buffer{}, stderr: io.Discard, configDir: t.TempDir()}
}

func (f *localFixture) docker(input string, args ...string) (string, error) {
	t := f.t
	if args[0] == "network" {
		return "", fmt.Errorf("network inventory unavailable in this fixture")
	}
	if len(args) > 1 && args[0] == "compose" && args[1] == "version" {
		return "2.38.0", nil
	}
	if args[0] == "info" {
		return f.engine, nil
	}
	if args[0] == "compose" {
		project := args[2]
		for _, needle := range []string{"127.0.0.1:", "DWS_API_KEY: \"\"", "DWS_RENDITIONS: \"0\"", project + "_blobs", project + "_pgdata", "nudocs-hub-oss@sha256:"} {
			if !strings.Contains(input, needle) {
				t.Fatal("wrong Compose input: " + needle)
			}
		}
		if strings.Contains(input, "${") || strings.Contains(input, "__PORT__") {
			t.Fatal("untrusted environment interpolation")
		}
		if f.project != "" && f.project != project {
			t.Fatal("lost stored project ID")
		}
		switch args[5] {
		case "config":
			db := project + "_pgdata"
			if f.issue == "hijacked" {
				db = "unrelated"
			}
			return fmt.Sprintf(`{"name":%q,"volumes":{"blobs":{"name":%q},"pgdata":{"name":%q}}}`, project, project+"_blobs", db), nil
		case "up":
			if !strings.Contains(input, "127.0.0.1:"+f.port+":8080") {
				t.Error("lost port")
			}
			if !f.started {
				f.project = project
				l, err := net.Listen("tcp4", "127.0.0.1:"+f.port)
				if err != nil {
					t.Fatal(err)
				}
				f.server.Listener = l
				f.server.Start()
				t.Cleanup(f.server.Close)
			}
			f.started = true
			f.running = true
			f.up++
			return "", nil
		case "stop":
			f.stopped++
			f.running = false
			return "", nil
		case "port":
			if f.issue == "external" {
				return "0.0.0.0:" + f.port, nil
			}
			return "127.0.0.1:" + f.port, nil
		}
	}
	if args[0] == "ps" {
		filter := args[len(args)-1]
		switch {
		case strings.HasPrefix(filter, "label="):
			if f.started {
				return "db-id\nhub-id", nil
			}
		case f.issue == "shared":
			return "another-db", nil
		case strings.HasSuffix(filter, "_blobs"):
			return "hub-id", nil
		default:
			return "db-id", nil
		}
		return "", nil
	}
	if args[0] == "inspect" {
		if args[len(args)-1] == "db-id" {
			return "postgres true", nil
		}
		return fmt.Sprint("hub ", f.running), nil
	}
	if args[0] == "volume" {
		name := strings.TrimSuffix(strings.TrimPrefix(args[len(args)-1], "name=^"), "$")
		if args[1] == "ls" {
			if f.issue == "missing" || !f.started && f.issue != "collision" {
				return "", nil
			}
			return name, nil
		}
		if f.issue == "foreign" {
			return "other pgdata", nil
		}
		return f.project + " " + strings.TrimPrefix(name, f.project+"_"), nil
	}
	t.Fatalf("unexpected docker command %v", args)
	return "", nil
}

func TestLocalInterruptedFirstStart(t *testing.T) {
	// stack.json is written before Compose runs. Started may still be false
	// after a failed pull, a partial startup, or an interrupted final save.
	for _, test := range []struct {
		name                            string
		containers, pgdata, blobs, safe bool
	}{
		{"no resources yet", false, false, false, true},
		{"both retained before containers", false, true, true, true},
		{"both retained with containers", true, true, true, true},
		{"lost database", false, false, true, false},
		{"lost documents", false, true, false, false},
		{"containers lost both volumes", true, false, false, false},
		{"containers lost database", true, false, true, false},
		{"containers lost documents", true, true, false, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			f, _ := newLocalFixture(t)
			f.project = "nhub-" + strings.Repeat("a", 32)
			f.started = test.containers
			s := localStack{Project: f.project, Engine: f.engine, Port: 8080}
			run := func(input string, args ...string) (string, error) {
				if args[0] == "volume" && args[1] == "ls" {
					name := strings.TrimSuffix(strings.TrimPrefix(args[len(args)-1], "name=^"), "$")
					if (test.pgdata && name == s.Project+"_pgdata") || (test.blobs && name == s.Project+"_blobs") {
						return name, nil
					}
					return "", nil
				}
				if !test.containers && args[0] == "ps" {
					return "", nil
				}
				return f.docker(input, args...)
			}
			_, err := s.validate(run, false)
			if (err == nil) != test.safe {
				t.Fatalf("safe=%t, validation error=%v", test.safe, err)
			}
		})
	}
}

func TestLocalLifecycle(t *testing.T) {
	f, c := newLocalFixture(t)
	path := filepath.Join(c.configDir, "local", "stack.json")
	if err := c.local("doctor", []string{"--port", f.port}, f.docker); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("doctor unexpectedly wrote state")
	}
	if err := c.local("up", []string{"--port", f.port, "--subnet", "172.22.248.0/24"}, f.docker); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var s localStack
	if json.Unmarshal(raw, &s) != nil || !projectName.MatchString(s.Project) || !s.Started || s.Subnet != "172.22.248.0/24" {
		t.Fatal("invalid profile")
	}
	if err := c.local("up", nil, f.docker); err != nil {
		t.Fatal(err)
	}
	if err := c.local("doctor", nil, f.docker); err != nil {
		t.Fatal(err)
	}
	if err := c.local("up", []string{"--port", "1025"}, f.docker); err == nil {
		t.Fatal("port changed on running Hub")
	}
	for _, issue := range []string{"foreign", "shared", "missing", "external"} {
		f.issue = issue
		if err := c.local("doctor", nil, f.docker); err == nil {
			t.Errorf("missed %s", issue)
		}
		if issue != "external" && c.local("up", nil, f.docker) == nil {
			t.Errorf("unsafe up with %s", issue)
		}
	}
	f.issue = ""
	f.engine = "other"
	if c.local("stop", nil, f.docker) == nil {
		t.Fatal("accepted changed Docker engine")
	}
	f.engine = s.Engine
	if err := c.local("stop", nil, f.docker); err != nil {
		t.Fatal(err)
	}
	if f.running || f.stopped != 1 || f.up != 2 {
		t.Fatal("unexpected lifecycle")
	}
	if after, _ := os.ReadFile(path); !bytes.Equal(raw, after) {
		t.Fatal("stop removed profile")
	}
}

func TestLocalRejectsUnsafeStart(t *testing.T) {
	f, c := newLocalFixture(t)
	for _, issue := range []string{"collision", "hijacked"} {
		f.issue = issue
		if c.local("up", nil, f.docker) == nil {
			t.Error("accepted " + issue)
		}
	}
	f.issue = ""
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	_, port, _ := net.SplitHostPort(l.Addr().String())
	for _, args := range [][]string{{"--port", "0"}, {"--port", "70000"}, {"--port", port}, {"--subnet", "8.8.8.0/24"}, {"--subnet", "172.22.1.1/24"}} {
		if c.local("up", args, f.docker) == nil {
			t.Errorf("accepted %v", args)
		}
	}
	t.Setenv("DOCKER_HOST", "ssh://remote.invalid")
	if c.local("up", nil, f.docker) == nil || f.up != 0 {
		t.Fatal("accepted a remote Docker host")
	}
}
func TestLocalCommandsIgnoreAmbientSettings(t *testing.T) {
	for _, key := range []string{"HUB_URL", "HUB_TOKEN", "DWS_API_KEY", "DWS_RENDITIONS", "COMPOSE_FILE", "COMPOSE_PROJECT_NAME", "NUDOCS_HUB_IMAGE", "HUB_RELEASE_URL"} {
		t.Setenv(key, "ignored-test-setting")
	}
	if strings.Contains(strings.Join(dockerEnv(), "\n"), "ignored-test-setting") {
		t.Fatal("leaked configuration")
	}
	c := &cli{configDir: t.TempDir(), stdout: io.Discard, stderr: io.Discard, startUpdateCheckFn: func(context.Context) <-chan string { t.Fatal("unexpected update check"); return nil }}
	for _, action := range []string{"up", "stop", "doctor"} {
		if c.run([]string{action, "--bad-flag"}) != 2 {
			t.Error("expected usage error")
		}
	}
}
