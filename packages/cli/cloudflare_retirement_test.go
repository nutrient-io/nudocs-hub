package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestWorkersRetirementBackup(t *testing.T) {
	v, dir := vcFixture(t)
	v.TeamID = "team_123456"
	v.ProjectID = "prj_123456"
	v.NeonID = "store_neon123"
	for _, name := range []string{"project", "db"} {
		if e := os.WriteFile(filepath.Join(dir, name), nil, 0600); e != nil {
			t.Fatal(e)
		}
	}
	digest := strings.Repeat("a", 64)
	v.NeonRetireDigest = digest
	intent := v.retirement("neon", vcRetirePlan{mode: "external", digest: digest})
	v.Retirement = &intent
	p := cfInstall{cloudflareProject: *cfFixture(t).p, Carrier: v, Stage: "removing", RetirementMode: "archive", RetirementVersion: cfTestVersion}
	p.VersionID = cfTestVersion
	for _, mode := range []string{"recovery", "empty", "archive"} {
		p.RetirementMode = mode
		if e := p.restoreBinding(context.Background()); e != nil {
			t.Fatal("blocked backup while DB present", mode, e)
		}
	}
	if _, e := os.Stat(filepath.Join(dir, "dbLinked")); e != nil {
		t.Fatal("not reconnected")
	}
	if p.Carrier.Retirement == nil || !p.Carrier.journalValid() {
		t.Fatal("journal lost")
	}
	old := vcRetirePlan{mode: "archive", digest: digest, archive: &vcArchive{Created: time.Now().Add(-25 * time.Hour)}}
	if old.approve(&p.Carrier, false, time.Now()) == nil {
		t.Fatal("expired")
	}
	next := strings.Repeat("b", 64)
	fresh := vcRetirePlan{mode: "archive", digest: next, archive: &vcArchive{Created: time.Now()}}
	if fresh.approve(&p.Carrier, false, time.Now()) != nil {
		t.Fatal("fresh archive refused")
	}
	p.Carrier.NeonRetireDigest = next
	newPlan := vcRetirePlan{mode: "external", digest: next}
	if newPlan.approve(&p.Carrier, true, time.Now()) == nil {
		t.Fatal("changed digest after delete")
	}
	if e := p.Carrier.retire(t.Context(), func() error { return nil }, newPlan, vcTestChecks); e != nil {
		t.Fatal(e)
	}
	if p.Carrier.Retirement.Intent != "routes" || p.Carrier.Retirement.Digest != next {
		t.Fatal("lost new proof")
	}
	if p.restoreBinding(t.Context()) == nil {
		t.Fatal("missing database")
	}
}
func TestWorkersDisableCheckpoint(t *testing.T) {
	for _, when := range []string{"before-disable", "after-disable"} {
		t.Run(when, func(t *testing.T) {
			m := cfFixture(t)
			ctx := t.Context()
			if e := m.p.provision(ctx, cfTestURL, m.save); e != nil {
				t.Fatal(e)
			}
			if e := m.p.deploy(ctx, cfTestBundle(t), m.env(), m.save); e != nil {
				t.Fatal(e)
			}
			p := cfInstall{cloudflareProject: *m.p, Stage: "ready"}
			var saved []byte
			stop := errors.New("interrupted")
			save := func() error {
				if !m.enabled {
					t.Fatal("route changed before checkpoint")
				}
				saved, _ = json.Marshal(p)
				if when == "before-disable" {
					return stop
				}
				return nil
			}
			digest := strings.Repeat("e", 64)
			if err := p.beginRetirement(ctx, "archive", digest, save, func() error {
				if m.enabled {
					t.Fatal("late check ran before disable")
				}
				return stop
			}); err != stop {
				t.Fatal(err)
			}
			var prior cfInstall
			if e := json.Unmarshal(saved, &prior); e != nil {
				t.Fatal(e)
			}
			prior.session = m.p.session
			if prior.RetirementVersion != cfTestVersion || prior.Carrier.NeonRetireDigest != digest || prior.Stage != "removing" {
				t.Fatal("lost checkpoint")
			}
			for _, mode := range []string{"archive", "recovery", "empty"} {
				prior.RetirementMode = mode
				if e := prior.ensureRetiringPrivate(ctx); e != nil || m.enabled {
					t.Fatal("cannot resume privately", mode, e)
				}
			}
		})
	}
}
func TestWorkersDiscardReservedRecovery(t *testing.T) {
	for _, attached := range []bool{false, true} {
		v, dir := vcFixture(t)
		v.TeamID = "team_123456"
		v.ProjectID = "prj_123456"
		if e := os.WriteFile(filepath.Join(dir, "project"), nil, 0600); e != nil {
			t.Fatal(e)
		}
		if attached {
			v.NeonID = "store_neon123"
			if e := os.WriteFile(filepath.Join(dir, "db"), nil, 0600); e != nil {
				t.Fatal(e)
			}
		}
		m := cfFixture(t)
		p := cfInstall{cloudflareProject: *m.p, Carrier: v, Stage: "reserved", Source: "nhub-" + strings.Repeat("c", 24), SourceDigest: strings.Repeat("e", 64)}
		plan := vcRetirePlan{mode: "recovery", digest: strings.Repeat("a", 64), archive: &vcArchive{App: p.Source}}
		if p.prepareDiscard(t.Context(), plan) == nil {
			t.Fatal("wrong digest")
		}
		plan.digest = p.SourceDigest
		if e := p.prepareDiscard(t.Context(), plan); e != nil {
			t.Fatal(e)
		}
		if _, e := os.Stat(filepath.Join(dir, "dbLinked")); (e == nil) != attached {
			t.Fatal("unexpected binding")
		}
		if e := p.beginRetirement(t.Context(), "recovery", plan.digest, func() error { return nil }, func() error { return nil }); e != nil {
			t.Fatal(e)
		}
		if p.Stage != "removing" || p.RetirementVersion != "" || p.RetirementMode != "recovery" || p.Carrier.NeonRetireDigest != p.SourceDigest {
			t.Fatal("lost fresh target eligibility")
		}
	}
}
