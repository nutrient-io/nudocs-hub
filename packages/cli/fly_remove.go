package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"time"
)

// A retirement receipt pins the offline restore to the precise stopped instance.
// A restart invalidates it, even if the Machine ID and image stayed the same.
type flyRetirement struct {
	App, Org, Machine, Volume, Instance, UpdatedAt, Digest, Archive string
}

type flyRemoval struct {
	target           *managedFly
	options          options
	receipt          string
	discardSecrets   string
	refresh, healthy func(context.Context) error
	run              func(context.Context, []byte, ...string) ([]byte, error)
	backup, verify   func(context.Context) error
	drained          func(context.Context) error
	callback         func(context.Context, string) error
}

// Cordon first. Wait for a clean application exit (including its background
// workers), then confirm no connections remain under the app role. A second
// invocation must see the same drained state without sending another signal.
func flyWritersDrained(ctx context.Context, m *managedFly) error {
	const drain = `set -euo pipefail
cd /run/nhub
[[ $(stat -c '%u:%a' .) == 0:700 ]]
read -r pid <pid
[[ $pid =~ ^[1-9][0-9]*$ && $pid -gt 1 ]]
if ! test -f drained; then
  [[ $(stat -c %U "/proc/$pid") == node ]]
  # Process titles can change. Resolve the executable as its owner because
  # a root shell in a container may lack permission to read other users' links.
  exe=$(setpriv --reuid=node --regid=node --init-groups --no-new-privs readlink "/proc/$pid/exe")
  [[ $exe == /usr/local/bin/node ]]
  touch retire
  kill -TERM "$pid"
  for ((i=0;i<60;i++)); do test -f drained && break; sleep 0.25; done
fi
test -f drained
cd /
exec setpriv --reuid=postgres --regid=postgres --init-groups --no-new-privs /usr/lib/postgresql/15/bin/psql -XqAt -v ON_ERROR_STOP=1 -h /data/pg -U postgres -d hub -c "SELECT count(*) FROM pg_stat_activity WHERE datname='hub' AND usename='hub'"
`
	out, err := m.ssh(ctx, "bash -s", []byte(drain))
	if err != nil || !bytes.Equal(bytes.TrimSpace(out), []byte("0")) {
		return errors.New("could not verify orderly Hub shutdown and zero application database connections")
	}
	return nil
}

func flyRemovalOptions(m *managedFly, args []string) (options, error) {
	if err := uniqueLifecycleFlags(args); err != nil {
		return options{}, err
	}
	o, err := parse(args, "plan! retire! release! discard-empty! discard-recovery! source-app sha256 confirm* confirm-volume* backup* identity* recipient* oauth-retired* offsite-sha256* keep-volume!")
	if err != nil {
		return o, err
	}
	if len(o.args) != 0 || (o.has("retire") && o.has("release")) {
		return o, usageError("choose --retire or --release, never both")
	}
	for _, values := range o.flags {
		if len(values) != 1 {
			return o, usageError("specify each removal option only once")
		}
	}
	if o.has("discard-recovery") {
		if len(o.flags) != 8 || !flyName.MatchString(m.App) || !flyVolumePattern.MatchString(m.Volume) ||
			o.get("confirm") != m.App || o.get("confirm-volume") != m.Volume || o.get("oauth-retired") != m.origin()+"/auth/callback" ||
			!flyName.MatchString(o.get("source-app")) || o.get("source-app") == m.App || !recoverySHA.MatchString(o.get("sha256")) ||
			o.get("backup") == "" || o.get("backup") == "-" || o.get("identity") == "" || o.get("identity") == "-" {
			return o, usageError("use --discard-recovery with the original --source-app, --sha256, --identity and --backup, plus --confirm TARGET --confirm-volume VOL_ID --oauth-retired EXACT_CALLBACK")
		}
		return o, nil
	}
	if o.has("source-app") || o.has("sha256") {
		return o, usageError("--source-app and --sha256 require --discard-recovery")
	}
	if o.has("discard-empty") {
		if len(o.flags) != 4 || !flyName.MatchString(m.App) || !flyVolumePattern.MatchString(m.Volume) ||
			o.get("confirm") != m.App || o.get("confirm-volume") != m.Volume || o.get("oauth-retired") != m.origin()+"/auth/callback" {
			return o, usageError("use --discard-empty --confirm EXACT_APP --confirm-volume EXACT_VOLUME_ID --oauth-retired EXACT_CALLBACK only on an unused replacement")
		}
		return o, nil
	}
	if o.has("confirm-volume") {
		return o, usageError("--confirm-volume requires --discard-empty or --resume")
	}
	if !o.has("retire") && !o.has("release") {
		if len(o.flags) > 0 && !(len(o.flags) == 1 && o.has("plan")) {
			return o, usageError("choose --retire or --release for changes, or omit all removal options to preview")
		}
		return o, nil
	}
	if o.has("plan") || !flyName.MatchString(m.App) || o.get("confirm") != m.App || o.get("backup") == "" || o.get("backup") == "-" || o.get("identity") == "" {
		return o, usageError("removal requires --confirm EXACT_APP_NAME --backup FILE.age --identity KEY_FILE")
	}
	if o.has("retire") {
		if o.get("recipient") == "" || o.has("oauth-retired") || o.has("keep-volume") || o.has("offsite-sha256") {
			return o, usageError("--retire requires --recipient AGE_PUBLIC_KEY and a new backup path")
		}
	} else if o.has("recipient") || o.get("oauth-retired") != m.origin()+"/auth/callback" {
		return o, usageError("--release requires an explicit acknowledgment that the GitHub callback was removed: --oauth-retired " + m.origin() + "/auth/callback")
	} else if !recoverySHA.MatchString(o.get("offsite-sha256")) {
		return o, usageError("verify independent custody and supply --offsite-sha256 from the downloaded retirement archive")
	}
	return o, nil
}

