package main

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"slices"
	"strings"
	"time"
)

// The runtime build emits a fixed inventory. Only read regular files under
// that directory, and never materialize the authenticated version on disk.
type cfModule struct {
	Name    string `json:"name"`
	Type    string `json:"content_type"`
	Content []byte `json:"content_base64"`
}

// Workers Free and Paid both count uncompressed module bytes. Keep this
// aligned with infra/cloudflare/build.mjs. API JSON and gzip sizes differ.
const workerModuleBudget int64 = 64 << 20

func cfModules(outputDir string) ([]cfModule, error) {
	root, err := os.OpenRoot(outputDir)
	if err != nil {
		return nil, errors.New("cannot open Worker bundle")
	}
	defer root.Close()
	var manifest struct {
		Main    string   `json:"main_module"`
		Date    string   `json:"compatibility_date"`
		Flags   []string `json:"compatibility_flags"`
		Modules []struct{ Name, MIME, Path string }
	}
	invalid := errors.New("invalid Worker module inventory")
	raw, err := root.ReadFile("inventory.json")
	if err != nil || json.Unmarshal(raw, &manifest) != nil || manifest.Main != "index.mjs" || manifest.Date != "2026-12-01" || !slices.Equal(manifest.Flags, []string{"nodejs_compat"}) {
		return nil, invalid
	}
	seen := map[string]bool{}
	var modules []cfModule
	remaining := workerModuleBudget
	for _, m := range manifest.Modules {
		if !fs.ValidPath(m.Path) || m.Name != m.Path || seen[m.Name] || strings.ContainsAny(m.Path, "\\:") {
			return nil, invalid
		}
		seen[m.Name] = true
		switch {
		case m.Name == "index.mjs" && m.MIME == "application/javascript+module":
		case m.Name == "install-hub.sh" && m.MIME == "text/plain":
		case strings.HasPrefix(m.Name, "skills/artifact-hub/") && m.MIME == "text/plain":
		case strings.HasPrefix(m.Name, "web/") && m.MIME == "application/octet-stream":
		default:
			return nil, invalid
		}
		stat, err := root.Lstat(m.Path)
		if err != nil || !stat.Mode().IsRegular() {
			return nil, invalid
		}
		if stat.Size() > remaining {
			return nil, errors.New("Worker modules exceed 64 MiB uncompressed. Rebuild a smaller runtime before deployment")
		}
		data, err := root.ReadFile(m.Path)
		if err != nil || int64(len(data)) != stat.Size() {
			return nil, invalid
		}
		remaining -= int64(len(data))
		modules = append(modules, cfModule{m.Name, m.MIME, data})
	}
	if !seen[manifest.Main] {
		return nil, invalid
	}
	return modules, nil
}

func (p *cloudflareProject) bindings(env map[string]string) ([]cfBinding, error) {
	admin := env["ADMIN_EMAILS"]
	user, domain, ok := strings.Cut(admin, "@")
	if !ok || user == "" || strings.Contains(domain, "@") || strings.ContainsAny(admin, ",;* \n\t\r") || env["GITHUB_ALLOWED_EMAILS"] != admin ||
		env["ALLOWED_EMAIL_DOMAINS"] != domain || env["APP_ORIGIN"] != p.workerURL() || len(env) != len(cfSecrets) {
		return nil, errors.New("expected exact Worker origin and one GitHub administrator")
	}
	bindings := []cfBinding{{Name: "DB", Type: "hyperdrive", ID: p.HyperdriveID}, {Name: "FILES", Type: "r2_bucket", Bucket: p.Bucket}}
	for _, k := range cfSecrets {
		if strings.TrimSpace(env[k]) == "" {
			return nil, errors.New("missing Worker configuration")
		}
		bindings = append(bindings, cfBinding{Name: k, Type: "secret_text", Text: env[k]})
	}
	return bindings, nil
}

func (p *cloudflareProject) deploy(ctx context.Context, outputDir string, env map[string]string, save func() error) error {
	if p.VersionID != "" {
		return errors.New("Worker already has a version. Verify or remove it before starting over")
	}
	bindings, err := p.bindings(env)
	if err != nil {
		return err
	}
	modules, err := cfModules(outputDir)
	if err != nil {
		return err
	}
	if err = p.account(ctx); err != nil {
		return err
	}
	if err = p.verifyBucket(ctx); err != nil {
		return err
	}
	if err = p.checkHyperdrive(ctx); err != nil {
		return err
	}
	if err = p.privateWorker(ctx); err != nil {
		return err
	}

	var version struct{ ID string }
	payload := map[string]any{"main_module": "index.mjs", "compatibility_date": "2026-12-01", "compatibility_flags": []string{"nodejs_compat"}, "bindings": bindings, "modules": modules}
	if err = p.api(ctx, "POST", p.workerPath()+"/versions", payload, &version); err != nil {
		return err
	}
	if !cfVersionID.MatchString(version.ID) {
		return cfDrift
	}
	p.VersionID = version.ID
	if err = save(); err != nil {
		// An uploaded version is not resumable without its durable receipt.
		p.VersionID = ""
		return err
	}
	return p.activateVersion(ctx, true)
}

// Resume only the exact version in the private receipt. An ambiguous
// inventory, different version or changed binding must never trigger a write.
func (p *cloudflareProject) resumeActivation(ctx context.Context) error {
	if !cfVersionID.MatchString(p.VersionID) {
		return cfDrift
	}
	if err := p.account(ctx); err != nil {
		return err
	}
	live, err := p.worker(ctx)
	if err != nil {
		return err
	}
	if live {
		return p.verify(ctx)
	}
	if err = p.privateWorker(ctx); err != nil {
		return err
	}
	if err = p.verifyBucket(ctx); err != nil {
		return err
	}
	if err = p.checkHyperdrive(ctx); err != nil {
		return err
	}
	err = p.deployed(ctx)
	if err != nil && !errors.Is(err, errNoWorkerTraffic) {
		return err
	}
	return p.activateVersion(ctx, errors.Is(err, errNoWorkerTraffic))
}
func (p *cloudflareProject) activateVersion(ctx context.Context, assign bool) error {
	if err := p.privateWorker(ctx); err != nil {
		return err
	}
	var err error
	if assign {
		traffic := map[string]any{"strategy": "percentage", "versions": []map[string]any{{"version_id": p.VersionID, "percentage": 100}}}
		if err = p.api(ctx, "POST", p.deploymentsPath(), traffic, nil); err != nil {
			return err
		}
	}
	if err = p.deployed(ctx); err != nil {
		return err
	}
	if err = p.verifyBucket(ctx); err != nil {
		return err
	}
	if err = p.checkHyperdrive(ctx); err != nil {
		return err
	}
	if err = p.privateWorker(ctx); err != nil {
		return err
	}

	// A timeout on activation is ambiguous. Try to close access even if
	// the original operation was canceled, and report unverified closure.
	if err = p.route(ctx, true); err == nil {
		err = p.verify(ctx)
	}
	if err != nil {
		cleanup, cancel := context.WithTimeout(context.WithoutCancel(ctx), 45*time.Second)
		defer cancel()
		if closeErr := p.route(cleanup, false); closeErr != nil {
			return errors.Join(err, errors.New("Worker activation uncertain. Check public access immediately"), closeErr)
		}
	}
	return err
}
