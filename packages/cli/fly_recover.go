package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"filippo.io/age"
)

//go:embed fly_recover.sh
var flyRecoverScript string

var recoverySHA = regexp.MustCompile("^[a-f0-9]{64}$")

func flyRecoverArgs(m *managedFly, args []string) (options, error) {
	o, e := parse(args, "source-app* sha256* backup* identity* confirm* plan! finalize!")
	if e != nil || len(o.args) != 0 || (o.has("finalize") && !o.has("confirm")) {
		return o, usageError("fly recover --source-app NAME --sha256 TRUSTED_ARCHIVE_DIGEST --backup FILE.age --identity KEY [--plan | --confirm TARGET [--finalize]]")
	}
	for _, values := range o.flags {
		if len(values) != 1 {
			return o, usageError("duplicate recovery option")
		}
	}
	if !flyName.MatchString(o.get("source-app")) || m.App == o.get("source-app") || !flyName.MatchString(m.App) || !flyOrg.MatchString(m.Org) {
		return o, usageError("restore to a different, fresh managed deployment in the source organization")
	}
	if !recoverySHA.MatchString(o.get("sha256")) || o.get("backup") == "" || o.get("identity") == "" {
		return o, usageError("supply --sha256 from an independently trusted backup receipt, --backup FILE.age and --identity KEY")
	}
	if o.has("confirm") && (o.has("plan") || o.get("confirm") != m.App) {
		return o, usageError("use --plan or --confirm EXACT_TARGET_APP")
	}
	return o, nil
}

func recoverySource(m *managedFly, src string, a flyArchive) error {
	if a.Format != 2 {
		return errors.New("only v2 backups with a source manifest can be recovered on Fly")
	}
	if a.App != src || a.App == m.App || a.Org != m.Org || a.Volume == m.Volume || a.Machine == m.Machine ||
		!flyMachinePattern.MatchString(a.Machine) || !flyVolumePattern.MatchString(a.Volume) || !flyDigestPattern.MatchString(a.Digest) ||
		(!strings.HasPrefix(a.Image, "registry.fly.io/"+src+":") && a.Image != "registry.fly.io/"+src+"@"+a.Digest) {
		return errors.New("archive provenance does not match the separate source app in this organization")
	}
	return nil
}

// Keep an immutable private copy of the ciphertext for the entire operation.
// Never pass the caller's mutable source path to Docker or the Fly transport.
func copyRecoveryArchive(m *managedFly, o options) (string, error) {
	src := o.get("backup")
	st, e := os.Lstat(src)
	if e != nil || !st.Mode().IsRegular() {
		return "", badArchive
	}
	f, e := os.Open(src)
	if e != nil {
		return "", badArchive
	}
	defer f.Close()
	actual, e := f.Stat()
	if e != nil || !os.SameFile(st, actual) {
		return "", badArchive
	}
	dst := filepath.Join(m.Dir, "source.age")
	e = flyNewFile(dst, func(out io.Writer) error {
		hash := sha256.New()
		n, e := io.Copy(io.MultiWriter(hash, out), f)
		if e != nil || n != st.Size() || hex.EncodeToString(hash.Sum(nil)) != o.get("sha256") {
			return errors.New("backup does not match trusted SHA-256")
		}
		return nil
	})
	return dst, e
}

func flyRecoveryCommand(action string) string {
	// The script and action are fixed by this binary. Only stdin carries data.
	script := strings.NewReplacer("{{LEDGER}}", flyLedgerOK, "{{LIMIT}}", fmt.Sprint(flyBetaMaxBytes), "{{TABLES}}", flyTableNamesSHA256).Replace(flyRecoverScript)
	return "bash -c 'exec bash -c \"$(echo " + base64.StdEncoding.EncodeToString([]byte(script)) + " | base64 -d)\" -- " + action + "'"
}