func (c *cli) flyRemove(ctx context.Context, m *managedFly, args []string) error {
	o, err := flyRemovalOptions(m, args)
	if err != nil {
		return err
	}
	preview := !o.has("retire") && !o.has("release") && !o.has("discard-empty") && !o.has("discard-recovery")
	if m.Runtime != "managed-2" {
		const legacy = "This runtime lacks verified writer shutdown. Preserve its data and hostname. Use the original tools and follow the replacement steps in RECOVERY.md under Moving between runtime bases."
		if !preview {
			return errors.New(legacy)
		}
		c.out("Plan only. %s/%s in %s, Machine %s (%s), volume %s (%d GB).\n%s\n", m.Org, m.App, m.Region, m.Machine, m.State, m.Volume, m.SizeGB, legacy)
		return nil
	}
	if preview {
		c.out("Plan only. %s/%s in %s, Machine %s (%s), volume %s (%d GB).\n", m.Org, m.App, m.Region, m.Machine, m.State, m.Volume, m.SizeGB)
		c.out("1. Stop writers and other operators. --retire --confirm %s --backup NEW.age --recipient AGE_PUBLIC_KEY --identity KEY_FILE cordons the Machine, exports a fresh backup, stops it and checks recovery. Storage charges continue.\n", m.App)
		c.out("2. Back up the archive independently and remove the GitHub callback. Use --release --confirm %s --backup NEW.age --identity KEY_FILE --oauth-retired %s/auth/callback --offsite-sha256 DIGEST to delete the stopped Machine and volume. Add --keep-volume for a deliberate pause before deleting the volume.\n", m.App, m.origin())
		c.out("Only for an unused replacement with no users or content, --discard-empty --confirm %s --confirm-volume %s --oauth-retired %s/auth/callback deletes the Machine and volume without a backup.\n", m.App, m.Volume, m.origin())
		c.out("For a failed recovery, keep the target cordoned. See RECOVERY.md for --discard-recovery and its required source archive and local receipt.\n")
		c.out("Deletion requires GitHub retirement evidence. The CLI never releases the Fly hostname or deletes the Fly app, IPs, or secrets.\n")
		return nil
	}
	if c.configDir == "" {
		return errors.New("removal requires a persistent CLI settings directory")
	}
	op := flyRemoval{
		target: m, options: o, receipt: filepath.Join(c.configDir, "deployments", m.App+".retired."),
		refresh: m.refresh, healthy: m.healthy, run: m.run,
		callback: c.verifyGitHubRetired,
		drained:  func(ctx context.Context) error { return flyWritersDrained(ctx, m) },
		backup: func(ctx context.Context) error {
			// Closing the writer may follow a sign-in change. Recheck the
			// drained source before issuing a final retirement archive.
			if err := m.backupOwnerReady(ctx); err != nil {
				return err
			}
			return c.flyBackup(ctx, m, []string{"--out", o.get("backup"), "--recipient", o.get("recipient")})
		},
		verify: func(ctx context.Context) error { return c.verifyFlyBackup(ctx, m, o.get("backup"), o.get("identity")) },
	}
	if o.has("discard-empty") || o.has("discard-recovery") {
		c.note("Checking discard eligibility, callback retirement and exact storage. Keep other operators out until verification finishes.\n")
		stamps, err := reviewerRevision(ctx, m)
		if err != nil {
			return err
		}
		op.discardSecrets = recoveryCommitment(stamps)
		op.refresh = func(ctx context.Context) error {
			current, err := reviewerRevision(ctx, m)
			if err != nil || !maps.Equal(current, stamps) {
				return errors.New("target credentials changed during discard")
			}
			return m.refresh(ctx)
		}
		if o.has("discard-recovery") {
			return c.discardFailedRecovery(ctx, &op)
		}
		if err := op.discardEmpty(ctx, m.inspectDiscard); err != nil {
			c.note("Discard incomplete. Inspect Machine %s and volume %s. No backup was made. See GITHUB-RECOVERY.md for stopped discard retries.\n", m.Machine, m.Volume)
			return err
		}
		c.out("Removed unused Machine %s and volume %s without a backup. Fly app %s, hostname, IPs and secrets remain reserved.\n", m.Machine, m.Volume, m.App)
		return nil
	}
	if o.has("retire") {
		key, err := readFlyKey(o.get("identity"))
		if err != nil || key.Recipient().String() != o.get("recipient") {
			return usageError("use the private backup identity matching --recipient")
		}
		host, err := flyLocalDocker(ctx)
		if err != nil {
			return err
		}
		if runRecoveryDocker(ctx, host, nil, nil, "run", "--rm", "--network", "none", "--security-opt", "no-new-privileges", "--entrypoint", "pg_restore", flyRestoreImage, "--version") != nil {
			return errors.New("cannot run the pinned local recovery image. Check Docker and image availability before retiring the Hub")
		}
		receiptDir := filepath.Dir(op.receipt)
		if os.MkdirAll(receiptDir, 0700) != nil || !privateFlyDir(receiptDir) {
			return errors.New("retirement requires an owner-only deployment receipt directory")
		}
		for _, dir := range []string{filepath.Dir(o.get("backup")), receiptDir} {
			if err = probeFlyOutput(dir); err != nil {
				return err
			}
		}
		// Require a supported source with a known ledger before cordoning.
		op.healthy = func(ctx context.Context) error {
			if err := m.healthy(ctx); err != nil {
				return err
			}
			if e := m.checkDatabase(ctx, true); e != nil {
				return e
			}
			if err := m.backupOwnerReady(ctx); err != nil {
				return err
			}
			return m.checkFlyOrphans(ctx)
		}
		c.note("Taking %s offline for a final backup. Keep other operators and writers out until removal is complete.\n", m.App)
		if err = op.retire(ctx); err != nil {
			c.note("Retirement incomplete. No deletion requested. Inspect Machine %s. Restart its Hub services before restoring routing with fly machine uncordon %s -a %s.\n", m.Machine, m.Machine, m.App)
			return err
		}
		c.out("Retired %s with a verified backup. The stopped Machine, data and hostname remain. Disable the GitHub callback before --release.\n", m.App)
		return nil
	}
	// The original verification enforces a fresh archive. Release runs the
	// restore again only after matching the receipt and stopped instance, so
	// waiting for OAuth retirement need not bring the Hub back online.
	op.verify = func(ctx context.Context) error {
		return c.verifyRetiredFlyBackup(ctx, m, o.get("backup"), o.get("identity"))
	}
	c.note("You attest to callback retirement and off-device readback. Rechecking the stopped instance and backup before permanent deletion.\n")
	if err = op.release(ctx); err != nil {
		return err
	}
	if o.has("keep-volume") {
		c.out("Machine %s removed. Volume %s intentionally retained and billable. Inspect with remove --resume --backup FILE.age and the same explicit target. Resume expires 20 minutes after the initial release request.\n", m.Machine, m.Volume)
		return nil
	}
	c.out("Removed Machine %s and volume %s. Fly app %s, hostname, IPs and secrets remain. Review fly secrets list -a %s and fly ips list -a %s. Verify callback retirement and check for attached resources before deleting the app manually.\n", m.Machine, m.Volume, m.App, m.App, m.App)
	return nil
}

