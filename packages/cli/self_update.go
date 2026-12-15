package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gofrs/flock"
)

const (
	maxUpdateBytes      = 64 << 20
	updateCheckInterval = 24 * time.Hour
	updateCheckTimeout  = 2 * time.Second
)

var (
	updateCheckCancelBackoff = 15 * time.Minute
	releasePlatform          = func() (string, string) { return runtime.GOOS, runtime.GOARCH }
)

var releaseVersion = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)

type cliUpdater struct {
	url    string
	client http.Client
}

// normalizeReleaseURL validates an explicit HUB_RELEASE_URL, keeping remote
// release distribution strictly on HTTPS (local loopback HTTP allowed for tests).
func normalizeReleaseURL(raw string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", usageError("HUB_RELEASE_URL must be a clean https URL")
	}
	origin := u.Scheme + "://" + u.Host
	if u.Scheme != "https" && !(u.Scheme == "http" && isLoopbackOrigin(origin)) {
		return "", usageError("refusing plain http HUB_RELEASE_URL for a non-loopback publisher")
	}
	return strings.TrimRight(u.String(), "/"), nil
}

// releaseURL never derives update authority from the logged-in Hub URL; switching accounts
// cannot change which publisher is trusted to replace the CLI executable.
func releaseURL() (string, error) {
	if raw := strings.TrimSpace(os.Getenv("HUB_RELEASE_URL")); raw != "" {
		return normalizeReleaseURL(raw)
	}
	return "", usageError("download the latest cli-v release for your platform from GitHub Releases (https://github.com/nutrient-io/nudocs-hub/releases) or set HUB_RELEASE_URL to your CLI publisher's release endpoint and rerun 'nhub self-update'")
}

func newCLIUpdaterFor(releaseURL string) *cliUpdater {
	return &cliUpdater{
		url: releaseURL,
		client: http.Client{CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}},
	}
}

// updateUnavailableError signals that a newer version is published in a current-format manifest
// without a verified binary for this platform (distinct from being up to date).
type updateUnavailableError struct {
	version string
	goos    string
	goarch  string
}

func (e *updateUnavailableError) Error() string {
	return fmt.Sprintf("nhub %s is available, but no verified binary is published for %s/%s", e.version, e.goos, e.goarch)
}

func (c *cli) runSelfUpdate(releaseTarget, executable, current, goos, goarch string) error {
	next, err := newCLIUpdaterFor(releaseTarget).updateWithMode(executable, current, goos, goarch, 15*time.Second, true, nil)
	if err != nil {
		return err
	}
	if next == "" {
		c.out("nhub %s is up to date\n", current)
	} else {
		c.out("Updated nhub to %s\n", next)
	}
	return nil
}

func (c *cli) selfUpdate(args []string) error {
	if len(args) != 0 {
		return usageError("usage: nhub self-update")
	}
	releaseTarget, err := releaseURL()
	if err != nil {
		return err
	}
	executable, err := installedCLIPath()
	if err != nil {
		return err
	}
	return c.runSelfUpdate(releaseTarget, executable, version, runtime.GOOS, runtime.GOARCH)
}

// startUpdateCheck launches an asynchronous, non-blocking check for a newer CLI release at most
// once per updateCheckInterval (24h). Callers inspect the returned channel after their command
// finishes so interactive invocations never stall before running. A non-blocking per-directory
// lock is acquired and a short retry backoff stamp is written before returning so fast commands
// that exit immediately never hammer a slow release endpoint; once the lookup finishes without
// parent cancellation, the full 24h stamp (and any discovered version) replaces the backoff.
func (c *cli) startUpdateCheck(ctx context.Context) <-chan string {
	if os.Getenv("HUB_AUTO_UPDATE") == "0" || c.configDir == "" || !c.terminal || !c.stderrTerminal {
		return nil
	}
	if _, err := releaseAsset(releasePlatform()); err != nil {
		return nil
	}
	releaseTarget, err := releaseURL()
	if err != nil {
		return nil
	}
	u := newCLIUpdaterFor(releaseTarget)
	stamp := filepath.Join(c.configDir, "cli-update-checked")
	if os.MkdirAll(filepath.Dir(stamp), 0700) != nil {
		return nil
	}
	lock := flock.New(stamp + ".lock")
	locked, err := lock.TryLock()
	if err != nil || !locked {
		return nil
	}
	pending, due := inspectUpdateStamp(stamp, time.Now())
	if !due {
		_ = lock.Close()
		if pending != "" && newerRelease(pending, version) {
			ch := make(chan string, 1)
			ch <- pending
			close(ch)
			return ch
		}
		return nil
	}
	// Persist the short backoff before starting the goroutine so immediate process exit still
	// throttles back-to-back short commands without spending the full 24h check budget.
	if !writeUpdateCheckStamp(stamp, "", time.Now().Add(-updateCheckInterval+updateCheckCancelBackoff)) {
		_ = lock.Close()
		return nil
	}
	current := version
	ch := make(chan string, 1)
	go func() {
		defer close(ch)
		unlocked := false
		defer func() {
			if !unlocked {
				_ = lock.Close()
			}
		}()
		checkCtx, cancel := context.WithTimeout(ctx, updateCheckTimeout)
		defer cancel()
		next, err := u.latestNewer(checkCtx, current)
		if ctx.Err() != nil {
			return
		}
		if err == nil && next != "" {
			writeUpdateCheckStamp(stamp, next, time.Now())
			// Release the flock before signaling ch so the command receiving next can claim it
			// immediately via TryLock without racing this goroutine's deferred unlock.
			_ = lock.Close()
			unlocked = true
			ch <- next
			return
		}
		writeUpdateCheckStamp(stamp, "", time.Now())
	}()
	return ch
}

