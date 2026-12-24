package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

// Resolve the just-pushed random tag on Fly's own authenticated registry.
// Never write a Docker login, follow a redirect, or include provider output in errors.
func (m *managedFly) resolveCandidate(ctx context.Context, image string) (string, error) {
	fail := errors.New("cannot pin the new Fly registry image; deployment unchanged")
	tag, ok := strings.CutPrefix(image, "registry.fly.io/"+m.App+":")
	if !ok || !flyName.MatchString(m.App) || !regexp.MustCompile("^nhub-[a-f0-9]{24}$").MatchString(tag) {
		return "", fail
	}
	path, e := exec.LookPath("flyctl")
	if e != nil {
		path, e = exec.LookPath("fly")
	}
	if e != nil {
		return "", fail
	}
	ctl := exec.CommandContext(ctx, path, "auth", "token", "-q")
	ctl.Dir = m.Dir
	ctl.Env = flyEnv()
	raw, e := ctl.Output()
	defer clear(raw)
	token := bytes.TrimSpace(raw)
	if e != nil || len(token) == 0 || bytes.ContainsAny(token, "\r\n") {
		return "", fail
	}
	client := http.Client{Timeout: 20 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	manifest := func(ref string) ([]byte, string, error) {
		req, e := http.NewRequestWithContext(ctx, "GET", "https://registry.fly.io/v2/"+m.App+"/manifests/"+ref, nil)
		if e != nil {
			return nil, "", fail
		}
		req.SetBasicAuth("x", string(token))
		req.Header.Set("Accept", "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.docker.distribution.manifest.list.v2+json")
		r, e := client.Do(req)
		if e != nil {
			return nil, "", fail
		}
		defer r.Body.Close()
		payload, e := io.ReadAll(io.LimitReader(r.Body, 4<<20))
		digest := sha256.Sum256(payload)
		actual := "sha256:" + hex.EncodeToString(digest[:])
		if e != nil || r.StatusCode != 200 || actual != r.Header.Get("Docker-Content-Digest") || !json.Valid(payload) {
			return nil, "", fail
		}
		return payload, actual, nil
	}
	b, d, e := manifest(tag)
	if e != nil {
		return "", e
	}
	var item struct {
		Manifests []struct {
			Digest   string
			Platform struct{ OS, Architecture string }
		}
		Config struct{ Digest string }
	}
	if json.Unmarshal(b, &item) != nil {
		return "", fail
	}
	if len(item.Manifests) == 0 {
		if !flyDigestPattern.MatchString(item.Config.Digest) {
			return "", fail
		}
		return d, nil
	}
	child := ""
	for _, x := range item.Manifests {
		if x.Platform.OS == "linux" && x.Platform.Architecture == "amd64" {
			if child != "" || !flyDigestPattern.MatchString(x.Digest) {
				return "", fail
			}
			child = x.Digest
		}
	}
	if child == "" {
		return "", fail
	}
	if _, actual, e := manifest(child); e != nil || actual != child {
		return "", fail
	}
	return child, nil
}
