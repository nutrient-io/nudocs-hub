package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/gofrs/flock"
)

type config struct {
	URL     string        `json:"url"`
	Token   string        `json:"token"`
	LoginID string        `json:"login_id,omitempty"`
	Scopes  []string      `json:"scopes,omitempty"`
	OAuth   *oauthSession `json:"oauth,omitempty"`
}

func newLoginID() (string, error) {
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf[:]), nil
}

func defaultConfigDir() string {
	home, _ := os.UserHomeDir()
	return configDirectory(runtime.GOOS, home, os.Getenv("XDG_CONFIG_HOME"), os.Getenv("APPDATA"))
}

func configDirectory(platform, home, xdg, appdata string) string {
	switch platform {
	case "darwin":
		if home != "" {
			return filepath.Join(home, "Library", "Application Support", "artifact-hub")
		}
	case "windows":
		if appdata != "" {
			return filepath.Join(appdata, "artifact-hub")
		}
		if home != "" {
			return filepath.Join(home, "AppData", "Roaming", "artifact-hub")
		}
	default:
		if filepath.IsAbs(xdg) {
			return filepath.Join(xdg, "artifact-hub")
		}
		if home != "" {
			return filepath.Join(home, ".config", "artifact-hub")
		}
	}
	return ""
}

func isLoopbackHost(host string) bool {
	host = strings.ToLower(host)
	if host == "localhost" || strings.HasSuffix(host, ".localhost") {
		return true
	}
	if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
		return true
	}
	return false
}

func isLoopbackOrigin(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && isLoopbackHost(u.Hostname())
}

func isLocalHost(host string) bool {
	return isLoopbackHost(host)
}

func isLocalOrigin(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && isLocalHost(u.Hostname())
}

func normalizeHubURL(raw string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Hostname() == "" || u.Opaque != "" || strings.HasSuffix(u.Host, ":") {
		return "", usageError("the hub URL is not a valid URL")
	}
	if u.User != nil {
		return "", usageError("the hub URL must not contain credentials")
	}
	if (u.EscapedPath() != "/" && u.EscapedPath() != "") || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return "", usageError("the hub URL must be an origin, e.g. https://hub.example.com")
	}
	host := strings.ToLower(u.Hostname())
	local := isLocalHost(host)
	switch u.Scheme {
	case "https":
	case "http":
		if !local {
			return "", usageError("refusing a plain http hub URL: use https (http is allowed only for loopback hosts)")
		}
	default:
		return "", usageError("the hub URL must be https")
	}
	port := u.Port()
	if port != "" {
		number, err := strconv.ParseUint(port, 10, 16)
		if err != nil {
			return "", usageError("the hub URL is not a valid URL")
		}
		port = strconv.FormatUint(number, 10)
	}
	switch {
	case port != "" && !(u.Scheme == "https" && port == "443") && !(u.Scheme == "http" && port == "80"):
		host = net.JoinHostPort(host, port)
	case strings.Contains(host, ":"):
		host = "[" + host + "]"
	}
	return u.Scheme + "://" + host, nil
}

func (c *cli) readConfig(warn bool) (*config, error) {
	if c.configDir == "" {
		return nil, nil
	}
	path := filepath.Join(c.configDir, "config.json")
	file, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("cannot read %s: %w", path, err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if warn && runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		c.note("warning: %s is readable by other users; run `nhub login --url <origin>` again to fix it\n", path)
	}
	var stored config
	data, err := io.ReadAll(file)
	if err != nil {
		return nil, err
	}
	if json.Unmarshal(data, &stored) != nil || stored.URL == "" || stored.Token == "" {
		return nil, fmt.Errorf("%s is not a valid hub config; run nhub login --url <origin> again", path)
	}
	normalizedURL, err := normalizeHubURL(stored.URL)
	if err != nil {
		return nil, fmt.Errorf("%s is not a valid hub config; run nhub login --url <origin> again", path)
	}
	stored.URL = normalizedURL
	if stored.OAuth != nil {
		if stored.OAuth.ClientID == "" || stored.OAuth.ExpiresAt.IsZero() {
			return nil, fmt.Errorf("%s is not a valid hub config; run nhub login --url <origin> again", path)
		}
	} else if !strings.HasPrefix(stored.Token, "aht.") {
		return nil, fmt.Errorf("%s is not a valid hub config; run nhub login --url <origin> again", path)
	}
	c.rememberSecrets(stored)
	return &stored, nil
}

func (c *cli) rememberSecrets(cfg config) {
	c.secret(cfg.Token)
	if cfg.OAuth != nil {
		c.secret(cfg.OAuth.RefreshToken)
	}
}

