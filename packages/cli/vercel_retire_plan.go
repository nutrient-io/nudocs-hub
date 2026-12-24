package main

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
)

// Intent is written before touching each resource. The original IDs remain
// in the private receipt even after irreversible operations and route checks.
type vcRetirement struct {
	ProjectID, NeonID, BlobID, DeploymentID string
	Mode, Digest, Intent                    string
}

type vcRetirePlan struct {
	mode, digest string
	archive      *vcArchive
	expected     string
	allowFresh   bool
}

func (p *vercelProject) retirement(intent string, plan vcRetirePlan) vcRetirement {
	return vcRetirement{ProjectID: p.ProjectID, NeonID: p.NeonID, BlobID: p.BlobID, DeploymentID: p.DeploymentID, Mode: plan.mode, Digest: plan.digest, Intent: intent}
}

func (p *vercelProject) journalValid() bool {
	r := p.Retirement
	return r != nil && *r == p.retirement(r.Intent, vcRetirePlan{mode: r.Mode, digest: r.Digest}) &&
		(r.Intent == "neon" || r.Intent == "blob" || r.Intent == "project" || r.Intent == "routes")
}

func (plan vcRetirePlan) approve(p *vercelProject, neonGone bool, now time.Time) error {
	r := p.Retirement
	if r != nil && !p.journalValid() {
		return vcDrift
	}
	if neonGone && (r == nil || r.Mode != plan.mode || r.Digest != plan.digest || !vcStoreID.MatchString(r.NeonID)) {
		return errors.New("resume requires the original approved archive and a confirmed removal of its exact database")
	}
	if plan.mode == "external" && p.BlobID == "" && p.DeploymentID == "" && p.NeonRetireDigest == plan.digest && recoverySHA.MatchString(plan.digest) {
		return nil
	}
	if plan.mode == "empty" {
		if plan.archive != nil || plan.digest != "" {
			return vcDrift
		}
		return nil
	}
	if !recoverySHA.MatchString(plan.digest) || plan.archive == nil {
		return vcInvalid
	}
	if plan.mode == "recovery" {
		// Source backups can legitimately predate the creation of an unpublished
		// target. Their hash is pinned by the original recovery operation.
		return nil
	}
	if plan.mode != "archive" {
		return vcDrift
	}
	age := now.Sub(plan.archive.Created)
	if age < 0 || (!neonGone && age > 24*time.Hour) {
		return errors.New("requires a current, exact-project archive from the last 24 hours while the database still exists")
	}
	return nil
}

func (p *vercelInstall) removalMode(o options) (string, string, error) {
	if o.has("discard-recovery") && o.has("discard-empty") {
		return "", "", usageError("choose only one discard mode")
	}
	if p.Stage == "removing" && !p.journalValid() {
		return "", "", errors.New("legacy or incomplete deletion receipt. Inspect the provider and preserve the backup")
	}
	if o.has("discard-recovery") {
		if !flyName.MatchString(p.Source) || p.Source == p.App || !recoverySHA.MatchString(p.SourceDigest) || p.SourceDigest != o.get("sha256") {
			return "", "", errors.New("discard requires the exact source backup pinned at recovery")
		}
		return "recovery", p.Source, nil
	}
	if o.has("discard-empty") {
		if p.Source != "" || o.has("backup") || o.has("identity") || o.has("sha256") {
			return "", "", usageError("--discard-empty requires a non-recovery installation without any users, content or backup arguments")
		}
		return "empty", "", nil
	}
	if p.DeploymentID == "" {
		if p.Source != "" {
			return "", "", usageError("unpublished recovery target requires --discard-recovery and the original source archive")
		}
		return "", "", usageError("undeployed installation requires --discard-empty and live emptiness checks")
	}
	return "archive", p.App, nil
}

