//go:build cloudassets

package main

import (
	"path/filepath"
	"testing"
)

func TestEmbeddedDeploymentHelpers(t *testing.T) {
	t.Cleanup(cleanupCloudRuntime)
	root, err := cloudRuntimeRoot()
	if err != nil {
		t.Fatal(err)
	}
	bundle, err := vcBundle(true)
	if err != nil || bundle != filepath.Join(root, "vercel-runtime") {
		t.Fatalf("invalid Vercel helper: %v", err)
	}
	if _, err := cfModules(filepath.Join(root, "cloudflare-runtime")); err != nil {
		t.Fatal(err)
	}
}