func (c *cli) withConfigLock(run func() error) error {
	return c.withConfigLockDeadline(time.Time{}, run)
}

func (c *cli) withConfigLockDeadline(deadline time.Time, run func() error) error {
	if c.configDir == "" {
		return errors.New("cannot determine the hub config directory")
	}
	if err := os.MkdirAll(c.configDir, 0o700); err != nil {
		return err
	}
	if err := os.Chmod(c.configDir, 0o700); err != nil {
		return err
	}
	lock := flock.New(filepath.Join(c.configDir, "config.lock"))
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if !deadline.IsZero() {
		var cancelPoll context.CancelFunc
		ctx, cancelPoll = context.WithDeadlineCause(ctx, deadline, errPollDeadline)
		defer cancelPoll()
	}
	if locked, err := lock.TryLockContext(ctx, 50*time.Millisecond); !locked || err != nil {
		if errors.Is(context.Cause(ctx), errPollDeadline) {
			return fmt.Errorf("could not lock the Hub login config %w", errPollDeadline)
		}
		return errors.New("could not lock the Hub login config; try again")
	}
	defer lock.Close()
	return run()
}

func (c *cli) writeConfig(stored config) (string, error) {
	var file string
	err := c.withConfigLock(func() error {
		var err error
		file, err = c.writeConfigUnlocked(stored)
		return err
	})
	return file, err
}

func (c *cli) writeConfigUnlocked(stored config) (string, error) {
	temp, err := os.CreateTemp(c.configDir, ".config-*.tmp")
	if err != nil {
		return "", err
	}
	defer os.Remove(temp.Name())
	defer temp.Close()
	encoder := json.NewEncoder(temp)
	encoder.SetIndent("", "  ")
	if err := encoder.Encode(stored); err != nil {
		return "", err
	}
	if err := temp.Sync(); err != nil {
		return "", err
	}
	if err := temp.Close(); err != nil {
		return "", err
	}
	path := filepath.Join(c.configDir, "config.json")
	if err := os.Rename(temp.Name(), path); err != nil {
		return "", err
	}
	return path, nil
}

func (c *cli) credentials() (config, error) {
	return c.credentialsWithDeadline(time.Time{})
}

var (
	oauthRefreshTimeout   = 25 * time.Second
	oauthRefreshThreshold = 30 * time.Second
)

func (c *cli) credentialsWithDeadline(deadline time.Time) (config, error) {
	if c.auth != nil {
		if !c.authEphemeral && c.auth.OAuth != nil && !c.auth.OAuth.ExpiresAt.IsZero() && time.Until(c.auth.OAuth.ExpiresAt) <= oauthRefreshThreshold {
			// If no refresh token was issued, keep using the access token until its actual expiry.
			if c.auth.OAuth.RefreshToken == "" && time.Until(c.auth.OAuth.ExpiresAt) > 0 {
				return *c.auth, nil
			}
			// If the remaining polling budget is shorter than a rotating refresh window but the
			// cached access token is still valid, send the next poll with it.
			if !deadline.IsZero() && time.Until(deadline) < oauthRefreshTimeout && time.Until(c.auth.OAuth.ExpiresAt) > 0 {
				return *c.auth, nil
			}
			stored, err := c.refreshStoredOAuthWithDeadline(deadline, c.auth)
			if err != nil {
				return config{}, err
			}
			auth := *stored
			auth.URL, err = normalizeHubURL(auth.URL)
			if err != nil {
				return config{}, err
			}
			c.auth = &auth
		}
		return *c.auth, nil
	}
	// Headless / CI env authentication: HUB_TOKEN always requires an explicit HUB_URL so
	// an environment bearer is never sent to a previously saved workstation login host.
	envToken := strings.TrimSpace(os.Getenv("HUB_TOKEN"))
	envURL := strings.TrimSpace(os.Getenv("HUB_URL"))
	if envToken != "" {
		c.secret(envToken)
		if envURL == "" {
			return config{}, errors.New("HUB_TOKEN is set without HUB_URL; set HUB_URL explicitly")
		}
		normalized, err := normalizeHubURL(envURL)
		if err != nil {
			return config{}, err
		}
		auth := config{URL: normalized, Token: envToken}
		c.auth = &auth
		return auth, nil
	}
	stored, err := c.readConfig(true)
	if err != nil {
		return config{}, err
	}
	if stored == nil {
		return config{}, errors.New("not logged in: run nhub login --url <origin>")
	}
	expectedURL := stored.URL
	expectedLoginID := stored.LoginID
	if envURL != "" {
		override, err := normalizeHubURL(envURL)
		if err != nil {
			return config{}, err
		}
		if override != stored.URL {
			return config{}, fmt.Errorf("stored login is bound to a different Hub URL; run `%s` again", formatLoginHint("", override, stored.Scopes))
		}
		expectedURL = override
	}
	if stored.OAuth != nil &&
		time.Until(stored.OAuth.ExpiresAt) <= oauthRefreshThreshold &&
		!(stored.OAuth.RefreshToken == "" && time.Until(stored.OAuth.ExpiresAt) > 0) {
		stored, err = c.refreshStoredOAuthWithDeadline(deadline, stored)
		if err != nil {
			return config{}, err
		}
	}
	auth := *stored
	auth.URL, err = normalizeHubURL(auth.URL)
	if err != nil {
		return config{}, err
	}
	if auth.URL != expectedURL || auth.LoginID != expectedLoginID {
		return config{}, fmt.Errorf("the Hub login changed while refreshing; run `%s` again", formatLoginHint("", expectedURL, auth.Scopes))
	}
	c.auth = &auth
	return auth, nil
}

