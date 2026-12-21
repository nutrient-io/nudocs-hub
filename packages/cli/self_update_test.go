package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestExplicitPublisherAndBackgroundOptOut(t *testing.T) {
	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if r.URL.RequestURI() != "/cli/latest.json?mode=interactive" {
			t.Errorf("unexpected lookup %s", r.URL.RequestURI())
		}
		fmt.Fprintf(w, `{"version":%q}`, version)
	}))
	defer server.Close()
	t.Setenv("HUB_RELEASE_URL", server.URL+"/cli/")
	t.Setenv("HUB_AUTO_UPDATE", "0")
	var out, stderr bytes.Buffer
	c := &cli{configDir: t.TempDir(), stdout: &out, stderr: &stderr, terminal: true, stderrTerminal: true}
	if ch := c.startUpdateCheck(t.Context()); ch != nil {
		<-ch
		t.Fatal("HUB_AUTO_UPDATE=0 should disable background checks")
	}
	if code := c.run([]string{"self-update"}); code != 0 || hits.Load() != 1 || !strings.Contains(out.String(), "up to date") {
		t.Fatalf("expected explicit self-update: code %d, stdout %q, stderr %q", code, out.String(), stderr.String())
	}
}

func TestAsyncUpdateCheckNotice(t *testing.T) {
	const release = "9.9.9"
	hubServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"type":"agent","agent":{"kind":"cli","name":"Hub CLI"},"scopes":["read"],"acts_for":{"email":"person@example.com"}}`)
	}))
	defer hubServer.Close()

	// 1. Notice printing in run() is deterministic when the background check has delivered a result.
	c, stdout, stderr := testCLI(t, hubServer.URL)
	c.startUpdateCheckFn = func(context.Context) <-chan string {
		ch := make(chan string, 1)
		ch <- release
		close(ch)
		return ch
	}
	if code := c.run([]string{"whoami"}); code != 0 {
		t.Fatalf("whoami failed: code=%d stdout=%q stderr=%q", code, stdout, stderr)
	}
	if !strings.Contains(stderr.String(), "nhub "+release+" is available") ||
		!strings.Contains(stderr.String(), "nhub self-update") {
		t.Fatalf("expected post-command update notice on stderr, got %q", stderr.String())
	}

	// 1b. Completed update notice is still printed even when the command exits with an error, without altering exit code.
	stderr.Reset()
	if code := c.run([]string{"whoami", "unexpected-arg"}); code != 2 {
		t.Fatalf("expected exit 2 for bad whoami arg, got %d", code)
	}
	if !strings.Contains(stderr.String(), "nhub "+release+" is available") {
		t.Fatalf("expected update notice even on failing command, got %q", stderr.String())
	}

	// 2. Cancelled slow check does NOT spend the 24h stamp; concurrent checks only fetch once; completed check stamps 24h.
	var releaseCalls atomic.Int32
	slowStarted := make(chan struct{}, 1)
	slowCanceled := make(chan struct{}, 1)
	releaseSecond := make(chan struct{})
	secondStarted := make(chan struct{}, 1)
	releaseServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/latest.json" {
			http.NotFound(w, r)
			return
		}
		switch releaseCalls.Add(1) {
		case 1:
			select {
			case slowStarted <- struct{}{}:
			default:
			}
			select {
			case <-r.Context().Done():
				select {
				case slowCanceled <- struct{}{}:
				default:
				}
			case <-time.After(2 * time.Second):
			}
		default:
			select {
			case secondStarted <- struct{}{}:
			default:
			}
			<-releaseSecond
			fmt.Fprintf(w, `{"version":%q}`, release)
		}
	}))
	defer releaseServer.Close()

	origBackoff := updateCheckCancelBackoff
	updateCheckCancelBackoff = 15 * time.Minute
	defer func() { updateCheckCancelBackoff = origBackoff }()

	t.Setenv("HUB_AUTO_UPDATE", "")
	c2, _, _ := testCLI(t, hubServer.URL)
	c2.terminal = true
	c2.stderrTerminal = true
	t.Setenv("HUB_RELEASE_URL", releaseServer.URL)

	// Start a slow check, wait until the request is actively in flight, then cancel it (like a fast command exiting).
	cancelCtx, cancel := context.WithCancel(t.Context())
	firstCh := c2.startUpdateCheck(cancelCtx)
	if firstCh == nil {
		t.Fatal("expected first check to start")
	}
	select {
	case <-slowStarted:
	case <-time.After(time.Second):
		cancel()
		t.Fatal("expected slow release request to start")
	}
	cancel()
	if got := <-firstCh; got != "" {
		t.Fatalf("expected cancelled check to yield empty result, got %q", got)
	}
	select {
	case <-slowCanceled:
	case <-time.After(time.Second):
		t.Fatal("expected slow release request to observe cancellation")
	}

	// Immediately after cancellation, short backoff prevents hammering the slow release endpoint.
	if immediateCh := c2.startUpdateCheck(t.Context()); immediateCh != nil {
		t.Fatal("expected cancelled check to apply short retry backoff")
	}

	// Verify the stamp written by cancellation enforces the 15-minute backoff (not the full 24h interval).
	stamp := filepath.Join(c2.configDir, "cli-update-checked")
	canceledAt := time.Now()
	if _, due := inspectUpdateStamp(stamp, canceledAt.Add(updateCheckCancelBackoff-5*time.Second)); due {
		t.Fatal("expected cancellation stamp to remain throttled before 15-minute backoff elapses")
	}
	if _, due := inspectUpdateStamp(stamp, canceledAt.Add(updateCheckCancelBackoff+5*time.Second)); !due {
		t.Fatal("expected cancellation stamp to become due right after 15-minute backoff (not 24h)")
	}
	// Advance the actual cancellation stamp by just past the 15m backoff (far less than 24h) to run the retry.
	stampInfo, err := os.Stat(stamp)
	if err != nil {
		t.Fatalf("stat backoff stamp: %v", err)
	}
	pastBackoff := stampInfo.ModTime().Add(-updateCheckCancelBackoff - 5*time.Second)
	if err := os.Chtimes(stamp, pastBackoff, pastBackoff); err != nil {
		t.Fatalf("failed to age backoff stamp: %v", err)
	}

	// A concurrent check against the same configDir while it is in flight must not fetch a second time.
	ch := c2.startUpdateCheck(t.Context())
	if ch == nil {
		t.Fatal("expected second check to run after cancelled first check")
	}
	select {
	case <-secondStarted:
	case <-time.After(time.Second):
		close(releaseSecond)
		t.Fatal("expected second release request to start")
	}
	dupCh := c2.startUpdateCheck(t.Context())
	if dupCh != nil {
		if got := <-dupCh; got != "" {
			t.Fatalf("expected concurrent duplicate check to skip via flock, got %q", got)
		}
	}
	close(releaseSecond)
	if got := <-ch; got != release {
		t.Fatalf("startUpdateCheck returned %q, want %q", got, release)
	}
	if calls := releaseCalls.Load(); calls != 2 {
		t.Fatalf("expected exactly 2 release requests total (1 cancelled + 1 completed), got %d", calls)
	}

	// Once a check completes with a newer release and the caller did NOT print/ack it yet,
	// two commands racing on the same cached notice print it at most once (via claimUpdateNotice).
	if !c2.claimUpdateNotice(release) {
		t.Fatal("first claimUpdateNotice for persisted version must succeed")
	}
	if c2.claimUpdateNotice(release) {
		t.Fatal("second claimUpdateNotice for already-claimed version must return false")
	}

	// Re-seed pending version to verify run() prints and atomically claims it with zero network calls.
	if !writeUpdateCheckStamp(stamp, release, time.Now()) {
		t.Fatal("failed to seed pending notice stamp")
	}
	var replayStderr strings.Builder
	c2.stderr = &replayStderr
	if code := c2.run([]string{"whoami"}); code != 0 {
		t.Fatalf("replay notice whoami failed: code=%d stderr=%q", code, replayStderr.String())
	}
	if !strings.Contains(replayStderr.String(), "nhub "+release+" is available") {
		t.Fatalf("expected persisted update notice on next command, got %q", replayStderr.String())
	}
	if calls := releaseCalls.Load(); calls != 2 {
		t.Fatalf("expected zero extra release requests when replaying persisted notice, got %d", calls)
	}

	// After the notice is printed and acknowledged, subsequent checks within 24h are skipped.
	if nextCh := c2.startUpdateCheck(t.Context()); nextCh != nil {
		t.Fatal("expected acknowledged check to throttle subsequent checks for 24h")
	}
}

func TestSelfUpdate(t *testing.T) {
	const payload = "verified release executable"
	const asset = "hub-windows-arm64.exe"
	const release = "2.10.0"

	for _, tc := range []struct {
		name, current, expectedVersion string
		binary                         string
		wantError                      string
		wantDownload                   bool
		decline                        bool
	}{
		{name: "installs a newer release", current: "2.9.9", expectedVersion: release, binary: payload, wantDownload: true},
		{name: "rejects a corrupt download", current: "2.9.9", binary: "corrupt", wantError: "SHA-256", wantDownload: true},
		{name: "skips downloads when the user declines", current: "2.9.9", decline: true},
		{name: "skips a downgrade", current: "3.0.0"},
		{name: "skips the installed version", current: release},
	} {
		t.Run(tc.name, func(t *testing.T) {
			requests := make(chan string, 3)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "" {
					http.Error(w, "unauthorized", http.StatusUnauthorized)
					return
				}
				requests <- r.URL.Path
				switch r.URL.Path {
				case "/latest.json":
					fmt.Fprintf(w, `{"version":%q}`, release)
				case "/v/" + release + "/SHA256SUMS":
					fmt.Fprintf(w, "%x  %s\n", sha256.Sum256([]byte(payload)), asset)
				case "/v/" + release + "/" + asset:
					fmt.Fprint(w, tc.binary)
				default:
					http.NotFound(w, r)
				}
			}))
			defer server.Close()
			executable := filepath.Join(t.TempDir(), "hub")
			if err := os.WriteFile(executable, []byte("installed"), 0755); err != nil {
				t.Fatal(err)
			}
			u := cliUpdater{url: server.URL, client: *server.Client()}
			prompted := false
			confirm := func(next string) bool {
				prompted = true
				if next != release {
					t.Fatalf("prompted for %q, want %q", next, release)
				}
				return !tc.decline
			}
			next, err := u.update(executable, tc.current, "windows", "arm64", 2*time.Second, confirm)
			if prompted != (tc.wantDownload || tc.decline) {
				t.Fatalf("unexpected prompt state %v", prompted)
			}
			if tc.wantError == "" && err != nil || tc.wantError != "" && (err == nil || !strings.Contains(err.Error(), tc.wantError)) {
				t.Fatalf("got error %v, want %q", err, tc.wantError)
			}
			if next != tc.expectedVersion {
				t.Fatalf("got version %q, want %q", next, tc.expectedVersion)
			}
			want := "installed"
			if next != "" {
				want = payload
			}
			got, err := os.ReadFile(executable)
			if err != nil || string(got) != want {
				t.Fatalf("installed executable = %q, %v; want %q", got, err, want)
			}
			count := 1
			if tc.wantDownload {
				count = 3
			}
			if len(requests) != count {
				t.Fatalf("got %d requests, want %d", len(requests), count)
			}
		})
	}
}

func TestSelfUpdateRejectsRedirect(t *testing.T) {
	redirected := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("updater followed a redirect")
		w.WriteHeader(http.StatusBadRequest)
	}))
	defer redirected.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, redirected.URL, http.StatusFound)
	}))
	defer server.Close()

	u := newCLIUpdaterFor(server.URL)
	if _, err := u.metadata(t.Context(), "/latest.json"); err == nil || !strings.Contains(err.Error(), "HTTP 302") {
		t.Fatalf("expected redirect refusal, got %v", err)
	}
}

func TestRecordUpdateCheck(t *testing.T) {
	stamp := filepath.Join(t.TempDir(), "config", "cli-update-checked")
	now := time.Now().Truncate(time.Second)
	if !updateCheckDue(stamp, now) {
		t.Fatal("first check must be due")
	}
	if !recordUpdateCheck(stamp, now) {
		t.Fatal("first check must record")
	}
	if updateCheckDue(stamp, now.Add(23*time.Hour+59*time.Minute)) {
		t.Fatal("second check was due within 24 hours")
	}
	if !updateCheckDue(stamp, now.Add(24*time.Hour)) {
		t.Fatal("check was still throttled after 24 hours")
	}
	if !recordUpdateCheck(stamp, now.Add(24*time.Hour)) {
		t.Fatal("check after 24 hours must record")
	}
}

func TestStartUpdateCheckSkipsLookupWhenStampUnwritable(t *testing.T) {
	origVersion := version
	version = "0.1.0"
	defer func() { version = origVersion }()
	t.Setenv("HUB_AUTO_UPDATE", "")

	var hits atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		_, _ = w.Write([]byte(`{"version":"0.2.0"}`))
	}))
	defer server.Close()

	cfgDir := t.TempDir()
	// Make the stamp path an existing non-empty directory aged past updateCheckInterval so
	// inspectUpdateStamp sees the check as due and writeUpdateCheckStamp actually fails.
	stampDir := filepath.Join(cfgDir, "cli-update-checked")
	if err := os.MkdirAll(stampDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stampDir, "blocker"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	past := time.Now().Add(-updateCheckInterval - time.Second)
	if err := os.Chtimes(stampDir, past, past); err != nil {
		t.Fatal(err)
	}

	t.Setenv("HUB_RELEASE_URL", server.URL)
	c := &cli{configDir: cfgDir, terminal: true, stderrTerminal: true}
	if ch := c.startUpdateCheck(t.Context()); ch != nil {
		t.Fatalf("expected nil channel when backoff stamp cannot be written")
	}
	if hits.Load() != 0 {
		t.Fatalf("expected zero release lookups when stamp is unwritable, got %d", hits.Load())
	}
}

func TestWaitPreservesFinalStderrCursorWithPendingUpdateNotice(t *testing.T) {
	t.Setenv("HUB_RELEASE_URL", "https://releases.example.test/cli")
	origVersion := version
	version = "0.1.0"
	defer func() { version = origVersion }()
	t.Setenv("HUB_AUTO_UPDATE", "")

	const id = "01ARZ3NDEKTSV4RRFFQ69G5FAV"
	hubServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/cli/items/" + id + "/comments/wait":
			_, _ = w.Write([]byte(`{"feedback":[],"omitted_threads":0,"timed_out":true,"wait_cursor":"cur_123"}`))
		case "/api/cli/me":
			_, _ = w.Write([]byte(`{"type":"agent","agent":{"id":"01ARZ3NDEKTSV4RRFFQ69G5FAV","name":"cli"}}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer hubServer.Close()

	cfgDir := t.TempDir()
	stamp := filepath.Join(cfgDir, "cli-update-checked")
	if !writeUpdateCheckStamp(stamp, "0.2.0", time.Now()) {
		t.Fatal("failed to seed cached update notice")
	}

	var waitOut, waitErr strings.Builder
	cWait := &cli{stdout: &waitOut, stderr: &waitErr, configDir: cfgDir, terminal: true, stderrTerminal: true}
	if _, err := cWait.writeConfig(config{
		URL:   hubServer.URL,
		Token: "oauth:test-token",
		OAuth: &oauthSession{ClientID: "test-client", ExpiresAt: time.Now().Add(time.Hour)},
	}); err != nil {
		t.Fatal(err)
	}
	if code := cWait.run([]string{"wait", id, "--timeout", "1"}); code != 0 {
		t.Fatalf("wait failed: code=%d stderr=%q", code, waitErr.String())
	}
	lines := strings.Split(strings.TrimSpace(waitErr.String()), "\n")
	lastLine := lines[len(lines)-1]
	if !strings.HasPrefix(lastLine, "Next: nhub wait ") || !strings.Contains(lastLine, "--since cur_123") {
		t.Fatalf("wait final stderr line must remain Next: cursor, got %q (full stderr: %q)", lastLine, waitErr.String())
	}
	if strings.Contains(waitErr.String(), "nhub self-update") {
		t.Fatalf("wait must not print update notice after Next: cursor: %q", waitErr.String())
	}

	// The cached notice remains pending for the next interactive non-wait command.
	var whoOut, whoErr strings.Builder
	cWho := &cli{stdout: &whoOut, stderr: &whoErr, configDir: cfgDir, terminal: true, stderrTerminal: true}
	if code := cWho.run([]string{"whoami"}); code != 0 {
		t.Fatalf("whoami failed: code=%d stderr=%q", code, whoErr.String())
	}
	if !strings.Contains(whoErr.String(), "nhub 0.2.0 is available") {
		t.Fatalf("expected pending update notice on next interactive command, got stderr=%q", whoErr.String())
	}

	// Platforms without a published CLI release binary must neither look up nor surface notices.
	origPlatform := releasePlatform
	releasePlatform = func() (string, string) { return "linux", "arm" }
	defer func() { releasePlatform = origPlatform }()
	if !writeUpdateCheckStamp(stamp, "0.2.0", time.Now()) {
		t.Fatal("failed to re-seed cached update notice")
	}
	cUnsupported := &cli{configDir: cfgDir, terminal: true, stderrTerminal: true}
	if ch := cUnsupported.startUpdateCheck(t.Context()); ch != nil {
		t.Fatal("expected nil update check channel on unsupported release platform")
	}
}

