package main

import (
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

//go:embed local-compose.yaml
var localCompose string

// Keep this health check in sync with the pinned public index in local-compose.yaml.
const localHubVersion = "0.1.5"

type localStack struct {
	Project  string `json:"project"`
	Engine   string `json:"engine"`
	Port     int    `json:"port"`
	Subnet   string `json:"subnet,omitempty"`
	Started  bool   `json:"started"`
	Template string `json:"template_sha256,omitempty"`
}

var projectName = regexp.MustCompile("^nhub-[0-9a-f]{32}$")

// Never inherit Compose overrides, .env, Hub credentials, DWS or agent settings.
// Keep Docker's selected local context and registry configuration.
func dockerEnv() []string {
	env := []string{"COMPOSE_DISABLE_ENV_FILE=1"}
	for _, key := range strings.Fields("HOME PATH USERPROFILE APPDATA LOCALAPPDATA SystemRoot TEMP TMP TMPDIR XDG_RUNTIME_DIR XDG_CONFIG_HOME DOCKER_CONTEXT DOCKER_CONFIG DOCKER_HOST ProgramFiles ProgramData ProgramW6432 SystemDrive windir PATHEXT ComSpec") {
		if value := os.Getenv(key); value != "" {
			env = append(env, key+"="+value)
		}
	}
	return env
}

type dockerCommand func(input string, args ...string) (string, error)

func localDocker(ctx context.Context) dockerCommand {
	return func(input string, args ...string) (string, error) {
		cmd := exec.CommandContext(ctx, "docker", args...)
		// A Compose plugin can keep the pipes open after Docker exits or is killed.
		cmd.WaitDelay = 5 * time.Second
		cmd.Env = dockerEnv()
		cmd.Dir = os.TempDir()
		cmd.Stdin = strings.NewReader(input)
		output, err := cmd.Output()
		if err != nil {
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				return "", errors.New("local setup timed out after four minutes. Inspect Docker image pulls and container health before retrying")
			}
			if ctx.Err() != nil {
				return "", ctx.Err()
			}
			if errors.Is(err, exec.ErrWaitDelay) {
				return "", errors.New("Docker exited but its output stayed open; check the local stack before retrying")
			}
			if errors.Is(err, exec.ErrNotFound) {
				return "", errors.New("install Docker with Compose v2 and start the local Docker engine")
			}
			// Raw daemon messages may contain credentials. Report only known conditions.
			var exit *exec.ExitError
			if errors.As(err, &exit) {
				msg := string(exit.Stderr)
				switch {
				case poolExhaustion(msg):
					return "", errAddressPools
				case strings.Contains(msg, "port is already allocated"):
					return "", errors.New("port in use; choose another with nhub up --port")
				case strings.Contains(msg, "unauthorized") || strings.Contains(msg, "pull access denied"):
					return "", errors.New("Docker cannot pull the public image; check registry access")
				}
			}
			return "", fmt.Errorf("Docker %s failed; check the local engine and Docker Compose v2", args[0])
		}
		return strings.TrimSpace(string(output)), nil
	}
}

func localEngine(run dockerCommand) (string, error) {
	host := os.Getenv("DOCKER_HOST")
	if host == "" || os.Getenv("DOCKER_CONTEXT") != "" {
		var err error
		host, err = run("", "context", "inspect", "--format", "{{.Endpoints.docker.Host}}")
		if err != nil {
			return "", err
		}
	}
	if !strings.HasPrefix(host, "unix:///") && !strings.HasPrefix(host, "npipe:////./pipe/") {
		return "", errors.New("choose a local Docker socket or named pipe before running a development Hub")
	}
	composeVersion, err := run("", "compose", "version", "--short")
	if err != nil {
		return "", err
	}
	major, _, _ := strings.Cut(strings.TrimPrefix(composeVersion, "v"), ".")
	if n, err := strconv.Atoi(major); err != nil || n < 2 {
		return "", errors.New("install Docker Compose v2 or later")
	}
	id, err := run("", "info", "--format", "{{.ID}}")
	if err != nil {
		return "", err
	}
	if id == "" || id == "<no value>" {
		return "", errors.New("cannot identify the Docker engine")
	}
	return id, nil
}

func (s localStack) compose(run dockerCommand, args ...string) (string, error) {
	body := strings.NewReplacer("__PORT__", strconv.Itoa(s.Port), "__PROJECT__", s.Project).Replace(localCompose)
	if s.Subnet != "" {
		body += "networks:\n  default:\n    ipam:\n      config:\n        - subnet: " + s.Subnet + "\n"
	}
	return run(body, append([]string{"compose", "-p", s.Project, "-f", "-"}, args...)...)
}

