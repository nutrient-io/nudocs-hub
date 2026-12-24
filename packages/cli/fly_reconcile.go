package main

// Run only on a quarantined, newly restored database, with ON_ERROR_STOP=1.
// The caller must enforce a fresh admin-only allowlist and supply its single
// verified email as a psql variable. Never link an owner by email on recovery.
// Keep author identities and historical decisions. The authenticated source
// archive remains the reference for intentionally regranting access.
const flyReconcileSQL = `
BEGIN;
SET LOCAL search_path = pg_catalog, public;
SET LOCAL nhub.recovery_admin = :'nhub_recovery_admin';

DO $guard$
BEGIN
  IF current_database() <> 'nhub_recovery' OR current_user <> 'hub' THEN
    RAISE EXCEPTION 'expected an isolated Hub recovery database and application role';
  END IF;
  IF (SELECT count(*) FROM public.orgs) <> 1
     OR NOT EXISTS (SELECT FROM public.orgs WHERE name = 'NuDocs Hub')
     OR NOT EXISTS (
        SELECT FROM public.users
        WHERE email = current_setting('nhub.recovery_admin')
          AND oidc_issuer = 'https://github.com' AND btrim(oidc_sub) <> ''
          AND signed_in_at IS NOT NULL
     ) THEN
    RAISE EXCEPTION 'recovery requires one Hub organization with a verified, active GitHub identity matching the new administrator';
  END IF;
  IF EXISTS (
    SELECT FROM public.items i
    LEFT JOIN public.users u ON u.org_id = i.org_id AND u.id = i.owner_user_id
    WHERE u.oidc_issuer IS DISTINCT FROM 'https://github.com'
       OR nullif(btrim(u.oidc_sub), '') IS NULL
  ) THEN
    RAISE EXCEPTION 'recovery refused an item without a bound GitHub owner';
  END IF;
END
$guard$;

-- Retain the immutable issuer/subject binding on every account. Clearing
-- signed_in_at alone could make a formerly signed-in, unbound account look
-- like an unused invitation. Invalidate invitation provenance in that case.
UPDATE public.users SET
  session_generation = session_generation + 1,
  invited_by_user_id = CASE WHEN oidc_issuer IS NULL AND signed_in_at IS NOT NULL
                            THEN NULL ELSE invited_by_user_id END,
  signed_in_at = NULL,
  oidc_denied_at = greatest(clock_timestamp(),oidc_denied_at + interval '1 microsecond');

-- Revoke both delegated and service tokens, including credentials issued for
-- CLI and MCP. Retain spent-code replay protection and identity watermarks.
UPDATE public.agent_tokens SET revoked_at = now() WHERE revoked_at IS NULL;
DELETE FROM public.cli_device_codes;
DELETE FROM public.oauth_auth_codes;
DELETE FROM public.oidc_transactions;
DELETE FROM public.publish_upload_tickets;
DELETE FROM public.update_upload_tickets;

-- Ownership is intrinsic to items.owner_user_id. Do not copy effective ACLs.
UPDATE public.items SET link_mode='restricted', link_role=NULL, html_interactive=false;
UPDATE public.guest_invites SET revoked_at=now() WHERE revoked_at IS NULL;
DELETE FROM public.grants;
DELETE FROM public.capability_grants;
-- Explicit overrides also cover source installations that relied on defaults.
-- Keep the recovered administrator as the accountable owner of this policy.
INSERT INTO public.org_feature_flags(org_id,flag_key,enabled,updated_by_user_id)
SELECT u.org_id, f.key, false, u.id
FROM public.users u CROSS JOIN (VALUES ('connectors'),('ai_bridge'),('guest_links')) AS f(key)
WHERE u.email=current_setting('nhub.recovery_admin')
ON CONFLICT (org_id,flag_key) DO UPDATE SET
  enabled=false, updated_at=now(), updated_by_user_id=EXCLUDED.updated_by_user_id;

-- Drop external destinations, worker queues and remote handles on the copy.
-- Preserve comment records, decision rows, version annotations and audit log.
DELETE FROM public.slack_inbound_queue;
DELETE FROM public.slack_inbound_messages;
DELETE FROM public.slack_reply_claims;
DELETE FROM public.slack_duplicate_redactions;
DELETE FROM public.slack_comment_messages;
DELETE FROM public.slack_post_claims;
DELETE FROM public.slack_posts;
DELETE FROM public.slack_user_bindings;
DELETE FROM public.viewer_unknown_documents;
DELETE FROM public.viewer_documents;
DELETE FROM public.pdf_working_copies;
DELETE FROM public.engine_refs;

INSERT INTO public.audit_events(id, org_id, action, outcome, detail)
SELECT gen_random_uuid(), id, 'recovery.restrict_access', 'allowed',
       '{"sessions_invalidated":true,"sharing_reset":true,"integrations_reset":true}'::jsonb
FROM public.orgs;
COMMIT;
`
