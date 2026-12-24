package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"time"
)

// GitHub's personal security log distinguishes integration.destroy (app
// deletion) from integration_installation.destroy (uninstall). Only read the
// operator's filtered JSON locally. GitHub may nest event fields under data.
type githubDestroyEvent struct {
	Action   string
	ActorID  int64  `json:"actor_id"`
	Created  int64  `json:"created_at"`
	ClientID string `json:"application_client_id"`
	Data     struct {
		ClientID string `json:"application_client_id"`
	} `json:"data"`
}

func (g githubRegistration) deleted(path string) bool {
	const limit = 1 << 20
	if !filepath.IsAbs(path) {
		return false
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || !flyProfilePrivate(info) || info.Size() > limit {
		return false
	}
	f, err := os.Open(path)
	if err != nil {
		return false
	}
	defer f.Close()
	same, err := f.Stat()
	if err != nil || !os.SameFile(info, same) || !flyProfilePrivate(same) {
		return false
	}
	raw, err := io.ReadAll(io.LimitReader(f, limit+1))
	defer clear(raw)
	var events []githubDestroyEvent
	if err != nil || len(raw) > limit {
		return false
	}
	// GitHub's personal JSON export can be one event per line. Parse
	// the entire export before trusting any match, including the last row.
	data := bytes.TrimSpace(raw)
	if len(data) == 0 {
		return false
	}
	if data[0] == '[' {
		if json.Unmarshal(data, &events) != nil {
			return false
		}
	} else {
		for _, line := range bytes.Split(data, []byte{'\n'}) {
			line = bytes.TrimSpace(line)
			if len(line) == 0 {
				continue
			}
			var event githubDestroyEvent
			if line[0] != '{' || json.Unmarshal(line, &event) != nil {
				return false
			}
			events = append(events, event)
		}
	}
	found := false
	for _, event := range events {
		if event.Action != "integration.destroy" || event.ActorID != g.Owner || event.ClientID != "" && event.Data.ClientID != "" && event.ClientID != event.Data.ClientID {
			return false
		}
		id := event.ClientID
		if id == "" {
			id = event.Data.ClientID
		}
		if vcSHA([]byte(id)) != g.ClientDigest {
			continue
		}
		if found || !manifestCredential.MatchString(id) || event.Created < g.Created.UnixMilli() || event.Created > time.Now().UnixMilli() {
			return false
		}
		found = true
	}
	return found
}

func (c *cli) verifyGitHubRetired(ctx context.Context, origin string) error {
	return verifyGitHubRetired(ctx, c.configDir, origin, "", false)
}

func verifyGitHubRetired(ctx context.Context, dir, origin, project string, unpublished bool) error {
	g, err := readGitHubRegistration(dir, origin, project)
	if err != nil {
		return err
	}
	if unpublished && project != "" && g.State == "reserved" {
		return nil // No handoff ever started on this exact unpublished project.
	}
	if g.State != "registered" {
		return errGitHubReceipt
	}
	if !g.deleted(os.Getenv("NHUB_GITHUB_SECURITY_LOG")) {
		return errors.New("GitHub App deletion unverified. Keep the hostname reserved. Export only action:integration.destroy from the owner's GitHub security log as JSON. Set NHUB_GITHUB_SECURITY_LOG to its absolute owner-only file path (chmod 600). The original client ID, actor and timestamp must match")
	}
	owner, err := githubUser(ctx)
	if err != nil || owner != g.Owner {
		return errors.New("cannot confirm the original personal GitHub App owner. Check the active gh account")
	}
	// An app can be private, transferred or renamed. A missing slug alone
	// never proves deletion, even for an authenticated request.
	if githubGet(ctx, "apps/"+g.Slug, new(githubApp)) != 404 {
		return errors.New("GitHub App still visible or status uncertain. Keep the hostname reserved and inspect GitHub Developer settings")
	}
	return nil
}
