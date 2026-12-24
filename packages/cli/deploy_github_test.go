package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"html"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"regexp"
	"strings"
	"testing"
	"time"
)

const testFlyOrigin = "https://nhub-lab.fly.dev"

type manifestTransport func(*http.Request) (*http.Response, error)

func (f manifestTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func manifestFixture() map[string]any {
	return map[string]any{
		"slug": "nhub-test-app", "created_at": time.Now().UTC().Add(-time.Minute),
		"id": 1, "owner": map[string]any{"id": 2, "type": "User"}, "external_url": testFlyOrigin + "/",
		"client_id": rand.Text(), "client_secret": rand.Text(),
		"permissions": map[string]string{"emails": "read", "metadata": "read"},
		"events":      []string{}, "pem": rand.Text(), "webhook_secret": rand.Text(),
	}
}

func manifestResponse(body map[string]any) *http.Response {
	b, _ := json.Marshal(body)
	return &http.Response{StatusCode: 201, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(string(b)))}
}

func confirmGitHubStart(t *testing.T, browser *http.Client, address, setup string) string {
	t.Helper()
	nonce := regexp.MustCompile(`name="confirm" value="([A-Z2-7]{26,})"`).FindStringSubmatch(setup)
	if len(nonce) != 2 || strings.Contains(setup, `name="manifest"`) || strings.Contains(setup, "apps/new?state=") {
		t.Fatal("setup must not deliver GitHub manifest")
	}
	post := func(client *http.Client, origin, payload string, status int) string {
		t.Helper()
		req, err := http.NewRequest("POST", address+"start", strings.NewReader(payload))
		if err != nil {
			t.Fatal("request")
		}
		req.Header.Set("Origin", origin)
		req.Header.Set("Sec-Fetch-Site", "same-origin")
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		res, err := client.Do(req)
		if err != nil {
			t.Fatal("local start")
		}
		defer res.Body.Close()
		b, e := io.ReadAll(res.Body)
		if e != nil || res.StatusCode != status || res.Header.Get("Cache-Control") != "no-store" || res.Header.Get("Referrer-Policy") != "no-referrer" || !strings.Contains(res.Header.Get("Content-Security-Policy"), "frame-ancestors 'none'") {
			t.Fatalf("start response %d expected %d", res.StatusCode, status)
		}
		if status != 200 && strings.Contains(string(b), `name="manifest"`) {
			t.Fatal("unexpected handoff")
		}
		return string(b)
	}
	base := strings.TrimSuffix(address, "/")
	payload := "confirm=" + nonce[1]
	post(browser, "https://example.invalid", payload, 403)
	post(&http.Client{Timeout: 2 * time.Second}, base, payload, 403)
	post(browser, base, "confirm=wrong", 403)
	post(browser, base, payload+"&"+payload, 403)
	form := post(browser, base, payload, 200)
	post(browser, base, payload, 403)
	return form
}

