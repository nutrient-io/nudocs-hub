package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

const fictionalHTML = "<!doctype html>\n<h1>Workshop — 40 seats</h1>\n"

func fictionalTemplate() reviewedTemplate {
	return reviewedTemplate{
		ID: "studio/workshop", Creator: "studio", Slug: "workshop", Version: "1.0.0",
		SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte(fictionalHTML))),
		Title:  "Workshop", Goal: "Can 40 guests attend?", Example: "Start with 36 guests.",
		Instructions: "Update attendance and check the total.", License: "Apache-2.0",
		Capabilities: []string{}, Agents: []string{"local-cli"},
		Attribution: templateAttribution{Assets: []templateCredit{}, Fonts: []templateCredit{}, DerivedFrom: []templateCredit{}},
		Preview:     "/template-previews/workshop/", TryIt: "Move the slider.",
	}
}

func TestTemplatesRequireOneExplicitSelection(t *testing.T) {
	item := fictionalTemplate()
	pin := []string{"templates", "prepare", item.ID, "--version", item.Version, "--sha256", item.SHA256}
	for _, args := range [][]string{
		{"templates"}, {"templates", "publish"}, {"templates", "search", "one", "two"},
		{"templates", "preview", item.ID}, {"templates", "preview", item.ID, "--version", item.Version},
		{"templates", "preview", item.ID, "--version", "latest", "--sha256", item.SHA256},
		{"templates", "preview", item.ID, "--version", item.Version, "--sha256", "1234"},
		{"templates", "preview", "../other", "--version", item.Version, "--sha256", item.SHA256},
		append(pin, "-o", "new.html"), append(pin, "--confirm"), append(pin, "--confirm", "-o", "-"),
		append(pin, "--confirm", "-o", "out.html", "--force"),
		append(pin, "--confirm", "-o", "out.html", "--version", "2.0.0"),
		append(pin, "--confirm", "-o", "out.html", "-o", "other.html"),
	} {
		var stdout, stderr bytes.Buffer
		c := &cli{stdout: &stdout, stderr: &stderr, configDir: t.TempDir()}
		if code := c.run(args); code != 2 || stdout.Len() != 0 {
			t.Errorf("%v: exit %d, stdout %s, stderr %s", args, code, &stdout, &stderr)
		}
	}
}

func TestTemplatesPreserveCreditsWithAndWithoutPublicLinks(t *testing.T) {
	t.Setenv("HUB_URL", "")
	t.Setenv("HUB_TOKEN", "")
	item := fictionalTemplate()
	for _, public := range []bool{false, true} {
		t.Run(fmt.Sprintf("public=%t", public), func(t *testing.T) {
			var metadata map[string]any
			if err := json.Unmarshal(jsonBytes(item), &metadata); err != nil {
				t.Fatal(err)
			}
			metadata["attribution"] = map[string]any{
				"assets":      []map[string]string{{"name": "Map symbol", "license": "CC0-1.0"}},
				"fonts":       []map[string]string{{"name": "Display face", "license": "Apache-2.0"}},
				"derivedFrom": []map[string]string{{"name": "Weekend plan", "license": "Apache-2.0"}},
			}
			source := map[string]any{
				"template_id": "orchard/plan", "title": "Garden plan", "version": "2.0.0", "sha256": strings.Repeat("f", 64),
			}
			metadata["original"] = source
			if public {
				metadata["preview_url"] = "https://hub.nudocs.ai" + item.Preview
				source["link"] = "https://hub.nudocs.ai/templates/use/orchard/plan/2.0.0/" + strings.Repeat("f", 64) + "/"
			}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_ = json.NewEncoder(w).Encode(map[string]any{"template": metadata})
			}))
			defer server.Close()
			c, out, errs := testCLI(t, server.URL)
			args := []string{"templates", "preview", item.ID, "--version", item.Version, "--sha256", item.SHA256}
			if code := c.run(args); code != 0 {
				t.Fatalf("preview %d: %s", code, errs)
			}
			for _, want := range []string{"Map symbol (CC0-1.0)", "Display face (Apache-2.0)", "Weekend plan (Apache-2.0)", "Garden plan", "orchard/plan", "2.0.0", strings.Repeat("f", 64)} {
				if !strings.Contains(out.String(), want) {
					t.Errorf("missing credit %q", want)
				}
			}
			if public {
				if !strings.Contains(out.String(), metadata["preview_url"].(string)) || !strings.Contains(out.String(), source["link"].(string)) {
					t.Error("missing approved public link")
				}
			} else if strings.Contains(out.String(), "https://") {
				t.Error("preview invented a public link")
			}
			out.Reset()
			var result struct{ Template map[string]any }
			if code := c.run(append(args, "--json")); code != 0 || json.Unmarshal(out.Bytes(), &result) != nil || !bytes.Equal(jsonBytes(metadata), jsonBytes(result.Template)) {
				t.Fatalf("preview JSON changed the attribution: %s", errs)
			}
		})
	}
}

