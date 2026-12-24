package main

import (
	"archive/tar"
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"filippo.io/age"
)

// These records exercise transport framing. The PostgreSQL tests independently
// restore real dumps and compare the complete pre-reconciliation manifest.
func manifestWire(t *testing.T) []string {
	t.Helper()
	sha := func(s string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(s))) }
	body := "review"
	id := sha(body)
	name := "org_test/sha256/" + id[:2] + "/" + id[2:4] + "/" + id
	var buf bytes.Buffer
	w := tar.NewWriter(&buf)
	if w.WriteHeader(&tar.Header{Name: name, Size: int64(len(body)), Mode: 0600}) != nil {
		t.Fatal("tar")
	}
	if _, e := io.WriteString(w, body); e != nil {
		t.Fatal(e)
	}
	if e := w.Close(); e != nil {
		t.Fatal(e)
	}
	rows := map[string]int64{"drizzle.__drizzle_migrations": 1}
	for _, n := range classifiedRecoveryTables(t) {
		rows["public."+n] = 0
	}
	rows["public.blobs"] = 1
	doc := flyManifest{Format: 2, PGDump: "pg_dump (PostgreSQL) 15.18", PGServer: 150018, Rows: rows, Ledger: flyBetaLedgerHash, LedgerTime: 1796864180551,
		Inventory: sha(name + "|6|" + id + "\n"), BlobBytes: 6, Versions: sha("")}
	raw, e := json.Marshal(doc)
	if e != nil {
		t.Fatal(e)
	}
	dump := "PGDMPsyntheticdump"
	return []string{"NHUB2", string(raw), base64.StdEncoding.EncodeToString([]byte(dump)), base64.StdEncoding.EncodeToString(buf.Bytes()), sha(dump), "END", ""}
}

func TestFlyManifestTransport(t *testing.T) {
	lines := manifestWire(t)
	check := func(raw string, want bool) {
		t.Helper()
		var out bytes.Buffer
		e := validatedFlyStream(&out, func(dst io.Writer) error { _, e := io.Copy(dst, strings.NewReader(raw)); return e })
		if (e == nil) != want || (want && out.String() != raw) {
			t.Fatalf("transport validated=%v want=%v", e, want)
		}
	}
	raw := strings.Join(lines, "\n")
	check(raw, true)
	for i := range lines[:6] {
		next := append([]string(nil), lines...)
		next[i] = next[i][:len(next[i])/2]
		check(strings.Join(next, "\n"), false)
		check(strings.Join(lines[:i+1], "\n"), false)
	}
	check(raw+"trailing garbage", false)
	check(strings.Replace(raw, lines[4], strings.Repeat("0", 64), 1), false)
	check(strings.Replace(raw, lines[3], base64.StdEncoding.EncodeToString(make([]byte, 1024)), 1), false)
	check(strings.Replace(raw, lines[2], base64.StdEncoding.EncodeToString([]byte("PGDMPdifferent")), 1), false)
	if e := validatedFlyStream(io.Discard, func(w io.Writer) error { _, _ = io.WriteString(w, raw); return io.ErrUnexpectedEOF }); e == nil {
		t.Fatal("accepted failed SSH")
	}
	if e := validatedFlyStream(io.Discard, func(w io.Writer) error { _, e := w.Write(bytes.Repeat([]byte{'x'}, 150000)); return e }); e == nil {
		t.Fatal("accepted extra-long preamble")
	}
}

func TestFlyManifestTarFooter(t *testing.T) {
	for _, n := range []int{0, 512, 1023, 1024, 1025, 10240} {
		_, err := flyCheckedTar(bytes.NewReader(make([]byte, n)), io.Discard)
		if (err == nil) != (n == 1024 || n == 10240) {
			t.Errorf("unexpected verdict on %d byte empty tar", n)
		}
	}
}

