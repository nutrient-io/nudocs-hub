package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestVercelPartialUploadObjects(t *testing.T) {
	dir := t.TempDir()
	helper := filepath.Join(dir, "helper.cjs")
	object := func(value string) vcBlob {
		sum := vcSHA([]byte(value))
		return vcBlob{Key: "org_demo/sha256/" + sum[:2] + "/" + sum[2:4] + "/" + sum, SHA256: sum, Size: int64(len(value)), Data: []byte(value)}
	}
	a := vcArchive{Objects: []vcBlob{object("first"), object("second")}}
	code := `const fs=require('node:fs')
const [action,key]=process.argv.slice(2)
const p=__dirname+'/first'
const known='` + a.Objects[0].Key + `'
if(action==='list')process.stdout.write(JSON.stringify(fs.existsSync(p)?[known]:[]))
else if(key!==known)process.exit(1)
else if(action==='get')process.stdout.write(fs.readFileSync(p))
else if(action==='retire-object')fs.unlinkSync(p)
else process.exit(1)`
	if e := os.WriteFile(helper, []byte(code), 0600); e != nil {
		t.Fatal(e)
	}
	d := vercelData{Helper: helper, BlobToken: "test"}
	path := filepath.Join(dir, "first")
	if e := os.WriteFile(path, a.Objects[0].Data, 0600); e != nil {
		t.Fatal(e)
	}
	if vcRetireObjects(t.Context(), d, &a, false, false) == nil {
		t.Fatal("incomplete inventory accepted for deployed source")
	}
	if e := vcRetireObjects(t.Context(), d, &a, true, true); e != nil {
		t.Fatal(e)
	}
	if _, e := os.Stat(path); !os.IsNotExist(e) {
		t.Fatal("surviving file")
	}
}

func TestVercelNeonOnly(t *testing.T) {
	p, dir := vcFixture(t)
	if err := os.WriteFile(filepath.Join(dir, "no-flag"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	t.Setenv("DOCKER_HOST", "unix:///synthetic")
	t.Setenv("DOCKER_CONTEXT", "")
	if err := p.reserve(ctx); err != nil {
		t.Fatal(err)
	}
	save := func() error { return nil }
	if err := p.provisionNeon(ctx, save); err != nil {
		t.Fatal(err)
	}
	direct, err := p.neonURL(ctx)
	if err != nil || direct == "" || p.BlobID != "" {
		t.Fatal("expected direct URL and no Blob", err)
	}
	path := filepath.Join(dir, "preview")
	if e := os.WriteFile(path, nil, 0600); e != nil {
		t.Fatal(e)
	}
	if _, e := p.neonURL(ctx); e == nil {
		t.Fatal("preview deployment accepted")
	}
	if e := os.Remove(path); e != nil {
		t.Fatal(e)
	}
	missing := filepath.Join(dir, "missing-deployments")
	if err := os.WriteFile(missing, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if _, e := p.neonURL(ctx); e == nil {
		t.Fatal("null deployment inventory accepted")
	}
	if err := os.Remove(missing); err != nil {
		t.Fatal(err)
	}
	p.NeonRetireDigest = strings.Repeat("f", 64)
	if e := p.removeUnpublishedNeon(ctx, save, func(context.Context, vcDB) error { return vcDrift }); e == nil {
		t.Fatal("missing proof accepted")
	}
	if _, e := os.Stat(filepath.Join(dir, "deletion")); !os.IsNotExist(e) {
		t.Fatal("deleted despite failed verification")
	}
	checks := 0
	if e := p.removeUnpublishedNeon(ctx, save, func(_ context.Context, d vcDB) error {
		checks++
		if d.remote != direct {
			return vcDrift
		}
		return nil
	}); e != nil || checks != 2 || p.Retirement.Intent != "routes" {
		t.Fatal(e, checks)
	}
}

func TestVercelRejectedLastCheckRestoresBinding(t *testing.T) {
	p, dir := vcRemovalFixture(t)
	plan := vcRetirePlan{mode: "archive", archive: &vcArchive{Created: time.Now()}, digest: strings.Repeat("b", 64)}
	calls := 0
	check := func(ctx context.Context, plan vcRetirePlan, i vcRemovalInventory) (vcRemovalChecks, error) {
		cfg, _ := vcTestChecks(ctx, plan, i)
		cfg.database = func(context.Context) error {
			calls++
			if calls > 1 {
				return vcUnaccounted
			}
			return nil
		}
		return cfg, nil
	}
	if e := p.retire(t.Context(), func() error { return nil }, plan, check); !errors.Is(e, vcUnaccounted) {
		t.Fatal(e)
	}
	if _, e := os.Stat(filepath.Join(dir, "dbLinked")); e != nil {
		t.Fatal("database connection not restored")
	}
	if e := p.verify(t.Context()); e != nil {
		t.Fatal("backup no longer available", e)
	}
}
