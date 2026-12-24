package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
)

type cfWorker struct {
	ID, Name  string
	Tags      []string
	Subdomain struct {
		Enabled  *bool
		Previews *bool `json:"previews_enabled"`
		URL      string
	}
	References map[string][]json.RawMessage
	Tails      []json.RawMessage `json:"tail_consumers"`
}

func (p *cloudflareProject) workerPath() string { return "/workers/workers/" + p.WorkerID }
func (p *cloudflareProject) workerURL() string {
	return "https://" + p.App + "." + p.Subdomain + ".workers.dev"
}

func (p *cloudflareProject) preflight(ctx context.Context) error {
	if p.WorkerID != "" || p.Bucket != "" || p.HyperdriveID != "" {
		return cfDrift
	}
	if err := p.account(ctx); err != nil {
		return err
	}
	if err := p.available(ctx, "/workers/workers/"+p.App); err != nil {
		return err
	}
	if err := p.available(ctx, "/r2/buckets/"+p.App); err != nil {
		return err
	}
	return p.availableHyperdrive(ctx)
}

func (p *cloudflareProject) available(ctx context.Context, path string) error {
	err := p.api(ctx, "GET", path, nil, nil)
	if err == nil {
		return errors.New("Cloudflare resource name in use. Inspect the exact resource before proceeding")
	}
	if !errors.Is(err, cfAbsent) {
		return err
	}
	return nil
}

func (p *cloudflareProject) availableHyperdrive(ctx context.Context) error {
	for page := 1; page <= 100; page++ {
		var configs []cfHyperdrive
		if err := p.api(ctx, "GET", fmt.Sprintf("/hyperdrive/configs?per_page=100&page=%d", page), nil, &configs); err != nil {
			return err
		}
		for _, config := range configs {
			if config.Name == p.App || config.Name == "" || !cfID.MatchString(config.ID) || config.ID == p.HyperdriveID {
				return cfDrift
			}
		}
		if len(configs) < 100 {
			return nil
		}
	}
	return errors.New("could not verify entire Hyperdrive inventory")
}

func cfRoute(enabled bool) map[string]bool {
	return map[string]bool{"enabled": enabled, "previews_enabled": false}
}

// Reserve by POST, never by uploading to a potentially occupied script name.
// Journal each immutable identity before attempting subsequent operations.
func (p *cloudflareProject) provision(ctx context.Context, dbURL string, save func() error) error {
	origin, err := cfParseOrigin(dbURL)
	if err != nil {
		return err
	}
	if p.VersionID != "" || (p.HyperdriveID != "" && p.Bucket == "") {
		return cfDrift
	}
	if p.WorkerID == "" {
		if err = p.preflight(ctx); err != nil {
			return err
		}
		var w cfWorker
		if err = p.api(ctx, "POST", "/workers/workers", map[string]any{"name": p.App, "tags": []string{p.App}, "subdomain": cfRoute(false)}, &w); err != nil {
			return err
		}
		if !cfID.MatchString(w.ID) || w.Name != p.App {
			return cfDrift
		}
		p.WorkerID = w.ID
		if err = save(); err != nil {
			return err
		}
	} else {
		if err = p.account(ctx); err != nil {
			return err
		}
		if p.Bucket == "" {
			if err = p.available(ctx, "/r2/buckets/"+p.App); err != nil {
				return err
			}
		}
		if p.HyperdriveID == "" {
			if err = p.availableHyperdrive(ctx); err != nil {
				return err
			}
		}
	}
	if err = p.privateWorker(ctx); err != nil {
		return fmt.Errorf("verify private Worker: %w", err)
	}
	if p.Bucket == "" {
		var bucket cfBucketInfo
		if err = p.api(ctx, "POST", "/r2/buckets", map[string]string{"name": p.App}, &bucket); err != nil {
			return err
		}
		if bucket.Name != p.App || bucket.Created == "" {
			return cfDrift
		}
		p.Bucket, p.BucketCreated = bucket.Name, bucket.Created
		if err = save(); err != nil {
			return err
		}
	}
	if err = p.verifyBucket(ctx); err != nil {
		return fmt.Errorf("verify private R2: %w", err)
	}
	if p.HyperdriveID != "" {
		return p.verifyHyperdrive(ctx, dbURL)
	}

	var config cfHyperdrive
	input := map[string]any{"name": p.App, "origin": origin, "caching": map[string]bool{"disabled": true}}
	if err = p.api(ctx, "POST", "/hyperdrive/configs", input, &config); err != nil {
		return err
	}
	if config.Name != p.App || !cfID.MatchString(config.ID) {
		return cfDrift
	}
	p.HyperdriveID, p.OriginHash = config.ID, origin.digest()
	if err = save(); err != nil {
		return err
	}
	return p.verifyHyperdrive(ctx, dbURL)
}