// Validate the actual names Compose resolved, then check Docker's labels
// and every existing attachment. Project names alone do not isolate volumes.
func (s localStack) validate(run dockerCommand, fresh bool) (bool, error) {
	raw, err := s.compose(run, "config", "--format", "json")
	if err != nil {
		return false, err
	}
	var cfg struct {
		Name    string
		Volumes map[string]struct {
			Name     string
			External bool
		}
	}
	if json.Unmarshal([]byte(raw), &cfg) != nil || cfg.Name != s.Project || len(cfg.Volumes) != 2 {
		return false, errors.New("unexpected Compose project or volumes")
	}
	ids, err := run("", "ps", "-aq", "--no-trunc", "--filter", "label=com.docker.compose.project="+s.Project)
	if err != nil {
		return false, err
	}
	if fresh && ids != "" {
		return false, errors.New("project already exists; refusing to adopt it")
	}
	owned := map[string]string{}
	seen := map[string]bool{}
	running := false
	for _, id := range strings.Fields(ids) {
		info, err := run("", "inspect", "--type", "container", "--format", `{{index .Config.Labels "com.docker.compose.service"}} {{.State.Running}}`, id)
		if err != nil {
			return false, err
		}
		service, active, _ := strings.Cut(info, " ")
		if service != "hub" && service != "postgres" {
			return false, errors.New("unrecognized container in local project")
		}
		if seen[service] {
			return false, fmt.Errorf("more than one %s container in the local project; inspect Docker before continuing", service)
		}
		seen[service] = true
		owned[id] = service
		if service == "hub" && active == "true" {
			running = true
		}
	}
	volumes := map[string]string{"pgdata": "postgres", "blobs": "hub"}
	present := 0
	for key, service := range volumes {
		v, ok := cfg.Volumes[key]
		if !ok || v.External || v.Name != s.Project+"_"+key {
			return false, errors.New("unexpected volume name; refusing to start")
		}
		found, err := run("", "volume", "ls", "-q", "--filter", "name=^"+v.Name+"$")
		if err != nil {
			return false, err
		}
		if found == "" {
			if s.Started || len(owned) != 0 {
				return false, fmt.Errorf("%s volume is missing; check the Docker context or restore from backup", key)
			}
			continue
		}
		if fresh || found != v.Name {
			return false, errors.New("volume name collision; refusing to reuse existing data")
		}
		present++
		label, err := run("", "volume", "inspect", "--format", `{{index .Labels "com.docker.compose.project"}} {{index .Labels "com.docker.compose.volume"}}`, v.Name)
		if err != nil {
			return false, err
		}
		if label != s.Project+" "+key {
			return false, errors.New("volume belongs to another project; refusing to start")
		}
		attached, err := run("", "ps", "-aq", "--no-trunc", "--filter", "volume="+v.Name)
		if err != nil {
			return false, err
		}
		for _, id := range strings.Fields(attached) {
			if owned[id] != service {
				return false, fmt.Errorf("%s is attached to a different container; refusing to start", key)
			}
		}
	}
	// An interrupted first start can leave storage even before Started is
	// recorded. Never silently pair a retained volume with an empty one.
	if present != 0 && present != len(volumes) {
		return false, errors.New("incomplete local storage; preserve the remaining volume and check Docker or restore from backup")
	}
	return running, nil
}

