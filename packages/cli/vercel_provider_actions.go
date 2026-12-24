package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

func (p *vercelProject) linkDir() (string, error) {
	if !vcProjectID.MatchString(p.ProjectID) || !vcTeamID.MatchString(p.TeamID) || !flyName.MatchString(p.App) {
		return "", vcDrift
	}
	dir, e := os.MkdirTemp("", "nhub-project-")
	if e != nil {
		return "", e
	}
	b, _ := json.Marshal(map[string]string{"orgId": p.TeamID, "projectId": p.ProjectID, "projectName": p.App})
	holder := filepath.Join(dir, ".vercel")
	if e = os.Mkdir(holder, 0700); e == nil {
		e = os.WriteFile(filepath.Join(holder, "project.json"), b, 0600)
	}
	if e != nil {
		os.RemoveAll(dir)
		return "", e
	}
	return dir, nil
}

// Parse only the integration-provided values. Never source a downloaded
// dotenv file, echo a value, or pass project credentials as process arguments.
func (p *vercelProject) readCredentials(data []byte) (string, string, error) {
	return p.parseProviderEnv(data, false)
}
func (p *vercelProject) parseProviderEnv(data []byte, blobOnly bool) (string, string, error) {
	fail := errors.New("production credentials absent or inconsistent. Check the private Blob and Neon production connections")
	values := make(map[string]string)
	for _, line := range strings.Split(string(data), "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(line), "=")
		if !ok || (k != "DATABASE_URL_UNPOOLED" && k != "BLOB_READ_WRITE_TOKEN" && k != "PGHOST_UNPOOLED") {
			continue
		}
		if _, exists := values[k]; exists {
			return "", "", fail
		}
		if strings.HasPrefix(v, "\"") {
			var e error
			v, e = strconv.Unquote(v)
			if e != nil {
				return "", "", fail
			}
		} else if len(v) >= 2 && v[0] == '\'' && v[len(v)-1] == '\'' {
			v = v[1 : len(v)-1]
		}
		if v == "" || strings.ContainsAny(v, "\x00\r\n") {
			return "", "", fail
		}
		values[k] = v
	}
	raw, token := values["DATABASE_URL_UNPOOLED"], values["BLOB_READ_WRITE_TOKEN"]
	prefix := "vercel_blob_rw_" + strings.TrimPrefix(p.BlobID, "store_") + "_"
	if p.BlobID == "" && token != "" {
		return "", "", fail
	}
	if (blobOnly || p.BlobID != "") && (!vcStoreID.MatchString(p.BlobID) || !strings.HasPrefix(token, prefix) || len(token) <= len(prefix)) {
		return "", "", fail
	}
	if blobOnly {
		return "", token, nil
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") || u.User == nil || !strings.HasSuffix(u.Hostname(), ".neon.tech") || strings.Contains(u.Hostname(), "-pooler.") || u.Path == "" || u.Fragment != "" {
		return "", "", fail
	}
	if name := values["PGHOST_UNPOOLED"]; name != "" && name != u.Hostname() {
		return "", "", fail
	}
	if pass, ok := u.User.Password(); !ok || pass == "" {
		return "", "", fail
	}
	return raw, token, nil
}

func (p *vercelProject) credentials(ctx context.Context) (string, string, error) {
	if _, e := p.check(ctx); e != nil {
		return "", "", e
	}
	if e := p.storageReady(ctx); e != nil {
		return "", "", e
	}
	return p.pullProviderEnv(ctx, false)
}
func (p *vercelProject) pullProviderEnv(ctx context.Context, blobOnly bool) (string, string, error) {
	dir, e := p.linkDir()
	if e != nil {
		return "", "", e
	}
	defer os.RemoveAll(dir)
	file := filepath.Join(dir, ".env.production.local")
	for attempt := 0; attempt < 4; attempt++ {
		if _, e = p.command(ctx, dir, nil, "env", "pull", ".env.production.local", "--environment", "production", "--yes"); e != nil {
			return "", "", e
		}
		info, err := os.Lstat(file)
		if err != nil || !info.Mode().IsRegular() || info.Size() > 2<<20 {
			return "", "", errors.New("expected a private Vercel environment export")
		}
		if e = os.Chmod(file, 0600); e != nil {
			return "", "", e
		}
		data, err := os.ReadFile(file)
		if err != nil {
			return "", "", err
		}
		if err = os.Remove(file); err != nil {
			clear(data)
			return "", "", err
		}
		db, token, err := p.parseProviderEnv(data, blobOnly)
		clear(data)
		if err == nil {
			return db, token, nil
		}
		if attempt == 3 {
			return "", "", err
		}
		select {
		case <-ctx.Done():
			return "", "", ctx.Err()
		case <-time.After(3 * time.Second):
		}
	}
	return "", "", vcDrift
}