// Refresh tokens can rotate. Serialize refresh and re-read after taking the lock
// so concurrent commands use the same new credentials, while aborting if a
// concurrent login switched either the Hub origin or the signed-in account.
func (c *cli) refreshStoredOAuthWithDeadline(deadline time.Time, expected *config) (*config, error) {
	var stored *config
	err := c.withConfigLockDeadline(deadline, func() error {
		var err error
		stored, err = c.readConfig(false)
		if err != nil {
			return err
		}
		if stored == nil || stored.OAuth == nil {
			return errors.New("the Hub login changed; try again")
		}
		storedURL, err := normalizeHubURL(stored.URL)
		if err != nil {
			return err
		}
		if expected != nil {
			expectedURL := expected.URL
			if expectedURL != "" && storedURL != expectedURL {
				return fmt.Errorf("the Hub login changed to a different Hub URL; run `%s` again", formatLoginHint("", expectedURL, stored.Scopes))
			}
			var expectedClientID, expectedIssuer string
			if expected.OAuth != nil {
				expectedClientID = expected.OAuth.ClientID
				expectedIssuer = expected.OAuth.Issuer
			}
			// LoginID survives refresh-token rotation and changes on every new login, catching
			// concurrent account switches on the same Hub origin. For legacy configs written before
			// LoginID existed, also detect a new LoginID or changed OAuth client/issuer binding.
			if stored.LoginID != expected.LoginID ||
				(expected.LoginID == "" && (stored.OAuth.ClientID != expectedClientID || stored.OAuth.Issuer != expectedIssuer)) {
				return fmt.Errorf("the Hub login changed to a different account; run `%s` again", formatLoginHint("", expectedURL, stored.Scopes))
			}
		}
		if rawURL := strings.TrimSpace(os.Getenv("HUB_URL")); rawURL != "" {
			override, err := normalizeHubURL(rawURL)
			if err != nil {
				return err
			}
			if override != storedURL {
				return errors.New("the Hub login changed; try again")
			}
		}
		stored.URL = storedURL
		if time.Until(stored.OAuth.ExpiresAt) > oauthRefreshThreshold {
			return nil
		}
		if stored.OAuth.RefreshToken == "" {
			if time.Until(stored.OAuth.ExpiresAt) > 0 {
				return nil
			}
			return fmt.Errorf("sign-in expired; run `%s` again", formatLoginHint("", stored.URL, stored.Scopes))
		}
		// Avoid starting a rotating OAuth refresh when the remaining poll budget is shorter than
		// the normal refresh window so an in-flight token rotation is never cut off before saving.
		// If the stored token is still valid right now, send the next poll with it.
		if !deadline.IsZero() && time.Until(deadline) < oauthRefreshTimeout {
			if time.Until(stored.OAuth.ExpiresAt) > 0 {
				return nil
			}
			return fmt.Errorf("insufficient time left to refresh Google sign-in %w", errPollDeadline)
		}
		ctx, cancel := context.WithTimeout(context.Background(), oauthRefreshTimeout)
		defer cancel()
		issuer := stored.OAuth.Issuer
		if issuer == "" {
			return fmt.Errorf("stored OAuth login has no bound issuer; run `%s` again", formatLoginHint("", stored.URL, stored.Scopes))
		}
		fresh, err := refreshOAuth(ctx, issuer, *stored)
		if err != nil {
			return err
		}
		c.rememberSecrets(fresh)
		if _, err := c.writeConfigUnlocked(fresh); err != nil {
			return err
		}
		stored = &fresh
		return nil
	})
	return stored, err
}
