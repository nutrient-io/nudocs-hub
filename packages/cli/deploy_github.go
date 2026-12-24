package main

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const manifestReturn = "/github/registered"

var (
	errGitHubUnserved  = errors.New("local GitHub form was never served")
	manifestAppOrigin  = regexp.MustCompile(`^https://([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.fly\.dev|nhub-[0-9a-f]{24}\.(vercel\.app|[a-z0-9]([a-z0-9-]{0,9}[a-z0-9])?\.workers\.dev))$`)
	manifestCode       = regexp.MustCompile("^[a-zA-Z0-9_-]{16,256}$")
	manifestCredential = regexp.MustCompile("^[a-zA-Z0-9._-]{16,256}$")
)

// Bind each handoff to its deployment before returning sign-in credentials.
func (c *cli) registerFlyGitHub(ctx context.Context, dir, appOrigin, project string, owner int64, noOpen bool) (clientID, clientSecret string, err error) {
	appName, _, _ := strings.Cut(strings.TrimPrefix(appOrigin, "https://"), ".")
	prior, err := readGitHubRegistration(dir, appOrigin, project)
	if err != nil {
		return "", "", err
	}
	if prior.Owner != owner {
		return "", "", errGitHubReceipt
	}
	if prior.State == "pending" {
		return "", "", errGitHubPending
	}
	if prior.State == "registered" {
		if e := verifyGitHubRetired(ctx, dir, appOrigin, project, false); e != nil {
			return "", "", e
		}
	}
	err = githubConsentWindow(ctx, appName)
	if err != nil {
		return "", "", err
	}
	var app githubApp
	clientID, clientSecret, err = flyGitHubHandoff(ctx, appOrigin, func(address string) {
		c.note("Open %s on this computer to register a private GitHub App for %s.\n", address, appOrigin)
		c.note("Use the same personal GitHub account as gh and --admin. No repository installation is needed. The ten-minute timer starts when you choose Continue to GitHub. Before clicking, you can stop with Ctrl-C and resume on this Mac.\n")
		if !noOpen {
			oauthBrowser(address)
		}
	}, func() error {
		current, e := readGitHubRegistration(dir, appOrigin, project)
		if e != nil || current != prior {
			return errGitHubReceipt
		}
		_, e = beginGitHub(ctx, dir, appOrigin, project, owner)
		return e
	}, nil, &app)
	if errors.Is(err, errGitHubUnserved) {
		// No rollback. Even a process crash before the explicit POST leaves
		// the prior registration intact.
		current, e := readGitHubRegistration(dir, appOrigin, project)
		if e != nil || current != prior {
			return "", "", errGitHubReceipt
		}
		return "", "", fmt.Errorf("GitHub registration did not start. Close the setup tab, check the reservation and repeat the original command with --resume --app %s", appName)
	}
	if err != nil {
		return "", "", errGitHubPending
	}
	c.secret(clientSecret)
	registration, e := readGitHubRegistration(dir, appOrigin, project)
	if e != nil || registration.State != "pending" || registration.Owner != owner {
		return "", "", errGitHubReceipt
	}
	if err = registration.capture(dir, app, clientID); err != nil {
		return "", "", fmt.Errorf("%w. %w", err, errGitHubPending)
	}
	return
}

func githubConsentWindow(ctx context.Context, app string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if end, ok := ctx.Deadline(); ok && time.Until(end) < 12*time.Minute {
		return fmt.Errorf("private setup completed. Start a fresh GitHub consent window by repeating the original command with --resume --app %s", app)
	}
	return nil
}