// claimUpdateNotice atomically claims and clears a matching persisted pending version from the
// daily stamp (preserving its ModTime) so concurrent commands print the notice at most once.
func (c *cli) claimUpdateNotice(expected string) bool {
	if c.startUpdateCheckFn != nil {
		return true
	}
	if c.configDir == "" {
		return false
	}
	stamp := filepath.Join(c.configDir, "cli-update-checked")
	lock := flock.New(stamp + ".lock")
	locked, err := lock.TryLock()
	if err != nil || !locked {
		return false
	}
	defer lock.Close()
	info, err := os.Stat(stamp)
	if err != nil {
		return false
	}
	data, err := os.ReadFile(stamp)
	if err != nil || strings.TrimSpace(string(data)) != expected {
		return false
	}
	return writeUpdateCheckStamp(stamp, "", info.ModTime())
}

func inspectUpdateStamp(stamp string, now time.Time) (pending string, due bool) {
	info, err := os.Stat(stamp)
	if err != nil || now.Sub(info.ModTime()) >= updateCheckInterval {
		return "", true
	}
	data, err := os.ReadFile(stamp)
	if err != nil {
		return "", false
	}
	saved := strings.TrimSpace(string(data))
	if releaseVersion.MatchString(saved) {
		return saved, false
	}
	return "", false
}

func updateCheckDue(stamp string, now time.Time) bool {
	_, due := inspectUpdateStamp(stamp, now)
	return due
}

func writeUpdateCheckStamp(stamp, pending string, now time.Time) bool {
	var body []byte
	if pending != "" {
		body = []byte(pending + "\n")
	}
	if os.WriteFile(stamp, body, 0600) != nil {
		return false
	}
	return os.Chtimes(stamp, now, now) == nil
}

func recordUpdateCheck(stamp string, now time.Time) bool {
	if os.MkdirAll(filepath.Dir(stamp), 0700) != nil {
		return false
	}
	lock := flock.New(stamp + ".lock")
	locked, err := lock.TryLock()
	if err != nil || !locked {
		return false
	}
	defer lock.Close()
	if !updateCheckDue(stamp, now) {
		return false
	}
	return writeUpdateCheckStamp(stamp, "", now)
}

func (u *cliUpdater) latestNewer(ctx context.Context, current string) (string, error) {
	if !releaseVersion.MatchString(current) {
		return "", fmt.Errorf("invalid installed CLI version %q", current)
	}
	data, err := u.metadata(ctx, "/latest.json")
	if err != nil {
		return "", err
	}
	var manifest struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(data, &manifest); err != nil || !releaseVersion.MatchString(manifest.Version) {
		return "", errors.New("invalid latest CLI release manifest")
	}
	if !newerRelease(manifest.Version, current) {
		return "", nil
	}
	return manifest.Version, nil
}

func installedCLIPath() (string, error) {
	executable, err := os.Executable()
	if err != nil {
		return "", err
	}
	return filepath.EvalSymlinks(executable)
}

func (u *cliUpdater) get(ctx context.Context, path string) (io.ReadCloser, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.url+path, nil)
	if err != nil {
		return nil, err
	}
	resp, err := u.client.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		resp.Body.Close()
		return nil, fmt.Errorf("CLI release %s returned HTTP %d", path, resp.StatusCode)
	}
	return resp.Body, nil
}

func (u *cliUpdater) metadata(ctx context.Context, path string) ([]byte, error) {
	body, err := u.get(ctx, path)
	if err != nil {
		return nil, err
	}
	defer body.Close()
	const limit = 4096
	data, err := io.ReadAll(io.LimitReader(body, limit+1))
	if len(data) > limit {
		return nil, errors.New("CLI release metadata exceeds size limit")
	}
	return data, err
}

