package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/gofrs/flock"
)

//go:generate python3 pack_fly.py
//go:embed flyassets/Dockerfile flyassets/start.sh flyassets/apply-overlay.mjs flyassets/overlay.json flyassets/frames.json
var flyAssets embed.FS

type flyPlan struct {
	app, org, region, admin string
	accounts, domains       []string
	local                   bool
}

func randomFlyHex(n int) string {
	b := make([]byte, n)
	rand.Read(b)
	return hex.EncodeToString(b)
}
func (p flyPlan) origin() string { return "https://" + p.app + ".fly.dev" }
func (p flyPlan) frame() string {
	return "https://y" + strings.TrimPrefix(p.app, "nhub-") + "i" + strings.Repeat("0", 26) + ".avelyn.app"
}

var flyOrg = regexp.MustCompile("^[a-z0-9][a-z0-9-]{0,62}$")
var flyRegion = regexp.MustCompile("^[a-z]{3}$")
var flyName = regexp.MustCompile("^nhub-[0-9a-f]{24}$")
var flyTLD = regexp.MustCompile("[.][a-z]{2,63}$")
var flyCredential = regexp.MustCompile("^[a-zA-Z0-9_.-]{8,256}$")
var flyEmail = regexp.MustCompile("^[a-z0-9][a-z0-9._+-]*@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$")

func (p *flyPlan) validate(others []string) error {
	if !flyOrg.MatchString(p.org) || !flyRegion.MatchString(p.region) || !flyName.MatchString(p.app) {
		return usageError("use a Fly organization slug, three-letter region and a generated nhub deployment name")
	}
	p.admin = strings.ToLower(strings.TrimSpace(p.admin))
	for _, address := range append([]string{p.admin}, others...) {
		a := strings.ToLower(strings.TrimSpace(address))
		if !reviewerAddress(a) {
			return usageError("enter exact verified GitHub primary email addresses for --admin and --allow")
		}
		_, d, _ := strings.Cut(a, "@")
		if !slices.Contains(p.accounts, a) {
			p.accounts = append(p.accounts, a)
		}
		if !slices.Contains(p.domains, d) {
			p.domains = append(p.domains, d)
		}
	}
	return nil
}

func (p flyPlan) config() string {
	return fmt.Sprintf(`app = "%s"
primary_region = "%s"
kill_signal = "SIGTERM"
kill_timeout = "25s"

[build]
  dockerfile = "Dockerfile"
[env]
  ORG_NAME = "NuDocs Hub"
  APP_ORIGIN = "%s"
  CONTENT_ORIGIN_TEMPLATE = "https://{label}.avelyn.app"
  ALLOW_DIRECT_FLY_ORIGIN = "1"
  MANAGED_FLY_RENDERER = "1"
  AUTH_MODE = "oidc"
  OIDC_PROVIDER = "github"
  DWS_RENDITIONS = "0"
  TRUSTED_PROXY_HEADER = "none"
  FEATURE_AI_BRIDGE = "0"
  FEATURE_CONNECTORS = "0"
[[mounts]]
  source = "hubdata"
  destination = "/data"
[http_service]
  internal_port = 8080
  force_https = true
  auto_stop_machines = "stop"
  auto_start_machines = true
  min_machines_running = 0
[[vm]]
  cpu_kind = "shared"
  cpus = 1
  memory = "1024mb"
`, p.app, p.region, p.origin())
}

func (p flyPlan) prepare(dir string) error {
	for _, name := range []string{"Dockerfile", "start.sh", "apply-overlay.mjs", "overlay.json"} {
		b, err := flyAssets.ReadFile("flyassets/" + name)
		if err != nil {
			return err
		}
		if err = os.WriteFile(filepath.Join(dir, name), b, 0600); err != nil {
			return err
		}
	}
	return os.WriteFile(filepath.Join(dir, "fly.toml"), []byte(p.config()), 0600)
}

