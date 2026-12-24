package main

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"time"
)

// The only accepted missing resources are those covered by a durable intent
// or by a later checkpoint. An empty list by itself is never sufficient.
type vcRemovalInventory struct {
	stores                  []vcStore
	noDB, noBlob, noProject bool
}

func (p *vercelProject) removalInventory(ctx context.Context) (vcRemovalInventory, error) {
	var inv vcRemovalInventory
	intent := ""
	if p.Retirement != nil {
		if !p.journalValid() {
			return inv, vcDrift
		}
		intent = p.Retirement.Intent
	}
	q, e := p.check(ctx)
	if errors.Is(e, vcAbsent) && (intent == "project" || intent == "routes") {
		inv.noProject = true
	} else if e != nil {
		return inv, e
	} else {
		if intent == "routes" || p.DeploymentID == "" && !p.unpublished(ctx, q) {
			return inv, vcDrift
		}
		if e = p.checkDomains(ctx); e != nil {
			return inv, e
		}
		if p.DeploymentID != "" {
			if _, e = p.publication(ctx, q); e != nil {
				return inv, e
			}
		}
	}
	inv.stores, e = p.stores(ctx)
	if e != nil {
		return inv, e
	}
	absent := func(id string, allowed, must bool) (bool, error) {
		if id == "" {
			return true, nil
		}
		if !vcStoreID.MatchString(id) {
			return false, vcDrift
		}
		for _, s := range inv.stores {
			if s.ID == id {
				if must {
					return false, vcDrift
				}
				return false, nil
			}
		}
		if !allowed || !errors.Is(p.api(ctx, "/v1/storage/stores/"+id, nil, nil), vcAbsent) {
			return false, vcDrift
		}
		return true, nil
	}
	pastDB := intent == "blob" || intent == "project" || intent == "routes"
	pastBlob := intent == "project" || intent == "routes"
	inv.noDB, e = absent(p.NeonID, intent == "neon" || pastDB, pastDB)
	if e != nil {
		return inv, e
	}
	inv.noBlob, e = absent(p.BlobID, intent == "blob" || pastBlob, pastBlob)
	if e != nil {
		return inv, e
	}
	live := *p
	if inv.noDB {
		live.NeonID = ""
	}
	if inv.noBlob {
		live.BlobID = ""
	}
	if err := live.validateStores(inv.stores, false); err != nil {
		return inv, err
	}
	return inv, nil
}
func (i vcRemovalInventory) linked(id string) bool {
	for _, s := range i.stores {
		if s.ID == id {
			return len(s.ProjectsMetadata) == 1
		}
	}
	return false
}

// 54.15.1 reads these two endpoints before it disconnects ALL projects
// and deletes the store. Cross-check them against the team inventory
// (which pins owner, private access, project ID and production binding).
// A successful GET cannot guarantee later write permissions.
func (p *vercelProject) blobRemovalReady(ctx context.Context, inv vcRemovalInventory) error {
	if inv.noBlob {
		return nil
	}
	drift := fmt.Errorf("cannot confirm exclusive private Blob binding: %w", vcDrift)
	if !inv.linked(p.BlobID) {
		return drift
	}
	for _, s := range inv.stores {
		if s.ID == p.BlobID && s.Status != "available" {
			return drift
		}
	}
	path := "/v1/storage/stores/" + p.BlobID
	var detail struct{ Store vcStore }
	if err := p.api(ctx, path, nil, &detail); err != nil {
		return fmt.Errorf("check access to the recorded Blob store: %w", err)
	}
	s := detail.Store
	if s.ID != p.BlobID || s.Name != p.App+"-blob" || s.OwnerID != "" && s.OwnerID != p.TeamID ||
		s.Access != "" && s.Access != "private" || s.Type != "" && s.Type != "blob" {
		return drift
	}
	var links struct {
		Connections []struct {
			Project   struct{ ID, Name string }
			ProjectID string
		}
	}
	if err := p.api(ctx, path+"/connections", nil, &links); err != nil {
		return fmt.Errorf("check access to the recorded Blob connections: %w", err)
	}
	if len(links.Connections) != 1 {
		return drift
	}
	c := links.Connections[0]
	if c.Project.Name != p.App || c.Project.ID != "" && c.Project.ID != p.ProjectID || c.ProjectID != "" && c.ProjectID != p.ProjectID {
		return drift
	}
	return nil
}