// Simulate the browser with a real loopback listener and a cookie jar.
// All outbound code exchanges go to an in-memory transport.
func TestFlyGitHubHandoff(t *testing.T) {
	jar, _ := cookiejar.New(nil)
	browser := &http.Client{Jar: jar, Timeout: 2 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	code := rand.Text()
	result := manifestFixture()
	calls := 0
	exchange := manifestTransport(func(r *http.Request) (*http.Response, error) {
		calls++
		if r.Method != "POST" || r.URL.String() != "https://api.github.com/app-manifests/"+code+"/conversions" ||
			r.Header.Get("Accept") != "application/vnd.github+json" || r.Header.Get("Authorization") != "" || r.Header.Get("Cookie") != "" {
			t.Fatal("incorrect conversion request")
		}
		return manifestResponse(result), nil
	})
	var address string
	open := func(local string) {
		address = local
		u, err := url.Parse(address)
		if err != nil || u.Hostname() != "127.0.0.1" || u.Scheme != "http" || u.Port() == "" || u.Path != "/" || u.RawQuery != "" || u.Fragment != "" {
			t.Fatal("invalid browser launch address")
		}
		visit := func(client *http.Client, target, host, site string, status int) string {
			t.Helper()
			req, e := http.NewRequest("GET", target, nil)
			if e != nil {
				t.Fatal("invalid local request")
			}
			req.Host = host
			req.Header.Set("Sec-Fetch-Site", site)
			res, e := client.Do(req)
			if e != nil {
				t.Fatal("local browser request failed")
			}
			defer res.Body.Close()
			if status == http.StatusOK {
				cookies := res.Cookies()
				if len(cookies) != 1 || !cookies[0].Secure || !cookies[0].HttpOnly ||
					cookies[0].SameSite != http.SameSiteLaxMode || cookies[0].Path != "/" ||
					cookies[0].Domain != "" || (cookies[0].MaxAge < 0) != (target != local) {
					t.Fatal("expected secure host-only browser binding on setup and expiry")
				}
			}
			referrer := "no-referrer"
			if target == local && status == 200 {
				referrer = "same-origin"
			}
			if res.StatusCode != status || res.Header.Get("Cache-Control") != "no-store" || res.Header.Get("Referrer-Policy") != referrer || !strings.Contains(res.Header.Get("Content-Security-Policy"), "frame-ancestors 'none'") {
				t.Fatalf("invalid local response, HTTP %d (expected %d)", res.StatusCode, status)
			}
			data, e := io.ReadAll(res.Body)
			if e != nil {
				t.Fatal("failed to read local response")
			}
			return string(data)
		}
		visit(browser, local, "other.invalid", "none", 400)
		visit(browser, local, u.Host, "cross-site", 403)
		setup := visit(browser, local, u.Host, "none", 200)
		form := confirmGitHubStart(t, browser, local, setup)
		statePart := regexp.MustCompile(`action="https://github\.com/settings/apps/new\?state=([A-Z2-7]{26,})"`).FindStringSubmatch(form)
		field := regexp.MustCompile(`name="manifest" value="([^"]+)"`).FindStringSubmatch(form)
		if len(statePart) != 2 || len(field) != 2 || !strings.Contains(form, `method="post"`) || !strings.Contains(form, "Continue to GitHub") {
			t.Fatal("missing registration form")
		}
		state := statePart[1]
		var m map[string]any
		if json.Unmarshal([]byte(html.UnescapeString(field[1])), &m) != nil {
			t.Fatal("invalid manifest")
		}
		if m["name"] != "NuDocs Hub lab" {
			t.Fatal("GitHub registration name should identify its Fly app")
		}
		back := local + strings.TrimPrefix(manifestReturn, "/")
		if m["url"] != testFlyOrigin || m["redirect_url"] != back || m["public"] != false || m["request_oauth_on_install"] != false {
			t.Fatal("wrong app origin, return URL, visibility or installation settings")
		}
		callback, _ := json.Marshal(m["callback_urls"])
		perms, _ := json.Marshal(m["default_permissions"])
		hooks, _ := m["hook_attributes"].(map[string]any)
		events, _ := json.Marshal(m["default_events"])
		if string(callback) != `["https://nhub-lab.fly.dev/auth/callback"]` || string(perms) != `{"emails":"read"}` || hooks["active"] != false || string(events) != "[]" {
			t.Fatal("unexpected callback or permissions")
		}
		valid := back + "?state=" + state + "&code=" + code
		other := &http.Client{Timeout: time.Second}
		visit(other, local, u.Host, "none", 403)
		visit(other, valid, u.Host, "cross-site", 400)
		for _, target := range []string{back, back + "?state=wrong&code=" + code, valid + "&state=" + state, valid + "&code=" + code, valid + "&error=denied", back + "?state=" + state + "&code=invalid"} {
			visit(browser, target, u.Host, "cross-site", 400)
		}
		confirmation := visit(browser, valid, u.Host, "cross-site", 200)
		if strings.Contains(confirmation, code) || strings.Contains(confirmation, state) {
			t.Fatal("callback data exposed")
		}
		visit(browser, valid, u.Host, "cross-site", 400)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 16*time.Minute)
	defer cancel()
	var app githubApp
	id, secret, err := flyGitHubHandoff(ctx, testFlyOrigin, open, func() error { return nil }, exchange, &app)
	if err != nil || calls != 1 || id != result["client_id"] || secret != result["client_secret"] || app.Owner.ID != 2 || app.ID != 1 || app.Slug != result["slug"] || app.Created.IsZero() {
		t.Fatal("registration failed")
	}
	if res, e := browser.Get(address); e == nil {
		res.Body.Close()
		t.Fatal("listener still open")
	}
}

func TestFlyGitHubRejectsInvalidInputs(t *testing.T) {
	unexpected := func(string) { t.Fatal("browser must not open") }
	for _, origin := range []string{"", "https://fly.dev", "https://x.fly.dev:443", "https://x.fly.dev/", "https://x.fly.dev@other.invalid", "https://x.fly.dev?a", "https://x.y.fly.dev", "http://x.fly.dev", "https://-x.fly.dev"} {
		if _, _, err := flyGitHubHandoff(t.Context(), origin, unexpected, nil, nil, &githubApp{}); err == nil {
			t.Fatal("accepted invalid origin")
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	_, _, err := flyGitHubHandoff(ctx, testFlyOrigin, func(string) { cancel() }, nil, nil, &githubApp{})
	if err == nil {
		t.Fatal("ignored cancellation")
	}
	if _, _, err = flyGitHubHandoff(ctx, testFlyOrigin, unexpected, nil, nil, &githubApp{}); err == nil {
		t.Fatal("started expired handoff")
	}
}

func TestFlyGitHubConversionRefusesUnsafeResults(t *testing.T) {
	code := rand.Text()
	for _, tc := range []struct {
		name, key string
		value     any
	}{
		{"foreign", "external_url", "https://other.fly.dev"},
		{"slug", "slug", "../user"},
		{"created", "created_at", nil},
		{"owner", "owner", map[string]any{"id": 1, "type": "Organization"}},
		{"public", "public", true},
		{"missing", "client_secret", nil},
		{"bad_id", "client_id", rand.Text() + "\n"},
		{"callback", "callback_urls", []string{testFlyOrigin + "/other"}},
		{"extra", "permissions", map[string]string{"emails": "read", "contents": "read"}},
		{"write", "permissions", map[string]string{"emails": "write"}},
		{"omitted", "permissions", nil},
		{"events", "events", []string{"push"}},
		{"oversize", "extra", strings.Repeat("x", 128<<10)},
		{"redirect", "", nil}, {"error", "", nil}, {"transport", "", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			result := manifestFixture()
			marker := result["client_secret"].(string)
			result[tc.key] = tc.value
			calls := 0
			exchange := manifestTransport(func(*http.Request) (*http.Response, error) {
				calls++
				res := manifestResponse(result)
				switch tc.name {
				case "redirect":
					res.StatusCode = 307
					res.Header.Set("Location", "https://other.invalid/")
				case "error":
					res.StatusCode = 422
				case "transport":
					return nil, errors.New(marker)
				}
				return res, nil
			})
			a, b, e := convertFlyGitHubManifest(t.Context(), testFlyOrigin, code, exchange, &githubApp{})
			if calls != 1 || a != "" || b != "" || e == nil || strings.Contains(e.Error(), code) || strings.Contains(e.Error(), marker) {
				t.Fatal("rejection or redaction failed")
			}
		})
	}
}
