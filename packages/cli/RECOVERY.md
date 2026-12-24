# Managed Fly recovery runbook

## Scope

Use a fresh managed-2 target built from the digest-pinned public NuDocs Hub OSS 0.1.5-beta.1 image, one Machine, one dedicated encrypted volume and one GitHub administrator. Keep the original CLI and receipts for older installations. Review [runtime compatibility](FLY.md#runtime-compatibility) before proceeding. Keep PostgreSQL 15 and the pinned migration history. Use non-sensitive samples. The temporary restore must fit the local Docker engine's memory. The CLI restricts automated recovery, retirement and upgrades to 256 MiB of PostgreSQL database plus referenced files. This conservative ceiling has not been load-qualified. Export remains available over the limit. Arrange a larger recovery environment before growing beyond it.

The CLI requires a signed-in operator with Fly access, current flyctl, an owner-only trusted working directory, a local Docker daemon for restore verification and SSH connectivity. A deploy uses the remote builder by default. Check `fly platform regions` immediately before picking a region. If provisioning stalls at created, verify the exact app, single Machine, volume and deploy state. Wait for deployment to end before issuing `fly machine start ID --wait -a APP` for that exact new Machine.

## Moving between runtime bases

Replacement is the only supported way to change the managed image base. This includes a switch from a 0.1.3 or 0.1.4 pilot. A different version number alone cannot establish backup compatibility.

1. Keep the original hostname, GitHub registration and encrypted volume intact. Stop writers and prevent new edits throughout migration. Use the matching source CLI and account to export a fresh v2 backup, retain a separate recovery identity and verify the independently stored digest. Record all required provider and access settings privately.
2. Rehearse the archive with the replacement CLI in isolated local Docker. Compare table counts, file inventory and the PostgreSQL 15 migration ledger. If the archive is legacy, the ledger differs or verification fails, keep the original installation and plan a separate migration. Never bypass the version or migration checks.
3. Follow [rebuild on a replacement](#rebuild-on-a-replacement) using a separate empty target and the same administrator. Confirm the recovery plan before any remote import. Budget for both installations during verification.
4. Check the new hostname, original content, access reset, GitHub login, CLI and a fresh independent backup before directing writers to the replacement. Keep only one installation writable. If verification fails, leave the new target isolated and return to the original only after accounting for all writes.
5. Retire the old deployment with its matching verified tools and separate callback evidence only after explicit acceptance. If those checks are unavailable, preserve the old data and name, track any continuing charges and arrange operator review.

## Losing access to GitHub or a device

Automatic recovery must target the original Fly organization. Loss of that organization or a changed slug requires the local recovery path below. Do not edit archive metadata to force an organization change.

Hosted recovery requires the original GitHub account and a matching verified primary email. Another account with the same email cannot take over. A denied login or an owner who has yet to sign in can leave the stored identity ineligible. An export still runs in that case. Its private receipt records the owner preflight and the CLI warns on failure. Only a rehearsal tests the actual archive.

If the original GitHub account becomes inaccessible, use the independent key and digest for local recovery. On a trusted, encrypted workstation run `nhub fly restore --backup "$ARCHIVE" --identity "$KEY" --sha256 "$TRUSTED_DIGEST" --keep nhub-recovery`. This intentionally retains decrypted data. Follow the operations guide to inspect and remove that copy. Recover the original GitHub account before attempting hosted recovery.

Browser logout clears that browser's cookie. It does not revoke copies of a session on a lost device. If a device is lost, isolate the Hub by cordoning its Machine from a trusted workstation, secure the affected provider accounts, revoke exposed credentials and verify session invalidation before restoring routing. Recovery into a fresh deployment invalidates historical sessions and agent tokens on that replacement.

If a stopped Machine prevents a migration check, or a lost device could still hold a session, leave that Machine cordoned. Use the fresh-deployment procedure below. Its access reset increments session generations and revokes old tokens on the replacement. The original must stay isolated until separately secured.

## Archive compatibility

New v2 exports include source table counts, migration and PostgreSQL metadata, dump integrity, version identifiers and a file inventory. Verify a transferred archive using `nhub backup verify --backup "$ARCHIVE" --identity "$KEY" --sha256 "$TRUSTED_DIGEST"`. Local verification also supports a private identity pipe with `--identity -` and the independent digest. A trusted private export receipt can substitute for an explicit digest on the original workstation for v2. A legacy v1 archive requires an explicit digest and supports local inspection only. Take a new v2 export before automated recovery. Test access to both the archive and its trusted digest on another device.

## Before using the beta

- Choose a maximum tolerable data loss interval and schedule encrypted exports accordingly. The [operations guide](FLY.md) documents key generation and the backup command. Never put a recovery identity in an upload job, archive folder, support bundle, chat or shell argument.
- Verify private remote ownership and access before every transfer. Use unique filenames, upload the age ciphertext, download it from storage and compare its exact SHA-256 to the value computed **before** upload. Keep that receipt separately under trusted access. Anyone with the public recipient could generate a different encrypted archive.
- Protect a copy of the recovery identity outside the primary device, separately from the encrypted archives. Prove access from an independent recovery workstation. An old local receipt, successful upload, green health endpoint or scheduled job alone does not prove recoverability.
- Keep the GitHub owner, organization slug, public recipient, backup locator, authenticated receipt, app URL, Fly account recovery and any integration settings in an independent runbook. Rehearse before accepting important data. The database dump does not recreate provider accounts or Fly secrets.

## Rebuild on a replacement

For an actual incident, freeze writes at the source if it is still reachable. Identify the latest trusted backup by timestamp and inspect any later access changes. Never allow two authoritative writers. For a rehearsal, keep the original authoritative and do not invite other users to the copy.

1. Retrieve the ciphertext from the remote store and compare it with the independent receipt. Bring the private identity to a trusted temporary location with mode 0600. Do not print it. The SHA-256 value must come from the trusted receipt.
2. Provision a separate managed Hub in the same Fly organization. Use a new app, network and volume, ideally in another region. Use the original owner's verified primary GitHub email and **no additional allowlist entries**. Register a fresh private GitHub App for the new callback. Do not reuse an unrelated OAuth app. Do not sign in to the empty deployment, even as the owner.
3. Start local Docker, check status and run the plan. The plan reads the live replacement administrator and restores the digest-pinned archive in isolated local PostgreSQL. It checks the manifest, files and access reset against the active GitHub identity in the archive. It leaves the target's routing and data unchanged. Verify the printed source, organization, target, Machine, volume and timestamp against your inventory.

```sh
export SOURCE="$APP"
export REGION=sjc  # Choose an available region different from the source.
nhub deploy fly --org "$ORG" --region "$REGION" --no-open
# Enter the same verified primary email. Set TARGET from the printed Fly URL.
export TARGET=nhub-REPLACE_WITH_NEW_APP_NAME
nhub fly status --app "$TARGET" --org "$ORG" --check
nhub fly recover --app "$TARGET" --org "$ORG" --source-app "$SOURCE" \
  --backup "$ARCHIVE" --identity "$KEY" --sha256 "$TRUSTED_DIGEST" --plan
```

If the owner check fails, verify the archive and original verified primary email before continuing. Do not sign in to the empty replacement to try to fix a mismatch. If you need a different replacement, follow [discard an unused replacement](FLY.md#discard-an-unused-replacement) for the unused one. Preserve the source and its registration.

4. Stop other operators and use the same verified target name to confirm. The command repeats the local rehearsal using a new private ciphertext copy. On the replacement it removes public routing, drains the writer, imports data into staging, checks file hashes and restricts historical access. The local key is never sent to Fly. Decrypted data travels to the replacement over Fly SSH.

```sh
nhub fly recover --app "$TARGET" --org "$ORG" --source-app "$SOURCE" \
  --backup "$ARCHIVE" --identity "$KEY" --sha256 "$TRUSTED_DIGEST" --confirm "$TARGET"
nhub fly status --app "$TARGET" --org "$ORG" --check
```

5. Verify the owner can complete a fresh GitHub login. Check an older version, current version, original file hashes, an old comment and any approvals. Repeat after restart. Check an unauthorized account, a previous token and a previous guest URL cannot read anything. If any check fails, keep the replacement isolated and investigate.
6. In a real cutover, redirect users to the **new** origin only after sign-off. The old Fly URL does not automatically follow a new installation. Register CLI and MCP connections again. Re-add reviewers and document grants individually only after checking their current eligibility. Create and verify a new backup after the owner signs in and before retiring the old deployment. The restored copy needs a fresh sign-in before it can itself supply an eligible owner for the next recovery.

## Permissions and failure handling

The restore preserves issuer and subject identifiers, intrinsic ownership, versions, comments, approvals and audit history. It invalidates previous sessions, agent tokens, pending authorization flows, upload tickets, grants, capabilities and guest invitations. It disables guest links, connectors and AI, and removes external dispatch destinations and remote handles. Interactive mode for ordinary working HTML follows the original product rules. Do not assume arbitrary interactive content is safe for sensitive data.

The command checks the restricted database state in staging and again after restart before routing. It refuses a second restore over an occupied target. If a late check fails, verify cordon state through Fly, inspect the retained empty and staged data privately, preserve the original and use another clean target. Never force a restore into the original or bypass a failed check. Retire any temporary OAuth callback before releasing a name. A schema-changing rollback needs a separate database and file recovery plan.

## Finish an interrupted handoff

If activation finished and the replacement failed to restart, route or verify GitHub and the renderer, keep everyone signed out. Check Fly inventory first. The original Machine must be started and cordoned with the same encrypted volume and configuration. Keep the replacement's GitHub App active. Do not use the discard procedure after handoff.

Use the same private CLI settings, original archive, key, independently verified digest and target. The CLI checks the proof saved just before handoff against the volume, database, files, restricted accounts and pinned Fly inventory. It can retry a restart while the writer remains drained. It never reimports the archive or resets access again.

```sh
nhub fly recover --app "$TARGET" --org "$ORG" --source-app "$SOURCE" \
  --backup "$ARCHIVE" --identity "$KEY" --sha256 "$TRUSTED_DIGEST" \
  --confirm "$TARGET" --finalize
```

A redirect probe can leave a temporary login handshake. Wait for it to expire before retrying. A completed login, active handshake, missing receipt, changed content or unverified instance prevents finalization. Check the cordon after any failure. If identity or data is uncertain, stop and use the coordinator procedure below. After success, continue with owner verification in step 5.

If the final SSH reply was lost, keep the replacement on this boot. The same command can verify completion using a local receipt and the matching root-owned acknowledgement on the Machine. A restart loses this evidence. Do not reconstruct missing files.

## Discard a failed Fly recovery

Assign a coordinator before starting. Keep the original deployment, its GitHub App and the trusted backup intact. Keep every other operator off the replacement. A cordoned Machine and volume can still incur charges.

Use this path only when the recovery command has exited and the replacement **has never served restored data**. A confirmed recovery saves a private intent in the original CLI settings directory before cordoning. The Machine records each completed stage on the same drained boot. Cleanup can verify a lost reply after preparing staging, importing the database or blobs, resetting access, or activating the copy. Eligibility closes before restart. A directory called `nhub-recovery` alone proves nothing.

1. Verify that the replacement remains started and cordoned. Compare its organization, app, Machine and attached encrypted volume against the plan and Fly inventory. Do not restart, uncordon, redeploy, edit files or sign in. Set `TARGET_VOLUME` to the exact replacement volume ID. Keep the original private settings directory on this workstation.
2. Verify the original off-device ciphertext and its independently recorded digest again with `nhub backup verify --backup "$ARCHIVE" --identity "$KEY" --sha256 "$TRUSTED_DIGEST"`. Preserve the key separately. If any source or target identifier is uncertain, stop here.
3. Once the coordinator approves abandoning this replacement, have the original personal GitHub owner delete only the replacement's dedicated GitHub App. Export only `action:integration.destroy` from that owner's security log as JSON. Save it with mode 0600, set `NHUB_GITHUB_SECURITY_LOG` to its absolute path and authenticate `gh` as that owner. The CLI checks the local registration, matching deletion event and GitHub's response for the registered slug.
4. Run the following command once. It permanently removes the verified replacement Machine and volume. It does not create a new backup.

```sh
nhub fly remove --app "$TARGET" --org "$ORG" --discard-recovery \
  --source-app "$SOURCE" --sha256 "$TRUSTED_DIGEST" \
  --backup "$ARCHIVE" --identity "$KEY" \
  --confirm "$TARGET" --confirm-volume "$TARGET_VOLUME" \
  --oauth-retired "https://$TARGET.fly.dev/auth/callback"
```

5. Confirm both IDs are gone in Fly inventory. The app, hostname, IPs and secrets remain reserved. Review remaining charges with the coordinator. Keep the source deployment and GitHub registration separate.

### If cleanup refuses or is interrupted

After a confirmed stop, a temporary failure verifying GitHub may be recoverable for 20 minutes. Check the [stopped discard retry procedure](GITHUB-RECOVERY.md#discard-retries) with the coordinator before proceeding. If it does not apply, preserve the target as described below.

Stop further changes. The coordinator should record the last completed operation, provider timestamps, ownership, routing, Machine state and volume attachments. Check for concurrent operators, later sign-ins and any unique writes. Preserve the original archive, local receipts and storage. Never manufacture a marker, delete staging by hand, substitute `--discard-empty` for a partial restore or force destruction.

An older attempt without receipts, an interrupted write, partial database rename, changed files, unverified restart, failed GitHub proof or uncertain deletion requires private review. If the Machine has gone, keep any detached volume. Have the coordinator and provider support establish custody and obtain independent recovery evidence for any potentially unique data before seeking separate authorization for manual cleanup. If a replacement has accepted writes, treat it as a live installation and plan ordinary backup and retirement after securing it. Track the remaining resources and charges until inventory confirms their disposition.
