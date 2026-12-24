package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

type cfInstall struct {
	cloudflareProject
	Carrier                            vercelProject
	Admin, Stage, Source, SourceDigest string
	RetirementMode, RetirementVersion  string
}

func (p *cfInstall) frames() string {
	return "https://x" + p.Subdomain + strings.TrimPrefix(p.App, "nhub-") + "i" + strings.Repeat("0", 26) + ".avelyn.app"
}
func (p *cfInstall) org() string { return "cf-" + p.AccountID + "-" + p.Carrier.TeamID }
func (v *cfInstall) record(dir string) error {
	if !privateFlyDir(dir) || !v.valid() || v.Carrier.App != v.App || !vcScope.MatchString(v.Carrier.Scope) || !reviewerAddress(v.Admin) {
		return vcDrift
	}
	tmp, e := os.CreateTemp(dir, ".pending-")
	if e != nil {
		return e
	}
	defer os.Remove(tmp.Name())
	defer tmp.Close()
	if json.NewEncoder(tmp).Encode(v) != nil || tmp.Sync() != nil || tmp.Close() != nil {
		return errors.New("could not persist private Cloudflare receipt")
	}
	return os.Rename(tmp.Name(), filepath.Join(dir, v.App+".json"))
}
func (c *cli) cfDir(o options) (string, error) {
	d := o.get("state-dir")
	if d == "" {
		if c.configDir == "" {
			return "", errors.New("private configuration directory unavailable")
		}
		d = filepath.Join(c.configDir, "cloudflare")
	}
	if !filepath.IsAbs(d) || os.MkdirAll(d, 0700) != nil || !privateFlyDir(d) {
		return "", usageError("use an absolute owner-only Cloudflare state directory")
	}
	return d, nil
}

