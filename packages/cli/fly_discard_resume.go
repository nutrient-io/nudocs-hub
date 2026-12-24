package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"time"
)

var errDiscardDrift = errors.New("cannot prove unchanged discard state. Preserve the volume and review GITHUB-RECOVERY.md")

// This receipt is created only after the drained data checks and a confirmed
// stop. The detach record is independent and precedes Machine destruction.
type stoppedDiscard struct {
	Target                   managedFly
	Volume                   detachVolume
	Secrets, Source, Archive string
	Requested                time.Time
}

func (op *flyRemoval) discardPath() string { return op.receipt + op.target.Volume + ".discard.json" }

func (op *flyRemoval) validDiscard(r stoppedDiscard) bool {
	var disk stoppedDiscard
	if readPrivateReceipt(op.discardPath(), &disk) != nil || disk != r || !(detachReceipt{Requested: r.Requested}).fresh() ||
		r.Target.State != "stopped" || !r.Target.Cordoned || r.Target.InstanceID == "" || r.Target.UpdatedAt == "" ||
		r.Target.App != op.target.App || r.Target.Org != op.target.Org || r.Volume.ID != op.target.Volume || r.Volume.Attached != r.Target.Machine ||
		r.Secrets != op.discardSecrets || !recoverySHA.MatchString(r.Secrets) || r.Source != op.options.get("source-app") || r.Archive != op.options.get("sha256") {
		return false
	}
	if r.Archive != "" {
		hash, e := flyArchiveHash(op.options.get("backup"))
		return e == nil && hash == r.Archive
	}
	return r.Source == ""
}
func (op *flyRemoval) detachArmed(r stoppedDiscard) bool {
	var hash string
	return readPrivateReceipt(op.discardPath()+".detach", &hash) == nil && hash == recoveryCommitment(r)
}
func (op *flyRemoval) armDetach(r stoppedDiscard) error {
	path := op.discardPath() + ".detach"
	if err := flyNewFile(path, func(w io.Writer) error { return json.NewEncoder(w).Encode(recoveryCommitment(r)) }); err != nil {
		return err
	}
	if !op.detachArmed(r) || !op.validDiscard(r) {
		return errDiscardDrift
	}
	return nil
}
func (op *flyRemoval) recordDiscard(ctx context.Context, v detachVolume) error {
	pin := *op.target
	pin.Dir = ""
	r := stoppedDiscard{pin, v, op.discardSecrets, op.options.get("source-app"), op.options.get("sha256"), time.Now().UTC()}
	if op.receipt == "" || !privateFlyDir(filepath.Dir(op.receipt)) {
		return errDiscardDrift
	}
	if err := flyNewFile(op.discardPath(), func(w io.Writer) error { return json.NewEncoder(w).Encode(r) }); err != nil {
		return err
	}
	if !op.validDiscard(r) {
		return errDiscardDrift
	}
	return op.finishDiscard(ctx, r, false)
}

func (c *cli) resumeDiscard(ctx context.Context, m *managedFly, args []string) error {
	if uniqueLifecycleFlags(args) != nil || !slices.Contains(args, "--resume-discard") || !slices.Contains(args, "--unchanged-since-stop") || c.configDir == "" {
		return usageError("inspect the exact stopped target first. See GITHUB-RECOVERY.md for --resume-discard --unchanged-since-stop")
	}
	rest := slices.DeleteFunc(slices.Clone(args), func(a string) bool { return a == "--resume-discard" || a == "--unchanged-since-stop" })
	parsed, e := parse(rest, "discard-empty! discard-recovery! confirm confirm-volume oauth-retired backup identity source-app sha256")
	if e != nil || !flyVolumePattern.MatchString(parsed.get("confirm-volume")) {
		return errDiscardDrift
	}
	if m.Volume != "" && m.Volume != parsed.get("confirm-volume") {
		return errDiscardDrift
	}
	m.Volume = parsed.get("confirm-volume")
	o, e := flyRemovalOptions(m, rest)
	if e != nil || !o.has("discard-empty") && !o.has("discard-recovery") {
		return errDiscardDrift
	}
	op := flyRemoval{target: m, options: o, receipt: filepath.Join(c.configDir, "deployments", m.App+".retired."), run: m.run, callback: c.verifyGitHubRetired}
	var r stoppedDiscard
	if readPrivateReceipt(op.discardPath(), &r) != nil || r.Target.App != m.App || r.Target.Org != m.Org || r.Target.Volume != m.Volume ||
		!flyMachinePattern.MatchString(r.Target.Machine) || r.Target.Runtime != "managed-2" || r.Target.Revision != managedBase || !flyDigestPattern.MatchString(r.Target.Digest) {
		return errDiscardDrift
	}
	if (m.Machine != "" && r.Target.Machine != m.Machine) || (m.Region != "" && r.Target.Region != m.Region) {
		return errDiscardDrift
	}
	dir := m.Dir
	*m = r.Target
	m.Dir = dir
	op.discardSecrets = r.Secrets
	if !op.validDiscard(r) {
		return errDiscardDrift
	}
	if o.has("discard-recovery") {
		var intent recoveryIntent
		if readPrivateReceipt(c.recoveryPath(m), &intent) != nil || intent.Secrets != r.Secrets || intent.Origin != m.origin() || intent.SHA256 != r.Archive || intent.Source != r.Source || intent.Target.Volume != m.Volume || intent.Target.Machine != m.Machine {
			return errDiscardDrift
		}
		key, e := readFlyKey(o.get("identity"))
		if e != nil {
			return e
		}
		file, e := copyRecoveryArchive(m, o)
		if e != nil {
			return e
		}
		defer os.Remove(file)
		f, e := os.Open(file)
		if e != nil {
			return e
		}
		defer f.Close()
		a, e := flyCheckArchive(f, key, nil, false)
		if e != nil || recoverySource(m, r.Source, a) != nil {
			return errDiscardDrift
		}
	}
	op.refresh = func(ctx context.Context) error {
		stamps, e := reviewerRevision(ctx, m)
		if e != nil || recoveryCommitment(stamps) != r.Secrets {
			return errDiscardDrift
		}
		return m.refresh(ctx)
	}
	detached := false
	if v, e := op.inventory(ctx, false); e != nil || v != r.Volume {
		want := r.Volume
		want.Attached = ""
		if v, e := op.inventory(ctx, true); e != nil || v != want || !op.detachArmed(r) {
			return errDiscardDrift
		}
		detached = true
	}
	if e := op.finishDiscard(ctx, r, detached); e != nil {
		return e
	}
	c.out("Discard completed for %s. The app, hostname, IPs and secrets remain reserved.\n", m.App)
	return nil
}
