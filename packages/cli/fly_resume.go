package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"strings"
	"time"
)

// An offline archive proves what was exported. It cannot establish what
// happened to the provider volume after the Machine was detached. Keep an
// independent, pre-destruction witness for precisely that volume.
type detachReceipt struct {
	Proof                                 flyRetirement
	Region, Zone, Created, HostDedication string
	SizeGB, Retention                     int
	Scheduled                             bool
	Requested                             time.Time
}

// parse() keeps only the last occurrence of a switch. Reject repeated
// confirmations before normalization.
func uniqueLifecycleFlags(args []string) error {
	seen := make(map[string]bool)
	for _, a := range args {
		if !strings.HasPrefix(a, "--") {
			continue
		}
		k, _, _ := strings.Cut(a, "=")
		if seen[k] {
			return usageError("repeated lifecycle option")
		}
		seen[k] = true
	}
	return nil
}

type detachVolume struct {
	flyVolumeRecord
	Zone           string `json:"zone"`
	Created        string `json:"created_at"`
	Allocation     string `json:"attached_alloc_id"`
	HostStatus     string `json:"host_status"`
	HostDedication string `json:"host_dedication_id"`
}

// A missing attachment field is not evidence of detachment. Explicit null
// is Fly's normal representation when a volume has no assigned Machine.
func (v *detachVolume) UnmarshalJSON(b []byte) error {
	type result detachVolume
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(b, &fields); err != nil {
		return err
	}
	for _, required := range []string{"attached_machine_id", "attached_alloc_id", "zone", "host_dedication_id", "host_status", "created_at", "auto_backup_enabled", "snapshot_retention"} {
		if _, ok := fields[required]; !ok {
			return errors.New("incomplete volume evidence")
		}
	}
	return json.Unmarshal(b, (*result)(v))
}

func readPrivateReceipt(path string, v any) error {
	if privateFlyJSON(filepath.Dir(path), filepath.Base(path), v, true) != nil {
		return errors.New("missing or invalid private operation receipt")
	}
	return nil
}

func (op *flyRemoval) inventory(ctx context.Context, detached bool) (detachVolume, error) {
	return op.inventoryAt(ctx, detached, "stopped", true)
}

func (op *flyRemoval) inventoryAt(ctx context.Context, detached bool, state string, cordoned bool) (detachVolume, error) {
	var info flyAppRecord
	var machines []flyMachineRecord
	var volumes []detachVolume
	bad := errors.New("ownership, Machine or volume inventory changed; deletion withheld")
	read := func(v any, args ...string) bool {
		b, e := op.run(ctx, nil, append(args, "--json")...)
		return e == nil && json.Unmarshal(b, v) == nil
	}
	m := op.target
	if !read(&info, "status") || info.Name != m.App || info.Hostname != m.App+".fly.dev" || info.Organization.Slug != m.Org || info.Network != m.App ||
		!read(&machines, "machines", "list") || machines == nil || !read(&volumes, "volumes", "list") || len(volumes) != 1 {
		return detachVolume{}, bad
	}
	v := volumes[0]
	_, timeErr := time.Parse(time.RFC3339Nano, v.Created)
	if timeErr != nil || v.Zone == "" || v.HostStatus != "ok" || v.Allocation != "" || v.ID != m.Volume || v.Region != m.Region || v.Name != "hubdata" || !v.Encrypted || v.Size != m.SizeGB || v.State != "created" {
		return detachVolume{}, bad
	}
	if detached {
		if len(machines) != 0 || v.Attached != "" || v.Allocation != "" {
			return detachVolume{}, bad
		}
	} else if len(machines) != 1 || machines[0].ID != m.Machine || machines[0].InstanceID != m.InstanceID || machines[0].UpdatedAt != m.UpdatedAt || machines[0].State != state || machines[0].Cordoned == nil || *machines[0].Cordoned != cordoned || v.Attached != m.Machine {
		return detachVolume{}, bad
	}
	return v, nil
}

// A fresh Fly snapshot is a delta. Its digest cannot identify a volume's
// contents. Keep the resume window short and require operator confirmation
// that nobody mounted or changed the data since the original stopped backup.
const detachWindow = 20 * time.Minute

func (w detachReceipt) fresh() bool {
	age := time.Since(w.Requested)
	return !w.Requested.IsZero() && age >= 0 && age < detachWindow
}

func (op *flyRemoval) prepareDetach(ctx context.Context, p flyRetirement) (detachReceipt, error) {
	var zero detachReceipt
	v, e := op.inventory(ctx, false)
	if e != nil {
		return zero, e
	}
	w := detachReceipt{Proof: p, Region: v.Region, Zone: v.Zone, Created: v.Created, HostDedication: v.HostDedication, SizeGB: v.Size, Scheduled: v.Scheduled, Retention: v.Retention, Requested: time.Now().UTC()}
	path := op.receipt + p.Archive + ".detach.json"
	e = flyNewFile(path, func(f io.Writer) error { return json.NewEncoder(f).Encode(w) })
	if e != nil {
		var saved detachReceipt
		if readPrivateReceipt(path, &saved) != nil {
			return zero, e
		}
		w.Requested = saved.Requested
		if w != saved {
			return zero, errors.New("previous volume witness changed; deletion withheld")
		}
	}
	cur, e := op.proof(ctx, p.Archive)
	if e != nil || cur != p {
		return zero, errors.New("stopped instance changed before detach")
	}
	if e = op.checkJournal(w); e != nil {
		return zero, e
	}
	if !w.fresh() {
		return zero, errors.New("stale removal request; retire again with a fresh archive")
	}
	return w, nil
}