func flyGitHubHandoff(ctx context.Context, origin string, open func(string), begin func() error, transport http.RoundTripper, metadata *githubApp) (id, secret string, err error) {
	var opened, started, completed atomic.Bool
	// This defer runs only after shutdown. If shutdown is ambiguous we must
	// assume the form could have reached a client despite cancellation.
	var uncertain bool
	defer func() {
		if err != nil && !uncertain && !started.Load() {
			err = fmt.Errorf("%w: %w", errGitHubUnserved, err)
		}
	}()
	if !manifestAppOrigin.MatchString(origin) {
		return "", "", errors.New("GitHub registration requires the exact managed HTTPS app origin")
	}
	if err := ctx.Err(); err != nil {
		return "", "", err
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return "", "", errors.New("could not start the local GitHub registration page")
	}
	defer listener.Close()
	host := listener.Addr().String()
	base := "http://" + host
	// GitHub allows the developer to edit the suggested name. The homepage
	// and callback are always the target Fly app, never local browser input.
	// Match the Fly name in the developer settings list. Keep the full
	// homepage and callback checks authoritative if the owner edits it.
	label, _, _ := strings.Cut(strings.TrimPrefix(origin, "https://nhub-"), ".")
	manifest, err := json.Marshal(map[string]any{
		"name":                     "NuDocs Hub " + label[:min(10, len(label))],
		"url":                      origin,
		"redirect_url":             base + manifestReturn,
		"callback_urls":            []string{origin + "/auth/callback"},
		"public":                   false,
		"hook_attributes":          map[string]any{"active": false, "url": origin},
		"default_events":           []string{},
		"default_permissions":      map[string]string{"emails": "read"},
		"request_oauth_on_install": false,
	})
	if err != nil {
		return "", "", errors.New("could not prepare GitHub registration")
	}
	// State is delivered only in the form, never in the URL handed to the
	// browser launcher. Bind the return to this browser as well as the state.
	state, binding, confirm, nonce := rand.Text(), rand.Text(), rand.Text(), rand.Text()
	cookieName := fmt.Sprintf("nhub_manifest_%d", listener.Addr().(*net.TCPAddr).Port)
	codes := make(chan string, 1)
	var commit sync.Mutex
	var closed bool
	type decision struct {
		deadline time.Time
		err      error
	}
	decided := make(chan decision, 1)
	readyUntil := time.Now().Add(10 * time.Minute)
	if end, ok := ctx.Deadline(); ok && end.Add(-12*time.Minute).Before(readyUntil) {
		readyUntil = end.Add(-12 * time.Minute)
	}
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action https://github.com")
		if r.Host != host || r.URL.IsAbs() || r.URL.RawPath != "" || (r.URL.Path != "/start" && r.Method != http.MethodGet) {
			http.Error(w, "Invalid request.", 400)
			return
		}
		cookie, _ := r.Cookie(cookieName)
		paired := cookie != nil && subtle.ConstantTimeCompare([]byte(cookie.Value), []byte(binding)) == 1
		switch r.URL.Path {
		case "/":
			site := r.Header.Get("Sec-Fetch-Site")
			if r.URL.RawQuery != "" || (site != "" && site != "none" && site != "same-origin") ||
				started.Load() || (!opened.CompareAndSwap(false, true) && !paired) {
				http.Error(w, "Use the browser where you started registration.", 403)
				return
			}
			w.Header().Set("Referrer-Policy", "same-origin")
			w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
			http.SetCookie(w, &http.Cookie{Name: cookieName, Value: binding, Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode})
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			fmt.Fprintf(w, `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>NuDocs Hub · Connect GitHub</title>
<style>
body{margin:0;background:#f7f8fa;color:#182038;font:17px/1.55 system-ui}
main{max-width:31rem;padding:clamp(24px,6vw,72px);margin:8vh auto}
small{color:#4742ad;font-weight:650}h1{font-size:clamp(30px,5vw,40px);line-height:1.16;letter-spacing:-.03em}
strong{overflow-wrap:anywhere}button{background:#37339b;color:white;font:inherit;font-weight:600;border:none;border-radius:8px;padding:12px 22px;margin-top:.75em;cursor:pointer}
button:hover{background:#252177}button:focus-visible{outline:3px solid #37339b;outline-offset:4px}
</style><main><small>NuDocs Hub</small><h1>Set up GitHub sign-in</h1>
<p>Register a private app for <strong>%s</strong> using the same personal GitHub account as the GitHub CLI and your verified primary administrator email.</p>
<p>Hub requests read-only access to your email addresses. No repository installation is needed.</p>
<p>Ready to register? Choose Continue by <b>%s</b>, then select <b>Create GitHub App</b> within ten minutes. Before you continue, you can stop in Terminal with Ctrl-C and resume later.</p>
<form method="post" action="/start">
<input type="hidden" name="confirm" value="%s"><button type="submit">Continue to GitHub</button></form></main></html>`, origin, readyUntil.Format("15:04:05 MST"), confirm)
		case "/start":
			if r.Method != http.MethodPost || !paired || !opened.Load() || started.Load() || r.URL.RawQuery != "" || r.Header.Get("Origin") != base || r.Header.Get("Content-Type") != "application/x-www-form-urlencoded" ||
				(r.Header.Get("Sec-Fetch-Site") != "" && r.Header.Get("Sec-Fetch-Site") != "same-origin") {
				http.Error(w, "Use the original setup tab. Check Terminal before retrying.", 403)
				return
			}
			raw, e := io.ReadAll(http.MaxBytesReader(w, r.Body, 256))
			if e != nil || subtle.ConstantTimeCompare(raw, []byte("confirm="+confirm)) != 1 {
				http.Error(w, "Invalid confirmation.", 403)
				return
			}
			commit.Lock()
			defer commit.Unlock()
			if closed || started.Load() || ctx.Err() != nil || !time.Now().Before(readyUntil) {
				http.Error(w, "Setup expired or already started. Check Terminal.", 403)
				return
			}
			// Persist pending only after affirmative confirmation and before
			// releasing the manifest. Never serve a second copy.
			closed = true
			if e = begin(); e != nil {
				http.Error(w, "Registration did not start. Check Terminal.", 409)
				decided <- decision{err: e}
				return
			}
			started.Store(true)
			decided <- decision{deadline: time.Now().Add(10 * time.Minute)}
			w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'nonce-"+nonce+"'; base-uri 'none'; frame-ancestors 'none'; form-action https://github.com")
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			fmt.Fprintf(w, `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>NuDocs Hub · Opening GitHub</title>
<main><h1>Opening GitHub</h1><p>Complete registration in this tab. Do not refresh or register a second app.</p>
<form method="post" action="https://github.com/settings/apps/new?state=%s">
<input type="hidden" name="manifest" value="%s"><noscript><button type="submit">Continue to GitHub</button></noscript></form>
<script nonce="%s">document.forms[0].submit()</script></main></html>`, state, html.EscapeString(string(manifest)), nonce)
		case manifestReturn:
			q, parseErr := url.ParseQuery(r.URL.RawQuery)
			if !paired || !started.Load() || parseErr != nil || len(q["state"]) != 1 ||
				subtle.ConstantTimeCompare([]byte(q.Get("state")), []byte(state)) != 1 ||
				len(q["code"]) != 1 || !manifestCode.MatchString(q.Get("code")) ||
				q.Has("error") || !completed.CompareAndSwap(false, true) {
				http.Error(w, "Invalid or expired registration. Return to your terminal.", 400)
				return
			}
			http.SetCookie(w, &http.Cookie{Name: cookieName, Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode, MaxAge: -1})
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			_, _ = io.WriteString(w, "GitHub response received. Return to the terminal to check deployment.")
			codes <- q.Get("code")
		default:
			http.NotFound(w, r)
		}
	})
	server := &http.Server{Handler: handler, ReadTimeout: 5 * time.Second, WriteTimeout: 40 * time.Second, IdleTimeout: 5 * time.Second, MaxHeaderBytes: 8192, ErrorLog: log.New(io.Discard, "", 0)}
	stopped := make(chan struct{})
	go func() { defer close(stopped); _ = server.Serve(listener) }()
	defer func() {
		// Join any local receipt write before the deployment lock can close.
		commit.Lock()
		closed = true
		commit.Unlock()
		shutdown, stop := context.WithTimeout(context.Background(), time.Second)
		defer stop()
		if server.Shutdown(shutdown) != nil {
			uncertain = true
			_ = server.Close()
		}
	}()
	open(base + "/")
	var result decision
	select {
	case <-stopped:
		return "", "", errors.New("local GitHub registration server stopped")
	case <-ctx.Done():
		return "", "", ctx.Err()
	case <-time.After(time.Until(readyUntil)):
		commit.Lock()
		closed = true
		commit.Unlock()
		select {
		case result = <-decided:
		default:
			return "", "", errGitHubUnserved
		}
	case result = <-decided:
	}
	if result.err != nil {
		return "", "", result.err
	}
	consent, cancel := context.WithDeadline(ctx, result.deadline)
	defer cancel()
	select {
	case <-stopped:
		return "", "", errors.New("local GitHub registration server stopped")
	case <-consent.Done():
		return "", "", errGitHubPending
	case code := <-codes:
		return convertFlyGitHubManifest(consent, origin, code, transport, metadata)
	}
}