func TestNormalizeReleaseURLRejectsNonLoopbackHTTP(t *testing.T) {
	if _, err := normalizeReleaseURL("https://releases.example.com/cli"); err != nil {
		t.Fatalf("expected https release URL to pass, got %v", err)
	}
	if _, err := normalizeReleaseURL("http://127.0.0.1:8080/cli"); err != nil {
		t.Fatalf("expected loopback IP http URL to pass, got %v", err)
	}
	if _, err := normalizeReleaseURL("http://localhost:8080/cli"); err != nil {
		t.Fatalf("expected localhost http URL to pass, got %v", err)
	}
	if _, err := normalizeReleaseURL("http://release.test/cli"); err == nil {
		t.Fatal("expected plain http *.test release URL to be rejected")
	}
	if _, err := normalizeReleaseURL("http://releases.example.com/cli"); err == nil {
		t.Fatal("expected plain http remote release URL to be rejected")
	}
}

func TestSelfUpdateUsesVerifiedManifestAssetWhenLegacyOnlyExists(t *testing.T) {
	payload := "legacy-linux-binary-v2.11.0"
	sum := sha256.Sum256([]byte(payload))
	legacyDigest := fmt.Sprintf("%x", sum)
	brandedDigest := strings.Repeat("a", 64)

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/latest.json":
			_, _ = w.Write([]byte(`{"version":"2.11.0","assets":{"linux-amd64":"hub-linux-amd64"},"installer_ready":true}`))
		case "/v/2.11.0/SHA256SUMS":
			_, _ = w.Write([]byte(brandedDigest + "  nudocs-hub-linux-amd64\n" + legacyDigest + "  hub-linux-amd64\n"))
		case "/v/2.11.0/hub-linux-amd64":
			_, _ = w.Write([]byte(payload))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	executable := filepath.Join(t.TempDir(), "nhub")
	if err := os.WriteFile(executable, []byte("old"), 0755); err != nil {
		t.Fatal(err)
	}
	u := newCLIUpdaterFor(server.URL)
	next, err := u.update(executable, "2.10.0", "linux", "amd64", time.Second, func(string) bool { return true })
	if err != nil {
		t.Fatalf("expected legacy asset update to succeed, got %v", err)
	}
	if next != "2.11.0" {
		t.Fatalf("got version %q, want 2.11.0", next)
	}
	got, err := os.ReadFile(executable)
	if err != nil || string(got) != payload {
		t.Fatalf("installed executable = %q, %v; want %q", got, err, payload)
	}
}

func TestSelfUpdateRejectsUnexpectedManifestAsset(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/latest.json" {
			_, _ = w.Write([]byte(`{"version":"2.11.0","assets":{"linux-amd64":"../evil-binary"}}`))
			return
		}
		http.NotFound(w, r)
	}))
	defer server.Close()

	executable := filepath.Join(t.TempDir(), "nhub")
	if err := os.WriteFile(executable, []byte("old"), 0755); err != nil {
		t.Fatal(err)
	}
	u := newCLIUpdaterFor(server.URL)
	if _, err := u.update(executable, "2.10.0", "linux", "amd64", time.Second, func(string) bool { return true }); err == nil || !strings.Contains(err.Error(), "unexpected CLI release asset") {
		t.Fatalf("expected unexpected asset rejection, got %v", err)
	}
}

