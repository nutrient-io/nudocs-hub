package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

// This record deliberately has no credential fields. Every operation starts
// from the original scope and provider IDs, never a linked checkout.
type vercelProject struct {
	App, Scope, TeamID, ProjectID, BlobID, NeonID, DeploymentID, DeploymentURL string
	PublishIntent                                                              string        `json:",omitempty"`
	NeonRetireDigest                                                           string        `json:",omitempty"`
	Retirement                                                                 *vcRetirement `json:",omitempty"`
}

var (
	vcScope        = regexp.MustCompile("^[a-z0-9][a-z0-9-]{0,62}$")
	vcTeamID       = regexp.MustCompile("^team_[a-zA-Z0-9_-]{6,128}$")
	vcProjectID    = regexp.MustCompile("^prj_[a-zA-Z0-9_-]{6,128}$")
	vcStoreID      = regexp.MustCompile("^store_[a-zA-Z0-9_-]{6,128}$")
	vcDeploymentID = regexp.MustCompile("^dpl_[a-zA-Z0-9_-]{6,128}$")
	vcBuildURL     = regexp.MustCompile("^https://[a-z0-9-]+[.]vercel[.]app$")
	vcEnvKey       = regexp.MustCompile("^[A-Z][A-Z0-9_]{0,100}$")
	vcAbsent       = errors.New("Vercel object not found")
	vcDrift        = errors.New("Vercel inventory differs from the private receipt. Check the scope, resource IDs, aliases and bindings before proceeding")
)

// 66.1.0 made Blob deletion interactive-only. Check both the pinned
// version and its actual delete-store interface before accepting a new
// installation or disconnecting any resource. Leave read-only access open.
func vcCheckVersion(ctx context.Context, p *vercelProject) error {
	v, err := p.command(ctx, "", nil, "--version")
	if err != nil || strings.TrimSpace(string(v)) != "54.15.1" {
		return errors.New("Marketplace operations require vercel@54.15.1. Set NHUB_VERCEL_CLI to the absolute path of the pilot-local executable")
	}
	return nil
}

func vcCheckCLI(ctx context.Context, p *vercelProject) error {
	const hint = "Vercel Blob automation requires vercel@54.15.1 with blob delete-store --yes. Set NHUB_VERCEL_CLI to the absolute path of the pilot-local executable"
	v, err := p.command(ctx, "", nil, "--version")
	if err != nil {
		return fmt.Errorf("%s: %w", hint, err)
	}
	if strings.TrimSpace(string(v)) != "54.15.1" {
		return errors.New(hint + ". Newer CLIs such as 66.1.0 require interactive Blob deletion")
	}
	_, err = p.command(ctx, "", nil, "blob", "delete-store", "--help")
	if err != nil {
		return errors.New(hint + ". Could not confirm the supported deletion command")
	}
	return nil
}