func flyArchiveHash(path string) (string, error) {
	fail := errors.New("expected a readable regular encrypted backup file")
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
		return "", fail
	}
	f, err := os.Open(path)
	if err != nil {
		return "", fail
	}
	defer f.Close()
	actual, err := f.Stat()
	if err != nil || !os.SameFile(info, actual) {
		return "", fail
	}
	hash := sha256.New()
	if n, err := io.Copy(hash, f); err != nil || n != info.Size() {
		return "", fail
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

func (op *flyRemoval) proof(ctx context.Context, archive string) (flyRetirement, error) {
	if err := op.refresh(ctx); err != nil {
		return flyRetirement{}, err
	}
	m := op.target
	if !m.Cordoned || m.State != "stopped" || m.InstanceID == "" || m.UpdatedAt == "" || m.Machine == "" || m.Volume == "" || m.Digest == "" {
		return flyRetirement{}, errors.New("expected the exact cordoned, stopped deployment. Run --retire first")
	}
	return flyRetirement{m.App, m.Org, m.Machine, m.Volume, m.InstanceID, m.UpdatedAt, m.Digest, archive}, nil
}

func (op *flyRemoval) recheck(ctx context.Context, p flyRetirement) error {
	if err := op.verify(ctx); err != nil {
		return err
	}
	hash, err := flyArchiveHash(op.options.get("backup"))
	if err != nil {
		return err
	}
	current, err := op.proof(ctx, hash)
	if err != nil {
		return err
	}
	if current != p {
		return errors.New("the deployment or backup changed during verification. Retire again with a fresh backup")
	}
	return nil
}

// The stop command can finish before the inventory views converge. Never
// retry drift or power transitions other than the one just requested.
func (op *flyRemoval) waitStopped(ctx context.Context, pin managedFly) error {
	for i := 0; i < 10; i++ {
		if err := op.refresh(ctx); err != nil && !errors.Is(err, errFlyStopping) {
			return err
		}
		m := *op.target
		pin.State, pin.UpdatedAt, pin.Cordoned = m.State, m.UpdatedAt, true
		if m != pin || m.UpdatedAt == "" {
			return errors.New("identity or route changed during stop")
		}
		switch m.State {
		case "stopped":
			return nil
		case "started", "stopping":
		default:
			return errors.New("unexpected power transition")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Second):
		}
	}
	return errors.New("stop not confirmed. Inspect the exact Machine before retrying")
}