func TestSelfUpdateSkipsWithoutPromptAndReportsUnavailableExplicitly(t *testing.T) {
	for _, tc := range []struct {
		name     string
		manifest string
	}{
		{name: "partial map missing platform", manifest: `{"version":"2.11.0","assets":{"darwin-arm64":"nudocs-hub-darwin-arm64"},"installer_ready":false}`},
		{name: "rejected inventory empty map", manifest: `{"version":"2.11.0","assets":{},"installer_ready":false}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			requests := 0
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests++
				if r.URL.Path == "/latest.json" {
					_, _ = w.Write([]byte(tc.manifest))
					return
				}
				t.Errorf("unexpected extra request %s", r.URL.Path)
				http.NotFound(w, r)
			}))
			defer server.Close()

			executable := filepath.Join(t.TempDir(), "nhub")
			if err := os.WriteFile(executable, []byte("old"), 0755); err != nil {
				t.Fatal(err)
			}
			// 1. Automatic check: returns updateUnavailableError without prompting or downloading.
			u := newCLIUpdaterFor(server.URL)
			prompted := false
			next, err := u.update(executable, "2.10.0", "linux", "amd64", time.Second, func(string) bool {
				prompted = true
				return true
			})
			var unavail *updateUnavailableError
			if !errors.As(err, &unavail) || next != "" {
				t.Fatalf("got (%q, %v), want (\"\", updateUnavailableError)", next, err)
			}
			if prompted {
				t.Fatal("updater prompted despite missing platform in current-format manifest")
			}

			// 2. Explicit self-update command: reports newer version & unavailable platform (NEVER "up to date").
			var stdout, stderr bytes.Buffer
			c := &cli{stdout: &stdout, stderr: &stderr}
			cmdErr := c.runSelfUpdate(server.URL, executable, "2.10.0", "linux", "amd64")
			if cmdErr == nil {
				t.Fatalf("expected explicit self-update error, stdout=%q", stdout.String())
			}
			if strings.Contains(stdout.String(), "up to date") {
				t.Fatalf("explicit self-update falsely printed up to date: %q", stdout.String())
			}
			if !strings.Contains(cmdErr.Error(), "2.11.0") || !strings.Contains(cmdErr.Error(), "linux/amd64") {
				t.Fatalf("expected version and platform in error, got %q", cmdErr.Error())
			}
			if requests != 2 {
				t.Fatalf("expected exactly 2 manifest-only requests (zero downloads), got %d", requests)
			}
		})
	}
}

func TestReleaseChecksumAcceptsBinaryModeAsterisk(t *testing.T) {
	sum := sha256.Sum256([]byte("binary-payload"))
	hexSum := fmt.Sprintf("%x", sum)
	got, err := releaseChecksum([]byte(hexSum+" *nudocs-hub-linux-amd64\n"), "nudocs-hub-linux-amd64")
	if err != nil {
		t.Fatalf("expected GNU binary-mode checksum line to parse, got %v", err)
	}
	if fmt.Sprintf("%x", got) != hexSum {
		t.Fatalf("got %x, want %s", got, hexSum)
	}
}

func TestExplicitSelfUpdateRequestsInteractiveModeWhileAutoCheckUsesDefault(t *testing.T) {
	const payload = "slow-storage-binary-v2.12.0"
	sum := fmt.Sprintf("%x", sha256.Sum256([]byte(payload)))
	var seenQueries []string

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/latest.json":
			seenQueries = append(seenQueries, r.URL.RawQuery)
			if r.URL.Query().Get("mode") == "interactive" {
				_, _ = w.Write([]byte(`{"version":"2.12.0","assets":{"linux-amd64":"nudocs-hub-linux-amd64"},"installer_ready":true}`))
			} else {
				// Simulate a 1.7s HEAD exceeding the 1.5s automatic discovery budget.
				_, _ = w.Write([]byte(`{"version":"2.12.0","assets":{},"installer_ready":false}`))
			}
		case "/v/2.12.0/SHA256SUMS":
			_, _ = w.Write([]byte(sum + "  nudocs-hub-linux-amd64\n"))
		case "/v/2.12.0/nudocs-hub-linux-amd64":
			_, _ = w.Write([]byte(payload))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	executable := filepath.Join(t.TempDir(), "nhub")
	if err := os.WriteFile(executable, []byte("old"), 0755); err != nil {
		t.Fatal(err)
	}

	// 1. Automatic check uses default `/latest.json` (no mode=interactive).
	u := newCLIUpdaterFor(server.URL)
	var unavail *updateUnavailableError
	if _, err := u.update(executable, "2.11.0", "linux", "amd64", 2*time.Second, func(string) bool { return true }); !errors.As(err, &unavail) {
		t.Fatalf("expected automatic check to hit default empty map, got %v", err)
	}

	// 2. Explicit `nhub self-update` requests `/latest.json?mode=interactive` and succeeds!
	var stdout, stderr bytes.Buffer
	c := &cli{stdout: &stdout, stderr: &stderr}
	if err := c.runSelfUpdate(server.URL, executable, "2.11.0", "linux", "amd64"); err != nil {
		t.Fatalf("expected explicit self-update to succeed with interactive mode, got %v", err)
	}
	if !strings.Contains(stdout.String(), "Updated nhub to 2.12.0") {
		t.Fatalf("unexpected stdout %q", stdout.String())
	}
	if len(seenQueries) != 2 || seenQueries[0] != "" || seenQueries[1] != "mode=interactive" {
		t.Fatalf("unexpected manifest queries %v, want [\"\" \"mode=interactive\"]", seenQueries)
	}
	got, err := os.ReadFile(executable)
	if err != nil || string(got) != payload {
		t.Fatalf("installed executable = %q, %v; want %q", got, err, payload)
	}
}

func TestSelfUpdateRejectsExplicitNullAssetsWithoutLegacyGuessing(t *testing.T) {
	requests := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests++
		if r.URL.Path == "/latest.json" {
			_, _ = w.Write([]byte(`{"version":"2.12.0","assets":null}`))
			return
		}
		t.Errorf("unexpected extra request %s", r.URL.Path)
		http.NotFound(w, r)
	}))
	defer server.Close()

	executable := filepath.Join(t.TempDir(), "nhub")
	if err := os.WriteFile(executable, []byte("old"), 0755); err != nil {
		t.Fatal(err)
	}
	u := newCLIUpdaterFor(server.URL)
	prompted := false
	next, err := u.update(executable, "2.11.0", "linux", "amd64", time.Second, func(string) bool {
		prompted = true
		return true
	})
	if err == nil || !strings.Contains(err.Error(), "invalid latest CLI release manifest assets") || next != "" {
		t.Fatalf("got (%q, %v), want invalid assets error", next, err)
	}
	if prompted {
		t.Fatal("updater prompted despite explicit null assets")
	}
	if requests != 1 {
		t.Fatalf("expected 1 manifest-only request, got %d", requests)
	}
}

func TestReleaseChecksumValidatesEntireInventoryGlobally(t *testing.T) {
	validSum := fmt.Sprintf("%x", sha256.Sum256([]byte("payload")))
	otherSum := strings.Repeat("b", 64)
	// Valid CRLF manifest with blank lines containing only ASCII space/tab must succeed.
	crlfManifest := validSum + "  nudocs-hub-linux-amd64\r\n   \t\r\n" + otherSum + " *nudocs-hub-darwin-arm64\r\n"
	if got, err := releaseChecksum([]byte(crlfManifest), "nudocs-hub-linux-amd64"); err != nil || fmt.Sprintf("%x", got) != validSum {
		t.Fatalf("CRLF manifest failed: got (%x, %v)", got, err)
	}
	for _, tc := range []struct {
		name string
		body []byte
	}{
		{name: "unrelated malformed line", body: []byte(validSum + "  nudocs-hub-linux-amd64\nnot-valid-line\n")},
		{name: "unrelated duplicate filename", body: []byte(validSum + "  nudocs-hub-linux-amd64\n" + otherSum + "  nudocs-hub-darwin-arm64\n" + otherSum + "  nudocs-hub-darwin-arm64\n")},
		{name: "uppercase hex digest", body: []byte(strings.ToUpper(validSum) + "  nudocs-hub-linux-amd64\n")},
		{name: "UTF-8 BOM prefix", body: append([]byte{0xef, 0xbb, 0xbf}, []byte(validSum+"  nudocs-hub-linux-amd64\n")...)},
		{name: "vertical tab in filename", body: []byte(validSum + "  nudocs-hub-linux-amd64\vextra\n")},
		{name: "form feed in filename", body: []byte(validSum + "  nudocs-hub-linux-amd64\fextra\n")},
		{name: "slash in filename", body: []byte(validSum + "  dir/nudocs-hub-linux-amd64\n")},
		{name: "NUL byte in filename", body: []byte(validSum + "  nudocs-hub-linux-amd64\x00extra\n")},
		{name: "invalid UTF-8 bytes", body: append([]byte(validSum+"  nudocs-hub-linux-amd64"), 0xff, '\n')},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := releaseChecksum(tc.body, "nudocs-hub-linux-amd64"); err == nil {
				t.Fatalf("expected error for %s, got nil", tc.name)
			}
		})
	}
}

func TestInstallScriptUrlPolicyAndChecksumParity(t *testing.T) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
		t.Skip("install.sh targets POSIX darwin/linux")
	}
	asset := fmt.Sprintf("nudocs-hub-%s-%s", runtime.GOOS, runtime.GOARCH)
	payload := []byte("#!/bin/sh\necho ok\n")
	validSum := fmt.Sprintf("%x", sha256.Sum256(payload))

	realCurl, err := exec.LookPath("curl")
	if err != nil {
		t.Skip("curl not installed")
	}

	// 1. Pure network-free curl spy (NEVER executes real curl): proves forbidden initial URLs make
	// ZERO curl invocations AND a loopback 302 redirect to http://evil.example is rejected by URL
	// policy with EXACTLY ONE curl invocation (with --max-redirs 0) and ZERO fetches of evil.example.
	pureSpyDir := t.TempDir()
	pureSpyLog := filepath.Join(pureSpyDir, "pure-curl.log")
	pureSpyScript := fmt.Sprintf(`#!/bin/sh
printf '%%s\n' "$*" >> %q
hdr=""
while [ $# -gt 0 ]; do
  case "$1" in
    -D) hdr="$2"; shift 2 ;;
    *) shift ;;
  esac
done
if [ -n "$hdr" ]; then
  printf 'HTTP/1.1 302 Found\r\nLocation: http://evil.example/SHA256SUMS\r\n\r\n' > "$hdr"
fi
exit 0
`, pureSpyLog)
	if err := os.WriteFile(filepath.Join(pureSpyDir, "curl"), []byte(pureSpyScript), 0755); err != nil {
		t.Fatal(err)
	}

	runInstallWithPath := func(pathPrefix string, extraEnv ...string) (string, error) {
		dir := t.TempDir()
		cmd := exec.Command("sh", "install.sh")
		env := make([]string, 0, len(os.Environ())+len(extraEnv)+4)
		for _, kv := range os.Environ() {
			if strings.HasPrefix(kv, "PATH=") && pathPrefix != "" {
				env = append(env, "PATH="+pathPrefix+":"+strings.TrimPrefix(kv, "PATH="))
			} else {
				env = append(env, kv)
			}
		}
		env = append(env,
			"NUDOCS_HUB_REPO=acme/nudocs-hub",
			"NUDOCS_HUB_INSTALL_DIR="+dir,
		)
		env = append(env, extraEnv...)
		cmd.Env = env
		out, err := cmd.CombinedOutput()
		return string(out), err
	}

	// Reject non-loopback HTTP, userinfo smuggling, and malformed ports BEFORE invoking curl (0 invocations).
	for _, badURL := range []string{
		"http://example.com",
		"http://127.0.0.1:80@evil.example",
		"http://localhost:notaport",
		"http://localhost:99999",
		"http://localhost.evil.example",
		"https://user:pass@github.com",
	} {
		_ = os.Remove(pureSpyLog)
		out, err := runInstallWithPath(pureSpyDir, "NUDOCS_HUB_VERSION=1.0.0", "NUDOCS_HUB_DOWNLOAD_BASE="+badURL)
		if err == nil {
			t.Fatalf("expected install.sh to reject %q, succeeded with: %s", badURL, out)
		}
		if !strings.Contains(out, "must use https:// without userinfo") {
			t.Fatalf("expected policy error for %q, got: %s", badURL, out)
		}
		if b, _ := os.ReadFile(pureSpyLog); len(b) > 0 {
			t.Fatalf("expected zero curl invocations for forbidden URL %q, got: %s", badURL, string(b))
		}
	}

	// Simulated 302 redirect inside the network-free spy MUST be rejected by policy without fetching evil.example!
	_ = os.Remove(pureSpyLog)
	if out, err := runInstallWithPath(pureSpyDir, "NUDOCS_HUB_VERSION=1.0.0", "NUDOCS_HUB_DOWNLOAD_BASE=http://127.0.0.1:18080"); err == nil {
		t.Fatalf("expected install.sh to reject loopback->external HTTP redirect, got: %s", out)
	} else if !strings.Contains(out, "redirect target must use https:// without userinfo") {
		t.Fatalf("expected redirect policy error, got: %s", out)
	}
	rawSpyLines, err := os.ReadFile(pureSpyLog)
	if err != nil {
		t.Fatalf("expected spy invocation log: %v", err)
	}
	spyLines := strings.Split(strings.TrimSpace(string(rawSpyLines)), "\n")
	if len(spyLines) != 1 || !strings.Contains(spyLines[0], "--max-redirs 0") || strings.Contains(string(rawSpyLines), "evil.example") {
		t.Fatalf("unexpected curl spy invocations for forbidden redirect: %q", string(rawSpyLines))
	}
	_ = realCurl

	// 2. Real loopback HTTP integration cases: checksum byte bounds (4096 ok, 4097 chunked rejected),
	// stalled transfer timeout, BOM/\v/\f/NUL/duplicate parity, arbitrary-precision semver, and
	// 1,000-release (10 full pages) Link-header pagination boundary.
	var stateMu sync.RWMutex
	var sumsBody []byte
	chunkedSums := false
	paginationMode := "precision-short-pages" // "precision-short-pages" | "ten-pages-done" | "ten-pages-more" | "ten-short-pages-more"
	setServerState := func(body []byte, chunked bool, mode string) {
		stateMu.Lock()
		defer stateMu.Unlock()
		if body != nil {
			sumsBody = append([]byte(nil), body...)
		}
		chunkedSums = chunked
		if mode != "" {
			paginationMode = mode
		}
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		stateMu.RLock()
		curSums := append([]byte(nil), sumsBody...)
		curChunked := chunkedSums
		curMode := paginationMode
		stateMu.RUnlock()
		switch r.URL.Path {
		case "/repos/acme/nudocs-hub/releases":
			page := r.URL.Query().Get("page")
			switch curMode {
			case "precision-short-pages":
				// TWO short (<100 item) pages with explicit rel="next":
				// Page 1 has cli-v9007199254740992.0.0; Page 2 has cli-v9007199254740993.0.0.
				// Exercises BOTH short-page Link continuation AND cross-page pick_greater_cli_tag
				// beyond IEEE-754 float64 precision (2^53)!
				if page == "1" {
					w.Header().Set("Link", `<http://127.0.0.1/next>; rel="next"`)
					_, _ = w.Write([]byte(`[
						{"tag_name":"cli-v9.0.0","draft":true,"prerelease":false},
						{"tag_name":"cli-v9007199254740992.0.0","draft":false,"prerelease":false}
					]`))
				} else {
					w.Header().Set("Link", `<http://127.0.0.1/prev>; rel="prev"`)
					_, _ = w.Write([]byte(`[
						{"tag_name":"cli-v9007199254740999.0.0","draft":false,"prerelease":true},
						{"tag_name":"cli-v9007199254740993.0.0","draft":false,"prerelease":false}
					]`))
				}
			case "ten-short-pages-more":
				// 10 short (1-item) pages where page 10 STILL advertises rel="next": MUST fail at cap!
				w.Header().Set("Link", `<http://127.0.0.1/next>; rel="next"`)
				_, _ = w.Write([]byte(`[{"tag_name":"cli-v1.0.0","draft":false,"prerelease":false}]`))
			case "ten-pages-done", "ten-pages-more":
				// Build 100-item full pages. On page 10, omit rel="next" for ten-pages-done and
				// include rel="next" for ten-pages-more.
				if page != "10" || curMode == "ten-pages-more" {
					w.Header().Set("Link", `<http://127.0.0.1/next>; rel="next"`)
				} else {
					w.Header().Set("Link", `<http://127.0.0.1/prev>; rel="prev"`)
				}
				var sb strings.Builder
				sb.WriteString("[")
				for i := 0; i < 100; i++ {
					if i > 0 {
						sb.WriteString(",")
					}
					if page == "10" && i == 99 {
						sb.WriteString(`{"tag_name":"cli-v2.1.0","draft":false,"prerelease":false}`)
					} else {
						fmt.Fprintf(&sb, `{"tag_name":"other-%s-%d","draft":false,"prerelease":false}`, page, i)
					}
				}
				sb.WriteString("]")
				_, _ = w.Write([]byte(sb.String()))
			}
		case "/acme/nudocs-hub/releases/download/cli-v1.0.0/SHA256SUMS":
			http.Redirect(w, r, "/redirected/SHA256SUMS", http.StatusFound)
		case "/acme/nudocs-hub/releases/download/cli-v9007199254740993.0.0/SHA256SUMS",
			"/acme/nudocs-hub/releases/download/cli-v2.1.0/SHA256SUMS":
			_, _ = w.Write(curSums)
		case "/redirected/SHA256SUMS":
			if curChunked {
				if flusher, ok := w.(http.Flusher); ok {
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write(curSums[:len(curSums)/2])
					flusher.Flush()
					_, _ = w.Write(curSums[len(curSums)/2:])
					flusher.Flush()
					return
				}
			}
			_, _ = w.Write(curSums)
		case "/acme/nudocs-hub/releases/download/cli-v1.0.0/" + asset,
			"/acme/nudocs-hub/releases/download/cli-v9007199254740993.0.0/" + asset,
			"/acme/nudocs-hub/releases/download/cli-v2.1.0/" + asset:
			_, _ = w.Write(payload)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	// BOM, \v, \f, NUL byte, 4097-byte chunked body, and duplicate filenames MUST be rejected!
	baseLine := validSum + "  " + asset + "\n"
	exact4096 := []byte(baseLine + strings.Repeat(" ", 4096-len(baseLine)-1) + "\n")
	if len(exact4096) != 4096 {
		t.Fatalf("expected 4096 bytes, got %d", len(exact4096))
	}
	over4097 := []byte(baseLine + strings.Repeat(" ", 4097-len(baseLine)-1) + "\n")
	if len(over4097) != 4097 {
		t.Fatalf("expected 4097 bytes, got %d", len(over4097))
	}

	for _, tc := range []struct {
		name    string
		body    []byte
		chunked bool
	}{
		{name: "UTF-8 BOM", body: append([]byte{0xef, 0xbb, 0xbf}, []byte(baseLine)...)},
		{name: "vertical tab", body: []byte(validSum + "  " + asset + "\vextra\n")},
		{name: "form feed", body: []byte(validSum + "  " + asset + "\fextra\n")},
		{name: "NUL byte", body: []byte(validSum + "  " + asset + "\x00extra\n")},
		{name: "chunked 4097 bytes", body: over4097, chunked: true},
		{name: "duplicate", body: []byte(baseLine + baseLine)},
	} {
		setServerState(tc.body, tc.chunked, "")
		if out, err := runInstallWithPath("", "NUDOCS_HUB_VERSION=1.0.0", "NUDOCS_HUB_DOWNLOAD_BASE="+server.URL); err == nil {
			t.Fatalf("expected install.sh to reject %s, got: %s", tc.name, out)
		}
	}

	// Stalled transfer (dedicated immutable handler sleeps 2.5s then returns a VALID checksum!)
	// MUST abort within NUDOCS_HUB_CURL_MAX_TIME=1 BEFORE the delayed response arrives, with zero data races!
	immutableStallBody := append([]byte(nil), exact4096...)
	stallAsset := asset
	stallPayload := append([]byte(nil), payload...)
	stallServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/acme/nudocs-hub/releases/download/cli-v1.0.0/SHA256SUMS":
			http.Redirect(w, r, "/stalled/SHA256SUMS", http.StatusFound)
		case "/stalled/SHA256SUMS":
			time.Sleep(2500 * time.Millisecond)
			_, _ = w.Write(immutableStallBody)
		case "/acme/nudocs-hub/releases/download/cli-v1.0.0/" + stallAsset:
			_, _ = w.Write(stallPayload)
		default:
			http.NotFound(w, r)
		}
	}))
	stallStart := time.Now()
	if out, err := runInstallWithPath("", "NUDOCS_HUB_VERSION=1.0.0", "NUDOCS_HUB_CURL_MAX_TIME=1", "NUDOCS_HUB_DOWNLOAD_BASE="+stallServer.URL); err == nil {
		stallServer.Close()
		t.Fatalf("expected stalled SHA256SUMS transfer to time out, got: %s", out)
	} else if elapsed := time.Since(stallStart); elapsed >= 2200*time.Millisecond {
		stallServer.Close()
		t.Fatalf("expected timeout abort before 2.5s delayed response, took %v: %s", elapsed, out)
	} else if !strings.Contains(strings.ToLower(out), "timed out") && !strings.Contains(out, "(28)") {
		stallServer.Close()
		t.Fatalf("expected curl timeout diagnostic, got: %s", out)
	}
	stallServer.Close()

	// Exact 4,096-byte valid SHA256SUMS through a same-loopback redirect MUST succeed!
	setServerState(exact4096, false, "")
	if out, err := runInstallWithPath("", "NUDOCS_HUB_VERSION=1.0.0", "NUDOCS_HUB_DOWNLOAD_BASE="+server.URL); err != nil {
		t.Fatalf("expected valid 4096-byte SHA256SUMS install to succeed, got %v: %s", err, out)
	}

	// Relative NUDOCS_HUB_INSTALL_DIR MUST create a working `nhub` alias symlink!
	relWorkDir := t.TempDir()
	absScriptPath, err := filepath.Abs("install.sh")
	if err != nil {
		t.Fatalf("abs install.sh: %v", err)
	}
	relCmd := exec.Command("sh", absScriptPath)
	relCmd.Dir = relWorkDir
	relCmd.Env = append(
		os.Environ(),
		"NUDOCS_HUB_INSTALL_DIR=relbin",
		"NUDOCS_HUB_REPO=acme/nudocs-hub",
		"NUDOCS_HUB_VERSION=1.0.0",
		"NUDOCS_HUB_DOWNLOAD_BASE="+server.URL,
	)
	if out, err := relCmd.CombinedOutput(); err != nil {
		t.Fatalf("expected relative install dir to succeed, got %v: %s", err, string(out))
	}
	aliasOut, err := exec.Command(filepath.Join(relWorkDir, "relbin", "nhub")).CombinedOutput()
	if err != nil || strings.TrimSpace(string(aliasOut)) != "ok" {
		t.Fatalf("expected installed relative nhub alias to execute and print ok, got err=%v out=%q", err, string(aliasOut))
	}

	// Valid CRLF SHA256SUMS + TWO short pages with rel="next" and >2^53 versions across pages
	// MUST follow rel="next" and pick cli-v9007199254740993.0.0 via pick_greater_cli_tag!
	setServerState([]byte(validSum+"  "+asset+"\r\n   \t\r\n"), false, "precision-short-pages")
	if out, err := runInstallWithPath(
		"",
		"NUDOCS_HUB_VERSION=latest",
		"NUDOCS_HUB_API_BASE="+server.URL,
		"NUDOCS_HUB_DOWNLOAD_BASE="+server.URL,
	); err != nil {
		t.Fatalf("expected cross-page high-precision latest semver install to succeed, got %v: %s", err, out)
	} else if !strings.Contains(out, "/cli-v9007199254740993.0.0") {
		t.Fatalf("expected latest install to pick cli-v9007199254740993.0.0, got: %s", out)
	}

	// Short 10th page STILL advertising rel="next" MUST fail at the 10-page cap!
	setServerState(nil, false, "ten-short-pages-more")
	if out, err := runInstallWithPath(
		"",
		"NUDOCS_HUB_VERSION=latest",
		"NUDOCS_HUB_API_BASE="+server.URL,
		"NUDOCS_HUB_DOWNLOAD_BASE="+server.URL,
	); err == nil {
		t.Fatalf("expected short 10th page with rel=next to fail, got: %s", out)
	} else if !strings.Contains(out, "exceeded 10 pages") {
		t.Fatalf("expected pagination-limit error on short 10th page, got: %s", out)
	}

	// Exactly 1,000 releases (10 full pages with NO rel="next" on page 10) MUST SUCCEED!
	setServerState(nil, false, "ten-pages-done")
	if out, err := runInstallWithPath(
		"",
		"NUDOCS_HUB_VERSION=latest",
		"NUDOCS_HUB_API_BASE="+server.URL,
		"NUDOCS_HUB_DOWNLOAD_BASE="+server.URL,
	); err != nil {
		t.Fatalf("expected 10 full pages without rel=next to succeed, got %v: %s", err, out)
	} else if !strings.Contains(out, "/cli-v2.1.0") {
		t.Fatalf("expected 10-page exhausted install to pick cli-v2.1.0, got: %s", out)
	}

	// 10 full pages where page 10 STILL has rel="next" MUST FAIL explicitly!
	setServerState(nil, false, "ten-pages-more")
	if out, err := runInstallWithPath(
		"",
		"NUDOCS_HUB_VERSION=latest",
		"NUDOCS_HUB_API_BASE="+server.URL,
		"NUDOCS_HUB_DOWNLOAD_BASE="+server.URL,
	); err == nil {
		t.Fatalf("expected 10 pages with rel=next on page 10 to fail, got: %s", out)
	} else if !strings.Contains(out, "exceeded 10 pages") {
		t.Fatalf("expected pagination-limit error, got: %s", out)
	}

	// Verify all published README / skill / registry bootstrap snippets ignore .curlrc (`-q` first)
	// and enforce HTTPS-only redirects.
	for _, relPath := range []string{
		"README.md",
		"../../README.md",
		"../../packaging/mcp-registry/README.md",
		"../../skills/artifact-hub/references/cli.md",
	} {
		raw, err := os.ReadFile(relPath)
		if err != nil {
			t.Fatalf("read %s: %v", relPath, err)
		}
		for _, line := range strings.Split(string(raw), "\n") {
			if strings.Contains(line, "curl ") && (strings.Contains(line, "install.sh") || strings.Contains(line, "install-hub.sh")) {
				if !strings.Contains(line, "curl -q ") {
					t.Fatalf("%s has curl installer bootstrap without `-q` as first argument: %s", relPath, line)
				}
				if !strings.Contains(line, "--proto '=https' --proto-redir '=https'") {
					t.Fatalf("%s has curl installer bootstrap without HTTPS redirect policy: %s", relPath, line)
				}
			}
		}
	}
}

