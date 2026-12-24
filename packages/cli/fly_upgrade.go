package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"time"
)

// Only images in this schema family may share a data volume. Migrations to
// another database major version or release family require a separate plan.
const managedBase = "19e91d245f37bd556f03525a3b160ab295a8e236"

func (m *managedFly) supportedFlyBase() bool {
	return m.Runtime == "managed-2" && m.Revision == managedBase
}

type flyRollbackRecord struct {
	App, Org, Machine, Volume, From, To, Snapshot string
}

func (r flyRollbackRecord) valid(m *managedFly) bool {
	return m.supportedFlyBase() && r.App == m.App && r.Org == m.Org && r.Machine == m.Machine &&
		r.Volume == m.Volume && r.To == m.Digest && r.From != r.To && flyDigestPattern.MatchString(r.From) && flyDigestPattern.MatchString(r.To)
}
func persistRollback(path string, r flyRollbackRecord) error {
	b, err := json.MarshalIndent(r, "", "  ")
	if err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".rollback-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(b); err == nil {
		err = f.Sync()
	}
	if e := f.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

func (m *managedFly) checkUpgrade(ctx context.Context, expected string) error {
	deadline, cancel := context.WithTimeout(ctx, 120*time.Second)
	defer cancel()
	var last error
	for i := 0; i < 20; i++ {
		last = m.refresh(deadline)
		if last == nil && m.State == "started" && !m.Cordoned && m.supportedFlyBase() && m.Digest == expected {
			break
		}
		if last == nil {
			last = errors.New("machine did not converge on requested revision")
		}
		select {
		case <-time.After(3 * time.Second):
		case <-deadline.Done():
			return deadline.Err()
		}
	}
	if last != nil {
		return last
	}
	if err := m.healthy(deadline); err != nil {
		return err
	}
	if m.Digest != expected || !m.supportedFlyBase() {
		return errors.New("deployment changed during health check")
	}
	if err := (flyPlan{app: m.App}).checkSignIn(deadline, ""); err != nil {
		return err
	}
	return m.checkDatabase(deadline, false)
}