func (m *managedFly) recoveryStream(ctx context.Context, action string, write func(io.Writer) error) error {
	path, err := exec.LookPath("flyctl")
	if err != nil {
		path, err = exec.LookPath("fly")
	}
	if err != nil {
		return err
	}
	cmd := exec.CommandContext(ctx, path, "ssh", "console", "-q", "--machine", m.Machine, "--pty=false", "-C", flyRecoveryCommand(action), "-a", m.App)
	cmd.Dir = m.Dir
	cmd.Env = flyEnv()
	cmd.WaitDelay = 5 * time.Second
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	if err = cmd.Start(); err != nil {
		return errors.New("could not start recovery transfer")
	}
	encoder := base64.NewEncoder(base64.StdEncoding, stdin)
	writeErr := write(encoder)
	closeErr := encoder.Close()
	stdinErr := stdin.Close()
	waitErr := cmd.Wait()
	if writeErr != nil || closeErr != nil || stdinErr != nil || waitErr != nil {
		return fmt.Errorf("isolated %s transfer failed", action)
	}
	return nil
}

// The old archive may itself have been recovered. Bind each rehearsal to
// its own expected generation and one additional successful audit event.
// Returning no row means the actual database has not satisfied every guard.
const flyRecoveryProofSQL = `
SELECT encode(sha256(convert_to(jsonb_build_array(
  u.id, u.org_id, u.email, u.oidc_issuer, u.oidc_sub,
  u.session_generation + :nhub_before,
  (SELECT count(*) FROM public.audit_events e WHERE e.org_id=u.org_id
     AND e.action='recovery.restrict_access' AND e.outcome='allowed'
     AND e.detail @> '{"sessions_invalidated":true,"sharing_reset":true,"integrations_reset":true}'::jsonb) + :nhub_before,
  (SELECT jsonb_agg(jsonb_build_array(id,oidc_issuer,oidc_sub,session_generation+:nhub_before) ORDER BY id) FROM public.users),
  (SELECT count(*) FROM public.items), (SELECT count(*) FROM public.versions),
  (SELECT count(*) FROM public.comments), (SELECT count(*) FROM public.version_approvals)
)::text,'UTF8')),'hex')
FROM public.users u JOIN public.orgs o ON u.org_id=o.id
WHERE (SELECT count(*) FROM public.orgs)=1 AND o.name='NuDocs Hub'
  AND u.email=:'nhub_recovery_admin' AND u.oidc_issuer='https://github.com'
  AND btrim(u.oidc_sub)<>''
  AND NOT EXISTS (
    SELECT FROM public.items i LEFT JOIN public.users owner
    ON owner.id=i.owner_user_id AND owner.org_id=i.org_id
    WHERE owner.oidc_issuer IS DISTINCT FROM 'https://github.com'
      OR nullif(btrim(owner.oidc_sub),'') IS NULL
  )
  AND ((:nhub_before=1 AND u.signed_in_at IS NOT NULL) OR (
    :nhub_before=0
    AND NOT EXISTS (SELECT FROM public.users WHERE signed_in_at IS NOT NULL OR oidc_denied_at IS NULL)
    AND NOT EXISTS (SELECT FROM public.items WHERE link_mode<>'restricted' OR link_role IS NOT NULL OR html_interactive)
    AND NOT EXISTS (SELECT FROM public.agent_tokens WHERE revoked_at IS NULL)
    AND NOT EXISTS (SELECT FROM public.guest_invites WHERE revoked_at IS NULL)
    AND NOT EXISTS (SELECT FROM public.grants)
    AND NOT EXISTS (SELECT FROM public.capability_grants)
    AND NOT EXISTS (SELECT FROM public.oauth_auth_codes)
    AND NOT EXISTS (SELECT FROM public.oidc_transactions)
    AND NOT EXISTS (SELECT FROM public.cli_device_codes)
    AND NOT EXISTS (SELECT FROM public.publish_upload_tickets)
    AND NOT EXISTS (SELECT FROM public.update_upload_tickets)
    AND (SELECT count(*) FROM public.org_feature_flags f WHERE f.org_id=u.org_id AND NOT f.enabled
         AND f.flag_key IN ('guest_links','ai_bridge','connectors'))=3
    AND NOT EXISTS (SELECT FROM public.slack_inbound_queue)
    AND NOT EXISTS (SELECT FROM public.slack_inbound_messages)
    AND NOT EXISTS (SELECT FROM public.slack_reply_claims)
    AND NOT EXISTS (SELECT FROM public.slack_duplicate_redactions)
    AND NOT EXISTS (SELECT FROM public.slack_comment_messages)
    AND NOT EXISTS (SELECT FROM public.slack_post_claims)
    AND NOT EXISTS (SELECT FROM public.slack_posts)
    AND NOT EXISTS (SELECT FROM public.slack_user_bindings)
    AND NOT EXISTS (SELECT FROM public.viewer_unknown_documents)
    AND NOT EXISTS (SELECT FROM public.viewer_documents)
    AND NOT EXISTS (SELECT FROM public.pdf_working_copies)
    AND NOT EXISTS (SELECT FROM public.engine_refs)
  ));
`

