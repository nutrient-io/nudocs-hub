package main

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// Reverse the line edits against the checked-out sources. This tests the
// complete base and output lists offline, even in a shallow clone.
func checkFlyOverlay(t *testing.T, dir string) {
	t.Helper()
	read := func(path string) []byte {
		t.Helper()
		blob, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return blob
	}
	hash := func(b []byte) string { return fmt.Sprintf("%x", sha256.Sum256(b)) }
	var patch struct {
		Base         string
		Inputs       []string
		InputsSHA256 string
		Files        map[string]struct {
			Before, After string
			Edits         []struct {
				Line        int
				Remove, Add []string
			}
		}
	}
	if err := json.Unmarshal(read(filepath.Join(dir, "overlay.json")), &patch); err != nil || patch.Base != managedBase {
		t.Fatal("unexpected Fly overlay base", err)
	}
	if len(read(filepath.Join(dir, "apply-overlay.mjs"))) == 0 {
		t.Fatal("missing Fly overlay builder")
	}
	docker := string(read(filepath.Join(dir, "Dockerfile")))
	var image string
	for _, line := range strings.Split(docker, "\n") {
		if s, ok := strings.CutPrefix(line, "FROM "); ok {
			image = s
		}
	}
	if image != "ghcr.io/nutrient-io/nudocs-hub-oss@sha256:9233b76f4e1adca16957867614a0c0c74c8d5998339f4379792806d890bfe0bf" || !strings.Contains(docker, "node /tmp/fly-build/apply-overlay.mjs") || !strings.Contains(docker, "ENV APP_VERSION=0.1.5-beta.1-fly.2\n") {
		t.Fatal("unexpected Fly base, runtime version or overlay builder")
	}
	// This digest identifies the dependencies of the pinned image, even
	// when the checkout is ahead. pack_fly.py --release enforces parity.
	if len(patch.Inputs) == 0 || patch.InputsSHA256 != "d08731ed97cfe72684bcb76c50fafe3d48d3ea69e28eafcf4791424b49559a03" {
		t.Fatal("unexpected Fly image input digest")
	}
	root := "../../apps/hub/src"
	paths, err := os.ReadDir(root)
	if err != nil || len(paths) != len(patch.Files) {
		t.Fatal("stale Fly source inventory, run go generate", err)
	}
	for _, path := range paths {
		file, ok := patch.Files[path.Name()]
		b := read(filepath.Join(root, path.Name()))
		if !ok || hash(b) != file.After {
			t.Fatalf("stale Fly source %s, run go generate", path.Name())
		}
		lines := strings.Split(string(b), "\n")
		cursor := 0
		for _, edit := range file.Edits {
			from := edit.Line - 1
			to := from + len(edit.Add)
			if from < cursor || to > len(lines) || !slices.Equal(lines[from:to], edit.Add) {
				t.Fatalf("invalid Fly edit for %s", path.Name())
			}
			lines = slices.Replace(lines, from, to, edit.Remove...)
			cursor = from + len(edit.Remove)
		}
		if hash([]byte(strings.Join(lines, "\n"))) != file.Before {
			t.Fatalf("incorrect Fly preimage %s", path.Name())
		}
	}
}
