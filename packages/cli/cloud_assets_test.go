package main

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestCloudRuntimeRoot(t *testing.T) {
	t.Cleanup(cleanupCloudRuntime)
	first, err := cloudRuntimeRoot()
	if len(cloudArchive) == 0 {
		if err == nil || first != "" {
			t.Fatal("expected no runtime in source-only build")
		}
		return
	}
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Lstat(first)
	if err != nil || !info.IsDir() || runtime.GOOS != "windows" && info.Mode().Perm()&0077 != 0 {
		t.Fatal("cloud assets must have a private root")
	}
	if again, err := cloudRuntimeRoot(); err != nil || again != first {
		t.Fatal("inconsistent runtime root")
	}
	for _, name := range []string{
		"vercel-runtime/helper.cjs",
		"vercel-runtime/.vercel/output/config.json",
		"vercel-runtime/.vercel/output/functions/hub.func/.vc-config.json",
		"vercel-runtime/.vercel/output/functions/hub.func/index.mjs",
		"vercel-runtime/.vercel/output/functions/hub.func/web/index.html",
		"cloudflare-runtime/inventory.json",
		"cloudflare-runtime/index.mjs",
		"cloudflare-runtime/web/index.html",
		"operator/doctor.py",
	} {
		if st, e := os.Lstat(filepath.Join(first, name)); e != nil || !st.Mode().IsRegular() || st.Size() == 0 {
			t.Fatalf("missing runtime asset %s", name)
		}
	}
	cleanupCloudRuntime()
	if _, err := os.Lstat(first); !os.IsNotExist(err) {
		t.Fatal("unexpected leftover runtime")
	}
}