func TestFlyManifestSourceComparison(t *testing.T) {
	source := flyArchive{Manifest: manifestWire(t)[1]}
	doc, err := parseFlyManifest(source.Manifest)
	if err != nil {
		t.Fatal(err)
	}
	check := func(g flyManifest, want bool) {
		t.Helper()
		b, e := json.Marshal(g)
		if e != nil {
			t.Fatal(e)
		}
		if (verifySourceManifest(source, b) == nil) != want {
			t.Fatal("source manifest verdict")
		}
	}
	check(doc, true)
	if _, e := parseFlyManifest(strings.Replace(source.Manifest, "public.audit_events", "public.unknown", 1)); e == nil {
		t.Fatal("unexpected table replaced a classified one")
	}
	for name := range doc.Rows {
		doc.Rows[name]++
		check(doc, false)
		doc.Rows[name]--
	}
	for _, mutate := range []func(*flyManifest){
		func(g *flyManifest) { g.LedgerTime++ }, func(g *flyManifest) { g.Ledger = "wrong" }, func(g *flyManifest) { g.Versions = "wrong" },
		func(g *flyManifest) { g.BlobBytes++ }, func(g *flyManifest) { g.Inventory = "wrong" }, func(g *flyManifest) { g.PGServer = 160000 },
	} {
		g := doc
		mutate(&g)
		check(g, false)
	}
}

func TestFlyManifestTrustedReceipt(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("local export receipts require POSIX owner checks")
	}
	c := cli{configDir: t.TempDir()}
	key, e := age.GenerateX25519Identity()
	if e != nil {
		t.Fatal(e)
	}
	target := backupTarget()
	a := flyArchive{Format: 2, App: target.App, Org: target.Org, Machine: target.Machine, Volume: target.Volume, Created: time.Now().UTC(), Digest: "sha256:" + strings.Repeat("a", 64)}
	// A holder of only the public recipient can correctly encrypt a different
	// archive for this identity. Age integrity alone cannot establish provenance.
	seal := func() (*os.File, string) {
		t.Helper()
		f, e := os.CreateTemp(t.TempDir(), "test-")
		if e != nil {
			t.Fatal(e)
		}
		t.Cleanup(func() { f.Close() })
		h := sha256.New()
		w, e := age.Encrypt(io.MultiWriter(f, h), key.Recipient())
		if e != nil {
			t.Fatal(e)
		}
		if json.NewEncoder(w).Encode(a) != nil {
			t.Fatal("metadata")
		}
		if _, e := io.WriteString(w, strings.Join(manifestWire(t), "\n")); e != nil {
			t.Fatal(e)
		}
		if w.Close() != nil {
			t.Fatal("encrypt")
		}
		if _, e := flyCheckArchive(f, key, nil, false); e != nil {
			t.Fatal("expected valid ciphertext", e)
		}
		return f, fmt.Sprintf("%x", h.Sum(nil))
	}
	original, hash := seal()
	if c.verifyExportPin(original, a, "") == nil {
		t.Fatal("accepted without receipt")
	}
	if e = c.saveExportPin(a, hash, true); e != nil {
		t.Fatal(e)
	}
	if e = c.verifyExportPin(original, a, ""); e != nil {
		t.Fatal(e)
	}
	if c.verifyExportPin(original, a, strings.Repeat("0", 64)) == nil {
		t.Fatal("ignored independent digest")
	}
	forged, _ := seal()
	if c.verifyExportPin(forged, a, hash) == nil || c.verifyExportPin(forged, a, "") == nil {
		t.Fatal("accepted untrusted encryption")
	}
	other := cli{configDir: t.TempDir()}
	if other.verifyExportPin(original, a, hash) != nil {
		t.Fatal("independently pinned cross-device restore failed")
	}
	old := a
	old.Format = 1
	if c.verifyExportPin(original, old, "") == nil || c.verifyExportPin(original, old, hash) != nil {
		t.Fatal("legacy pin behavior")
	}
	receipt, err := c.receiptPath(a.App, hash)
	if err != nil {
		t.Fatal(err)
	}
	if e = os.Chmod(receipt, 0666); e != nil {
		t.Fatal(e)
	}
	if c.verifyExportPin(original, a, "") == nil {
		t.Error("accepted writable receipt")
	}
	if e = os.Chmod(receipt, 0600); e != nil {
		t.Fatal(e)
	}
	if e = os.Rename(receipt, filepath.Join(c.configDir, "moved")); e != nil {
		t.Fatal(e)
	}
	if e = os.Symlink(filepath.Join(c.configDir, "moved"), receipt); e != nil {
		t.Skip("cannot create symlink")
	}
	if c.verifyExportPin(original, a, "") == nil {
		t.Fatal("accepted symlink receipt")
	}
}
