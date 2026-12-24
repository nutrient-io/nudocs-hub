package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

var errFlyPartial = errors.New("cannot confirm this never-deployed Fly reservation and its exact resources. Keep the app reserved and review the private setup receipt and Fly inventory with the coordinator")

// Only confirmed writes advance this local receipt. A provider timeout or
// crash between a write and its checkpoint must never turn an unknown app,
// secret set, IP or volume into an accepted resource on retry.
type flySetupPin struct {
	App, Org, Region, Access, ID        string
	Owner                               int64
	GitHub                              githubRegistration
	Marker, Secrets, IPv4, IPv6, Volume string
	PendingIP, Launch                   string
	IPAcknowledged                      bool
}

type flySetup struct {
	flySetupPin
	plan           flyPlan
	target         managedFly
	config, path   string
	confirmRemoval bool
	confirmPrivate string
}

func (s *flySetup) save(create bool) error {
	if create {
		if flyNewFile(s.path, func(w io.Writer) error { return json.NewEncoder(w).Encode(s.flySetupPin) }) != nil {
			return errFlyPartial
		}
	} else {
		tmp, err := os.CreateTemp(filepath.Dir(s.path), ".setup-")
		if err != nil {
			return errFlyPartial
		}
		defer os.Remove(tmp.Name())
		defer tmp.Close()
		if json.NewEncoder(tmp).Encode(s.flySetupPin) != nil || tmp.Sync() != nil || tmp.Close() != nil || os.Rename(tmp.Name(), s.path) != nil {
			return errFlyPartial
		}
	}
	return s.checkPin()
}

func (s *flySetup) checkPin() error {
	var saved flySetupPin
	if readPrivateReceipt(s.path, &saved) != nil || saved != s.flySetupPin {
		return errFlyPartial
	}
	return nil
}

func (p flyPlan) reserve(ctx context.Context, dir, config string, owner int64, resume bool) (*flySetup, error) {
	s := &flySetup{
		plan: p, target: managedFly{App: p.app, Org: p.org, Dir: dir},
		config: config, path: filepath.Join(config, "deployments", p.app+".setup.json"),
	}
	if resume {
		if err := validateGitHubResume(config, p.origin(), "", "awaiting-github", owner); err != nil {
			return nil, err
		}
		if readPrivateReceipt(s.path, &s.flySetupPin) != nil {
			return nil, errFlyPartial
		}
	} else {
		if err := reserveGitHub(config, p.origin(), "", owner); err != nil {
			return nil, err
		}
		s.flySetupPin = flySetupPin{App: p.app, Org: p.org, Region: p.region, Owner: owner, Access: p.accessDigest()}
		// An intent has no provider ID and cannot authorize a resume.
		if err := s.save(true); err != nil {
			return nil, err
		}
		var raw bytes.Buffer
		create, err := flyctlOutput(ctx, dir, &raw)
		if err != nil {
			return nil, err
		}
		var app struct{ ID, Name string }
		if err = create("", "apps", "create", p.app, "--org", p.org, "--network", p.app, "--json"); err != nil ||
			json.Unmarshal(raw.Bytes(), &app) != nil || app.Name != p.app || app.ID == "" {
			return nil, fmt.Errorf("Fly app creation unconfirmed for %s. Check the organization and app name, keep both receipts and do not resume: %w", p.app, errFlyPartial)
		}
		s.ID = app.ID
		if err = s.save(false); err != nil {
			return nil, err
		}
		// GraphQL may return the reusable app name as ID. Bind that
		// reservation to a random, non-credential marker before consent.
		// Only its provider digest is retained. Never repair it on resume.
		if s.ID == p.app {
			if err = s.check(ctx); err != nil {
				return nil, err
			}
			if err = create("NHUB_SETUP_PIN="+randomFlyHex(32)+"\n", "secrets", "import", "--stage", "-a", p.app); err != nil {
				return nil, err
			}
			marker, hash, err := s.staged(ctx)
			if err != nil || marker == "" || hash != "" {
				return nil, errFlyPartial
			}
			s.Marker = marker
			if err = s.save(false); err != nil {
				return nil, err
			}
		}
	}
	if s.App != p.app || s.ID == "" || (s.ID == p.app) != (s.Marker != "") || s.Org != p.org || s.Region != p.region || s.Owner != owner ||
		s.Access != p.accessDigest() || !s.resumable() || s.Secrets == "" && (s.GitHub != (githubRegistration{}) || s.IPv4 != "") ||
		s.IPv4 == "" && s.IPv6 != "" || s.IPv6 == "" && s.Volume != "" {
		return nil, errFlyPartial
	}
	if err := s.check(ctx); err != nil {
		return nil, err
	}
	return s, nil
}