// Suppress CLI output even on failure. API responses, diagnostic URLs,
// environment files and Vercel error text can all contain secrets.
func (p *vercelProject) command(ctx context.Context, dir string, input []byte, args ...string) ([]byte, error) {
	if !vcScope.MatchString(p.Scope) || !flyName.MatchString(p.App) || len(args) == 0 {
		return nil, vcDrift
	}
	path := os.Getenv("NHUB_VERCEL_CLI")
	if path == "" {
		var err error
		path, err = exec.LookPath("vercel")
		if err != nil {
			return nil, errors.New("install the Vercel CLI and run vercel login")
		}
	}
	if !filepath.IsAbs(path) {
		return nil, errors.New("use an absolute Vercel CLI executable path")
	}
	if dir == "" {
		var err error
		dir, err = os.MkdirTemp("", "nhub-vercel-")
		if err != nil {
			return nil, err
		}
		defer os.RemoveAll(dir)
	}
	budget := 95 * time.Second
	if args[0] == "deploy" || args[0] == "integration" {
		budget = 6 * time.Minute
	}
	limited, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	// Help is local. 54.15.1 tries to resolve a team even for help if
	// passed --scope. Every provider command must still carry the scope.
	blobHelp := slices.Equal(args, []string{"blob", "delete-store", "--help"})
	if !blobHelp {
		args = append(args, "--scope", p.Scope)
	}
	cmd := exec.CommandContext(limited, path, args...)
	cmd.Dir = dir
	for _, env := range os.Environ() {
		key, _, _ := strings.Cut(env, "=")
		if strings.HasPrefix(key, "VERCEL_") || strings.HasPrefix(key, "NOW_") || strings.HasPrefix(key, "NHUB_") || strings.HasPrefix(key, "HUB_") || strings.HasPrefix(key, "GITHUB_") || strings.HasPrefix(key, "FLY_") || strings.HasPrefix(key, "OIDC_") || strings.HasPrefix(key, "PG") || strings.HasPrefix(key, "DATABASE_") || key == "BLOB_READ_WRITE_TOKEN" || key == "NODE_OPTIONS" || key == "SESSION_SECRET" || key == "DEBUG" || key == "CI" {
			continue
		}
		cmd.Env = append(cmd.Env, env)
	}
	cmd.Env = append(cmd.Env, "NO_COLOR=1", "VERCEL_TELEMETRY_DISABLED=1")
	cmd.Stdin = bytes.NewReader(input)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	cmd.WaitDelay = 3 * time.Second
	err := cmd.Run()
	if blobHelp {
		// 54.15.1 writes usage to stderr and exits 2 for --help.
		var exit *exec.ExitError
		if limited.Err() == nil && errors.As(err, &exit) && exit.ExitCode() == 2 &&
			strings.Contains(stderr.String(), "vercel blob delete-store [storeId]") && slices.Contains(strings.Fields(stderr.String()), "--yes") {
			return nil, nil
		}
		return nil, errors.New("unsupported Vercel Blob deletion command")
	}
	if err != nil {
		// The deploy CLI may return a deployment identifier alongside
		// an error. Only the dedicated decoder may use this body.
		if args[0] == "deploy" {
			return stdout.Bytes(), errors.New("Vercel publish interrupted or failed. Inspect the saved project before retrying")
		}
		if limited.Err() != nil {
			return nil, fmt.Errorf("vercel %s timed out or was interrupted. Inspect the named resources before retrying", args[0])
		}
		msg := strings.ToLower(stderr.String() + " " + stdout.String())
		if args[0] == "api" && input == nil && (strings.Contains(msg, "(404)") || strings.Contains(msg, "\"code\":\"not_found\"")) {
			return nil, vcAbsent
		}
		for _, x := range []struct{ match, hint string }{
			{"additional property", "the provider rejected a request property. Upgrade the private CLI before retrying"},
			{"(400)", "provider declined the request. Check the API contract and resource settings"},
			{"(401)", "session expired. Run vercel login"},
			{"(403)", "check the selected Vercel team and resource permissions"},
			{"(429)", "rate limited. Inspect the last resource before retrying"},
			{"terms", "accept the Neon provider terms interactively in Vercel, then inspect the installation"},
			{"payment", "check the account billing requirements. No plan upgrade was requested"},
			{"quota", "check Vercel and Neon free-plan capacity"},
			{"not authorized", "verify the selected Vercel team and login"},
			{"no version is set", "set NHUB_VERCEL_CLI to an absolute Vercel executable for a supported Node version"},
			{"not logged", "run vercel login"},
			{"already exists", "name already in use. Never adopt an existing project or store"},
			{"not found", "check Vercel account and resource availability"},
			{"forbidden", "check project and storage access in the selected team"},
		} {
			if strings.Contains(msg, x.match) {
				return nil, fmt.Errorf("vercel %s failed: %s", args[0], x.hint)
			}
		}
		return nil, fmt.Errorf("vercel %s failed. Inspect resource state in the selected team before retrying", args[0])
	}
	return stdout.Bytes(), nil
}

func (p *vercelProject) api(ctx context.Context, path string, body, output any) error {
	if p.TeamID != "" {
		if !vcTeamID.MatchString(p.TeamID) {
			return vcDrift
		}
		sep := "?"
		if strings.Contains(path, "?") {
			sep = "&"
		}
		path += sep + "teamId=" + p.TeamID
	}
	endpoint, _, _ := strings.Cut(path, "?")
	args := []string{"api", path, "--raw"}
	var data []byte
	var err error
	if body != nil {
		data, err = json.Marshal(body)
		if err != nil {
			return err
		}
		args = append(args, "--method", "POST", "--input", "-")
	}
	out, err := p.command(ctx, "", data, args...)
	if err != nil {
		return fmt.Errorf("Vercel %s: %w", endpoint, err)
	}
	if output != nil && json.Unmarshal(out, output) != nil {
		return errors.New("unexpected Vercel API response. Inspect the exact project before retrying")
	}
	return nil
}

func (p *vercelProject) team(ctx context.Context) error {
	var response struct {
		Teams []struct {
			ID, Slug   string
			Membership struct{ Confirmed bool }
		}
	}
	if err := p.api(ctx, "/v2/teams?limit=100", nil, &response); err != nil {
		return err
	}
	for _, team := range response.Teams {
		if team.Slug == p.Scope && team.Membership.Confirmed && vcTeamID.MatchString(team.ID) && (p.TeamID == "" || p.TeamID == team.ID) {
			p.TeamID = team.ID
			return nil
		}
	}
	return errors.New("could not confirm the Vercel team. Check vercel teams ls and specify its exact scope slug")
}

