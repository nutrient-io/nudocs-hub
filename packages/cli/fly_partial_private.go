package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
)

var errFlyPrivateApp = errors.New("private GitHub App verification required")

// A private GitHub App may return a structured 404 even to its owner.
// This path only continues a positively identified, staged installation.
// Neither the export nor the operator confirmation can clear a pending
// handoff, authorize a new registration or retire a callback.
func (s *flySetup) verifyStagedApp(ctx context.Context, g githubRegistration) error {
	if g != s.GitHub || !g.valid() || g.State != "registered" || g.Owner != s.Owner || g.Origin != s.plan.origin() || g.Project != "" || !recoverySHA.MatchString(s.Secrets) {
		return errGitHubReceipt
	}
	var app githubApp
	switch githubGet(ctx, "apps/"+g.Slug, &app) {
	case 200:
		if app.ID != g.App || app.Slug != g.Slug || app.Owner.Type != "User" || app.Owner.ID != g.Owner ||
			!app.Created.Equal(g.Created) || strings.TrimSuffix(app.ExternalURL, "/") != g.Origin || vcSHA([]byte(app.ClientID)) != g.ClientDigest {
			return errGitHubReceipt
		}
		if s.confirmPrivate == "" {
			return nil
		}
	case 404:
		if s.confirmPrivate == "" {
			return fmt.Errorf("%w. GitHub returned 404 for the recorded app. Keep the hostname reserved. Check GitHub App ID %d in https://github.com/settings/apps against the original owner, homepage and callback. If it still matches, see FLY.md for NHUB_GITHUB_CREATION_LOG and --confirm-private-callback %s/auth/callback", errFlyPrivateApp, g.App, g.Origin)
		}
	default:
		return fmt.Errorf("%w. Check gh connectivity and account access. Keep the hostname reserved", errFlyPrivateApp)
	}
	if s.confirmPrivate != g.Origin+"/auth/callback" || !g.privateCreation(os.Getenv("NHUB_GITHUB_CREATION_LOG")) || g.deleted(os.Getenv("NHUB_GITHUB_SECURITY_LOG")) {
		return fmt.Errorf("%w. Check the current app in GitHub settings and use a fresh owner-only action:integration.create export as described in FLY.md. If the registration is older than 24 hours or uncertain, keep the hostname reserved and contact the coordinator", errFlyPrivateApp)
	}
	owner, err := githubOwner(ctx, s.plan.admin)
	if err != nil || owner != g.Owner {
		return errGitHubReceipt
	}
	return nil
}

func (g githubRegistration) privateCreation(path string) bool {
	const limit = 1 << 20
	now := time.Now()
	if !filepath.IsAbs(path) || g.Created.After(now) || now.Sub(g.Created) > 24*time.Hour {
		return false
	}
	st, e := os.Lstat(path)
	if e != nil || !st.Mode().IsRegular() || !flyProfilePrivate(st) || st.Size() < 1 || st.Size() > limit {
		return false
	}
	f, e := os.Open(path)
	if e != nil {
		return false
	}
	defer f.Close()
	info, e := f.Stat()
	if e != nil || !os.SameFile(st, info) || !flyProfilePrivate(info) || info.ModTime().Before(g.Created) || info.ModTime().After(now) || now.Sub(info.ModTime()) > 15*time.Minute {
		return false
	}
	raw, e := io.ReadAll(io.LimitReader(f, limit+1))
	defer clear(raw)
	if e != nil || len(raw) > limit || int64(len(raw)) != info.Size() {
		return false
	}
	data := bytes.TrimSpace(raw)
	if len(data) == 0 {
		return false
	}
	var events []json.RawMessage
	if data[0] == '[' {
		if json.Unmarshal(data, &events) != nil {
			return false
		}
	} else {
		for line := range bytes.Lines(data) {
			if line = bytes.TrimSpace(line); len(line) > 0 {
				events = append(events, line)
			}
		}
	}
	matches := 0
	for _, row := range events {
		event, ok := creationFields(row)
		if !ok || string(event["action"]) != `"integration.create"` {
			return false
		}
		var created int64
		if json.Unmarshal(event["created_at"], &created) != nil || created <= 0 || created > now.UnixMilli() {
			return false
		}
		nested := map[string]json.RawMessage{}
		if b, present := event["data"]; present {
			if nested, ok = creationFields(b); !ok {
				return false
			}
		}
		// Personal creation events can use user_id instead of actor_id.
		// Every supplied owner and client value must agree, including nested data.
		var client string
		identified := false
		for _, part := range []map[string]json.RawMessage{event, nested} {
			for _, key := range []string{"actor_id", "user_id"} {
				if b, present := part[key]; present {
					var id int64
					if json.Unmarshal(b, &id) != nil || id != g.Owner {
						return false
					}
					identified = true
				}
			}
			if b, present := part["application_client_id"]; present {
				var id string
				if json.Unmarshal(b, &id) != nil || !manifestCredential.MatchString(id) || (client != "" && client != id) {
					return false
				}
				client = id
			}
		}
		if !identified || client == "" {
			return false
		}
		if vcSHA([]byte(client)) == g.ClientDigest {
			// API metadata is in seconds, security events in milliseconds.
			if created/1000 != g.Created.Unix() {
				return false
			}
			for _, part := range []map[string]json.RawMessage{event, nested} {
				if b, present := part["integration_id"]; present {
					var id int64
					if json.Unmarshal(b, &id) != nil || id != g.App {
						return false
					}
				}
			}
			matches++
		}
	}
	return matches == 1
}

// Reject duplicate JSON keys rather than silently selecting the last
// actor or client. Preserve unneeded fields as opaque JSON.
func creationFields(row []byte) (map[string]json.RawMessage, bool) {
	dec := json.NewDecoder(bytes.NewReader(row))
	if tok, e := dec.Token(); e != nil || tok != json.Delim('{') {
		return nil, false
	}
	out := make(map[string]json.RawMessage)
	for dec.More() {
		tok, e := dec.Token()
		key, ok := tok.(string)
		if e != nil || !ok {
			return nil, false
		}
		key = strings.ToLower(key)
		var value json.RawMessage
		if _, dup := out[key]; dup || dec.Decode(&value) != nil {
			return nil, false
		}
		out[key] = value
	}
	if tok, e := dec.Token(); e != nil || tok != json.Delim('}') || dec.Decode(new(any)) != io.EOF {
		return nil, false
	}
	return out, true
}
