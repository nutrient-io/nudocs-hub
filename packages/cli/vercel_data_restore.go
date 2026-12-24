package main

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

const vcFreshSQL = `SELECT current_setting('server_version_num')::int/10000 BETWEEN 15 AND 18
 AND NOT EXISTS (SELECT FROM pg_namespace WHERE nspname='drizzle')
 AND NOT EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON c.relnamespace=n.oid WHERE n.nspname='public')
 AND NOT EXISTS (SELECT FROM pg_type t JOIN pg_namespace n ON t.typnamespace=n.oid WHERE n.nspname='public')
 AND NOT EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON p.pronamespace=n.oid WHERE n.nspname='public')`

// The only DDL comes from the release's hash-pinned migration. Archive records
// travel as encoded values, never as executable SQL or psql commands.
func vcValue(b []byte) string {
	return "convert_from(decode('" + hex.EncodeToString(b) + "','hex'),'UTF8')"
}

func vcImportSQL(a *vcArchive) (string, error) {
	if e := a.check(); e != nil {
		return "", e
	}
	tables, _ := vcTables(a.Schema)
	schema := string(a.Schema)
	cut := strings.Index(schema, "\nALTER TABLE ")
	if cut < 0 {
		return "", vcInvalid
	}
	var q strings.Builder
	fmt.Fprintf(&q, "\\set nhub_recovery_admin %s\nBEGIN;\nCREATE TEMP TABLE nhub_checks(ok boolean NOT NULL CHECK(ok)) ON COMMIT DROP;\n", a.Admin)
	require := func(test string) { q.WriteString("INSERT INTO pg_temp.nhub_checks VALUES ((" + test + "));\n") }
	require(vcFreshSQL)
	q.WriteString(schema[:cut] + "\n")
	// Send the rows as COPY data so a SQL statement log cannot capture them.
	// Hex encoding also ensures that even arbitrary user text cannot end COPY.
	// Insert before the pinned FK definitions to support mutually referencing
	// items and versions without privileged trigger or constraint bypasses.
	q.WriteString("CREATE TEMP TABLE nhub_payload(data text NOT NULL) ON COMMIT DROP;\n")
	for _, t := range tables {
		fmt.Fprintf(&q, "COPY pg_temp.nhub_payload FROM STDIN;\n%x\n\\.\n", a.Tables[t])
		fmt.Fprintf(&q, "INSERT INTO %s SELECT (v::%s).* FROM pg_temp.nhub_payload, LATERAL json_array_elements_text(convert_from(decode(data,'hex'),'UTF8')::json) AS x(v);\nTRUNCATE pg_temp.nhub_payload;\n", t, t)
	}
	q.WriteString(schema[cut:] + "\n")
	q.WriteString("CREATE SCHEMA drizzle; CREATE TABLE drizzle.__drizzle_migrations(id serial PRIMARY KEY, hash text NOT NULL,created_at bigint);\n")
	fmt.Fprintf(&q, "INSERT INTO drizzle.__drizzle_migrations(hash,created_at) VALUES('%s',%s);\n", flyBetaLedgerHash, flyBetaLedgerTime)
	require(flyLedgerOK)
	for _, t := range tables {
		require("encode(sha256(convert_to(" + vcRows(t) + ",'UTF8')),'hex')='" + vcSHA(a.Tables[t]) + "'")
	}
	// Bind the transferred object list to the imported database, including the
	// empty set and every length. The bytes are verified separately in Go.
	objects := make([]map[string]any, len(a.Objects))
	for i, b := range a.Objects {
		objects[i] = map[string]any{"Key": b.Key, "SHA256": b.SHA256, "Size": b.Size}
	}
	raw, e := json.Marshal(objects)
	if e != nil {
		return "", e
	}
	require("(" + strings.TrimSuffix(vcBlobSQL, ";") + ")::jsonb=" + vcValue(raw) + "::jsonb")
	require("(" + vcProof(true) + ")='" + a.Proof + "'")
	// Keep the Fly policy and all of its checks. The deployment-specific
	// database/role guard is replaced by the exact empty-target gate above.
	reset := strings.TrimSpace(flyReconcileSQL)
	guard := "IF current_database() <> 'nhub_recovery' OR current_user <> 'hub' THEN"
	if !strings.HasPrefix(reset, "BEGIN;") || !strings.HasSuffix(reset, "COMMIT;") || strings.Count(reset, guard) != 1 {
		return "", vcInvalid
	}
	reset = strings.TrimSuffix(strings.TrimPrefix(reset, "BEGIN;"), "COMMIT;")
	reset = strings.Replace(reset, guard, "IF to_regclass('pg_temp.nhub_checks') IS NULL THEN", 1)
	q.WriteString(reset + "\n")
	require("(" + vcProof(false) + ")='" + a.Proof + "'")
	q.WriteString("COMMIT;\n" + vcProof(false) + ";\n")
	return q.String(), nil
}

