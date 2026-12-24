package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

const (
	cfTestAccount = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	cfTestApp     = "nhub-0123456789abcdef01234567"
	cfTestWorker  = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	cfTestHD      = "cccccccccccccccccccccccccccccccc"
	cfTestVersion = "01234567-1234-1234-abcd-0123456789ab"
	cfTestURL     = "postgresql://fixture:synthetic%21@ep-fake.us-east-1.aws.neon.tech:5432/nhub?sslmode=require"
)

type cfMock struct {
	t                                                                     *testing.T
	worker, enabled, bucket, drive, uploaded, deployed                    bool
	cache, public, domains, activationLost, rebound, sticky, wrongVersion bool
	created                                                               string
	origin                                                                cfOrigin
	bindings                                                              []cfBinding
	writes                                                                int
	saved                                                                 int
	p                                                                     *cloudflareProject
}

func cfFixture(t *testing.T) *cfMock {
	p := &cloudflareProject{App: cfTestApp, Subdomain: "my-account", AccountID: cfTestAccount}
	m := &cfMock{t: t, created: "2026-12-01T00:00:00Z", p: p}
	p.session = &cfSession{token: "synthetic-token", client: &http.Client{Transport: m}}
	return m
}

func (m *cfMock) save() error {
	raw, err := json.Marshal(m.p)
	if err != nil || bytes.Contains(raw, []byte("synthetic")) {
		m.t.Fatal("invalid receipt or secret in receipt")
	}
	m.saved++
	return nil
}

