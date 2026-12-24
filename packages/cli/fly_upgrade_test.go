package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// No external calls. A fake Fly inventory lets a real pending command
// distinguish a fully applied image from a failed or unrelated operation.
func TestFlyUpgradePending(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("requires POSIX shell")
	}
	for _, tc := range []string{"inspect", "original", "candidate", "different", "wrong-confirm", "wrong-app", "malformed", "ledger", "lost-auth", "missing", "new-volume", "drift", "pending-swap", "cordoned", "legacy", "wrong-org", "same-digest", "bad-snapshot", "duplicate", "unresolved", "writable", "symlink"} {
		t.Run(tc, func(t *testing.T) {
			c, m := readinessFixture(t, "15|t|1024")
			var output bytes.Buffer
			c.stdout = &output
			dir := filepath.Join(c.configDir, "deployments")
			path := filepath.Join(dir, m.App+".rollback.json")
			pending := path + ".pending"
			other := "sha256:" + strings.Repeat("b", 64)
			prior := flyRollbackRecord{App: m.App, Org: m.Org, Machine: m.Machine, Volume: m.Volume, From: "sha256:" + strings.Repeat("d", 64), To: m.Digest, Snapshot: "vs_sample"}
			r := flyRollbackRecord{App: m.App, Org: m.Org, Machine: m.Machine, Volume: m.Volume, From: m.Digest, To: other, Snapshot: "vs_7n2Q"}
			if tc == "candidate" {
				r.From, r.To = other, m.Digest
			}
			args := []string{"--pending", "--resolve", "--confirm", m.App}
			switch tc {
			case "inspect":
				args = args[:1]
			case "different":
				r.From = "sha256:" + strings.Repeat("c", 64)
			case "wrong-confirm":
				args[3] = "another"
			case "wrong-app":
				r.App += "-extra"
			case "new-volume":
				r.Volume += "a"
			case "ledger":
				if e := os.WriteFile(filepath.Join(m.Dir, "result"), []byte("15|f|1024"), 0600); e != nil {
					t.Fatal(e)
				}
			case "legacy":
				m.Revision = "other"
			case "cordoned":
				m.Cordoned = true
			case "wrong-org":
				r.Org = "other"
			case "same-digest":
				r.To = m.Digest
			case "bad-snapshot":
				r.Snapshot = ""
			case "duplicate":
				args = append(args, "--confirm", m.App)
			case "unresolved":
				args = args[:2]
			}
			if err := persistRollback(path, prior); err != nil {
				t.Fatal(err)
			}
			if tc != "missing" {
				if err := persistRollback(pending, r); err != nil {
					t.Fatal(err)
				}
			}
			if tc == "malformed" {
				if e := os.WriteFile(pending, []byte("bad"), 0600); e != nil {
					t.Fatal(e)
				}
			}
			if tc == "writable" {
				if e := os.Chmod(pending, 0620); e != nil {
					t.Fatal(e)
				}
			}
			if tc == "symlink" {
				if os.Rename(pending, pending+".real") != nil || os.Symlink(pending+".real", pending) != nil {
					t.Fatal("create pending link")
				}
			}
			var frames struct {
				AppOrigin string
				Docs      map[string]struct {
					Body    string
					Headers map[string]string
				}
			}
			raw, err := flyAssets.ReadFile("flyassets/frames.json")
			if err != nil || json.Unmarshal(raw, &frames) != nil {
				t.Fatal("frames")
			}
			flyHTTP.Transport = rendererTransport(func(q *http.Request) (*http.Response, error) {
				status, body, h := 200, "", http.Header{}
				switch q.URL.Path {
				case "/healthz":
					body = `{"ok":true}`
				case "/api/me":
					if tc != "lost-auth" {
						status = 401
					}
				case "/auth/login":
					status = 302
					h.Set("Location", "https://github.com/login/oauth/authorize?state=test&client_id=test&code_challenge_method=S256&redirect_uri="+m.origin()+"/auth/callback")
				default:
					doc, ok := frames.Docs[q.URL.Path]
					if !ok {
						t.Fatal("unexpected request")
					}
					bind := func(s string) string { return strings.ReplaceAll(s, frames.AppOrigin, m.origin()) }
					for k, v := range doc.Headers {
						h.Set(k, bind(v))
					}
					body = bind(doc.Body)
					if tc == "pending-swap" {
						if e := persistRollback(pending, prior); e != nil {
							t.Fatal(e)
						}
					}
					if tc == "drift" {
						if e := os.WriteFile(filepath.Join(m.Dir, "machines"), []byte("[]"), 0600); e != nil {
							t.Fatal(e)
						}
					}
				}
				return &http.Response{StatusCode: status, Header: h, Body: io.NopCloser(strings.NewReader(body))}, nil
			})
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			err = c.flyUpgrade(ctx, m, "upgrade", args)
			applied := tc == "original" || tc == "candidate"
			ok := applied || tc == "inspect"
			if (err == nil) != ok {
				t.Fatalf("unexpected resolve result: %v", err)
			}
			if tc == "inspect" && !strings.Contains(output.String(), r.From) {
				t.Fatal("inspection omitted previous digest")
			}
			if _, e := os.Lstat(pending); os.IsNotExist(e) != (applied || tc == "missing") {
				t.Fatal("wrong pending state")
			}
			b, e := os.ReadFile(path)
			var stored flyRollbackRecord
			if e != nil || json.Unmarshal(b, &stored) != nil {
				t.Fatal("missing rollback metadata")
			}
			expected := prior
			if tc == "candidate" {
				expected = r
			}
			if stored != expected {
				t.Fatal("incorrect rollback metadata")
			}
			if _, e = os.Stat(filepath.Join(m.Dir, "mutated")); !os.IsNotExist(e) {
				t.Fatal("attempted provider change")
			}
		})
	}
}