func (u *cliUpdater) update(executable, current, goos, goarch string, checkTimeout time.Duration, confirm func(string) bool) (string, error) {
	return u.updateWithMode(executable, current, goos, goarch, checkTimeout, false, confirm)
}

func (u *cliUpdater) updateWithMode(executable, current, goos, goarch string, checkTimeout time.Duration, interactive bool, confirm func(string) bool) (string, error) {
	if !releaseVersion.MatchString(current) {
		return "", fmt.Errorf("invalid installed CLI version %q", current)
	}
	asset, err := releaseAsset(goos, goarch)
	if err != nil {
		return "", err
	}
	installed, err := os.Stat(executable)
	if err != nil {
		return "", err
	}
	manifestPath := "/latest.json"
	if interactive {
		manifestPath = "/latest.json?mode=interactive"
	}
	checkCtx, cancel := context.WithTimeout(context.Background(), checkTimeout)
	data, err := u.metadata(checkCtx, manifestPath)
	cancel()
	if err != nil {
		return "", err
	}
	var manifest struct {
		Version               string          `json:"version"`
		Assets                json.RawMessage `json:"assets"`
		InconclusivePlatforms []string        `json:"inconclusive_platforms"`
	}
	if err := json.Unmarshal(data, &manifest); err != nil || !releaseVersion.MatchString(manifest.Version) {
		return "", errors.New("invalid latest CLI release manifest")
	}
	if !newerRelease(manifest.Version, current) {
		return "", nil
	}

	legacy, _ := legacyReleaseAsset(goos, goarch)
	preferred := asset
	if len(manifest.Assets) > 0 {
		// Current-format manifest: distinguish an explicitly present `"assets": null` or malformed
		// value from a genuinely omitted `assets` field so publishers cannot trigger legacy guessing.
		var assetsMap map[string]string
		if err := json.Unmarshal(manifest.Assets, &assetsMap); err != nil || assetsMap == nil {
			return "", errors.New("invalid latest CLI release manifest assets")
		}
		platformKey := goos + "-" + goarch
		advertised := assetsMap[platformKey]
		if advertised == "" {
			for _, inc := range manifest.InconclusivePlatforms {
				if inc == platformKey {
					return "", fmt.Errorf("CLI release availability for %s/%s could not be verified right now; please retry", goos, goarch)
				}
			}
			return "", &updateUnavailableError{version: manifest.Version, goos: goos, goarch: goarch}
		}
		if advertised != asset && (legacy == "" || advertised != legacy) {
			return "", fmt.Errorf("unexpected CLI release asset %q for %s/%s", advertised, goos, goarch)
		}
		preferred = advertised
	}
	if confirm != nil && !confirm(manifest.Version) {
		return "", nil
	}

	downloadCtx, cancelDownload := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancelDownload()
	dir := "/v/" + manifest.Version + "/"
	sums, err := u.metadata(downloadCtx, dir+"SHA256SUMS")
	if err != nil {
		return "", err
	}
	sumMap, err := parseReleaseChecksums(sums)
	if err != nil {
		return "", err
	}
	asset = preferred
	checksum, ok := sumMap[asset]
	if !ok && len(manifest.Assets) == 0 && legacy != "" && asset != legacy {
		// Compatibility fallback ONLY when primary is genuinely absent from a validated SHA256SUMS
		// on a legacy version-only manifest (never when SHA256SUMS is malformed or duplicated).
		if legacySum, legacyOK := sumMap[legacy]; legacyOK {
			asset = legacy
			checksum = legacySum
			ok = true
		}
	}
	if !ok {
		return "", fmt.Errorf("missing SHA-256 entry for %s", asset)
	}
	if err := u.install(downloadCtx, dir+asset, checksum, executable, installed); err != nil {
		return "", err
	}
	return manifest.Version, nil
}

func releaseAsset(goos, goarch string) (string, error) {
	if (goos != "linux" && goos != "darwin" && goos != "windows") || (goarch != "amd64" && goarch != "arm64") {
		return "", fmt.Errorf("no CLI release for %s/%s", goos, goarch)
	}
	name := "nudocs-hub-" + goos + "-" + goarch
	if goos == "windows" {
		name += ".exe"
	}
	return name, nil
}

func legacyReleaseAsset(goos, goarch string) (string, error) {
	if (goos != "linux" && goos != "darwin" && goos != "windows") || (goarch != "amd64" && goarch != "arm64") {
		return "", fmt.Errorf("no CLI release for %s/%s", goos, goarch)
	}
	name := "hub-" + goos + "-" + goarch
	if goos == "windows" {
		name += ".exe"
	}
	return name, nil
}