var errRecoveryProof = errors.New("database proof of restricted access, identity and new recovery audit failed")

func (m *managedFly) recoveryProof(ctx context.Context, phase string) (string, error) {
	b, e := m.ssh(ctx, flyRecoveryCommand(phase), []byte(flyRecoveryProofSQL))
	value := strings.TrimSpace(string(b))
	if e != nil || !recoverySHA.MatchString(value) {
		return "", errRecoveryProof
	}
	return value, nil
}

func (m *managedFly) stageRecovery(ctx context.Context, f *os.File, key *age.X25519Identity, expected flyArchive, intent string, proof *string) error {
	a, r, e := flyOpenArchive(f, key)
	if e != nil || a != expected {
		return badArchive
	}
	if _, e = m.ssh(ctx, flyRecoveryCommand("prepare"), []byte(intent+"\n")); e != nil {
		return errors.New("target staging refused; check for data or a prior attempt")
	}
	e = m.recoveryStream(ctx, "database", func(w io.Writer) error { _, err := io.Copy(w, flyPart(r)); return err })
	if e != nil {
		return e
	}
	count := 0
	e = m.recoveryStream(ctx, "blobs", func(w io.Writer) error {
		var err error
		count, err = flyCheckedTar(flyPart(r), w)
		return err
	})
	if e != nil {
		return e
	}
	if flyCheckedEnd(a, r) != nil {
		return badArchive
	}
	// Compare the restored state on Fly before intentionally resetting access.
	manifest, err := m.ssh(ctx, flyRecoveryCommand("manifest"), []byte(flyManifestSQL))
	if err != nil {
		return errors.New("staged source manifest query failed")
	}
	if err = verifySourceManifest(a, manifest); err != nil {
		return err
	}
	verify := func() ([]byte, error) {
		b, err := m.ssh(ctx, flyRecoveryCommand("verify"), nil)
		if err != nil || !regexp.MustCompile("^[0-9]+([|][0-9]+){4}$").Match(bytes.TrimSpace(b)) || !bytes.HasPrefix(b, []byte(fmt.Sprintf("%d|", count))) {
			return nil, errors.New("staged database or referenced file integrity check failed")
		}
		return bytes.TrimSpace(b), nil
	}
	before, e := verify()
	if e != nil {
		return e
	}
	want, e := m.recoveryProof(ctx, "proof-before")
	if e != nil {
		return e
	}
	if _, e = m.ssh(ctx, flyRecoveryCommand("reconcile"), []byte(flyReconcileSQL+"\n")); e != nil {
		return errors.New("access reset failed; the restored administrator must have an active bound GitHub identity")
	}
	if got, e := m.recoveryProof(ctx, "proof-after"); e != nil || got != want {
		return errRecoveryProof
	}
	after, e := verify()
	if e != nil || !bytes.Equal(before, after) {
		return errors.New("recovered review counts or file integrity changed during access reset")
	}
	*proof = want
	return nil
}