type flyOp func(input string, args ...string) error

func flyEnv() []string {
	env := []string{}
	for _, s := range os.Environ() {
		k, _, _ := strings.Cut(s, "=")
		if strings.HasPrefix(k, "HUB_") || strings.HasPrefix(k, "NHUB_") || strings.HasPrefix(k, "GITHUB_") || k == "FLY_APP" || k == "FLY_CONFIG" || k == "FLY_ORG" {
			continue
		}
		env = append(env, s)
	}
	return env
}

func (p flyPlan) lock(dir string) (*flock.Flock, error) {
	if dir == "" || !flyName.MatchString(p.app) {
		return nil, errors.New("missing local settings directory or invalid deployment ID")
	}
	path := filepath.Join(dir, "deployments")
	if err := os.MkdirAll(path, 0700); err != nil {
		return nil, err
	}
	lock := flock.New(filepath.Join(path, p.app+".lock"))
	if ok, err := lock.TryLock(); err != nil || !ok {
		lock.Close()
		return nil, errors.New("could not obtain local deployment lock. Wait for any deployment, status, backup or removal operation on this app to finish, then retry")
	}
	return lock, nil
}

func flyctl(ctx context.Context, dir string) (flyOp, error) {
	return flyctlOutput(ctx, dir, nil)
}

func flyctlOutput(ctx context.Context, dir string, out io.Writer) (flyOp, error) {
	path, err := exec.LookPath("flyctl")
	if err != nil {
		path, err = exec.LookPath("fly")
	}
	if err != nil {
		return nil, errors.New("install Fly's flyctl and sign in with fly auth login")
	}
	return func(input string, args ...string) error {
		cmd := exec.CommandContext(ctx, path, args...)
		cmd.Dir = dir
		cmd.Stdin = strings.NewReader(input)
		cmd.Stdout = out
		cmd.Env = flyEnv()
		cmd.WaitDelay = 5 * time.Second
		// Provider output may echo account details and credentials.
		if err := cmd.Run(); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return fmt.Errorf("fly %s failed (%w)", strings.Join(args[:min(2, len(args))], " "), err)
		}
		return nil
	}, nil
}

func (p flyPlan) stage(run flyOp, id, secret string) error {
	if !flyCredential.MatchString(id) || !flyCredential.MatchString(secret) || id == secret {
		return errors.New("invalid GitHub client credentials")
	}
	// Fly secrets import accepts dotenv on stdin. No secret file is written.
	values := []string{"PG_BOOT=" + randomFlyHex(32), "PG_APP=" + randomFlyHex(32), "SESSION_SECRET=" + randomFlyHex(32),
		"ALLOWED_EMAIL_DOMAINS=" + strings.Join(p.domains, ","), "ADMIN_EMAILS=" + p.admin, "GITHUB_ALLOWED_EMAILS=" + strings.Join(p.accounts, ","),
		"OIDC_CLIENT_ID=" + id, "OIDC_CLIENT_SECRET=" + secret}
	return run(strings.Join(values, "\n")+"\n", "secrets", "import", "--stage", "-a", p.app)
}

func (p flyPlan) launch(run flyOp) error {
	build := "--remote-only"
	if p.local {
		build = "--local-only"
	}
	return run("", "deploy", build, "--ha=false", "--strategy", "immediate", "--wait-timeout", "180s", "--yes", "-a", p.app)
}

var flyHTTP = &http.Client{Timeout: 12 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func flyRead(ctx context.Context, address string) (*http.Response, []byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, address, nil)
	if err != nil {
		return nil, nil, err
	}
	res, err := flyHTTP.Do(req)
	if err != nil {
		return nil, nil, errors.New("HTTPS connection failed")
	}
	defer res.Body.Close()
	b, err := io.ReadAll(io.LimitReader(res.Body, 128<<10))
	if err != nil {
		return nil, nil, errors.New("incomplete HTTPS response")
	}
	return res, b, nil
}
func (p flyPlan) checkFrames(ctx context.Context) error {
	return checkManagedFrames(ctx, p.origin(), p.frame())
}