type vcProjectResponse struct {
	HasDeployments      *bool
	ID, AccountID, Name string
	Link                json.RawMessage
	Targets             struct {
		Production struct {
			ID, URL, ReadyState, Target, TeamID string
			Alias                               []string
		}
	}
}

func (p *vercelProject) unpublished(ctx context.Context, q vcProjectResponse) bool {
	if q.ID != p.ProjectID || q.AccountID != p.TeamID || q.Targets.Production.ID != "" {
		return false
	}
	if q.HasDeployments != nil && *q.HasDeployments {
		return false
	}
	var inventory struct{ Deployments []json.RawMessage }
	e := p.api(ctx, "/v6/deployments?projectId="+p.ProjectID+"&limit=1", nil, &inventory)
	return e == nil && inventory.Deployments != nil && len(inventory.Deployments) == 0
}

func (p *vercelProject) check(ctx context.Context) (vcProjectResponse, error) {
	var q vcProjectResponse
	if !vcProjectID.MatchString(p.ProjectID) || !vcTeamID.MatchString(p.TeamID) {
		return q, vcDrift
	}
	if err := p.api(ctx, "/v10/projects/"+p.ProjectID, nil, &q); err != nil {
		return q, err
	}
	if q.ID != p.ProjectID || q.AccountID != p.TeamID || q.Name != p.App || (len(q.Link) > 0 && string(q.Link) != "null") {
		return q, vcDrift
	}
	return q, nil
}
func (p *vercelProject) checkDomains(ctx context.Context) error {
	var list struct {
		Domains []struct {
			Name, ProjectID, Redirect, GitBranch, CustomEnvironmentID string
			Verified                                                  bool
		}
		Pagination struct{ Next *int64 }
	}
	if err := p.api(ctx, "/v9/projects/"+p.ProjectID+"/domains?limit=100", nil, &list); err != nil {
		return err
	}
	if len(list.Domains) != 1 || list.Pagination.Next != nil {
		return vcDrift
	}
	a := list.Domains[0]
	if a.ProjectID != p.ProjectID || a.Name != p.App+".vercel.app" || a.Redirect != "" || a.GitBranch != "" || a.CustomEnvironmentID != "" || !a.Verified {
		return vcDrift
	}
	return nil
}
func (p *vercelProject) reserve(ctx context.Context) error {
	if p.ProjectID != "" || p.NeonID != "" || p.BlobID != "" || p.DeploymentID != "" || p.DeploymentURL != "" {
		return vcDrift
	}
	if err := p.team(ctx); err != nil {
		return err
	}
	// Project creation is a create-only operation. Never link, import, or adopt.
	var q vcProjectResponse
	if err := p.api(ctx, "/v11/projects", map[string]any{"name": p.App, "framework": nil}, &q); err != nil {
		return err
	}
	if !vcProjectID.MatchString(q.ID) || q.AccountID != p.TeamID || q.Name != p.App {
		return vcDrift
	}
	p.ProjectID = q.ID
	if _, err := p.check(ctx); err != nil {
		return err
	}
	return p.checkDomains(ctx)
}

type vcStore struct {
	ID, Name, OwnerID, Type, Access, Status, ExternalResourceID string
	Product                                                     struct{ Slug string }
	BillingPlan                                                 struct{ ID string }
	TotalConnectedProjects                                      *int
	ProjectsMetadata                                            []struct {
		ProjectID, Name string
		Environments    []string
	}
}

