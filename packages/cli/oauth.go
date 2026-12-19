package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"regexp"
	"runtime"
	"strings"
	"time"
)

const (
	oauthProbePath    = "/api/cli/me"
	oauthResourcePath = "/api/cli"
)

var resourceMetadataRe = regexp.MustCompile(`resource_metadata="([^"]+)"`)

type oauthSession struct {
	ClientID     string    `json:"client_id"`
	Issuer       string    `json:"issuer,omitempty"`
	RefreshToken string    `json:"refresh_token,omitempty"`
	ExpiresAt    time.Time `json:"expires_at"`
}

type oauthTokens struct {
	AccessToken  string `json:"access_token"`
	RefreshToken string `json:"refresh_token"`
	TokenType    string `json:"token_type"`
	ExpiresIn    int    `json:"expires_in"`
}

type oauthEndpoints struct {
	Issuer        string `json:"issuer"`
	Authorization string `json:"authorization_endpoint"`
	Token         string `json:"token_endpoint"`
	Registration  string `json:"registration_endpoint"`
}

type protectedResourceMeta struct {
	Resource             string   `json:"resource"`
	AuthorizationServers []string `json:"authorization_servers"`
}

var oauthHTTP = &http.Client{
	Transport: hubTransport{},
	Timeout:   15 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

func oauthIssuerFor(origin string) (string, error) {
	if rawIssuer := strings.TrimSpace(os.Getenv("HUB_OAUTH_ISSUER")); rawIssuer != "" {
		issuer, err := normalizeHubURL(rawIssuer)
		if err != nil {
			return "", usageError("HUB_OAUTH_ISSUER must be a valid origin")
		}
		if !isLocalOrigin(origin) && isLocalOrigin(issuer) {
			return "", usageError("HUB_OAUTH_ISSUER cannot be a local origin for a remote hub")
		}
		return issuer, nil
	}
	return "", nil
}

func oauthJSON(ctx context.Context, address string, body payload, out any) error {
	method := http.MethodGet
	if body.body != nil {
		method = http.MethodPost
	}
	req, err := http.NewRequestWithContext(ctx, method, address, body.body)
	if err != nil {
		return errors.New("invalid OAuth endpoint")
	}
	req.Header.Set("Accept", "application/json")
	if body.contentType != "" {
		req.Header.Set("Content-Type", body.contentType)
	}
	res, err := oauthHTTP.Do(req)
	if err != nil {
		return fmt.Errorf("OAuth request failed: %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return fmt.Errorf("OAuth server returned HTTP %d", res.StatusCode)
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 64<<10)).Decode(out); err != nil {
		return errors.New("OAuth server returned an invalid response")
	}
	return nil
}

// discoverOAuthIssuer resolves the OAuth 2.1 Authorization Server issuer for `origin` using:
// 1. HUB_OAUTH_ISSUER env override (if set)
// 2. RFC 9728 resource_metadata URL from WWW-Authenticate header on 401 probe
// 3. RFC 9728 well-known protected resource metadata on `origin`
// 4. Direct RFC 8414 authorization server metadata on `origin` (self-hosted Hub OAuth broker)
func formatLoginHint(mode, origin string, scopes []string) string {
	var b strings.Builder
	b.WriteString("nhub login")
	if mode != "" {
		b.WriteString(" ")
		b.WriteString(mode)
	}
	if origin != "" {
		b.WriteString(" --url ")
		b.WriteString(shellQuoteArg(origin))
	}
	if len(scopes) > 0 && mode != "--token" {
		b.WriteString(" --scopes ")
		b.WriteString(shellQuoteArg(strings.Join(scopes, ",")))
	}
	return b.String()
}

func discoverOAuthIssuer(ctx context.Context, origin, wwwAuth string, scopes []string) (string, error) {
	if override, err := oauthIssuerFor(origin); err != nil {
		return "", err
	} else if override != "" {
		return override, nil
	}

	candidates := []string{}
	if m := resourceMetadataRe.FindStringSubmatch(wwwAuth); len(m) == 2 {
		if u, err := url.Parse(m[1]); err == nil && u.Scheme+"://"+u.Host == origin {
			candidates = append(candidates, m[1])
		}
	}
	candidates = append(candidates,
		origin+"/.well-known/oauth-protected-resource/api/cli",
		origin+"/.well-known/oauth-protected-resource",
	)

	for _, metaURL := range candidates {
		var prm protectedResourceMeta
		if err := oauthJSON(ctx, metaURL, payload{}, &prm); err == nil && len(prm.AuthorizationServers) > 0 {
			if prm.Resource != "" {
				gotRes := strings.TrimRight(prm.Resource, "/")
				if gotRes != origin+oauthResourcePath && gotRes != origin+oauthProbePath && gotRes != origin {
					continue
				}
			}
			issuer, err := normalizeHubURL(prm.AuthorizationServers[0])
			if err == nil {
				if !isLocalOrigin(origin) && isLocalOrigin(issuer) {
					return "", errors.New("refusing local OAuth issuer discovered for a remote hub")
				}
				return issuer, nil
			}
		}
	}

	// Fallback: check if origin itself advertises RFC 8414 metadata.
	if _, err := discoverOAuth(ctx, origin); err == nil {
		return origin, nil
	}
	return "", fmt.Errorf(
		"could not discover OAuth server for %s (try `%s` or `%s`)",
		origin,
		formatLoginHint("--device", origin, scopes),
		formatLoginHint("--token", origin, nil),
	)
}

func discoverOAuth(ctx context.Context, issuer string) (oauthEndpoints, error) {
	var metadata oauthEndpoints
	if err := oauthJSON(ctx, issuer+"/.well-known/oauth-authorization-server", payload{}, &metadata); err != nil {
		return metadata, err
	}
	if metadata.Issuer != issuer {
		return metadata, errors.New("unexpected OAuth issuer")
	}
	for _, endpoint := range []string{metadata.Authorization, metadata.Token, metadata.Registration} {
		u, err := url.Parse(endpoint)
		if err != nil || u.Scheme+"://"+u.Host != issuer || u.User != nil || u.Fragment != "" {
			return metadata, errors.New("OAuth discovery returned an endpoint outside its issuer")
		}
	}
	return metadata, nil
}

func exchangeOAuth(ctx context.Context, endpoint, origin, clientID string, form url.Values) (oauthTokens, error) {
	form.Set("resource", origin+oauthResourcePath)
	form.Set("client_id", clientID)
	var tokens oauthTokens
	err := oauthJSON(ctx, endpoint, payload{strings.NewReader(form.Encode()), "application/x-www-form-urlencoded"}, &tokens)
	if err != nil {
		return tokens, err
	}
	if tokens.AccessToken == "" || !strings.EqualFold(tokens.TokenType, "Bearer") || tokens.ExpiresIn <= 0 || tokens.ExpiresIn > 86400 {
		return tokens, errors.New("OAuth server returned invalid access credentials")
	}
	return tokens, nil
}

func withOAuthTokens(cfg config, issuer, clientID string, tokens oauthTokens) config {
	cfg.Token = tokens.AccessToken
	refresh := tokens.RefreshToken
	if refresh == "" && cfg.OAuth != nil {
		refresh = cfg.OAuth.RefreshToken
	}
	if issuer == "" && cfg.OAuth != nil {
		issuer = cfg.OAuth.Issuer
	}
	cfg.OAuth = &oauthSession{
		ClientID:     clientID,
		Issuer:       issuer,
		RefreshToken: refresh,
		ExpiresAt:    time.Now().Add(time.Duration(tokens.ExpiresIn) * time.Second),
	}
	return cfg
}

var oauthBrowser = openOAuthBrowser

func openOAuthBrowser(address string) {
	if os.Getenv("HUB_NO_BROWSER") == "1" {
		return
	}
	var command *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		command = exec.Command("open", address)
	case "windows":
		command = exec.Command("rundll32", "url.dll,FileProtocolHandler", address)
	default:
		command = exec.Command("xdg-open", address)
	}
	if err := command.Start(); err == nil {
		go func() { _ = command.Wait() }()
	}
}