func (p flyPlan) accessDigest() string {
	return vcSHA([]byte(p.admin + "\n" + strings.Join(p.accounts, ",")))
}

func (s *flySetup) staged(ctx context.Context) (string, string, error) {
	type revision struct{ Name, Digest, Status string }
	var rows []revision
	if s.target.read(ctx, &rows, "secrets", "list") != nil || rows == nil {
		return "", "", errFlyPartial
	}
	var marker string
	for i, r := range rows {
		if r.Name == "NHUB_SETUP_PIN" {
			if !strings.EqualFold(r.Status, "staged") || r.Digest == "" {
				return "", "", errFlyPartial
			}
			marker = vcSHA([]byte(r.Digest))
			rows = slices.Delete(rows, i, i+1)
			break
		}
	}
	if len(rows) == 0 {
		return marker, "", nil
	}
	names := []string{"ADMIN_EMAILS", "ALLOWED_EMAIL_DOMAINS", "GITHUB_ALLOWED_EMAILS", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "PG_APP", "PG_BOOT", "SESSION_SECRET"}
	if len(rows) != len(names) {
		return "", "", errFlyPartial
	}
	slices.SortFunc(rows, func(a, b revision) int { return strings.Compare(a.Name, b.Name) })
	for i, r := range rows {
		if r.Name != names[i] || r.Digest == "" || !strings.EqualFold(r.Status, "staged") {
			return "", "", errFlyPartial
		}
	}
	raw, _ := json.Marshal(rows)
	return marker, vcSHA(raw), nil
}

func (s *flySetup) addresses(ctx context.Context) (string, string, error) {
	var ips []struct{ Address, Type string }
	if s.target.read(ctx, &ips, "ips", "list") != nil || ips == nil {
		return "", "", errFlyPartial
	}
	var v4, v6 string
	for _, row := range ips {
		ip, err := netip.ParseAddr(row.Address)
		switch {
		case err == nil && ip.Is4() && row.Type == "shared_v4" && v4 == "":
			v4 = row.Address
		case err == nil && ip.Is6() && !ip.Is4In6() && row.Type == "v6" && v6 == "":
			v6 = row.Address
		default:
			return "", "", errFlyPartial
		}
	}
	return v4, v6, nil
}

func (s *flySetup) resumable() bool {
	if s.PendingIP != "" {
		return s.IPAcknowledged && s.Secrets != "" && s.Launch == "" && s.Volume == "" && s.IPv6 == "" &&
			(s.PendingIP == "v4" && s.IPv4 == "" || s.PendingIP == "v6" && s.IPv4 != "")
	}
	return !s.IPAcknowledged && (s.Volume == "" && s.Launch == "" ||
		flyVolumePattern.MatchString(s.Volume) && s.Launch == "never")
}

// A successful allocation can precede visibility in the list. Only an
// acknowledged request permits its one expected address to appear. A lost
// response must not authorize either another allocation or adoption.
func (s *flySetup) expectedIPs(a, b string) bool {
	return (a == s.IPv4 || s.IPAcknowledged && s.PendingIP == "v4" && s.IPv4 == "") &&
		(b == s.IPv6 || s.IPAcknowledged && s.PendingIP == "v6" && s.IPv6 == "")
}

func (s *flySetup) allocate(ctx context.Context, run flyOp, family string) error {
	if s.PendingIP == "" {
		s.PendingIP = family
		if err := s.save(false); err != nil {
			return err
		}
		args := []string{"ips", "allocate-" + family}
		if family == "v4" {
			args = append(args, "--shared")
		}
		if err := run("", append(args, "-a", s.App)...); err != nil {
			return fmt.Errorf("IP allocation unconfirmed. Do not retry. Check the Fly inventory with the coordinator: %w", err)
		}
		s.IPAcknowledged = true
		if err := s.save(false); err != nil {
			return err
		}
	}
	if s.PendingIP != family || !s.IPAcknowledged {
		return errFlyPartial
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	for attempt := 0; attempt < 8; attempt++ {
		a, b, err := s.addresses(ctx)
		if err != nil || !s.expectedIPs(a, b) {
			return errFlyPartial
		}
		if family == "v4" && a != "" || family == "v6" && b != "" {
			s.IPv4, s.IPv6 = a, b
			s.PendingIP, s.IPAcknowledged = "", false
			return s.save(false)
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Second):
		}
	}
	return errors.New("Fly acknowledged the allocation but its address is not visible yet. Wait for inventory to settle and resume with the same setup receipt")
}

var errSetupVolumeVisible = errors.New("setup volume still visible")

