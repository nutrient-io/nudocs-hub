package main

import (
	"context"
	"errors"
	"fmt"
	"time"
)

func (c *cli) cloudflare(args []string) error {
	if len(args) == 0 {
		return usageError("use cloudflare status, backup, verify or remove")
	}
	if e := uniqueLifecycleFlags(args[1:]); e != nil {
		return e
	}
	spec, ok := map[string]string{"status": "check! require-owner!", "backup": "out recipient", "verify": "backup identity sha256 source-app", "remove": "confirm confirm-project oauth-retired backup identity sha256 writers-stopped! discard-empty! discard-recovery! check-routes!"}[args[0]]
	if !ok {
		return usageError("unknown Cloudflare operation")
	}
	if args[0] != "verify" {
		spec += " app account scope state-dir"
	}
	o, e := parse(args[1:], spec)
	if e != nil || len(o.args) != 0 {
		return usageError("invalid Cloudflare operation options")
	}
	ctx, cancel := vcContext()
	defer cancel()
	if args[0] == "verify" {
		return c.vercelRestore(ctx, nil, o.get("backup"), o.get("identity"), o.get("sha256"), o.get("source-app"))
	}
	app := o.get("app")
	if !flyName.MatchString(app) || !vcScope.MatchString(o.get("scope")) {
		return usageError("specify the exact --app NAME and --scope SLUG")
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
	p, e := loadCF(dir, app, o.get("scope"), o.get("account"))
	if e != nil {
		return e
	}
	c.note("Target %s · database project %s · phase %s\n", p.workerURL(), p.Carrier.ProjectID, p.Stage)
	if args[0] == "remove" {
		return c.retireWorkers(ctx, &p, o, dir)
	}
	if args[0] == "status" && !o.has("check") && !o.has("require-owner") {
		return p.account(ctx)
	}
	if p.Stage == "removing" && args[0] == "backup" {
		if e = p.ensureRetiringPrivate(ctx); e != nil {
			return e
		}
	} else if p.Stage != "ready" {
		return errors.New("installation is incomplete")
	} else if e = p.verifyForOperation(ctx, args[0]); e != nil {
		return e
	}
	if args[0] == "status" {
		if e = readyManaged(ctx, p.workerURL(), p.frames(), ""); e != nil {
			return e
		}
		c.out("Verified Worker, bindings, GitHub and both renderer modes.\n")
		if !o.has("require-owner") {
			return nil
		}
	}
	bundle, e := vcBundle(false)
	if e != nil {
		return e
	}
	d, e := p.data(ctx, bundle)
	if e != nil {
		return e
	}
	if args[0] == "status" {
		if e = vercelOwnerReady(ctx, d); e != nil {
			return e
		}
		c.out("Verified a signed-in GitHub owner.\n")
		return nil
	}
	if o.get("out") == "" || o.get("recipient") == "" {
		return usageError("use --out NEW_FILE.age and --recipient PUBLIC_KEY")
	}
	return c.vercelBackup(ctx, d, o.get("out"), o.get("recipient"))
}

func (c *cli) retireWorkers(ctx context.Context, p *cfInstall, o options, dir string) error {
	finish := func() error {
		if e := verifyRetiredHTTP(ctx, p.workerURL(), p.frames()); e != nil {
			return e
		}
		p.Stage = "removed"
		if e := p.record(dir); e != nil {
			return e
		}
		c.out("Removal recorded for %s. Verified the Hub and both renderer routes are gone.\n", p.App)
		return nil
	}
	if p.Stage == "removed" || p.Stage == "routes-pending" {
		return finish()
	}
	if o.has("check-routes") {
		return cfDrift
	}
	if !o.has("confirm") {
		c.out("Plan only. Remove %s, private R2, Hyperdrive, Neon and undeployed project %s. Delete the registered GitHub App for %s/auth/callback first and provide its integration.destroy export via NHUB_GITHUB_SECURITY_LOG.\n", p.App, p.Carrier.ProjectID, p.workerURL())
		return nil
	}
	if o.get("confirm") != p.App || o.get("confirm-project") != p.Carrier.ProjectID || !o.has("writers-stopped") || o.get("oauth-retired") != p.workerURL()+"/auth/callback" {
		return usageError("need --confirm APP --confirm-project ID --writers-stopped --oauth-retired EXACT_CALLBACK")
	}
	if err := verifyGitHubRetired(ctx, dir, p.workerURL(), p.Carrier.ProjectID, p.VersionID == "" && p.RetirementVersion == "" && p.Stage != "registered" && p.Stage != "ready"); err != nil {
		return err
	}
	if e := vcCheckVersion(ctx, &p.Carrier); e != nil {
		return e
	}
	// Reuse the common archive rehearsal and content comparisons with the combined tenant identity.
	subject := vercelInstall{vercelProject: vercelProject{App: p.App, TeamID: p.org(), ProjectID: p.Carrier.ProjectID, DeploymentID: p.VersionID}, Admin: p.Admin, Source: p.Source, SourceDigest: p.SourceDigest}
	if p.Stage == "removing" {
		subject.DeploymentID = p.RetirementVersion
	}
	c.note("Checking the retirement request and rehearsing any supplied archive.\n")
	plan, e := subject.removalPlan(ctx, o)
	if e != nil {
		return e
	}
	digest := plan.digest
	if plan.mode == "empty" {
		digest = vcSHA([]byte("empty:" + p.App + ":" + p.Carrier.ProjectID))
	}
	save := func() error { return p.record(dir) }
	if p.Stage == "reserved" {
		if e = p.prepareDiscard(ctx, plan); e != nil {
			return e
		}
		if p.Carrier.NeonID == "" {
			if e = p.beginRetirement(ctx, plan.mode, digest, save, func() error { return nil }); e != nil {
				return e
			}
		}
	}
	if p.Stage != "removing" {
		if e = plan.approve(&p.Carrier, false, time.Now()); e != nil {
			return e
		}
		if p.Stage == "ready" {
			if e = p.confirmWorkerGone(ctx, p.verify(ctx)); e != nil {
				return e
			}
		}
		db, err := p.Carrier.neonURL(ctx)
		if err != nil {
			return err
		}
		if p.HyperdriveID != "" {
			if e = p.verifyHyperdrive(ctx, db); e != nil {
				return e
			}
		}
		host, err := flyLocalDocker(ctx)
		if err != nil {
			return err
		}
		check := func() error { return plan.checkDB(ctx, vcDB{host: host, remote: db}) }
		if e = check(); e != nil {
			return e
		}
		if p.Bucket != "" {
			if e = p.verifyBucket(ctx); e != nil {
				return e
			}
			a := plan.archive
			if a == nil {
				a = &vcArchive{}
			}
			if e = vcRetireObjects(ctx, vercelData{ObjectIO: p.r2}, a, false, plan.mode == "recovery"); e != nil {
				return e
			}
		}
		if e = p.beginRetirement(ctx, plan.mode, digest, save, check); e != nil {
			return e
		}
	}
	// A late writer can invalidate a discard. Only upgrade to a fully
	// rehearsed archive for this exact installation, never downgrade to discard.
	if p.RetirementMode != plan.mode || p.Carrier.NeonRetireDigest != digest {
		if plan.mode != "archive" || p.VersionID != p.RetirementVersion {
			return cfDrift
		}
		if e = p.ensureRetiringPrivate(ctx); e != nil {
			return e
		}
		if e = plan.approve(&p.Carrier, false, time.Now()); e != nil {
			return e
		}
		if e = p.restoreBinding(ctx); e != nil {
			return e
		}
		if e = p.verifyBucket(ctx); e != nil {
			return e
		}
		if e = vcRetireObjects(ctx, vercelData{ObjectIO: p.r2}, plan.archive, false, false); e != nil {
			return e
		}
		// The provider checkpoints the new digest only after the live row comparison.
		p.RetirementMode = plan.mode
		p.Carrier.NeonRetireDigest = digest
	}
	if p.Carrier.Retirement == nil || p.Carrier.Retirement.Intent != "routes" {
		if e = p.closeForRemoval(ctx); e != nil {
			return e
		}
		checkDB := func(ctx context.Context, db vcDB) error {
			if plan.mode == "archive" && time.Since(plan.archive.Created) > 24*time.Hour {
				return errors.New("backup expired before database removal")
			}
			return plan.checkDB(ctx, db)
		}
		c.note("Checking for late writes and retiring the database and its Marketplace project.\n")
		if e = p.Carrier.removeUnpublishedNeon(ctx, save, checkDB); e != nil {
			return fmt.Errorf("database removal incomplete: %w", e)
		}
	}
	if p.Bucket != "" {
		if e = p.verifyBucket(ctx); e == nil {
			a := plan.archive
			if a == nil {
				a = &vcArchive{}
			}
			if e = vcRetireObjects(ctx, vercelData{ObjectIO: p.r2}, a, true, true); e != nil {
				return e
			}
		} else if e != cfAbsent {
			return e
		}
	}
	c.note("Removing the Worker and its private bindings, then checking inventory and public routes.\n")
	if e = p.remove(ctx, save); e != nil {
		return e
	}
	p.Stage = "routes-pending"
	if e = save(); e != nil {
		return e
	}
	return finish()
}
func (p *cfInstall) backupMode() bool {
	return p.RetirementMode == "archive" || p.RetirementMode == "empty" || p.RetirementMode == "recovery"
}
func (p *cfInstall) restoreBinding(ctx context.Context) error {
	v := &p.Carrier
	if p.Stage != "removing" || !p.backupMode() || p.RetirementVersion == "" || p.RetirementVersion != p.VersionID || !recoverySHA.MatchString(v.NeonRetireDigest) || !vcStoreID.MatchString(v.NeonID) || v.BlobID != "" || v.PublishIntent != "" || v.DeploymentID != "" || v.DeploymentURL != "" {
		return cfDrift
	}
	if v.Retirement != nil && (!v.journalValid() || v.Retirement.Intent != "neon" || v.Retirement.Mode != "external" || v.Retirement.Digest != v.NeonRetireDigest) {
		return cfDrift
	}
	if e := v.team(ctx); e != nil {
		return e
	}
	inv, e := v.removalInventory(ctx)
	if e != nil || inv.noDB || inv.noProject {
		return cfDrift
	}
	if !inv.linked(v.NeonID) {
		if v.Retirement == nil {
			return cfDrift
		}
		if e = v.attach(ctx, v.NeonID); e != nil {
			return e
		}
		inv, e = v.removalInventory(ctx)
		if e != nil || inv.noDB || !inv.linked(v.NeonID) {
			return cfDrift
		}
	}
	return nil
}

// Record a rollback-safe checkpoint before the first externally visible change.
// A failed late comparison must leave a path to a replacement backup.
func (p *cfInstall) beginRetirement(ctx context.Context, mode, digest string, save, check func() error) error {
	p.RetirementMode = mode
	p.RetirementVersion = p.VersionID
	p.Stage = "removing"
	p.Carrier.NeonRetireDigest = digest
	if e := save(); e != nil {
		return e
	}
	if e := p.closeForRemoval(ctx); e != nil {
		return e
	}
	return check()
}
func (p *cfInstall) ensureRetiringPrivate(ctx context.Context) error {
	if p.Stage != "removing" || !p.backupMode() || !cfVersionID.MatchString(p.RetirementVersion) || p.VersionID != p.RetirementVersion || !recoverySHA.MatchString(p.Carrier.NeonRetireDigest) {
		return cfDrift
	}
	if e := p.closeForRemoval(ctx); e != nil {
		return e
	}
	return p.confirmWorkerGone(ctx, p.privateWorker(ctx))
}

// A reservation can be interrupted before the store is created or linked.
// Do not provision a new store during discard or infer ownership from a name.
func (p *cfInstall) prepareDiscard(ctx context.Context, plan vcRetirePlan) error {
	v := &p.Carrier
	if p.Stage != "reserved" || p.WorkerID != "" || p.Bucket != "" || p.HyperdriveID != "" || v.Retirement != nil || v.BlobID != "" || v.DeploymentID != "" || v.DeploymentURL != "" || v.PublishIntent != "" {
		return cfDrift
	}
	if p.Source == "" {
		if plan.mode != "empty" {
			return cfDrift
		}
	} else if plan.mode != "recovery" || plan.digest != p.SourceDigest || !recoverySHA.MatchString(plan.digest) || plan.archive == nil || plan.archive.App != p.Source {
		return cfDrift
	}
	if e := p.preflight(ctx); e != nil {
		return e
	}
	if e := v.team(ctx); e != nil {
		return e
	}
	inv, e := v.removalInventory(ctx)
	if e != nil || inv.noProject {
		return cfDrift
	}
	if v.NeonID == "" {
		return nil
	}
	if !vcStoreID.MatchString(v.NeonID) || inv.noDB {
		return cfDrift
	}
	if !inv.linked(v.NeonID) {
		if e = v.attach(ctx, v.NeonID); e != nil {
			return e
		}
	}
	return v.unpublishedNeon(ctx)
}
func (p *cfInstall) verifyForOperation(ctx context.Context, operation string) error {
	err := p.verify(ctx)
	if operation == "backup" && p.Stage == "ready" && p.VersionID != "" {
		// Data export verifies the exact private R2 and Hyperdrive resources independently.
		return p.confirmWorkerGone(ctx, err)
	}
	return err
}