// In production, the evidence checks use only credentials from this exact
// project's production bindings. The test harness injects isolated fixtures.
type vcRemovalChecks struct {
	database func(context.Context) error
	blobs    func(context.Context, bool, bool) error
}

func (p *vercelProject) retirementChecks(ctx context.Context, plan vcRetirePlan, inv vcRemovalInventory) (vcRemovalChecks, error) {
	var checks vcRemovalChecks
	if inv.noDB && inv.noBlob {
		return checks, nil
	}
	raw, token, e := p.pullProviderEnv(ctx, inv.noDB)
	if e != nil {
		return checks, e
	}
	if !inv.noDB {
		host, err := flyLocalDocker(ctx)
		if err != nil {
			return checks, err
		}
		db := vcDB{host: host, remote: raw}
		checks.database = func(ctx context.Context) error { return plan.checkDB(ctx, db) }
	}
	if !inv.noBlob {
		dir, err := vcBundle(false)
		if err != nil {
			return checks, err
		}
		d := vercelData{BlobToken: token, Helper: filepath.Join(dir, "helper.cjs")}
		a := plan.archive
		if a == nil {
			a = &vcArchive{}
		}
		checks.blobs = func(ctx context.Context, apply, partial bool) error {
			return vcRetireObjects(ctx, d, a, apply, partial)
		}
	}
	return checks, nil
}

