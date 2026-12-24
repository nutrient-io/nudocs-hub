package main

import (
	"context"
	"crypto/sha256"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"
)

// Review the disposition of every public table when the schema changes. The
// Drizzle bookkeeping schema is validated separately by the runtime ledger gate.
func classifiedRecoveryTables(t *testing.T) []string {
	t.Helper()
	groups := map[string]string{
		"preserve review and ownership history": "agents orgs comments comment_threads version_approvals versions version_annotation_states collections item_collections",
		"preserve files and document state":     "artifact_file_revisions artifact_files artifact_state artifact_state_revisions blob_purges blob_uploads blobs renditions version_blobs",
		"preserve replay protection":            "oauth_used_codes oidc_subject_watermarks slack_inbound_receipts slack_revoked_identities",
		"append recovery event":                 "audit_events",
		"reset policy or revoke":                "users agent_tokens guest_invites items org_feature_flags",
		"discard authorization":                 "capability_grants cli_device_codes grants oauth_auth_codes oidc_transactions publish_upload_tickets update_upload_tickets",
		"detach integrations":                   "engine_refs pdf_working_copies slack_comment_messages slack_duplicate_redactions slack_inbound_messages slack_inbound_queue slack_post_claims slack_posts slack_reply_claims slack_user_bindings viewer_documents viewer_unknown_documents",
	}
	var tables []string
	for _, group := range groups {
		tables = append(tables, strings.Fields(group)...)
	}
	slices.Sort(tables)
	return tables
}

func TestFlyReconcileSchema(t *testing.T) {
	files, err := filepath.Glob("../core/drizzle/*.sql")
	if err != nil || len(files) != 1 || filepath.Base(files[0]) != "0000_init.sql" {
		t.Fatal("review recovery policy for new migrations")
	}
	b, err := os.ReadFile(files[0])
	if err != nil {
		t.Fatal(err)
	}
	var actual []string
	for _, match := range regexp.MustCompile(`(?im)^CREATE TABLE "([^"]+)"`).FindAllSubmatch(b, -1) {
		actual = append(actual, string(match[1]))
	}
	slices.Sort(actual)
	if !slices.Equal(actual, classifiedRecoveryTables(t)) {
		t.Fatalf("unclassified or removed Hub table; review recovery policy: %v", actual)
	}
	if fmt.Sprintf("%x", sha256.Sum256(b)) != flyBetaLedgerHash {
		t.Fatal("recovery classification is for a different migration")
	}
	t.Logf("all %d tables classified against the pinned migration", len(actual))
}

