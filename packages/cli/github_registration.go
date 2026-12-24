package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

var (
	githubSlug       = regexp.MustCompile("^[a-z0-9][a-z0-9-]{0,99}$")
	errGitHubReceipt = errors.New("missing, incomplete or inconsistent private GitHub registration receipt. Keep the hostname reserved. Stop and follow GITHUB-RECOVERY.md with the coordinator")
	errGitHubPending = errors.New("GitHub registration may have created a live callback. Keep the hostname reserved. Do not retry or release. Follow GITHUB-RECOVERY.md with the coordinator")
)

type githubApp struct {
	ID          int64
	Slug        string
	Owner       githubAccount
	ClientID    string    `json:"client_id"`
	ExternalURL string    `json:"external_url"`
	Created     time.Time `json:"created_at"`
}

// No secret, client ID, email address, exported events or owner login.
// The same provider deployment lock protects setup, retry and removal.
type githubRegistration struct {
	Origin, Project, State string
	Owner, App             int64
	Slug, ClientDigest     string
	Created                time.Time
}

func (g githubRegistration) path(dir string) string {
	return filepath.Join(dir, "github", strings.TrimPrefix(g.Origin, "https://")+".json")
}

// Permit bounded sender clock skew on creation only. Deletion evidence
// still has to be ordered after GitHub's exact recorded creation time.
const githubCreationSkew = 30 * time.Second

func (g githubRegistration) valid() bool {
	if !manifestAppOrigin.MatchString(g.Origin) || g.Owner <= 0 || (g.Project == "") != strings.HasSuffix(g.Origin, ".fly.dev") {
		return false
	}
	switch g.State {
	case "reserved", "pending":
		return g.App == 0 && g.Slug == "" && g.ClientDigest == "" && g.Created.IsZero()
	case "registered":
		return g.App > 0 && githubSlug.MatchString(g.Slug) && recoverySHA.MatchString(g.ClientDigest) && !g.Created.IsZero() && !g.Created.After(time.Now().Add(githubCreationSkew))
	}
	return false
}

func readGitHubRegistration(dir, origin, project string) (githubRegistration, error) {
	var g githubRegistration
	path := (githubRegistration{Origin: origin}).path(dir)
	if !filepath.IsAbs(dir) || !manifestAppOrigin.MatchString(origin) || privateFlyJSON(filepath.Dir(path), filepath.Base(path), &g, true) != nil || !g.valid() || g.Origin != origin || g.Project != project {
		return githubRegistration{}, errGitHubReceipt
	}
	return g, nil
}

func (g githubRegistration) save(dir string, create bool) error {
	path := g.path(dir)
	folder := filepath.Dir(path)
	if !filepath.IsAbs(dir) || !g.valid() || os.MkdirAll(folder, 0700) != nil || !privateFlyDir(folder) {
		return errGitHubReceipt
	}
	if create {
		if flyNewFile(path, func(w io.Writer) error { return json.NewEncoder(w).Encode(g) }) != nil {
			return errGitHubReceipt
		}
	} else {
		tmp, e := os.CreateTemp(folder, ".registration-")
		if e != nil {
			return errGitHubReceipt
		}
		defer os.Remove(tmp.Name())
		defer tmp.Close()
		if json.NewEncoder(tmp).Encode(g) != nil || tmp.Sync() != nil || tmp.Close() != nil || os.Rename(tmp.Name(), path) != nil {
			return errGitHubReceipt
		}
	}
	current, err := readGitHubRegistration(dir, g.Origin, g.Project)
	if err != nil || current != g {
		return errGitHubReceipt
	}
	return nil
}

func reserveGitHub(dir, origin, project string, owner int64) error {
	return (githubRegistration{Origin: origin, Project: project, Owner: owner, State: "reserved"}).save(dir, true)
}

// Check before any resumed provisioning or import, even with --prepare.
// A previous registered app at awaiting-github must still pass the live
// retirement gate in beginGitHub before any new consent can start.
// Before project creation there is no provider ID. Use a value outside
// the provider ID namespace. Only a saved, still-reserved deployment can
// complete the binding. Never recreate a missing or damaged receipt.
const awaitingProject = "awaiting-project"

func bindProject(dir, origin, project string, owner int64) error {
	if !vcProjectID.MatchString(project) {
		return errGitHubReceipt
	}
	g, err := readGitHubRegistration(dir, origin, awaitingProject)
	if err != nil || g.Owner != owner || g.State != "reserved" {
		return errGitHubReceipt
	}
	g.Project = project
	return g.save(dir, false)
}

func validateGitHubResume(dir, origin, project, stage string, owner int64) error {
	g, err := readGitHubRegistration(dir, origin, project)
	if err != nil && stage == "reserved" && project != "" {
		return bindProject(dir, origin, project, owner)
	}
	if err != nil || g.Owner != owner {
		return errGitHubReceipt
	}
	if g.State == "pending" {
		return errGitHubPending
	}
	switch stage {
	case "reserved", "database", "provisioned", "database-ready":
		if g.State != "reserved" {
			return errGitHubReceipt
		}
	case "awaiting-github":
		return nil
	default:
		if g.State != "registered" {
			return errGitHubReceipt
		}
	}
	return nil
}

// Persist ambiguity before delivering the manifest. An interrupted consent must
// never look like an unused hostname or allow a second untracked app.
func beginGitHub(ctx context.Context, dir, origin, project string, owner int64) (githubRegistration, error) {
	g, err := readGitHubRegistration(dir, origin, project)
	if err != nil || g.Owner != owner {
		return githubRegistration{}, errGitHubReceipt
	}
	if g.State == "pending" {
		return githubRegistration{}, errGitHubPending
	}
	if g.State != "reserved" {
		if err := verifyGitHubRetired(ctx, dir, origin, project, false); err != nil {
			return githubRegistration{}, err
		}
	}
	// A retry can spend time checking the previous registration over gh.
	app, _, _ := strings.Cut(strings.TrimPrefix(origin, "https://"), ".")
	if err := githubConsentWindow(ctx, app); err != nil {
		return githubRegistration{}, err
	}
	g = githubRegistration{Origin: origin, Project: project, Owner: owner, State: "pending"}
	return g, g.save(dir, false)
}

func (g githubRegistration) capture(dir string, app githubApp, clientID string) error {
	if g.State != "pending" || app.Owner.ID != g.Owner || app.Owner.Type != "User" || app.ClientID != clientID || !manifestCredential.MatchString(clientID) || strings.TrimSuffix(app.ExternalURL, "/") != g.Origin {
		return errors.New("GitHub App owner or deployment mismatch. Check the personal account in gh and your browser, inspect the app and keep the hostname reserved")
	}
	g.State, g.App, g.Slug = "registered", app.ID, app.Slug
	g.ClientDigest, g.Created = vcSHA([]byte(clientID)), app.Created.UTC()
	return g.save(dir, false)
}

func existingGitHubApp(ctx context.Context, origin string, owner int64, id string) (githubApp, error) {
	var app githubApp
	slug := os.Getenv("NHUB_GITHUB_APP_SLUG")
	if !githubSlug.MatchString(slug) || githubGet(ctx, "apps/"+slug, &app) != 200 || app.Slug != slug || app.ID <= 0 || app.Owner.Type != "User" || app.Owner.ID != owner || app.ClientID != id || !manifestCredential.MatchString(id) || strings.TrimSuffix(app.ExternalURL, "/") != origin || app.Created.IsZero() {
		return githubApp{}, errors.New("cannot verify the existing GitHub App. Supply NHUB_GITHUB_APP_SLUG for the active gh account and check the homepage and client ID")
	}
	return app, nil
}