func vcImport(ctx context.Context, db vcDB, a *vcArchive, script string) error {
	out, e := db.run(ctx, script)
	if e != nil {
		return e
	}
	if string(bytes.TrimSpace(out)) != a.Proof {
		return errRecoveryProof
	}
	return nil
}

func (a *vcArchive) matchesTarget(d vercelData) bool {
	return flyName.MatchString(d.App) && d.App != a.App && d.ProjectID != "" && d.ProjectID != a.ProjectID && d.Org == a.Org && d.Admin == a.Admin
}

func vcRecoverRemote(ctx context.Context, db vcDB, d vercelData, a *vcArchive, script string) error {
	if !a.matchesTarget(d) {
		return errors.New("expected a separate Vercel project in the original scope with the same GitHub administrator")
	}
	b, e := db.run(ctx, vcFreshSQL+";\n")
	if e != nil {
		return e
	}
	if string(bytes.TrimSpace(b)) != "t" {
		return errors.New("recovery requires an unpublished project with a fresh empty PostgreSQL database")
	}
	listed, e := d.blob(ctx, nil, "list")
	if e != nil {
		return e
	}
	var keys []string
	if json.Unmarshal(listed, &keys) != nil || keys == nil || len(keys) > 0 {
		return errors.New("recovery requires an empty private Blob store")
	}
	// Only a separately provisioned unpublished target is eligible. Leave any
	// partial file set isolated on failure. Never retry over uncertain storage.
	for _, b := range a.Objects {
		if _, e = d.blob(ctx, b.Data, "put", b.Key); e != nil {
			return e
		}
		got, err := d.blob(ctx, nil, "get", b.Key)
		if err != nil || !bytes.Equal(got, b.Data) {
			return errors.New("private object readback failed. Keep the target offline")
		}
	}
	if e = vcImport(ctx, db, a, script); e != nil {
		return fmt.Errorf("recovery not verified. Keep the target offline: %w", e)
	}
	b, e = db.run(ctx, "\\set nhub_recovery_admin "+a.Admin+"\n"+vcProof(false)+";\n")
	if e != nil || string(bytes.TrimSpace(b)) != a.Proof {
		return errRecoveryProof
	}
	return nil
}

func (c *cli) vercelRestore(ctx context.Context, target *vercelData, path, keyPath, digest, source string) error {
	a, e := vcLoad(path, keyPath, digest, source)
	if e != nil {
		return e
	}
	if target != nil && !a.matchesTarget(*target) {
		return errors.New("wrong Vercel target, organization or administrator")
	}
	host, e := flyLocalDocker(ctx)
	if e != nil {
		return e
	}
	script, e := vcImportSQL(a)
	if e != nil {
		return e
	}
	if e = vcWithLocal(ctx, host, func(db vcDB) error { return vcImport(ctx, db, a, script) }); e != nil {
		return fmt.Errorf("isolated Vercel recovery rehearsal failed: %w", e)
	}
	if target != nil {
		if e = vcRecoverRemote(ctx, vcDB{host: host, remote: target.DatabaseURL}, *target, a, script); e != nil {
			return e
		}
	}
	count := func(t string) int {
		var rows []json.RawMessage
		_ = json.Unmarshal(a.Tables["public."+t], &rows)
		return len(rows)
	}
	c.out("Restored and verified %s at %s: %d blobs, %d items, %d versions, %d comments, %d approvals. Access reset verified.\n", source, a.Created.UTC().Format("2006-01-02T15:04:05Z"), len(a.Objects), count("items"), count("versions"), count("comments"), count("version_approvals"))
	return nil
}