func newerRelease(candidate, installed string) bool {
	previous := strings.Split(installed, ".")
	for i, part := range strings.Split(candidate, ".") {
		if len(part) != len(previous[i]) {
			return len(part) > len(previous[i])
		}
		if part != previous[i] {
			return part > previous[i]
		}
	}
	return false
}

// parseReleaseChecksums strictly validates the entire SHA256SUMS file once using the exact
// byte grammar shared by Hub and install.sh: valid UTF-8 with no BOM, optional single trailing
// CR, blank lines containing only ASCII space/tab, `<64-lowercase-hex> [ *]<printable-ASCII-name>`
// without path separators, and global filename uniqueness.
func parseReleaseChecksums(sums []byte) (map[string][]byte, error) {
	if !utf8.Valid(sums) {
		return nil, errors.New("invalid UTF-8 in SHA256SUMS")
	}
	parsed := make(map[string][]byte)
	for _, rawLine := range strings.Split(string(sums), "\n") {
		line := strings.TrimSuffix(rawLine, "\r")
		if strings.Trim(line, " \t") == "" {
			continue
		}
		if len(line) < 67 || (line[64:66] != "  " && line[64:66] != " *") {
			return nil, errors.New("malformed SHA-256 checksum line")
		}
		hexDigest := line[:64]
		for i := 0; i < len(hexDigest); i++ {
			c := hexDigest[i]
			if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
				return nil, errors.New("malformed SHA-256 checksum digest")
			}
		}
		name := line[66:]
		if name == "" {
			return nil, errors.New("malformed SHA-256 checksum filename")
		}
		for i := 0; i < len(name); i++ {
			b := name[i]
			if b < 0x21 || b > 0x7e || b == '/' || b == '\\' {
				return nil, errors.New("malformed SHA-256 checksum filename")
			}
		}
		if _, dup := parsed[name]; dup {
			return nil, fmt.Errorf("duplicate SHA-256 entry for %s", name)
		}
		decoded, err := hex.DecodeString(hexDigest)
		if err != nil || len(decoded) != sha256.Size {
			return nil, fmt.Errorf("invalid SHA-256 entry for %s", name)
		}
		parsed[name] = decoded
	}
	return parsed, nil
}

func releaseChecksum(sums []byte, asset string) ([]byte, error) {
	parsed, err := parseReleaseChecksums(sums)
	if err != nil {
		return nil, err
	}
	checksum, ok := parsed[asset]
	if !ok {
		return nil, fmt.Errorf("missing SHA-256 entry for %s", asset)
	}
	return checksum, nil
}

func (u *cliUpdater) install(ctx context.Context, path string, checksum []byte, executable string, installed os.FileInfo) error {
	body, err := u.get(ctx, path)
	if err != nil {
		return err
	}
	defer body.Close()
	staged, err := os.CreateTemp(filepath.Dir(executable), ".hub-update-*")
	if err != nil {
		return fmt.Errorf("stage CLI update: %w", err)
	}
	defer os.Remove(staged.Name())
	defer staged.Close()
	hash := sha256.New()
	size, err := io.Copy(io.MultiWriter(staged, hash), io.LimitReader(body, maxUpdateBytes+1))
	if err != nil {
		return err
	}
	if size == 0 || size > maxUpdateBytes || !bytes.Equal(hash.Sum(nil), checksum) {
		return errors.New("CLI download failed SHA-256 or size verification")
	}
	if err := staged.Chmod(installed.Mode().Perm()); err != nil {
		return err
	}
	if err := staged.Sync(); err != nil {
		return err
	}
	if err := staged.Close(); err != nil {
		return err
	}

	lock := flock.New(executable + ".update-lock")
	locked, err := lock.TryLock()
	if err != nil {
		return fmt.Errorf("lock CLI update: %w", err)
	}
	if !locked {
		return errors.New("another CLI update is installing")
	}
	defer lock.Close()
	current, err := os.Stat(executable)
	if err != nil {
		return err
	}
	if !os.SameFile(current, installed) {
		return errors.New("the installed executable changed during the update")
	}
	return replaceExecutable(staged.Name(), executable)
}

func replaceExecutable(staged, executable string) error {
	if runtime.GOOS != "windows" {
		return os.Rename(staged, executable)
	}
	// Windows will let us move a running executable aside, but won't replace it in place.
	backup := executable + ".update-previous"
	if err := os.Remove(backup); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove previous CLI backup: %w", err)
	}
	if err := os.Rename(executable, backup); err != nil {
		return err
	}
	if err := os.Rename(staged, executable); err != nil {
		return errors.Join(err, os.Rename(backup, executable))
	}
	// The running process may hold the backup open until exit. The next update removes it.
	_ = os.Remove(backup)
	return nil
}
