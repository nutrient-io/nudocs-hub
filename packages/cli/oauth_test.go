package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gofrs/flock"
)

func TestManagedOAuthLoopbackAndRefresh(t *testing.T) {
	const testOrigin = "https://hub.example.test"
	var redirect, pkce string
	var refreshes int
	mux := http.NewServeMux()
	server := httptest.NewServer(mux)
	defer server.Close()
	mux.HandleFunc("GET /.well-known/oauth-authorization-server", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(oauthEndpoints{server.URL, server.URL + "/authorize", server.URL + "/token", server.URL + "/register"})
	})
	mux.HandleFunc("POST /register", func(w http.ResponseWriter, r *http.Request) {
		var m struct {
			Redirects []string `json:"redirect_uris"`
			Auth      string   `json:"token_endpoint_auth_method"`
		}
		if err := json.NewDecoder(r.Body).Decode(&m); err != nil || len(m.Redirects) != 1 || m.Auth != "none" {
			t.Error("expected registration of a public loopback client")
			w.WriteHeader(400)
			return
		}
		redirect = m.Redirects[0]
		_, _ = w.Write([]byte(`{"client_id":"test-cli"}`))
	})
	mux.HandleFunc("POST /token", func(w http.ResponseWriter, r *http.Request) {
		if r.FormValue("client_id") != "test-cli" || r.FormValue("resource") != testOrigin+oauthResourcePath {
			t.Error("missing the registered client or CLI resource")
		}
		switch r.FormValue("grant_type") {
		case "authorization_code":
			verifier := sha256.Sum256([]byte(r.FormValue("code_verifier")))
			if base64.RawURLEncoding.EncodeToString(verifier[:]) != pkce ||
				r.FormValue("code") != "valid-code" || r.FormValue("redirect_uri") != redirect {
				t.Error("incorrect PKCE or code exchange")
			}
			_, _ = w.Write([]byte(`{"access_token":"oauth:initial","refresh_token":"refresh-one","token_type":"Bearer","expires_in":900}`))
		case "refresh_token":
			refreshes++
			if r.FormValue("refresh_token") != "refresh-one" {
				t.Error("incorrect refresh token")
			}
			_, _ = w.Write([]byte(`{"access_token":"oauth:refreshed","refresh_token":"refresh-two","token_type":"Bearer","expires_in":900}`))
		default:
			t.Error("unexpected grant type")
		}
	})

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cfg, err := authorizeOAuth(ctx, server.URL, testOrigin, nil, func(address string) {
		u, err := url.Parse(address)
		if err != nil {
			t.Fatal(err)
		}
		q := u.Query()
		if q.Get("code_challenge_method") != "S256" || q.Get("redirect_uri") != redirect ||
			q.Get("resource") != testOrigin+oauthResourcePath || !strings.HasPrefix(redirect, "http://127.0.0.1:") {
			t.Fatal("incorrect authorization request")
		}
		pkce = q.Get("code_challenge")
		for _, callback := range []struct {
			state  string
			status int
		}{{"wrong-state", 400}, {q.Get("state"), 200}} {
			res, err := oauthHTTP.Get(redirect + "?code=valid-code&state=" + url.QueryEscape(callback.state))
			if err != nil {
				t.Fatal(err)
			}
			_ = res.Body.Close()
			if res.StatusCode != callback.status {
				t.Fatalf("callback returned %d, want %d", res.StatusCode, callback.status)
			}
		}
	})
	if err != nil || cfg.OAuth == nil || cfg.Token != "oauth:initial" || cfg.OAuth.RefreshToken != "refresh-one" {
		t.Fatalf("authorization failed: %v", err)
	}
	cfg, err = refreshOAuth(ctx, server.URL, cfg)
	if err != nil || cfg.OAuth == nil || cfg.Token != "oauth:refreshed" || cfg.OAuth.RefreshToken != "refresh-two" || refreshes != 1 {
		t.Fatalf("refresh failed: %v", err)
	}
}

