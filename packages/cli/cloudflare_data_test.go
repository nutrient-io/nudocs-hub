package main

import (
	"context"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type r2RoundTrip func(*http.Request) (*http.Response, error)

func (r r2RoundTrip) RoundTrip(q *http.Request) (*http.Response, error) { return r(q) }
func TestCloudflareBoundaries(t *testing.T) {
	p := cfInstall{cloudflareProject: *cfFixture(t).p}
	p.Bucket = p.App
	p.BucketCreated = "fixture"
	if !manifestAppOrigin.MatchString(p.workerURL()) || !strings.HasPrefix(p.frames(), "https://xmy-account0123456789abcdef01234567i") {
		t.Fatal("origin binding")
	}
	for _, slug := range []string{"", "-bad", "bad-", "xy.xy", "abcdefghijkl"} {
		p.Subdomain = slug
		if manifestAppOrigin.MatchString(p.workerURL()) || p.valid() {
			t.Fatal(slug)
		}
	}
	p.Subdomain = "my-account"
	raw := []byte("fixture")
	h := vcSHA(raw)
	key := "org/sha256/" + h[:2] + "/" + h[2:4] + "/" + h
	calls := 0
	p.session.client.Transport = r2RoundTrip(func(q *http.Request) (*http.Response, error) {
		calls++
		body := "fixture"
		switch calls {
		case 1:
			if q.URL.Query().Has("cursor") {
				t.Fatal("empty cursor rejected by R2")
			}
			body = `{"success":true,"result":[],"result_info":{"cursor":"more","is_truncated":true}}`
		case 2:
			if q.URL.Query().Get("cursor") != "more" {
				t.Fatal("pagination")
			}
			body = `{"success":true,"result":[{"key":"` + key + `"}],"result_info":{"is_truncated":false}}`
		case 3:
			if q.Header.Get("Accept-Encoding") != "identity" {
				t.Fatal("conditional removal must check the original object")
			}
			if q.Method != "GET" {
				t.Fatal("read before removal")
			}
			body = "changed"
		default:
			t.Fatal("unexpected provider mutation")
		}
		return &http.Response{StatusCode: 200, Header: http.Header{"Etag": []string{"fixture"}}, Body: io.NopCloser(strings.NewReader(body))}, nil
	})
	ctx := context.Background()
	if _, e := p.r2(ctx, nil, "get", "../x"); e == nil {
		t.Fatal("unexpected key")
	}
	if _, e := p.r2(ctx, []byte("different"), "put", key); e == nil {
		t.Fatal("wrong contents")
	}
	list, e := p.r2(ctx, nil, "list")
	if e != nil || string(list) != `["`+key+`"]` {
		t.Fatal("inventory", e)
	}
	if _, e = p.r2(ctx, nil, "retire-object", key); e == nil || calls != 3 {
		t.Fatal("changed file")
	}
}
func TestCloudflareBrokenNode(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "node"), []byte("#!/bin/sh\nexit 42\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	if vcCheckHelper(dir) == nil {
		t.Fatal("broken Node shim reached provisioning")
	}
}