func TestSelfUpdateTreatsInconclusivePlatformAsRetryableError(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/public/release-cli/latest.json":
			_, _ = w.Write([]byte(`{"version":"2.12.0","assets":{"darwin-arm64":"nudocs-hub-darwin-arm64"},"incomplete":true,"inconclusive_platforms":["linux-amd64"]}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	exe := filepath.Join(t.TempDir(), "nudocs-hub")
	if err := os.WriteFile(exe, []byte("old"), 0o755); err != nil {
		t.Fatal(err)
	}
	u := &cliUpdater{url: server.URL + "/api/public/release-cli", client: *server.Client()}
	_, err := u.updateWithMode(exe, "2.11.0", "linux", "amd64", 2*time.Second, true, nil)
	if err == nil {
		t.Fatalf("expected retryable error for inconclusive platform, got nil")
	}
	var unavail *updateUnavailableError
	if errors.As(err, &unavail) {
		t.Fatalf("expected retryable error (NOT updateUnavailableError), got %v", err)
	}
	if !strings.Contains(err.Error(), "could not be verified") {
		t.Fatalf("unexpected error message: %v", err)
	}
}

func TestVerifyGitHubReleaseAndPublishGuard(t *testing.T) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
		t.Skip("release scripts target bash on darwin/linux")
	}
	if _, err := exec.LookPath("jq"); err != nil {
		t.Skip("jq not installed")
	}

	tmp := t.TempDir()
	binDir := filepath.Join(tmp, "bin")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	expectedNames := []string{
		"SHA256SUMS",
		"hub-darwin-amd64", "hub-darwin-arm64", "hub-linux-amd64", "hub-linux-arm64",
		"hub-windows-amd64.exe", "hub-windows-arm64.exe",
		"nudocs-hub-darwin-amd64", "nudocs-hub-darwin-arm64", "nudocs-hub-linux-amd64", "nudocs-hub-linux-arm64",
		"nudocs-hub-windows-amd64.exe", "nudocs-hub-windows-arm64.exe",
	}
	expectedNamesFile := filepath.Join(tmp, "expected-names.txt")
	if err := os.WriteFile(expectedNamesFile, []byte(strings.Join(expectedNames, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	buildReleaseJSON := func(draft bool, idOffset int, extraAsset bool) string {
		var parts []string
		for idx, name := range expectedNames {
			parts = append(parts, fmt.Sprintf(`{"name":%q,"id":%d,"state":"uploaded"}`, name, 1000+idOffset+idx))
		}
		if extraAsset {
			parts = append(parts, `{"name":"rogue-extra-binary","id":9999,"state":"uploaded"}`)
		}
		return fmt.Sprintf(`{"id":42,"tag_name":"cli-v1.2.3","draft":%t,"prerelease":false,"assets":[%s]}`, draft, strings.Join(parts, ","))
	}

	// 1. Extra unexpected asset on a resumed draft MUST be rejected by snapshot-assets!
	extraRelFile := filepath.Join(tmp, "extra-release.json")
	if err := os.WriteFile(extraRelFile, []byte(buildReleaseJSON(true, 0, true)), 0o644); err != nil {
		t.Fatal(err)
	}
	snapFile := filepath.Join(tmp, "snapshot.json")
	if out, err := exec.Command("bash", "verify-github-release.sh", "snapshot-assets", extraRelFile, expectedNamesFile, snapFile).CombinedOutput(); err == nil {
		t.Fatalf("expected snapshot-assets to reject extra draft asset, got: %s", out)
	}

	// 2. Exact 13 uploaded assets succeeds and records immutable (name, id, state) snapshot.
	cleanRelFile := filepath.Join(tmp, "clean-release.json")
	if err := os.WriteFile(cleanRelFile, []byte(buildReleaseJSON(true, 0, false)), 0o644); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command("bash", "verify-github-release.sh", "snapshot-assets", cleanRelFile, expectedNamesFile, snapFile).CombinedOutput(); err != nil {
		t.Fatalf("expected clean snapshot-assets to succeed, got %v: %s", err, out)
	}

	// Stub `gh` reads tag SHA and release JSON from state files in tmp.
	tagShaFile := filepath.Join(tmp, "tag-sha.txt")
	relStateFile := filepath.Join(tmp, "current-release.json")
	ghStub := fmt.Sprintf(`#!/usr/bin/env bash
set -euo pipefail
if [ "$1" = "api" ]; then
  shift
  endpoint="$1"
  case "$endpoint" in
    repos/*/git/ref/tags/*)
      sha=$(cat %q)
      printf '{"object":{"type":"commit","sha":"%%s"}}' "$sha"
      ;;
    repos/*/releases/*)
      cat %q
      ;;
    *)
      exit 1
      ;;
  esac
fi
`, tagShaFile, relStateFile)
	if err := os.WriteFile(filepath.Join(binDir, "gh"), []byte(ghStub), 0o755); err != nil {
		t.Fatal(err)
	}

	const buildSHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	_ = os.WriteFile(tagShaFile, []byte(buildSHA), 0o644)

	// 3. Same-name asset replacement (asset IDs changed) MUST be rejected by verify-release!
	_ = os.WriteFile(relStateFile, []byte(buildReleaseJSON(true, 500, false)), 0o644)
	verifyCmd := exec.Command("bash", "verify-github-release.sh", "verify-release", "true", snapFile)
	verifyCmd.Env = append(
		os.Environ(),
		"PATH="+binDir+string(os.PathListSeparator)+os.Getenv("PATH"),
		"GITHUB_REPOSITORY=acme/nudocs-hub",
		"GITHUB_REF_NAME=cli-v1.2.3",
		"CLI_RELEASE_ID=42",
		"CLI_RELEASE_BUILD_SHA="+buildSHA,
	)
	if out, err := verifyCmd.CombinedOutput(); err == nil {
		t.Fatalf("expected verify-release to reject replaced asset IDs, got: %s", out)
	}

	// 4. Tag moved during S3 object uploads MUST abort publish-release.sh BEFORE writing latest.json!
	assetsDir := filepath.Join(tmp, "release-assets")
	if err := os.MkdirAll(assetsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	var sumLines strings.Builder
	for _, name := range expectedNames {
		if name == "SHA256SUMS" {
			continue
		}
		data := []byte("bin-" + name)
		if err := os.WriteFile(filepath.Join(assetsDir, name), data, 0o644); err != nil {
			t.Fatal(err)
		}
		fmt.Fprintf(&sumLines, "%x  %s\n", sha256.Sum256(data), name)
	}
	if err := os.WriteFile(filepath.Join(assetsDir, "SHA256SUMS"), []byte(sumLines.String()), 0o644); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(relStateFile, []byte(buildReleaseJSON(false, 0, false)), 0o644)

	latestV2WrittenMarker := filepath.Join(tmp, "latest-v2-written.txt")
	legacyLatestWrittenMarker := filepath.Join(tmp, "legacy-latest-written.txt")
	tagMutatedMarker := filepath.Join(tmp, "tag-mutated.txt")
	s3BucketDir := filepath.Join(tmp, "s3-bucket")
	if err := os.MkdirAll(s3BucketDir, 0o755); err != nil {
		t.Fatal(err)
	}
	// File-backed `aws` stub implementing conditional `--if-none-match '*'`, `put-object`, and `get-object`
	// so we verify staging prefix isolation, pinned manifest gating, legacy flat collision checks,
	// `latest-v2.json` promotion without touching `latest.json`, and corrected retries with new bytes!
	awsStub := fmt.Sprintf(`#!/usr/bin/env bash
set -euo pipefail
bucket_dir="${S3_BUCKET_DIR:-%q}"
op=""
key=""
body=""
if_none_match=""
out_file=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    get-object|put-object) op="$1"; shift ;;
    --key) key="$2"; shift 2 ;;
    --body) body="$2"; shift 2 ;;
    --if-none-match) if_none_match="$2"; shift 2 ;;
    --endpoint-url|--region|--bucket|--content-type|--query|--output|--if-match) shift 2 ;;
    --no-cli-pager|s3api) shift ;;
    *) out_file="$1"; shift ;;
  esac
done
target="$bucket_dir/$key"
if [[ "$op" == "get-object" ]]; then
  if [[ "$key" == "1.2.3/SHA256SUMS" && "${MUTATE_ON_LEGACY_SCAN:-0}" == "1" ]]; then
    echo "dddddddddddddddddddddddddddddddddddddddd" > %q
    echo "MUTATED_LEGACY" > %q
  fi
  if [[ ! -f "$target" ]]; then
    echo "(NoSuchKey)" >&2
    exit 1
  fi
  cp "$target" "$out_file"
  echo '"etag-1"'
  exit 0
fi
if [[ "$op" == "put-object" ]]; then
  if [[ "$if_none_match" == "*" && -f "$target" ]]; then
    echo "(PreconditionFailed)" >&2
    exit 1
  fi
  mkdir -p "$(dirname "$target")"
  cp "$body" "$target"
  if [[ "$key" == "latest-v2.json" ]]; then
    echo "WRITTEN" > %q
  fi
  if [[ "$key" == "latest.json" ]]; then
    echo "WRITTEN" > %q
  fi
  if [[ "$key" == builds/1.2.3/*/SHA256SUMS && "${MUTATE_TAG:-0}" == "1" ]]; then
    echo "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" > %q
    echo "MUTATED" > %q
  fi
  exit 0
fi
exit 1
`, s3BucketDir, tagShaFile, tagMutatedMarker, latestV2WrittenMarker, legacyLatestWrittenMarker, tagShaFile, tagMutatedMarker)
	if err := os.WriteFile(filepath.Join(binDir, "aws"), []byte(awsStub), 0o755); err != nil {
		t.Fatal(err)
	}

	basePubEnv := append(
		os.Environ(),
		"PATH="+binDir+string(os.PathListSeparator)+os.Getenv("PATH"),
		"CLI_RELEASE_BUCKET=test-bucket",
		"AWS_ACCESS_KEY_ID=k",
		"AWS_SECRET_ACCESS_KEY=s",
		"GITHUB_REPOSITORY=acme/nudocs-hub",
		"GITHUB_REF_NAME=cli-v1.2.3",
		"CLI_RELEASE_ID=42",
		"CLI_RELEASE_BUILD_SHA="+buildSHA,
		"CLI_RELEASE_VERIFIED_ASSETS_FILE="+snapFile,
	)

	// 1. Tag mutated mid-upload MUST trigger the guard and abort BEFORE writing 1.2.3/manifest.json
	//    or latest-v2.json, and MUST NOT place any object under flat 1.2.3/<asset>!
	pubCmd := exec.Command("bash", "publish-release.sh", "1.2.3", assetsDir)
	pubCmd.Env = append(append([]string{}, basePubEnv...), "MUTATE_TAG=1")
	out, err := pubCmd.CombinedOutput()
	if err == nil {
		t.Fatalf("expected publish-release.sh to abort when tag moved during uploads, got: %s", out)
	}
	if _, statErr := os.Stat(tagMutatedMarker); statErr != nil {
		t.Fatalf("expected simulated tag mutation to have executed before failure; output: %s", out)
	}
	if !strings.Contains(string(out), "expected checked-out build commit") {
		t.Fatalf("expected publish-release.sh to fail on tag SHA mismatch, got: %s", out)
	}
	if _, statErr := os.Stat(latestV2WrittenMarker); statErr == nil {
		t.Fatalf("expected latest-v2.json NOT to be written after tag moved during uploads")
	}
	if _, statErr := os.Stat(legacyLatestWrittenMarker); statErr == nil {
		t.Fatalf("expected legacy latest.json NOT to be written")
	}
	if _, statErr := os.Stat(filepath.Join(s3BucketDir, "1.2.3", "manifest.json")); statErr == nil {
		t.Fatalf("expected 1.2.3/manifest.json NOT to be written after tag moved during uploads")
	}
	if _, statErr := os.Stat(filepath.Join(s3BucketDir, "1.2.3", "nudocs-hub-linux-amd64")); statErr == nil {
		t.Fatalf("expected unverified flat pinned object 1.2.3/nudocs-hub-linux-amd64 NOT to exist")
	}

	// 2. Corrected retry for 1.2.3 with DIFFERENT build SHA and DIFFERENT binary bytes:
	retryBuildSHA := "cccccccccccccccccccccccccccccccccccccccc"
	if err := os.WriteFile(tagShaFile, []byte(retryBuildSHA+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	retryAssetsDir := filepath.Join(tmp, "release-assets-retry")
	if err := os.MkdirAll(retryAssetsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	var retrySums strings.Builder
	for _, name := range expectedNames {
		if name == "SHA256SUMS" {
			continue
		}
		data := []byte("corrected-retry-bin-" + name)
		if err := os.WriteFile(filepath.Join(retryAssetsDir, name), data, 0o644); err != nil {
			t.Fatal(err)
		}
		fmt.Fprintf(&retrySums, "%x  %s\n", sha256.Sum256(data), name)
	}
	if err := os.WriteFile(filepath.Join(retryAssetsDir, "SHA256SUMS"), []byte(retrySums.String()), 0o644); err != nil {
		t.Fatal(err)
	}
	retryPubEnv := append(
		os.Environ(),
		"PATH="+binDir+string(os.PathListSeparator)+os.Getenv("PATH"),
		"CLI_RELEASE_BUCKET=test-bucket",
		"AWS_ACCESS_KEY_ID=k",
		"AWS_SECRET_ACCESS_KEY=s",
		"GITHUB_REPOSITORY=acme/nudocs-hub",
		"GITHUB_REF_NAME=cli-v1.2.3",
		"CLI_RELEASE_ID=42",
		"CLI_RELEASE_BUILD_SHA="+retryBuildSHA,
		"CLI_RELEASE_VERIFIED_ASSETS_FILE="+snapFile,
		"MUTATE_TAG=0",
	)

	// 2a. Loop 24 P1 #4: If a pre-existing legacy flat release object `1.2.3/nudocs-hub-linux-amd64`
	//     already exists with DIFFERENT bytes, `publish-release.sh` MUST abort BEFORE writing
	//     `1.2.3/manifest.json` or `latest-v2.json` and leave the legacy flat object untouched!
	legacyFlatPath := filepath.Join(s3BucketDir, "1.2.3", "nudocs-hub-linux-amd64")
	if err := os.MkdirAll(filepath.Dir(legacyFlatPath), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(legacyFlatPath, []byte("legacy-flat-bytes"), 0o644); err != nil {
		t.Fatal(err)
	}
	legacyConflictCmd := exec.Command("bash", "publish-release.sh", "1.2.3", retryAssetsDir)
	legacyConflictCmd.Env = retryPubEnv
	if legacyOut, legacyErr := legacyConflictCmd.CombinedOutput(); legacyErr == nil {
		t.Fatalf("expected publish-release.sh to reject differing legacy flat object, got: %s", legacyOut)
	} else if !strings.Contains(string(legacyOut), "existing legacy flat object 1.2.3/nudocs-hub-linux-amd64 has different bytes") {
		t.Fatalf("expected legacy flat object immutability error, got: %s", legacyOut)
	}
	if _, statErr := os.Stat(filepath.Join(s3BucketDir, "1.2.3", "manifest.json")); statErr == nil {
		t.Fatalf("expected 1.2.3/manifest.json NOT to be written when legacy flat object differs")
	}
	if _, statErr := os.Stat(latestV2WrittenMarker); statErr == nil {
		t.Fatalf("expected latest-v2.json NOT to be written when legacy flat object differs")
	}
	if flatBytes, err := os.ReadFile(legacyFlatPath); err != nil || string(flatBytes) != "legacy-flat-bytes" {
		t.Fatalf("expected legacy flat object to remain untouched, got %q err=%v", string(flatBytes), err)
	}
	if err := os.Remove(legacyFlatPath); err != nil {
		t.Fatal(err)
	}

	// 2a-bis. Loop 25 P2 #11: If the GitHub tag moves DURING the legacy flat-object scan (after
	//         staging uploads finished), publish-release.sh MUST still abort BEFORE writing
	//         `1.2.3/manifest.json`, flat `1.2.3/*` mirrors, or `latest-v2.json`!
	_ = os.Remove(tagMutatedMarker)
	legacyScanMutateCmd := exec.Command("bash", "publish-release.sh", "1.2.3", retryAssetsDir)
	legacyScanMutateCmd.Env = append(append([]string{}, retryPubEnv...), "MUTATE_ON_LEGACY_SCAN=1")
	if lsmOut, lsmErr := legacyScanMutateCmd.CombinedOutput(); lsmErr == nil {
		t.Fatalf("expected publish-release.sh to abort when tag moved during legacy scan, got: %s", lsmOut)
	} else if !strings.Contains(string(lsmOut), "expected checked-out build commit") {
		t.Fatalf("expected tag mismatch after legacy scan mutation, got: %s", lsmOut)
	}
	if _, statErr := os.Stat(tagMutatedMarker); statErr != nil {
		t.Fatalf("expected simulated legacy-scan tag mutation to have executed before failure")
	}
	if _, statErr := os.Stat(filepath.Join(s3BucketDir, "1.2.3", "manifest.json")); statErr == nil {
		t.Fatalf("expected 1.2.3/manifest.json NOT to be written after tag moved during legacy scan")
	}
	if _, statErr := os.Stat(filepath.Join(s3BucketDir, "1.2.3", "nudocs-hub-linux-amd64")); statErr == nil {
		t.Fatalf("expected flat 1.2.3/nudocs-hub-linux-amd64 NOT to be written after tag moved during legacy scan")
	}
	if _, statErr := os.Stat(latestV2WrittenMarker); statErr == nil {
		t.Fatalf("expected latest-v2.json NOT to be written after tag moved during legacy scan")
	}
	// Restore retryBuildSHA for the control run below.
	if err := os.WriteFile(tagShaFile, []byte(retryBuildSHA+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 2b. With no conflicting legacy flat object, the corrected retry succeeds cleanly, writing
	//     `1.2.3/manifest.json` + `latest-v2.json` while leaving legacy `latest.json` untouched
	//     and writing NO public flat `1.2.3/*` objects (new versions are manifest-only)!
	ctrlCmd := exec.Command("bash", "publish-release.sh", "1.2.3", retryAssetsDir)
	ctrlCmd.Env = retryPubEnv
	if ctrlOut, ctrlErr := ctrlCmd.CombinedOutput(); ctrlErr != nil {
		t.Fatalf("expected corrected retry publish-release.sh run to succeed: %v\n%s", ctrlErr, ctrlOut)
	}
	if _, statErr := os.Stat(latestV2WrittenMarker); statErr != nil {
		t.Fatalf("expected corrected retry run to write latest-v2.json")
	}
	if _, statErr := os.Stat(legacyLatestWrittenMarker); statErr == nil {
		t.Fatalf("expected publish-release.sh NOT to overwrite legacy latest.json (rolling-upgrade compatibility)")
	}
	if _, statErr := os.Stat(filepath.Join(s3BucketDir, "1.2.3", "nudocs-hub-linux-amd64")); statErr == nil {
		t.Fatalf("expected new manifest-backed release NOT to write flat 1.2.3/nudocs-hub-linux-amd64")
	}

	// 2c. Loop 25 P2 #10: Publishing a lower maintenance release (`1.2.3`) when legacy `latest.json`
	//     already points to `3.0.0` (and `latest-v2.json` does not exist yet) MUST NOT create
	//     `latest-v2.json` pointing backwards to `1.2.3`!
	_ = os.Remove(filepath.Join(s3BucketDir, "latest-v2.json"))
	_ = os.Remove(latestV2WrittenMarker)
	if err := os.WriteFile(filepath.Join(s3BucketDir, "latest.json"), []byte(`{"version":"3.0.0"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	maintCmd := exec.Command("bash", "publish-release.sh", "1.2.3", retryAssetsDir)
	maintCmd.Env = retryPubEnv
	if maintOut, maintErr := maintCmd.CombinedOutput(); maintErr != nil {
		t.Fatalf("expected maintenance publish-release.sh to succeed cleanly: %v\n%s", maintErr, maintOut)
	} else if !strings.Contains(string(maintOut), "already points to 3.0.0") {
		t.Fatalf("expected maintenance publish to preserve legacy 3.0.0 pointer, got: %s", maintOut)
	}
	if _, statErr := os.Stat(latestV2WrittenMarker); statErr == nil {
		t.Fatalf("expected latest-v2.json NOT to be created backwards when legacy latest.json is 3.0.0")
	}

	// 2d. Loop 51 P2 #6, Loop 52 P2 #4, Loop 53 P2 #3/#4: Malformed JSON, invalid/leading-zero
	//     version, trailing newline, multi-value stream, UTF-8 BOM, jq NaN extension, or >1024-byte
	//     manifest in legacy `latest.json` MUST warn and STILL promote `latest-v2.json`, while the
	//     same malformed inputs in `latest-v2.json` MUST hard-fail — EVEN when a valid higher
	//     legacy `latest.json` (`3.0.0`) is present!
	malformedManifestCases := []struct {
		name    string
		payload string
	}{
		{name: "malformed_json", payload: "{not-valid-json"},
		{name: "invalid_version", payload: `{"version":"not-a-semver"}`},
		{name: "leading_zero", payload: `{"version":"03.0.0"}`},
		{name: "trailing_newline", payload: "{\"version\":\"3.0.0\\n\"}"},
		{name: "multi_value_stream", payload: "null\n{\"version\":\"3.0.0\"}\n"},
		{name: "utf8_bom", payload: "\xef\xbb\xbf{\"version\":\"3.0.0\"}"},
		{name: "nan_extension", payload: `{"version":"3.0.0","extra":NaN}`},
		{name: "oversized_1025", payload: `{"version":"3.0.0","pad":"` + strings.Repeat("a", 1020) + `"}`},
	}
	for _, tc := range malformedManifestCases {
		_ = os.Remove(filepath.Join(s3BucketDir, "latest-v2.json"))
		_ = os.Remove(latestV2WrittenMarker)
		if err := os.WriteFile(filepath.Join(s3BucketDir, "latest.json"), []byte(tc.payload), 0o644); err != nil {
			t.Fatal(err)
		}
		malCmd := exec.Command("bash", "publish-release.sh", "1.2.3", retryAssetsDir)
		malCmd.Env = retryPubEnv
		if malOut, malErr := malCmd.CombinedOutput(); malErr != nil {
			t.Fatalf("%s: expected publish-release.sh to ignore malformed legacy latest.json and promote latest-v2.json: %v\n%s", tc.name, malErr, malOut)
		} else if !strings.Contains(string(malOut), "ignoring malformed legacy latest.json") {
			t.Fatalf("%s: expected warning about malformed legacy latest.json, got: %s", tc.name, malOut)
		}
		if _, statErr := os.Stat(latestV2WrittenMarker); statErr != nil {
			t.Fatalf("%s: expected latest-v2.json to be promoted despite malformed legacy latest.json", tc.name)
		}
	}
	_ = os.Remove(filepath.Join(s3BucketDir, "latest.json"))
	for _, tc := range malformedManifestCases {
		_ = os.Remove(latestV2WrittenMarker)
		if err := os.WriteFile(filepath.Join(s3BucketDir, "latest-v2.json"), []byte(tc.payload), 0o644); err != nil {
			t.Fatal(err)
		}
		malV2Cmd := exec.Command("bash", "publish-release.sh", "1.2.3", retryAssetsDir)
		malV2Cmd.Env = retryPubEnv
		if malV2Out, malV2Err := malV2Cmd.CombinedOutput(); malV2Err == nil {
			t.Fatalf("%s: expected publish-release.sh to hard-fail on malformed latest-v2.json, got: %s", tc.name, malV2Out)
		}
		if _, statErr := os.Stat(latestV2WrittenMarker); statErr == nil {
			t.Fatalf("%s: expected malformed latest-v2.json NOT to be overwritten", tc.name)
		}
	}
	// Combined Loop 53 P2 #4 fixture: valid higher legacy `latest.json` (`3.0.0`) + malformed
	// `latest-v2.json` + lower maintenance publish (`1.2.3`) MUST hard-fail and preserve `latest-v2.json`!
	_ = os.Remove(latestV2WrittenMarker)
	if err := os.WriteFile(filepath.Join(s3BucketDir, "latest.json"), []byte(`{"version":"3.0.0"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(s3BucketDir, "latest-v2.json"), []byte(`{"version":"03.0.0"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	combinedCmd := exec.Command("bash", "publish-release.sh", "1.2.3", retryAssetsDir)
	combinedCmd.Env = retryPubEnv
	if combinedOut, combinedErr := combinedCmd.CombinedOutput(); combinedErr == nil {
		t.Fatalf("expected publish-release.sh to hard-fail on malformed latest-v2.json even when legacy latest.json is higher, got: %s", combinedOut)
	}
	if _, statErr := os.Stat(latestV2WrittenMarker); statErr == nil {
		t.Fatalf("expected malformed latest-v2.json to be preserved on failure")
	}

	// Loop 54 P2 #6: When neither `python3` nor `node` is available on PATH, `publish-release.sh`
	// MUST fail upfront with ZERO S3 writes (never mistake a missing runtime for malformed legacy JSON)!
	noRuntimeBinDir := t.TempDir()
	for _, tool := range []string{"aws", "jq", "mktemp", "rm", "cat", "grep", "sort", "tail", "cmp", "tr", "wc", "dirname", "pwd", "shasum", "sha256sum", "awk", "sed", "sleep", "bash", "gh", "curl", "diff", "mkdir", "cp"} {
		if tool == "aws" || tool == "gh" || tool == "curl" {
			// Reuse the stub binaries from binDir if present.
			if _, err := os.Stat(filepath.Join(binDir, tool)); err == nil {
				if err := os.Symlink(filepath.Join(binDir, tool), filepath.Join(noRuntimeBinDir, tool)); err != nil {
					t.Fatal(err)
				}
				continue
			}
		}
		if resolved, err := exec.LookPath(tool); err == nil {
			_ = os.Symlink(resolved, filepath.Join(noRuntimeBinDir, tool))
		}
	}
	freshBucketDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(freshBucketDir, "latest.json"), []byte(`{"version":"3.0.0"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	noRuntimeEnv := make([]string, 0, len(retryPubEnv)+1)
	for _, kv := range retryPubEnv {
		if strings.HasPrefix(kv, "PATH=") || strings.HasPrefix(kv, "S3_BUCKET_DIR=") {
			continue
		}
		noRuntimeEnv = append(noRuntimeEnv, kv)
	}
	noRuntimeEnv = append(noRuntimeEnv, "PATH="+noRuntimeBinDir, "S3_BUCKET_DIR="+freshBucketDir)
	noRuntimeCmd := exec.Command("bash", "publish-release.sh", "1.2.3", retryAssetsDir)
	noRuntimeCmd.Env = noRuntimeEnv
	if noRuntimeOut, noRuntimeErr := noRuntimeCmd.CombinedOutput(); noRuntimeErr == nil {
		t.Fatalf("expected publish-release.sh to fail when neither python3 nor node is installed, got: %s", noRuntimeOut)
	}
	entriesAfterNoRuntime, err := os.ReadDir(freshBucketDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entriesAfterNoRuntime) != 1 || entriesAfterNoRuntime[0].Name() != "latest.json" {
		t.Fatalf("expected zero S3 writes when manifest parser runtime is missing, found %d entries", len(entriesAfterNoRuntime))
	}

	// Loop 55 P2 #5: A discoverable-but-broken `python3` (e.g. bad PYTHONHOME) MUST fail the
	// upfront probe with ZERO S3 writes when no working `node` is present, and MUST fall back
	// cleanly to `node` when `node` works!
	brokenPyPath := filepath.Join(noRuntimeBinDir, "python3")
	if err := os.WriteFile(brokenPyPath, []byte("#!/bin/sh\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	brokenPyCmd := exec.Command("bash", "publish-release.sh", "1.2.3", retryAssetsDir)
	brokenPyCmd.Env = noRuntimeEnv
	if brokenPyOut, brokenPyErr := brokenPyCmd.CombinedOutput(); brokenPyErr == nil {
		t.Fatalf("expected publish-release.sh to fail upfront when python3 cannot execute and node is absent, got: %s", brokenPyOut)
	}
	entriesAfterBrokenPy, err := os.ReadDir(freshBucketDir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entriesAfterBrokenPy) != 1 || entriesAfterBrokenPy[0].Name() != "latest.json" {
		t.Fatalf("expected zero S3 writes when python3 fails upfront probe, found %d entries", len(entriesAfterBrokenPy))
	}
	if realNodeOut, nodeErr := exec.Command("node", "-p", "process.execPath").Output(); nodeErr == nil {
		realNodeBin := strings.TrimSpace(string(realNodeOut))
		if err := os.Symlink(realNodeBin, filepath.Join(noRuntimeBinDir, "node")); err != nil {
			t.Fatal(err)
		}
		fallbackNodeCmd := exec.Command("bash", "publish-release.sh", "1.2.3", retryAssetsDir)
		fallbackNodeCmd.Env = noRuntimeEnv
		if fbOut, fbErr := fallbackNodeCmd.CombinedOutput(); fbErr != nil {
			t.Fatalf("expected publish-release.sh to fall back to working node when python3 fails probe: %v\n%s", fbErr, fbOut)
		}
		if _, statErr := os.Stat(filepath.Join(freshBucketDir, "1.2.3", "manifest.json")); statErr != nil {
			t.Fatalf("expected node fallback publish to commit 1.2.3/manifest.json: %v", statErr)
		}
	}
	_ = os.Remove(filepath.Join(s3BucketDir, "latest.json"))
	_ = os.Remove(filepath.Join(s3BucketDir, "latest-v2.json"))
	versionManifestRaw, err := os.ReadFile(filepath.Join(s3BucketDir, "1.2.3", "manifest.json"))
	if err != nil {
		t.Fatalf("expected 1.2.3/manifest.json to be written after verification: %v", err)
	}
	var versionManifest struct {
		Version string `json:"version"`
		Prefix  string `json:"prefix"`
	}
	if err := json.Unmarshal(versionManifestRaw, &versionManifest); err != nil {
		t.Fatalf("invalid 1.2.3/manifest.json: %v", err)
	}
	if versionManifest.Version != "1.2.3" || !strings.HasPrefix(versionManifest.Prefix, "builds/1.2.3/"+retryBuildSHA+"-") {
		t.Fatalf("unexpected 1.2.3/manifest.json: %+v", versionManifest)
	}
	if gotBytes, err := os.ReadFile(filepath.Join(s3BucketDir, versionManifest.Prefix, "nudocs-hub-linux-amd64")); err != nil || string(gotBytes) != "corrected-retry-bin-nudocs-hub-linux-amd64" {
		t.Fatalf("staged object under manifest prefix missing or wrong: %q err=%v", string(gotBytes), err)
	}
	// Restore tagShaFile to buildSHA for the draft-upload guard checks below.
	if err := os.WriteFile(tagShaFile, []byte(buildSHA+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 3. Per-asset draft guard: if a draft becomes public right after the 1st asset upload, the
	//    2nd `upload-draft-asset` invocation MUST refuse BEFORE invoking curl!
	draftReleaseJSON := func(draft bool) string {
		return fmt.Sprintf(
			`{"id":42,"tag_name":"cli-v1.2.3","draft":%t,"prerelease":false,"upload_url":"https://uploads.github.com/repos/acme/nudocs-hub/releases/42/assets{?name,label}","assets":[]}`,
			draft,
		)
	}
	if err := os.WriteFile(relStateFile, []byte(draftReleaseJSON(true)), 0o644); err != nil {
		t.Fatal(err)
	}
	uploadedLog := filepath.Join(tmp, "uploaded-assets.log")
	curlStub := fmt.Sprintf(`#!/usr/bin/env bash
set -euo pipefail
args="$*"
echo "$args" >> %q
# Immediately publish the release right after the first asset upload completes!
cat <<'JSON' > %q
%s
JSON
`, uploadedLog, relStateFile, draftReleaseJSON(false))
	if err := os.WriteFile(filepath.Join(binDir, "curl"), []byte(curlStub), 0o755); err != nil {
		t.Fatal(err)
	}
	asset1 := filepath.Join(assetsDir, "nudocs-hub-linux-amd64")
	asset2 := filepath.Join(assetsDir, "nudocs-hub-linux-arm64")
	uploadEnv := append(append([]string{}, basePubEnv...), "GH_TOKEN=test-token")

	up1 := exec.Command("bash", "verify-github-release.sh", "upload-draft-asset", "42", asset1)
	up1.Env = uploadEnv
	if out1, err1 := up1.CombinedOutput(); err1 != nil {
		t.Fatalf("expected 1st draft upload to succeed: %v\n%s", err1, out1)
	}
	up2 := exec.Command("bash", "verify-github-release.sh", "upload-draft-asset", "42", asset2)
	up2.Env = uploadEnv
	out2, err2 := up2.CombinedOutput()
	if err2 == nil {
		t.Fatalf("expected 2nd upload to fail after draft became public, got: %s", out2)
	}
	if !strings.Contains(string(out2), "failed pre-upload draft verification") {
		t.Fatalf("expected pre-upload draft verification error, got: %s", out2)
	}
	logBytes, err := os.ReadFile(uploadedLog)
	if err != nil {
		t.Fatalf("read uploaded log: %v", err)
	}
	if !strings.Contains(string(logBytes), "name=nudocs-hub-linux-amd64") {
		t.Fatalf("expected 1st asset in upload log, got: %s", logBytes)
	}
	if strings.Contains(string(logBytes), "name=nudocs-hub-linux-arm64") {
		t.Fatalf("expected 2nd asset NOT to be uploaded after draft became public, got: %s", logBytes)
	}

	// 4. Starter-asset cleanup guard: if an asset listed as starter/0 finished uploading (`uploaded`,
	//    1024 bytes) before cleanup runs, `cleanup-starter-asset` MUST NOT issue DELETE and MUST
	//    report `uploaded` so the workflow downloads and byte-compares it instead!
	deleteLog := filepath.Join(tmp, "gh-delete.log")
	ghCleanupStub := fmt.Sprintf(`#!/usr/bin/env bash
set -euo pipefail
args="$*"
case "$args" in
  *"-X DELETE"*)
    echo "$args" >> %q
    exit 0
    ;;
  *"git/ref/tags/"*)
    sha=$(tr -d '[:space:]' < %q)
    printf '{"object":{"type":"commit","sha":"%%s"}}\n' "$sha"
    exit 0
    ;;
  *"releases/42"*)
    cat %q
    exit 0
    ;;
esac
echo "unexpected gh args: $args" >&2
exit 1
`, deleteLog, tagShaFile, relStateFile)
	if err := os.WriteFile(filepath.Join(binDir, "gh"), []byte(ghCleanupStub), 0o755); err != nil {
		t.Fatal(err)
	}
	finishedUploadJSON := `{"id":42,"tag_name":"cli-v1.2.3","draft":true,"prerelease":false,"assets":[{"id":101,"name":"nudocs-hub-linux-amd64","state":"uploaded","size":1024}]}`
	if err := os.WriteFile(relStateFile, []byte(finishedUploadJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	cleanupCmd := exec.Command("bash", "verify-github-release.sh", "cleanup-starter-asset", "42", "101", "nudocs-hub-linux-amd64")
	cleanupCmd.Env = uploadEnv
	cleanupOut, cleanupErr := cleanupCmd.CombinedOutput()
	if cleanupErr != nil {
		t.Fatalf("expected cleanup-starter-asset to succeed when upload finished: %v\n%s", cleanupErr, cleanupOut)
	}
	if strings.TrimSpace(string(cleanupOut)) != "uploaded" {
		t.Fatalf("expected cleanup-starter-asset to report 'uploaded', got: %q", string(cleanupOut))
	}
	if _, statErr := os.Stat(deleteLog); statErr == nil {
		t.Fatalf("expected cleanup-starter-asset NOT to delete an asset that finished uploading")
	}

	// 4b. Loop 37 P2 #11: A recently created `starter/0` asset (possibly still actively uploading
	//     and transitioning to `uploaded` right after the read!) MUST NOT be deleted; only a
	//     stale abandoned starter past CLI_RELEASE_STARTER_MIN_AGE_SECS may be deleted, AND the
	//     release workflow MUST serialize runs per tag via `concurrency`.
	wfBytes, err := os.ReadFile(filepath.Join("..", "..", ".github", "workflows", "cli-publish.yml"))
	if err != nil {
		t.Fatalf("read cli-publish.yml: %v", err)
	}
	if !strings.Contains(string(wfBytes), "group: nudocs-hub-cli-publication") {
		t.Fatalf("expected serialized CLI concurrency group in cli-publish.yml")
	}

	recentStarterJSON := `{"id":42,"tag_name":"cli-v1.2.3","draft":true,"prerelease":false,"assets":[{"id":101,"name":"nudocs-hub-linux-amd64","state":"starter","size":0,"updated_at":"2026-12-07T07:29:55Z"}]}`
	if err := os.WriteFile(relStateFile, []byte(recentStarterJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	cleanupRecentCmd := exec.Command("bash", "verify-github-release.sh", "cleanup-starter-asset", "42", "101", "nudocs-hub-linux-amd64")
	cleanupRecentCmd.Env = append(append([]string{}, uploadEnv...), "CLI_RELEASE_NOW_EPOCH=1796628600")
	cleanupRecentOut, cleanupRecentErr := cleanupRecentCmd.CombinedOutput()
	if cleanupRecentErr == nil {
		t.Fatalf("expected recent possibly-active starter/0 asset NOT to be deleted, got: %s", cleanupRecentOut)
	}
	if !strings.Contains(string(cleanupRecentOut), "may still have an active upload") {
		t.Fatalf("expected active-upload refusal message, got: %s", cleanupRecentOut)
	}
	if _, statErr := os.Stat(deleteLog); statErr == nil {
		t.Fatalf("expected ZERO DELETE calls for a recent starter/0 asset")
	}

	// Control: when the fresh read confirms the asset is a genuinely stale starter/0 (idle > 600s), cleanup deletes it cleanly.
	stillStarterJSON := `{"id":42,"tag_name":"cli-v1.2.3","draft":true,"prerelease":false,"assets":[{"id":101,"name":"nudocs-hub-linux-amd64","state":"starter","size":0,"updated_at":"2026-12-07T07:00:00Z"}]}`
	if err := os.WriteFile(relStateFile, []byte(stillStarterJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	cleanupDelCmd := exec.Command("bash", "verify-github-release.sh", "cleanup-starter-asset", "42", "101", "nudocs-hub-linux-amd64")
	cleanupDelCmd.Env = append(append([]string{}, uploadEnv...), "CLI_RELEASE_NOW_EPOCH=1796628600")
	cleanupDelOut, cleanupDelErr := cleanupDelCmd.CombinedOutput()
	if cleanupDelErr != nil {
		t.Fatalf("expected cleanup-starter-asset to delete genuine starter/0 asset: %v\n%s", cleanupDelErr, cleanupDelOut)
	}
	if strings.TrimSpace(string(cleanupDelOut)) != "deleted" {
		t.Fatalf("expected cleanup-starter-asset to report 'deleted', got: %q", string(cleanupDelOut))
	}
	if _, statErr := os.Stat(deleteLog); statErr != nil {
		t.Fatalf("expected cleanup-starter-asset to invoke DELETE for genuine starter/0 asset")
	}
}

func TestInstallScriptDocumentedPinnedPipelineWithoutJSONParser(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell pipeline test")
	}
	// Keep checking the public quickstart while the candidate is unpublished.
	readmeRaw, err := os.ReadFile(filepath.Join("..", "..", "README.md"))
	if err != nil {
		t.Fatal(err)
	}
	pipeline := "https://raw.githubusercontent.com/nutrient-io/nudocs-hub/v" + version + "/packages/cli/install.sh | NUDOCS_HUB_VERSION=" + version + " sh"
	if !strings.Contains(string(readmeRaw), pipeline) {
		t.Fatalf("README.md must pin the installer and CLI with %q", pipeline)
	}
	if strings.Contains(string(readmeRaw), "NUDOCS_HUB_VERSION="+version+" curl") {
		t.Fatalf("README.md must not put NUDOCS_HUB_VERSION before curl in a pipe")
	}

	// The CLI has its own release tag. Test the next installer independently
	// of the currently published version, including the exact download URLs.
	const candidate = "0.1.1"
	const scriptURL = "https://raw.githubusercontent.com/nutrient-io/nudocs-hub/cli-v" + candidate + "/packages/cli/install.sh"
	const command = "curl -q --proto '=https' --proto-redir '=https' -fsSL " + scriptURL + " | NUDOCS_HUB_VERSION=" + candidate + " sh"
	cliReadme, err := os.ReadFile("README.md")
	if err != nil || !strings.Contains(string(cliReadme), command) {
		t.Fatalf("CLI README.md must pin both the installer and the binary: %s", command)
	}

	tmp := t.TempDir()
	binDir := filepath.Join(tmp, "bin")
	installDir := filepath.Join(tmp, "install")
	if err := os.MkdirAll(binDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(installDir, 0o755); err != nil {
		t.Fatal(err)
	}

	// Build a minimal PATH that has NO jq, python3, or node, plus a stub curl serving install.sh,
	// SHA256SUMS, and the binary locally.
	for _, tool := range []string{"uname", "mktemp", "rm", "tr", "awk", "grep", "chmod", "mv", "ln", "mkdir", "cat", "sh", "shasum", "sha256sum", "head", "sed", "wc", "install"} {
		if path, lookErr := exec.LookPath(tool); lookErr == nil {
			_ = os.Symlink(path, filepath.Join(binDir, tool))
		}
	}
	osName := runtime.GOOS
	archName := runtime.GOARCH
	assetName := fmt.Sprintf("nudocs-hub-%s-%s", osName, archName)
	fakeBin := []byte("#!/bin/sh\necho fake-nudocs-hub-" + candidate + "\n")
	sumHex := fmt.Sprintf("%x", sha256.Sum256(fakeBin))
	installScriptPath, err := filepath.Abs("install.sh")
	if err != nil {
		t.Fatal(err)
	}
	assetFile := filepath.Join(tmp, assetName)
	sumsFile := filepath.Join(tmp, "SHA256SUMS")
	if err := os.WriteFile(assetFile, fakeBin, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sumsFile, []byte(fmt.Sprintf("%s  %s\n", sumHex, assetName)), 0o644); err != nil {
		t.Fatal(err)
	}

	curlStub := fmt.Sprintf(`#!/bin/sh
set -eu
out=""
hdr=""
write_out=""
url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o|--output) out="$2"; shift 2 ;;
    -D|--dump-header) hdr="$2"; shift 2 ;;
    -w) write_out="$2"; shift 2 ;;
    --proto|--proto-redir|--max-time|--connect-timeout|--max-filesize|--max-redirs|-H) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
emit() {
  if [ -n "$hdr" ]; then
    printf 'HTTP/2 200\r\n\r\n' > "$hdr"
  fi
  if [ -n "$out" ]; then
    cat "$1" > "$out"
  else
    cat "$1"
  fi
  if [ -n "$write_out" ]; then
    printf '200'
  fi
}
case "$url" in
  %q)
    emit %q
    ;;
  https://github.com/nutrient-io/nudocs-hub/releases/download/cli-v%s/SHA256SUMS)
    emit %q
    ;;
  https://github.com/nutrient-io/nudocs-hub/releases/download/cli-v%s/%s)
    emit %q
    ;;
  *)
    echo "unexpected curl url (should not query GitHub API or latest): $url" >&2
    exit 1
    ;;
esac
`, scriptURL, installScriptPath, candidate, sumsFile, candidate, assetName, assetFile)
	if err := os.WriteFile(filepath.Join(binDir, "curl"), []byte(curlStub), 0o755); err != nil {
		t.Fatal(err)
	}

	cmd := exec.Command("sh", "-c", command)
	cmd.Env = []string{
		"PATH=" + binDir,
		"HOME=" + tmp,
		"NUDOCS_HUB_INSTALL_DIR=" + installDir,
	}
	out, runErr := cmd.CombinedOutput()
	if runErr != nil {
		t.Fatalf("documented pinned pipeline failed on parser-free PATH: %v\n%s", runErr, out)
	}
	for _, name := range []string{"nudocs-hub", "nhub"} {
		if installed, err := os.ReadFile(filepath.Join(installDir, name)); err != nil || !bytes.Equal(installed, fakeBin) {
			t.Fatalf("expected verified %s binary to be installed: %v\n%s", name, err, out)
		}
	}
}

func TestInstallScriptRefusesExistingDirectoryTargets(t *testing.T) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
		t.Skip("install.sh targets POSIX darwin/linux")
	}
	assetName := fmt.Sprintf("nudocs-hub-%s-%s", runtime.GOOS, runtime.GOARCH)
	fakeBin := []byte("#!/bin/sh\necho ok\n")
	sumHex := fmt.Sprintf("%x", sha256.Sum256(fakeBin))

	for _, existingDirName := range []string{"nudocs-hub", "nhub", "nhub-symlink-to-dir"} {
		t.Run(existingDirName, func(t *testing.T) {
			tmp := t.TempDir()
			binDir := filepath.Join(tmp, "bin")
			installDir := filepath.Join(tmp, "install")
			if err := os.MkdirAll(binDir, 0o755); err != nil {
				t.Fatal(err)
			}
			var collisionDir string
			if existingDirName == "nhub-symlink-to-dir" {
				if err := os.MkdirAll(installDir, 0o755); err != nil {
					t.Fatal(err)
				}
				collisionDir = filepath.Join(tmp, "real-target-dir")
				if err := os.MkdirAll(collisionDir, 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.Symlink(collisionDir, filepath.Join(installDir, "nhub")); err != nil {
					t.Fatal(err)
				}
			} else {
				collisionDir = filepath.Join(installDir, existingDirName)
				if err := os.MkdirAll(collisionDir, 0o755); err != nil {
					t.Fatal(err)
				}
			}
			sentinelPath := filepath.Join(collisionDir, "sentinel.txt")
			if err := os.WriteFile(sentinelPath, []byte("keep-me\n"), 0o644); err != nil {
				t.Fatal(err)
			}

			assetFile := filepath.Join(tmp, assetName)
			sumsFile := filepath.Join(tmp, "SHA256SUMS")
			if err := os.WriteFile(assetFile, fakeBin, 0o644); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(sumsFile, []byte(fmt.Sprintf("%s  %s\n", sumHex, assetName)), 0o644); err != nil {
				t.Fatal(err)
			}
			curlStub := fmt.Sprintf(`#!/bin/sh
set -eu
out=""
hdr=""
write_out=""
url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o|--output) out="$2"; shift 2 ;;
    -D|--dump-header) hdr="$2"; shift 2 ;;
    -w) write_out="$2"; shift 2 ;;
    --proto|--proto-redir|--max-time|--connect-timeout|--max-filesize|--max-redirs|-H) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
emit() {
  if [ -n "$hdr" ]; then printf 'HTTP/2 200\r\n\r\n' > "$hdr"; fi
  if [ -n "$out" ]; then cat "$1" > "$out"; else cat "$1"; fi
  if [ -n "$write_out" ]; then printf '200'; fi
}
case "$url" in
  */SHA256SUMS) emit %q ;;
  */%s) emit %q ;;
  *) echo "unexpected curl url: $url" >&2; exit 1 ;;