func (op *flyRemoval) retire(ctx context.Context) error {
	path := op.options.get("backup")
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		return errors.New("select a new backup file for retirement")
	}
	if info, err := os.Stat(filepath.Dir(path)); err != nil || !info.IsDir() {
		return errors.New("select an existing backup directory")
	}
	if err := op.healthy(ctx); err != nil {
		return err
	}
	m := op.target
	if m.State != "started" || m.Cordoned || m.InstanceID == "" {
		return errors.New("retirement requires a running, routable Hub")
	}
	pin := *m
	instance := pin.InstanceID
	if _, err := op.run(ctx, nil, "machine", "cordon", m.Machine); err != nil {
		return err
	}
	// Wait for the proxy to drain. The export takes database SHARE locks and
	// waits for existing writes. Only a single managed Machine may be present.
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(5 * time.Second):
	}
	route := func(want bool) error {
		if err := op.refresh(ctx); err != nil {
			return err
		}
		current := *m
		current.Cordoned, current.UpdatedAt = pin.Cordoned, pin.UpdatedAt
		if current != pin {
			return errors.New("target changed during retirement")
		}
		if m.Cordoned != want {
			return errRecoveryRoutePending
		}
		return nil
	}
	// Only the first observation after a successful cordon may lag.
	// Losing the cordon during backup must fail immediately.
	if err := waitRecoveryRoute(ctx, true, route); err != nil {
		return err
	}
	if err := op.drained(ctx); err != nil {
		return err
	}
	if err := op.backup(ctx); err != nil {
		return err
	}
	if err := route(true); err != nil {
		return err
	}
	if err := op.drained(ctx); err != nil {
		return err
	}
	if _, err := op.run(ctx, nil, "machine", "stop", m.Machine, "--signal", "SIGTERM", "--timeout", "45", "--wait-timeout", "55s"); err != nil {
		return err
	}
	if err := op.waitStopped(ctx, pin); err != nil {
		return err
	}
	hash, err := flyArchiveHash(path)
	if err != nil {
		return err
	}
	p, err := op.proof(ctx, hash)
	if err != nil {
		return err
	}
	if p.Instance != instance {
		return errors.New("instance changed while stopping the deployment")
	}
	if err := op.recheck(ctx, p); err != nil {
		return err
	}
	b, err := json.Marshal(p)
	if err != nil {
		return err
	}
	return flyNewFile(op.receipt+hash+".json", func(w io.Writer) error {
		_, err := w.Write(b)
		return err
	})
}

