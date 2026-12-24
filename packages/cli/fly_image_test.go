package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// Explicit local integration check. Build the same staged context sent to
// Fly. Only the provider inventory and SSH transport are simulated.
func TestFlyManagedImageDocker(t *testing.T) {
	if os.Getenv("NHUB_FLY_IMAGE_DOCKER") != "1" || runtime.GOOS == "windows" {
		t.Skip("set NHUB_FLY_IMAGE_DOCKER=1 with local Docker to build and test the Fly runtime")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 7*time.Minute)
	defer cancel()
	host, err := flyLocalDocker(ctx)
	if err != nil {
		t.Fatal(err)
	}
	docker := func(args ...string) string {
		t.Helper()
		cmd := exec.CommandContext(ctx, "docker", append([]string{"--host", host}, args...)...)
		out, e := cmd.Output()
		if e != nil {
			t.Fatalf("docker %s: %v", args[0], e)
		}
		return strings.TrimSpace(string(out))
	}
	remove := func(args ...string) {
		cleanup, stop := context.WithTimeout(context.Background(), 30*time.Second)
		defer stop()
		if err := runRecoveryDocker(cleanup, host, nil, io.Discard, args...); err != nil {
			t.Errorf("docker cleanup %s: %v", args[0], err)
		}
	}
	p := sampleDeployment(t)
	dir := t.TempDir()
	if err = p.prepare(dir); err != nil {
		t.Fatal(err)
	}
	image := "nhub-fly-check-" + randomFlyHex(8)
	docker("build", "--tag", image, dir)
	defer remove("image", "rm", image)
	if docker("image", "inspect", "--format", `{{index .Config.Labels "org.opencontainers.image.revision"}} {{index .Config.Labels "io.nudocs.hub.fly-runtime"}}`, image) != managedBase+" managed-2" {
		t.Fatal("unexpected image labels")
	}
	t.Log("Built the managed image and verified both revision labels")
	// Inject random test values without putting them in process arguments.
	var env string
	if err = p.stage(func(input string, _ ...string) error { env = input; return nil }, randomFlyHex(16), randomFlyHex(32)); err != nil {
		t.Fatal(err)
	}
	_, settings, ok := strings.Cut(p.config(), "[env]\n")
	if !ok {
		t.Fatal("missing Fly settings")
	}
	settings, _, _ = strings.Cut(settings, "[[mounts]]")
	for _, line := range strings.Split(strings.TrimSpace(settings), "\n") {
		key, value, ok := strings.Cut(strings.TrimSpace(line), " = ")
		if !ok {
			t.Fatal("invalid Fly setting")
		}
		env += key + "=" + strings.Trim(value, "\"") + "\n"
	}
	var id bytes.Buffer
	fixture := filepath.Join(t.TempDir(), "synthetic.env")
	if err = os.WriteFile(fixture, []byte(env), 0600); err != nil {
		t.Fatal(err)
	}
	if err = runRecoveryDocker(ctx, host, nil, &id, "create", "--network", "none", "--volume", "/data", "--env-file", fixture, image); err != nil {
		t.Fatal("create isolated source", err)
	}
	source := strings.TrimSpace(id.String())
	if !flyRestoreID.MatchString(source) {
		t.Fatal("invalid container ID")
	}
	defer remove("rm", "-fv", source)
	docker("start", source)
	const health = `for i in {1..40}; do
   if node --input-type=module -e 'const r=await fetch("http://127.0.0.1:8080/healthz"); process.exit(r.ok && (await r.json()).ok ? 0:1)' 2>/dev/null; then
     test ! -e /run/nhub/drained && test ! -e /run/nhub/retire && test -s /run/nhub/pid
     exit $?
   fi
   sleep 1
 done
 exit 1`
	docker("exec", source, "bash", "-ec", health)
	t.Log("Real start.sh booted with live Node, PostgreSQL and no drain marker")
	sql := func(query string) string {
		t.Helper()
		return docker("exec", "--user", "postgres", source, "psql", "-XAtq", "-h", "/data/pg", "-d", "hub", "-v", "ON_ERROR_STOP=1", "-c", query)
	}
	sql("INSERT INTO orgs(id,org_id,name) SELECT id,id,'Synthetic recovery check' FROM (SELECT gen_random_uuid() AS id) AS fixture;")
	m, a, x, v := opTarget(t)
	m.Dir = t.TempDir()
	if err = os.Chmod(m.Dir, 0700); err != nil {
		t.Fatal(err)
	}
	*x[0].Cordoned = true
	x[0].ImageRef.Labels["io.nudocs.hub.fly-runtime"] = "managed-2"
	if err = m.checkTarget(a, x, v); err != nil {
		t.Fatal(err)
	}
	for name, value := range map[string]any{"status": a, "machines": x, "volumes": v} {
		data, e := json.Marshal(value)
		if e != nil || os.WriteFile(filepath.Join(m.Dir, name), data, 0600) != nil {
			t.Fatal("unable to stage local inventory")
		}
	}
	script := `#!/bin/sh
set -eu
case "$1" in
  status|machines|volumes) /bin/cat "$1";;
  ssh) while [ "$1" != -C ]; do shift; done; exec docker --host "$TEST_LOCAL_ENGINE" exec -i "$TEST_LOCAL_SOURCE" bash -c "$2";;
  *) exit 1;;
esac
`
	if os.WriteFile(filepath.Join(m.Dir, "flyctl"), []byte(script), 0700) != nil {
		t.Fatal("transport fixture")
	}
	t.Setenv("PATH", m.Dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	t.Setenv("TEST_LOCAL_ENGINE", host)
	t.Setenv("TEST_LOCAL_SOURCE", source)
	for i := 0; i < 2; i++ {
		if err = flyWritersDrained(ctx, &m); err != nil {
			t.Fatal("drain", i, err)
		}
	}
	docker("exec", source, "bash", "-ec", `test -f /run/nhub/drained && ! test -e /proc/$(cat /run/nhub/pid)`)
	t.Log("Writer drained twice with zero application sessions and PostgreSQL still running")
	var output bytes.Buffer
	c := cli{configDir: t.TempDir(), stdout: &output, stderr: io.Discard}
	key, archive := filepath.Join(m.Dir, "identity"), filepath.Join(m.Dir, "test.age")
	if err = c.flyBackupKey([]string{"--out", key}); err != nil {
		t.Fatal(err)
	}
	if err = c.flyBackup(ctx, &m, []string{"--out", archive, "--recipient", strings.TrimSpace(output.String())}); err != nil {
		t.Fatal(err)
	}
	if err = c.verifyFlyBackup(ctx, &m, archive, key); err != nil {
		t.Fatal(err)
	}
	t.Log("Encrypted export restored in an independent disposable database")
	docker("restart", "-t", "25", source)
	docker("exec", source, "bash", "-ec", health)
	if sql("SELECT count(*) FROM orgs WHERE name='Synthetic recovery check'") != "1" {
		t.Fatal("fixture not persisted after restart")
	}
	t.Log("Live readiness returned after restart and original synthetic row persisted")
}