func cfTestBundle(t *testing.T) string {
	dir := t.TempDir()
	for name, data := range map[string]string{
		"inventory.json": `{"main_module":"index.mjs","compatibility_date":"2026-12-01","compatibility_flags":["nodejs_compat"],"modules":[{"name":"index.mjs","mime":"application/javascript+module","path":"index.mjs"}]}`,
		"index.mjs":      "export default {}",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func (m *cfMock) env() map[string]string {
	return map[string]string{
		"ADMIN_EMAILS": "admin@example.test", "GITHUB_ALLOWED_EMAILS": "admin@example.test", "ALLOWED_EMAIL_DOMAINS": "example.test",
		"APP_ORIGIN": m.p.workerURL(), "APP_VERSION": "test", "OIDC_CLIENT_ID": "synthetic-id", "OIDC_CLIENT_SECRET": "synthetic-secret", "SESSION_SECRET": "synthetic-session",
	}
}

func (m *cfMock) RoundTrip(r *http.Request) (*http.Response, error) {
	prefix := "/client/v4/accounts/" + cfTestAccount
	if r.URL.Scheme != "https" || r.URL.Host != "api.cloudflare.com" || !strings.HasPrefix(r.URL.Path, prefix+"/") || r.Header.Get("Authorization") != "Bearer synthetic-token" || strings.Contains(r.URL.String(), "synthetic") {
		m.t.Fatal("provider request escaped account scope")
	}
	type obj = map[string]any
	path := strings.TrimPrefix(r.URL.Path, prefix)
	if r.Method != "GET" {
		m.writes++
	}
	var result any
	worker := "/workers/workers/" + cfTestWorker
	drive := "/hyperdrive/configs/" + cfTestHD
	bucket := "/r2/buckets/" + cfTestApp
	deployments := "/workers/scripts/" + cfTestApp + "/deployments"
	route := func() bool {

		var raw struct {
			Subdomain map[string]bool
			Name      string
		}
		if json.NewDecoder(r.Body).Decode(&raw) != nil || len(raw.Subdomain) != 2 || raw.Subdomain["previews_enabled"] || (r.Method == "POST" && raw.Name != cfTestApp) {
			m.t.Fatal("invalid route")
		}

		return raw.Subdomain["enabled"]
	}
	switch r.Method + " " + path {
	case "GET /workers/subdomain":
		result = obj{"subdomain": "my-account"}
	case "GET /hyperdrive/configs":
		result = []any{}
	case "POST /workers/workers":
		if m.worker || route() {
			m.t.Fatal("unsafe reservation")
		}
		m.worker = true
		result = obj{"name": cfTestApp, "id": cfTestWorker}
	case "GET " + worker, "GET /workers/workers/" + cfTestApp:
		if m.worker || (m.rebound && path == "/workers/workers/"+cfTestApp) {
			result = obj{"name": cfTestApp, "id": cfTestWorker, "tags": []string{cfTestApp}, "references": obj{}, "subdomain": cfRoute(m.enabled)}
		}
	case "GET " + worker + "/versions":
		result = []any{}
		if m.uploaded {
			result = []any{obj{"id": cfTestVersion}}
		}
	case "POST /r2/buckets":
		if m.bucket {
			m.t.Fatal("adopted bucket")
		}
		m.bucket = true
		fallthrough
	case "GET " + bucket:
		if m.bucket {
			result = obj{"name": cfTestApp, "creation_date": m.created}
		}
	case "GET " + bucket + "/domains/managed":
		result = obj{"enabled": m.public}
	case "GET " + bucket + "/domains/custom":
		result = obj{"domains": []any{}}
		if m.domains {
			result = obj{"domains": []any{obj{"enabled": false}}}
		}
	case "POST /hyperdrive/configs":
		var body struct {
			Name    string
			Origin  cfOrigin
			Caching struct{ Disabled bool }
		}
		if json.NewDecoder(r.Body).Decode(&body) != nil || body.Name != cfTestApp || body.Origin.Password != "synthetic!" || !body.Caching.Disabled {
			m.t.Fatal("wrong database payload")
		}
		m.drive = true
		m.origin = body.Origin
		m.origin.Password = ""
		fallthrough
	case "GET " + drive:
		if m.drive {
			result = obj{"name": cfTestApp, "id": cfTestHD, "origin": m.origin, "caching": obj{"disabled": !m.cache}}
		}
	case "POST " + worker + "/versions":
		var body struct {
			Bindings []cfBinding
			Modules  []cfModule
		}
		if m.enabled || json.NewDecoder(r.Body).Decode(&body) != nil || len(body.Modules) != 1 || string(body.Modules[0].Content) != "export default {}" {
			m.t.Fatal("invalid private version upload")
		}
		for i, b := range body.Bindings {
			if b.Type == "secret_text" && b.Text != m.env()[b.Name] {
				m.t.Fatal("incorrect secret")
			}
			body.Bindings[i].Text = ""
		}
		m.bindings = body.Bindings
		m.uploaded = true
		result = obj{"id": cfTestVersion}
	case "GET " + worker + "/versions/" + cfTestVersion:
		result = obj{"id": cfTestVersion, "main_module": "index.mjs", "bindings": m.bindings}
	case "POST " + deployments:
		if m.enabled || !m.uploaded {
			m.t.Fatal("early deploy")
		}
		m.deployed = true
		result = obj{}
	case "GET " + deployments:
		result = obj{"deployments": []any{}}
		if m.deployed {
			id := cfTestVersion
			if m.wrongVersion {
				id = "wrong"
			}
			result = obj{"deployments": []any{obj{"versions": []any{obj{"version_id": id, "percentage": 100}}}}}
		}
	case "PATCH " + worker:
		m.enabled = route()
		if m.enabled && (!m.deployed || !m.drive || !m.bucket || m.public || m.cache) {
			m.t.Fatal("early activation")
		}
		if m.enabled && m.activationLost {
			return nil, errors.New("synthetic transport failure")
		}
		result = obj{}
	case "DELETE " + worker:
		if m.enabled || !m.worker {
			m.t.Fatal("unsafe delete")
		}
		m.worker = m.sticky
		result = obj{}
	case "DELETE " + drive:
		if m.worker || !m.drive {
			m.t.Fatal("unsafe drive deletion")
		}
		m.drive = false
		result = obj{}
	case "DELETE " + bucket:
		if m.worker || !m.bucket {
			m.t.Fatal("unsafe bucket deletion")
		}
		m.bucket = false
		result = obj{}
	default:
		m.t.Fatalf("unexpected %s %s", r.Method, path)
	}
	status := 200
	data := obj{"success": true, "result": result}
	if result == nil {
		status = 404
		code := 10007
		if path == bucket {
			code = 10006
		}
		data = obj{"success": false, "errors": []any{obj{"code": code, "message": "synthetic response"}}}
	}
	raw, _ := json.Marshal(data)
	return &http.Response{StatusCode: status, Body: io.NopCloser(bytes.NewReader(raw)), Header: http.Header{}}, nil
}

func (m *cfMock) provision() {
	m.t.Helper()
	if err := m.p.provision(m.t.Context(), cfTestURL, m.save); err != nil {
		m.t.Fatal(err)
	}
	if m.saved != 3 || m.enabled || !m.worker || !m.drive || !m.bucket {
		m.t.Fatal("missing private reservation or checkpoints")
	}
}

func TestCloudflareLifecycle(t *testing.T) {
	ctx := t.Context()
	m := cfFixture(t)
	p := m.p
	m.provision()
	if err := p.verifyHyperdrive(ctx, cfTestURL); err != nil {
		t.Fatal(err)
	}
	dir := cfTestBundle(t)
	if err := p.deploy(ctx, dir, m.env(), m.save); err != nil {
		t.Fatal(err)
	}
	if !m.enabled || m.saved != 4 {
		t.Fatal("version not persisted before release")
	}
	if err := p.verify(ctx); err != nil {
		t.Fatal(err)
	}
	if err := p.deploy(ctx, dir, m.env(), m.save); err == nil {
		t.Fatal("replaced existing release")
	}
	m.wrongVersion = true
	if p.verify(ctx) == nil {
		t.Fatal("accepted deployment drift")
	}
	m.wrongVersion = false
	m.bindings[0].ID = cfTestWorker
	if p.verify(ctx) == nil || p.remove(ctx, m.save) == nil {
		t.Fatal("ignored binding drift")
	}
	m.bindings[0].ID = cfTestHD
	if err := p.disable(ctx); err != nil || m.enabled {
		t.Fatal("public access remains")
	}
	m.sticky = true
	if p.remove(ctx, m.save) == nil || p.WorkerID == "" || !m.drive || !m.bucket {
		t.Fatal("accepted unverifiable delete")
	}
	m.sticky = false
	if err := p.remove(ctx, m.save); err != nil {
		t.Fatal(err)
	}
	if m.worker || m.drive || m.bucket || m.saved != 7 || p.WorkerID+p.VersionID+p.HyperdriveID+p.Bucket != "" {
		t.Fatal("partial cleanup")
	}
}

func TestCloudflareInventory(t *testing.T) {
	ctx := t.Context()
	for _, which := range []string{"worker", "bucket", "scope"} {
		m := cfFixture(t)
		switch which {
		case "worker":
			m.worker = true
		case "bucket":
			m.bucket = true
		case "scope":
			m.p.Subdomain = "other"
		}
		if m.p.provision(ctx, cfTestURL, m.save) == nil || m.writes != 0 {
			t.Fatal("overlap was not refused")
		}
	}
	m := cfFixture(t)
	m.provision()
	m.cache = true
	if m.p.verifyHyperdrive(ctx, cfTestURL) == nil {
		t.Fatal("accepted caching")
	}
	m.cache = false
	m.origin.Host = "ep-other.us-east-1.aws.neon.tech"
	if m.p.verifyHyperdrive(ctx, cfTestURL) == nil {
		t.Fatal("accepted wrong origin")
	}
	m.public = true
	if m.p.verifyBucket(ctx) == nil {
		t.Fatal("accepted public R2")
	}
	m.public = false
	m.domains = true
	if m.p.verifyBucket(ctx) == nil {
		t.Fatal("accepted custom domain")
	}
	m.domains = false
	m.created = "replaced"
	if m.p.verifyBucket(ctx) == nil {
		t.Fatal("accepted replacement bucket")
	}
	for _, bad := range []string{"ep-fake-pooler.us-east-1.aws.neon.tech", "ep-fake.neon.tech.invalid", "ep-fake.neon.tech:7777"} {
		if _, err := cfParseOrigin(strings.Replace(cfTestURL, "ep-fake.us-east-1.aws.neon.tech:5432", bad, 1)); err == nil {
			t.Fatal("accepted indirect or invalid origin")
		}
	}
}

func TestCloudflareUnrecorded(t *testing.T) {
	m := cfFixture(t)
	m.worker = true
	if err := m.p.remove(t.Context(), m.save); err == nil || !m.worker || m.writes != 0 {
		t.Fatal("unrecorded Worker must block cleanup without being adopted")
	}
}

func TestCloudflareBundleUncompressedLimit(t *testing.T) {
	dir := cfTestBundle(t)
	// A tiny entry plus an individually legal 64 MiB static asset exceeds
	// the aggregate limit even though a sparse file compresses very well.
	if err := os.Mkdir(filepath.Join(dir, "web"), 0700); err != nil {
		t.Fatal(err)
	}
	asset := filepath.Join(dir, "web", "large.js")
	if err := os.WriteFile(asset, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(asset, 64<<20); err != nil {
		t.Fatal(err)
	}
	index := filepath.Join(dir, "inventory.json")
	raw, err := os.ReadFile(index)
	if err != nil {
		t.Fatal(err)
	}
	raw = bytes.Replace(raw, []byte(`"modules":[`), []byte(`"modules":[{"name":"web/large.js","mime":"application/octet-stream","path":"web/large.js"},`), 1)
	if err := os.WriteFile(index, raw, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := cfModules(dir); err == nil || !strings.Contains(err.Error(), "64 MiB") {
		t.Fatalf("oversized module set not rejected: %v", err)
	}
}

func TestCloudflareModuleIsolation(t *testing.T) {
	dir := cfTestBundle(t)
	if runtime.GOOS == "windows" {
		t.Skip("symbolic link fixture")
	}
	if err := os.Rename(filepath.Join(dir, "index.mjs"), filepath.Join(dir, "outside.mjs")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("outside.mjs", filepath.Join(dir, "index.mjs")); err != nil {
		t.Fatal(err)
	}
	if _, err := cfModules(dir); err == nil {
		t.Fatal("unexpected module link")
	}
}

func TestCloudflareResume(t *testing.T) {
	ctx := t.Context()
	for stop := 1; stop <= 3; stop++ {
		m := cfFixture(t)
		err := m.p.provision(ctx, cfTestURL, func() error {
			if m.save(); m.saved == stop {
				return errors.New("interrupted")
			}
			return nil
		})
		if err == nil {
			t.Fatal("did not interrupt provisioning")
		}
		if stop == 1 {
			m.bucket = true
			if m.p.provision(ctx, cfTestURL, m.save) == nil || m.writes != 1 {
				t.Fatal("adopted unrecorded bucket")
			}
			m.bucket = false
		}
		if stop == 2 {
			previous := m.created
			m.created = "replaced"
			if m.p.provision(ctx, cfTestURL, m.save) == nil || m.writes != 2 {
				t.Fatal("accepted replacement bucket on resume")
			}
			m.created = previous
		}
		if err = m.p.provision(ctx, cfTestURL, m.save); err != nil {
			t.Fatalf("checkpoint %d: %v", stop, err)
		}
		if m.writes != 3 || m.saved != 3 || m.enabled || !m.drive {
			t.Fatal("duplicate writes or incomplete resume")
		}
	}
}

func TestCloudflareInterrupted(t *testing.T) {
	ctx := t.Context()
	for stop := 1; stop <= 3; stop++ {
		m := cfFixture(t)
		err := m.p.provision(ctx, cfTestURL, func() error {
			if m.save(); m.saved == stop {
				return errors.New("interrupted")
			}
			return nil
		})
		if err == nil || m.writes != stop {
			t.Fatal("advanced after checkpoint failure")
		}
		if err = m.p.remove(ctx, m.save); err != nil || m.worker || m.bucket || m.drive {
			t.Fatal("partial cleanup failed")
		}
	}
	m := cfFixture(t)
	m.provision()
	dir := cfTestBundle(t)
	env := m.env()
	env["GITHUB_ALLOWED_EMAILS"] += ",other@example.test"
	if m.p.deploy(ctx, dir, env, m.save) == nil || m.uploaded {
		t.Fatal("accepted second user")
	}
	m.activationLost = true
	err := m.p.deploy(ctx, dir, m.env(), m.save)
	if err == nil || strings.Contains(err.Error(), "synthetic") || m.enabled || !m.deployed {
		t.Fatal("ambiguous activation did not close safely")
	}
}

func TestCloudflareCredentialBoundary(t *testing.T) {
	ctx := t.Context()
	p := cfFixture(t).p
	for _, path := range []string{"/%2e%2e/other", "//example.test", "/x/../other", "https://example.test", "/%252e%252e"} {
		if _, err := p.request(ctx, "GET", path, nil, nil); err != cfDrift {
			t.Fatal("escaped request")
		}
	}
	if runtime.GOOS == "windows" {
		t.Skip("POSIX executable fixture")
	}
	executable := filepath.Join(t.TempDir(), "wrangler")
	if err := os.WriteFile(executable, []byte(`#!/bin/sh
[ "$*" = "auth token --json" ] && [ -z "$CLOUDFLARE_API_TOKEN$OIDC_CLIENT_SECRET" ] || exit 1
[ "$ASDF_NODEJS_VERSION" = "fixture" ] && [ "$ASDF_DATA_DIR" = "/fixture" ] && [ "$WRANGLER_HIDE_BANNER" = "true" ] || exit 2
echo '{"type":"oauth","token":"synthetic-token"}'
`), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CLOUDFLARE_API_TOKEN", "synthetic")
	t.Setenv("OIDC_CLIENT_SECRET", "synthetic")
	t.Setenv("ASDF_NODEJS_VERSION", "fixture")
	t.Setenv("ASDF_DATA_DIR", "/fixture")
	t.Setenv("NHUB_WRANGLER_CLI", executable)
	s, err := cfWrangler(ctx)
	if err != nil || s.token != "synthetic-token" || s.client.CheckRedirect(nil, nil) != http.ErrUseLastResponse {
		t.Fatal("credential isolation or redirect policy")
	}
	t.Setenv("NHUB_WRANGLER_CLI", "./relative")
	if _, err := cfWrangler(ctx); err == nil {
		t.Fatal("relative override")
	}
}
func TestWorkersRecoverActivation(t *testing.T) {
	for _, phase := range []string{"private", "traffic", "live", "drift"} {
		t.Run(phase, func(t *testing.T) {
			m := cfFixture(t)
			m.provision()
			ctx := t.Context()
			m.activationLost = true
			if e := m.p.deploy(ctx, cfTestBundle(t), m.env(), m.save); e == nil || m.enabled {
				t.Fatal("missing fault")
			}
			m.activationLost = false
			m.deployed = phase != "private"
			m.enabled = phase == "live"
			m.wrongVersion = phase == "drift"
			writes := m.writes
			err := m.p.resumeActivation(ctx)
			if phase == "drift" {
				if err == nil || m.enabled || m.writes != writes {
					t.Fatal("conflicting assignment changed")
				}
				return
			}
			if err != nil || !m.enabled {
				t.Fatal("could not resume pinned activation", err)
			}
			want := map[string]int{"private": 2, "traffic": 1, "live": 0}
			if m.writes-writes != want[phase] {
				t.Fatal("unexpected additional writes", m.writes-writes)
			}
		})
	}
}
func TestWorkersRetireAbsentRoute(t *testing.T) {
	m := cfFixture(t)
	m.provision()
	m.worker = false
	if e := m.p.closeForRemoval(t.Context()); e != nil {
		t.Fatal("recorded worker already gone", e)
	}
	m.rebound = true
	if e := m.p.closeForRemoval(t.Context()); e == nil {
		t.Fatal("name rebound")
	}
}
func TestWorkersBackupMissingWorker(t *testing.T) {
	m := cfFixture(t)
	m.provision()
	ctx := t.Context()
	if e := m.p.deploy(ctx, cfTestBundle(t), m.env(), m.save); e != nil {
		t.Fatal(e)
	}
	p := cfInstall{cloudflareProject: *m.p, Stage: "ready"}
	m.worker = false
	if e := p.verifyForOperation(ctx, "backup"); e != nil {
		t.Fatal(e)
	}
	if e := p.verifyForOperation(ctx, "status"); e == nil {
		t.Fatal("missing Worker claimed healthy")
	}
	m.rebound = true
	if e := p.verifyForOperation(ctx, "backup"); e == nil {
		t.Fatal("name rebound")
	}
}
func TestWorkersRegistrationAdvice(t *testing.T) {
	p := cfInstall{cloudflareProject: *cfFixture(t).p}
	if strings.Contains(p.registrationError(cfDrift).Error(), "--resume") {
		t.Fatal("unconfirmed upload")
	}
	p.VersionID = cfTestVersion
	advice := p.registrationError(cfDrift).Error()
	if !strings.Contains(advice, "keep the GitHub App") || !strings.Contains(advice, "--resume --app "+cfTestApp) {
		t.Fatal("missing resume advice")
	}
}
func TestWorkersVersionReceiptFailure(t *testing.T) {
	m := cfFixture(t)
	m.provision()
	failure := errors.New("simulated full disk")
	err := m.p.deploy(t.Context(), cfTestBundle(t), m.env(), func() error { return failure })
	if !errors.Is(err, failure) || !m.uploaded || m.deployed || m.enabled {
		t.Fatal("unrecorded version must stay private")
	}
	install := cfInstall{cloudflareProject: *m.p, Stage: "registered"}
	advice := install.registrationError(err).Error()
	if install.VersionID != "" || strings.Contains(advice, "--resume") || !strings.Contains(advice, "Inspect") {
		t.Fatal("advised resume without a saved version")
	}
	if install.privateWorker(t.Context()) == nil {
		t.Fatal("silently adopted an unrecorded version")
	}
}