func (m *managedFly) replace(ctx context.Context, image string) error {
	_, err := m.run(ctx, nil, "machine", "update", m.Machine, "--image", image, "--yes", "--wait-timeout", "150")
	return err
}
func (c *cli) flyUpgrade(ctx context.Context, m *managedFly, action string, args []string) error {
	if err := uniqueLifecycleFlags(args); err != nil {
		return err
	}
	o, err := parse(args, "confirm* backup* identity* pending! resolve!")
	if err != nil || len(o.args) != 0 {
		return usageError("use --confirm APP --backup FILE.age --identity KEYFILE to apply")
	}
	for _, values := range o.flags {
		if len(values) != 1 {
			return usageError("specify each upgrade option only once")
		}
	}
	if o.has("pending") || o.has("resolve") {
		if action != "upgrade" || !o.has("pending") || o.has("backup") || o.has("identity") || o.has("resolve") != o.has("confirm") || o.has("resolve") && o.get("confirm") != m.App {
			return usageError("use upgrade --pending [--resolve --confirm EXACT_APP_NAME]")
		}
		return c.resolveFlyPending(ctx, m, o.has("resolve"))
	}
	if m.Cordoned || !m.supportedFlyBase() {
		return errors.New("this upgrade requires the active managed v0.1.5-beta.1 base. For a different revision, keep its original tools and follow FLY.md for replacement")
	}
	dir := filepath.Join(c.configDir, "deployments")
	recordPath := filepath.Join(dir, m.App+".rollback.json")
	pending := recordPath + ".pending"
	if _, e := os.Lstat(pending); !errors.Is(e, os.ErrNotExist) {
		return errors.New("unresolved image change; use fly upgrade --pending with the same --app and --org")
	}
	previous := flyRollbackRecord{App: m.App, Org: m.Org, Machine: m.Machine, Volume: m.Volume, From: m.Digest}
	repo := "registry.fly.io/" + m.App
	plan := flyPlan{app: m.App, org: m.Org, region: m.Region}
	candidate := repo + ":nhub-" + randomFlyHex(12)
	if action == "rollback" {
		var record flyRollbackRecord
		if readPrivateReceipt(recordPath, &record) != nil || !record.valid(m) {
			return errors.New("no local rollback receipt matching this deployment")
		}
		candidate = repo + "@" + record.From
		previous.To = record.From
	}
	if !o.has("confirm") {
		c.out("Plan only. %s %s in %s, machine %s with volume %s. Current digest %s. Expect a restart. Apply with --confirm %s --backup FILE.age --identity KEYFILE after making a fresh backup.\n", action, m.App, m.Org, m.Machine, m.Volume, m.Digest, m.App)
		return nil
	}
	if o.get("confirm") != m.App || o.get("backup") == "" || o.get("identity") == "" {
		return usageError("exact app confirmation, encrypted backup and recovery identity required")
	}
	if err = m.healthy(ctx); err != nil {
		return err
	}
	defer m.keepWarm(ctx)()
	if err = m.checkDatabase(ctx, true); err != nil {
		return err
	}
	if err = plan.checkFrames(ctx); err != nil {
		return err
	}
	if !m.supportedFlyBase() || m.Digest != previous.From {
		return errors.New("deployment changed before upgrade")
	}
	instance := m.InstanceID
	secrets, err := reviewerRevision(ctx, m)
	if err != nil {
		return err
	}
	c.note("Rehearsing recovery from your encrypted backup in isolated local Docker.\n")
	if err = c.verifyFlyBackup(ctx, m, o.get("backup"), o.get("identity")); err != nil {
		return err
	}
	if action == "upgrade" {
		c.note("Building the bundled runtime remotely without replacing the running machine.\n")
		if err = plan.prepare(m.Dir); err != nil {
			return err
		}
		if _, err = m.run(ctx, nil, "deploy", "--remote-only", "--build-only", "--push", "--image-label", candidate[len(repo)+1:], "--yes"); err != nil {
			return err
		}
		previous.To, err = m.resolveCandidate(ctx, candidate)
		if err != nil {
			return err
		}
		candidate = repo + "@" + previous.To
		if previous.To == previous.From {
			c.out("Running image already matches the remote build.\n")
			return nil
		}
	}
	c.note("Waiting for a completed Fly snapshot of %s.\n", m.Volume)
	previous.Snapshot, err = m.snapshot(ctx)
	if err != nil {
		return err
	}
	if err = m.healthy(ctx); err != nil {
		return err
	}
	// The remote build and snapshot can take minutes. Recheck immediately
	// before the image swap, including for manual rollback.
	if err = m.checkDatabase(ctx, true); err != nil {
		return err
	}
	fresh, e := reviewerRevision(ctx, m)
	if e != nil || !m.supportedFlyBase() || !maps.Equal(secrets, fresh) || m.Digest != previous.From || m.InstanceID != instance || m.Cordoned || m.State != "started" {
		return errors.New("deployment or secrets changed while preparing upgrade; no replacement attempted")
	}
	// Record the fallback digest before switching images. Never replace a prior
	// successful rollback record with a failed attempt.
	if err = flyNewFile(pending, func(w io.Writer) error {
		return json.NewEncoder(w).Encode(previous)
	}); err != nil {
		return err
	}
	c.note("Completed snapshot %s. Replacing the image on %s.\n", previous.Snapshot, m.Machine)
	updateErr := m.replace(ctx, candidate)
	if updateErr == nil {
		updateErr = m.checkUpgrade(ctx, previous.To)
	}
	if updateErr != nil {
		// A registry or CLI timeout may occur after a provider-side swap. Refuse
		// to overwrite an unrecognized image or an unrelated operator's change.
		recoverCtx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
		defer cancel()
		var readErr error
		for i := 0; i < 7; i++ {
			if readErr = m.refresh(recoverCtx); readErr == nil || recoverCtx.Err() != nil {
				break
			}
			time.Sleep(3 * time.Second)
		}
		if readErr != nil || m.Cordoned {
			return fmt.Errorf("%w; state uncertain, inspect the pending rollback receipt", updateErr)
		}
		if m.Digest != previous.From && m.Digest != previous.To {
			return errors.New("unexpected concurrent image; automatic rollback refused")
		}
		current, e := reviewerRevision(recoverCtx, m)
		if e != nil || !maps.Equal(current, secrets) {
			return errors.New("credentials changed; automatic rollback refused")
		}
		if err = m.recoverFlyImage(recoverCtx, previous, pending); err != nil {
			return fmt.Errorf("%w; %w. Original image registry.fly.io/%s@%s. Inspect upgrade --pending and follow the manual recovery procedure in FLY.md before resolving", updateErr, err, m.App, previous.From)
		}
		return fmt.Errorf("%w; original image verified healthy", updateErr)
	}
	if previous.To != previous.From {
		if err = persistRollback(recordPath, previous); err != nil {
			return fmt.Errorf("image changed but rollback receipt could not be saved: %w", err)
		}
	}
	if err = os.Remove(pending); err != nil {
		return err
	}
	c.out("%s verified on %s. Image %s, machine %s, volume %s, snapshot %s.\n", action, m.App, m.Digest, m.Machine, m.Volume, previous.Snapshot)
	return nil
}