func TestOAuthAPIPath(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/cli/items" || r.URL.Query().Get("limit") != "2" ||
			r.Header.Get("Authorization") != "Bearer oauth:sample" || r.Header.Get("Accept") != "application/json" {
			t.Error("wrong OAuth API request")
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer server.Close()
	res, err := send(config{URL: server.URL, Token: "oauth:sample", OAuth: &oauthSession{}}, "GET", "/api/items?limit=2", payload{}, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
}

func TestDynamicOAuthDiscoveryRFC9728(t *testing.T) {
	mux := http.NewServeMux()
	server := httptest.NewServer(mux)
	defer server.Close()

	mux.HandleFunc("GET /.well-known/oauth-protected-resource/api/cli", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(protectedResourceMeta{
			Resource:             server.URL + "/api/cli",
			AuthorizationServers: []string{server.URL},
		})
	})

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	wwwAuth := `Bearer resource_metadata="` + server.URL + `/.well-known/oauth-protected-resource/api/cli"`
	issuer, err := discoverOAuthIssuer(ctx, server.URL, wwwAuth, nil)
	if err != nil {
		t.Fatalf("discoverOAuthIssuer failed: %v", err)
	}
	if issuer != server.URL {
		t.Fatalf("got issuer %q, want %q", issuer, server.URL)
	}
}

func TestDeviceLoginAndTokenLogin(t *testing.T) {
	t.Setenv("HUB_NO_BROWSER", "1")
	const fakeToken = "aht.tok_0123456789abcdefghijklm.secretsecretsecretsecretsecretsecretsecret0"
	polls := 0
	mux := http.NewServeMux()
	server := httptest.NewServer(mux)
	defer server.Close()

	mux.HandleFunc("POST /api/device/start", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(deviceStartResponse{
			DeviceCode:              "devcode-0123456789abcdef0123456789abcdef",
			UserCode:                "ABCD-EFGH",
			VerificationURI:         server.URL + "/device",
			VerificationURIComplete: server.URL + "/device?code=ABCD-EFGH",
			ExpiresIn:               60,
			Interval:                1,
			Scopes:                  []string{"read", "publish"},
		})
	})
	mux.HandleFunc("POST /api/device/poll", func(w http.ResponseWriter, _ *http.Request) {
		polls++
		if polls == 1 {
			_ = json.NewEncoder(w).Encode(devicePollResponse{Status: "pending", Interval: 1})
			return
		}
		_ = json.NewEncoder(w).Encode(devicePollResponse{
			Status: "approved",
			Token:  fakeToken,
			Name:   "test-cli",
			Scopes: []string{"read", "publish"},
		})
	})
	mux.HandleFunc("GET /api/cli/me", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+fakeToken {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = w.Write([]byte(`{"type":"agent","agent":{"name":"test-cli"},"scopes":["read","publish"],"acts_for":{"email":"alice@example.test","name":"Alice"}}`))
	})

	// 1. C14: command-line token arguments are strictly refused
	var out, errOut bytes.Buffer
	c := &cli{stdout: &out, stderr: &errOut, configDir: t.TempDir()}
	if err := c.login([]string{"--token=" + fakeToken, "--url", server.URL}); err == nil {
		t.Fatal("expected --token=<secret> on argv to be refused (C14)")
	}
	if err := c.login([]string{fakeToken}); err == nil {
		t.Fatal("expected bare aht.* token on argv to be refused (C14)")
	}

	// 2. Device login flow polls and stores token cleanly
	out.Reset()
	errOut.Reset()
	if err := c.login([]string{"--device", "--url", server.URL}); err != nil {
		t.Fatalf("device login failed: %v", err)
	}
	if !strings.Contains(out.String(), "Logged in to "+server.URL) {
		t.Fatalf("unexpected stdout: %q", out.String())
	}

	// 3. Token login via HUB_TOKEN env var requires explicit --url or HUB_URL (zero outbound requests without it)
	t.Setenv("HUB_TOKEN", fakeToken)
	t.Setenv("HUB_URL", "")
	out.Reset()
	errOut.Reset()
	cMissingURL := &cli{stdout: &out, stderr: &errOut, configDir: t.TempDir()}
	if err := cMissingURL.login([]string{"--token"}); err == nil {
		t.Fatal("expected --token without --url/HUB_URL to fail before sending token")
	}

	// 4. Blank or separator-only --scopes is rejected before discovery/network
	if err := cMissingURL.login([]string{"--device", "--url", server.URL, "--scopes", ""}); err == nil {
		t.Fatal("expected empty --scopes to be rejected")
	}
	if err := cMissingURL.login([]string{"--device", "--url", server.URL, "--scopes", " , "}); err == nil {
		t.Fatal("expected separator-only --scopes to be rejected")
	}
	if err := cMissingURL.login([]string{"--url", server.URL, "--scopes", "read,,publish"}); err == nil {
		t.Fatal("expected malformed --scopes to be rejected")
	}

	// 5. Token login with explicit --url succeeds
	out.Reset()
	errOut.Reset()
	c2 := &cli{stdout: &out, stderr: &errOut, configDir: t.TempDir()}
	if err := c2.login([]string{"--token", "--url", server.URL}); err != nil {
		t.Fatalf("token login failed: %v", err)
	}
	if !strings.Contains(out.String(), "Logged in to "+server.URL) {
		t.Fatalf("unexpected stdout: %q", out.String())
	}
}