var errManagedFrameBinding = errors.New("managed renderer unavailable or incorrect frame binding. Check the network and retry")

func checkManagedFrames(ctx context.Context, origin, frames string) error {
	var expected struct {
		AppOrigin string
		Docs      map[string]struct {
			Body    string
			Headers map[string]string
		}
	}
	raw, err := flyAssets.ReadFile("flyassets/frames.json")
	if err != nil || json.Unmarshal(raw, &expected) != nil || expected.AppOrigin == "" {
		return errors.New("missing renderer manifest")
	}
	bind := func(s string) string { return strings.ReplaceAll(s, expected.AppOrigin, origin) }
	for _, mode := range []string{"interactive", "static"} {
		frame := expected.Docs["/__shim/"+mode]
		res, b, err := flyRead(ctx, frames+"/__shim/"+mode)
		if err != nil || res.StatusCode != 200 || len(res.Header.Values("Set-Cookie")) != 0 || frame.Body == "" || string(b) != bind(frame.Body) {
			return errManagedFrameBinding
		}
		for k, v := range frame.Headers {
			if values := res.Header.Values(k); len(values) != 1 || values[0] != bind(v) {
				return fmt.Errorf("managed renderer returned unexpected %s", k)
			}
		}
	}
	return nil
}

var errFlyReadinessDeadline = errors.New("database readiness deadline exceeded")

func readyManaged(ctx context.Context, origin, frames, expectedClientDigest string) error {
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	for {
		res, b, err := flyRead(ctx, origin+"/healthz")
		var health struct{ OK bool }
		if err == nil && res.StatusCode == 200 && json.Unmarshal(b, &health) == nil && health.OK {
			break
		}
		select {
		case <-ctx.Done():
			return errFlyReadinessDeadline
		case <-time.After(3 * time.Second):
		}
	}
	return checkManagedSignIn(ctx, origin, frames, expectedClientDigest)
}

func (p flyPlan) checkSignIn(ctx context.Context, id string) error {
	if id != "" {
		id = vcSHA([]byte(id))
	}
	return checkManagedSignIn(ctx, p.origin(), p.frame(), id)
}

func checkManagedSignIn(ctx context.Context, origin, frames, expectedClientDigest string) error {
	res, _, err := flyRead(ctx, origin+"/api/me")
	if err != nil || res.StatusCode != 401 {
		return errors.New("anonymous access check failed")
	}
	res, _, err = flyRead(ctx, origin+"/auth/login")
	if err != nil || res.StatusCode != 302 {
		return errors.New("GitHub sign-in did not start")
	}
	u, err := url.Parse(res.Header.Get("Location"))
	if err != nil || u.Scheme != "https" || u.Host != "github.com" || u.Path != "/login/oauth/authorize" || u.User != nil {
		return errors.New("unexpected GitHub authorization redirect")
	}
	q, err := url.ParseQuery(u.RawQuery)
	if err != nil || len(q["client_id"]) != 1 || q.Get("client_id") == "" || expectedClientDigest != "" && vcSHA([]byte(q.Get("client_id"))) != expectedClientDigest || len(q["redirect_uri"]) != 1 || q.Get("redirect_uri") != origin+"/auth/callback" || q.Get("state") == "" || q.Get("code_challenge_method") != "S256" {
		return errors.New("unexpected GitHub authorization redirect")
	}
	return checkManagedFrames(ctx, origin, frames)
}