func (m *managedFly) recoverFlyImage(ctx context.Context, r flyRollbackRecord, pending string) error {
	if m.Digest != r.From {
		// Neither an unhealthy database nor an unknown migration can be
		// repaired by running the old image against a potentially new schema.
		if !r.valid(m) || m.Cordoned || m.State != "started" {
			return errors.New("unsafe automatic rollback; inspect the Machine and pending receipt")
		}
		if err := m.checkDatabase(ctx, false); err != nil {
			return fmt.Errorf("automatic rollback withheld: %w", err)
		}
		if err := m.replace(ctx, "registry.fly.io/"+m.App+"@"+r.From); err != nil {
			return errors.New("rollback failed; inspect the Machine and pending receipt")
		}
	}
	if err := m.checkUpgrade(ctx, r.From); err != nil {
		return fmt.Errorf("original image readiness unverified; pending receipt retained: %w", err)
	}
	// Only positive verification of the original image, app health and
	// migration ledger resolves an interrupted swap. Keep the old receipt.
	return os.Remove(pending)
}

func pendingImage(path string, m *managedFly) (flyRollbackRecord, error) {
	var r flyRollbackRecord
	fail := errors.New("missing, unsafe or mismatched pending image receipt")
	if readPrivateReceipt(path, &r) != nil || r.App != m.App || r.Org != m.Org || r.Machine != m.Machine ||
		r.Volume != m.Volume || !flyDigestPattern.MatchString(r.From) || !flyDigestPattern.MatchString(r.To) ||
		r.From == r.To || !regexp.MustCompile("^vs_[a-zA-Z0-9]+$").MatchString(r.Snapshot) {
		return r, fail
	}
	return r, nil
}

// Reconcile bookkeeping only. Never replay a potentially successful swap.
func (c *cli) resolveFlyPending(ctx context.Context, m *managedFly, resolve bool) error {
	if c.configDir == "" {
		return errors.New("pending image inspection needs the original CLI profile")
	}
	path := filepath.Join(c.configDir, "deployments", m.App+".rollback.json")
	pending := path + ".pending"
	r, e := pendingImage(pending, m)
	if e != nil {
		return e
	}
	c.out("Pending change for %s/%s on %s, volume %s. Snapshot %s.\nOriginal %s\nCandidate %s\nObserved %s\n", m.Org, m.App, m.Machine, m.Volume, r.Snapshot, r.From, r.To, m.Digest)
	if !resolve {
		return nil
	}
	observed := m.Digest
	if m.Cordoned || !m.supportedFlyBase() || (observed != r.From && observed != r.To) {
		return errors.New("refusing to reconcile unknown or retired deployment")
	}
	if err := m.healthy(ctx); err != nil {
		return err
	}
	instance := m.InstanceID
	if m.Digest != observed {
		return errors.New("deployment changed while checking readiness")
	}
	if err := m.checkUpgrade(ctx, observed); err != nil {
		return err
	}
	// The health checks may span a restart or concurrent operator change.
	if m.refresh(ctx) != nil || m.Digest != observed || m.InstanceID != instance || m.State != "started" || m.Cordoned || !m.supportedFlyBase() {
		return errors.New("deployment changed while reconciling; pending receipt retained")
	}
	if latest, e := pendingImage(pending, m); e != nil || latest != r {
		return errors.New("pending receipt changed; inspect the deployment again")
	}
	if observed == r.To {
		if err := persistRollback(path, r); err != nil {
			return err
		}
	}
	if err := os.Remove(pending); err != nil {
		return err
	}
	c.out("Reconciled the pending receipt with the verified running image. No image swap requested.\n")
	return nil
}
