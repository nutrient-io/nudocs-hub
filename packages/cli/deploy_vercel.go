package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// Only non-secret identifiers and the owner address are kept in this private file.
type vercelInstall struct {
	vercelProject
	Admin, Stage, Source, SourceDigest string
}

func (v *vercelInstall) origin() string { return "https://" + v.App + ".vercel.app" }
func (v *vercelInstall) frames() string {
	return "https://u" + strings.TrimPrefix(v.App, "nhub-") + "i" + strings.Repeat("0", 26) + ".avelyn.app"
}
func (v *vercelInstall) record(dir string) error {
	if !privateFlyDir(dir) || !flyName.MatchString(v.App) || !vcScope.MatchString(v.Scope) || !reviewerAddress(v.Admin) {
		return vcDrift
	}
	tmp, e := os.CreateTemp(dir, ".pending-")
	if e != nil {
		return e
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	if json.NewEncoder(tmp).Encode(v) != nil || tmp.Sync() != nil || tmp.Close() != nil {
		return errors.New("could not persist private Vercel receipt")
	}
	return os.Rename(tmp.Name(), filepath.Join(dir, v.App+".json"))
}
func (c *cli) vcDir(o options) (string, error) {
	d := o.get("state-dir")
	if d == "" {
		if c.configDir == "" {
			return "", errors.New("private configuration directory unavailable")
		}
		d = filepath.Join(c.configDir, "vercel")
	}
	if !filepath.IsAbs(d) || os.MkdirAll(d, 0700) != nil || !privateFlyDir(d) {
		return "", usageError("use an absolute owner-only Vercel state directory")
	}
	return d, nil
}
func loadVC(dir, app, scope string) (vercelInstall, error) {
	var v vercelInstall
	if !flyName.MatchString(app) || !vcScope.MatchString(scope) || privateFlyJSON(dir, app+".json", &v, true) != nil || v.App != app || v.Scope != scope || !reviewerAddress(v.Admin) || !vcTeamID.MatchString(v.TeamID) || !vcProjectID.MatchString(v.ProjectID) {
		return v, errors.New("missing or inconsistent Vercel receipt. Use the original scope and state directory")
	}
	return v, nil
}
func vcBundle(full bool) (string, error) {
	root, e := cloudRuntimeRoot()
	if e != nil {
		return "", e
	}
	dir := filepath.Join(root, "vercel-runtime")
	paths := []string{"helper.cjs"}
	if full {
		paths = append(paths, ".vercel/output/config.json", ".vercel/output/functions/hub.func/index.mjs")
	}
	for _, p := range paths {
		info, err := os.Lstat(filepath.Join(dir, p))
		if err != nil || !info.Mode().IsRegular() {
			return "", errors.New("embedded Vercel runtime is incomplete. Reinstall the release CLI")
		}
	}
	if _, err := exec.LookPath("node"); err != nil {
		return "", errors.New("install Node 22 or 24")
	}
	return dir, vcCheckHelper(dir)
}
func vcCheckHelper(dir string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	schema, err := (vercelData{Helper: filepath.Join(dir, "helper.cjs")}).blob(ctx, nil, "schema")
	if err != nil || vcSHA(schema) != flyBetaLedgerHash {
		return errors.New("failed to run verified schema helper. Check Node 22 or 24, PATH and the bundled vercel-runtime directory")
	}
	return nil
}
func (v *vercelInstall) data(ctx context.Context, dir string) (vercelData, error) {
	db, token, e := v.credentials(ctx)
	if e != nil {
		return vercelData{}, e
	}
	return vercelData{App: v.App, Org: v.TeamID, ProjectID: v.ProjectID, Admin: v.Admin, DatabaseURL: db, BlobToken: token, Helper: filepath.Join(dir, "helper.cjs")}, nil
}
func vcContext() (context.Context, func()) {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	deadline, cancel := context.WithTimeout(ctx, 20*time.Minute)
	return deadline, func() { cancel(); stop() }
}

func (c *cli) deployVercel(args []string) error {
	if err := uniqueLifecycleFlags(args); err != nil {
		return err
	}
	o, e := parse(args, "scope admin app state-dir yes! plan! no-open! resume! prepare! retry-github! source-app backup identity sha256")
	if e != nil || len(o.args) > 0 {
		return usageError("usage: nhub deploy vercel --scope SLUG [--admin EMAIL] [--plan | --yes]")
	}
	if o.has("retry-github") && (!o.has("resume") || !o.has("prepare") || o.has("plan")) {
		return usageError("retry a deleted GitHub registration only with --resume --app NAME --retry-github --prepare")
	}
	p := vercelInstall{vercelProject: vercelProject{App: o.fallback("app", "nhub-"+randomFlyHex(12)), Scope: o.get("scope")}, Admin: strings.ToLower(strings.TrimSpace(o.fallback("admin", os.Getenv("NHUB_ADMIN_EMAIL")))), Source: o.get("source-app"), SourceDigest: o.get("sha256")}
	recover := o.has("source-app") || o.has("backup") || o.has("identity") || o.has("sha256")
	if !flyName.MatchString(p.App) || o.has("resume") && !o.has("app") || p.Scope != "" && !vcScope.MatchString(p.Scope) {
		return usageError("use the exact Vercel scope and a generated nhub deployment name")
	}
	if recover && (!flyName.MatchString(p.Source) || p.Source == p.App || !recoverySHA.MatchString(p.SourceDigest) || o.get("backup") == "" || o.get("identity") == "") {
		return usageError("recovery needs a different --source-app, --backup, --identity and independent --sha256")
	}
	if o.has("plan") {
		if o.has("resume") {
			return usageError("use vercel status to inspect an existing installation")
		}
		c.out("Plan only. Reserve %s, dedicated Neon free_v3 and private Vercel Blob, GitHub callback %s/auth/callback. No DNS changes. 4 MiB per file. Provider limits and usage charges apply.\n", p.origin(), p.origin())
		if recover {
			c.out("Restore %s into the new unpublished project before deployment.\n", p.Source)
		}
		return nil
	}
	var in *bufio.Reader
	if c.terminal && c.stdin != nil {
		in = bufio.NewReader(c.stdin)
	}
	ask := func(label string) string {
		if in == nil {
			return ""
		}
		c.note("%s", label)
		s, _ := in.ReadString('\n')
		return strings.TrimSpace(s)
	}
	if p.Scope == "" {
		p.Scope = ask("Vercel team slug (vercel teams ls): ")
	}
	if p.Admin == "" && !o.has("resume") {
		p.Admin = strings.ToLower(ask("Verified GitHub primary email: "))
	}
	if !vcScope.MatchString(p.Scope) || (!o.has("resume") && !reviewerAddress(p.Admin)) {
		return usageError("use --scope, NHUB_ADMIN_EMAIL or --admin, and --yes only to accept charges in scripts")
	}
	ctx, cancel := vcContext()
	defer cancel()
	if e = vcCheckCLI(ctx, &p.vercelProject); e != nil {
		return e
	}
	dir, e := c.vcDir(o)
	if e != nil {
		return e
	}
	lock, e := (flyPlan{app: p.App}).lock(dir)
	if e != nil {
		return e
	}
	defer lock.Close()
	if o.has("resume") {
		prior, err := loadVC(dir, p.App, p.Scope)
		if err != nil {
			return err
		}
		if p.Admin != "" && p.Admin != prior.Admin || p.Source != prior.Source || p.SourceDigest != prior.SourceDigest {
			return vcDrift
		}
		p = prior
		if o.has("retry-github") && p.Stage != "registered" {
			return errors.New("retry requires a recorded incomplete GitHub registration")
		}
	} else if _, err := os.Lstat(filepath.Join(dir, p.App+".json")); !errors.Is(err, os.ErrNotExist) {
		return errors.New("deployment receipt already exists. Never replace a project")
	}
	owner, e := githubOwner(ctx, p.Admin)
	if e != nil {
		return e
	}
	if o.has("resume") {
		if e = validateGitHubResume(dir, p.origin(), p.ProjectID, p.Stage, owner); e != nil {
			return e
		}
	}
	if o.has("retry-github") {
		if e = verifyGitHubRetired(ctx, dir, p.origin(), p.ProjectID, false); e != nil {
			return e
		}
	}
	// Probe the synchronous namespace before any provider resource writes.
	// Recheck the actual Vercel binding after publication.
	if e = (flyPlan{app: p.App}).checkFrames(ctx); e != nil {
		return e
	}
	bundle, e := vcBundle(true)
	if e != nil {
		return e
	}
	c.note("Vercel project %s/%s · dedicated Neon free plan and private Blob. Usage and storage charges may apply.\n", p.Scope, p.App)
	c.note("The managed avelyn.app renderer supplies code that receives report content in the browser. Proceed only if you trust this service.\n")
	if !o.has("yes") && ask("Proceed? [y/N] ") != "y" {
		return errors.New("deployment cancelled")
	}
	if recover {
		a, err := vcLoad(o.get("backup"), o.get("identity"), p.SourceDigest, p.Source)
		if err != nil {
			return err
		}
		if a.Admin != p.Admin {
			return errors.New("recovery requires the original administrator")
		}
		if err = p.team(ctx); err != nil {
			return err
		}
		if a.Org != p.TeamID {
			return errors.New("recovery requires the original Vercel team")
		}
		if err = c.vercelRestore(ctx, nil, o.get("backup"), o.get("identity"), p.SourceDigest, p.Source); err != nil {
			return err
		}
	}
	save := func() error { return p.record(dir) }
	stage := func(s string) error { p.Stage = s; return save() }
	if !o.has("resume") {
		if e = reserveGitHub(dir, p.origin(), awaitingProject, owner); e != nil {
			return e
		}
		err := p.reserve(ctx)
		if p.ProjectID != "" {
			if e = stage("reserved"); e != nil {
				return e
			}
			if e = bindProject(dir, p.origin(), p.ProjectID, owner); e != nil {
				return e
			}
		}
		if err != nil {
			return fmt.Errorf("reserve %s: %w", p.App, err)
		}
	}
	if p.Stage == "reserved" {
		c.note("Provisioning dedicated production storage.\n")
		if e = p.provision(ctx, save); e != nil {
			return fmt.Errorf("storage not ready for %s: %w", p.App, e)
		}
		if e = stage("provisioned"); e != nil {
			return e
		}
	}
	if o.has("retry-github") {
		p.Stage = "database-ready"
	}
	if p.Stage == "provisioned" {
		current, err := p.check(ctx)
		if err != nil {
			return err
		}
		if current.Targets.Production.ID != "" {
			return vcDrift
		}
		d, err := p.data(ctx, bundle)
		if err != nil {
			return err
		}
		if recover {
			if err = c.vercelRestore(ctx, &d, o.get("backup"), o.get("identity"), p.SourceDigest, p.Source); err != nil {
				return err
			}
		} else {
			cmd := exec.CommandContext(ctx, "node", d.Helper, "migrate")
			cmd.Env = append(vercelNodeEnv(), "DATABASE_URL="+d.DatabaseURL)
			if cmd.Run() != nil {
				return errors.New("could not migrate dedicated PostgreSQL database. Inspect the connection and migration ledger")
			}
		}
		if e = stage("database-ready"); e != nil {
			return e
		}
	}
	if p.Stage == "database-ready" {
		if e = p.checkDomains(ctx); e != nil {
			return e
		}
		_, domain, _ := strings.Cut(p.Admin, "@")
		settings := map[string]string{"APP_ORIGIN": p.origin(), "APP_VERSION": version, "SESSION_SECRET": randomFlyHex(32), "GITHUB_ALLOWED_EMAILS": p.Admin, "ADMIN_EMAILS": p.Admin, "ALLOWED_EMAIL_DOMAINS": domain}
		if err := p.configure(ctx, settings); err != nil {
			return fmt.Errorf("configure unpublished project: %w", err)
		}
		if e = stage("awaiting-github"); e != nil {
			return e
		}
	}
	if o.has("prepare") {
		c.out("Prepared %s (%s). Use --resume --app %s with the original options to finish.\n", p.App, p.ProjectID, p.App)
		return nil
	}
	if p.Stage == "awaiting-github" {
		if e = p.checkDomains(ctx); e != nil {
			return e
		}
		id, secret, err := c.registerFlyGitHub(ctx, dir, p.origin(), p.ProjectID, owner, o.has("no-open"))
		if err != nil {
			return err
		}
		if e = stage("registered"); e != nil {
			return fmt.Errorf("GitHub App created but deployment checkpoint failed. Stop and follow GITHUB-RECOVERY.md: %w", e)
		}
		publishCtx, stopPublish, err := vcAfterConsent(ctx)
		if err != nil {
			return err
		}
		defer stopPublish()
		cancel()
		ctx = publishCtx
		settings := map[string]string{"OIDC_CLIENT_ID": id, "OIDC_CLIENT_SECRET": secret}
		if err = p.configure(ctx, settings); err != nil {
			return fmt.Errorf("private GitHub registration exists. Check the production environment before cleanup: %w", err)
		}
		if e = stage("configured"); e != nil {
			return e
		}
	}
	registration, e := readGitHubRegistration(dir, p.origin(), p.ProjectID)
	if e != nil || registration.State != "registered" || registration.Owner != owner {
		return errGitHubReceipt
	}
	if p.Stage == "configured" || p.Stage == "deploying" {
		c.note("Checking and publishing the verified prebuilt Hub to production.\n")
		if err := p.publish(ctx, bundle, save); err != nil {
			return err
		}
	}
	if p.Stage == "publish-failed" {
		return p.publishOutcome()
	}
	if p.Stage != "deployed" && p.Stage != "ready" {
		return errors.New("ambiguous registration state. Inspect the deployment before retrying")
	}
	if e = p.verify(ctx); e != nil {
		return e
	}
	if e = readyManaged(ctx, p.origin(), p.frames(), registration.ClientDigest); e != nil {
		return e
	}
	if e = stage("ready"); e != nil {
		return e
	}
	c.out("%s\n", p.origin())
	c.note("Database, private storage binding, anonymous denial, GitHub redirect and both rendering modes verified. Sign in at %s/auth/login. For CLI access run nhub login --url %s\n", p.origin(), p.origin())
	if !o.has("no-open") {
		oauthBrowser(p.origin() + "/auth/login")
	}
	return nil
}

// Subscribe to interrupts on the new context before releasing the old one.
func vcAfterConsent(previous context.Context) (context.Context, func(), error) {
	next, stop := vcContext()
	if previous.Err() != nil {
		stop()
		return nil, nil, errors.New("GitHub App registered but configuration interrupted. Keep the hostname reserved and follow GITHUB-RECOVERY.md")
	}
	return next, stop, nil
}

// Version-manager shims need HOME. Keep the helper isolated from unrelated
// credentials, package manager hooks and NODE_OPTIONS.
func vercelNodeEnv() []string {
	var safe []string
	for _, k := range []string{"PATH", "HOME", "ASDF_NODEJS_VERSION", "ASDF_DATA_DIR", "TMPDIR"} {
		if v, ok := os.LookupEnv(k); ok {
			safe = append(safe, k+"="+v)
		}
	}
	return safe
}