var errRecoveryRoutePending = errors.New("awaiting routing state in Fly inventory")

// A successful routing request can precede the actual inventory transition.
// Only retry a stale routing bit, never target drift or a changed secret set.
func waitRecoveryRoute(ctx context.Context, cordoned bool, check func(bool) error) error {
	for i := 0; i < 10; i++ {
		err := check(cordoned)
		if !errors.Is(err, errRecoveryRoutePending) {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(2 * time.Second):
		}
	}
	return errRecoveryRoutePending
}

func (m *managedFly) inspectEmpty(ctx context.Context) error {
	b, e := m.ssh(ctx, flyRecoveryCommand("inspect"), nil)
	if e != nil || string(bytes.TrimSpace(b)) != "EMPTY" {
		return errors.New("refusing target; expected an empty volume, no prior recovery, no users, and exactly one allowlisted administrator")
	}
	return nil
}

// Wait for this exact Machine to be safely inspectable after a reboot.
func (m *managedFly) recoveryReady(ctx context.Context, digest string) error {
	ctx, cancel := context.WithTimeout(ctx, 90*time.Second)
	defer cancel()
	const check = `for(let i=0;i<35;i++){
 try {
 const r=await fetch("http://127.0.0.1:8080/healthz",{redirect:"error",signal:AbortSignal.timeout(2000)});
 if(r.status===200&&(await r.json()).ok===true){console.log("READY");process.exit(0)}
 } catch {}
 await new Promise(resolve=>setTimeout(resolve,1000))
 }
 process.exit(1)`
	var b []byte
	var e error
	for attempt := 0; attempt < 15; attempt++ {
		b, e = m.ssh(ctx, "node --input-type=module -", []byte(check))
		if e == nil {
			break
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(2 * time.Second):
		}
	}
	if e != nil || string(bytes.TrimSpace(b)) != "READY" || m.refresh(ctx) != nil || m.State != "started" || m.Digest != digest || !m.Cordoned {
		return errors.New("private restart health or isolation check failed")
	}
	return nil
}

func (m *managedFly) quarantineRecovery(machine string, cause error) error {
	quarantine, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	// Inventory may be unavailable during a transition. Always quarantine
	// the exact Machine captured before the first cordon.
	if _, err := m.run(quarantine, nil, "machine", "cordon", machine); err != nil {
		cause = fmt.Errorf("%w; emergency cordon request failed for %s", cause, machine)
	}
	return fmt.Errorf("%w; verify the target is cordoned and inspect it before proceeding. No source resources were changed", cause)
}

