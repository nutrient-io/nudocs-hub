# Self-host NuDocs Hub

This guide runs one Hub process and PostgreSQL on one host with Docker Compose v2. It assumes a reverse proxy on the same host. For evaluation without custom domains or an identity provider, use the [loopback-only local setup](../README.md#quick-start).

## 1. Choose two domains

- `APP_ORIGIN` serves the web app, API, MCP endpoint and sign-in pages, for example `https://hub.yourdomain.com`.
- `CONTENT_ORIGIN_TEMPLATE` serves HTML artifacts on separate hosts, for example `https://{label}.yourdomain-content.com`. Keep the literal `{label}` placeholder in the configuration.

Use **two different registrable domains**. Hub rejects sibling domains such as `hub.yourdomain.com` and `*.content.yourdomain.com` in production. Route both `hub.yourdomain.com` and the wildcard `*.yourdomain-content.com` to the same reverse proxy. It must preserve the request host and terminate HTTPS for both.

## 2. Configure sign-in

Set `AUTH_MODE=oidc` and register a web application with the callback `https://hub.yourdomain.com/auth/callback`, substituting your own app origin.

| Provider | `OIDC_PROVIDER` | `OIDC_ISSUER` |
| --- | --- | --- |
| Google Workspace | `oidc` | `https://accounts.google.com` |
| Okta | `oidc` | `https://your-org.okta.com/oauth2/default` |
| Keycloak | `oidc` | `https://auth.yourdomain.com/realms/<realm>` |
| Auth0 | `oidc` | `https://your-tenant.us.auth0.com/` |
| GitHub OAuth | `github` | Leave empty. Hub checks the primary verified GitHub email. |

Copy the exact `issuer` from the provider’s discovery document, including any trailing slash. Hub requires `email_verified: true` from the OIDC ID token or UserInfo. For **Microsoft Entra ID**, check that claim before rollout. If your tenant omits it, use a broker that verifies the address and supplies the claim.

Set `ALLOWED_EMAIL_DOMAINS` to your team’s actual email domains. A wildcard admits all verified email domains. Set `ADMIN_EMAILS` separately to name the accounts that can manage organization features.

## 3. Start with Docker Compose

Start with at least 1 CPU and 1 GiB of memory for the Hub container, excluding PostgreSQL and storage. Measure latency and memory use with your own documents and expected reader concurrency.

For a new installation, download the Compose file and environment template into an empty directory. From a checkout of `v0.1.5`, copy `.env.selfhost.example` to `.env.selfhost` instead. For upgrades, keep your existing configuration and follow [the upgrade procedure](#upgrading-from-an-earlier-01-release).

```sh
umask 077
curl -fsSLO https://raw.githubusercontent.com/nutrient-io/nudocs-hub/v0.1.5/docker-compose.selfhost.yml &&
curl -fsSL https://raw.githubusercontent.com/nutrient-io/nudocs-hub/v0.1.5/.env.selfhost.example -o .env.selfhost
```

Edit `.env.selfhost` before starting. Set both origins, the sign-in and organization values above, `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET`. Generate independent random values for `SESSION_SECRET` and `POSTGRES_PASSWORD` using the commands in the example. Leave `DWS_API_KEY` empty until you review [which data leaves the Hub](NUTRIENT-DWS.md).

The default image is `ghcr.io/nutrient-io/nudocs-hub-oss:0.1.5`. To pin the exact multi-architecture image, [verify the index](../CONTRIBUTING.md#container-release-verification) from the [0.1.5 release archive](https://github.com/nutrient-io/nudocs-hub/releases/tag/v0.1.5). In `.env.selfhost`, set `NUDOCS_HUB_IMAGE` to `ghcr.io/nutrient-io/nudocs-hub-oss@` followed by the full `sha256:` index digest. Clear any conflicting shell override. The archive checksum identifies the download and cannot be used as an image reference.

The default `fs` driver stores files in the `hub_blobs` volume. For S3-compatible storage, set `BLOB_DRIVER=s3`, `AWS_REGION`, an HTTPS `AWS_ENDPOINT_URL_S3`, `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`. Verify a test upload reaches your bucket.

```sh
docker compose --env-file .env.selfhost -f docker-compose.selfhost.yml up -d --wait
curl -fsS http://127.0.0.1:8080/healthz
```

Look for `"ok":true` in the health response. This checks database connectivity. After configuring the proxy, test sign-in and open an HTML item through the public app origin to check wildcard DNS and TLS.

To build from a checkout, leave `NUDOCS_HUB_IMAGE` empty, add `-f docker-compose.build.yml` before `up` and `--build` after it. The build and runtime require no Nutrient Web SDK.

## 4. Reverse proxy and wildcard TLS

This Caddy example requires the Cloudflare DNS plugin for the wildcard certificate. Set `TRUSTED_PROXY_HEADER=x-forwarded-for` in `.env.selfhost` for this proxy. Use only a client-IP header set by your immediate trusted proxy. Allow upstream responses longer than the maximum 50-second comment wait.

```caddyfile
hub.yourdomain.com {
    reverse_proxy 127.0.0.1:8080
}

*.yourdomain-content.com {
    tls {
        dns cloudflare {env.CF_API_TOKEN}
    }
    reverse_proxy 127.0.0.1:8080
}
```

## 5. Connect agents and the CLI

For an MCP client supporting Streamable HTTP, OAuth discovery and PKCE, use `https://hub.yourdomain.com/mcp`. Approve the requested access in the browser and manage delegated tokens at `/settings/tokens`.

[Install the CLI](../README.md#install-the-cli), then run the following with your app origin. Use `nhub login --device --url https://hub.yourdomain.com` instead for a headless terminal.

```sh
nhub login --url https://hub.yourdomain.com
nhub whoami
```

[Try the review loop](../README.md#try-a-review) with two signed-in team members. Replace the example reviewer address in both the publish and approval commands. Items start private. An approval request does not grant access.

## 6. Runtime feature flags

Administrators can override environment defaults per organization at `/settings/features`. Set `BRAND_NAME` to customize the guest page header and `FEATURE_GUEST_ATTRIBUTION=0` to omit the guest footer.

## 7. Optional Nutrient DWS integration

The 0.1.5 OSS image provides read-only PDF preview, Office file downloads and local HTML-to-Markdown conversion. Collaborative PDF markup and in-browser Office viewing require a separate Viewer edition planned for a later release.

**Adding `DWS_API_KEY` enables server-side conversions by default in the self-hosted stack.** Eligible `working` files, including HTML for covers, may go to Nutrient. The local demo requires explicit opt-in with `DWS_RENDITIONS=1`. Set `DWS_RENDITIONS=0` to disable conversions. See the [data flow and setup guide](NUTRIENT-DWS.md).

## 8. Operations

**HTML previews.** Each Hub process reserves up to 64 MiB of original HTML across concurrent readers, including readers sharing a preview. Up to 64 requests can wait up to 10 seconds for that space. The render queue has a separate 15-second wait limit. One worker prepares a preview at a time, with a 10-second deadline. Readers of the same version with matching settings can share the work. Hub rechecks access for each reader. A single document over 64 MiB returns HTTP 413, and a static safety refusal returns HTTP 422. If capacity runs out, follow `Retry-After` on HTTP 503. Guest download permissions are unchanged.

**Local Markdown conversion.** Two workers handle conversions independently of previews. Up to 64 requests can wait for up to 60 seconds. The five-second conversion deadline starts separately. If a request returns `pending`, retry the same version after the suggested delay.

- **Back up and restore together.** Stop the Hub service to pause writes. Back up PostgreSQL with `pg_dump` and snapshot `hub_blobs` or the S3 bucket at the same point. Save the deployment configuration and secrets separately in protected storage. Restart the Hub. Rehearse restoration on an isolated host with the same image, restore the database and files before starting Hub, then verify the bytes of a saved document version with DWS disabled, its version history, comments and approval. A database dump alone omits original files.
- **Upgrade one process at a time.** Take a restorable backup before changing image tags. The Compose default `MIGRATE_ON_START=1` runs migrations on startup. Avoid concurrent migration runners. Verify `/healthz` and a sample review after upgrading. If a schema change prevents rollback, restore the matching database and files with the previous image.
- **Plan for long polls.** A CLI or MCP wait holds one slot until feedback or timeout. Defaults are 10 active waits per caller and 200 per Hub process. Honor `Retry-After` on HTTP 429 or 503 and resume with the last `wait_cursor`. Check approval decisions separately.
- **Rotate administrator access.** `(oidc_issuer, oidc_sub)` identity binding prevents a reassigned verified email from inheriting a predecessor's `users.id`, personal items, or item grants, while organization-wide feature-management authority (`/settings/features`) is evaluated against the `ADMIN_EMAILS` allowlist. Whenever an administrator leaves or changes email address, remove the vacated address from `ADMIN_EMAILS` in `.env.selfhost` and recreate the Hub container because `docker compose restart` retains the old container environment.
  ```sh
  docker compose --env-file .env.selfhost -f docker-compose.selfhost.yml up -d --force-recreate --no-deps hub
  ```
  Then verify that the removed address reports `can_manage: false` on `/api/org/features`.
- **Check the OIDC token authentication method.** For confidential OIDC clients, `OIDC_TOKEN_AUTH_METHOD` defaults to `auto` (`client_secret_post` on dual-method providers, `client_secret_basic` on Basic-only providers).

### Binding Unbound Existing Accounts to OIDC Identities

When an organization switches from `AUTH_MODE=cloudflare-access` or `dev` to `AUTH_MODE=oidc`, or has provisioned accounts created without invitation provenance, NuDocs Hub refuses to auto-claim existing unbound accounts by email (`403`, audit reason `oidc_unbound_existing_account`) so a recycled email address can never inherit a predecessor's account or grants.

1. **Inventory unbound accounts** that require operator verification:
   ```sql
   SELECT u.id, u.org_id, u.email, u.display_name, u.signed_in_at, u.invited_by_user_id
   FROM users u
   WHERE u.oidc_issuer IS NULL
     AND u.oidc_sub IS NULL
     AND (
       u.signed_in_at IS NOT NULL
       OR u.invited_by_user_id IS NULL
       OR EXISTS (
         SELECT 1
         FROM slack_user_bindings b
         WHERE b.org_id = u.org_id AND b.user_id = u.id
       )
       OR EXISTS (
         SELECT 1
         FROM comments c
         WHERE c.org_id = u.org_id AND c.author_user_id = u.id
       )
       OR EXISTS (
         SELECT 1
         FROM audit_events a
         WHERE a.org_id = u.org_id AND a.actor_user_id = u.id
       )
     )
   ORDER BY u.org_id, u.email;
   ```
2. **Independently verify the user's immutable identity** in your identity provider's admin console or IdP audit logs:
   - **Standard OIDC** (Google, Okta, Keycloak, Auth0): confirm the exact verbatim `iss` string (matching `OIDC_ISSUER` from discovery, including any trailing slash) and immutable `sub` claim for that person.
   - **GitHub OAuth**: use `https://github.com` as `oidc_issuer` and the account's numeric GitHub user ID (`GET https://api.github.com/users/<login>` → `id`) as `oidc_sub`.
3. **Bind the verified identity and record an administrative audit event** inside a single transaction.
   - **Direct `psql` host (when `DATABASE_URL`, `OIDC_PROVIDER`, and `OIDC_ISSUER` are loaded in the same shell):**
   ```sh
   case "${OIDC_PROVIDER:-oidc}" in
     github) expected_issuer="https://github.com" ;;
     oidc)   expected_issuer="${OIDC_ISSUER:?OIDC_ISSUER must be set when OIDC_PROVIDER is oidc}" ;;
     *)      printf 'Unsupported OIDC_PROVIDER: %s\n' "${OIDC_PROVIDER}" >&2; exit 1 ;;
   esac &&
     IFS= read -r verified_issuer &&
     IFS= read -r verified_sub &&
     IFS= read -r operator_ref &&
     psql "$DATABASE_URL" -v ON_ERROR_STOP=1 \
       -v org_id="$ORG_UUID" \
       -v user_id="$USER_UUID" \
       -v operator_user_id="${ADMIN_USER_UUID:-}" \
       -v operator_ref="$operator_ref" \
       -v expected_issuer="$expected_issuer" \
       -v issuer="$verified_issuer" \
       -v sub="$verified_sub" \
       -f oidc-recovery.sql
   ```
   - **Stock Docker Compose deployment (`docker-compose.selfhost.yml`):**
   ```sh
   expected_issuer="$(
     docker compose --env-file .env.selfhost -f docker-compose.selfhost.yml exec -T hub sh -c '
       case "${OIDC_PROVIDER:-oidc}" in
         github) printf "%s" "https://github.com" ;;
         oidc)   printf "%s" "${OIDC_ISSUER:?OIDC_ISSUER must be set when OIDC_PROVIDER is oidc}" ;;
         *)      printf "Unsupported OIDC_PROVIDER: %s\n" "${OIDC_PROVIDER}" >&2; exit 1 ;;
       esac
     '
   )" &&
     IFS= read -r verified_issuer &&
     IFS= read -r verified_sub &&
     IFS= read -r operator_ref &&
     docker compose --env-file .env.selfhost -f docker-compose.selfhost.yml exec -T postgres \
       sh -c 'exec psql -U "${POSTGRES_USER:-nudocs_hub}" -d "${POSTGRES_DB:-nudocs_hub}" -v ON_ERROR_STOP=1 \
         -v org_id="$1" -v user_id="$2" -v operator_user_id="$3" -v operator_ref="$4" \
         -v expected_issuer="$5" -v issuer="$6" -v sub="$7" -f -' -- \
       "$ORG_UUID" "$USER_UUID" "${ADMIN_USER_UUID:-}" "$operator_ref" \
       "$expected_issuer" "$verified_issuer" "$verified_sub" < oidc-recovery.sql
   ```
   Where `oidc-recovery.sql` contains:
   ```sql
   BEGIN;

   SELECT
     set_config('nudocs.org_id',           :'org_id',           true),
     set_config('nudocs.target_user_id',   :'user_id',          true),
     set_config('nudocs.operator_user_id', :'operator_user_id', true),
     set_config('nudocs.operator_ref',     :'operator_ref',     true),
     set_config('nudocs.expected_issuer',  :'expected_issuer',  true),
     set_config('nudocs.issuer',           :'issuer',           true),
     set_config('nudocs.sub',              :'sub',              true);

   DO $$
   DECLARE
     v_org_id           uuid := current_setting('nudocs.org_id')::uuid;
     v_target_user_id   uuid := current_setting('nudocs.target_user_id')::uuid;
     v_operator_user_id uuid := NULLIF(current_setting('nudocs.operator_user_id'), '')::uuid;
     v_operator_ref     text := current_setting('nudocs.operator_ref');
     v_expected_issuer  text := current_setting('nudocs.expected_issuer');
     v_issuer           text := current_setting('nudocs.issuer');
     v_sub              text := current_setting('nudocs.sub');
     v_updated_id       uuid;
   BEGIN
     IF v_issuer IS NULL
        OR char_length(v_issuer) = 0
        OR char_length(v_issuer) > 512
        OR v_issuer !~ '^https?://[^[:space:][:cntrl:]?#]+$' THEN
       RAISE EXCEPTION 'invalid OIDC issuer supplied to recovery transaction';
     END IF;

     IF v_expected_issuer IS NULL OR v_issuer <> v_expected_issuer THEN
       RAISE EXCEPTION 'supplied OIDC issuer does not match installation expected_issuer';
     END IF;

     IF v_sub IS NULL OR v_sub !~ '^[ -~]{1,255}$' THEN
       RAISE EXCEPTION 'invalid OIDC subject supplied to recovery transaction';
     END IF;

     IF v_operator_ref IS NULL OR v_operator_ref !~ '[^[:space:]]' THEN
       RAISE EXCEPTION 'operator_ref is required for recovery audit attribution';
     END IF;

     IF v_operator_user_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM users WHERE id = v_operator_user_id AND org_id = v_org_id
     ) THEN
       RAISE EXCEPTION 'operator_user_id % does not exist in target org %', v_operator_user_id, v_org_id;
     END IF;

     UPDATE users
     SET oidc_issuer = v_issuer,
         oidc_sub    = v_sub
     WHERE id = v_target_user_id
       AND org_id = v_org_id
       AND oidc_issuer IS NULL
       AND oidc_sub IS NULL
     RETURNING id INTO v_updated_id;

     IF NOT FOUND THEN
       RAISE EXCEPTION 'expected 1 unbound user row for %, updated 0', v_target_user_id;
     END IF;

     INSERT INTO audit_events (id, org_id, actor_user_id, action, outcome, detail)
     VALUES (
       gen_random_uuid(),
       v_org_id,
       v_operator_user_id,
       'user.oidc_link',
       'allowed',
       jsonb_build_object(
         'targetUserId', v_updated_id,
         'operator', v_operator_ref,
         'via', 'admin_oidc_link'
       )
     );
   END $$;

   COMMIT;
   ```
4. Ask the user to sign in again; they will resume under the exact same `users.id` with all existing items, comments, and grants intact.

## Upgrading from an earlier 0.1 release

### When the target release includes approved-version guest links

Migration `0002_pin_approved_guest_versions` follows `0001_template_submissions`. **0.1.5 contains neither migration.** Check the migration inventory against your current database before changing traffic.

1. Drain writers and back up PostgreSQL, configuration and blob storage together. Verify you can restore the backup on a disposable system. Keep the previous image digest.
2. Run migrations once before routing requests to the new application. The supplied single-server Compose setup enables `MIGRATE_ON_START=1` by default. If disabled, use one migration runner with the new release and database configuration. Wait for completion before starting other replicas. If a lock times out, inspect database activity before retrying. Never mark a migration as applied manually.
3. Check that the pin migration added the pin and pause fields on `guest_invites`, a same-item constraint, `guest_stale_approvals` and a trigger that pauses affected links. It preserves internal decisions. If the current reviews or approval audit show a past change request, the version needs a fresh independent sign-off for guest pinning, even if someone previously approved it again.
4. Before admitting traffic, open an existing latest-version link for a synthetic HTML report. Have a second person with Library access approve the current version. With no pending reviews or change requests, create and open a pinned link. Revise the report. Only the latest link should advance.
5. Assign another reviewer to the pinned version and have them request changes. Verify that the link becomes unavailable. Reopening or cancelling the request must not make an earlier approval eligible for a replacement pin or resumption. After a fresh independent approval and resolution of all change requests, verify that the link stays paused until the owner explicitly resumes it. A pending review blocks a new pin but can coexist with resumption. Revoke test invites and keep URLs and tokens out of logs.
6. For an application-only rollback, **retain the migrated schema** and switch back to the recorded image. Verify that pinned links stay unavailable and existing latest links still work. After re-upgrading, verify that previously paused links remain paused. A database restore is a separate operation and must use the matching blob and configuration backup.

### When the target release also includes version alerts

Run `0003_version_alerts` after `0002_pin_approved_guest_versions` as part of the same upgrade. Check for the `version_alerts` and `version_alert_mutes` tables and the `retire_alerts_on_approval_decision` trigger. Existing versions produce no alerts during migration.

In the guest-link check above, the reviewer should see the new version under **Needs my review**. Their approval should remain on the original. During an application rollback, retain the upgraded schema. Older servers do not create alerts, but the trigger still retires alerts on review decisions and withdrawals.

### Upgrading to 0.1.5

1. Back up the database, blobs and configuration together as described above. Record the running image digest. Keep your existing Compose file, volumes and secrets.
2. Set `NUDOCS_HUB_IMAGE=ghcr.io/nutrient-io/nudocs-hub-oss:0.1.5` in your existing `.env.selfhost`. Clear stale overrides in your shell and `.env`. This overrides the image selected by the older Compose file.
3. Drain active requests before restarting so readers can finish loading previews. Confirm the image before recreating the Hub. Run each command from the original deployment directory.

```sh
unset NUDOCS_HUB_IMAGE
docker compose --env-file .env.selfhost -f docker-compose.selfhost.yml config --images
docker compose --env-file .env.selfhost -f docker-compose.selfhost.yml pull hub
docker compose --env-file .env.selfhost -f docker-compose.selfhost.yml up -d --wait hub
curl -fsS http://127.0.0.1:8080/healthz
```

Verify sign-in, an existing review and its version history. Moving from 0.1.4 to 0.1.5 requires no schema change. To roll back, restore the image digest you recorded before upgrading. An earlier image does not include the 0.1.5 parser fix. The 0.1.0 Compose file requires the explicit OSS image override. Restore the matching backup if necessary.
