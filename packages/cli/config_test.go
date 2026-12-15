package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestNormalizeHubURL(t *testing.T) {
	tests := map[string]string{
		"http://localhost:3000":        "http://localhost:3000",
		"http://127.0.0.1:3000/":       "http://127.0.0.1:3000",
		"http://[::1]:3000":            "http://[::1]:3000",
		"http://hub.localhost":         "http://hub.localhost",
		"http://hub.test":              "",
		" https://Hub.Example.com:443": "https://hub.example.com",
		"http://localhost.evil.com":    "",
		"http://10.0.0.1":              "",
		"ftp://hub.test":               "",
		"https://hub.test/api":         "",
		"https://user:pass@hub.test":   "",
		"https://hub.test/?foo=bar":    "",
		"https://hub.test/#fragment":   "",
		"https://hub.test:65536":       "",
	}
	for raw, want := range tests {
		t.Run(raw, func(t *testing.T) {
			got, err := normalizeHubURL(raw)
			if got != want || (err != nil) != (want == "") {
				t.Fatalf("got %q, %v, want %q", got, err, want)
			}
		})
	}
}

func TestConfigDirectory(t *testing.T) {
	home := t.TempDir()
	xdg := filepath.Join(home, "xdg")
	appData := filepath.Join(home, "appdata")
	for _, tc := range []struct {
		platform, xdg, appdata, want string
	}{
		{"darwin", xdg, "", filepath.Join(home, "Library", "Application Support", "artifact-hub")},
		{"linux", "", "", filepath.Join(home, ".config", "artifact-hub")},
		{"linux", xdg, "", filepath.Join(xdg, "artifact-hub")},
		{"linux", "relative", "", filepath.Join(home, ".config", "artifact-hub")},
		{"windows", "", appData, filepath.Join(appData, "artifact-hub")},
		{"windows", "", "", filepath.Join(home, "AppData", "Roaming", "artifact-hub")},
	} {
		if got := configDirectory(tc.platform, home, tc.xdg, tc.appdata); got != tc.want {
			t.Errorf("%s with XDG=%q and APPDATA=%q: got %q, want %q", tc.platform, tc.xdg, tc.appdata, got, tc.want)
		}
	}
}

func TestCredentialsAcceptsNoncanonicalSavedURL(t *testing.T) {
	t.Setenv("HUB_URL", "")
	t.Setenv("HUB_TOKEN", "")
	cfgDir := t.TempDir()
	raw := `{"url":"https://HUB.example:443/","token":"aht.test-token"}`
	if err := os.WriteFile(filepath.Join(cfgDir, "config.json"), []byte(raw), 0o600); err != nil {
		t.Fatalf("write config: %v", err)
	}
	c := &cli{configDir: cfgDir, stdout: &bytes.Buffer{}, stderr: &bytes.Buffer{}}
	auth, err := c.credentials()
	if err != nil {
		t.Fatalf("credentials() rejected noncanonical saved URL: %v", err)
	}
	if auth.URL != "https://hub.example" {
		t.Fatalf("got normalized URL %q, want %q", auth.URL, "https://hub.example")
	}
}
