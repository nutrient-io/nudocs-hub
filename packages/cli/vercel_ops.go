package main

import (
	"context"
	"errors"
	"fmt"
	"time"
)

func (c *cli) vercel(args []string) error {
	if len(args) == 0 {
		return usageError("use vercel status, backup, verify or remove")
	}
	if e := uniqueLifecycleFlags(args[1:]); e != nil {
		return e
	}
	spec, ok := map[string]string{"status": "check! require-owner!", "backup": "out recipient", "verify": "backup identity sha256 source-app", "remove": "confirm confirm-project oauth-retired backup identity sha256 writers-stopped! discard-empty! discard-recovery! check-routes!"}[args[0]]
	if !ok {
		return usageError("unknown Vercel operation")
	}
	if args[0] != "verify" {
		spec += " app scope state-dir"
	}
	o, e := parse(args[1:], spec)
	if e != nil || len(o.args) != 0 {
		return usageError("invalid Vercel operation options")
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
	dir, e := c.vcDir(o)
	if e != nil {
		return e
	}
	lock, e := (flyPlan{app: app}).lock(dir)
	if e != nil {
		return e
	}
	defer lock.Close()
	p, e := loadVC(dir, app, o.get("scope"))
	if e != nil {
		return e
	}
	c.note("Target %s/%s · project %s · phase %s\n", p.Scope, p.App, p.ProjectID, p.Stage)
	if args[0] == "remove" {
		if o.has("check-routes") || (o.has("confirm") && (p.Stage == "routes-pending" || p.Stage == "removed")) {
			return c.checkVercelRetiredRoutes(ctx, &p, dir)
		}
		if !o.has("confirm") {
			c.out("Plan only. Remove dedicated Neon %s, private Blob %s and project %s. Stop writers. Verify an off-device backup, remove GitHub registration %s/auth/callback and confirm exact project.\n", p.NeonID, p.BlobID, p.ProjectID, p.origin())
			return nil
		}
		if o.get("confirm") != app || o.get("confirm-project") != p.ProjectID || !o.has("writers-stopped") || o.get("oauth-retired") != p.origin()+"/auth/callback" {
			return usageError("need --writers-stopped, --confirm APP, --confirm-project ID and --oauth-retired EXACT_CALLBACK")
		}

		if p.Stage == "deploying" {
			if _, err := p.reconcilePublish(ctx, func() error { return p.record(dir) }); err != nil {
				return err
			}
		}
		plan, err := p.removalPlan(ctx, o)
		if err != nil {
			return err
		}
		unpublished := p.DeploymentID == "" && p.PublishIntent == "" && p.Stage != "registered" && p.Stage != "configured" && p.Stage != "ready"
		if err = verifyGitHubRetired(ctx, dir, p.origin(), p.ProjectID, unpublished); err != nil {
			return err
		}
		save := func() error {
			p.Stage = "removing"
			if p.Retirement.Intent == "routes" {
				p.Stage = "routes-pending"
			}
			return p.record(dir)
		}
		if e = p.removeWithArchive(ctx, save, plan); e != nil {
			return fmt.Errorf("removal withheld or incomplete. Inspect the private receipt before retrying: %w", e)
		}
		return c.checkVercelRetiredRoutes(ctx, &p, dir)
	}
	if args[0] == "status" && !o.has("check") && !o.has("require-owner") {
		if _, err := p.check(ctx); err != nil {
			return err
		}
		c.out("%s · %s · %s\n", p.origin(), p.Scope, p.Stage)
		return nil
	}
	if p.Stage != "ready" && !(args[0] == "backup" && p.Stage == "removing" && p.journalValid() && p.Retirement.Intent == "neon" && p.NeonID != "" && p.BlobID != "") {
		return errors.New("deployment is incomplete. Inspect status or resume it first")
	}
	if e = p.verify(ctx); e != nil {
		return e
	}
	if args[0] == "status" {
		if e = readyManaged(ctx, p.origin(), p.frames(), ""); e != nil {
			return e
		}
		c.out("Verified exact project, private storage bindings, PostgreSQL, anonymous denial, GitHub redirect and both renderers.\n")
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
		c.out("A signed-in GitHub owner is bound.\n")
		return nil
	}
	if o.get("out") == "" || o.get("recipient") == "" {
		return usageError("use --out NEW_FILE.age --recipient PUBLIC_KEY")
	}
	return c.vercelBackup(ctx, d, o.get("out"), o.get("recipient"))
}

func (c *cli) checkVercelRetiredRoutes(ctx context.Context, p *vercelInstall, dir string) error {
	if (p.Stage != "routes-pending" && p.Stage != "removed") || !p.journalValid() || p.Retirement.Intent != "routes" {
		return errors.New("no completed project deletion to check")
	}
	if e := verifyRetiredHTTP(ctx, p.origin(), p.frames()); e != nil {
		return fmt.Errorf("%w. Run vercel remove --check-routes with the same --scope and --app", e)
	}
	p.Stage = "removed"
	if err := p.record(dir); err != nil {
		return err
	}
	c.out("Verified removal of %s, its dedicated storage and public routes.\n", p.App)
	return nil
}

// Provider inventory may clear before the public routes stop serving.
// A network error or redirect is not a positive proof of retirement.
func verifyRetiredHTTP(parent context.Context, origin, frames string) error {
	ctx, cancel := context.WithTimeout(parent, 90*time.Second)
	defer cancel()
	for {
		gone := true
		for _, path := range []string{origin + "/healthz", frames + "/__shim/static", frames + "/__shim/interactive"} {
			r, _, err := flyRead(ctx, path)
			if err != nil || (r.StatusCode != 404 && r.StatusCode != 410) {
				gone = false
				break
			}
		}
		if gone {
			return nil
		}
		select {
		case <-ctx.Done():
			return errors.New("provider removal completed but public routes are not confirmed absent. Recheck the hostname and renderer before declaring cleanup complete")
		case <-time.After(3 * time.Second):
		}
	}
}
