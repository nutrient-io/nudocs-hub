package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/term"
)

type identity struct {
	Email string `json:"email"`
	Name  string `json:"name"`
}

type principalIdentity struct {
	Type    string    `json:"type"`
	Agent   *identity `json:"agent"`
	Scopes  []string  `json:"scopes"`
	ActsFor *identity `json:"acts_for"`
}

func (c *cli) currentIdentity() (result[principalIdentity], error) {
	me, err := apiJSON[principalIdentity](c, "GET", "/api/me", payload{})
	if err == nil && (me.value.Type != "agent" || me.value.Agent == nil) {
		err = errors.New("unexpected identity response from the Hub")
	}
	return me, err
}

func (me principalIdentity) description() string {
	person := ""
	if me.ActsFor != nil {
		person = " acting for " + me.ActsFor.Email
	}
	return fmt.Sprintf("agent \"%s\"%s (scopes: %s)", me.Agent.Name, person, strings.Join(me.Scopes, ", "))
}

func (c *cli) login(args []string) error {
	// never accept raw bearer tokens on the command line (visible in process listings).
	for _, a := range args {
		if strings.HasPrefix(a, "--token=") || strings.HasPrefix(a, "aht.") {
			return usageError("refusing token on the command line; pass via HUB_TOKEN env var or pipe to stdin with `nhub login --token --url <origin>`")
		}
	}
	o, err := parse(args, "url oauth! device! token! name scopes")
	if err != nil {
		return err
	}
	if len(o.args) > 0 {
		return usageError("login takes no positional arguments; use `nhub login --url <origin>`, `--device`, or `--token`")
	}
	if o.has("device") && o.has("token") {
		return usageError("choose either --device or --token, not both")
	}
	rawURL := strings.TrimSpace(o.fallback("url", os.Getenv("HUB_URL")))
	if rawURL == "" {
		return usageError("specify your Hub with --url or HUB_URL. For Docker, run `nhub login --url http://hub.localhost:8080`. For a self-hosted Hub, use `nhub login --url https://hub.yourdomain.com`")
	}
	origin, err := normalizeHubURL(rawURL)
	if err != nil {
		return err
	}
	if o.has("token") {
		if o.has("name") || o.has("scopes") {
			return usageError("--name and --scopes cannot be used with --token")
		}
		return c.tokenLogin(origin)
	}
	scopes, err := parseLoginScopes(o.has("scopes"), o.get("scopes"))
	if err != nil {
		return err
	}
	if o.has("device") {
		return c.deviceLogin(origin, o.get("name"), scopes)
	}
	if o.has("name") {
		return usageError("--name is only supported with --device")
	}
	return c.oauthLogin(origin, scopes)
}

func parseLoginScopes(provided bool, raw string) ([]string, error) {
	if !provided {
		return nil, nil
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, usageError("--scopes cannot be empty; pass a comma-separated list such as read,publish")
	}
	var scopes []string
	for _, s := range strings.Split(trimmed, ",") {
		part := strings.TrimSpace(s)
		if part == "" {
			return nil, usageError("--scopes contains an empty scope; pass a comma-separated list such as read,publish")
		}
		scopes = append(scopes, part)
	}
	if len(scopes) == 0 {
		return nil, usageError("--scopes cannot be empty; pass a comma-separated list such as read,publish")
	}
	return scopes, nil
}

func (c *cli) tokenLogin(origin string) error {
	raw := strings.TrimSpace(os.Getenv("HUB_TOKEN"))
	if raw == "" && c.stdin != nil {
		if term.IsTerminal(int(c.stdin.Fd())) {
			c.note("Paste agent token: ")
			bytes, err := term.ReadPassword(int(c.stdin.Fd()))
			c.note("\n")
			if err != nil {
				return err
			}
			raw = strings.TrimSpace(string(bytes))
		} else {
			line, err := bufio.NewReader(c.stdin).ReadString('\n')
			if err != nil && !errors.Is(err, io.EOF) {
				return err
			}
			raw = strings.TrimSpace(line)
		}
	}
	if raw == "" {
		return usageError("provide an agent token via HUB_TOKEN or stdin (e.g. `echo \"$HUB_TOKEN\" | nhub login --token --url " + shellQuoteArg(origin) + "`)")
	}
	if !strings.HasPrefix(raw, "aht.") {
		return usageError("agent tokens must begin with aht.")
	}
	return c.validateLogin(config{URL: origin, Token: raw}, nil)
}