func TestOAuthUnavailableFallbackIncludesSelfHostedOrigin(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == oauthProbePath {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer server.Close()

	var out, errOut bytes.Buffer
	c := &cli{stdout: &out, stderr: &errOut, configDir: t.TempDir()}
	err := c.login([]string{"--url", server.URL + "/"})
	if err == nil {
		t.Fatal("expected OAuth login against non-OAuth self-hosted Hub to fail")
	}
	msg := err.Error()
	wantDevice := "nhub login --device --url " + server.URL
	wantToken := "nhub login --token --url " + server.URL
	if !strings.Contains(msg, wantDevice) || !strings.Contains(msg, wantToken) {
		t.Fatalf("fallback guidance lost self-hosted origin:\n  got:  %q\n  want: %q and %q", msg, wantDevice, wantToken)
	}
}

func TestIPv6OriginErrorCommandsAreShellQuoted(t *testing.T) {
	// 1. Token login with missing HUB_TOKEN / empty stdin quotes IPv6 origin for zsh:
	t.Setenv("HUB_TOKEN", "")
	var out, errOut bytes.Buffer
	c := &cli{stdout: &out, stderr: &errOut, configDir: t.TempDir()}
	err := c.login([]string{"--token", "--url", "http://[::1]:3000"})
	if err == nil {
		t.Fatal("expected empty --token login to fail")
	}
	wantTokenHint := `echo "$HUB_TOKEN" | nhub login --token --url 'http://[::1]:3000'`
	if !strings.Contains(err.Error(), wantTokenHint) {
		t.Fatalf("token-login hint not shell-quoted:\n  got:  %q\n  want: %q", err.Error(), wantTokenHint)
	}

	// 2. OAuth unavailable, OAuth discovery failure, and device expiry quote IPv6 origin AND
	//    preserve explicit read-only `--scopes read` for self-hosted logins (Loop 33 P2 #10):
	t.Setenv("HUB_NO_BROWSER", "1")
	ln, lnErr := net.Listen("tcp6", "[::1]:0")
	if lnErr != nil {
		t.Skipf("IPv6 loopback unavailable in test environment: %v", lnErr)
	}
	var srvURL string
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/device/start":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"device_code":"dev-1","user_code":"ABCD-EFGH","verification_uri":"`+srvURL+`/device","expires_in":30,"interval":1}`)
		case "/api/device/poll":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"status":"expired"}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	srv.Listener = ln
	srv.Start()
	srvURL = srv.URL
	defer srv.Close()

	quoted := "'" + srv.URL + "'"
	wantReadOnlyDevice := "nhub login --device --url " + quoted + " --scopes read"
	wantToken := "nhub login --token --url " + quoted

	err = c.login([]string{"--url", srv.URL, "--scopes", "read"})
	if err == nil {
		t.Fatal("expected OAuth unavailable error on IPv6 server")
	}
	if !strings.Contains(err.Error(), wantReadOnlyDevice) || !strings.Contains(err.Error(), wantToken) {
		t.Fatalf("OAuth unavailable hint lost origin or scopes:\n  got:  %q\n  want: %q and %q", err.Error(), wantReadOnlyDevice, wantToken)
	}

	_, discErr := discoverOAuthIssuer(context.Background(), srv.URL, `Bearer realm="hub"`, []string{"read"})
	if discErr == nil {
		t.Fatal("expected OAuth discovery error on IPv6 server")
	}
	if !strings.Contains(discErr.Error(), wantReadOnlyDevice) || !strings.Contains(discErr.Error(), wantToken) {
		t.Fatalf("OAuth discovery hint lost origin or scopes:\n  got:  %q\n  want: %q and %q", discErr.Error(), wantReadOnlyDevice, wantToken)
	}

	devErr := c.login([]string{"--device", "--url", srv.URL, "--scopes", "read"})
	if devErr == nil {
		t.Fatal("expected expired device login error on IPv6 server")
	}
	if !strings.Contains(devErr.Error(), wantReadOnlyDevice) {
		t.Fatalf("device expiry hint lost origin or scopes:\n  got:  %q\n  want: %q", devErr.Error(), wantReadOnlyDevice)
	}
}