func (p *cloudflareProject) worker(ctx context.Context) (bool, error) {
	if p.WorkerID == "" {
		return false, cfDrift
	}
	var w cfWorker
	if err := p.api(ctx, "GET", p.workerPath(), nil, &w); err != nil {
		return false, err
	}
	if w.ID != p.WorkerID || w.Name != p.App || !slices.Equal(w.Tags, []string{p.App}) ||
		w.Subdomain.Enabled == nil || w.Subdomain.Previews == nil || *w.Subdomain.Previews ||
		(w.Subdomain.URL != "" && w.Subdomain.URL != p.workerURL()) || len(w.Tails) > 0 || w.References == nil {
		return false, cfDrift
	}
	for _, refs := range w.References {
		if len(refs) != 0 {
			return false, cfDrift
		}
	}
	return *w.Subdomain.Enabled, nil
}

func (p *cloudflareProject) privateWorker(ctx context.Context) error {
	enabled, err := p.worker(ctx)
	if err != nil {
		return err
	}
	if enabled {
		return cfDrift
	}
	return p.versions(ctx)
}

type cfBinding struct {
	Name         string `json:"name"`
	Type         string `json:"type"`
	ID           string `json:"id,omitempty"`
	Bucket       string `json:"bucket_name,omitempty"`
	Jurisdiction string `json:"jurisdiction,omitempty"`
	Text         string `json:"text,omitempty"`
}

var cfSecrets = []string{"ADMIN_EMAILS", "GITHUB_ALLOWED_EMAILS", "ALLOWED_EMAIL_DOMAINS", "APP_ORIGIN", "APP_VERSION", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "SESSION_SECRET"}

func (p *cloudflareProject) versions(ctx context.Context) error {
	path := p.workerPath() + "/versions"
	var versions []struct{ ID string }
	if err := p.api(ctx, "GET", path, nil, &versions); err != nil {
		return err
	}
	if p.VersionID == "" && len(versions) == 0 {
		return nil
	}
	if len(versions) != 1 || p.VersionID == "" || versions[0].ID != p.VersionID {
		return cfDrift
	}
	var v struct {
		ID       string
		Bindings []cfBinding
		Main     string `json:"main_module"`
	}
	if err := p.api(ctx, "GET", path+"/"+p.VersionID, nil, &v); err != nil {
		return err
	}
	if v.ID != p.VersionID || v.Main != "index.mjs" || len(v.Bindings) != 2+len(cfSecrets) {
		return cfDrift
	}
	seen := map[string]bool{}
	for _, b := range v.Bindings {
		if seen[b.Name] {
			return cfDrift
		}
		seen[b.Name] = true
		switch b.Name {
		case "DB":
			if b.Type != "hyperdrive" || b.ID != p.HyperdriveID || b.ID == "" {
				return cfDrift
			}
		case "FILES":
			if b.Type != "r2_bucket" || b.Bucket != p.Bucket || b.Bucket == "" || (b.Jurisdiction != "" && b.Jurisdiction != "default") {
				return cfDrift
			}
		default:
			if b.Type != "secret_text" || !slices.Contains(cfSecrets, b.Name) {
				return cfDrift
			}
		}
	}
	return nil
}

func (p *cloudflareProject) deploymentsPath() string {
	return "/workers/scripts/" + p.App + "/deployments"
}

var errNoWorkerTraffic = errors.New("no Worker traffic assignment")

func (p *cloudflareProject) deployed(ctx context.Context) error {
	var result struct {
		Deployments []struct {
			Versions []struct {
				ID         string `json:"version_id"`
				Percentage float64
			}
		}
	}
	if err := p.api(ctx, "GET", p.deploymentsPath(), nil, &result); err != nil {
		return err
	}
	if result.Deployments != nil && len(result.Deployments) == 0 {
		return errNoWorkerTraffic
	}
	if len(result.Deployments) != 1 {
		return cfDrift
	}
	v := result.Deployments[0].Versions
	if len(v) != 1 || v[0].ID != p.VersionID || v[0].Percentage != 100 {
		return cfDrift
	}
	return nil
}