func (op *flyRemoval) release(ctx context.Context) error {
	hash, err := flyArchiveHash(op.options.get("backup"))
	if err != nil {
		return err
	}
	if op.options.get("offsite-sha256") != hash {
		return errors.New("independent backup digest mismatch; no deletion requested")
	}
	var prior flyRetirement
	path := op.receipt + hash + ".json"
	if readPrivateReceipt(path, &prior) != nil {
		return errors.New("missing matching retirement receipt. Run --retire with this CLI settings directory first")
	}
	current, err := op.proof(ctx, hash)
	if err != nil {
		return err
	}
	if prior != current {
		return errors.New("retired instance or backup no longer matches. No deletion requested")
	}
	if err := op.recheck(ctx, current); err != nil {
		return err
	}
	if err := op.callback(ctx, op.target.origin()); err != nil {
		return err
	}
	witness, err := op.prepareDetach(ctx, current)
	if err != nil {
		return err
	}
	// Never force a running Machine down. If it restarted after our final
	// inventory, Fly must refuse the request rather than killing the new writer.
	if _, err := op.run(ctx, nil, "machine", "destroy", current.Machine); err != nil {
		return fmt.Errorf("could not confirm Machine removal. Inspect status. If detached, use remove --resume --backup FILE.age within 20 minutes: %w", err)
	}
	if latest, err := flyArchiveHash(op.options.get("backup")); err != nil || latest != hash {
		return errors.New("Machine removal requested. Backup changed, so volume deletion was withheld")
	}
	if err := op.waitDetached(ctx, current, false); err != nil {
		return fmt.Errorf("Machine removal requested. Volume deletion withheld. Inspect %s with remove --resume --backup FILE.age within 20 minutes: %w", current.Volume, err)
	}
	if op.options.has("keep-volume") {
		return nil
	}
	return op.destroyDetached(ctx, witness)
}

func (op *flyRemoval) destroyDetached(ctx context.Context, witness detachReceipt) error {
	current := witness.Proof
	if err := op.callback(ctx, op.target.origin()); err != nil {
		return fmt.Errorf("Machine removed. Volume retained: %w", err)
	}
	if err := op.confirmDetached(ctx, witness); err != nil {
		return fmt.Errorf("Machine removed. Volume deletion withheld. Inspect with remove --resume --backup FILE.age: %w", err)
	}
	if _, err := op.run(ctx, nil, "volumes", "destroy", current.Volume, "--yes"); err != nil {
		return fmt.Errorf("Machine removed. Could not confirm volume removal. Inspect %s with remove --resume --backup FILE.age before retrying within 20 minutes: %w", current.Volume, err)
	}
	if err := op.waitDetached(ctx, current, true); err != nil {
		return fmt.Errorf("volume removal requested. Verify the final inventory for %s: %w", current.App, err)
	}
	return nil
}

// Once the Machine is gone the ordinary one-Machine validation must fail.
// Require positive evidence for both ownership and the detached volume.
// Poll provider state only. Neither destructive request is retried.
func (op *flyRemoval) waitDetached(ctx context.Context, p flyRetirement, deleted bool) error {
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	read := func(v any, args ...string) error {
		b, err := op.run(ctx, nil, append(args, "--json")...)
		if err != nil {
			return err
		}
		if json.Unmarshal(b, v) != nil {
			return errors.New("unreadable removal inventory")
		}
		return nil
	}
	for attempt := 0; attempt < 12; attempt++ {
		var info flyAppRecord
		var machines []flyMachineRecord
		var volumes []flyVolumeRecord
		if err := read(&info, "status"); err != nil {
			return err
		}
		if info.Name != p.App || info.Network != p.App || info.Hostname != p.App+".fly.dev" || info.Organization.Slug != p.Org {
			return errors.New("Fly app ownership or network changed")
		}
		if err := read(&machines, "machines", "list"); err != nil {
			return err
		}
		if machines == nil || len(machines) > 1 || (len(machines) == 1 && (deleted || machines[0].ID != p.Machine || machines[0].InstanceID != p.Instance || (machines[0].State != "destroying" && machines[0].State != "stopped"))) {
			return errors.New("unexpected Machine inventory")
		}
		if err := read(&volumes, "volumes", "list"); err != nil {
			return err
		}
		if volumes == nil || len(volumes) > 1 || (!deleted && len(volumes) != 1) {
			return errors.New("unexpected volume inventory")
		}
		if len(volumes) == 0 && deleted {
			return nil
		}
		v := volumes[0]
		if v.ID != p.Volume || v.Name != "hubdata" || v.Region != op.target.Region || v.Size != op.target.SizeGB || !v.Encrypted ||
			(v.Attached != "" && v.Attached != p.Machine) || (!deleted && v.State != "created") {
			return errors.New("unexpected data volume or attachment")
		}
		if !deleted && len(machines) == 0 && v.Attached == "" {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Second):
		}
	}
	return errors.New("Fly did not confirm inventory transition within the wait limit")
}