func (s localStack) save(dir string) error {
	f, err := os.CreateTemp(dir, ".stack-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(s)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), filepath.Join(dir, "stack.json"))
}

func localCommand(action string) func(*cli, []string) error {
	return func(c *cli, args []string) error {
		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
		defer cancel()
		return c.local(action, args, localDocker(ctx))
	}
}

func validSubnet(raw string) bool {
	p, err := netip.ParsePrefix(raw)
	return err == nil && p.Addr().Is4() && p.Addr().IsPrivate() && p.Bits() == 24 && p == p.Masked()
}

// Some hosts allow a loopback bind even when a wildcard listener owns the
// port. Probe both loopbacks without sending HTTP or credentials. A running
// managed Hub is expected to answer on IPv4 alone.
func checkLocalPort(port int, running bool) error {
	for _, host := range []string{"::1", "127.0.0.1"} {
		if host == "127.0.0.1" && running {
			continue
		}
		addr := net.JoinHostPort(host, strconv.Itoa(port))
		conn, err := net.DialTimeout("tcp", addr, 500*time.Millisecond)
		if err == nil {
			conn.Close()
			return fmt.Errorf("another service answers on %s. Stop it or choose a free port with nhub up --port <number>", addr)
		}
	}
	if !running {
		listener, err := net.Listen("tcp4", "127.0.0.1:"+strconv.Itoa(port))
		if err != nil {
			return fmt.Errorf("cannot bind port %d. Choose a free port with nhub up --port <number>", port)
		}
		return listener.Close()
	}
	return nil
}

// Inspect the destination without refreshing credentials or changing login.
func (c *cli) showLocalDestination(origin string) {
	raw := strings.TrimSpace(os.Getenv("HUB_URL"))
	token := strings.TrimSpace(os.Getenv("HUB_TOKEN"))
	c.secret(token)
	if token != "" {
		c.note("HUB_TOKEN overrides the saved login. Unset HUB_TOKEN and HUB_URL before switching to local sign-in.\n")
		if url, err := normalizeHubURL(raw); err == nil {
			c.note("Environment publishing destination: %s\n", url)
		} else {
			c.note("Publishing is blocked until HUB_URL is a valid origin.\n")
		}
		return
	}
	stored, err := c.readConfig(false)
	if err != nil {
		c.note("Cannot verify saved login. Check nhub whoami before publishing.\n")
		return
	}
	if raw != "" {
		url, err := normalizeHubURL(raw)
		if err != nil || stored == nil || url != stored.URL {
			c.note("HUB_URL does not match a saved login. Publishing is blocked. Unset HUB_URL before local sign-in.\n")
			return
		}
		if url != origin {
			c.note("Unset HUB_URL before local sign-in.\n")
		}
	}
	if stored == nil {
		c.note("No saved login. Sign in before publishing.\n")
	} else if stored.URL != origin {
		c.note("Warning: the CLI still publishes to %s. To switch, run nhub login --url %s\n", stored.URL, origin)
	} else {
		c.note("Saved publishing destination: %s\n", origin)
	}
}

func (c *cli) local(action string, args []string, run dockerCommand) error {
	return c.localWithRoutes(action, args, run, localHostPrefixes)
}

func (c *cli) localWithRoutes(action string, args []string, run dockerCommand, host hostPrefixes) error {
	spec := map[string]string{"up": "port subnet upgrade! verbose!", "doctor": "port verbose!", "stop": "verbose!"}[action]
	o, err := parse(args, spec)
	if err != nil {
		return err
	}
	if len(o.args) != 0 {
		return usageError("unexpected argument; see nhub --help")
	}
	if c.configDir == "" {
		return errors.New("cannot determine the Hub config directory")
	}
	dir := filepath.Join(c.configDir, "local")
	task := func() (result error) {
		var s localStack
		data, err := os.ReadFile(filepath.Join(dir, "stack.json"))
		fresh := errors.Is(err, os.ErrNotExist)
		if fresh {
			if action == "stop" {
				c.out("No CLI-managed local Hub.\n")
				return nil
			}
			id, err := newLoginID()
			if err != nil {
				return err
			}
			s.Project = "nhub-" + id
			s.Port = 8080
		} else if err != nil || json.Unmarshal(data, &s) != nil || !projectName.MatchString(s.Project) || s.Port < 1024 || s.Port > 65535 || s.Engine == "" || (s.Subnet != "" && !validSubnet(s.Subnet)) {
			return errors.New("cannot read local stack configuration; preserve stack.json and check your profile")
		}
		statePath := filepath.Join(dir, "stack.json")
		defer func() {
			if result != nil && !fresh {
				c.note("Project %s. Check docker compose -p %s ps --all and preserve %q.\n", s.Project, s.Project, statePath)
			}
		}()
		if o.has("verbose") {
			c.note("Project %s. State path %q. Checking local Docker and storage.\n", s.Project, statePath)
		}
		port, err := strconv.Atoi(o.fallback("port", strconv.Itoa(s.Port)))
		if err != nil || port < 1024 || port > 65535 {
			return usageError("--port must be 1024–65535")
		}
		if o.has("subnet") {
			if !validSubnet(o.get("subnet")) {
				return usageError("--subnet must be an unused private IPv4 /24")
			}
			if s.Started && s.Subnet != o.get("subnet") {
				return errors.New("cannot change a managed stack's subnet")
			}
			s.Subnet = o.get("subnet")
		}
		engine, err := localEngine(run)
		if err != nil {
			return err
		}
		if !fresh && s.Engine != engine {
			return errors.New("Docker engine changed; select the original local context to preserve your data")
		}
		s.Engine = engine
		running, err := s.validate(run, fresh)
		if err != nil {
			return err
		}
		if action == "stop" {
			if _, err := s.compose(run, "stop"); err != nil {
				return err
			}
			c.out("Local Hub stopped. Documents and settings retained.\n")
			return nil
		}
		if running && port != s.Port {
			return errors.New("run nhub stop before changing ports")
		}
		s.Port = port
		origin := "http://hub.localhost:" + strconv.Itoa(s.Port)
		if err := checkLocalPort(port, running); err != nil {
			return err
		}
		// A later CLI can embed a new Hub or PostgreSQL image. Never apply an
		// unrecognized definition to persisted data on an ordinary restart.
		template := fmt.Sprintf("%x", sha256.Sum256([]byte(localCompose)))
		changed := !fresh && s.Template != template
		if changed && (!o.has("upgrade") || running) {
			return fmt.Errorf("local stack definition changed or is unknown. Before switching to Hub %s, run nhub stop, back up both volumes and local/stack.json, then review the release notes. Run nhub up --upgrade to accept possible database migrations", localHubVersion)
		}
		if !changed && o.has("upgrade") {
			return errors.New("no pending stack change. Use nhub up")
		}
		if !s.Started && !running && s.Subnet != "" && !o.has("subnet") {
			if err := s.checkPendingSubnet(run, host); err != nil {
				return err
			}
		}
		if action == "doctor" {
			c.out("Docker and Compose available. Local storage checks passed. Image availability is checked at startup.\n")
			if !running {
				c.out("Local Hub is stopped. Port %d is available.\n", port)
				if !s.Started && s.Subnet == "" {
					if warning := s.poolWarning(run, host); warning != "" {
						c.note("Warning: %s\n", warning)
						return nil
					}
				}
				c.out("Run nhub up --port %d.\n", port)
				return nil
			}
		} else {
			if fresh {
				s.Template = template
			} else if changed {
				// Compose may migrate the database before a failed or interrupted
				// upgrade returns. Neither CLI should assume its schema still fits.
				// Record the new template only after the new Hub passes health.
				s.Template = ""
			}
			if err := s.save(dir); err != nil {
				return err
			}
			fresh = false
			c.note("Starting local Hub %s on port %d. The first run may pull public images.\n", s.Project, port)
			start := func() error {
				_, err := s.compose(run, "up", "--no-build", "-d", "--wait", "--wait-timeout", "120")
				return err
			}
			err = start()
			if errors.Is(err, errAddressPools) {
				if s.Started || running || changed || s.Subnet != "" {
					return fmt.Errorf("%w. Kept the existing network settings. Check the project before retrying:\n  nhub doctor --verbose --port %d", err, port)
				}
				if err := c.recoverPool(&s, run, dir, host); err != nil {
					return err
				}
				if err = start(); err != nil {
					return fmt.Errorf("private subnet retry failed: %w. After resolving the error, run:\n  nhub up --port %d", err, port)
				}
			}
			if err != nil {
				return err
			}
			if err := checkLocalPort(port, true); err != nil {
				return err
			}
		}
		if o.has("verbose") {
			c.note("Checking loopback binding and Hub health.\n")
		}
		binding, err := s.compose(run, "port", "hub", "8080")
		if err != nil || binding != "127.0.0.1:"+strconv.Itoa(port) {
			return errors.New("unexpected Hub port mapping; inspect Docker before signing in")
		}
		client := http.Client{Transport: hubTransport{}, Timeout: 5 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		res, err := client.Get(origin + "/healthz")
		if err != nil {
			return errors.New("Hub is not responding; check Docker and try nhub up")
		}
		defer res.Body.Close()
		if res.StatusCode != 200 {
			return fmt.Errorf("Hub health check failed (HTTP %d)", res.StatusCode)
		}
		var health struct {
			OK      bool
			Version string
		}
		if json.NewDecoder(io.LimitReader(res.Body, 4096)).Decode(&health) != nil || !health.OK {
			return errors.New("unexpected Hub health response; inspect Docker before signing in")
		}
		if health.Version != localHubVersion {
			return fmt.Errorf("expected local Hub %s; check the running image and port before signing in", localHubVersion)
		}
		if action == "up" && (!s.Started || changed) {
			s.Started, s.Template = true, template
			if err := s.save(dir); err != nil {
				return err
			}
		}
		c.out("Local Hub ready at %s\nNuDocs Hub %s in development mode. Use sample data only.\nSign in: nhub login --url %s\nStop: nhub stop\n", origin, localHubVersion, origin)
		c.showLocalDestination(origin)
		return nil
	}
	if action == "doctor" {
		return task()
	}
	// Avoid blocking the normal credential lock during first-run image pulls.
	local := &cli{configDir: dir}
	return local.withConfigLock(task)
}