func (p *vercelProject) stores(ctx context.Context) ([]vcStore, error) {
	var result struct{ Stores []vcStore }
	if err := p.api(ctx, "/v1/storage/stores", nil, &result); err != nil {
		return nil, err
	}
	if result.Stores == nil {
		return nil, vcDrift
	}
	return result.Stores, nil
}
func (p *vercelProject) validateStores(stores []vcStore, connected bool) error {
	seen := map[string]bool{}
	for _, s := range stores {
		id := ""
		switch s.Name {
		case p.App + "-db":
			id = p.NeonID
			if s.Type != "integration" || s.Product.Slug != "neon" || s.BillingPlan.ID != "free_v3" {
				return vcDrift
			}
		case p.App + "-blob":
			id = p.BlobID
			if s.Type != "blob" || s.Access != "private" {
				return vcDrift
			}
		default:
			if s.ID == p.NeonID || s.ID == p.BlobID {
				return vcDrift
			}
			for _, m := range s.ProjectsMetadata {
				if m.ProjectID == p.ProjectID {
					return vcDrift
				}
			}
			continue
		}
		if !vcStoreID.MatchString(id) || id != s.ID || s.OwnerID != p.TeamID || seen[id] || s.ProjectsMetadata == nil || len(s.ProjectsMetadata) > 1 {
			return vcDrift
		}
		if s.TotalConnectedProjects == nil || *s.TotalConnectedProjects != len(s.ProjectsMetadata) || (connected && s.Status != "available") {
			return vcDrift
		}
		if len(s.ProjectsMetadata) == 1 {
			m := s.ProjectsMetadata[0]
			if m.ProjectID != p.ProjectID || m.Name != p.App || !slices.Equal(m.Environments, []string{"production"}) {
				return vcDrift
			}
		} else if connected {
			return vcDrift
		}
		seen[id] = true
	}
	if p.NeonID != "" && !seen[p.NeonID] || p.BlobID != "" && !seen[p.BlobID] || connected && (p.NeonID == "" || p.BlobID == "") {
		return vcDrift
	}
	return nil
}
func (p *vercelProject) attach(ctx context.Context, id string) error {
	return p.api(ctx, "/v1/storage/stores/"+id+"/connections", map[string]any{"envVarEnvironments": []string{"production"}, "projectId": p.ProjectID, "type": "integration"}, nil)
}
func (p *vercelProject) provision(ctx context.Context, save func() error) error {
	return p.provisionStorage(ctx, save, false)
}
func (p *vercelProject) provisionNeon(ctx context.Context, save func() error) error {
	if p.BlobID != "" || p.DeploymentURL != "" || p.PublishIntent != "" || p.Retirement != nil || !vcTeamID.MatchString(p.TeamID) {
		return vcDrift
	}
	if err := p.team(ctx); err != nil {
		return err
	}
	return p.provisionStorage(ctx, save, true)
}
func (p *vercelProject) provisionStorage(ctx context.Context, save func() error, neonOnly bool) error {
	if p.DeploymentID != "" || save == nil || (p.NeonID == "" && p.BlobID != "") {
		return vcDrift
	}
	if project, err := p.check(ctx); err != nil {
		return err
	} else if !p.unpublished(ctx, project) {
		return vcDrift
	}
	if err := p.checkDomains(ctx); err != nil {
		return err
	}
	inventory, err := p.stores(ctx)
	if err != nil {
		return err
	}
	if err = p.validateStores(inventory, false); err != nil {
		return err
	}
	// Only resume a store explicitly pinned by a prior checkpoint. When
	// creation returned no ID, a matching name must stop a duplicate run.
	connected := func(id string) bool {
		for _, s := range inventory {
			if s.ID == id && len(s.ProjectsMetadata) == 1 {
				return true
			}
		}
		return false
	}
	if p.NeonID == "" {
		out, err := p.command(ctx, "", nil, "integration", "add", "neon", "--name", p.App+"-db", "--plan", "free_v3", "-m", "region=iad1", "-m", "auth=false", "-m", "realtime=false", "--no-connect", "--no-env-pull", "--no-claim", "--format", "json")
		if err != nil {
			return err
		}
		var db struct {
			Resource    struct{ ID, Name string }
			BillingPlan struct{ ID string }
			Product     struct{ Slug string }
		}
		if json.Unmarshal(out, &db) != nil || !vcStoreID.MatchString(db.Resource.ID) || db.Resource.Name != p.App+"-db" || db.Product.Slug != "neon" {
			return errors.New("unexpected Neon provisioning response. Inspect integration list --all before retrying")
		}
		p.NeonID = db.Resource.ID
		if err = save(); err != nil {
			return err
		}
		if db.BillingPlan.ID != "free_v3" {
			return errors.New("Neon free plan was not confirmed")
		}
	}
	if !connected(p.NeonID) {
		if err = p.attach(ctx, p.NeonID); err != nil {
			return fmt.Errorf("connect Neon to production: %w", err)
		}
	}
	if neonOnly {
		return p.unpublishedNeon(ctx)
	}
	if p.BlobID == "" {
		var blob struct{ Store vcStore }
		if err = p.api(ctx, "/v1/storage/stores/blob", map[string]string{"name": p.App + "-blob", "region": "iad1", "access": "private"}, &blob); err != nil {
			return err
		}
		if !vcStoreID.MatchString(blob.Store.ID) || blob.Store.Name != p.App+"-blob" {
			return errors.New("unexpected Blob provisioning response. Inspect blob list-stores --all before retrying")
		}
		p.BlobID = blob.Store.ID
		if err = save(); err != nil {
			return err
		}
	}
	if !connected(p.BlobID) {
		if err = p.attach(ctx, p.BlobID); err != nil {
			return fmt.Errorf("connect private Blob to production: %w", err)
		}
	}
	return p.storageReady(ctx)
}
func (p *vercelProject) storageReady(ctx context.Context) error {
	for i := 0; i < 5; i++ {
		stores, err := p.stores(ctx)
		if err != nil {
			return err
		}
		if p.validateStores(stores, true) == nil {
			return nil
		}
		if i < 4 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(2 * time.Second):
			}
		}
	}
	return errors.New("could not confirm private Blob and dedicated free Neon storage restricted to production")
}