func TestSavedScopesPreservedOnExpiredLoginAndRefreshFailure(t *testing.T) {
	t.Setenv("HUB_URL", "")
	t.Setenv("HUB_TOKEN", "")
	ln, lnErr := net.Listen("tcp6", "[::1]:0")
	if lnErr != nil {
		t.Skipf("IPv6 loopback unavailable in test environment: %v", lnErr)
	}
	var rejectMe bool
	var failDiscovery bool
	var srvURL string
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/cli/me":
			if rejectMe {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = io.WriteString(w, `{"error":{"code":"unauthorized","message":"token expired"}}`)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"type":"agent","agent":{"name":"RO CLI","kind":"delegated"},"acts_for":{"email":"ro@example.test"},"scopes":["read"]}`)
		case "/.well-known/oauth-authorization-server":
			if failDiscovery {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = io.WriteString(w, `{"error":"unavailable"}`)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(oauthEndpoints{
				Issuer:        srvURL,
				Authorization: srvURL + "/authorize",
				Token:         srvURL + "/token",
				Registration:  srvURL + "/register",
			})
		case "/token":
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"invalid_grant"}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	srv.Listener = ln
	srv.Start()
	srvURL = srv.URL
	defer srv.Close()

	cfgDir := t.TempDir()
	var out, errOut bytes.Buffer
	c := &cli{stdout: &out, stderr: &errOut, configDir: cfgDir}
	if err := c.validateLogin(config{URL: srvURL, Token: "aht.saved.token"}, nil); err != nil {
		t.Fatalf("validateLogin failed: %v", err)
	}
	stored, err := c.readConfig(true)
	if err != nil || stored == nil {
		t.Fatalf("readConfig failed: %v", err)
	}
	if strings.Join(stored.Scopes, ",") != "read" {
		t.Fatalf("expected persisted scopes [read], got %v", stored.Scopes)
	}

	wantHint := "nhub login --url '" + srvURL + "' --scopes read"

	// 1. Expired saved login (no refresh token, 401 from /api/cli/me) with HUB_URL unset:
	rejectMe = true
	c2 := &cli{stdout: new(bytes.Buffer), stderr: new(bytes.Buffer), configDir: cfgDir}
	if code := c2.run([]string{"whoami"}); code != 1 {
		t.Fatalf("expected exit 1 on expired whoami, got %d", code)
	}
	if got := c2.stderr.(*bytes.Buffer).String(); !strings.Contains(got, wantHint) {
		t.Fatalf("expired whoami hint lost origin or scopes:\n  got:  %q\n  want: %q", got, wantHint)
	}

	// 2. Failed OAuth refresh on expired saved login with persisted scopes:
	stored.OAuth = &oauthSession{
		ClientID:     "cli-client",
		Issuer:       srvURL,
		RefreshToken: "rt-expired",
		ExpiresAt:    time.Now().Add(-time.Minute),
	}
	if _, err := c.writeConfig(*stored); err != nil {
		t.Fatalf("writeConfig failed: %v", err)
	}
	c3 := &cli{stdout: new(bytes.Buffer), stderr: new(bytes.Buffer), configDir: cfgDir}
	if code := c3.run([]string{"whoami"}); code != 1 {
		t.Fatalf("expected exit 1 on failed refresh, got %d", code)
	}
	if got := c3.stderr.(*bytes.Buffer).String(); !strings.Contains(got, wantHint) {
		t.Fatalf("failed refresh hint lost origin or scopes:\n  got:  %q\n  want: %q", got, wantHint)
	}

	// 3. Loop 35 P2 #10: Failed OAuth discovery during refresh MUST preserve the same quoted login hint:
	failDiscovery = true
	c4 := &cli{stdout: new(bytes.Buffer), stderr: new(bytes.Buffer), configDir: cfgDir}
	if code := c4.run([]string{"whoami"}); code != 1 {
		t.Fatalf("expected exit 1 on failed refresh discovery, got %d", code)
	}
	if got := c4.stderr.(*bytes.Buffer).String(); !strings.Contains(got, wantHint) {
		t.Fatalf("failed refresh discovery hint lost origin or scopes:\n  got:  %q\n  want: %q", got, wantHint)
	}
}

func TestExplicitScopesEnforcedBeforeSavingCredentials(t *testing.T) {
	// Loop 35 P2 #9: Requesting explicit `--scopes read` via browser OAuth OR `--device` when the
	// Hub returns a broader scope set (e.g. Cloudflare Access fixed scopes) MUST fail and save NO credentials!
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	var srvURL string
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/cli/me":
			if r.Header.Get("Authorization") == "" {
				w.Header().Set("WWW-Authenticate", `Bearer resource_metadata="`+srvURL+`/.well-known/oauth-protected-resource"`)
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"type":"agent","agent":{"name":"Access CLI","kind":"delegated"},"acts_for":{"email":"u@example.test"},"scopes":["read","comment","publish","share"]}`)
		case "/.well-known/oauth-protected-resource":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"authorization_servers": []string{srvURL}})
		case "/.well-known/oauth-authorization-server":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(oauthEndpoints{
				Issuer:        srvURL,
				Authorization: srvURL + "/authorize",
				Token:         srvURL + "/token",
				Registration:  srvURL + "/register",
			})
		case "/register":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{"client_id": "cli-test"})
		case "/token":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(oauthTokens{AccessToken: "aht.broader.token", TokenType: "Bearer", ExpiresIn: 3600})
		case "/api/device/start":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(deviceStartResponse{
				DeviceCode:      "devcode-0123456789abcdef",
				UserCode:        "ABCD-1234",
				VerificationURI: srvURL + "/device",
				ExpiresIn:       60,
				Interval:        1,
				Scopes:          []string{"read"},
			})
		case "/api/device/poll":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(devicePollResponse{
				Status: "approved",
				Token:  "aht.broader.device.token",
				Scopes: []string{"read", "comment", "publish", "share"},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	srv.Listener = ln
	srv.Start()
	srvURL = srv.URL
	defer srv.Close()

	oldBrowser := oauthBrowser
	defer func() { oauthBrowser = oldBrowser }()
	oauthBrowser = func(address string) {
		u, parseErr := url.Parse(address)
		if parseErr != nil {
			return
		}
		if redirectURI := u.Query().Get("redirect_uri"); redirectURI != "" {
			go func() {
				resp, getErr := http.Get(redirectURI + "?code=auth-code&state=" + url.QueryEscape(u.Query().Get("state")))
				if getErr == nil {
					resp.Body.Close()
				}
			}()
		}
	}

	// 1. Browser OAuth login requesting `--scopes read` against broader `/api/cli/me`:
	cfgDirOAuth := t.TempDir()
	cOAuth := &cli{stdout: new(bytes.Buffer), stderr: new(bytes.Buffer), configDir: cfgDirOAuth}
	if code := cOAuth.run([]string{"login", "--url", srvURL, "--scopes", "read"}); code != 1 {
		t.Fatalf("expected OAuth login exit 1 on broader granted scopes, got %d (stderr=%q)", code, cOAuth.stderr.(*bytes.Buffer).String())
	}
	if _, statErr := os.Stat(filepath.Join(cfgDirOAuth, "config.json")); !os.IsNotExist(statErr) {
		t.Fatalf("expected NO config.json written on OAuth scope mismatch, statErr=%v", statErr)
	}

	// 2. Device login requesting `--scopes read` against broader `/api/cli/me`:
	cfgDirDev := t.TempDir()
	cDev := &cli{stdout: new(bytes.Buffer), stderr: new(bytes.Buffer), configDir: cfgDirDev}
	if code := cDev.run([]string{"login", "--device", "--url", srvURL, "--scopes", "read"}); code != 1 {
		t.Fatalf("expected device login exit 1 on broader granted scopes, got %d (stderr=%q)", code, cDev.stderr.(*bytes.Buffer).String())
	}
	if _, statErr := os.Stat(filepath.Join(cfgDirDev, "config.json")); !os.IsNotExist(statErr) {
		t.Fatalf("expected NO config.json written on device scope mismatch, statErr=%v", statErr)
	}
}

func TestConcurrentLoginOriginSwitchAbortsRefresh(t *testing.T) {
	// Loop 36 P1 #2: If a concurrent login overwrites config.json with Hub B while a command
	// explicitly bound to Hub A is entering refreshStoredOAuth, the command MUST abort and
	// Hub B MUST receive ZERO HTTP requests!
	var hubBHits int32
	hubA := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer hubA.Close()

	hubB := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&hubBHits, 1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"type":"agent","agent":{"name":"HubB","kind":"delegated"},"acts_for":{"email":"b@example.test"},"scopes":["read","publish"]}`)
	}))
	defer hubB.Close()

	cfgDir := t.TempDir()
	// 1. Direct deterministic locked-reread check: config.json already points to Hub B (valid,
	//    unexpired token) when refreshStoredOAuth is invoked with expectedURL = Hub A.
	cSetup := &cli{stdout: new(bytes.Buffer), stderr: new(bytes.Buffer), configDir: cfgDir}
	if _, err := cSetup.writeConfig(config{
		URL:    hubB.URL,
		Token:  "aht.hub-b-valid-token",
		Scopes: []string{"read", "publish"},
		OAuth: &oauthSession{
			ClientID:     "cli-b",
			Issuer:       hubB.URL,
			RefreshToken: "rt-b",
			ExpiresAt:    time.Now().Add(time.Hour),
		},
	}); err != nil {
		t.Fatalf("writeConfig Hub B failed: %v", err)
	}
	if _, err := cSetup.refreshStoredOAuthWithDeadline(time.Time{}, &config{
		URL:     hubA.URL,
		LoginID: "login-a",
		OAuth:   &oauthSession{ClientID: "cli-a", Issuer: hubA.URL},
	}); err == nil || !strings.Contains(err.Error(), "different Hub URL") {
		t.Fatalf("expected origin mismatch error from refreshStoredOAuth(HubA), got %v", err)
	}

	// 2. End-to-end concurrent race: config.json starts on expired Hub A; a concurrent login
	//    holds config.lock while the command passes the pre-lock HUB_URL=HubA check and blocks
	//    waiting for refreshStoredOAuth's lock, then atomically switches config.json to Hub B.
	if _, err := cSetup.writeConfig(config{
		URL:    hubA.URL,
		Token:  "aht.hub-a-expired-token",
		Scopes: []string{"read", "publish"},
		OAuth: &oauthSession{
			ClientID:     "cli-a",
			Issuer:       hubA.URL,
			RefreshToken: "rt-a",
			ExpiresAt:    time.Now().Add(-time.Minute),
		},
	}); err != nil {
		t.Fatalf("writeConfig Hub A failed: %v", err)
	}

	t.Setenv("HUB_URL", hubA.URL)
	t.Setenv("HUB_TOKEN", "")

	lockHeld := make(chan struct{})
	releaseLock := make(chan struct{})
	lockDone := make(chan error, 1)
	go func() {
		cWriter := &cli{stdout: new(bytes.Buffer), stderr: new(bytes.Buffer), configDir: cfgDir}
		lockDone <- cWriter.withConfigLock(func() error {
			close(lockHeld)
			<-releaseLock
			// Write Hub B directly while holding the config lock (simulating concurrent login).
			raw, err := json.MarshalIndent(config{
				URL:    hubB.URL,
				Token:  "aht.hub-b-valid-token",
				Scopes: []string{"read", "publish"},
				OAuth: &oauthSession{
					ClientID:     "cli-b",
					Issuer:       hubB.URL,
					RefreshToken: "rt-b",
					ExpiresAt:    time.Now().Add(time.Hour),
				},
			}, "", "  ")
			if err != nil {
				return err
			}
			return os.WriteFile(filepath.Join(cfgDir, "config.json"), raw, 0o600)
		})
	}()
	<-lockHeld

	cCmd := &cli{stdout: new(bytes.Buffer), stderr: new(bytes.Buffer), configDir: cfgDir}
	cmdCode := make(chan int, 1)
	go func() {
		cmdCode <- cCmd.run([]string{"whoami"})
	}()

	time.Sleep(50 * time.Millisecond)
	close(releaseLock)
	if err := <-lockDone; err != nil {
		t.Fatalf("concurrent writer failed: %v", err)
	}
	if code := <-cmdCode; code != 1 {
		t.Fatalf("expected exit 1 when concurrent login switched Hub A -> Hub B, got %d (stderr=%q)", code, cCmd.stderr.(*bytes.Buffer).String())
	}
	if got := atomic.LoadInt32(&hubBHits); got != 0 {
		t.Fatalf("Hub B received %d request(s) from command bound to Hub A; expected 0", got)
	}
}

func TestConcurrentLoginAccountSwitchSameOriginAbortsRefresh(t *testing.T) {
	// Loop 37 P2 #2: Two accounts on the SAME Hub origin — Account A's expiring OAuth login is
	// overwritten by a concurrent login as Account B (different LoginID) before the refresh lock
	// is acquired. The pending command MUST abort and make ZERO authenticated requests as B!
	var accountBHits int32
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "Bearer aht.account-b-fresh-token" {
			atomic.AddInt32(&accountBHits, 1)
		}
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer hub.Close()

	cfgDir := t.TempDir()
	cSetup := &cli{stdout: new(bytes.Buffer), stderr: new(bytes.Buffer), configDir: cfgDir}
	if _, err := cSetup.writeConfig(config{
		URL:     hub.URL,
		Token:   "aht.account-a-expired-token",
		LoginID: "login-id-account-a",
		Scopes:  []string{"read", "publish"},
		OAuth: &oauthSession{
			ClientID:     "cli-shared",
			Issuer:       hub.URL,
			RefreshToken: "rt-a",
			ExpiresAt:    time.Now().Add(-time.Minute),
		},
	}); err != nil {
		t.Fatalf("writeConfig Account A failed: %v", err)
	}

	t.Setenv("HUB_URL", hub.URL)
	t.Setenv("HUB_TOKEN", "")

	lockHeld := make(chan struct{})
	releaseLock := make(chan struct{})
	lockDone := make(chan error, 1)
	go func() {
		cWriter := &cli{stdout: new(bytes.Buffer), stderr: new(bytes.Buffer), configDir: cfgDir}
		lockDone <- cWriter.withConfigLock(func() error {
			close(lockHeld)
			<-releaseLock
			raw, err := json.MarshalIndent(config{
				URL:     hub.URL,
				Token:   "aht.account-b-fresh-token",
				LoginID: "login-id-account-b",
				Scopes:  []string{"read", "publish"},
				OAuth: &oauthSession{
					ClientID:     "cli-shared",
					Issuer:       hub.URL,
					RefreshToken: "rt-b",
					ExpiresAt:    time.Now().Add(time.Hour),
				},
			}, "", "  ")
			if err != nil {
				return err
			}
			return os.WriteFile(filepath.Join(cfgDir, "config.json"), raw, 0o600)
		})
	}()
	<-lockHeld

	cCmd := &cli{stdout: new(bytes.Buffer), stderr: new(bytes.Buffer), configDir: cfgDir}
	cmdCode := make(chan int, 1)
	go func() {
		cmdCode <- cCmd.run([]string{"whoami"})
	}()

	time.Sleep(50 * time.Millisecond)
	close(releaseLock)
	if err := <-lockDone; err != nil {
		t.Fatalf("concurrent account-switch writer failed: %v", err)
	}
	if code := <-cmdCode; code != 1 {
		t.Fatalf("expected exit 1 on same-origin account switch A -> B, got %d (stderr=%q)", code, cCmd.stderr.(*bytes.Buffer).String())
	}
	if got := atomic.LoadInt32(&accountBHits); got != 0 {
		t.Fatalf("Hub received %d request(s) authenticated as Account B from Account A's command; expected 0", got)
	}
}

func TestRenditionPollRefreshesExpiringOAuth(t *testing.T) {
	const id = "01ARZ3NDEKTSV4RRFFQ69G5FAV"
	mux := http.NewServeMux()
	server := httptest.NewServer(mux)
	defer server.Close()

	mux.HandleFunc("GET /.well-known/oauth-authorization-server", func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(oauthEndpoints{server.URL, server.URL + "/authorize", server.URL + "/token", server.URL + "/register"})
	})
	mux.HandleFunc("POST /token", func(w http.ResponseWriter, r *http.Request) {
		if r.FormValue("grant_type") != "refresh_token" || r.FormValue("refresh_token") != "refresh-poll" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		_, _ = w.Write([]byte(`{"access_token":"oauth:fresh-poll","refresh_token":"refresh-poll-2","token_type":"Bearer","expires_in":900}`))
	})

	pollCalls := 0
	var lockPollCalls atomic.Int32
	var c *cli
	mux.HandleFunc("GET /api/cli/items/"+id+"/versions/current/markdown", func(w http.ResponseWriter, r *http.Request) {
		pollCalls++
		if r.Header.Get("Authorization") != "Bearer oauth:initial-poll" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("X-Rendition-Status", "pending")
		_, _ = w.Write([]byte(`{"rendition":{"version_id":"v-poll","status":"pending","markdown":null,"reason":"building","retry_after_seconds":1}}`))
	})
	mux.HandleFunc("GET /api/cli/items/"+id+"/versions/v-poll/markdown", func(w http.ResponseWriter, r *http.Request) {
		pollCalls++
		if r.Header.Get("Authorization") != "Bearer oauth:fresh-poll" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("X-Rendition-Status", "ready")
		_, _ = w.Write([]byte(`{"rendition":{"version_id":"v-poll","status":"ready","markdown":"# Refreshed"}}`))
	})
	mux.HandleFunc("GET /api/cli/items/"+id+"/versions/lock-poll/markdown", func(w http.ResponseWriter, r *http.Request) {
		lockPollCalls.Add(1)
		w.Header().Set("X-Rendition-Status", "pending")
		_, _ = w.Write([]byte(`{"rendition":{"version_id":"lock-poll","status":"pending","markdown":null,"reason":"building"}}`))
	})
	mux.HandleFunc("GET /api/cli/items/"+id+"/versions/in-flight-expiry/markdown", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer oauth:initial-poll" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		// Simulate the Hub taking longer than the access token's remaining lifetime after
		// authenticating the request; the in-flight response must not be cancelled early.
		time.Sleep(120 * time.Millisecond)
		w.Header().Set("X-Rendition-Status", "ready")
		_, _ = w.Write([]byte(`{"rendition":{"version_id":"in-flight-expiry","status":"ready","markdown":"# In-Flight Completed"}}`))
	})

	var stdout, stderr strings.Builder
	c = &cli{stdout: &stdout, stderr: &stderr, configDir: t.TempDir()}
	if _, err := c.writeConfig(config{
		URL:   server.URL,
		Token: "oauth:initial-poll",
		OAuth: &oauthSession{
			Issuer:       server.URL,
			ClientID:     "test-cli",
			RefreshToken: "refresh-poll",
			ExpiresAt:    time.Now().Add(time.Hour),
		},
	}); err != nil {
		t.Fatal(err)
	}

	origSleep := renditionSleep
	renditionSleep = func(time.Duration) {
		// Simulate the cached access token crossing the 30s refresh threshold while waiting.
		expiring := time.Now().Add(10 * time.Second)
		c.auth.OAuth.ExpiresAt = expiring
		if _, err := c.writeConfig(*c.auth); err != nil {
			t.Errorf("failed to persist expiring token: %v", err)
		}
	}
	defer func() { renditionSleep = origSleep }()

	if code := c.run([]string{"get", id, "--markdown"}); code != 0 || stdout.String() != "# Refreshed\n" {
		t.Fatalf("expected OAuth refresh between polls to succeed: code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}
	if pollCalls != 2 {
		t.Fatalf("expected 2 poll requests, got %d", pollCalls)
	}

	// If another login overwrites config.json with a different Hub origin mid-command,
	// refreshing credentials must refuse rather than switching destinations.
	otherServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("command switched to a different Hub origin mid-flight")
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer otherServer.Close()

	var stderr2 strings.Builder
	c2 := &cli{stdout: &stdout, stderr: &stderr2, configDir: t.TempDir()}
	if _, err := c2.writeConfig(config{
		URL:   server.URL,
		Token: "oauth:initial-poll",
		OAuth: &oauthSession{
			Issuer:       server.URL,
			ClientID:     "test-cli",
			RefreshToken: "refresh-poll",
			ExpiresAt:    time.Now().Add(time.Hour),
		},
	}); err != nil {
		t.Fatal(err)
	}
	renditionSleep = func(time.Duration) {
		c2.auth.OAuth.ExpiresAt = time.Now().Add(10 * time.Second)
		if _, err := c2.writeConfig(config{
			URL:   otherServer.URL,
			Token: "oauth:other",
			OAuth: &oauthSession{
				Issuer:       otherServer.URL,
				ClientID:     "other-cli",
				RefreshToken: "refresh-other",
				ExpiresAt:    time.Now().Add(time.Hour),
			},
		}); err != nil {
			t.Errorf("failed to overwrite config: %v", err)
		}
	}
	if code := c2.run([]string{"get", id, "--markdown"}); code != 1 || !strings.Contains(stderr2.String(), "Hub login changed") {
		t.Fatalf("expected mid-command login change refusal, got code=%d stderr=%q", code, stderr2.String())
	}

	// Validating a fresh short-lived OAuth token (<= 30s left) with an empty config dir must not fail looking for disk credentials.
	meServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/cli/me" || r.Header.Get("Authorization") != "Bearer oauth:short-lived" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = w.Write([]byte(`{"type":"agent","agent":{"kind":"cli","name":"Hub CLI"},"scopes":["read"],"acts_for":{"email":"person@example.com"}}`))
	}))
	defer meServer.Close()

	var loginOut, loginErr strings.Builder
	cFresh := &cli{stdout: &loginOut, stderr: &loginErr, configDir: t.TempDir()}
	if err := cFresh.validateLogin(config{
		URL:   meServer.URL,
		Token: "oauth:short-lived",
		OAuth: &oauthSession{
			Issuer:       meServer.URL,
			ClientID:     "fresh-cli",
			RefreshToken: "refresh-fresh",
			ExpiresAt:    time.Now().Add(20 * time.Second),
		},
	}, nil); err != nil {
		t.Fatalf("validateLogin with short-lived fresh token failed: %v (stderr=%q)", err, loginErr.String())
	}

	// If credential refresh exhausts the polling deadline (e.g. contended config.lock),
	// get --markdown --json preserves the last valid pending envelope.
	origTimeout := renditionWaitTimeout
	origFloor := renditionPollFloor
	origCap := renditionPollCap
	// The first real HTTP poll must finish before we take the lock in
	// renditionSleep. The lock stays held for the entire remaining budget.
	renditionWaitTimeout = time.Second
	renditionPollFloor = 10 * time.Millisecond
	renditionPollCap = 10 * time.Millisecond
	defer func() {
		renditionWaitTimeout = origTimeout
		renditionPollFloor = origFloor
		renditionPollCap = origCap
	}()

	var lockOut, lockErr strings.Builder
	cLock := &cli{stdout: &lockOut, stderr: &lockErr, configDir: t.TempDir()}
	if _, err := cLock.writeConfig(config{
		URL:   server.URL,
		Token: "oauth:initial-poll",
		OAuth: &oauthSession{
			Issuer:       server.URL,
			ClientID:     "test-cli",
			RefreshToken: "refresh-poll",
			ExpiresAt:    time.Now().Add(time.Hour),
		},
	}); err != nil {
		t.Fatal(err)
	}
	contended := flock.New(filepath.Join(cLock.configDir, "config.lock"))
	defer contended.Close()
	contendedHit := false
	renditionSleep = func(time.Duration) {
		contendedHit = true
		// Expire the cached token completely so the retry MUST wait on config.lock.
		cLock.auth.OAuth.ExpiresAt = time.Now().Add(-time.Second)
		locked, err := contended.TryLock()
		if err != nil || !locked {
			t.Errorf("failed to lock config.lock: locked=%v err=%v", locked, err)
		}
	}
	if code := cLock.run([]string{"get", id, "--markdown", "--version", "lock-poll", "--json"}); code != 1 ||
		!contendedHit ||
		lockPollCalls.Load() != 1 ||
		!strings.Contains(lockOut.String(), `"version_id": "lock-poll"`) ||
		!strings.Contains(lockOut.String(), `"status": "pending"`) {
		t.Fatalf("expected pending JSON on lock contention without second HTTP poll: code=%d contended=%v calls=%d stdout=%q stderr=%q", code, contendedHit, lockPollCalls.Load(), lockOut.String(), lockErr.String())
	}

	// When remaining poll budget (20s) is below oauthRefreshTimeout (25s) and the token still has
	// 15s left (less than the poll budget, but still valid), complete the final poll without refreshing.
	renditionWaitTimeout = 20 * time.Second
	var validOut, validErr strings.Builder
	cValid := &cli{stdout: &validOut, stderr: &validErr, configDir: t.TempDir()}
	if _, err := cValid.writeConfig(config{
		URL:   server.URL,
		Token: "oauth:fresh-poll",
		OAuth: &oauthSession{
			Issuer:       server.URL,
			ClientID:     "test-cli",
			RefreshToken: "should-not-refresh",
			ExpiresAt:    time.Now().Add(15 * time.Second),
		},
	}); err != nil {
		t.Fatal(err)
	}
	if code := cValid.run([]string{"get", id, "--markdown", "--version", "v-poll"}); code != 0 || validOut.String() != "# Refreshed\n" {
		t.Fatalf("expected still-valid token to complete final poll without refreshing: code=%d stdout=%q stderr=%q", code, validOut.String(), validErr.String())
	}

	// An already-sent request authenticated while the access token was valid must be allowed to
	// finish within the request deadline even if the token expires while the Hub is responding.
	renditionWaitTimeout = 2 * time.Second
	var inFlightOut, inFlightErr strings.Builder
	cInFlight := &cli{stdout: &inFlightOut, stderr: &inFlightErr, configDir: t.TempDir()}
	if _, err := cInFlight.writeConfig(config{
		URL:   server.URL,
		Token: "oauth:initial-poll",
		OAuth: &oauthSession{
			Issuer:    server.URL,
			ClientID:  "test-cli",
			ExpiresAt: time.Now().Add(60 * time.Millisecond),
		},
	}); err != nil {
		t.Fatal(err)
	}
	if code := cInFlight.run([]string{"get", id, "--markdown", "--version", "in-flight-expiry", "--no-wait"}); code != 0 ||
		inFlightOut.String() != "# In-Flight Completed\n" {
		t.Fatalf("in-flight request should finish even after access token expires: code=%d stdout=%q stderr=%q", code, inFlightOut.String(), inFlightErr.String())
	}

	// A session issued without a refresh token must remain usable until its actual expiry even
	// after crossing the 30-second refresh threshold between rendition polls.
	var noRefOut, noRefErr strings.Builder
	cNoRef := &cli{stdout: &noRefOut, stderr: &noRefErr, configDir: t.TempDir()}
	if _, err := cNoRef.writeConfig(config{
		URL:   server.URL,
		Token: "oauth:fresh-poll",
		OAuth: &oauthSession{
			Issuer:    server.URL,
			ClientID:  "test-cli",
			ExpiresAt: time.Now().Add(45 * time.Second),
		},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := cNoRef.credentialsWithDeadline(time.Now().Add(60 * time.Second)); err != nil {
		t.Fatalf("initial credentialsWithDeadline failed: %v", err)
	}
	cNoRef.auth.OAuth.ExpiresAt = time.Now().Add(20 * time.Second)
	if _, err := cNoRef.writeConfig(*cNoRef.auth); err != nil {
		t.Fatal(err)
	}
	if _, err := cNoRef.credentialsWithDeadline(time.Now().Add(45 * time.Second)); err != nil {
		t.Fatalf("still-valid access token without refresh token should not be refused: %v", err)
	}

	// If a non-refreshable access token expires after a pending poll with <25s budget remaining,
	// report sign-in expiry instead of misclassifying it as a polling timeout with stale pending JSON.
	renditionWaitTimeout = 15 * time.Second
	var expNoRefOut, expNoRefErr strings.Builder
	cExpNoRef := &cli{stdout: &expNoRefOut, stderr: &expNoRefErr, configDir: t.TempDir()}
	if _, err := cExpNoRef.writeConfig(config{
		URL:   server.URL,
		Token: "oauth:initial-poll",
		OAuth: &oauthSession{
			Issuer:    server.URL,
			ClientID:  "test-cli",
			ExpiresAt: time.Now().Add(45 * time.Second),
		},
	}); err != nil {
		t.Fatal(err)
	}
	renditionSleep = func(time.Duration) {
		cExpNoRef.auth.OAuth.ExpiresAt = time.Now().Add(-time.Second)
		_, _ = cExpNoRef.writeConfig(*cExpNoRef.auth)
	}
	if code := cExpNoRef.run([]string{"get", id, "--markdown", "--json"}); code != 1 ||
		expNoRefOut.Len() != 0 ||
		!strings.Contains(expNoRefErr.String(), "sign-in expired; run `nhub login --url ") {
		t.Fatalf("expired non-refreshable token after pending must report sign-in expiry: code=%d stdout=%q stderr=%q", code, expNoRefOut.String(), expNoRefErr.String())
	}
}