func TestTemplatesRejectChangedOrIncompatibleSelections(t *testing.T) {
	t.Setenv("HUB_URL", "")
	t.Setenv("HUB_TOKEN", "")
	item := fictionalTemplate()
	for _, tc := range []struct {
		name, field string
		value       any
		want        string
	}{
		{"different template", "template_id", "studio/another", "identity"},
		{"different author", "creator_id", "other", "identity"},
		{"different version", "version", "1.0.1", "changed"},
		{"missing version", "version", nil, "version"},
		{"different digest", "sha256", strings.Repeat("0", 64), "changed"},
		{"unlicensed", "license", "", "license"},
		{"undeclared requirements", "capabilities", nil, "capabilities"},
		{"additional capability", "capabilities", []string{"files"}, "capabilities"},
		{"unsupported agent", "supported_agents", []string{"hosted"}, "agent"},
		{"offsite preview", "preview_path", "https://example.invalid/", "preview"},
		{"offsite preview URL", "preview_url", "https://example.invalid" + item.Preview, "preview URL"},
		{"different preview", "preview_url", "https://hub.nudocs.ai/template-previews/other/", "preview URL"},
		{"missing attribution", "attribution", nil, "attribution"},
		{"missing font rights", "attribution", templateAttribution{Assets: []templateCredit{}, DerivedFrom: []templateCredit{}}, "attribution"},
		{"unknown license", "attribution", templateAttribution{Assets: []templateCredit{{Name: "Sample", License: "unknown"}}}, "license"},
		{"invalid attribution name", "attribution", templateAttribution{Assets: []templateCredit{}, Fonts: []templateCredit{}, DerivedFrom: []templateCredit{{Name: "Bad\x07", License: "Apache-2.0"}}}, "description"},
		{"untrusted link", "original", map[string]string{"template_id": item.ID, "version": item.Version, "sha256": item.SHA256, "title": item.Title, "link": "https://example.invalid/"}, "original"},
		{"terminal control", "title", "Workshop\x1b[2J", "description"},
		{"bad encoding", "content_base64", "$$", "payload"},
		{"empty content", "content_base64", "", "payload"},
		{"not UTF-8", "content_base64", "/w==", "payload"},
		{"different bytes", "content_base64", base64.StdEncoding.EncodeToString([]byte(fictionalHTML + " ")), "SHA-256"},
		{"oversized", "content_base64", base64.StdEncoding.EncodeToString(make([]byte, maxTemplateBytes+1)), "payload"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var meta map[string]any
			if err := json.Unmarshal(jsonBytes(item), &meta); err != nil {
				t.Fatal(err)
			}
			body := map[string]any{"template": meta, "content_base64": base64.StdEncoding.EncodeToString([]byte(fictionalHTML))}
			if tc.field == "content_base64" {
				body[tc.field] = tc.value
			} else {
				meta[tc.field] = tc.value
			}
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_ = json.NewEncoder(w).Encode(body)
			}))
			defer server.Close()
			c, out, errs := testCLI(t, server.URL)
			path := filepath.Join(t.TempDir(), "report.html")
			code := c.run([]string{"templates", "prepare", item.ID, "--version", item.Version, "--sha256", item.SHA256, "--confirm", "-o", path, "--json"})
			if code != 1 || out.Len() != 0 || !strings.Contains(errs.String(), tc.want) {
				t.Fatalf("exit %d, %s", code, errs)
			}
			if _, err := os.Lstat(path); !os.IsNotExist(err) {
				t.Fatal("failed transfer created a file")
			}
		})
	}
}