esac
`, sumsFile, assetName, assetFile)
			if err := os.WriteFile(filepath.Join(binDir, "curl"), []byte(curlStub), 0o755); err != nil {
				t.Fatal(err)
			}

			cmd := exec.Command("sh", "install.sh")
			cmd.Env = append(
				os.Environ(),
				"PATH="+binDir+string(os.PathListSeparator)+os.Getenv("PATH"),
				"NUDOCS_HUB_VERSION=1.0.0",
				"NUDOCS_HUB_DOWNLOAD_BASE=https://example.test",
				"NUDOCS_HUB_INSTALL_DIR="+installDir,
			)
			out, err := cmd.CombinedOutput()
			if err == nil {
				t.Fatalf("expected install.sh to fail when %s is a directory, got: %s", existingDirName, out)
			}
			if !strings.Contains(string(out), "already exists as a directory") {
				t.Fatalf("expected existing directory error, got: %s", out)
			}
			got, readErr := os.ReadFile(sentinelPath)
			if readErr != nil || string(got) != "keep-me\n" {
				t.Fatalf("expected sentinel inside %s to remain intact, got %q err=%v", existingDirName, string(got), readErr)
			}
			// Neither target should have been partially installed when the other collided!
			if existingDirName == "nhub" || existingDirName == "nhub-symlink-to-dir" {
				if _, statErr := os.Stat(filepath.Join(installDir, "nudocs-hub")); statErr == nil {
					t.Fatalf("expected nudocs-hub NOT to be installed when nhub resolves to a directory")
				}
				if _, statErr := os.Lstat(filepath.Join(collisionDir, "nudocs-hub")); statErr == nil {
					t.Fatalf("expected install.sh NOT to place a symlink inside the symlinked target directory")
				}
			}
		})
	}
}

func TestInstallScriptRejectsEmptyAndOversizedBinaries(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell installer test")
	}
	// Loop 37 P2 #10: install.sh MUST enforce 1-byte minimum and max-binary-size cap before
	// replacing an existing executable, even when SHA256SUMS matches the empty/oversized asset!
	assetName := fmt.Sprintf("nudocs-hub-%s-%s", runtime.GOOS, runtime.GOARCH)
	emptyDigest := fmt.Sprintf("%x", sha256.Sum256(nil))
	oversizedPayload := bytes.Repeat([]byte("A"), 2048)
	oversizedDigest := fmt.Sprintf("%x", sha256.Sum256(oversizedPayload))

	for _, tc := range []struct {
		name     string
		payload  []byte
		digest   string
		maxBytes string
	}{
		{name: "zero-byte", payload: nil, digest: emptyDigest, maxBytes: "67108864"},
		{name: "oversized", payload: oversizedPayload, digest: oversizedDigest, maxBytes: "1024"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			installDir := t.TempDir()
			existingBin := filepath.Join(installDir, "nudocs-hub")
			if err := os.WriteFile(existingBin, []byte("#!/bin/sh\necho working-cli\n"), 0o755); err != nil {
				t.Fatal(err)
			}
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case strings.HasSuffix(r.URL.Path, "/SHA256SUMS"):
					_, _ = fmt.Fprintf(w, "%s  %s\n", tc.digest, assetName)
				case strings.HasSuffix(r.URL.Path, "/"+assetName):
					_, _ = w.Write(tc.payload)
				default:
					http.NotFound(w, r)
				}
			}))
			defer srv.Close()

			cmd := exec.Command("sh", "install.sh")
			cmd.Env = append(
				os.Environ(),
				"NUDOCS_HUB_VERSION=1.0.0",
				"NUDOCS_HUB_DOWNLOAD_BASE="+srv.URL,
				"NUDOCS_HUB_INSTALL_DIR="+installDir,
				"NUDOCS_HUB_MAX_BINARY_BYTES="+tc.maxBytes,
			)
			out, err := cmd.CombinedOutput()
			if err == nil {
				t.Fatalf("expected install.sh to reject %s binary, got: %s", tc.name, out)
			}
			got, readErr := os.ReadFile(existingBin)
			if readErr != nil || string(got) != "#!/bin/sh\necho working-cli\n" {
				t.Fatalf("expected existing executable to survive %s failure, got %q err=%v", tc.name, string(got), readErr)
			}
		})
	}
}

func TestInstallScriptRejectsOversizedReleasesDiscovery(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell install.sh test skipped on Windows")
	}
	installDir := t.TempDir()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/repos/") && strings.HasSuffix(r.URL.Path, "/releases") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[{"tag_name":"cli-v1.0.0","draft":false,"prerelease":false,"body":"` + strings.Repeat("x", 2048) + `"}]`))
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	cmd := exec.Command("sh", "install.sh")
	cmd.Env = append(
		os.Environ(),
		"NUDOCS_HUB_API_BASE="+srv.URL,
		"NUDOCS_HUB_DOWNLOAD_BASE="+srv.URL,
		"NUDOCS_HUB_INSTALL_DIR="+installDir,
		"NUDOCS_HUB_MAX_RELEASES_JSON_BYTES=256",
	)
	out, err := cmd.CombinedOutput()
	if err == nil {
		t.Fatalf("expected install.sh to reject oversized releases discovery JSON, got: %s", out)
	}
	if !strings.Contains(string(out), "exceeded 256-byte limit") && !strings.Contains(string(out), "failed to query GitHub Releases API") {
		t.Fatalf("unexpected error output for oversized releases discovery: %s", out)
	}

	// Leading-zero octal values must be rejected cleanly before shell arithmetic.
	octalCmd := exec.Command("sh", "install.sh")
	octalCmd.Env = append(
		os.Environ(),
		"NUDOCS_HUB_API_BASE="+srv.URL,
		"NUDOCS_HUB_DOWNLOAD_BASE="+srv.URL,
		"NUDOCS_HUB_INSTALL_DIR="+installDir,
		"NUDOCS_HUB_MAX_RELEASES_JSON_BYTES=02097152",
	)
	octalOut, octalErr := octalCmd.CombinedOutput()
	if octalErr == nil {
		t.Fatalf("expected install.sh to reject leading-zero NUDOCS_HUB_MAX_RELEASES_JSON_BYTES, got: %s", octalOut)
	}
	if !strings.Contains(string(octalOut), "positive base-10 integer") {
		t.Fatalf("expected base-10 validation message for leading-zero budget, got: %s", octalOut)
	}
}
