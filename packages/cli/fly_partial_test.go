package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// The only executables on PATH are fixtures. Record mutating verbs only,
// never stdin or the environment.
func partialFlyFixture(t *testing.T) (cli, []string, string) {
	t.Helper()
	p := sampleDeployment(t)
	githubFixtureCLI(t, "live")
	base := os.Getenv("PATH")
	gh := filepath.Join(base, "gh")
	script, err := os.ReadFile(gh)
	if err != nil || os.WriteFile(gh, bytes.ReplaceAll(script, []byte(testFlyOrigin), []byte(p.origin())), 0700) != nil {
		t.Fatal("gh fixture")
	}
	t.Setenv("NHUB_GITHUB_CLIENT_ID", "fixture-client-identifier")
	t.Setenv("NHUB_GITHUB_APP_SLUG", "nhub-test-app")
	t.Setenv("FLY_API_TOKEN", "")
	fake := `#!/bin/sh
set -eu
base=${0%/*}
app=` + p.app + `
write() {
  echo "$1" >> "$base/writes"
  if test -f "$base/fail-$1"; then exit 1; fi
  : > "$base/$1"
  if test -f "$base/lost-$1"; then exit 1; fi
}
case "$1 $2" in
 "auth whoami"|"config validate") ;;
 "platform regions") echo '[{"Code":"iad"}]' ;;
 "apps create") write create; echo '{"ID":"'${app}'","Name":"'${app}'"}' ;;
 "status --json") id=$app
   if test -f "$base/replaced"; then id=app_54321; fi
   echo '{"ID":"'${id}'","Name":"'${app}'","Hostname":"'${app}'.fly.dev","Organization":{"Slug":"example"},"Network":"'${app}'","Status":"pending","Deployed":false,"Machines":[]}' ;;
 "machines list") if test -f "$base/machine"; then echo '[{}]'; elif test -f "$base/empty"; then echo '[]'; else echo null; fi ;;
 "secrets import") case "$(/bin/cat)" in NHUB_SETUP_PIN=*) write marker ;; *) write stage ;; esac ;;
 "secrets list")
   if ! test -f "$base/marker"; then echo '[]'; exit; fi
   marker=first
   if test -f "$base/new-marker"; then marker=second; fi
   printf '[{"name":"NHUB_SETUP_PIN","digest":"%s","status":"Staged"}' "$marker"
   if ! test -f "$base/stage"; then echo ']'; exit; fi
   digest=original
   if test -f "$base/rotated"; then digest=replaced; fi
   comma=,
   for name in PG_BOOT PG_APP SESSION_SECRET ALLOWED_EMAIL_DOMAINS ADMIN_EMAILS GITHUB_ALLOWED_EMAILS OIDC_CLIENT_ID OIDC_CLIENT_SECRET; do
     printf '%s{"name":"%s","digest":"%s","status":"Staged"}' "$comma" "$name" "$digest"
     comma=,
   done
   echo ']' ;;
 "ips allocate-v4") write v4 ;;
 "ips allocate-v6") write v6 ;;
 "ips list")
   if test -f "$base/v4" && test -f "$base/offline-v4"; then exit 1; fi
   if test -f "$base/v6" && test -f "$base/offline-v6"; then exit 1; fi
   if test -f "$base/v6" && test -f "$base/lag-v6"; then /bin/rm "$base/lag-v6"; echo '[{"Type":"shared_v4","Address":"192.0.2.1"}]'; exit; fi
   if test -f "$base/v4" && test -f "$base/lag-v4"; then /bin/rm "$base/lag-v4"; echo '[]'; exit; fi
   if test -f "$base/v4" && test -f "$base/hidden"; then echo '[]'; exit; fi
   if test -f "$base/wrong-type"; then echo '[{"Type":"v4","Address":"192.0.2.1"},{"Type":"private_v6","Address":"2001:db8::1"}]'
   elif test -f "$base/v6"; then echo '[{"Type":"shared_v4","Address":"192.0.2.1"},{"Type":"v6","Address":"2001:db8::1"}]'
   elif test -f "$base/v4"; then echo '[{"Type":"shared_v4","Address":"192.0.2.1"}]'
   else echo '[]'; fi ;;
 "volumes destroy") test "$3" = vol_0123456789; write destroyed; /bin/rm "$base/volume" ;;
 "volumes create"|"volumes list")
   id=vol_0123456789
   if test -f "$base/swapped"; then id=vol_9876543210; fi
   allocation=null
   if test -f "$base/attached"; then allocation='"alloc123"'; fi
   row='{"id":"'${id}'","name":"hubdata","region":"iad","state":"created","size_gb":1,"encrypted":true,"auto_backup_enabled":true,"snapshot_retention":14,"attached_machine_id":null,"attached_alloc_id":'${allocation}'}'
   if test "$2" = create; then write volume; echo "$row"
   elif test -f "$base/volume" && test -f "$base/hold"; then echo null
   elif test -f "$base/volume"; then echo "[$row]"; elif test -f "$base/destroyed" && test -f "$base/empty"; then echo '[]'; else echo null; fi ;;
 "deploy "*) write deploy ;;
 *) exit 2 ;;
esac
`
	if os.WriteFile(filepath.Join(base, "flyctl"), []byte(fake), 0700) != nil {
		t.Fatal("fly fixture")
	}
	var frames struct {
		AppOrigin string
		Docs      map[string]struct {
			Body    string
			Headers map[string]string
		}
	}
	body, err := flyAssets.ReadFile("flyassets/frames.json")
	if err != nil || json.Unmarshal(body, &frames) != nil {
		t.Fatal("frame fixture")
	}
	old := flyHTTP
	t.Cleanup(func() { flyHTTP = old })
	flyHTTP = &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }, Transport: rendererTransport(func(r *http.Request) (*http.Response, error) {
		h := http.Header{}
		code, body := 200, ""
		switch r.URL.Path {
		case "/healthz":
			body = `{"ok":true}`
		case "/api/me":
			code = 401
		case "/auth/login":
			code = 302
			h.Set("Location", "https://github.com/login/oauth/authorize?state=s&client_id=fixture-client-identifier&redirect_uri="+p.origin()+"/auth/callback&code_challenge_method=S256")
		default:
			d, ok := frames.Docs[r.URL.Path]
			if !ok {
				t.Fatal("unexpected HTTP request")
			}
			body = strings.ReplaceAll(d.Body, frames.AppOrigin, p.origin())
			for k, v := range d.Headers {
				h.Set(k, strings.ReplaceAll(v, frames.AppOrigin, p.origin()))
			}
		}
		return &http.Response{StatusCode: code, Header: h, Body: io.NopCloser(strings.NewReader(body))}, nil
	})}
	return cli{configDir: t.TempDir(), stdout: io.Discard, stderr: io.Discard}, []string{"fly", "--app", p.app, "--org", p.org, "--admin", p.admin, "--yes", "--no-open"}, base
}