func validateDeviceVerifyURL(origin, raw string) (string, error) {
	if raw == "" {
		return "", errors.New("hub returned an empty verification URI")
	}
	for _, r := range raw {
		if r < 0x20 || r == 0x7f {
			return "", errors.New("hub returned an invalid verification URI")
		}
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil {
		return "", errors.New("hub returned an invalid verification URI")
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && isLocalOrigin(origin)) {
		return "", errors.New("refusing non-HTTPS verification URI")
	}
	if u.Scheme+"://"+u.Host != origin {
		return "", errors.New("refusing verification URI outside the Hub origin")
	}
	return u.String(), nil
}

type deviceStartResponse struct {
	DeviceCode              string   `json:"device_code"`
	UserCode                string   `json:"user_code"`
	VerificationURI         string   `json:"verification_uri"`
	VerificationURIComplete string   `json:"verification_uri_complete"`
	ExpiresIn               int      `json:"expires_in"`
	Interval                int      `json:"interval"`
	Scopes                  []string `json:"scopes"`
}

type devicePollResponse struct {
	Status   string   `json:"status"`
	Interval int      `json:"interval"`
	Token    string   `json:"token"`
	Name     string   `json:"name"`
	Scopes   []string `json:"scopes"`
}

func (c *cli) deviceLogin(origin, name string, scopes []string) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()

	reqBody := map[string]any{}
	if strings.TrimSpace(name) != "" {
		reqBody["name"] = strings.TrimSpace(name)
	}
	if len(scopes) > 0 {
		reqBody["scopes"] = scopes
	}

	var started deviceStartResponse
	if err := devicePostJSON(ctx, origin+"/api/device/start", reqBody, &started); err != nil {
		return err
	}
	if started.DeviceCode == "" || started.UserCode == "" {
		return errors.New("hub returned an invalid device login response")
	}
	c.secret(started.DeviceCode)

	rawVerifyURL := started.VerificationURIComplete
	if rawVerifyURL == "" {
		rawVerifyURL = started.VerificationURI
	}
	verifyURL, err := validateDeviceVerifyURL(origin, rawVerifyURL)
	if err != nil {
		return err
	}
	c.note("Enter code %s at:\n  %s\n", started.UserCode, verifyURL)
	oauthBrowser(verifyURL)

	ttlSec := started.ExpiresIn
	if ttlSec <= 0 {
		ttlSec = 600
	} else if ttlSec < 30 {
		ttlSec = 30
	} else if ttlSec > 1800 {
		ttlSec = 1800
	}
	ttl := time.Duration(ttlSec) * time.Second
	clampInterval := func(sec int) time.Duration {
		if sec < 1 {
			return 2 * time.Second
		}
		if sec > 60 {
			return 60 * time.Second
		}
		return time.Duration(sec) * time.Second
	}
	interval := clampInterval(started.Interval)
	deadline := time.Now().Add(ttl)
	pollCtx, cancelPoll := context.WithDeadline(ctx, deadline)
	defer cancelPoll()

	deviceRetryHint := formatLoginHint("--device", origin, scopes)
	for time.Now().Before(deadline) {
		wait := interval
		if rem := time.Until(deadline); rem < wait {
			wait = rem
		}
		if wait <= 0 {
			break
		}
		timer := time.NewTimer(wait)
		select {
		case <-pollCtx.Done():
			timer.Stop()
			if errors.Is(ctx.Err(), context.Canceled) {
				return errors.New("device sign-in cancelled")
			}
			return fmt.Errorf("device login code expired; run `%s` again", deviceRetryHint)
		case <-timer.C:
		}
		var polled devicePollResponse
		if err := devicePostJSON(pollCtx, origin+"/api/device/poll", map[string]any{
			"device_code": started.DeviceCode,
		}, &polled); err != nil {
			if errors.Is(pollCtx.Err(), context.DeadlineExceeded) {
				return fmt.Errorf("device login code expired; run `%s` again", deviceRetryHint)
			}
			return err
		}
		switch polled.Status {
		case "pending":
			if polled.Interval > 0 {
				interval = clampInterval(polled.Interval)
			}
		case "approved":
			if polled.Token == "" {
				return errors.New("hub approved device login without returning a token")
			}
			return c.validateLogin(config{URL: origin, Token: polled.Token}, scopes)
		case "denied":
			return errors.New("device sign-in was denied")
		case "expired":
			return fmt.Errorf("device login code expired; run `%s` again", deviceRetryHint)
		default:
			return errors.New("device login code is no longer valid")
		}
	}
	return fmt.Errorf("device login code expired; run `%s` again", deviceRetryHint)
}