func authorizeOAuth(
	ctx context.Context, issuer, origin string, scopes []string, openBrowser func(string),
) (config, error) {
	metadata, err := discoverOAuth(ctx, issuer)
	if err != nil {
		return config{}, err
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return config{}, err
	}
	defer listener.Close()
	redirect := "http://" + listener.Addr().String() + "/callback"

	var registration struct {
		ClientID string `json:"client_id"`
	}
	if err := oauthJSON(ctx, metadata.Registration, jsonBody(map[string]any{
		"client_name": "NuDocs Hub CLI", "redirect_uris": []string{redirect},
		"token_endpoint_auth_method": "none",
		"grant_types":                []string{"authorization_code", "refresh_token"},
		"response_types":             []string{"code"},
	}), &registration); err != nil {
		return config{}, err
	}
	if registration.ClientID == "" {
		return config{}, errors.New("OAuth registration returned no client ID")
	}

	encoded := base64.RawURLEncoding
	var stateBytes, verifierBytes [32]byte
	rand.Read(stateBytes[:])
	rand.Read(verifierBytes[:])
	state := encoded.EncodeToString(stateBytes[:])
	verifier := encoded.EncodeToString(verifierBytes[:])
	challenge := sha256.Sum256([]byte(verifier))
	authorization, _ := url.Parse(metadata.Authorization)
	query := authorization.Query()
	for key, value := range map[string]string{
		"client_id": registration.ClientID, "redirect_uri": redirect, "response_type": "code",
		"state": state, "code_challenge": encoded.EncodeToString(challenge[:]), "code_challenge_method": "S256",
		"resource": origin + oauthResourcePath,
	} {
		query.Set(key, value)
	}
	if len(scopes) > 0 {
		query.Set("scope", strings.Join(scopes, " "))
	}
	authorization.RawQuery = query.Encode()

	type callback struct {
		code string
		err  error
	}
	result := make(chan callback, 1)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /callback", func(w http.ResponseWriter, r *http.Request) {
		params := r.URL.Query()
		w.Header().Set("Cache-Control", "no-store")
		if r.Host != listener.Addr().String() || params.Get("state") != state {
			http.Error(w, "Invalid sign-in callback.", http.StatusBadRequest)
			return
		}
		response := callback{code: params.Get("code")}
		if params.Get("error") != "" || response.code == "" {
			response.err = errors.New("sign-in was not approved")
			http.Error(w, "Sign-in was not approved. Return to your terminal.", http.StatusBadRequest)
		} else {
			_, _ = io.WriteString(w, "Sign-in received. Return to your terminal.")
		}
		select {
		case result <- response:
		default:
		}
	})
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	defer server.Close()
	go func() { _ = server.Serve(listener) }()
	openBrowser(authorization.String())

	select {
	case <-ctx.Done():
		return config{}, fmt.Errorf("sign-in expired or was cancelled; run `%s` again", formatLoginHint("", origin, scopes))
	case response := <-result:
		if response.err != nil {
			return config{}, response.err
		}
		tokens, err := exchangeOAuth(ctx, metadata.Token, origin, registration.ClientID, url.Values{
			"grant_type": {"authorization_code"}, "redirect_uri": {redirect},
			"code": {response.code}, "code_verifier": {verifier},
		})
		if err != nil {
			return config{}, err
		}
		return withOAuthTokens(config{URL: origin}, metadata.Issuer, registration.ClientID, tokens), nil
	}
}

