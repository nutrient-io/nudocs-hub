package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// Persist provider identities only. Wrangler authentication lives in the
// current process and never crosses the receipt boundary.
type cloudflareProject struct {
	App, AccountID, Subdomain, WorkerID, Bucket, HyperdriveID, VersionID string
	BucketCreated, OriginHash                                            string
	session                                                              *cfSession
}

type cfSession struct {
	client *http.Client
	token  string
}

var (
	cfID        = regexp.MustCompile("^[0-9a-f]{32}$")
	cfVersionID = regexp.MustCompile("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
	cfApp       = regexp.MustCompile("^nhub-[0-9a-f]{24}$")
	cfSubdomain = regexp.MustCompile("^[a-z0-9]([a-z0-9-]{0,9}[a-z0-9])?$")
	cfAbsent    = errors.New("Cloudflare resource absent")
	cfDrift     = errors.New("Cloudflare inventory differs from the private receipt. Check the account, Worker, bindings and private storage")
	cfLogin     = errors.New("run wrangler login and check wrangler auth token --json support")
)

func (p *cloudflareProject) valid() bool {
	return cfID.MatchString(p.AccountID) && cfSubdomain.MatchString(p.Subdomain) && cfApp.MatchString(p.App) &&
		(p.WorkerID == "" || cfID.MatchString(p.WorkerID)) &&
		(p.HyperdriveID == "" || cfID.MatchString(p.HyperdriveID)) &&
		(p.VersionID == "" || p.WorkerID != "" && cfVersionID.MatchString(p.VersionID)) &&
		(p.Bucket == "" || p.Bucket == p.App) && (p.Bucket == "") == (p.BucketCreated == "") &&
		(p.HyperdriveID == "") == (p.OriginHash == "")
}

func cfWrangler(ctx context.Context) (*cfSession, error) {
	path := os.Getenv("NHUB_WRANGLER_CLI")
	if path == "" {
		path, _ = exec.LookPath("wrangler")
	}
	if !filepath.IsAbs(path) {
		return nil, errors.New("install Wrangler or set NHUB_WRANGLER_CLI to its absolute path")
	}
	dir, err := os.MkdirTemp("", "nhub-wrangler-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	limited, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	cmd := exec.CommandContext(limited, path, "auth", "token", "--json")
	cmd.Dir = dir
	cmd.WaitDelay = 3 * time.Second
	cmd.Env = []string{"WRANGLER_SEND_METRICS=false", "WRANGLER_HIDE_BANNER=true", "NO_COLOR=1"}
	for _, key := range []string{"HOME", "PATH", "XDG_CONFIG_HOME", "TMPDIR", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SystemRoot", "ASDF_NODEJS_VERSION", "ASDF_DATA_DIR"} {
		if v, ok := os.LookupEnv(key); ok {
			cmd.Env = append(cmd.Env, key+"="+v)
		}
	}
	var auth struct{ Type, Token string }
	raw, err := cmd.Output()
	if err != nil || json.Unmarshal(raw, &auth) != nil || (auth.Type != "oauth" && auth.Type != "api_token") || auth.Token == "" || strings.ContainsAny(auth.Token, " \r\n\t") {
		return nil, cfLogin
	}
	return &cfSession{token: auth.Token, client: &http.Client{
		Timeout:       2 * time.Minute,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, nil
}

// Only account-relative API requests. The caller owns the response body.
// Do not forward credentials to redirects, alternate hosts or a different account.
func (p *cloudflareProject) request(ctx context.Context, method, path string, body io.Reader, headers http.Header) (*http.Response, error) {
	u, err := url.ParseRequestURI(path)
	if !p.valid() || err != nil || !strings.HasPrefix(path, "/") || strings.HasPrefix(path, "//") || strings.ContainsAny(u.Path, "\\%") {
		return nil, cfDrift
	}
	for _, part := range strings.Split(u.Path, "/") {
		if part == "." || part == ".." {
			return nil, cfDrift
		}
	}
	req, err := http.NewRequestWithContext(ctx, method, "https://api.cloudflare.com/client/v4/accounts/"+p.AccountID+path, body)
	if err != nil {
		return nil, cfDrift
	}
	if p.session == nil {
		p.session, err = cfWrangler(ctx)
		if err != nil {
			return nil, err
		}
	}
	if headers != nil {
		req.Header = headers.Clone()
	}
	req.Header.Set("Authorization", "Bearer "+p.session.token)
	resp, err := p.session.client.Do(req)
	if err != nil {
		return nil, errors.New("Cloudflare request interrupted. Check the exact resource before retrying")
	}
	return resp, nil
}

// Never interpolate response bodies, request URLs, or transport errors.
// All can contain secrets or object keys. A generic gateway 404 proves nothing.
func (p *cloudflareProject) api(ctx context.Context, method, path string, input, output any) error {
	var body io.Reader
	headers := http.Header{}
	if input != nil {
		raw, err := json.Marshal(input)
		if err != nil {
			return cfDrift
		}
		body = bytes.NewReader(raw)
		headers.Set("Content-Type", "application/json")
	}
	resp, err := p.request(ctx, method, path, body, headers)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if method == "DELETE" && resp.StatusCode == 204 {
		return nil
	}
	var data struct {
		Success *bool
		Errors  []struct{ Code int }
		Result  json.RawMessage
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil || json.Unmarshal(raw, &data) != nil {
		return fmt.Errorf("unexpected Cloudflare response (HTTP %d)", resp.StatusCode)
	}
	if data.Success == nil || !*data.Success || resp.StatusCode/100 != 2 || len(data.Errors) != 0 {
		code := 0
		if len(data.Errors) > 0 {
			code = data.Errors[0].Code
		}
		if method == "GET" && resp.StatusCode == 404 && data.Success != nil && !*data.Success && len(data.Errors) == 1 {
			switch {
			case strings.HasPrefix(path, "/workers/workers/") && code == 10007:
				return cfAbsent
			case strings.HasPrefix(path, "/r2/buckets/") && code == 10006:
				return cfAbsent
			case strings.HasPrefix(path, "/hyperdrive/configs/") && code != 0 && code != 7003 && code != 7000:
				// Deletion also requires an independent inventory check.
				return cfAbsent
			}
		}
		return fmt.Errorf("Cloudflare %s %s failed (HTTP %d, code %d). Inspect account access and inventory before retrying", method, strings.Split(path, "/")[1], resp.StatusCode, code)
	}
	if output != nil && (string(data.Result) == "null" || json.Unmarshal(data.Result, output) != nil) {
		return cfDrift
	}
	return nil
}

func (p *cloudflareProject) account(ctx context.Context) error {
	var account struct{ Subdomain string }
	if err := p.api(ctx, "GET", "/workers/subdomain", nil, &account); err != nil {
		return err
	}
	if account.Subdomain != p.Subdomain {
		return cfDrift
	}
	return nil
}

type cfBucketInfo struct {
	Name    string
	Created string `json:"creation_date"`
}

func (p *cloudflareProject) verifyBucket(ctx context.Context) error {
	if p.Bucket == "" {
		return cfDrift
	}
	path := "/r2/buckets/" + p.Bucket
	var bucket cfBucketInfo
	if err := p.api(ctx, "GET", path, nil, &bucket); err != nil {
		return err
	}
	if bucket.Name != p.App || bucket.Created != p.BucketCreated {
		return cfDrift
	}
	var managed struct{ Enabled *bool }
	var custom struct{ Domains []json.RawMessage }
	if err := p.api(ctx, "GET", path+"/domains/managed", nil, &managed); err != nil {
		return fmt.Errorf("cannot verify R2 managed domain: %v", err)
	}
	if err := p.api(ctx, "GET", path+"/domains/custom", nil, &custom); err != nil {
		return fmt.Errorf("cannot verify R2 custom domains: %v", err)
	}
	if managed.Enabled == nil || *managed.Enabled || custom.Domains == nil || len(custom.Domains) != 0 {
		return cfDrift
	}
	return nil
}

type cfOrigin struct {
	Scheme   string `json:"scheme"`
	Host     string `json:"host"`
	Port     int    `json:"port"`
	User     string `json:"user"`
	Database string `json:"database"`
	Password string `json:"password,omitempty"`
}

func cfParseOrigin(raw string) (cfOrigin, error) {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") || u.User == nil ||
		u.User.Username() == "" || !strings.HasPrefix(u.Hostname(), "ep-") || !strings.HasSuffix(u.Hostname(), ".neon.tech") ||
		strings.Contains(u.Hostname(), "-pooler.") || (u.Port() != "" && u.Port() != "5432") || len(u.Path) < 2 || strings.Contains(u.Path[1:], "/") {
		return cfOrigin{}, errors.New("expected a direct Neon Postgres connection on port 5432")
	}
	password, _ := u.User.Password()
	if password == "" {
		return cfOrigin{}, cfDrift
	}
	return cfOrigin{"postgres", u.Hostname(), 5432, u.User.Username(), u.Path[1:], password}, nil
}

func (o cfOrigin) digest() string {
	o.Password = ""
	if o.Scheme == "postgresql" {
		o.Scheme = "postgres"
	}
	raw, _ := json.Marshal(o)
	return fmt.Sprintf("%x", sha256.Sum256(raw))
}

type cfHyperdrive struct {
	ID, Name string
	Origin   cfOrigin
	Caching  struct{ Disabled bool }
}

func (p *cloudflareProject) checkHyperdrive(ctx context.Context) error {
	if p.HyperdriveID == "" {
		return cfDrift
	}
	var hd cfHyperdrive
	if err := p.api(ctx, "GET", "/hyperdrive/configs/"+p.HyperdriveID, nil, &hd); err != nil {
		return err
	}
	if hd.ID != p.HyperdriveID || hd.Name != p.App || !hd.Caching.Disabled || hd.Origin.digest() != p.OriginHash {
		return cfDrift
	}
	return nil
}

func (p *cloudflareProject) verifyHyperdrive(ctx context.Context, dbURL string) error {
	origin, err := cfParseOrigin(dbURL)
	if err != nil || origin.digest() != p.OriginHash {
		return cfDrift
	}
	return p.checkHyperdrive(ctx)
}
