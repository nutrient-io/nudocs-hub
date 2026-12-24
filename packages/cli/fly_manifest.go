package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
)

//go:embed fly_manifest.sql
var flyManifestSQL string

// Only PostgreSQL's own storage, the zero-length root-owned lock and
// exactly one regular file per referenced key may remain on a retired volume.
// Paths are NUL-delimited and sorted in C order, including unexpected ones.
const flyOrphanCheck = `set -euo pipefail
cd /
mountpoint -q /data
[[ ! -L /data/pg && -d /data/pg && ! -L /data/blobs && -d /data/blobs ]]
if [[ -e /data/.nhub-export.lock || -L /data/.nhub-export.lock ]]; then
 [[ ! -L /data/.nhub-export.lock && -f /data/.nhub-export.lock && $(stat -c '%u:%s:%h' /data/.nhub-export.lock) == 0:0:1 ]]
fi
expected=$(env -i PATH=/usr/lib/postgresql/15/bin:/usr/bin:/bin LANG=C.UTF-8 \
 setpriv --reuid=postgres --regid=postgres --init-groups --no-new-privs \
 psql -XqAt -v ON_ERROR_STOP=1 -w -h /data/pg -U postgres -d hub -c 'SELECT storage_key FROM public.blobs ORDER BY storage_key COLLATE "C"' |
 while IFS= read -r key; do
   [[ $key =~ ^[[:alnum:]][[:alnum:]_-]{0,127}/sha256/[0-9a-f]{2}/[0-9a-f]{2}/[0-9a-f]{64}$ ]]
   printf '/data/blobs/%s\0' "$key"
 done | sha256sum)
actual=$(find /data -path /data/pg -prune -o -path /data/.nhub-export.lock -prune -o ! -type d -print0 | LC_ALL=C sort -z | sha256sum)
[[ $expected == "$actual" ]]
echo INVENTORY_OK
`

func (m *managedFly) checkFlyOrphans(ctx context.Context) error {
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	out, err := m.ssh(ctx, "bash -s", []byte(flyOrphanCheck))
	if err != nil || string(bytes.TrimSpace(out)) != "INVENTORY_OK" {
		return errors.New("cannot account for all volume files; inspect unexpected files, links or missing blobs before retirement")
	}
	return nil
}

type flyManifest struct {
	Format     int
	PGDump     string
	PGServer   int
	Rows       map[string]int64
	Ledger     string
	LedgerTime int64
	Inventory  string
	BlobBytes  int64
	Versions   string
}

type flyBlobSummary struct {
	Files  int
	Bytes  int64
	Digest string
}

// All public tables from 0000_init.sql plus drizzle.__drizzle_migrations.
// TestFlyManifestSourceComparison builds the same set from classifiedRecoveryTables.
const flyTableNamesSHA256 = "2cb5d1ac7c77bd93dcdef4cbc5899166407c83af1860097f95e032aab84b8f87"

var flyDumpVersion = regexp.MustCompile(`^pg_dump \(PostgreSQL\) 15\.[0-9]+.*$`)

func parseFlyManifest(line string) (flyManifest, error) {
	var v flyManifest
	if json.Unmarshal([]byte(line), &v) != nil || v.Format != 2 || !flyDumpVersion.MatchString(v.PGDump) ||
		v.PGServer/10000 != 15 || v.Ledger != flyBetaLedgerHash || fmt.Sprint(v.LedgerTime) != flyBetaLedgerTime ||
		!recoverySHA.MatchString(v.Inventory) || !recoverySHA.MatchString(v.Versions) || v.BlobBytes < 0 {
		return v, badArchive
	}
	names := strings.Join(slices.Sorted(maps.Keys(v.Rows)), "\x00")
	if fmt.Sprintf("%x", sha256.Sum256([]byte(names))) != flyTableNamesSHA256 {
		return v, badArchive
	}
	for _, n := range v.Rows {
		if n < 0 {
			return v, badArchive
		}
	}
	if v.Rows["drizzle.__drizzle_migrations"] != 1 {
		return v, badArchive
	}
	return v, nil
}

func (v flyManifest) matchesBlobs(b flyBlobSummary) bool {
	return v.Rows["public.blobs"] == int64(b.Files) && v.BlobBytes == b.Bytes && v.Inventory == b.Digest
}

func verifySourceManifest(meta flyArchive, observed []byte) error {
	want, e := parseFlyManifest(meta.Manifest)
	if e != nil {
		return e
	}
	var got flyManifest
	if json.Unmarshal(bytes.TrimSpace(observed), &got) != nil || got.Format != want.Format || got.PGServer/10000 != 15 || !maps.Equal(got.Rows, want.Rows) || got.Ledger != want.Ledger || got.LedgerTime != want.LedgerTime || got.Inventory != want.Inventory || got.BlobBytes != want.BlobBytes || got.Versions != want.Versions {
		return errors.New("restoration did not match the locked source manifest")
	}
	return nil
}

