package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
)

// No Machine can be queried for data in this path. Require an affirmative
// never-launched checkpoint, the confirmed create ID and exclusive custody
// of the original receipt. Absence of Machines alone proves nothing.
func (c *cli) discardSetup(ctx context.Context, o options) error {
	p := flyPlan{app: o.get("app"), org: o.get("org")}
	volume := o.get("confirm-volume")
	if len(o.args) != 0 || len(o.flags) != 6 || !o.has("discard-setup") || !flyName.MatchString(p.app) ||
		!flyOrg.MatchString(p.org) || !flyVolumePattern.MatchString(volume) || o.get("confirm") != p.app ||
		o.get("oauth-retired") != p.origin()+"/auth/callback" {
		return usageError("discard setup requires --app APP --org ORG --confirm APP --confirm-volume VOLUME_ID --oauth-retired EXACT_CALLBACK")
	}
	for _, values := range o.flags {
		if len(values) != 1 {
			return usageError("specify each setup discard option only once")
		}
	}
	lock, err := p.lock(c.configDir)
	if err != nil {
		return err
	}
	defer lock.Close()
	dir, err := os.MkdirTemp("", "nhub-setup-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	s := flySetup{
		plan: p, target: managedFly{App: p.app, Org: p.org, Dir: dir, SizeGB: 1},
		config: c.configDir, path: filepath.Join(c.configDir, "deployments", p.app+".setup.json"),
	}
	if readPrivateReceipt(s.path, &s.flySetupPin) != nil || s.Launch != "never" || s.Volume != volume ||
		s.App != p.app || s.Org != p.org || !flyRegion.MatchString(s.Region) || s.ID == "" || (s.ID == s.App) != (s.Marker != "") ||
		!recoverySHA.MatchString(s.Access) || !recoverySHA.MatchString(s.Secrets) || s.Owner <= 0 ||
		s.PendingIP != "" || s.IPAcknowledged || s.IPv4 == "" || s.IPv6 == "" {
		return errors.New("no matching confirmed volume with positive proof that setup never attempted launch. Keep the volume and consult the coordinator")
	}
	s.target.Region = s.Region
	if err := s.check(ctx); err != nil {
		return err
	}
	if err := c.verifyGitHubRetired(ctx, p.origin()); err != nil {
		return err
	}
	if err := s.check(ctx); err != nil {
		return err
	}
	// A lost deletion acknowledgement must not permit a second request.
	s.Launch = "discarding"
	if err := s.save(false); err != nil {
		return err
	}
	if _, err := s.target.run(ctx, nil, "volumes", "destroy", volume, "--yes"); err != nil {
		return fmt.Errorf("setup volume removal uncertain. Do not retry. Inspect Fly inventory: %w", err)
	}
	// Only this never-launched case accepts a successful JSON null list.
	// Require status to independently say pending, undeployed and Machines=[].
	s.confirmRemoval = true
	for i := 0; i < 10; i++ {
		err = s.check(ctx)
		if !errors.Is(err, errSetupVolumeVisible) {
			break
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Second):
		}
	}
	if err != nil {
		return fmt.Errorf("could not confirm setup volume removal. Do not retry. Inspect Fly inventory: %w", err)
	}
	c.out("Removed never-launched volume %s. The app, hostname, IPs and secrets remain reserved.\n", volume)
	return nil
}
