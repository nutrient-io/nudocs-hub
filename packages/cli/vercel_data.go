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
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"filippo.io/age"
)

type vercelData struct {
	ObjectIO                                                   func(context.Context, []byte, ...string) ([]byte, error)
	App, ProjectID, Org, Admin, DatabaseURL, BlobToken, Helper string
}

// Bound both memory use and the number of outbound requests. This transfer
// format targets small private evaluations. Only ciphertext is written to disk.
const (
	vcMaxSQL     = 32 << 20
	vcMaxObject  = 4 << 20
	vcMaxBlobs   = 64 << 20
	vcMaxFiles   = 512
	vcMaxArchive = 150 << 20
)

type vcBlob struct {
	Key, SHA256 string
	Size        int64
	Data        []byte
}

type vcArchive struct {
	Kind, App, ProjectID, Org, Admin, Proof string
	Created                                 time.Time
	Schema                                  []byte
	Tables                                  map[string][]byte
	Objects                                 []vcBlob
}

const vcKind = "nhub-vercel-1"

var vcTableRE = regexp.MustCompile(`(?m)^CREATE TABLE "([a-z_][a-z0-9_]*)" \(`)
var vcInvalid = errors.New("invalid Vercel archive or unsupported migration, table or private file inventory")

func vcSHA(b []byte) string { return fmt.Sprintf("%x", sha256.Sum256(b)) }

func (d vercelData) blob(ctx context.Context, data []byte, args ...string) ([]byte, error) {
	if len(args) == 0 {
		return nil, vcInvalid
	}
	if d.ObjectIO != nil && args[0] != "schema" {
		return d.ObjectIO(ctx, data, args...)
	}
	if !filepath.IsAbs(d.Helper) || d.BlobToken == "" && args[0] != "schema" {
		return nil, errors.New("missing Vercel transfer helper or private Blob credential")
	}
	cmd := exec.CommandContext(ctx, "node", append([]string{d.Helper}, args...)...)
	cmd.Env = append(vercelNodeEnv(), "BLOB_READ_WRITE_TOKEN="+d.BlobToken)
	cmd.Stdin = bytes.NewReader(data)
	raw, e := vcBoundedOutput(cmd, vcMaxObject)
	if e != nil {
		return nil, errors.New("Vercel helper " + args[0] + " failed. Check Node, the bundled helper, private Blob access and 4 MiB file limit")
	}
	return raw, nil
}

func vcTables(schema []byte) ([]string, error) {
	if vcSHA(schema) != flyBetaLedgerHash {
		return nil, vcInvalid
	}
	var tables []string
	for _, m := range vcTableRE.FindAllSubmatch(schema, -1) {
		tables = append(tables, "public."+string(m[1]))
	}
	slices.Sort(tables)
	if vcSHA([]byte("drizzle.__drizzle_migrations\x00"+strings.Join(tables, "\x00"))) != flyTableNamesSHA256 {
		return nil, vcInvalid
	}
	return tables, nil
}

func (b vcBlob) valid() bool {
	return flyBlobPath.MatchString(b.Key) && recoverySHA.MatchString(b.SHA256) && strings.HasSuffix(b.Key, "/sha256/"+b.SHA256[:2]+"/"+b.SHA256[2:4]+"/"+b.SHA256) && b.Size >= 0 && b.Size <= vcMaxObject
}

func (a *vcArchive) check() error {
	if a.Kind != vcKind || !flyName.MatchString(a.App) || a.Org == "" || a.ProjectID == "" || !reviewerAddress(a.Admin) || !recoverySHA.MatchString(a.Proof) || a.Created.IsZero() || a.Created.After(time.Now().Add(time.Minute)) {
		return vcInvalid
	}
	tables, e := vcTables(a.Schema)
	if e != nil || len(tables) != len(a.Tables) || len(a.Objects) > vcMaxFiles {
		return vcInvalid
	}
	sqlSize := 0
	for _, t := range tables {
		data := a.Tables[t]
		sqlSize += len(data)
		if len(data) < 2 || data[0] != '[' || sqlSize > vcMaxSQL || !json.Valid(data) {
			return vcInvalid
		}
	}
	var total int64
	last := ""
	for _, b := range a.Objects {
		total += b.Size
		if !b.valid() || int64(len(b.Data)) != b.Size || total > vcMaxBlobs || vcSHA(b.Data) != b.SHA256 || b.Key <= last {
			return vcInvalid
		}
		last = b.Key
	}
	return nil
}

const vcBlobSQL = `SELECT coalesce(json_agg(json_build_object('Key',storage_key,'Size',size,'SHA256',sha256) ORDER BY storage_key COLLATE "C"),'[]') FROM public.blobs;`
const vcCatalog = `SELECT encode(sha256(convert_to(string_agg(schemaname||'.'||tablename,chr(10) ORDER BY (schemaname||'.'||tablename) COLLATE "C"),'UTF8')),'hex') FROM pg_tables WHERE schemaname IN ('public','drizzle');`

func vcRows(t string) string {
	return `(SELECT coalesce(json_agg(r::text ORDER BY r::text COLLATE "C")::text,'[]') FROM ` + t + ` AS r)`
}

