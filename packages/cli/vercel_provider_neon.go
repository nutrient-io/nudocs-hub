package main

import (
	"context"
	"time"
)

// A Neon-only connection is permitted exclusively on a project with no
// deployments, no other stores and the original Vercel-assigned domain.
func (p *vercelProject) unpublishedNeon(ctx context.Context) error {
	if p.BlobID != "" || p.DeploymentID != "" || p.DeploymentURL != "" || p.PublishIntent != "" || p.Retirement != nil || !vcStoreID.MatchString(p.NeonID) {
		return vcDrift
	}
	for i := 0; i < 4; i++ {
		inv, e := p.removalInventory(ctx)
		if e != nil {
			return e
		}
		for _, s := range inv.stores {
			if s.ID == p.NeonID && s.Status == "available" && inv.linked(s.ID) {
				return nil
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(2 * time.Second):
		}
	}
	return vcDrift
}

func (p *vercelProject) neonURL(ctx context.Context) (string, error) {
	if !vcTeamID.MatchString(p.TeamID) {
		return "", vcDrift
	}
	if e := p.team(ctx); e != nil {
		return "", e
	}
	if e := p.unpublishedNeon(ctx); e != nil {
		return "", e
	}
	raw, _, e := p.pullProviderEnv(ctx, false)
	return raw, e
}

// The external provider owns archive and content verification. Require
// its exact approved digest before disconnecting and on every retry.
func (p *vercelProject) removeUnpublishedNeon(ctx context.Context, save func() error, checkDB func(context.Context, vcDB) error) error {
	if p.BlobID != "" || p.DeploymentID != "" || p.DeploymentURL != "" || p.PublishIntent != "" || checkDB == nil || !recoverySHA.MatchString(p.NeonRetireDigest) {
		return vcDrift
	}
	if e := vcCheckVersion(ctx, p); e != nil {
		return e
	}
	plan := vcRetirePlan{mode: "external", digest: p.NeonRetireDigest}
	return p.retire(ctx, save, plan, func(ctx context.Context, _ vcRetirePlan, inv vcRemovalInventory) (vcRemovalChecks, error) {
		if inv.noDB {
			return vcRemovalChecks{}, nil
		}
		raw, _, err := p.pullProviderEnv(ctx, false)
		if err != nil {
			return vcRemovalChecks{}, err
		}
		host, err := flyLocalDocker(ctx)
		if err != nil {
			return vcRemovalChecks{}, err
		}
		return vcRemovalChecks{database: func(ctx context.Context) error { return checkDB(ctx, vcDB{host: host, remote: raw}) }}, nil
	})
}