func (s *flySetup) check(ctx context.Context) error {
	var info struct {
		flyAppRecord
		ID, Status string
		Deployed   *bool
		Machines   []json.RawMessage
	}
	var machines []json.RawMessage
	// fly-go emits null for both unused attachment fields. Require that
	// evidence explicitly, including legacy allocations, before deletion.
	var volumes []struct {
		flyVolumeRecord
		Machine    json.RawMessage `json:"attached_machine_id"`
		Allocation json.RawMessage `json:"attached_alloc_id"`
	}
	m := &s.target
	if s.checkPin() != nil || m.read(ctx, &info, "status") != nil || info.ID != s.ID || info.Name != s.App || info.Hostname != s.App+".fly.dev" ||
		info.Organization.Slug != s.Org || info.Network != s.App || info.Status != "pending" || info.Deployed == nil || *info.Deployed ||
		info.Machines == nil || len(info.Machines) != 0 || m.read(ctx, &machines, "machines", "list") != nil || len(machines) != 0 ||
		m.read(ctx, &volumes, "volumes", "list") != nil || len(volumes) > 1 || !s.confirmRemoval && (len(volumes) == 0) != (s.Volume == "") {
		return errFlyPartial
	}
	if len(volumes) == 1 {
		v := volumes[0]
		if !flyVolumePattern.MatchString(s.Volume) || v.ID != s.Volume || v.Region != s.Region || v.State != "created" ||
			string(v.Machine) != "null" || string(v.Allocation) != "null" ||
			v.Name != "hubdata" || !v.Encrypted || v.Size != 1 || !v.Scheduled || v.Retention != 14 {
			return errFlyPartial
		}
	}
	if a, b, err := s.addresses(ctx); err != nil || !s.expectedIPs(a, b) {
		return errFlyPartial
	}
	if marker, hash, err := s.staged(ctx); err != nil || marker != s.Marker || hash != s.Secrets {
		return errFlyPartial
	}
	if s.Secrets != "" {
		if g, err := readGitHubRegistration(s.config, s.plan.origin(), ""); err != nil || g.State != "registered" || g.Owner != s.Owner || g != s.GitHub {
			return errGitHubReceipt
		}
	}
	if s.confirmRemoval && len(volumes) != 0 {
		return errSetupVolumeVisible
	}
	return nil
}

func (s *flySetup) provision(ctx context.Context, run flyOp, id, secret string) error {
	g, err := readGitHubRegistration(s.config, s.plan.origin(), "")
	if err != nil || g.State != "registered" || g.Owner != s.Owner {
		return errGitHubReceipt
	}
	if s.Secrets != "" {
		if err := s.verifyStagedApp(ctx, g); err != nil {
			return err
		}
	} else if g.ClientDigest != vcSHA([]byte(id)) {
		return errGitHubReceipt
	}
	if err := s.check(ctx); err != nil {
		return err
	}
	if s.Secrets == "" {
		if current, err := readGitHubRegistration(s.config, s.plan.origin(), ""); err != nil || current != g {
			return errGitHubReceipt
		}
		if err := s.plan.stage(run, id, secret); err != nil {
			return err
		}
		marker, hash, err := s.staged(ctx)
		if err != nil || marker != s.Marker || hash == "" {
			return errFlyPartial
		}
		s.GitHub, s.Secrets = g, hash
		if err := s.save(false); err != nil {
			return err
		}
	}
	if s.IPv4 == "" {
		if err := s.allocate(ctx, run, "v4"); err != nil {
			return err
		}
	}
	if s.IPv6 == "" {
		if err := s.allocate(ctx, run, "v6"); err != nil {
			return err
		}
	}
	if s.Volume == "" {
		// Lost creation acknowledgements cannot be retried safely. Even a
		// temporarily empty list must not trigger a second billable volume.
		s.Volume = "creating"
		if err := s.save(false); err != nil {
			return err
		}
		var created flyVolumeRecord
		if err := s.target.read(ctx, &created, "volumes", "create", "hubdata", "--region", s.Region, "--size", "1", "--scheduled-snapshots=true", "--snapshot-retention", "14", "--yes"); err != nil {
			return err
		}
		s.Volume = created.ID
		s.Launch = "never"
		if !flyVolumePattern.MatchString(s.Volume) || s.save(false) != nil {
			return errFlyPartial
		}
	}
	if err := s.check(ctx); err != nil {
		return err
	}
	// Close the no-launch discard path durably before starting flyctl,
	// including failures that leave no visible Machine.
	s.Launch = "attempted"
	if err := s.save(false); err != nil {
		return err
	}
	if err := s.plan.launch(run); err != nil {
		return err
	}
	s.Launch = "complete"
	return s.save(false)
}