func (p *cloudflareProject) verify(ctx context.Context) error {
	if p.VersionID == "" {
		return cfDrift
	}
	if err := p.account(ctx); err != nil {
		return err
	}
	enabled, err := p.worker(ctx)
	if err != nil {
		return err
	}
	if !enabled {
		return cfDrift
	}
	if err = p.versions(ctx); err != nil {
		return err
	}
	if err = p.deployed(ctx); err != nil {
		return err
	}
	if err = p.checkHyperdrive(ctx); err != nil {
		return err
	}
	return p.verifyBucket(ctx)
}

func (p *cloudflareProject) route(ctx context.Context, enabled bool) error {
	if err := p.api(ctx, "PATCH", p.workerPath(), map[string]any{"subdomain": cfRoute(enabled)}, nil); err != nil {
		return err
	}
	live, err := p.worker(ctx)
	if err != nil {
		return err
	}
	if live != enabled {
		return cfDrift
	}
	return nil
}

func (p *cloudflareProject) disable(ctx context.Context) error {
	if err := p.account(ctx); err != nil {
		return err
	}
	if p.WorkerID == "" {
		return nil
	}
	live, err := p.worker(ctx)
	if err != nil {
		return err
	}
	if err = p.versions(ctx); err != nil {
		return err
	}
	if live {
		return p.route(ctx, false)
	}
	return nil
}

// Caller empties the exact private bucket separately. Never force-delete
// dependencies. A failed deletion or readback leaves the ID for another check.
func (p *cloudflareProject) remove(ctx context.Context, save func() error) error {
	if err := p.account(ctx); err != nil {
		return err
	}
	if p.WorkerID != "" {
		err := p.disable(ctx)
		if err != nil && err != cfAbsent {
			return err
		}
		if err == nil {
			if err = p.api(ctx, "DELETE", p.workerPath(), nil, nil); err != nil {
				return err
			}
		}
		for _, path := range []string{p.workerPath(), "/workers/workers/" + p.App} {
			if err = p.available(ctx, path); err != nil {
				return fmt.Errorf("Worker removal unverified: %w", err)
			}
		}
		p.WorkerID, p.VersionID = "", ""
		if err = save(); err != nil {
			return err
		}
	}
	if p.HyperdriveID != "" {
		path := "/hyperdrive/configs/" + p.HyperdriveID
		err := p.checkHyperdrive(ctx)
		if err != nil && err != cfAbsent {
			return err
		}
		if err == nil {
			if err = p.api(ctx, "DELETE", path, nil, nil); err != nil {
				return err
			}
		}
		if err = p.available(ctx, path); err != nil {
			return fmt.Errorf("Hyperdrive removal unverified: %w", err)
		}
		if err = p.availableHyperdrive(ctx); err != nil {
			return fmt.Errorf("Hyperdrive removal unverified: %w", err)
		}
		p.HyperdriveID, p.OriginHash = "", ""
		if err = save(); err != nil {
			return err
		}
	}
	if p.Bucket != "" {
		path := "/r2/buckets/" + p.Bucket
		err := p.verifyBucket(ctx)
		if err != nil && err != cfAbsent {
			return err
		}
		if err == nil {
			if err = p.api(ctx, "DELETE", path, nil, nil); err != nil {
				return err
			}
		}
		if err = p.available(ctx, path); err != nil {
			return fmt.Errorf("R2 removal unverified: %w", err)
		}
		p.Bucket, p.BucketCreated = "", ""
		if err = save(); err != nil {
			return err
		}
	}
	// An interrupted create may have succeeded without returning an ID.
	// Report any such resource. Never adopt it from its name.
	if err := p.preflight(ctx); err != nil {
		return fmt.Errorf("final Cloudflare inventory unverified: %w", err)
	}
	return nil
}

// A missing child endpoint alone does not establish that the Worker is gone.
// The immutable ID and the name must both return explicit provider absence.
func (p *cloudflareProject) confirmWorkerGone(ctx context.Context, err error) error {
	if !errors.Is(err, cfAbsent) || p.WorkerID == "" {
		return err
	}
	if e := p.account(ctx); e != nil {
		return e
	}
	if e := p.available(ctx, p.workerPath()); e != nil {
		return e
	}
	return p.available(ctx, "/workers/workers/"+p.App)
}
func (p *cloudflareProject) closeForRemoval(ctx context.Context) error {
	return p.confirmWorkerGone(ctx, p.disable(ctx))
}