func (p *vercelProject) configure(ctx context.Context, env map[string]string) error {
	if _, e := p.check(ctx); e != nil {
		return e
	}
	if e := p.checkDomains(ctx); e != nil {
		return e
	}
	if e := p.storageReady(ctx); e != nil {
		return e
	}
	if len(env) == 0 {
		return errors.New("no production settings supplied")
	}
	names := make([]string, 0, len(env))
	for key, value := range env {
		if !vcEnvKey.MatchString(key) || value == "" || strings.ContainsAny(value, "\x00\r\n") || strings.HasPrefix(key, "DATABASE_URL") || strings.HasPrefix(key, "BLOB_READ_WRITE") || strings.HasPrefix(key, "VERCEL_") {
			return errors.New("unexpected Vercel production setting")
		}
		names = append(names, key)
	}
	sort.Strings(names)
	dir, err := p.linkDir()
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	q, err := p.check(ctx)
	if err != nil || q.Targets.Production.ID != "" {
		return vcDrift
	}
	for _, key := range names {
		args := []string{"env", "add", key, "production", "--yes", "--force"}
		if strings.Contains(key, "SECRET") || strings.HasSuffix(key, "_TOKEN") || strings.HasSuffix(key, "_KEY") {
			args = append(args, "--sensitive")
		}
		if _, err := p.command(ctx, dir, []byte(env[key]), args...); err != nil {
			return fmt.Errorf("set production %s: %w", key, err)
		}
	}
	return nil
}

// Deploy a private copy of just the prebuilt outputs, without including the
// calling checkout, test material, local credentials or other project links.
func (p *vercelProject) deploy(ctx context.Context, outputDir string) error {
	if !recoverySHA.MatchString(p.PublishIntent) || p.DeploymentID != "" || p.DeploymentURL != "" || p.Retirement != nil || p.BlobID == "" || p.NeonID == "" {
		return vcDrift
	}
	if q, e := p.check(ctx); e != nil {
		return e
	} else if !p.unpublished(ctx, q) {
		return vcDrift
	}
	if e := p.checkDomains(ctx); e != nil {
		return e
	}
	if e := p.storageReady(ctx); e != nil {
		return e
	}
	dir, err := p.linkDir()
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	src := filepath.Join(outputDir, ".vercel", "output")
	if st, e := os.Lstat(filepath.Join(src, "config.json")); e != nil || !st.Mode().IsRegular() {
		return errors.New("expected prebuilt .vercel/output/config.json")
	}
	if err = os.CopyFS(filepath.Join(dir, ".vercel", "output"), os.DirFS(src)); err != nil {
		return errors.New("could not copy prebuilt Vercel output")
	}
	b, err := p.command(ctx, dir, nil, "deploy", "--prod", "--prebuilt", "--yes", "--format", "json", "--meta", "nhubPublish="+p.PublishIntent)
	type result struct{ ID, URL, ReadyState, Target string }
	var record struct {
		result
		Deployment *result
	}
	if json.Unmarshal(b, &record) != nil {
		if err != nil {
			return err
		}
		return errors.New("could not read Vercel deployment confirmation")
	}
	d := record.result
	if record.Deployment != nil {
		d = *record.Deployment
	}
	if vcDeploymentID.MatchString(d.ID) {
		p.DeploymentID = d.ID
		if vcBuildURL.MatchString(d.URL) {
			p.DeploymentURL = d.URL
		}
	}
	// The caller saves any returned ID before considering readiness.
	if err != nil {
		return err
	}
	if p.DeploymentID == "" {
		return errors.New("no deployment ID in provider response")
	}
	return nil
}
func (p *vercelProject) verifyAlias(ctx context.Context) error {
	if !vcDeploymentID.MatchString(p.DeploymentID) || !vcBuildURL.MatchString(p.DeploymentURL) {
		return vcDrift
	}
	q, err := p.check(ctx)
	if err != nil {
		return err
	}
	d := q.Targets.Production
	if d.ID != p.DeploymentID || d.ReadyState != "READY" || d.TeamID != p.TeamID || d.Target != "production" || "https://"+d.URL != p.DeploymentURL {
		return vcDrift
	}
	var a struct{ Alias, ProjectID, DeploymentID, Redirect string }
	if err = p.api(ctx, "/v4/aliases/"+p.App+".vercel.app", nil, &a); err != nil {
		return err
	}
	if a.Alias != p.App+".vercel.app" || a.ProjectID != p.ProjectID || a.DeploymentID != p.DeploymentID || a.Redirect != "" {
		return vcDrift
	}
	return nil
}
func (p *vercelProject) verify(ctx context.Context) error {
	if !vcTeamID.MatchString(p.TeamID) || !vcProjectID.MatchString(p.ProjectID) {
		return vcDrift
	}
	if err := p.team(ctx); err != nil {
		return err
	}
	if err := p.verifyAlias(ctx); err != nil {
		return err
	}
	if err := p.checkDomains(ctx); err != nil {
		return err
	}
	return p.storageReady(ctx)
}

func (p *vercelProject) waitStoreGone(ctx context.Context, id string) error {
	for i := 0; i < 10; i++ {
		current, err := p.stores(ctx)
		if err != nil {
			return err
		}
		present := false
		for _, s := range current {
			if s.ID == id {
				present = true
			}
		}
		if !present {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(3 * time.Second):
		}
	}
	return errors.New("could not confirm removal of dedicated storage")
}