// POST https://api.github.com/app-manifests/{code}/conversions. GitHub
// returns other secrets too. Decode only fields required here, never log the
// request URL (contains the code), error strings, headers or response body.
func convertFlyGitHubManifest(ctx context.Context, origin, code string, transport http.RoundTripper, metadata *githubApp) (string, string, error) {
	failure := errGitHubPending
	if !manifestCode.MatchString(code) || !manifestAppOrigin.MatchString(origin) {
		return "", "", failure
	}
	client := http.Client{Transport: transport, Timeout: 20 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://api.github.com/app-manifests/"+code+"/conversions", nil)
	if err != nil {
		return "", "", failure
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "NuDocs-Hub-CLI")
	req.Header.Set("X-GitHub-Api-Version", "2026-03-10")
	res, err := client.Do(req)
	if err != nil {
		return "", "", failure
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusCreated {
		return "", "", failure
	}
	const limit = 128 << 10
	data, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	defer clear(data)
	if err != nil || len(data) > limit {
		return "", "", failure
	}
	var app struct {
		githubApp
		ClientSecret string `json:"client_secret"`
		Permissions  map[string]string
		Events       []string
		// These fields aren't part of the documented conversion response.
		// Check them too if the API includes them.
		Public       bool
		CallbackURLs []string `json:"callback_urls"`
	}
	if json.Unmarshal(data, &app) != nil || metadata == nil || app.ID <= 0 || !githubSlug.MatchString(app.Slug) || app.Created.IsZero() || app.Owner.ID <= 0 || app.Owner.Type != "User" || app.Public || strings.TrimSuffix(app.ExternalURL, "/") != origin || len(app.Events) != 0 ||
		!manifestCredential.MatchString(app.ClientID) || !manifestCredential.MatchString(app.ClientSecret) || app.ClientID == app.ClientSecret ||
		app.Permissions["emails"] != "read" ||
		(app.CallbackURLs != nil && (len(app.CallbackURLs) != 1 || app.CallbackURLs[0] != origin+"/auth/callback")) {
		return "", "", failure
	}
	for permission, level := range app.Permissions {
		// GitHub can include its implicit read-only metadata permission.
		if level != "read" || (permission != "emails" && permission != "metadata") {
			return "", "", failure
		}
	}
	*metadata = app.githubApp
	return app.ClientID, app.ClientSecret, nil
}
