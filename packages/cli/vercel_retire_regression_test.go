package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

func vcRemovalFixture(t *testing.T) (vercelProject, string) {
	t.Helper()
	p, dir := vcFixture(t)
	p.TeamID = "team_123456"
	p.ProjectID = "prj_123456"
	p.NeonID = "store_neon123"
	p.BlobID = "store_blob123"
	p.DeploymentID = "dpl_123456"
	p.DeploymentURL = "https://build.vercel.app"
	for _, s := range []string{"project", "db", "dbLinked", "blob", "blobLinked", "deploy"} {
		if e := os.WriteFile(filepath.Join(dir, s), nil, 0600); e != nil {
			t.Fatal(e)
		}
	}
	return p, dir
}

func vcTestChecks(_ context.Context, _ vcRetirePlan, _ vcRemovalInventory) (vcRemovalChecks, error) {
	return vcRemovalChecks{database: func(context.Context) error { return nil }, blobs: func(context.Context, bool, bool) error { return nil }}, nil
}

func TestVercelRetireInterruptions(t *testing.T) {
	for _, step := range []string{"disconnect", "remove-db", "remove-blob", "remove-project", "save-neon", "save-blob", "save-project", "save-routes"} {
		t.Run(step, func(t *testing.T) {
			p, dir := vcRemovalFixture(t)
			plan := vcRetirePlan{mode: "archive", archive: &vcArchive{Created: time.Now()}, digest: strings.Repeat("a", 64)}
			var saved *vcRetirement
			save := func() error {
				if step == "save-"+p.Retirement.Intent {
					return errors.New("simulated write failure")
				}
				saved = p.Retirement
				return nil
			}
			if e := os.WriteFile(filepath.Join(dir, "fail-"+step), nil, 0600); e != nil {
				t.Fatal(e)
			}
			if e := p.retire(t.Context(), save, plan, vcTestChecks); e == nil {
				t.Fatal("expected interrupted removal")
			}
			p.Retirement = saved // Reload from last successful save, never from failed in-memory updates.
			if step == "save-neon" {
				if _, err := os.Stat(filepath.Join(dir, "deletion")); !os.IsNotExist(err) {
					t.Fatal("deleted before first intent")
				}
			}
			plan.archive.Created = time.Now().Add(-25 * time.Hour)
			if step == "save-neon" || step == "disconnect" {
				if e := p.retire(t.Context(), func() error { return nil }, plan, vcTestChecks); e == nil {
					t.Fatal("stale bypass before exact database removal")
				}
				plan.archive.Created = time.Now()
			} else {
				wrong := plan
				wrong.digest = strings.Repeat("b", 64)
				if e := p.retire(t.Context(), func() error { return nil }, wrong, vcTestChecks); e == nil {
					t.Fatal("accepted substitute digest after irreversible step")
				}
			}
			if err := p.retire(t.Context(), func() error { return nil }, plan, vcTestChecks); err != nil {
				t.Fatal(err)
			}
			if p.Retirement.Intent != "routes" || p.ProjectID == "" {
				t.Fatal("missing durable retirement witness")
			}
			if _, err := os.Stat(filepath.Join(dir, "removed")); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestVercelRetirePreflight(t *testing.T) {
	for _, field := range []string{"object", "comment"} {
		t.Run(field, func(t *testing.T) {
			p, dir := vcRemovalFixture(t)
			plan := vcRetirePlan{mode: "archive", archive: &vcArchive{Created: time.Now()}, digest: strings.Repeat("a", 64)}
			failed := func(ctx context.Context, plan vcRetirePlan, inv vcRemovalInventory) (vcRemovalChecks, error) {
				out, _ := vcTestChecks(ctx, plan, inv)
				if field == "object" {
					out.blobs = func(_ context.Context, apply, partial bool) error {
						if apply || partial {
							t.Fatal("expected full preflight")
						}
						_, err := vcRetireInventory([]byte("[\"late\"]"), nil, false)
						return err
					}
				} else {
					out.database = func(context.Context) error { return vcUnaccounted }
				}
				return out, nil
			}
			if e := p.retire(t.Context(), func() error { t.Fatal("saved before checks"); return nil }, plan, failed); e == nil {
				t.Fatal("expected refusal")
			}
			if p.Retirement != nil {
				t.Fatal("preflight changed receipt")
			}
			if _, err := os.Stat(filepath.Join(dir, "deletion")); !os.IsNotExist(err) {
				t.Fatal("mutation despite late data")
			}
			if e := p.verify(t.Context()); e != nil {
				t.Fatal("backup no longer eligible", e)
			}
			plan.digest = strings.Repeat("d", 64)
			if e := p.retire(t.Context(), func() error { return nil }, plan, vcTestChecks); e != nil {
				t.Fatal(e)
			}
		})
	}
}

func TestVercelRetireRoutes(t *testing.T) {
	old := flyHTTP
	defer func() { flyHTTP = old }()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	p, _ := vcRemovalFixture(t)
	plan := vcRetirePlan{mode: "archive", digest: strings.Repeat("a", 64)}
	r := p.retirement("routes", plan)
	p.Retirement = &r
	v := vercelInstall{vercelProject: p, Admin: "owner@example.test", Stage: "routes-pending"}
	if e := v.record(dir); e != nil {
		t.Fatal(e)
	}
	var out bytes.Buffer
	c := cli{stdout: &out, stderr: &out}
	t.Setenv("NHUB_VERCEL_CLI", "/no/provider/writes")
	synctest.Test(t, func(t *testing.T) {
		code := 200
		flyHTTP = &http.Client{Transport: rendererTransport(func(r *http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: code, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(""))}, nil
		})}
		ctx, cancel := context.WithTimeout(t.Context(), time.Second)
		defer cancel()
		if c.checkVercelRetiredRoutes(ctx, &v, dir) == nil {
			t.Fatal("active route accepted")
		}
		prior, e := loadVC(dir, p.App, p.Scope)
		if e != nil || prior.Stage != "routes-pending" || prior.ProjectID != p.ProjectID {
			t.Fatal("lost project witness", e)
		}
		code = 410
		if e = c.checkVercelRetiredRoutes(t.Context(), &prior, dir); e != nil {
			t.Fatal(e)
		}
		after, e := loadVC(dir, p.App, p.Scope)
		if e != nil || after.Stage != "removed" {
			t.Fatal("missing final receipt")
		}
	})
}

func TestVercelRetireRecovery(t *testing.T) {
	p, dir := vcRemovalFixture(t)
	p.DeploymentID, p.DeploymentURL = "", ""
	if err := os.Remove(filepath.Join(dir, "deploy")); err != nil {
		t.Fatal(err)
	}
	digest := strings.Repeat("c", 64)
	v := vercelInstall{vercelProject: p, Admin: "owner@example.test", Source: "nhub-" + strings.Repeat("d", 24), SourceDigest: digest}
	for _, stage := range []string{"provisioned", "database-ready", "registered", "configured"} {
		v.Stage = stage
		o, _ := parse([]string{"--discard-recovery", "--sha256", digest}, "discard-recovery! sha256")
		if mode, source, e := v.removalMode(o); e != nil || mode != "recovery" || source != v.Source {
			t.Fatal("source-bound recovery refusal", stage, e)
		}
		o, _ = parse([]string{"--discard-recovery", "--sha256", strings.Repeat("1", 64)}, "discard-recovery! sha256")
		if _, _, e := v.removalMode(o); e == nil {
			t.Fatal("substituted digest accepted")
		}
	}
	plan := vcRetirePlan{mode: "recovery", archive: &vcArchive{Created: time.Now()}, digest: digest}
	calls := 0
	verify := func(ctx context.Context, plan vcRetirePlan, inv vcRemovalInventory) (vcRemovalChecks, error) {
		x, _ := vcTestChecks(ctx, plan, inv)
		x.blobs = func(_ context.Context, apply, partial bool) error {
			if !partial {
				t.Fatal("partial recovery refused")
			}
			calls++
			return nil
		}
		return x, nil
	}
	if e := p.retire(t.Context(), func() error { return nil }, plan, verify); e != nil || calls != 2 {
		t.Fatal("failed recovery cleanup failed", e, calls)
	}
}

func TestVercelRetireRowsDocker(t *testing.T) {
	if os.Getenv("NHUB_BACKUP_DOCKER") != "1" {
		t.Skip("opt-in isolated Docker test")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Minute)
	defer cancel()
	host, e := flyLocalDocker(ctx)
	if e != nil {
		t.Fatal(e)
	}
	schema, e := os.ReadFile("../core/drizzle/0000_init.sql")
	if e != nil {
		t.Fatal(e)
	}
	init := string(schema) + fmt.Sprintf("\nCREATE SCHEMA drizzle; CREATE TABLE drizzle.__drizzle_migrations(id serial PRIMARY KEY, hash text NOT NULL, created_at bigint); INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES('%s',%s);\n", flyBetaLedgerHash, flyBetaLedgerTime)
	e = vcWithLocal(ctx, host, func(db vcDB) error {
		empty := vcRetirePlan{mode: "empty"}
		if _, e := db.run(ctx, init); e != nil {
			return e
		}
		if e := empty.checkDB(ctx, db); e != nil {
			return e
		}
		if _, e := db.run(ctx, reconcileFixture); e != nil {
			return e
		}
		if e := empty.checkDB(ctx, db); e == nil {
			return errors.New("discard accepted real rows")
		}
		plan := vcRetirePlan{mode: "archive"}
		if plan.expected, e = vcLiveContent(ctx, db); e != nil {
			return e
		}
		if e = plan.checkDB(ctx, db); e != nil {
			return e
		}
		if _, e = db.run(ctx, "UPDATE comments SET body='late edit';"); e != nil {
			return e
		}
		if e = plan.checkDB(ctx, db); e == nil {
			return errors.New("missed same-count comment edit")
		}
		if plan.expected, e = vcLiveContent(ctx, db); e != nil {
			return e
		}
		return plan.checkDB(ctx, db)
	})
	if e != nil {
		t.Fatal(e)
	}
}