// Check Fly's current region inventory before generating credentials or
// reserving a name. Capacity may still change between check and allocation.
func checkDeployRegion(ctx context.Context, dir, region string) error {
	path, e := exec.LookPath("flyctl")
	if e != nil {
		path, e = exec.LookPath("fly")
	}
	if e != nil {
		return e
	}
	cmd := exec.CommandContext(ctx, path, "platform", "regions", "--json")
	cmd.Env = flyEnv()
	cmd.Dir = dir
	raw, e := cmd.Output()
	var regions []struct {
		Code       string
		Deprecated bool
	}
	if e != nil || json.Unmarshal(raw, &regions) != nil || len(regions) == 0 {
		return errors.New("could not verify available Fly regions; check fly platform regions")
	}
	for _, r := range regions {
		if r.Code == region && !r.Deprecated {
			return nil
		}
	}
	return usageError("region is not in the active Fly inventory; choose one from fly platform regions")
}

// Only called after this invocation successfully created a new deployment.
// A stalled Machine may not have progressed out of the provider's created
// state. Pin its identity twice, and request at most one bounded start.
func (p flyPlan) startCreated(ctx context.Context, dir string) error {
	deadline, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	m := managedFly{App: p.app, Org: p.org, Dir: dir}
	if m.inventory(deadline, true) != nil || m.Cordoned || m.State != "created" || m.Region != p.region || m.Revision != managedBase {
		return errFlyReadinessDeadline
	}
	instance, digest := m.InstanceID, m.Digest
	if m.inventory(deadline, true) != nil || m.Cordoned || m.State != "created" || m.InstanceID != instance || m.Digest != digest || m.Revision != managedBase {
		return errFlyReadinessDeadline
	}
	_, err := m.run(deadline, nil, "machine", "start", m.Machine, "--wait")
	return err
}

// Cost prompts and GitHub consent have their own budget. Rebind the
// subprocess closure too, retaining the interrupt-aware parent.
func flyBuildWindow(parent context.Context, dir string) (context.Context, context.CancelFunc, flyOp, error) {
	ctx, cancel := context.WithTimeout(parent, 18*time.Minute)
	run, err := flyctl(ctx, dir)
	return ctx, cancel, run, err
}

