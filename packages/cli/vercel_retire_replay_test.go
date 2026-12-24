package main

import (
	"context"
	"errors"
	"filippo.io/age"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Build one encrypted source and compare two separate, populated post-reset
// imports. The reset records new event IDs and timestamps on each invocation.
func TestVercelRetirePopulatedRecoveryDocker(t *testing.T) {
	if os.Getenv("NHUB_BACKUP_DOCKER") != "1" {
		t.Skip("opt-in isolated Docker test")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Minute)
	defer cancel()
	host, e := flyLocalDocker(ctx)
	if e != nil {
		t.Fatal(e)
	}
	dir := t.TempDir()
	schema, e := os.ReadFile("../core/drizzle/0000_init.sql")
	if e != nil {
		t.Fatal(e)
	}
	if e = os.WriteFile(filepath.Join(dir, "schema"), schema, 0600); e != nil {
		t.Fatal(e)
	}
	helper := filepath.Join(dir, "helper.cjs")
	if e = os.WriteFile(helper, []byte("if(process.argv[2]!=='schema')process.exit(1);process.stdout.write(require('fs').readFileSync(__dirname+'/schema'))"), 0600); e != nil {
		t.Fatal(e)
	}
	d := vercelData{App: "nhub-" + strings.Repeat("1", 24), ProjectID: "prj_source", Org: "team_123456", Admin: "owner@example.test", Helper: helper, BlobToken: "fixture"}
	var a *vcArchive
	seed := string(schema) + fmt.Sprintf("\nCREATE SCHEMA drizzle; CREATE TABLE drizzle.__drizzle_migrations(id serial PRIMARY KEY, hash text NOT NULL, created_at bigint); INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES('%s',%s);\n", flyBetaLedgerHash, flyBetaLedgerTime) + reconcileFixture
	e = vcWithLocal(ctx, host, func(db vcDB) error {
		if _, e := db.run(ctx, seed); e != nil {
			return e
		}
		var err error
		a, err = vcExport(ctx, db, d)
		return err
	})
	if e != nil {
		t.Fatal(e)
	}
	identity, e := age.GenerateX25519Identity()
	if e != nil {
		t.Fatal(e)
	}
	id := filepath.Join(dir, "identity")
	if e = os.WriteFile(id, []byte(identity.String()+"\n"), 0600); e != nil {
		t.Fatal(e)
	}
	archive := filepath.Join(dir, "backup.age")
	digest, e := a.save(archive, identity.Recipient().String())
	if e != nil {
		t.Fatal(e)
	}
	target := vercelInstall{vercelProject: vercelProject{ProjectID: "prj_target", App: "nhub-" + strings.Repeat("2", 24), TeamID: d.Org}, Admin: d.Admin, Source: d.App, SourceDigest: digest, Stage: "configured"}
	o, e := parse([]string{"--discard-recovery", "--backup", archive, "--identity", id, "--sha256", digest}, "discard-recovery! backup identity sha256")
	if e != nil {
		t.Fatal(e)
	}
	plan, e := target.removalPlan(ctx, o)
	if e != nil {
		t.Fatal(e)
	}
	script, e := vcImportSQL(a)
	if e != nil {
		t.Fatal(e)
	}
	e = vcWithLocal(ctx, host, func(db vcDB) error {
		if e := vcImport(ctx, db, a, script); e != nil {
			return e
		}
		if e := plan.checkDB(ctx, db); e != nil {
			return fmt.Errorf("independent imports did not match: %w", e)
		}
		if _, e := db.run(ctx, "UPDATE public.comments SET body='late edit';"); e != nil {
			return e
		}
		if e := plan.checkDB(ctx, db); e == nil {
			return errors.New("late comment accepted")
		}
		// Restore the exact fixture without changing any expected proof.
		if _, e := db.run(ctx, "UPDATE public.comments SET body='keep this comment';"); e != nil {
			return e
		}
		if e = plan.checkDB(ctx, db); e != nil {
			return e
		}
		if _, e := db.run(ctx, "UPDATE public.users SET signed_in_at=now() WHERE email='owner@example.test';"); e != nil {
			return e
		}
		if e := plan.checkDB(ctx, db); e == nil {
			return errors.New("owner login accepted")
		}
		return nil
	})
	if e != nil {
		t.Fatal(e)
	}
	t.Log("Independent populated imports passed, late comment edit and fresh account login refused")
}