func loadCF(dir, app, scope, account string) (cfInstall, error) {
	var p cfInstall
	if !cfApp.MatchString(app) || !vcScope.MatchString(scope) || privateFlyJSON(dir, app+".json", &p, true) != nil || !p.valid() || p.App != app || p.AccountID != account || p.Carrier.App != app || p.Carrier.Scope != scope || !vcTeamID.MatchString(p.Carrier.TeamID) || !vcProjectID.MatchString(p.Carrier.ProjectID) || !reviewerAddress(p.Admin) {
		return p, errors.New("missing or inconsistent Workers receipt. Check account, scope and state directory")
	}
	return p, nil
}
func (p *cfInstall) data(ctx context.Context, dir string) (vercelData, error) {
	carrier := p.Carrier
	if p.Stage == "removing" {
		if e := p.restoreBinding(ctx); e != nil {
			return vercelData{}, e
		}
		carrier.Retirement = nil
	}
	db, e := carrier.neonURL(ctx)
	if e != nil {
		return vercelData{}, fmt.Errorf("database project: %w", e)
	}
	if e = p.verifyHyperdrive(ctx, db); e != nil {
		return vercelData{}, fmt.Errorf("Hyperdrive: %w", e)
	}
	if e = p.verifyBucket(ctx); e != nil {
		return vercelData{}, fmt.Errorf("R2: %w", e)
	}
	return vercelData{App: p.App, Org: p.org(), ProjectID: p.Carrier.ProjectID, Admin: p.Admin, DatabaseURL: db, Helper: filepath.Join(dir, "helper.cjs"), ObjectIO: p.r2}, nil
}
func (c *cli) deployCloudflare(args []string) error {
	if err := uniqueLifecycleFlags(args); err != nil {
		return err
	}
	o, e := parse(args, "account subdomain scope admin app state-dir yes! plan! no-open! resume! prepare! retry-github! source-app backup identity sha256")
	if e != nil || len(o.args) > 0 {
		return usageError("usage: nhub deploy cloudflare --account ID --subdomain SLUG --scope SLUG [--admin EMAIL] [--plan | --yes]")
	}
	if o.has("retry-github") && (!o.has("resume") || !o.has("prepare") || o.has("plan")) {
		return usageError("retry a deleted GitHub registration only with --resume --app NAME --retry-github --prepare")
	}

	app := o.fallback("app", "nhub-"+randomFlyHex(12))
	p := cfInstall{cloudflareProject: cloudflareProject{App: app, AccountID: o.get("account"), Subdomain: o.get("subdomain")}, Carrier: vercelProject{App: app, Scope: o.get("scope")}, Admin: strings.ToLower(strings.TrimSpace(o.fallback("admin", os.Getenv("NHUB_ADMIN_EMAIL")))), Source: o.get("source-app"), SourceDigest: o.get("sha256")}
	recover := o.has("source-app") || o.has("backup") || o.has("identity") || o.has("sha256")
	if !p.valid() || !vcScope.MatchString(p.Carrier.Scope) || o.has("resume") && !o.has("app") {
		return usageError("use --account CLOUDFLARE_ID --subdomain WORKERS_SLUG (1 to 11 characters) --scope VERCEL_TEAM")
	}
	if recover && (!cfApp.MatchString(p.Source) || p.Source == app || !recoverySHA.MatchString(p.SourceDigest) || o.get("backup") == "" || o.get("identity") == "") {
		return usageError("recover with a different --source-app, --backup, --identity and trusted --sha256")
	}
	if o.has("plan") {
		if o.has("resume") {
			return usageError("use cloudflare status to inspect an existing installation")
		}
		c.out("Plan only. %s, private R2, uncached Hyperdrive, Neon free_v3 via an undeployed Vercel project. GitHub callback %s/auth/callback. No DNS changes. Provider limits and usage charges apply.\n", p.workerURL(), p.workerURL())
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
	if !o.has("resume") && p.Admin == "" {
		p.Admin = strings.ToLower(ask("Verified GitHub primary email: "))
	}
	if !o.has("resume") && !reviewerAddress(p.Admin) {
		return usageError("set NHUB_ADMIN_EMAIL or use --admin")
	}
	dir, e := c.cfDir(o)
	if e != nil {
		return e
	}
	lock, e := (flyPlan{app: app}).lock(dir)
	if e != nil {
		return e
	}
	defer lock.Close()
	if o.has("resume") {
		prior, err := loadCF(dir, app, p.Carrier.Scope, p.AccountID)
		if err != nil {
			return err
		}
		if p.Subdomain != prior.Subdomain || p.Admin != "" && p.Admin != prior.Admin || p.Source != prior.Source || p.SourceDigest != prior.SourceDigest {
			return cfDrift
		}
		p = prior
		if o.has("retry-github") && (p.Stage != "registered" || p.VersionID != "") {
			return cfDrift
		}
	} else if _, err := os.Lstat(filepath.Join(dir, app+".json")); !errors.Is(err, os.ErrNotExist) {
		return errors.New("receipt exists. Inspect status before resuming")
	}
	ctx, cancel := vcContext()
	defer cancel()
	if e = vcCheckVersion(ctx, &p.Carrier); e != nil {
		return e
	}
	owner, e := githubOwner(ctx, p.Admin)
	if e != nil {
		return e
	}
	if o.has("resume") {
		if e = validateGitHubResume(dir, p.workerURL(), p.Carrier.ProjectID, p.Stage, owner); e != nil {
			return e
		}
	}
	if o.has("retry-github") {
		if e = verifyGitHubRetired(ctx, dir, p.workerURL(), p.Carrier.ProjectID, false); e != nil {
			return e
		}
	}
	// Probe the synchronous namespace before any provider resource writes.
	// Recheck the actual Workers binding after publication.
	if e = (flyPlan{app: p.App}).checkFrames(ctx); e != nil {
		return e
	}
	bundle, e := vcBundle(false)
	if e != nil {
		return e
	}
	runtime := filepath.Join(filepath.Dir(bundle), "cloudflare-runtime")
	if _, e = cfModules(runtime); e != nil {
		return e
	}
	c.note("Workers %s · dedicated R2, Hyperdrive and Vercel Marketplace Neon free plan in %s. Usage charges may apply.\n", p.workerURL(), p.Carrier.Scope)
	c.note("The managed avelyn.app renderer supplies code that receives report content in the browser. Proceed only if you trust this service.\n")
	if !o.has("yes") && ask("Proceed? [y/N] ") != "y" {
		return errors.New("deployment cancelled")
	}
	if recover {
		c.note("Checking the source archive, account and owner, then rehearsing recovery locally.\n")
		a, err := vcLoad(o.get("backup"), o.get("identity"), p.SourceDigest, p.Source)
		if err != nil {
			return err
		}
		if err = p.Carrier.team(ctx); err != nil {
			return err
		}
		if a.Admin != p.Admin || a.Org != p.org() {
			return errors.New("same Cloudflare account, Marketplace team and administrator required")
		}
		if err = c.vercelRestore(ctx, nil, o.get("backup"), o.get("identity"), p.SourceDigest, p.Source); err != nil {
			return err
		}
	}
	save := func() error { return p.record(dir) }
	stage := func(s string) error { p.Stage = s; return save() }
	if !o.has("resume") {
		if e = p.preflight(ctx); e != nil {
			return fmt.Errorf("Workers preflight: %w", e)
		}
		c.note("Reserving the dedicated Marketplace project.\n")
		if e = reserveGitHub(dir, p.workerURL(), awaitingProject, owner); e != nil {
			return e
		}
		err := p.Carrier.reserve(ctx)
		if p.Carrier.ProjectID != "" {
			if e = stage("reserved"); e != nil {
				return e
			}
			if e = bindProject(dir, p.workerURL(), p.Carrier.ProjectID, owner); e != nil {
				return e
			}
		}
		if err != nil {
			return err
		}
	}
	if p.Stage == "reserved" {
		c.note("Provisioning and verifying the Neon database.\n")
		if e = p.Carrier.provisionNeon(ctx, save); e != nil {
			return fmt.Errorf("Marketplace: %w", e)
		}
		if e = stage("database"); e != nil {
			return e
		}
	}
	if p.Stage == "database" {
		c.note("Checking the database binding and preparing the private Worker, R2 and Hyperdrive.\n")
		db, err := p.Carrier.neonURL(ctx)
		if err != nil {
			return fmt.Errorf("Neon: %w", err)
		}
		if e = p.provision(ctx, db, save); e != nil {
			return fmt.Errorf("private Worker provisioning: %w", e)
		}
		if e = stage("provisioned"); e != nil {
			return e
		}
	}
	if p.Stage == "provisioned" {
		c.note("Verifying private storage and database ownership before setup.\n")
		if e = p.privateWorker(ctx); e != nil {
			return e
		}
		d, err := p.data(ctx, bundle)
		if err != nil {
			return err
		}
		if recover {
			c.note("Rehearsing the import again and verifying each file on the unpublished target.\n")
			if e = c.vercelRestore(ctx, &d, o.get("backup"), o.get("identity"), p.SourceDigest, p.Source); e != nil {
				return e
			}
		} else {
			if e = c.migrateWorkerDB(ctx, d); e != nil {
				return e
			}
		}
		if e = stage("awaiting-github"); e != nil {
			return e
		}
	}
	if o.has("retry-github") {
		if e = p.privateWorker(ctx); e != nil {
			return e
		}
		if e = stage("awaiting-github"); e != nil {
			return e
		}
	}
	if o.has("prepare") {
		if p.Stage != "awaiting-github" {
			return cfDrift
		}
		c.out("Prepared %s. Use --resume --app %s with the original options.\n", p.workerURL(), app)
		return nil
	}
	if p.Stage == "awaiting-github" {
		if e = p.privateWorker(ctx); e != nil {
			return e
		}
		if err := p.consentWindow(ctx); err != nil {
			return err
		}
		id, secret, err := c.registerFlyGitHub(ctx, dir, p.workerURL(), p.Carrier.ProjectID, owner, o.has("no-open"))
		if err != nil {
			return err
		}
		if e = stage("registered"); e != nil {
			return fmt.Errorf("GitHub App created but deployment checkpoint failed. Stop and follow GITHUB-RECOVERY.md: %w", e)
		}
		// Browser consent can consume most of the setup budget. Reauthenticate
		// Wrangler and give the upload its own bounded, signal-aware window.
		uploadCtx, stopUpload := vcContext()
		defer stopUpload()
		if ctx.Err() != nil {
			return p.registrationError(ctx.Err())
		}
		cancel()
		ctx = uploadCtx
		p.session = nil
		_, domain, _ := strings.Cut(p.Admin, "@")
		settings := map[string]string{"APP_ORIGIN": p.workerURL(), "APP_VERSION": version, "SESSION_SECRET": randomFlyHex(32), "GITHUB_ALLOWED_EMAILS": p.Admin, "ADMIN_EMAILS": p.Admin, "ALLOWED_EMAIL_DOMAINS": domain, "OIDC_CLIENT_ID": id, "OIDC_CLIENT_SECRET": secret}
		c.note("Deploying the Worker and checking the published version.\n")
		if e = p.deploy(ctx, runtime, settings, save); e != nil {
			return p.registrationError(e)
		}
		if e = stage("deployed"); e != nil {
			return e
		}
	}
	registration, e := readGitHubRegistration(dir, p.workerURL(), p.Carrier.ProjectID)
	if e != nil || registration.State != "registered" || registration.Owner != owner {
		return errGitHubReceipt
	}
	if p.Stage == "registered" && p.VersionID != "" && o.has("resume") {
		if _, e = p.data(ctx, bundle); e != nil {
			return e
		}
		c.note("Verifying the saved Worker version before resuming activation.\n")
		if e = p.resumeActivation(ctx); e != nil {
			return fmt.Errorf("cannot confirm activation of the saved Worker version: %w", e)
		}
		if e = stage("deployed"); e != nil {
			return e
		}
	}
	if p.Stage != "deployed" && p.Stage != "ready" {
		return errors.New("inspect partial registration before retry")
	}
	c.note("Checking the live Worker, private bindings, sign-in and isolated renderer.\n")
	if e = p.verify(ctx); e != nil {
		return e
	}
	// A new workers.dev route can be visible locally before the renderer can fetch its proof.
	for attempt := 0; ; attempt++ {
		e = readyManaged(ctx, p.workerURL(), p.frames(), registration.ClientDigest)
		if e == nil {
			break
		}
		if attempt >= 5 || !errors.Is(e, errManagedFrameBinding) {
			return e
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(4 * time.Second):
		}
	}
	if e = stage("ready"); e != nil {
		return e
	}
	c.out("%s\n", p.workerURL())
	c.note("PostgreSQL, private bindings, anonymous denial, GitHub and both renderer modes verified. Sign in at %s/auth/login and run nhub login --url %s\n", p.workerURL(), p.workerURL())
	if !o.has("no-open") {
		oauthBrowser(p.workerURL() + "/auth/login")
	}
	return nil
}

// Only fresh installations use this retry. The helper runs under a transaction
// and advisory lock and accepts an existing schema only with its exact ledger.
// Never replay object import, GitHub registration, or resource creation here.
func (c *cli) migrateWorkerDB(ctx context.Context, d vercelData) error {
	for attempt := 0; attempt < 2; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		attemptCtx, cancel := context.WithTimeout(ctx, 90*time.Second)
		cmd := exec.CommandContext(attemptCtx, "node", d.Helper, "migrate")
		cmd.WaitDelay = 3 * time.Second
		cmd.Env = append(vercelNodeEnv(), "DATABASE_URL="+d.DatabaseURL)
		runErr := cmd.Run()
		timedOut := errors.Is(attemptCtx.Err(), context.DeadlineExceeded)
		cancel()
		if runErr == nil {
			return nil
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		reason, retry := workerMigrationFailure(runErr, timedOut)
		if !retry || attempt == 1 {
			return fmt.Errorf("PostgreSQL migration stopped. %s The Worker remains private. After resolving the issue, repeat the original command with --resume --app %s and the same state directory", reason, d.App)
		}
		if attempt == 0 {
			c.note("PostgreSQL migration did not confirm success. %s Retrying once on the same private database.\n", reason)
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(3 * time.Second):
			}
		}
	}
	return cfDrift
}
func (p *cfInstall) consentWindow(ctx context.Context) error {
	return githubConsentWindow(ctx, p.App)
}

// The helper uses fixed process statuses. Never forward provider errors or URLs.
func workerMigrationFailure(err error, timedOut bool) (string, bool) {
	var status *exec.ExitError
	if timedOut {
		return "Database operation timed out.", true
	}
	if !errors.As(err, &status) {
		return "Could not start Node. Check the local installation.", false
	}
	switch status.ExitCode() {
	case 70:
		return "Unexpected schema or migration ledger. Inspect the database before proceeding.", false
	case 71:
		return "Database connection failed. Check network and provider availability.", true
	case 72:
		return "Database operation timed out.", true
	case 73:
		return "SQL or permission error. Inspect the dedicated database and role.", false
	default:
		return "Check Node and database availability.", true
	}
}
func (p *cfInstall) registrationError(cause error) error {
	if p.VersionID != "" {
		return fmt.Errorf("keep the GitHub App. Check the saved version and repeat the original command with --resume --app %s: %w", p.App, cause)
	}
	return fmt.Errorf("GitHub registration exists but no Worker version was confirmed. Inspect the Worker and receipt before retrying: %w", cause)
}
