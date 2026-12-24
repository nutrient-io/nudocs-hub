# Operating a private NuDocs Hub on Fly.io

This build manages a single Hub Machine with a dedicated network and an encrypted volume for PostgreSQL 15 and uploaded files. It refuses shared, multi-machine and ambiguous targets. Read the [Fly recovery runbook](RECOVERY.md) before enrolling a team.

## Runtime compatibility

New installations use the managed-2 runtime built from the digest-pinned public NuDocs Hub OSS **0.1.5-beta.1** image. The local evaluation stack retains its separate stable pin. The managed Fly image uses the matching sandbox, web assets, production dependencies and migration ledger. This is a beta deployment for evaluation.

In-place Fly upgrades and rollbacks work only within the exact managed runtime and base revision. To move from a different base, including earlier 0.1.3 and 0.1.4 installations, use [replacement migration](RECOVERY.md#moving-between-runtime-bases). Keep the previous installation, its matching tools and all receipts until the replacement has passed acceptance. Never edit a receipt or reattach an existing volume to a new image to force an upgrade.

The CLI includes the Fly build inputs. Operators do not need a source checkout. For maintainers, [overlay.json](flyassets/overlay.json) records line edits and SHA-256 hashes for the complete Hub source inventory. During the managed Fly build, the [Node helper](flyassets/apply-overlay.mjs) checks the base revision, applies those edits and validates every output. This leaves the public base image and other deployment paths unchanged.

To regenerate from the repository root, install the workspace dependencies with `pnpm install --frozen-lockfile`, ensure the pinned v0.1.5-beta.1 commit is available locally and run the following commands. Python 3, Git and the repository's locked formatter are required for regeneration. Ordinary Go builds use the checked-in assets.

```sh
cd packages/cli
go generate
python3 -B pack_fly.py --check
go test -run '^TestFlyStandalone$' .
```

Review changes in `apps/hub/src` alongside the generated edits. A source file addition or removal requires reviewing the base and adapting the generator first. For development, `pack_fly.py --check` verifies the overlay against the pinned image inputs, even if the checkout contains newer web, core, sandbox or lockfile changes. Those changes do not ship in the Fly overlay. Before packaging a CLI release, run `python3 -B pack_fly.py --release` from `packages/cli`. This requires both a current overlay and exact parity between the checkout and the pinned runtime inputs. If it fails, align the base, registry index, both platform revisions, dependency graph, migrations and version label before publishing. Keep the existing release tools available.

To exercise the real image locally from `packages/cli`, use a local Docker engine and run the following integration test. The build fetches the public base and system packages as needed. The test runs the Hub without external networking, drains the writer, exports and restores a synthetic database, then restarts with the same volume. It uses simulated Fly inventory and SSH transport.

```sh
NHUB_FLY_IMAGE_DOCKER=1 go test -count=1 -run '^TestFlyManagedImageDocker$' .
```

## Connect and verify

Use an authenticated Fly CLI and the nhub CLI that includes Fly support. Supply the exact app and organization from the deployment. The examples assume a shell function to avoid repeating them.

```sh
export APP=nhub-REPLACE_WITH_YOUR_24_HEX_DIGITS
export ORG=your-fly-organization
hubOps() { nhub fly "$@" --app "$APP" --org "$ORG"; }
hubOps status
hubOps status --check
```

To reuse a deployment, save its verified target with `nhub profile add team --app "$APP" --org "$ORG"` or add `--save-profile team` when deploying. Run `nhub status --profile team --require-owner` to check live health, storage, reviewer counts and snapshots. Add `--require-headroom` to fail above 80% of the 256 MiB recovery ceiling. Exports remain available. The optional profile settings `--proof-dir DIR` and `--backup-dir DIR --recipient PUBLIC` use private absolute directories and a public age recipient. Receipts describe earlier checks. They cannot authorize deletion.

Use `nhub profile list` to see targets, `nhub profile use team` to select a default for short commands and `nhub profile unset` to clear it. These profiles leave your Hub login unchanged. Explicit `nhub fly` commands require a named profile or app and organization. Verify the displayed app before any change.

Status reads Fly inventory. The check wakes a sleeping Machine and verifies database readiness, authentication denial without credentials, the GitHub OAuth redirect, both rendering responses and enabled snapshots. It never follows the GitHub redirect. For a complete sign-in check open the Hub in a fresh browser profile, sign in and open a private report. Monitor the health endpoint and storage separately. Leave headroom on the volume for PostgreSQL WAL and migrations.

Operations take a per-app lock in the current CLI profile. Other hosts and the Fly dashboard do not share that lock. Only one operator should change an installation at a time. A provider timeout can happen after a change. Inspect current state before repeating any operation. Preserve the local CLI profile for the rollback and retirement receipts.

## Interrupted deployment

Keep the original macOS user, private CLI directory and operator account. Preserve the setup and GitHub receipts. Check the recorded app name, organization, region, network, IPs, volume, Machines and staged secrets against Fly inventory privately. Never adopt an existing resource by name.

Opening the local setup page alone does not start the GitHub handoff. Before choosing **Continue to GitHub**, you can close the tab and interrupt the installer with Ctrl-C. The ten-minute registration timer starts on that explicit action. With `--no-open`, open the printed local link manually. If you already continued to GitHub, check for a completed or pending registration before attempting anything else.

For an acknowledged reservation that **never launched a Machine**, use the original deploy options, including the same region, owner and allowlist, plus `--resume --app "$APP"`. Wait for any current deployment to end first. Resumption rechecks identity and recorded resources. If a prior command staged the verified GitHub configuration, retain that registration and do not supply replacement credentials. The installer may resume the remaining allocation steps when the provider inventory exactly matches the local checkpoints.

After Fly acknowledges an IP allocation the installer waits briefly for the address to appear. If the listing still lags, wait for it to settle and resume with the same receipt. The CLI checks the address without allocating again. When Fly uses the app name as its ID, the installer also checks a staged `NHUB_SETUP_PIN` marker to detect a replaced reservation. Leave this marker intact.

If a create or allocation was interrupted before its acknowledgement was recorded, a registration is pending, a Machine exists, or inventory differs, stop automatic retries. Keep the hostname reserved and check the [coordinator procedure](GITHUB-RECOVERY.md). Record any continuing costs. An already running Hub needs normal status and retirement checks.

### Resume a staged private GitHub App

Use these steps only when a resumed Fly setup reports a GitHub 404 **after** confirming staged secrets. A private app may be invisible to the authenticated lookup. A 404 cannot tell you whether the app still exists. Never repeat registration, change the owner or delete a receipt to get past this check.

1. Keep other operators out. In [Developer settings](https://github.com/settings/apps), use the same personal account as `gh` and confirm the private app is active. Match the **numeric App ID** printed by the installer, the full homepage `https://$APP.fly.dev` and the exact callback `https://$APP.fly.dev/auth/callback`. Stop if anyone has edited, transferred or deleted it or if any detail is uncertain.
2. Open the [personal creation history](https://github.com/settings/security-log?q=action%3Aintegration.create) for that account. Export only `action:integration.create` as JSON, including the original creation. Keep the unmodified file outside the kit, backups and cloud sync. Never paste it in chat. The app must have been created within 24 hours and the export saved within 15 minutes.
3. Use the original settings, including the region, verified primary administrator email and every original `--allow` value. To resume an administrator-only installation with the same `APP`, `ORG`, `REGION` and `NHUB_ADMIN_EMAIL` set, run

```sh
unset NHUB_GITHUB_CLIENT_ID NHUB_GITHUB_CLIENT_SECRET NHUB_GITHUB_APP_SLUG
export NHUB_GITHUB_CREATION_LOG='REPLACE_WITH_ABSOLUTE_PATH_TO_FILTERED_JSON'
chmod 600 "$NHUB_GITHUB_CREATION_LOG"
nhub deploy fly --resume --app "$APP" --org "$ORG" --region "$REGION" --no-open \
  --confirm-private-callback "https://$APP.fly.dev/auth/callback"
unset NHUB_GITHUB_CREATION_LOG
```

The confirmation attests to your live settings check. The CLI verifies one matching client and creation second, the account, the saved registration, staged secret revisions and Fly inventory. JSON arrays and JSON Lines are accepted, up to 1 MiB. The export establishes creation only. If the owner, evidence or current settings cannot be confirmed, keep the app reserved and follow [the coordinator procedure](GITHUB-RECOVERY.md). Pending handoffs stay blocked. A creation export can never replace the separate [deletion evidence](#prove-callback-retirement).

For a recovery target, keep it signed out until recovery succeeds. Otherwise continue with the original owner and verify GitHub sign-in before publishing.

### Discard a never-launched setup

Use this only to abandon a new installation after the CLI recorded a confirmed volume ID and **before any launch attempt**. This permanently deletes that one volume without a backup. It leaves the app, hostname, IPs and staged secrets reserved.

1. Exclude other operators. Use the original Mac and private CLI directory. Check `fly status -a "$APP"`, `fly machines list -a "$APP"` and `fly volumes list -a "$APP"`. Verify the organization, zero Machines and exactly one unattached, unused `hubdata` volume. Set `VOLUME_ID` to its exact ID. Confirm the setup receipt in `deployments/$APP.setup.json` records this volume and `Launch` is `never`. Do not edit or restore an earlier receipt.
2. Confirm no one mounted the volume, wrote data or attempted a deployment outside the original installer. Fly inventory cannot prove past mount history. If unsure, preserve the volume and consult the coordinator.
3. [Prove callback retirement](#prove-callback-retirement) for this abandoned app only. This ends the option to continue setup with the same GitHub App.
4. With the original GitHub owner signed in to `gh` and the private export configured, run

```sh
nhub fly remove --discard-setup --app "$APP" --org "$ORG" \
  --confirm "$APP" --confirm-volume "$VOLUME_ID" \
  --oauth-retired "https://$APP.fly.dev/auth/callback"
```

Unknown create results, missing proof, a previous launch attempt (even a failed one) and changed inventory block this operation. If removal is unconfirmed, do not retry it. Inspect the volume list with the coordinator and keep the app reserved.

## Reviewer access

```sh
hubOps reviewers list
hubOps reviewers add reviewer@example.com
hubOps reviewers add reviewer@example.com --apply
hubOps reviewers remove reviewer@example.com --apply
```

A reviewer must have a verified primary GitHub email matching the allowlist. Access changes can restart the Machine. The CLI checks the live list afterward. It protects admins and rejects staged Fly secret changes. Do not paste the private reviewer list into public logs.

Adding an address permits sign-in only. Share a report separately. Removal blocks access and invalidates bound credentials. It preserves item grants and does not revoke independent guest links or copies the reviewer already downloaded. A returning address can regain old access. Audit the identity and grants first, then supply `--restore-existing-access` on the add command if intentional. If removal reports that credential invalidation is unverified, check the list and repeat removal before considering readmission. No invitation messages are sent.

## Independent backup and recovery

Use `nhub status --profile team --require-backup` to fail if the profile lacks a current, eligible off-device receipt. It checks the local record of a successful transfer under 30 hours old. Recheck the remote object separately before relying on it. The live health check alone does not prove a backup exists.

Fly's daily volume snapshots provide an additional recovery option. This installer requests 14 days of retention. Check the actual setting with status. Make independent backups at a frequency that matches your acceptable data loss. Each beta operator must set up a separate off-device schedule. The deploy command does not enroll anyone in a backup service.

Generate a recovery identity once on a trusted device. Keep the private key in a protected location, backed up separately from both the app and its archives. The key command prints only the public recipient. An unattended backup runner needs only that public value and the required Fly access. Never provide it with the private identity.

```sh
umask 077
export KEY="$HOME/secure/nhub-identity"
export RECIPIENT_FILE="$HOME/secure/nhub-recipient"
mkdir -p -m 700 "$HOME/secure" "$HOME/backups"
# Run once with fresh paths. Reuse an existing validated pair instead of regenerating.
(set -C && nhub fly backup-key --out "$KEY" > "$RECIPIENT_FILE")
export ARCHIVE="$HOME/backups/$APP-$(date -u +%Y%m%dT%H%M%SZ).age"
hubOps backup --recipient "$(cat "$RECIPIENT_FILE")" --out "$ARCHIVE"
nhub fly restore --backup "$ARCHIVE" --identity "$KEY"
```

Export takes database SHARE locks across a logical dump and the referenced immutable files. Schedule it during low traffic because writes may block. An export timeout, missing object, changed identity or failed checksum aborts the operation. The lock holder must acknowledge the end of export. The file installs without overwriting an existing file. Treat the archive as sensitive. The database contains private activity and credentials metadata. Fly secrets, GitHub App credentials and DNS configuration require separate recovery arrangements.

Restore authenticates the encrypted archive before running the database import. Use only archives from a trusted source. It starts a local network-isolated Docker database, restores the dump and files, verifies the referenced object sizes and hashes, reports counts and removes the container. Docker must use a local socket. Ensure the host has room for the restored database and files. To retain a separate decrypted recovery copy, specify a fresh name.

```sh
nhub fly restore --backup "$ARCHIVE" --identity "$KEY" --keep nhub-recovery
docker exec --user postgres nhub-recovery psql -d hub -c 'SELECT count(*) FROM versions'
```

The retained container has the database named hub and a separate volume at /blobs. Protect it until recovery is complete. To remove only that copy, first verify its identity, then use `docker rm -fv nhub-recovery`. This restore never overwrites the live deployment. Use [fly recover](RECOVERY.md) to rebuild on a fresh Fly installation. Preserve both original storage and the original OAuth hostname until the replacement passes acceptance. Reconcile access changes made since the backup before reconnecting users.

## Upgrade or roll back

Pause other operators. Make a fresh independent backup as above. Keep local Docker available for verification. Expect a Machine restart. The commands without confirmation preview the operation.

```sh
hubOps upgrade
hubOps upgrade --confirm "$APP" --backup "$ARCHIVE" --identity "$KEY"
hubOps status --check
```

The CLI rehearses an exact-target backup no older than 30 minutes, builds remotely from the bundled pinned runtime, resolves the image by digest and waits for a completed Fly snapshot. It rechecks secrets and the original Machine before replacing the image. The registry lookup uses the current Fly CLI session in memory. It never writes a Docker login file. Do not use this path to cross database majors or unreviewed schema changes.

Rollback swaps only the image. It uses the previous immutable digest in the local deployment receipt and preserves current database and file state. Make another fresh backup **after** the upgrade. The previous archive cannot authorize this operation because it is bound to the previous image.

```sh
hubOps rollback
hubOps rollback --confirm "$APP" --backup "$NEW_ARCHIVE" --identity "$KEY"
hubOps status --check
```

An unhealthy replacement triggers a guarded attempt to restore the original image if the candidate and secrets still match. A pending receipt blocks subsequent operations on an uncertain upgrade. Inspect the actual Machine, image, backup and snapshot before reconciling that receipt. An image rollback cannot undo database changes. Save the image separately if you need recovery beyond the provider's retention period.

If an upgrade is interrupted, inspect `hubOps upgrade --pending`. Compare the actual image and deployment with the operation record. Only after reconciling the outcome run `hubOps upgrade --pending --resolve --confirm "$APP"`. An unknown state must remain blocked. Restoring a Fly snapshot to a new volume is a separate manual recovery operation. Old receipts cannot authorize changes to a different volume.

### When the replacement image cannot start

Keep other operators and writers out. Use `hubOps upgrade --pending` and compare its original digest, observed candidate, app, snapshot, Machine and volume with the provider inventory and backup. Check secret revisions and verify that the database still uses the original migration ledger. If any check is unavailable or the schema has changed, leave the receipt intact and use a fresh deployment and verified backup for recovery. Never force an image downgrade across a migration.

Only for a verified, unchanged database and the exact failed candidate, set `MACHINE` to the recorded Machine and `ORIGINAL` to the original digest including the sha256 prefix. Review the Fly prompt before proceeding.

```sh
fly machine update "$MACHINE" -a "$APP" --image "registry.fly.io/$APP@$ORIGINAL" --wait-timeout 150
hubOps status --check --require-owner
hubOps upgrade --pending
hubOps upgrade --pending --resolve --confirm "$APP"
```

## Retire and remove

The 30-minute removal operation tests the pinned Docker recovery image and checks for an eligible signed-in GitHub owner before taking the Machine offline. It rechecks the owner after writers stop. Resolve an ineligible owner before retiring. If access is lost, make a separate encrypted export and retain the volume. For an older retirement receipt, independently verify hosted recovery before any permanent deletion.

```sh
hubOps remove
```

Read the preview and verify the exact hostname and resource IDs. Stop all writers, including other operators. The managed-2 runtime is required. For an older installation, follow [runtime compatibility](#runtime-compatibility) before planning retirement. Retirement removes routing, requests graceful shutdown of the Hub process and waits for its HTTP and background work to end. It checks for zero application database sessions before and after export, stops the Machine and rehearses restoration before issuing a local receipt.

```sh
export FINAL="$HOME/backups/$APP-retired-$(date -u +%Y%m%dT%H%M%SZ).age"
hubOps remove --retire --confirm "$APP" --backup "$FINAL" \
  --recipient "$(cat "$RECIPIENT_FILE")" --identity "$KEY"
```

At this point storage, the app name and the Machine still exist. If retirement fails, inspect status before recovery. The Hub process may have stopped even on a running Machine. If the deployment is still intact, start the exact stopped Machine or restart the running Machine, then uncordon it and check status before permitting writes. A restart invalidates the retirement receipt.

### Prove callback retirement

Keep the same private CLI settings directory and the original personal GitHub App owner's authenticated `gh` account. Verify that this registration is dedicated to the exact deployment and that no additional authentication clients rely on the hostname. Retire the dedicated GitHub App only when ready to lose its sign-in permanently. Export the owner's [GitHub security log](https://github.com/settings/security-log) as JSON filtered to `action:integration.destroy`. Use an absolute, owner-only local path.

```sh
export NHUB_GITHUB_SECURITY_LOG="$HOME/private/github-app-deletions.json"
chmod 600 "$NHUB_GITHUB_SECURITY_LOG"
```

The CLI checks the registration receipt, deletion event, owner and GitHub App status before deleting the Machine or volume. Removing a callback, uninstalling the integration or acknowledging the URL alone is insufficient. If evidence is unavailable, including on an older installation without a receipt, retain the resources and hostname for manual review. Keep the log private.

After confirming retirement and independent backup custody, run the permanent deletion step from the same CLI profile.

```sh
hubOps remove --release --confirm "$APP" --backup "$FINAL" --identity "$KEY" \
  --oauth-retired "https://$APP.fly.dev/auth/callback" --offsite-sha256 "$OFFSITE_DIGEST"
```

Set `OFFSITE_DIGEST` from a fresh download of the independent retirement archive. The CLI checks the digest. You attest to independent custody and callback removal. To deliberately pause between Machine and volume deletion, add `--keep-volume`. If interrupted after detachment, inspect `hubOps remove --resume --backup "$FINAL"`. Confirm there have been no mounts or writes. Fly inventory cannot establish this history. Within 20 minutes of the initial request, only with the exact detached volume and those checks complete, run

```sh
hubOps remove --resume --confirm "$APP" --confirm-volume "$VOLUME_ID" \
  --unchanged-since-detach --backup "$FINAL" --identity "$KEY" \
  --oauth-retired "https://$APP.fly.dev/auth/callback" --offsite-sha256 "$OFFSITE_DIGEST"
```

If the window expired or evidence is incomplete, preserve the volume for manual review.

Release checks the unchanged offline instance, the pinned backup hash and another restore. It destroys the specific Machine and deletes the volume only after rechecking ownership and detachment. It deliberately preserves the app, hostname, IPs and secrets. If a partial removal is reported, inspect both inventories and retain the verified archive. For final decommissioning, verify there are no remaining callback dependencies, storage attachments, buckets or users before deleting the reserved app in Fly. Never delete the shared rendering Worker when removing a single app.

### Discard an unused replacement

For a cordoned, partially restored target follow [failed recovery cleanup](RECOVERY.md#discard-a-failed-fly-recovery) instead. Do not restart or uncordon that target.

Use this only for a fresh managed-2 replacement that never accepted a sign-in or content. This operation permanently deletes its Machine and encrypted volume **without a backup**. For an occupied or staged deployment preserve the data and follow the recovery runbook. Never use the source app's name, registration or volume here.

1. Exclude other operators. Verify the replacement with `nhub fly status --app "$TARGET" --org "$ORG" --check` and preview `nhub fly remove --app "$TARGET" --org "$ORG"`. Compare the exact Machine and volume with Fly inventory. Set `VOLUME_ID` to that replacement's volume ID.
2. [Prove callback retirement](#prove-callback-retirement) for the replacement only. Keep the Machine running and routable until the CLI cordons it.
3. After confirming the replacement is disposable, run

```sh
nhub fly remove --app "$TARGET" --org "$ORG" --discard-empty \
  --confirm "$TARGET" --confirm-volume "$VOLUME_ID" \
  --oauth-retired "https://$TARGET.fly.dev/auth/callback"
```

The CLI checks storage before cordoning and again after the writer drains. Only the bootstrap organization, migration ledger and transient login handshakes may remain. A user, token, content, unknown table, unexpected file or recovery area blocks deletion. The CLI checks the stopped instance before Machine removal and the detached volume before volume deletion. The Fly app, hostname, IPs and secrets remain reserved. A late failure can leave a cordoned Machine or detached billable volume. Inspect both inventories manually. There is no backup. A stopped discard receipt can authorize a guarded retry for 20 minutes. See [discard retries](GITHUB-RECOVERY.md#discard-retries).

### Routing changes during removal

If a routing check times out, keep other operators out. Confirm the exact app, Machine, instance, callback state and attached volume. Wait for Fly's inventory to settle and check that no other operation is running. Never retry against a changed identity, a detached volume, an unconfirmed deletion or a staged recovery.

For an intact installation that has **not** completed retirement, restore routing only after the coordinator verifies it is safe. If shutdown has begun, restart the exact Machine while cordoned and confirm the service is healthy over private access. Recheck the current Machine and volume before using `fly machine uncordon "$MACHINE_ID" -a "$APP"`. Run `nhub fly status --app "$APP" --org "$ORG" --check` before starting a new removal attempt. A restart invalidates a stopped retirement receipt. Keep a successfully retired target stopped for release. If any of these conditions is uncertain, preserve the data and escalate.