func vcExport(ctx context.Context, db vcDB, d vercelData) (*vcArchive, error) {
	if !reviewerAddress(d.Admin) || !flyName.MatchString(d.App) || d.Org == "" || d.ProjectID == "" {
		return nil, vcInvalid
	}
	schema, e := d.blob(ctx, nil, "schema")
	if e != nil {
		return nil, e
	}
	tables, e := vcTables(schema)
	if e != nil {
		return nil, e
	}
	a := &vcArchive{Kind: vcKind, App: d.App, ProjectID: d.ProjectID, Org: d.Org, Admin: d.Admin, Schema: schema, Created: time.Now().UTC(), Tables: map[string][]byte{}}
	var q strings.Builder
	fmt.Fprintf(&q, "\\set nhub_recovery_admin %s\nBEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\n", d.Admin)
	q.WriteString("SELECT current_setting('server_version_num')::int/10000 BETWEEN 15 AND 18 AND (" + flyLedgerOK + ");\n" + vcCatalog + "\n" + vcProof(true) + ";\n" + vcBlobSQL + "\n")
	for _, t := range tables {
		q.WriteString("SELECT " + vcRows(t) + ";\n")
	}
	q.WriteString("COMMIT;\n")
	out, e := db.run(ctx, q.String())
	if e != nil {
		return nil, e
	}
	lines := bytes.Split(bytes.TrimSuffix(out, []byte("\n")), []byte("\n"))
	if len(lines) < 2 || string(lines[0]) != "t" || string(lines[1]) != vcSHA([]byte("drizzle.__drizzle_migrations\n"+strings.Join(tables, "\n"))) {
		return nil, errors.New("expected pinned PostgreSQL 15–18 Hub schema and migration ledger")
	}
	if len(lines) != 4+len(tables) || !recoverySHA.Match(lines[2]) {
		return nil, errors.New("source requires a signed-in GitHub owner and bound item owners")
	}
	a.Proof = string(lines[2])
	if json.Unmarshal(lines[3], &a.Objects) != nil || len(a.Objects) > vcMaxFiles {
		return nil, vcInvalid
	}
	for i, t := range tables {
		a.Tables[t] = lines[i+4]
	}
	// Every object is content-addressed and immutable. Require exactly the bytes
	// referenced by this snapshot. A racing deletion or changed file fails closed.
	var total int64
	for i, b := range a.Objects {
		total += b.Size
		if !b.valid() || total > vcMaxBlobs {
			return nil, vcInvalid
		}
		data, e := d.blob(ctx, nil, "get", b.Key)
		if e != nil {
			return nil, e
		}
		if int64(len(data)) != b.Size || vcSHA(data) != b.SHA256 {
			return nil, errors.New("private object size or SHA-256 differs from database")
		}
		a.Objects[i].Data = data
	}
	return a, a.check()
}

func (a *vcArchive) save(path, recipient string) (string, error) {
	key, e := age.ParseX25519Recipient(recipient)
	if e != nil {
		return "", errors.New("invalid public age recipient")
	}
	if e = a.check(); e != nil {
		return "", e
	}
	h := sha256.New()
	err := flyNewFile(path, func(w io.Writer) error {
		enc, e := age.Encrypt(io.MultiWriter(w, h), key)
		if e != nil {
			return e
		}
		if e = json.NewEncoder(enc).Encode(a); e != nil {
			return e
		}
		return enc.Close()
	})
	return hex.EncodeToString(h.Sum(nil)), err
}

func (c *cli) vercelBackup(ctx context.Context, d vercelData, out, recipient string) error {
	if _, e := age.ParseX25519Recipient(recipient); e != nil {
		return errors.New("use a public age recipient")
	}
	if _, e := os.Lstat(out); !errors.Is(e, os.ErrNotExist) {
		return errors.New("select a new Vercel backup path")
	}
	if e := probeFlyOutput(filepath.Dir(out)); e != nil {
		return e
	}
	host, e := flyLocalDocker(ctx)
	if e != nil {
		return e
	}
	a, e := vcExport(ctx, vcDB{host: host, remote: d.DatabaseURL}, d)
	if e != nil {
		return e
	}
	hash, e := a.save(out, recipient)
	if e != nil {
		return e
	}
	c.out("Encrypted backup saved for %s. SHA-256 %s\n", d.App, hash)
	return nil
}

func vcLoad(path, keyPath, digest, source string) (*vcArchive, error) {
	if !recoverySHA.MatchString(digest) || !flyName.MatchString(source) {
		return nil, errors.New("provide the trusted SHA-256 and exact source app")
	}
	file, e := os.Lstat(path)
	if errors.Is(e, os.ErrNotExist) {
		return nil, errors.New("backup file not found. Check the local path to the downloaded .age archive")
	}
	if errors.Is(e, os.ErrPermission) {
		return nil, errors.New("cannot read backup file. Check access to the selected directory")
	}
	if e != nil || !file.Mode().IsRegular() || file.Size() < 1 || file.Size() > vcMaxArchive {
		return nil, vcInvalid
	}
	f, e := os.Open(path)
	if e != nil {
		return nil, vcInvalid
	}
	defer f.Close()
	st, e := f.Stat()
	if e != nil || !os.SameFile(file, st) {
		return nil, vcInvalid
	}
	data, e := io.ReadAll(io.LimitReader(f, vcMaxArchive+1))
	if e != nil || len(data) > vcMaxArchive || vcSHA(data) != digest {
		return nil, errors.New("backup does not match trusted SHA-256")
	}
	key, e := readFlyKey(keyPath)
	if e != nil {
		return nil, e
	}
	plain, e := age.Decrypt(bytes.NewReader(data), key)
	if e != nil {
		return nil, vcInvalid
	}
	dec := json.NewDecoder(plain)
	dec.DisallowUnknownFields()
	var a vcArchive
	if dec.Decode(&a) != nil || dec.Decode(new(any)) != io.EOF || a.App != source {
		return nil, vcInvalid
	}
	return &a, a.check()
}