func flyFault(t *testing.T, base, name string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(base, name), nil, 0600); err != nil {
		t.Fatal(err)
	}
}

func flyWrites(t *testing.T, base string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(base, "writes"))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	return strings.Join(strings.Fields(string(b)), " ")
}

func TestFlyPreflightBeforeCreation(t *testing.T) {
	c, args, base := partialFlyFixture(t)
	flyFault(t, c.configDir, "github")
	if err := c.deploy(args); !errors.Is(err, errGitHubReceipt) || flyWrites(t, base) != "" {
		t.Fatalf("unwritable receipt: %v, writes %q", err, flyWrites(t, base))
	}
}

func TestFlyFailedCreationCannotAdopt(t *testing.T) {
	c, args, base := partialFlyFixture(t)
	flyFault(t, base, "fail-create")
	if c.deploy(args) == nil || flyWrites(t, base) != "create" {
		t.Fatal("missing injected failure")
	}
	g, err := readGitHubRegistration(c.configDir, sampleDeployment(t).origin(), "")
	if err != nil || g.State != "reserved" {
		t.Fatal("reservation missing after failed create")
	}
	if c.deploy(append(args, "--resume")) == nil || c.deploy(args) == nil || flyWrites(t, base) != "create" {
		t.Fatal("adopted an app after failed creation")
	}
}

func TestFlyResumeAfterVolume(t *testing.T) {
	c, args, base := partialFlyFixture(t)
	flyFault(t, base, "fail-deploy")
	const first = "create marker stage v4 v6 volume deploy"
	if err := c.deploy(args); err == nil || flyWrites(t, base) != first {
		t.Fatalf("fault after volume: %v, writes %q", err, flyWrites(t, base))
	}
	if err := os.Remove(filepath.Join(base, "fail-deploy")); err != nil {
		t.Fatal(err)
	}
	t.Setenv("NHUB_GITHUB_CLIENT_ID", "")
	t.Setenv("NHUB_GITHUB_CLIENT_SECRET", "")
	args = append(args, "--resume")
	for _, fault := range []string{"swapped", "replaced", "new-marker", "rotated", "machine", "wrong-type"} {
		flyFault(t, base, fault)
		if c.deploy(args) == nil || flyWrites(t, base) != first {
			t.Fatalf("unsafe retry with %s", fault)
		}
		if err := os.Remove(filepath.Join(base, fault)); err != nil {
			t.Fatal(err)
		}
	}
	if err := c.deploy(args); err == nil || flyWrites(t, base) != first {
		t.Fatal("retried after an uncertain launch")
	}
}