func devicePostJSON(ctx context.Context, endpoint string, body any, out any) error {
	p := jsonBody(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, p.body)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Content-Type", p.contentType)
	res, err := oauthHTTP.Do(req)
	if err != nil {
		return fmt.Errorf("could not reach %s: %w", endpoint, err)
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return fmt.Errorf("device login request failed (HTTP %d)", res.StatusCode)
	}
	return json.NewDecoder(io.LimitReader(res.Body, 64<<10)).Decode(out)
}

func scopesMatchRequested(requested, granted []string) bool {
	reqSet := make(map[string]struct{}, len(requested))
	for _, s := range requested {
		reqSet[s] = struct{}{}
	}
	grantSet := make(map[string]struct{}, len(granted))
	for _, s := range granted {
		if _, ok := reqSet[s]; !ok {
			return false
		}
		grantSet[s] = struct{}{}
	}
	return len(grantSet) == len(reqSet)
}

func (c *cli) validateLogin(auth config, requestedScopes []string) error {
	c.rememberSecrets(auth)
	c.auth = &auth
	c.authEphemeral = true
	defer func() { c.authEphemeral = false }()
	me, err := c.currentIdentity()
	if api, ok := err.(*apiError); ok && api.status == http.StatusUnauthorized {
		return fmt.Errorf("the hub at %s refused this sign-in", auth.URL)
	}
	if err != nil {
		return err
	}
	if len(requestedScopes) > 0 && !scopesMatchRequested(requestedScopes, me.value.Scopes) {
		c.auth = nil
		return fmt.Errorf(
			"the hub granted scopes (%s) instead of requested scopes (%s); credentials were not saved",
			strings.Join(me.value.Scopes, ", "),
			strings.Join(requestedScopes, ", "),
		)
	}
	if len(me.value.Scopes) > 0 {
		c.auth.Scopes = append([]string(nil), me.value.Scopes...)
	}
	loginID, err := newLoginID()
	if err != nil {
		return err
	}
	c.auth.LoginID = loginID
	file, err := c.writeConfig(*c.auth)
	if err != nil {
		return err
	}
	c.out("Logged in to %s as %s\n", c.auth.URL, me.value.description())
	c.note("Saved to %s\n", file)
	return nil
}

func (c *cli) whoami(args []string) error {
	o, err := parse(args, "json!")
	if err != nil {
		return err
	}
	if len(o.args) > 0 {
		return usageError("whoami takes no positional arguments")
	}
	me, err := c.currentIdentity()
	if api, ok := err.(*apiError); ok && api.status == http.StatusUnauthorized {
		var origin string
		var scopes []string
		if c.auth != nil {
			origin = c.auth.URL
			scopes = c.auth.Scopes
		}
		return fmt.Errorf("%w; run `%s`", err, formatLoginHint("", origin, scopes))
	}
	if err != nil {
		return err
	}
	if o.has("json") {
		c.printJSON(me.raw)
	} else {
		c.out("Logged in to %s as %s\n", c.auth.URL, me.value.description())
	}
	return nil
}

func (c *cli) logout(args []string) error {
	if _, err := parse(args, ""); err != nil {
		return err
	}
	if c.configDir != "" {
		path := filepath.Join(c.configDir, "config.json")
		if _, err := os.Stat(path); errors.Is(err, os.ErrNotExist) {
			c.out("Not logged in\n")
			return nil
		}
		err := c.withConfigLock(func() error { return os.Remove(path) })
		if err == nil {
			c.out("Logged out; removed %s\n", path)
			return nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	c.out("Not logged in\n")
	return nil
}