func (c *cli) flyRecover(ctx context.Context, m *managedFly, args []string) (retErr error) {
	o, e := flyRecoverArgs(m, args)
	if e != nil {
		return e
	}
	if m.Runtime != "managed-2" || m.Revision != managedBase || m.Cordoned != o.has("finalize") {
		return errors.New("expected a routable managed-2 replacement or the exact cordoned target for --finalize")
	}
	key, e := readFlyKey(o.get("identity"))
	if e != nil {
		return e
	}
	path, e := copyRecoveryArchive(m, o)
	if e != nil {
		return e
	}
	defer os.Remove(path)
	f, e := os.Open(path)
	if e != nil {
		return badArchive
	}
	defer f.Close()
	a, e := flyCheckArchive(f, key, nil, false)
	if e != nil {
		return e
	}
	if e = recoverySource(m, o.get("source-app"), a); e != nil {
		return e
	}
	if o.has("finalize") {
		return c.finalizeRecovery(ctx, m, o)
	}
	if !o.has("confirm") {
		if m.State != "started" {
			return errors.New("target is stopped; use fly status --check before the read-only plan")
		}
	} else if e = m.healthy(ctx); e != nil {
		return e
	}
	if e = m.inspectEmpty(ctx); e != nil {
		return e
	}
	instance, digest, machine, volume := m.InstanceID, m.Digest, m.Machine, m.Volume
	stamps, e := reviewerRevision(ctx, m)
	if e != nil {
		return e
	}
	policy, _, e := reviewerRead(ctx, m, "", nil)
	if e != nil || policy.Accounts != policy.Admins || !reviewerAddress(policy.Admins) {
		return errors.New("expected one permitted address matching the replacement administrator")
	}
	// Join the health loop before cordon (including any in-flight request).
	stopWarm := m.keepWarm(ctx)
	defer stopWarm()
	c.note("Validating the downloaded archive and reset policy in isolated local PostgreSQL.\n")
	if e = c.preflightFlyRecovery(ctx, path, o.get("identity"), policy.Admins); e != nil {
		return e
	}
	unchanged := func(cordoned bool) error {
		if m.refresh(ctx) != nil || m.State != "started" || m.Machine != machine || m.Volume != volume || m.Digest != digest || m.Runtime != "managed-2" || m.InstanceID != instance {
			return errors.New("target changed during recovery")
		}
		current, e := reviewerRevision(ctx, m)
		if e != nil || !maps.Equal(current, stamps) {
			return errors.New("target credentials changed during recovery")
		}
		if m.Cordoned != cordoned {
			return errRecoveryRoutePending
		}
		return nil
	}
	if e = unchanged(false); e != nil {
		return e
	}
	// The rehearsal can outlast a sign-in. Inspect again before reporting a
	// viable plan or taking a running target offline. Prepare still rechecks
	// the drained database under the cordon.
	if e = m.inspectEmpty(ctx); e != nil {
		return e
	}
	if !o.has("confirm") {
		c.out("Plan only. Local restore and GitHub owner access reset verified. Restore %s (%s UTC) to %s/%s, machine %s, volume %s. The fresh target will go offline. Review sharing and GitHub access after recovery.\n", a.App, a.Created.UTC().Format("2006-01-02 15:04:05"), m.Org, m.App, m.Machine, m.Volume)
		return nil
	}
	intent, e := c.beginRecovery(m, o, stamps)
	if e != nil {
		return e
	}
	stopWarm()
	c.note("Cordoning %s. Keep all other operators off the replacement until verification completes.\n", m.App)
	defer func() {
		if retErr != nil {
			retErr = m.quarantineRecovery(machine, retErr)
		}
	}()
	if _, e = m.run(ctx, nil, "machine", "cordon", m.Machine); e != nil {
		return e
	}
	if e = waitRecoveryRoute(ctx, true, unchanged); e != nil {
		return e
	}
	if e = flyWritersDrained(ctx, m); e != nil {
		return e
	}
	c.note("Recovering into isolated staging and resetting historical access.\n")
	var proof string
	if e = m.stageRecovery(ctx, f, key, a, intent, &proof); e != nil {
		return e
	}
	if e = unchanged(true); e != nil {
		return e
	}
	if e = flyWritersDrained(ctx, m); e != nil {
		return e
	}
	if _, e = m.ssh(ctx, flyRecoveryCommand("activate"), nil); e != nil {
		return errors.New("target activation failed; inspect the retained empty database and staging area")
	}
	// Close discard eligibility before there is any chance of a live writer.
	if e = c.saveHandoff(ctx, m, intent, proof); e != nil {
		return e
	}
	if b, err := m.ssh(ctx, flyRecoveryCommand("finish"), []byte(intent+"\n")); err != nil || string(bytes.TrimSpace(b)) != "CLOSED" {
		return errors.New("cannot verify recovery handoff. Preserve the cordoned target and follow RECOVERY.md")
	}
	return c.finalizeRecovery(ctx, m, o)
}