func TestFlyReservationMarker(t *testing.T) {
	c, _, base := partialFlyFixture(t)
	p := sampleDeployment(t)
	lock, err := p.lock(c.configDir)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	dir := t.TempDir()
	if _, err := p.reserve(t.Context(), dir, c.configDir, 2, false); err != nil {
		t.Fatal(err)
	}
	if _, err := p.reserve(t.Context(), dir, c.configDir, 2, true); err != nil {
		t.Fatal(err)
	}
	flyFault(t, base, "new-marker")
	if _, err := p.reserve(t.Context(), dir, c.configDir, 2, true); err == nil || flyWrites(t, base) != "create marker" {
		t.Fatal("adopted a replacement with the same name")
	}
}

func TestFlySetupIPLag(t *testing.T) {
	c, args, base := partialFlyFixture(t)
	flyFault(t, base, "lag-v4")
	flyFault(t, base, "lag-v6")
	if err := c.deploy(args); err != nil || flyWrites(t, base) != "create marker stage v4 v6 volume deploy" {
		t.Fatalf("IP listing delay: %v writes %q", err, flyWrites(t, base))
	}
}

func TestFlySetupDiscard(t *testing.T) {
	for _, failure := range []string{"hold", "hold-null", "fail-deploy", "lost-volume"} {
		t.Run(failure, func(t *testing.T) {
			nullLists := failure == "hold-null"
			if nullLists {
				failure = "hold"
			}
			c, args, base := partialFlyFixture(t)
			p := sampleDeployment(t)
			flyFault(t, base, failure)
			if c.deploy(args) == nil || !strings.Contains(flyWrites(t, base), "volume") {
				t.Fatal("missing setup failure")
			}
			if err := os.Remove(filepath.Join(base, failure)); err != nil {
				t.Fatal(err)
			}
			before := flyWrites(t, base)
			githubFixtureCLI(t, "gone")
			t.Setenv("PATH", os.Getenv("PATH")+string(os.PathListSeparator)+base)
			event := githubDestroyEvent{Action: "integration.destroy", ActorID: 2, Created: time.Now().UnixMilli(), ClientID: "fixture-client-identifier"}
			raw, _ := json.Marshal([]githubDestroyEvent{event})
			proof := filepath.Join(base, "security.json")
			if err := os.WriteFile(proof, raw, 0600); err != nil {
				t.Fatal(err)
			}
			t.Setenv("NHUB_GITHUB_SECURITY_LOG", "")
			remove := func(volume string) error {
				return c.fly([]string{"remove", "--app", p.app, "--org", p.org, "--discard-setup", "--confirm", p.app, "--confirm-volume", volume, "--oauth-retired", p.origin() + "/auth/callback"})
			}
			const volume = "vol_0123456789"
			if !nullLists {
				flyFault(t, base, "empty")
			}
			if remove(volume) == nil || flyWrites(t, base) != before {
				t.Fatal("missing callback proof accepted")
			}
			t.Setenv("NHUB_GITHUB_SECURITY_LOG", proof)
			if remove("vol_9876543210") == nil || flyWrites(t, base) != before {
				t.Fatal("wrong confirmation accepted")
			}
			for _, fault := range []string{"machine", "swapped", "new-marker", "rotated", "attached"} {
				flyFault(t, base, fault)
				if remove(volume) == nil || flyWrites(t, base) != before {
					t.Fatal("discarded despite change", fault)
				}
				if err := os.Remove(filepath.Join(base, fault)); err != nil {
					t.Fatal(err)
				}
			}
			err := remove(volume)
			if failure == "hold" {
				if err != nil || flyWrites(t, base) != before+" destroyed" {
					t.Fatalf("never-launched discard failed: %v", err)
				}
				if remove(volume) == nil || flyWrites(t, base) != before+" destroyed" {
					t.Fatal("replayed deletion")
				}
			} else if err == nil || flyWrites(t, base) != before {
				t.Fatal("deleted after unknown result or launch attempt")
			}
		})
	}
}