// Only the loopback interface in a disposable container namespace is used.
// No host port, user account, provider call or real identity is required.
func TestFlyReconcileDocker(t *testing.T) {
	if os.Getenv("NHUB_BACKUP_DOCKER") != "1" {
		t.Skip("set NHUB_BACKUP_DOCKER=1 to run recovery database tests")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 120*time.Second)
	defer cancel()
	host, err := flyLocalDocker(ctx)
	if err != nil {
		t.Fatal(err)
	}
	docker := func(args ...string) string {
		t.Helper()
		out, e := exec.CommandContext(ctx, "docker", append([]string{"--host", host}, args...)...).CombinedOutput()
		if e != nil {
			t.Fatalf("docker %s: %s", args[0], out)
		}
		return strings.TrimSpace(string(out))
	}
	start := strings.NewReplacer("--auth-host=reject", "--auth-host=scram-sha-256", "-h \"\"", "-h 127.0.0.1").Replace(flyRecoveryStart)
	id := docker("run", "--pull", "never", "--network", "none", "-d", "--tmpfs", "/var/lib/postgresql/data", "--tmpfs", "/blobs", "--entrypoint", "bash", flyRestoreImage, "-ec", start)
	if !flyRestoreID.MatchString(id) {
		t.Fatal("invalid PostgreSQL container ID")
	}
	defer docker("rm", "-fv", id)
	docker("exec", "--user", "postgres", id, "bash", "-ec", strings.ReplaceAll(flyRecoverySetup, "CREATE DATABASE hub OWNER hub", "CREATE DATABASE nhub_recovery OWNER hub"))
	run := func(admin, sql string, expected bool) string {
		t.Helper()
		cmd := exec.CommandContext(ctx, "docker", "--host", host, "exec", "--user", "postgres", "-i", id, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-v", "nhub_recovery_admin="+admin, "-d", "nhub_recovery")
		cmd.Stdin = strings.NewReader(sql)
		out, e := cmd.CombinedOutput()
		if (e == nil) != expected {
			t.Fatalf("recovery SQL: %v, %s", e, out)
		}
		return strings.TrimSpace(string(out))
	}
	migration, err := os.ReadFile("../core/drizzle/0000_init.sql")
	if err != nil {
		t.Fatal(err)
	}
	const administrator = "owner@example.test"
	const asHub = "SET ROLE hub;\n"
	run(administrator, asHub+string(migration)+"\n"+reconcileFixture, true)
	check := func(want, sql string) {
		t.Helper()
		if got := run(administrator, asHub+sql, true); got != want {
			t.Fatalf("got %q, want %q for %s", got, want, sql)
		}
	}
	check(strings.Join(classifiedRecoveryTables(t), ","), `SELECT string_agg(tablename,',' ORDER BY tablename COLLATE "C") FROM pg_tables WHERE schemaname='public';`)
	reject := func(admin, prefix, reason string) {
		t.Helper()
		if !strings.Contains(run(admin, prefix+flyReconcileSQL, false), reason) {
			t.Fatalf("wrong reason for refusing %s", admin)
		}
		check("3|1|1", `SELECT (SELECT count(*) FROM grants),(SELECT count(*) FROM agent_tokens WHERE revoked_at IS NULL),(SELECT count(*) FROM guest_invites WHERE revoked_at IS NULL);`)
	}
	reject(administrator, "", "isolated Hub recovery")
	reject("missing@example.test", asHub, "verified, active GitHub")
	reject("invited@example.test", asHub, "verified, active GitHub")
	run(administrator, asHub+"UPDATE users SET oidc_sub=NULL,oidc_issuer=NULL WHERE email='owner@example.test';", true)
	reject("reviewer@example.test", asHub, "without a bound GitHub owner")
	run(administrator, asHub+"UPDATE users SET oidc_sub='1234',oidc_issuer='https://github.com' WHERE email='owner@example.test';", true)
	// Force the very last write to fail. No partial change may survive.
	run(administrator, asHub+"ALTER TABLE audit_events ADD CHECK(action <> 'recovery.restrict_access');", true)
	reject(administrator, asHub, "violates check constraint")
	run(administrator, asHub+"ALTER TABLE audit_events DROP CONSTRAINT audit_events_action_check;", true)
	run(administrator, asHub+"DELETE FROM org_feature_flags WHERE flag_key='guest_links';", true)
	run(administrator, asHub+flyReconcileSQL, true)
	check("3", `SELECT count(*) FROM org_feature_flags WHERE flag_key IN ('connectors','guest_links','ai_bridge') AND NOT enabled;`)
	check("0", `SELECT count(*) FROM users WHERE signed_in_at IS NOT NULL OR session_generation <> 1 OR oidc_denied_at IS NULL;`)
	check("1234|2|1|1", `SELECT u.oidc_sub,(SELECT count(*) FROM versions),(SELECT count(*) FROM comments WHERE body='keep this comment'),(SELECT count(*) FROM version_approvals WHERE note='accepted' AND status='approved') FROM items i JOIN users u ON u.id=i.owner_user_id WHERE i.link_mode='restricted' AND i.link_role IS NULL AND NOT i.html_interactive AND u.oidc_issuer='https://github.com';`)
	check("0|0|0", `SELECT (SELECT count(*) FROM agent_tokens WHERE revoked_at IS NULL),(SELECT count(*) FROM guest_invites WHERE revoked_at IS NULL),(SELECT count(*) FROM org_feature_flags WHERE enabled);`)
	check("2", `SELECT count(*) FROM audit_events WHERE action IN ('item.publish','recovery.restrict_access');`)
	check("1", `SELECT count(*) FROM oauth_used_codes;`)
	check("0", `SELECT count(*) FROM (SELECT 1 FROM grants UNION ALL SELECT 1 FROM capability_grants UNION ALL SELECT 1 FROM oauth_auth_codes UNION ALL SELECT 1 FROM oidc_transactions UNION ALL SELECT 1 FROM cli_device_codes UNION ALL SELECT 1 FROM publish_upload_tickets UNION ALL SELECT 1 FROM update_upload_tickets UNION ALL SELECT 1 FROM slack_posts UNION ALL SELECT 1 FROM slack_inbound_queue UNION ALL SELECT 1 FROM slack_user_bindings UNION ALL SELECT 1 FROM engine_refs UNION ALL SELECT 1 FROM pdf_working_copies UNION ALL SELECT 1 FROM viewer_documents) AS stale;`)

	// The exact managed runtime already contains @artifact-hub/core. It can
	// only reach the isolated database. Send ephemeral test credentials via
	// stdin and the environment, never command arguments or failure logs.
	dockerfile, err := os.ReadFile("flyassets/Dockerfile")
	if err != nil {
		t.Fatal(err)
	}
	image := regexp.MustCompile(`(?m)^FROM (ghcr.io/nutrient-io/nudocs-hub-oss@sha256:[a-f0-9]{64})$`).FindSubmatch(dockerfile)
	if len(image) != 2 {
		t.Fatal("expected a digest-pinned managed Hub image")
	}
	t.Setenv("PG_APP", randomFlyHex(32))
	run(administrator, "ALTER ROLE hub PASSWORD '"+os.Getenv("PG_APP")+"';", true)
	// The pinned OSS index has native arm64 and amd64 manifests. Use the
	// local engine's platform without replacing a developer's cached index.
	cmd := exec.CommandContext(ctx, "docker", "--host", host, "run", "--rm", "--pull", "never", "-i", "--network", "container:"+id, "-e", "PG_APP", "--entrypoint", "node", string(image[1]), "--import", "tsx", "--input-type=module", "-")
	cmd.Stdin = strings.NewReader(reconcileSignIn)
	out, e := cmd.Output()
	if e != nil || strings.TrimSpace(string(out)) != "OK" {
		t.Fatalf("isolated Hub core sign-in failed: %v", e)
	}
	check("1", `SELECT count(*) FROM users WHERE oidc_sub='1234' AND signed_in_at IS NOT NULL AND session_generation=1;`)
	t.Log("real Hub core refused stale and mismatched subjects, restored the same owner after fresh sign-in, and kept the previous grantee out")
}

const reconcileSignIn = `
import { strict as assert } from 'node:assert';
import { connect, effectiveRole, ForbiddenError, sampleDbClockTimestamp, schema, signInOidcUser, StaleOidcCallbackError } from '@artifact-hub/core';
const h = connect('postgres://hub:'+process.env.PG_APP+'@127.0.0.1:5432/nhub_recovery');
try {
 const [item] = await h.db.select().from(schema.items);
 const signIn = async (subject, email, at) => signInOidcUser(h.db, {
    orgId:item.orgId, issuer:'https://github.com', subject, email,
    authInitiatedAtPg:at ?? await sampleDbClockTimestamp(h.db),
    evidenceObservedAtPg:await sampleDbClockTimestamp(h.db)
 });
 await assert.rejects(signIn('1234','owner@example.test','2001-01-01 00:00:00+00'), StaleOidcCallbackError);
 await assert.rejects(signIn('9999','owner@example.test'), ForbiddenError);
 const bound=await signIn('1234','owner@example.test');
 assert.equal(bound.created,false);
 assert.equal(bound.user.id,item.ownerUserId);
 assert.equal(bound.user.sessionGeneration,1);
 assert(bound.user.signedInAt);
 const role=userId=>effectiveRole(h.db,{kind:'user',userId},item.id);
 assert.equal(await role(bound.user.id),'owner');
 const reviewer=await signIn('4567','reviewer@example.test');
 assert.equal(await role(reviewer.user.id),'none');
 console.log('OK');
} catch(e) {
 console.log(e.name);
 process.exitCode=1;
} finally {
 await h.close();
}
`

const reconcileFixture = `
DO $$
DECLARE
 org uuid:=gen_random_uuid(); author uuid:=gen_random_uuid(); reviewer uuid:=gen_random_uuid();
 item uuid:=gen_random_uuid(); v1 uuid:=gen_random_uuid(); v2 uuid:=gen_random_uuid();
 thread uuid:=gen_random_uuid(); bot uuid:=gen_random_uuid();
BEGIN
 INSERT INTO orgs(id,org_id,name) VALUES (org,org,'NuDocs Hub');
 INSERT INTO users(id,org_id,email,display_name,oidc_issuer,oidc_sub,signed_in_at)
 VALUES (author,org,'owner@example.test','Owner','https://github.com','1234',now()),
        (reviewer,org,'reviewer@example.test','Reviewer','https://github.com','4567',now());
 INSERT INTO users(id,org_id,email,display_name,invited_by_user_id) VALUES(gen_random_uuid(),org,'invited@example.test','Invitee',author);
 INSERT INTO agents(id,org_id,kind,user_id,name,created_by_user_id) VALUES (bot,org,'delegated',author,'Synthetic CLI',author);
 INSERT INTO agent_tokens(id,org_id,agent_id,name,token_hash,scopes) VALUES(gen_random_uuid(),org,bot,'sample',repeat('a',64),ARRAY['read']);
 INSERT INTO items(id,org_id,kind,title,owner_user_id,link_mode,link_role,html_interactive)
 VALUES(item,org,'html','Test',author,'organisation','editor',true);
 INSERT INTO versions(id,org_id,item_id,number,author_user_id) VALUES(v1,org,item,1,author),(v2,org,item,2,author);
 UPDATE items SET current_version_id=v2;
 INSERT INTO comment_threads(id,org_id,item_id,version_id) VALUES(thread,org,item,v1);
 INSERT INTO comments(id,org_id,thread_id,item_id,number,author_user_id,body) VALUES(gen_random_uuid(),org,thread,item,1,reviewer,'keep this comment');
 INSERT INTO version_approvals(id,org_id,item_id,version_id,reviewer_user_id,requested_by_user_id,status,note,decided_at) VALUES(gen_random_uuid(),org,item,v2,reviewer,author,'approved','accepted',now());
 INSERT INTO grants(id,org_id,item_id,principal_type,principal_id,role,granted_by_user_id)
 VALUES(gen_random_uuid(),org,item,'user',reviewer,'commenter',author),(gen_random_uuid(),org,item,'agent',bot,'viewer',author),(gen_random_uuid(),org,item,'org',org,'viewer',author);
 INSERT INTO capability_grants(org_id,item_id,capability,approved_by_user_id) VALUES(org,item,'ai',author);
 INSERT INTO guest_invites(id,org_id,item_id,email,token_hash,expires_at,created_by_user_id)
 VALUES(gen_random_uuid(),org,item,'guest@example.test',repeat('b',64),now()+interval '1 day',author);
 INSERT INTO oauth_auth_codes(code_hash,org_id,expires_at) VALUES(repeat('c',64),org,now()+interval '1 day');
 INSERT INTO oauth_used_codes(code_hash,org_id,expires_at) VALUES(repeat('d',64),org,now()+interval '1 day');
 INSERT INTO oidc_transactions(state_hash,browser_id_hash,nonce,code_verifier,next_path,expires_at) VALUES('test','test','test','test','/',now()+interval '1 day');
 INSERT INTO cli_device_codes(id,org_id,device_code_hash,user_code,token_name,scopes,status,approved_by_user_id,expires_at)
 VALUES(gen_random_uuid(),org,'device','test','test',ARRAY['read'],'approved',author,now()+interval '1 day');
 INSERT INTO publish_upload_tickets(token_hash,org_id,agent_id,user_id,kind,title,data_class,file_size,file_sha256,expires_at)
 VALUES('test',org,bot,author,'html','trial','working',1,repeat('a',64),now()+interval '1 day');
 INSERT INTO update_upload_tickets(token_hash,org_id,agent_id,user_id,item_id,kind,file_size,file_sha256,expires_at)
 VALUES('test',org,bot,author,item,'html',1,repeat('a',64),now()+interval '1 day');
 INSERT INTO org_feature_flags(org_id,flag_key,enabled,updated_by_user_id) VALUES(org,'connectors',true,author),(org,'ai_bridge',true,author),(org,'guest_links',true,author),(org,'agent_tokens',false,author);
 INSERT INTO engine_refs(id,org_id,item_id,engine,external_id) VALUES(gen_random_uuid(),org,item,'example','test');
 INSERT INTO pdf_working_copies(id,org_id,item_id,provider,state,base_version_id) VALUES(gen_random_uuid(),org,item,'example','creating',v1);
 INSERT INTO viewer_documents(id,org_id,item_id,version_id,provider,state) VALUES(gen_random_uuid(),org,item,v1,'example','uploading');
 INSERT INTO slack_posts(id,org_id,item_id,channel_id,message_ts,posted_by_user_id,notified_through) VALUES(gen_random_uuid(),org,item,'C00','0',author,0);
 INSERT INTO slack_inbound_queue(id,org_id,item_id,channel_id,thread_ts,message_ts,slack_user_id,accepted_binding_mode,body_text) VALUES(gen_random_uuid(),org,item,'C00','0','1','U01','legacy_unverified','example');
 INSERT INTO slack_user_bindings(org_id,user_id,slack_team_id,slack_user_id) VALUES(org,author,'T00','U01');
 INSERT INTO audit_events(id,org_id,action,outcome) VALUES(gen_random_uuid(),org,'item.publish','allowed');
END $$;
`