func (c *cli) oauthLogin(origin string, scopes []string) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, origin+oauthProbePath, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	probe, err := oauthHTTP.Do(req)
	if err != nil {
		return fmt.Errorf("could not reach the Hub OAuth endpoint: %w", err)
	}
	probe.Body.Close()
	wwwAuth := probe.Header.Get("WWW-Authenticate")
	if probe.StatusCode != http.StatusUnauthorized || !strings.HasPrefix(wwwAuth, "Bearer ") {
		return fmt.Errorf(
			"OAuth is unavailable at %s; try `%s` or `%s`",
			origin,
			formatLoginHint("--device", origin, scopes),
			formatLoginHint("--token", origin, nil),
		)
	}
	issuer, err := discoverOAuthIssuer(ctx, origin, wwwAuth, scopes)
	if err != nil {
		return err
	}
	cfg, err := authorizeOAuth(ctx, issuer, origin, scopes, func(address string) {
		c.note("Sign in in your browser. If it did not open, visit:\n  %s\n", address)
		oauthBrowser(address)
	})
	if err != nil {
		return err
	}
	return c.validateLogin(cfg, scopes)
}

func refreshOAuth(ctx context.Context, issuer string, cfg config) (config, error) {
	if cfg.OAuth.RefreshToken == "" {
		return config{}, fmt.Errorf("sign-in expired; run `%s` again", formatLoginHint("", cfg.URL, cfg.Scopes))
	}
	metadata, err := discoverOAuth(ctx, issuer)
	if err != nil {
		return config{}, fmt.Errorf("could not refresh sign-in: %w; run `%s` to sign in again", err, formatLoginHint("", cfg.URL, cfg.Scopes))
	}
	tokens, err := exchangeOAuth(ctx, metadata.Token, cfg.URL, cfg.OAuth.ClientID, url.Values{
		"grant_type": {"refresh_token"}, "refresh_token": {cfg.OAuth.RefreshToken},
	})
	if err != nil {
		return config{}, fmt.Errorf("could not refresh sign-in: %w; run `%s` to sign in again", err, formatLoginHint("", cfg.URL, cfg.Scopes))
	}
	return withOAuthTokens(cfg, metadata.Issuer, cfg.OAuth.ClientID, tokens), nil
}
