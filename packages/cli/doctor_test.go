package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestDoctorReadiness(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX mock")
	}
	dir := t.TempDir()
	t.Setenv("PATH", dir)
	for _, name := range []string{"gh", "fly", "docker", "node", "codex"} {
		if e := os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\necho confidential-credential >&2\nexit 1\n"), 0700); e != nil {
			t.Fatal(e)
		}
	}
	var stdout, stderr bytes.Buffer
	c := cli{stdout: &stdout, stderr: &stderr}
	if c.run([]string{"doctor", "--provider", "fly", "--org", "test", "--json"}) == 0 {
		t.Fatal("missing account accepted")
	}
	var r readinessReport
	if json.Unmarshal(stdout.Bytes(), &r) != nil || !r.failed() || strings.Contains(stdout.String()+stderr.String(), "confidential-credential") {
		t.Fatal("missing results or credential leakage")
	}
	for _, args := range [][]string{{"--provider", "vercel", "--org", "x"}, {"--provider", "fly", "--scope", "wrong"}, {"--provider", "cloudflare", "--yes"}, {"--provider", "fly", "--org", "x", "--org", "y"}} {
		if c.doctor(args) == nil {
			t.Fatal("ambiguous settings")
		}
	}
}
func TestDoctorNeon(t *testing.T) {
	team := "team_123456"
	good := []byte(`{"installations":[{"slug":"neon","teamId":"team_123456","completedAt":1}]}`)
	if !doctorNeon(good, team) || doctorNeon(good, "team_987654") || doctorNeon([]byte(`{"installations":[]}`), team) || doctorNeon([]byte("bad"), team) {
		t.Fatal("incorrect Neon status")
	}
}
