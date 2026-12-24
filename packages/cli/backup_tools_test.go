//go:build cloudassets && unix

package main

import (
	"bytes"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

func TestBackupToolsExport(t *testing.T) {
	t.Cleanup(cleanupCloudRuntime)
	root, e := cloudRuntimeRoot()
	if e != nil {
		t.Fatal(e)
	}
	home := t.TempDir()
	if err := os.Chmod(home, 0700); err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(home, "kit")
	exe, e := os.Executable()
	if e != nil {
		t.Fatal(e)
	}
	if e = exportBackupTools(dst, root, exe); e != nil {
		t.Fatal(e)
	}
	if e = exportBackupTools(dst, root, exe); e == nil {
		t.Fatal("overwrote installation")
	}
	for _, pattern := range []string{"*.md", "operator/*.md"} {
		files, err := filepath.Glob(filepath.Join(dst, pattern))
		if err != nil || len(files) == 0 {
			t.Fatal("missing exported docs", err)
		}
		for _, doc := range files {
			body, err := os.ReadFile(doc)
			if err != nil {
				t.Fatal(err)
			}
			for _, match := range regexp.MustCompile(`\]\(([^)]+)\)`).FindAllStringSubmatch(string(body), -1) {
				path, _, _ := strings.Cut(match[1], "#")
				if path == "" || strings.HasPrefix(path, "https://") {
					continue
				}
				if _, e := os.Stat(filepath.Join(filepath.Dir(doc), path)); e != nil {
					t.Errorf("%s: %s", filepath.Base(doc), path)
				}
			}
		}
	}
	for _, name := range []string{"DEPLOY.md", "GITHUB-RECOVERY.md", "FLY.md", "operator/README.md", "RECOVERY.md"} {
		saved, e := os.ReadFile(filepath.Join(dst, name))
		if e != nil || len(saved) == 0 {
			t.Fatal("missing guide", name)
		}
	}
	for _, name := range []string{"fixtures/v1.html", "fixtures/v2.html", "operator/runner.py", "operator/checklist.py", "bin/nhub", "bin/vercel-runtime/helper.cjs"} {
		path := filepath.Join(dst, name)
		st, err := os.Stat(path)
		if err != nil || st.Size() == 0 || st.Mode().Perm()&0077 != 0 {
			t.Fatal(name, err)
		}
		if name == "bin/nhub" {
			original, err := os.ReadFile(exe)
			if err != nil {
				t.Fatal(err)
			}
			copy, err := os.ReadFile(path)
			if err != nil || !bytes.Equal(copy, original) || st.Mode().Perm() != 0700 {
				t.Fatal("wrong executable")
			}
		}
	}
}