func (op *flyRemoval) checkJournal(w detachReceipt) error {
	var r flyRetirement
	var saved detachReceipt
	hash, e := flyArchiveHash(op.options.get("backup"))
	if e != nil || hash != w.Proof.Archive || readPrivateReceipt(op.receipt+hash+".json", &r) != nil || r != w.Proof ||
		readPrivateReceipt(op.receipt+hash+".detach.json", &saved) != nil || saved != w {
		return errors.New("archive or retirement records changed")
	}
	return nil
}
func (op *flyRemoval) checkDetached(ctx context.Context, w detachReceipt) error {
	if e := op.checkJournal(w); e != nil {
		return e
	}
	v, e := op.inventory(ctx, true)
	if e != nil {
		return e
	}
	if v.Zone != w.Zone || v.Created != w.Created || v.HostDedication != w.HostDedication || v.Scheduled != w.Scheduled || v.Retention != w.Retention {
		return errors.New("detached volume identity changed")
	}
	return nil
}
func (op *flyRemoval) confirmDetached(ctx context.Context, w detachReceipt) error {
	if e := op.checkDetached(ctx, w); e != nil {
		return e
	}
	if e := op.checkJournal(w); e != nil {
		return e
	}
	if !w.fresh() {
		return errors.New("20-minute resume window expired; volume retained for manual recovery")
	}
	return nil
}

func (c *cli) flyResumeRemoval(ctx context.Context, m *managedFly, args []string) error {
	return c.resumeDetached(ctx, m, args, m.run, c.verifyRetiredFlyBackup, c.verifyGitHubRetired)
}

func (c *cli) resumeDetached(ctx context.Context, m *managedFly, args []string, run func(context.Context, []byte, ...string) ([]byte, error), verify func(context.Context, *managedFly, string, string) error, callback func(context.Context, string) error) error {
	if e := uniqueLifecycleFlags(args); e != nil {
		return e
	}
	o, e := parse(args, "resume! plan! backup* identity* confirm* confirm-volume* oauth-retired* offsite-sha256* unchanged-since-detach!")
	if e != nil || !o.has("resume") || len(o.args) != 0 || o.get("backup") == "" || c.configDir == "" {
		return usageError("use remove --resume --backup FILE.age with the original CLI profile")
	}
	for _, v := range o.flags {
		if len(v) != 1 {
			return usageError("duplicate removal flag")
		}
	}
	apply := o.has("confirm")
	if !apply && len(o.flags) > 2 && !(len(o.flags) == 3 && o.has("plan")) {
		return usageError("preview with --resume --backup FILE.age only")
	}
	hash, e := flyArchiveHash(o.get("backup"))
	if e != nil {
		return e
	}
	op := flyRemoval{target: m, options: o, receipt: filepath.Join(c.configDir, "deployments", m.App+".retired."), run: run, callback: callback}
	var w detachReceipt
	if e = readPrivateReceipt(op.receipt+hash+".detach.json", &w); e != nil {
		return e
	}
	p := w.Proof
	if p.App != m.App || p.Org != m.Org || p.Archive != hash || !flyMachinePattern.MatchString(p.Machine) || !flyVolumePattern.MatchString(p.Volume) ||
		p.Instance == "" || p.UpdatedAt == "" || !flyDigestPattern.MatchString(p.Digest) || w.Zone == "" || w.Created == "" || w.Requested.IsZero() ||
		w.SizeGB < 1 || !flyRegion.MatchString(w.Region) || (m.Volume != "" && p.Volume != m.Volume) || (m.Machine != "" && p.Machine != m.Machine) || (m.Region != "" && m.Region != w.Region) {
		return errors.New("wrong application or deployment for this retirement")
	}
	if apply && (!o.has("unchanged-since-detach") || o.has("plan") || o.get("confirm") != p.App || o.get("confirm-volume") != p.Volume || o.get("identity") == "" ||
		o.get("oauth-retired") != m.origin()+"/auth/callback" || o.get("offsite-sha256") != hash) {
		return usageError("resume requires --unchanged-since-detach --confirm APP --confirm-volume VOLUME_ID --identity KEY --oauth-retired EXACT_CALLBACK --offsite-sha256 DIGEST")
	}
	// Use retired identity solely for verifying its archive; live inventory
	// must independently show no Machines and one detached volume.
	m.Machine, m.Volume, m.Region, m.SizeGB, m.Cordoned, m.State, m.Digest = p.Machine, p.Volume, w.Region, w.SizeGB, true, "stopped", p.Digest
	if e = op.checkDetached(ctx, w); e != nil {
		return e
	}
	if !w.fresh() {
		return errors.New("20-minute resume window expired; volume retained for manual recovery")
	}
	if !apply {
		c.out("Plan only. %s/%s has no Machines. Volume %s remains. Window expires %s. Fly cannot prove intervening mount history. Verify no mounts or writes, independent backup and callback retirement before --unchanged-since-detach --confirm %s --confirm-volume %s --identity KEY --offsite-sha256 DIGEST --oauth-retired %s/auth/callback.\n", p.Org, p.App, p.Volume, w.Requested.Add(detachWindow).Format(time.RFC3339), p.App, p.Volume, m.origin())
		return nil
	}
	c.note("You attest to no intervening mounts or writes, off-device readback and GitHub callback retirement. Verifying the archive and detached volume again.\n")
	if e = verify(ctx, m, o.get("backup"), o.get("identity")); e != nil {
		return e
	}
	if e = op.destroyDetached(ctx, w); e != nil {
		return fmt.Errorf("resume: %w", e)
	}
	c.out("Removed detached volume %s. The Fly application, hostname, IPs and secrets remain reserved.\n", p.Volume)
	return nil
}