func (p *vercelInstall) removalPlan(ctx context.Context, o options) (vcRetirePlan, error) {
	mode, source, e := p.removalMode(o)
	plan := vcRetirePlan{mode: mode, digest: o.get("sha256"), allowFresh: p.DeploymentID == ""}
	if e != nil || mode == "empty" {
		return plan, e
	}
	a, e := vcLoad(o.get("backup"), o.get("identity"), plan.digest, source)
	if e != nil {
		return plan, e
	}
	if a.Admin != p.Admin || a.Org != p.TeamID || (mode == "archive" && a.ProjectID != p.ProjectID) || (mode == "recovery" && a.ProjectID == p.ProjectID) {
		return plan, vcDrift
	}
	plan.archive = a
	host, e := flyLocalDocker(ctx)
	if e != nil {
		return plan, e
	}
	sql, e := vcImportSQL(a)
	if e != nil {
		return plan, e
	}
	// Compare the actual imported post-reset rows for a failed recovery.
	// Source items differ intentionally in link mode and interactivity.
	e = vcWithLocal(ctx, host, func(db vcDB) error {
		if e := vcImport(ctx, db, a, sql); e != nil {
			return e
		}
		if mode == "recovery" {
			var err error
			plan.expected, err = vcLiveContent(ctx, db)
			return err
		}
		var hashes []string
		for _, name := range vcDurableRows {
			hashes = append(hashes, vcSHA(a.Tables["public."+name]))
		}
		plan.expected = strings.Join(hashes, "\n")
		return nil
	})
	if e != nil {
		return plan, fmt.Errorf("retirement backup rehearsal failed: %w", e)
	}
	return plan, nil
}

// Cover user-editable content (including same-count edits). Exclude audit
// reads, sessions, single-use tickets and background maintenance watermarks.
var vcDurableRows = []string{
	"items", "versions", "version_blobs", "blobs", "comment_threads", "comments", "version_approvals",
	"version_annotation_states", "collections", "item_collections", "artifact_files",
	"artifact_file_revisions", "artifact_state", "artifact_state_revisions",
}

func vcLiveContent(ctx context.Context, db vcDB) (string, error) {
	var q strings.Builder
	q.WriteString("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\n")
	for _, name := range vcDurableRows {
		fmt.Fprintf(&q, "SELECT encode(sha256(convert_to(%s,'UTF8')),'hex');\n", vcRows("public."+name))
	}
	q.WriteString("COMMIT;\n")
	raw, e := db.run(ctx, q.String())
	if e != nil {
		return "", e
	}
	hashes := strings.TrimSpace(string(raw))
	fields := strings.Split(hashes, "\n")
	if len(fields) != len(vcDurableRows) {
		return "", vcInvalid
	}
	for _, v := range fields {
		if !recoverySHA.MatchString(v) {
			return "", vcInvalid
		}
	}
	return hashes, nil
}

func (plan vcRetirePlan) checkDB(ctx context.Context, db vcDB) error {
	fresh, e := db.run(ctx, vcFreshSQL+";\n")
	if e != nil {
		return e
	}
	if strings.TrimSpace(string(fresh)) == "t" {
		if plan.allowFresh && (plan.mode == "empty" || plan.mode == "recovery") {
			return nil
		}
		return vcDrift
	}
	extra := ""
	switch plan.mode {
	case "empty":
		// There must be no Hub account, content, agent or non-bootstrap table.
		extra = " AND NOT EXISTS(SELECT FROM public.users) AND NOT EXISTS(SELECT FROM public.agents) AND NOT EXISTS(SELECT FROM public.agent_tokens)"
		for _, name := range vcDurableRows {
			extra += " AND NOT EXISTS(SELECT FROM public." + name + ")"
		}
	case "recovery":
		if plan.archive == nil || !reviewerAddress(plan.archive.Admin) || !recoverySHA.MatchString(plan.archive.Proof) {
			return vcInvalid
		}
		extra = " AND (" + vcProof(false) + ")='" + plan.archive.Proof + "'"
	case "archive":
	default:
		return vcDrift
	}
	catalog := " AND (SELECT encode(sha256(string_agg(convert_to(schemaname||'.'||tablename,'UTF8'),decode('00','hex') ORDER BY (schemaname||'.'||tablename) COLLATE \"C\")),'hex') FROM pg_tables WHERE schemaname IN ('public','drizzle'))='" + flyTableNamesSHA256 + "'"
	q := "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;\nSELECT (" + flyLedgerOK + ")" + catalog + extra + ";\nCOMMIT;\n"
	if plan.mode == "recovery" {
		q = "\\set nhub_recovery_admin " + plan.archive.Admin + "\n" + q
	}
	b, e := db.run(ctx, q)
	if e != nil {
		return e
	}
	if strings.TrimSpace(string(b)) != "t" {
		return errors.New("database is not empty, has changed recovery state, or has an unexpected migration ledger")
	}
	if plan.mode == "empty" {
		return nil
	}
	got, e := vcLiveContent(ctx, db)
	if e != nil {
		return e
	}
	if got != plan.expected {
		return errors.New("database content differs from verified archive. Preserve storage and take another backup")
	}
	return nil
}