func TestTemplatesSendOnlySelectionAndNeverOverwrite(t *testing.T) {
	t.Setenv("HUB_URL", "")
	t.Setenv("HUB_TOKEN", "")
	item := fictionalTemplate()
	originalLink := "https://hub.nudocs.ai/templates/use/" + item.ID + "/" + item.Version + "/" + item.SHA256 + "/"
	item.Original = &templateOriginal{item.ID, item.Version, item.SHA256, item.Title, &originalLink}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if r.Method != "POST" || r.URL.RequestURI() != "/api/cli/templates" || r.Header.Get("Authorization") == "" || json.NewDecoder(r.Body).Decode(&body) != nil {
			t.Error("expected one authenticated catalog request")
			w.WriteHeader(400)
			return
		}
		action := body["action"]
		want := map[string]any{"action": action, "template_id": item.ID, "version": item.Version, "sha256": item.SHA256}
		response := map[string]any{"template": item}
		switch action {
		case "search":
			want = map[string]any{"action": "search", "query": "guest count"}
			response = map[string]any{"templates": []reviewedTemplate{item}}
		case "preview":
		case "prepare":
			want["confirmed"] = true
			response["content_base64"] = base64.StdEncoding.EncodeToString([]byte(fictionalHTML))
		default:
			t.Error("unexpected template action")
		}
		if !reflect.DeepEqual(body, want) {
			t.Error("unexpected request fields")
		}
		_ = json.NewEncoder(w).Encode(response)
	}))
	defer server.Close()
	c, out, errs := testCLI(t, server.URL)
	if code := c.run([]string{"templates", "search", "guest count"}); code != 0 || !strings.Contains(out.String(), item.SHA256) {
		t.Fatalf("search %d: %s", code, errs)
	}
	out.Reset()
	if code := c.run([]string{"templates", "preview", item.ID, "--version", item.Version, "--sha256", item.SHA256}); code != 0 || !strings.Contains(out.String(), originalLink) || !strings.Contains(out.String(), item.Example) {
		t.Fatalf("preview %d: %s", code, errs)
	}
	path := filepath.Join(t.TempDir(), "local.html")
	prepare := []string{"templates", "prepare", item.ID, "--version", item.Version, "--sha256", item.SHA256, "--confirm", "--output", path, "--json"}
	out.Reset()
	if code := c.run(prepare); code != 0 || strings.Contains(out.String(), "content_base64") {
		t.Fatalf("save %d: %s", code, errs)
	}
	if got, err := os.ReadFile(path); err != nil || string(got) != fictionalHTML {
		t.Fatalf("wrong bytes, %v", err)
	}
	if err := os.WriteFile(path, []byte("my edits"), 0600); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	if code := c.run(prepare); code != 1 || out.Len() != 0 {
		t.Fatal("overwrote existing file")
	}
	if got, err := os.ReadFile(path); err != nil || string(got) != "my edits" {
		t.Fatalf("local changes lost, %v", err)
	}
}

func TestTemplatesOfflineInspectionIsExplicitAndUnverified(t *testing.T) {
	t.Setenv("HUB_URL", "")
	t.Setenv("HUB_TOKEN", "")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(503)
		_, _ = w.Write([]byte(`{"error":{"code":"unavailable","message":"No catalog"}}`))
	}))
	defer server.Close()
	c, out, errs := testCLI(t, server.URL)
	if code := c.run([]string{"templates", "search"}); code != 1 || out.Len() != 0 || !strings.Contains(errs.String(), "templates inspect") {
		t.Fatalf("expected explicit offline fallback, got %d %s", code, errs)
	}
	path := filepath.Join(t.TempDir(), "local.html")
	if err := os.WriteFile(path, []byte(fictionalHTML), 0600); err != nil {
		t.Fatal(err)
	}
	offline := &cli{configDir: t.TempDir(), stdout: out, stderr: errs, terminal: true,
		startUpdateCheckFn: func(context.Context) <-chan string { t.Fatal("unexpected update check"); return nil },
	}
	if code := offline.run([]string{"templates", "inspect", path, "--json"}); code != 0 {
		t.Fatalf("inspect failed: %s", errs)
	}
	var actual map[string]any
	if err := json.Unmarshal(out.Bytes(), &actual); err != nil {
		t.Fatal(err)
	}
	expected := map[string]any{"verified": false, "bytes": float64(len(fictionalHTML)), "sha256": fictionalTemplate().SHA256, "path": path}
	if !reflect.DeepEqual(actual, expected) {
		t.Fatal("inspection must report only unverified local details")
	}
}