func (c *cli) deploy(args []string) error {
	if len(args) > 0 && args[0] == "cloudflare" {
		return c.deployCloudflare(args[1:])
	}
	if len(args) > 0 && args[0] == "vercel" {
		return c.deployVercel(args[1:])
	}
	o, err := parse(args, "org region admin allow* yes! plan! no-open! local-build! app resume! save-profile* confirm-private-callback*")
	if err != nil {
		return err
	}
	if len(o.args) != 1 || o.args[0] != "fly" {
		return usageError("usage: nhub deploy fly --org SLUG or nhub deploy vercel --scope SLUG")
	}
	if o.has("resume") && !o.has("app") {
		return usageError("--resume requires the exact reserved --app name")
	}
	name := o.get("save-profile")
	if o.has("save-profile") && (!flyProfileName.MatchString(name) || len(o.flags["save-profile"]) != 1) {
		return usageError("use --save-profile with one lowercase profile name")
	}
	p := flyPlan{app: o.fallback("app", "nhub-"+randomFlyHex(12)), org: o.get("org"), region: o.fallback("region", "iad"), admin: o.fallback("admin", os.Getenv("NHUB_ADMIN_EMAIL")), local: o.has("local-build")}
	id, secret := os.Getenv("NHUB_GITHUB_CLIENT_ID"), os.Getenv("NHUB_GITHUB_CLIENT_SECRET")
	if o.has("confirm-private-callback") && (!o.has("resume") || o.has("plan") || !flyName.MatchString(p.app) || len(o.flags["confirm-private-callback"]) != 1 ||
		o.get("confirm-private-callback") != p.origin()+"/auth/callback" || id != "" || secret != "" || os.Getenv("NHUB_GITHUB_APP_SLUG") != "") {
		return usageError("use --confirm-private-callback EXACT_CALLBACK only with --resume --app NAME and the original staged registration. Unset NHUB_GITHUB_CLIENT_ID, NHUB_GITHUB_CLIENT_SECRET and NHUB_GITHUB_APP_SLUG")
	}
	if (id == "") != (secret == "") || (id != "" && (!o.has("app") || !flyCredential.MatchString(id) || !flyCredential.MatchString(secret) || id == secret)) {
		return usageError("an existing GitHub app needs --app and both NHUB_GITHUB_CLIENT_ID and NHUB_GITHUB_CLIENT_SECRET")
	}
	if o.has("plan") {
		if !flyName.MatchString(p.app) || !flyRegion.MatchString(p.region) {
			return usageError("invalid Fly name or region")
		}
		c.out("Plan only. New Fly app %s in %s, one 1 GiB Machine and a 1 GB encrypted volume. Charges apply.\nGitHub callback %s/auth/callback\nManaged per-report hosts on avelyn.app. No DNS configuration.\n", p.app, p.region, p.origin())
		return nil
	}
	if (!c.terminal || c.stdin == nil) && (p.org == "" || p.admin == "" || !o.has("yes")) {
		return usageError("use an interactive terminal for prompts. For scripts, supply --org, NHUB_ADMIN_EMAIL or --admin, and --yes only after accepting Fly charges. GitHub registration still requires a browser unless preconfigured")
	}
	var in *bufio.Reader
	if c.stdin != nil {
		in = bufio.NewReader(c.stdin)
	}
	ask := func(label string) string {
		if in == nil || !c.terminal {
			return ""
		}
		c.note("%s", label)
		v, _ := in.ReadString('\n')
		return strings.TrimSpace(v)
	}
	if p.org == "" {
		p.org = ask("Fly organization slug (from fly orgs list): ")
	}
	if p.admin == "" {
		p.admin = ask("Your verified primary GitHub email: ")
	}
	if err = p.validate(o.flags["allow"]); err != nil {
		return err
	}
	var profileDir string
	if name != "" {
		if profileDir, err = c.profileDir(); err != nil {
			return err
		}
		if _, e := os.Lstat(filepath.Join(profileDir, name+".json")); !errors.Is(e, os.ErrNotExist) {
			return errors.New("that deployment profile already exists or is unavailable")
		}
	}
	parent, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	ctx, cancel := context.WithTimeout(parent, 18*time.Minute)
	defer cancel()
	owner, err := githubOwner(ctx, p.admin)
	if err != nil {
		return err
	}
	var existing githubApp
	if id != "" {
		if existing, err = existingGitHubApp(ctx, p.origin(), owner, id); err != nil {
			return err
		}
	}
	dir, err := os.MkdirTemp("", "nhub-fly-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	if err = p.prepare(dir); err != nil {
		return err
	}
	run, err := flyctl(ctx, dir)
	if err != nil {
		return err
	}
	if err = run("", "auth", "whoami"); err != nil {
		return errors.New("sign in with fly auth login before deploying")
	}
	if err = checkDeployRegion(ctx, dir, p.region); err != nil {
		return err
	}
	if err = run("", "config", "validate"); err != nil {
		return err
	}
	c.note("Checking isolated rendering for %s ...\n", p.origin())
	if err = p.checkFrames(ctx); err != nil {
		return err
	}
	action, question := "New Fly app", "Create this Hub? [y/N] "
	if o.has("resume") {
		action, question = "Resume reserved Fly app", "Check this reservation and continue setup? [y/N] "
	}
	c.note("%s %s in %s (%s). One shared CPU, 1 GiB RAM, 1 GB persistent volume. Fly usage and storage charges apply.\n", action, p.app, p.org, p.region)
	c.note("The managed avelyn.app renderer supplies code that receives report content in the browser. Use only if you trust this provider.\n")
	if !o.has("yes") && ask(question) != "y" {
		return errors.New("deployment cancelled before making changes")
	}
	lock, err := p.lock(c.configDir)
	if err != nil {
		return err
	}
	defer lock.Close()
	setup, err := p.reserve(ctx, dir, c.configDir, owner, o.has("resume"))
	if err != nil {
		return err
	}
	complete := false
	defer func() {
		if !complete {
			c.note("Setup incomplete. Reserved Fly app %s may still have resources. Inspect with fly status -a %s. Revoke the GitHub App before releasing its callback hostname.\n", p.app, p.app)
		}
	}()
	if o.has("confirm-private-callback") {
		if setup.Secrets == "" {
			return errors.New("private callback confirmation requires a recorded, staged registration. Keep the hostname reserved and review FLY.md")
		}
		setup.confirmPrivate = o.get("confirm-private-callback")
	}
	if setup.Secrets != "" {
		if id != "" && vcSHA([]byte(id)) != setup.GitHub.ClientDigest {
			return errGitHubReceipt
		}
		c.note("Resuming with the original staged Fly secrets. No credentials will be replaced.\n")
	} else if id == "" {
		id, secret, err = c.registerFlyGitHub(ctx, c.configDir, p.origin(), "", owner, o.has("no-open"))
		if err != nil {
			return err
		}
	} else {
		registration, err := beginGitHub(ctx, c.configDir, p.origin(), "", owner)
		if err != nil {
			return err
		}
		if err = registration.capture(c.configDir, existing, id); err != nil {
			return err
		}
	}
	cancel()
	ctx, finish, run, err := flyBuildWindow(parent, dir)
	defer finish()
	if err != nil {
		return err
	}
	c.note("Checking staged resources and deploying Hub ...\n")
	if err = setup.provision(ctx, run, id, secret); err != nil {
		if setup.Secrets != "" && setup.resumable() && !errors.Is(err, errFlyPartial) && !errors.Is(err, errGitHubReceipt) && !errors.Is(err, errFlyPrivateApp) {
			c.note("If no Machine was created, keep the GitHub App and repeat the original command with --resume --app %s on this Mac, using the same owner and access list. Resume verifies the pinned resources before continuing.\n", p.app)
		}
		return err
	}
	c.note("Checking database, anonymous access, GitHub redirect and both rendering modes ...\n")
	err = readyManaged(ctx, p.origin(), p.frame(), setup.GitHub.ClientDigest)
	if errors.Is(err, errFlyReadinessDeadline) && ctx.Err() == nil {
		c.note("Checking for a newly created Machine stalled before startup.\n")
		if err = p.startCreated(ctx, dir); err == nil {
			err = readyManaged(ctx, p.origin(), p.frame(), setup.GitHub.ClientDigest)
		}
	}
	if err != nil {
		return fmt.Errorf("%w. Inspect fly machines list -a %s before retrying. If the reserved machine is still in created state, verify the ID and start that machine with fly machine start ID --wait -a %s. Check nhub fly status --check --app %s --org %s", err, p.app, p.app, p.app, p.org)
	}
	complete = true
	c.out("%s\n", p.origin())
	if name != "" {
		m := &managedFly{App: p.app, Org: p.org, Dir: dir}
		if e := m.refresh(ctx); e != nil {
			return fmt.Errorf("Hub deployed but profile not saved; use nhub profile add after verifying the deployment: %w", e)
		}
		if e := c.saveFlyProfile(profileDir, flyProfile{Name: name}, m); e != nil {
			return fmt.Errorf("Hub deployed but local profile not saved: %w", e)
		}
	}
	c.flyNextStep(p, o.has("no-open"))
	return nil
}

func (c *cli) flyNextStep(p flyPlan, noOpen bool) {
	if noOpen {
		c.note("Hub is running. For recovery, stay signed out until nhub fly recover succeeds. The replacement must be empty. For a new installation, open the printed URL when ready.\n")
		return
	}
	c.note("Hub is running. Complete GitHub sign-in in the browser. For CLI access run nhub login --url %s\n", p.origin())
	oauthBrowser(p.origin() + "/auth/login")
}
