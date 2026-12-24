package main

import (
	"context"
	"errors"
	"fmt"
	"time"
)

// The label is random, public deployment metadata. Unlike a project name
// or a single deployment count it binds an interrupted CLI attempt to a
// specific provider record. It never replaces team and project ownership.
type vcPublication struct {
	ID, URL string
	Failed  bool
}

// Verify a non-empty inventory by exact project, account, deployment ID
// (if already known), provider URL, target, attempt marker and alias.
// The sole permitted non-ready object is a terminal failed build that
// has no live production deployment or assigned alias.
func (p *vercelProject) publication(ctx context.Context, q vcProjectResponse) (vcPublication, error) {
	var none vcPublication
	if p.ProjectID != q.ID || p.TeamID != q.AccountID || p.App != q.Name || !vcProjectID.MatchString(p.ProjectID) || !vcTeamID.MatchString(p.TeamID) {
		return none, vcDrift
	}
	if p.PublishIntent != "" && !recoverySHA.MatchString(p.PublishIntent) {
		return none, vcDrift
	}
	var result struct {
		Deployments []struct {
			UID, Name, URL, ProjectID, OwnerID, ReadyState, Target string
			Meta                                                   struct{ NhubPublish string }
		}
		Pagination struct{ Next *int64 }
	}
	if e := p.api(ctx, "/v7/deployments?projectId="+p.ProjectID+"&limit=2", nil, &result); e != nil {
		return none, e
	}
	if result.Deployments == nil || result.Pagination.Next != nil || len(result.Deployments) > 1 {
		return none, vcDrift
	}
	if len(result.Deployments) == 0 {
		if p.DeploymentID != "" || p.DeploymentURL != "" || !p.unpublished(ctx, q) {
			return none, vcDrift
		}
		return none, nil
	}
	d := result.Deployments[0]
	url := "https://" + d.URL
	if !vcDeploymentID.MatchString(d.UID) || !vcBuildURL.MatchString(url) || d.ProjectID != p.ProjectID || d.OwnerID != p.TeamID || d.Name != p.App ||
		(p.DeploymentID != "" && p.DeploymentID != d.UID) || (p.DeploymentURL != "" && p.DeploymentURL != url) {
		return none, vcDrift
	}
	if p.PublishIntent == "" {
		// Previously completed installations may have a full pre-marker receipt.
		// Never infer an unrecorded ID from a legacy inventory.
		if p.DeploymentID == "" || p.DeploymentURL == "" || d.ReadyState != "READY" {
			return none, vcDrift
		}
	} else if d.Meta.NhubPublish != p.PublishIntent {
		return none, vcDrift
	}
	verified := vcPublication{ID: d.UID, URL: url}
	switch d.ReadyState {
	case "READY":
		if d.Target != "production" || q.Targets.Production.ID != d.UID {
			return none, vcDrift
		}
		live := *p
		live.DeploymentID, live.DeploymentURL = d.UID, url
		if e := live.verifyAlias(ctx); e != nil {
			return none, e
		}
	case "ERROR", "CANCELED":
		// A failed build may lack a target even though --prod was requested.
		// No active production assignment may coexist with it.
		t := q.Targets.Production
		if (d.Target != "" && d.Target != "production") || (t.ID != "" &&
			(t.ID != d.UID || t.ReadyState != d.ReadyState || t.TeamID != p.TeamID || t.Target != "production" || d.Target != "production" || t.URL != d.URL || len(t.Alias) > 0)) {
			return none, vcDrift
		}
		if e := p.api(ctx, "/v4/aliases/"+p.App+".vercel.app", nil, nil); !errors.Is(e, vcAbsent) {
			return none, vcDrift
		}
		verified.Failed = true
	default:
		return none, errors.New("deployment has not reached a terminal state. Wait and inspect before resuming")
	}
	return verified, nil
}

func (v *vercelInstall) reconcilePublish(ctx context.Context, save func() error) (bool, error) {
	if v.Stage != "deploying" || !recoverySHA.MatchString(v.PublishIntent) || v.Retirement != nil || v.NeonID == "" || v.BlobID == "" {
		return false, vcDrift
	}
	if err := v.team(ctx); err != nil {
		return false, err
	}
	q, err := v.check(ctx)
	if err != nil {
		return false, err
	}
	if err = v.checkDomains(ctx); err != nil {
		return false, err
	}
	d, err := v.publication(ctx, q)
	if err != nil {
		return false, err
	}
	if d.ID == "" {
		return false, nil
	}
	v.DeploymentID, v.DeploymentURL = d.ID, d.URL
	v.Stage = "deployed"
	if d.Failed {
		v.Stage = "publish-failed"
	}
	return true, save()
}

func (v *vercelInstall) publish(ctx context.Context, bundle string, save func() error) error {
	if v.Stage == "configured" {
		if v.PublishIntent != "" || v.DeploymentID != "" || v.DeploymentURL != "" || v.Retirement != nil {
			return vcDrift
		}
		q, e := v.check(ctx)
		if e != nil {
			return e
		}
		if !v.unpublished(ctx, q) {
			return vcDrift
		}
		v.PublishIntent = randomFlyHex(32)
		v.Stage = "deploying"
		if e = save(); e != nil {
			return e
		}
	} else if v.Stage == "deploying" {
		// A timed-out request may have succeeded while both deployment
		// listings still lag. Resend only after three consecutive empty
		// reconciliations. Any contradictory evidence stops the retry.
		for attempt := 0; attempt < 3; attempt++ {
			if attempt > 0 {
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(2 * time.Second):
				}
			}
			found, e := v.reconcilePublish(ctx, save)
			if e != nil {
				return e
			}
			if found {
				return v.publishOutcome()
			}
		}
	} else {
		return vcDrift
	}
	err := v.deploy(ctx, bundle)
	if v.DeploymentID != "" {
		if e := save(); e != nil {
			return e
		}
	}
	if err != nil {
		return fmt.Errorf("publication interrupted: %w. Use --resume or inspect the removal plan", err)
	}
	for i := 0; i < 5; i++ {
		found, e := v.reconcilePublish(ctx, save)
		if found {
			if e != nil {
				return e
			}
			return v.publishOutcome()
		}
		if i < 4 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(2 * time.Second):
			}
		}
	}
	return errors.New("could not verify exact publication and production alias. Inspect the provider and resume this receipt")
}

func (v *vercelInstall) publishOutcome() error {
	if v.Stage != "deployed" {
		return errors.New("failed deployment verified. Use guarded removal, then start with a fresh project")
	}
	return nil
}