func readManifest(r *bufio.Reader) (string, error) {
	line, e := flyLine(r)
	if e != nil {
		return "", e
	}
	_, e = parseFlyManifest(line)
	return line, e
}

func (c *cli) receiptPath(app, digest string) (string, error) {
	if !flyName.MatchString(app) || !recoverySHA.MatchString(digest) || c.configDir == "" {
		return "", errors.New("missing private profile for the trusted export receipt")
	}
	return filepath.Join(c.configDir, "deployments", app+"."+digest+".backup.json"), nil
}

type flyExportReceipt struct {
	App, SHA256           string
	Created               time.Time
	OwnerReadyAtPreflight bool
}

func (c *cli) saveExportPin(meta flyArchive, digest string, ownerReady bool) error {
	path, e := c.receiptPath(meta.App, digest)
	if e != nil {
		return e
	}
	if e = os.MkdirAll(filepath.Dir(path), 0700); e != nil {
		return e
	}
	if !privateFlyDir(filepath.Dir(path)) {
		return errors.New("expected a private, owner-only deployment receipt directory")
	}
	return flyNewFile(path, func(w io.Writer) error {
		return json.NewEncoder(w).Encode(flyExportReceipt{meta.App, digest, meta.Created, ownerReady})
	})
}

func (c *cli) verifyExportPin(f *os.File, meta flyArchive, expected string) error {
	fail := errors.New("expected --sha256 from a trusted receipt or a matching local export receipt")
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return fail
	}
	sum := sha256.New()
	if _, err := io.Copy(sum, f); err != nil {
		return fail
	}
	digest := hex.EncodeToString(sum.Sum(nil))
	if expected != "" {
		if expected != digest {
			return fail
		}
		return nil
	}
	if meta.Format != 2 {
		return fail
	}
	path, e := c.receiptPath(meta.App, digest)
	if e != nil {
		return fail
	}
	var receipt flyExportReceipt
	if privateFlyJSON(filepath.Dir(path), filepath.Base(path), &receipt, true) != nil ||
		receipt.App != meta.App || receipt.SHA256 != digest || !receipt.Created.Equal(meta.Created) {
		return fail
	}
	return nil
}

func makeFlyExport(strict bool) string {
	orphan := ""
	if strict {
		orphan = "(\n" + flyOrphanCheck + "\n) >/dev/null"
	}
	return strings.NewReplacer("{{MANIFEST}}", flyManifestSQL, "# {{ORPHANS}}", orphan).Replace(flyExportTemplate)
}

var flyExportScript = makeFlyExport(false)

// Validate the exact same plaintext bytes fed to age before any archive is
// installed. Close the pipe on either error to unblock the SSH producer.
func validatedFlyStream(dst io.Writer, produce func(io.Writer) error) error {
	reader, writer := io.Pipe()
	checked := make(chan error, 1)
	go func() {
		r := bufio.NewReaderSize(reader, 65536)
		e := badArchive
		if line, err := flyLine(r); err == nil && line == "NHUB2" {
			if manifest, err := readManifest(r); err == nil {
				e = validateFlyPayload(flyArchive{Format: 2, Manifest: manifest}, r)
			} else {
				e = errors.New("missing or unsupported source manifest")
			}
		}
		reader.CloseWithError(e)
		checked <- e
	}()
	err := produce(io.MultiWriter(writer, dst))
	writer.CloseWithError(err)
	validation := <-checked
	if err != nil {
		return fmt.Errorf("database export or file inventory failed: %w", err)
	}
	if validation != nil {
		return errors.New("invalid database dump, source manifest or blob inventory; archive not installed")
	}
	return nil
}

func validateFlyPayload(a flyArchive, r *bufio.Reader) error {
	h := sha256.New()
	dump := io.TeeReader(flyPart(r), h)
	var magic [5]byte
	if _, err := io.ReadFull(dump, magic[:]); err != nil || string(magic[:]) != "PGDMP" {
		return badArchive
	}
	if n, e := io.Copy(io.Discard, dump); e != nil || n < 1 {
		return badArchive
	}
	var inv flyBlobSummary
	if _, e := flyInventoryTar(flyPart(r), io.Discard, &inv); e != nil {
		return badArchive
	}
	if a.Format == 2 {
		summary, e := parseFlyManifest(a.Manifest)
		if e != nil || !summary.matchesBlobs(inv) {
			return badArchive
		}
		if checksum, e := flyLine(r); e != nil || checksum != hex.EncodeToString(h.Sum(nil)) {
			return badArchive
		}
	}
	return flyEnd(r)
}

func flyCheckedEnd(a flyArchive, r *bufio.Reader) error {
	if a.Format == 2 {
		if line, e := flyLine(r); e != nil || !recoverySHA.MatchString(line) {
			return badArchive
		}
	}
	return flyEnd(r)
}