func TestFlySetupLostIPReply(t *testing.T) {
	c, args, base := partialFlyFixture(t)
	flyFault(t, base, "lost-v4")
	flyFault(t, base, "hidden")
	if c.deploy(args) == nil || c.deploy(append(args, "--resume")) == nil || flyWrites(t, base) != "create marker stage v4" {
		t.Fatal("repeated unknown allocation before provider listing caught up")
	}
	if err := os.Remove(filepath.Join(base, "hidden")); err != nil {
		t.Fatal(err)
	}
	if c.deploy(append(args, "--resume")) == nil || flyWrites(t, base) != "create marker stage v4" {
		t.Fatal("adopted unacknowledged allocation")
	}
}

func TestFlySetupResumeAcknowledgedIP(t *testing.T) {
	for _, step := range []string{"v4", "v6"} {
		t.Run(step, func(t *testing.T) {
			c, args, base := partialFlyFixture(t)
			flyFault(t, base, "offline-"+step)
			if c.deploy(args) == nil || !strings.HasSuffix(flyWrites(t, base), step) {
				t.Fatal("expected failed read following acknowledged allocation")
			}
			if err := os.Remove(filepath.Join(base, "offline-"+step)); err != nil {
				t.Fatal(err)
			}
			t.Setenv("NHUB_GITHUB_CLIENT_ID", "")
			t.Setenv("NHUB_GITHUB_CLIENT_SECRET", "")
			if err := c.deploy(append(args, "--resume")); err != nil || flyWrites(t, base) != "create marker stage v4 v6 volume deploy" {
				t.Fatalf("resume allocated again or failed: %v", err)
			}
		})
	}
}

func TestFlyResumeAfterStaging(t *testing.T) {
	for _, step := range []string{"v4", "v6"} {
		t.Run(step, func(t *testing.T) {
			c, args, base := partialFlyFixture(t)
			flyFault(t, base, "lost-"+step)
			if c.deploy(args) == nil || !strings.HasSuffix(flyWrites(t, base), step) {
				t.Fatal("missing injected provider failure")
			}
			t.Setenv("NHUB_GITHUB_CLIENT_ID", "")
			t.Setenv("NHUB_GITHUB_CLIENT_SECRET", "")
			args = append(args, "--resume")
			if c.deploy(append(args, "--allow", "other@example.test")) == nil {
				t.Fatal("accepted changed reviewer policy")
			}
			want := flyWrites(t, base)
			if err := c.deploy(args); err == nil || flyWrites(t, base) != want {
				t.Fatalf("resumed an unconfirmed allocation: %v, writes %q", err, flyWrites(t, base))
			}
		})
	}
}

func TestFlyUnconfirmedVolumeCannotRepeat(t *testing.T) {
	c, args, base := partialFlyFixture(t)
	flyFault(t, base, "fail-volume")
	if c.deploy(args) == nil || !strings.HasSuffix(flyWrites(t, base), "volume") {
		t.Fatal("missing injected volume failure")
	}
	// Inventory may lag even after a successful create. A second request
	// is unsafe whether the unknown volume is visible or not.
	if err := os.Remove(filepath.Join(base, "fail-volume")); err != nil {
		t.Fatal(err)
	}
	for _, visible := range []bool{false, true} {
		if visible {
			flyFault(t, base, "volume")
		}
		if c.deploy(append(args, "--resume")) == nil || flyWrites(t, base) != "create marker stage v4 v6 volume" {
			t.Fatal("retried or adopted unconfirmed volume")
		}
	}
}

func TestFlyBuildWindow(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("PATH", dir)
	if err := os.WriteFile(filepath.Join(dir, "flyctl"), []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	synctest.Test(t, func(t *testing.T) {
		parent, interrupt := context.WithCancel(t.Context())
		defer interrupt()
		consent, cancel := context.WithTimeout(parent, 18*time.Minute)
		defer cancel()
		time.Sleep(9 * time.Minute)
		ctx, finish, run, err := flyBuildWindow(parent, dir)
		defer finish()
		if err != nil {
			t.Fatal(err)
		}
		time.Sleep(10 * time.Minute)
		deadline, ok := ctx.Deadline()
		if !ok || time.Until(deadline) != 8*time.Minute || consent.Err() == nil || ctx.Err() != nil || run("", "deploy", "--local-only") != nil {
			t.Fatal("build or subprocess retained the exhausted pre-consent budget")
		}
		interrupt()
		if !errors.Is(ctx.Err(), context.Canceled) || !errors.Is(run("", "deploy", "--local-only"), context.Canceled) {
			t.Fatal("build or subprocess lost interrupt propagation")
		}
	})
}