func (p *vercelProject) removeWithArchive(ctx context.Context, save func() error, plan vcRetirePlan) error {
	return p.retire(ctx, save, plan, p.retirementChecks)
}
func (p *vercelProject) retire(ctx context.Context, save func() error, plan vcRetirePlan, load func(context.Context, vcRetirePlan, vcRemovalInventory) (vcRemovalChecks, error)) error {
	if !vcTeamID.MatchString(p.TeamID) || !vcProjectID.MatchString(p.ProjectID) || save == nil {
		return vcDrift
	}
	if p.BlobID != "" {
		if e := vcCheckCLI(ctx, p); e != nil {
			return e
		}
	} else if e := vcCheckVersion(ctx, p); e != nil {
		return e
	}
	if e := p.team(ctx); e != nil {
		return e
	}
	inv, e := p.removalInventory(ctx)
	if e != nil {
		return e
	}
	irreversible := inv.noDB && p.NeonID != ""
	if irreversible {
		if e = plan.approve(p, true, time.Now()); e != nil {
			return e
		}
	}
	// A rejected first preflight must not strand a healthy installation.
	// A prior disconnect can be undone only for the exact pinned stores.
	for _, id := range []string{p.NeonID, p.BlobID} {
		if id == "" || inv.linked(id) || id == p.NeonID && inv.noDB || id == p.BlobID && inv.noBlob {
			continue
		}
		if p.Retirement == nil && p.DeploymentID != "" {
			return vcDrift
		}
		if id == p.BlobID && p.Retirement != nil && (p.Retirement.Intent != "blob" || !inv.noDB) {
			return vcDrift
		}
		if e = p.attach(ctx, id); e != nil {
			return fmt.Errorf("restore exact production binding for checks: %w", e)
		}
		inv, e = p.removalInventory(ctx)
		if e != nil || !inv.linked(id) {
			return vcDrift
		}
	}
	if e = plan.approve(p, irreversible, time.Now()); e != nil {
		return e
	}
	if e = p.blobRemovalReady(ctx, inv); e != nil {
		return e
	}
	checks, e := load(ctx, plan, inv)
	if e != nil {
		return e
	}
	checkpoint := func(intent string) error {
		r := p.retirement(intent, plan)
		if p.Retirement != nil && *p.Retirement == r {
			return nil
		}
		p.Retirement = &r
		return save()
	}
	if !inv.noBlob {
		if checks.blobs == nil {
			return vcDrift
		}
		if e = checks.blobs(ctx, false, plan.mode == "recovery" || irreversible); e != nil {
			return e
		}
	}
	if !inv.noDB {
		if checks.database == nil {
			return vcDrift
		}
		if e = checks.database(ctx); e != nil {
			return e
		}
		current, err := p.removalInventory(ctx)
		if err != nil || current.noDB || !current.linked(p.NeonID) {
			return vcDrift
		}
		if err = plan.approve(p, false, time.Now()); err != nil {
			return err
		}
		if err = checkpoint("neon"); err != nil {
			return err
		}
		if _, err = p.command(ctx, "", nil, "integration", "resource", "disconnect", p.App+"-db", p.App, "--yes", "--format", "json"); err != nil {
			return err
		}
		current, err = p.removalInventory(ctx)
		if err != nil || current.noDB || current.linked(p.NeonID) {
			return vcDrift
		}
		// Recheck the next deletion route after disconnect, then compare
		// live rows using the pre-disconnect connection.
		if err = p.blobRemovalReady(ctx, current); err == nil {
			err = checks.database(ctx)
		}
		if err == nil {
			err = plan.approve(p, false, time.Now())
		}
		if err != nil {
			// Leave backup possible after a mismatch detected at the last
			// check. Do not reconnect after an uncertain delete request.
			live, recheck := p.removalInventory(ctx)
			if recheck == nil && !live.noDB && !live.linked(p.NeonID) {
				recheck = p.attach(ctx, p.NeonID)
			}
			return errors.Join(err, recheck)
		}
		if _, err = p.command(ctx, "", nil, "integration", "resource", "remove", p.App+"-db", "--yes", "--format", "json"); err != nil {
			return err
		}
		if err = p.waitStoreGone(ctx, p.NeonID); err != nil {
			return err
		}
		inv, e = p.removalInventory(ctx)
		if e != nil || !inv.noDB {
			return vcDrift
		}
	}
	if !inv.noBlob {
		if !inv.linked(p.BlobID) || checks.blobs == nil {
			return vcDrift
		}
		if e = p.blobRemovalReady(ctx, inv); e != nil {
			return e
		}
		if e = checkpoint("blob"); e != nil {
			return e
		}
		if e = checks.blobs(ctx, true, plan.mode == "recovery" || irreversible); e != nil {
			return e
		}
		inv, e = p.removalInventory(ctx)
		if e != nil || !inv.noDB || inv.noBlob || !inv.linked(p.BlobID) {
			return vcDrift
		}
		if e = p.blobRemovalReady(ctx, inv); e != nil {
			return e
		}
		if _, e = p.command(ctx, "", nil, "blob", "delete-store", p.BlobID, "--yes"); e != nil {
			return fmt.Errorf("private Blob removal unconfirmed after database removal. Keep the project and original receipt. Check the store and its connections, then repeat the same removal with the original proof: %w", e)
		}
		if e = p.waitStoreGone(ctx, p.BlobID); e != nil {
			return fmt.Errorf("private Blob absence unconfirmed. Keep the receipt and retry with the original proof: %w", e)
		}
	}
	inv, e = p.removalInventory(ctx)
	if e != nil || !inv.noDB || !inv.noBlob {
		return vcDrift
	}
	if !inv.noProject {
		if e = checkpoint("project"); e != nil {
			return e
		}
		if _, e = p.command(ctx, "", nil, "remove", p.ProjectID, "--yes"); e != nil {
			return e
		}
		inv, e = p.removalInventory(ctx)
		if e != nil || !inv.noProject {
			return errors.New("could not confirm project removal. Re-run with the original receipt")
		}
	}
	return checkpoint("routes")
}
