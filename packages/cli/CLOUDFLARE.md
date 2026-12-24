# Cloudflare Workers

One Worker, private R2 bucket and Hyperdrive connection per Hub. A separate undeployed Vercel project holds each Neon connection.

The runtime targets the [Workers Free and Paid size limit](https://developers.cloudflare.com/workers/platform/limits/#worker-size) of 64 MiB across all uncompressed modules, including the bundled web assets. The build and CLI both check this limit before provisioning. The gzip total is diagnostic. A size check does not guarantee CPU capacity, service availability or free usage. Check R2 billing and Hyperdrive access with the account owner.

Use the [deployment quick start](DEPLOY.md) for a single installation. This optional rehearsal uses two disposable Hubs with private synthetic data on an Apple silicon Mac. Follow the steps in order. Keep account details and private records out of shared reports.

## 01 · Check access before provisioning

Before you spend or create anything, have the provider owner confirm the exact organization or team, account, cost limit, two disposable installations and who can approve cleanup. Ask the operator for the approved independent Artifact Hub address and key custody arrangement. Stop if any of those are missing. Leave shared resources and existing plan settings unchanged.

Use an Apple silicon Mac with Terminal, local Docker running, /usr/bin/python3, GitHub CLI (gh) and signed-in Codex Desktop and CLI. Open **Scheduled** in Codex Desktop and confirm you can create a local task on this Mac. Leave scheduling until step 6.

In Codex, check the native **Google Drive** connection can list, inspect, upload and download files. Check the independent **artifact-hub** MCP can search, get, download, publish_inline and update private items. Both connections must use the same work email. Either test Hub would be an unsafe place for its own recovery receipt. Ask the owner to resolve missing connections or permissions. Never grant broader access to get through a test.

> If any prerequisite is missing, mark the step blocked before creating resources. If you get stuck later, preserve the exact names, state and private backups. Stop on any failed check. Do not start another deployment to fix a failed one.

Export the optional backup tools from the cloud-enabled CLI. Choose a new, private directory outside cloud sync. Keep the same Terminal open and substitute the values for your account. Use your normal account for provider management.

```sh
umask 077
export TOOLS_HOME="$(mktemp -d "$HOME/Library/Application Support/nhub-tools.XXXXXXXX")"
export KIT="$TOOLS_HOME/tools"
nhub backup-tools --out "$KIT"
cd "$KIT"
export PATH="$KIT/bin:$PATH"
command -v nhub docker codex gh
nhub --version
docker info
codex login status
```

### Match the GitHub account

1. In the browser, sign in to your personal GitHub account. Under [Settings → Emails](https://github.com/settings/emails), find the verified **primary** address. An alias, Git commit address or your work login may differ. Use this exact account throughout both deployments.
2. Sign in to github.com with `gh auth login --hostname github.com` if needed. Check the active account privately. With multiple accounts, select the matching one with `gh auth switch --hostname github.com`. Check any existing token overrides without printing them.
3. Type the verified primary email at the hidden prompt. Leave this shell open. The doctor and both deployments will use this address. If doctor reports missing email access, ask the account owner before requesting `gh auth refresh -h github.com -s user:email`. Recheck with doctor after approval. Never paste tokens or email lists into a report.

```sh
gh api --hostname github.com user --jq .login
unset NHUB_ADMIN_EMAIL NHUB_GITHUB_CLIENT_ID NHUB_GITHUB_CLIENT_SECRET NHUB_GITHUB_APP_SLUG NHUB_GITHUB_SECURITY_LOG
printf 'Verified primary GitHub email (hidden): '
read -rs NHUB_ADMIN_EMAIL
printf '\n'
test -n "$NHUB_ADMIN_EMAIL" && export NHUB_ADMIN_EMAIL
```

### Check the provider and backup tools

Confirm the cost owner has enabled R2 and approved billing for the exact account. A successful browser login alone does not confirm bucket access. If Wrangler approval expires, sign in from Terminal again and recheck the original account before proceeding.

Use **Node 24** for setup and the scheduled runner. Get the exact Vercel team slug from the cost owner. Confirm Neon Marketplace is already installed, the free_v3 plan is available and two projects and two databases fit the approved limits. Usage charges may apply. Stop at any unexpected terms or plan upgrade. You also need signed-in Wrangler, Workers script management, R2 and Hyperdrive. Use an existing workers.dev account subdomain of 1–11 characters, lowercase letters and digits with interior hyphens allowed. Do not rename it. Use the part immediately before .workers.dev for SUB and the 32-character Cloudflare account ID for ACCOUNT. This preview caps files at 4 MiB and HTML or Markdown input at 256 KiB.

Use a native arm64 Node installation. If a tool was cached under Intel Node, verify its architecture and executable path before continuing. Use the same Vercel CLI 54.15.1 for this exercise. Workers uses the database integration only. Use signed-in Wrangler on PATH, signing in with `wrangler login` if necessary. Check `node --version` first. If local npm installs are approved and you need the pinned CLI, install it under your own account in a fresh directory. Skip installation if it is already available and set NHUB_VERCEL_CLI to that exact executable instead.

```sh
node --version
node -p "process.arch"
command -v node
npm install --prefix "$HOME/.local/share/nhub/vercel-54.15.1" --no-save --no-package-lock --ignore-scripts --no-audit --no-fund vercel@54.15.1
export NHUB_VERCEL_CLI="$HOME/.local/share/nhub/vercel-54.15.1/node_modules/.bin/vercel"
```

Use `"$NHUB_VERCEL_CLI" login` if needed. Keep the same executables and Node installation in place through cleanup. The runner saves their paths at enrollment.

```sh
node --version
wrangler --version
wrangler whoami
"$NHUB_VERCEL_CLI" --version
"$NHUB_VERCEL_CLI" whoami
"$NHUB_VERCEL_CLI" teams ls
```

Make a fresh private scratch directory outside the package. Note its path privately to avoid mixing runs. Keep provider commands and enrollment under your usual Mac account. Use the client function below only for Hub authentication and document commands. It gives each Hub a separate login while leaving your existing login alone.

```sh
export RUN="$(mktemp -d "$HOME/Library/Application Support/nhub-cloudflare.XXXXXXXX")"
test -d "$RUN" && printf '%s\n' "$RUN"
export SCOPE=REPLACE_WITH_VERCEL_TEAM_SLUG
export STATE="$RUN/state"
export ACCOUNT=REPLACE_WITH_CLOUDFLARE_ACCOUNT_ID
export SUB=REPLACE_WITH_WORKERS_SUBDOMAIN
nhub doctor --provider cloudflare --scope "$SCOPE" --account "$ACCOUNT" --subdomain "$SUB" --backup
```

Require a passing result for every automated check and complete each **review** item manually. Doctor creates no deployment or schedule. It cannot confirm cost authorization, prove an upload or guarantee a later deletion. Stop on any failure. Recheck the exact scope, credentials and capacity before retrying.

### Save your progress

Create a new empty folder in **My Drive** named exactly **NuDocs Hub recovery**. Require one owner, no other access. Keep the exact folder ID privately. Use a different folder for every run even if they have the same display name. Enter the shared Drive and independent Hub email at the prompt. The read-only checks list this exact folder and search the independent receipt service. The first verified upload establishes write access.

```sh
export FOLDER='REPLACE_WITH_PRIVATE_FOLDER_URL'
nhub_progress() { /usr/bin/python3 -B operator/checklist.py --run "$RUN" --provider cloudflare "$@"; }
nhub_progress --folder "$FOLDER"
```

After every automated check passes and the cost owner, account, permissions and key custody plan are confirmed, mark access. Run the second command whenever you return. Marks are your notes. The checklist also checks local evidence. It never approves spending or deletion. In a new terminal restore the original environment and function definitions, including the saved RUN path. Do not create another run directory or key.

```sh
nhub_progress --mark access
nhub_progress
```

### Returning to a trial

Skip this block in a new run. If you reopen Terminal, use the exact paths you saved. Stop if either directory is missing. Never repeat directory creation, key generation, registration or publication to reconstruct a session.

```sh
umask 077
export KIT='REPLACE_WITH_EXISTING_TOOLS_DIRECTORY'
export RUN='REPLACE_WITH_EXISTING_RUN_DIRECTORY'
test -d "$RUN" && test -x "$KIT/bin/nhub" && cd "$KIT"
export PATH="$KIT/bin:$PATH"
nhub_progress() { /usr/bin/python3 -B operator/checklist.py --run "$RUN" --provider cloudflare "$@"; }
nhub_test_client() {
  test -n "$RUN" && test -d "$RUN" || return 1
  case "$1" in source|restored) ;; *) return 1 ;; esac
  env -u HUB_TOKEN -u HUB_URL HOME="$RUN/$1" HUB_AUTO_UPDATE=0 "$KIT/bin/nhub" "${@:2}"
}
nhub_progress
```

Recover `SCOPE`, `STATE`, `NHUB_VERCEL_CLI`, `ACCOUNT` and `SUB` and any existing source, replacement, folder, client and backup paths from your private inventory. Re-enter the original verified primary email at the hidden prompt before deploying. If you have not provisioned yet and the checks are 12 hours old, repeat doctor and the folder check. For an existing deployment, inspect its saved state first.

## 02 · Preview and deploy the source

Define the client function once for this shell. Keep the normal account for every provider operation. Run one command per installation at a time. If a deployment or backup is locked, wait for the active operation and inspect the saved state. Never remove lock files. Local locks cannot exclude another operator, a provider dashboard or a separate backup runner.

```sh
nhub_test_client() {
  test -n "$RUN" && test -d "$RUN" || return 1
  case "$1" in source|restored) ;; *) return 1 ;; esac
  env -u HUB_TOKEN -u HUB_URL HOME="$RUN/$1" HUB_AUTO_UPDATE=0 "$KIT/bin/nhub" "${@:2}"
}
nhub deploy cloudflare --scope "$SCOPE" --account "$ACCOUNT" --state-dir "$STATE" --subdomain "$SUB" --plan
```

Recheck the approved provider account and charges. Record the pre-existing resource inventory privately. Preview names are examples. Stop if prompted for a different identity or an unexpected upgrade. No DNS edits should be necessary.

```sh
nhub deploy cloudflare --scope "$SCOPE" --account "$ACCOUNT" --state-dir "$STATE" --subdomain "$SUB"
```

Open the local setup link on this Mac. Check the hostname and the deadline on that page. The ten-minute registration window begins when you choose **Continue to GitHub**. On the personal account from step 1 choose **Create GitHub App**. GitHub will request read-only access to email addresses. No repository installation is needed. Save the settings link, full homepage and callback privately for cleanup. Keep the local registration receipts in `$STATE/github`. They bind each installation to its GitHub App. Wait for the deployment to finish.

If you stop **before Continue**, close the tab and wait for the command to end. Reuse the exact command and settings with `--resume --app NAME` and the original generated name. `--no-open` prints the local URL instead of launching a browser. **After Continue**, never repeat an uncertain registration. See [GitHub recovery](GITHUB-RECOVERY.md).

An interrupted browser handoff, a different owner or a missing receipt can leave a live callback. Keep the hostname reserved and ask the coordinator to inspect it before trying again. Never recreate a missing receipt or register a second app to work around a failed check.

If deployment stops, keep the same state directory. Inspect the saved stage with `nhub cloudflare status --app "$SOURCE" --scope "$SCOPE" --account "$ACCOUNT" --state-dir "$STATE"` after setting SOURCE below. Follow [registration recovery](GITHUB-RECOVERY.md) before adding `--resume --app "$SOURCE"` to the source command. For interrupted recovery use the replacement name and preserve the original restore arguments. Stop on any ambiguous provider response or failed receipt write. Never adopt an unrecorded version or project. Keep a registered GitHub App when resuming a recorded version. A setup failure before a version is recorded requires inspection.

## 03 · Confirm browser and CLI access

The browser, Codex and the Hub CLI have separate sessions. Use the isolated test client below even if a generic login suggestion appears in Terminal. Set SOURCE to the actual generated name beginning with nhub- and 24 hex digits, without the domain. Save both deployments' names, scopes, provider IDs and settings links separately from the feedback report.

```sh
export SOURCE=nhub-REPLACE_WITH_SOURCE_NAME
export SOURCE_URL="https://$SOURCE.$SUB.workers.dev"
printf '%s\n' "$SOURCE_URL/auth/login"
```

Open that URL and sign in with GitHub. Run login below, approve the **separate CLI tab** within five minutes, and wait for the terminal to finish. Confirm plain whoami names the correct origin. If approval stalls, close the stale tab, cancel the login and check whoami before retrying the same login. Use the same procedure for the replacement.

```sh
nhub_test_client source login --url "$SOURCE_URL"
nhub_test_client source whoami
nhub cloudflare status --app "$SOURCE" --scope "$SCOPE" --account "$ACCOUNT" --state-dir "$STATE" --check --require-owner
```

## 04 · Publish, comment and revise

From the backup tools directory, run the helper once. It uses your isolated source login to publish the first supplied file privately, attach a comment to v1, update to v2 and verify the downloads and history. Keep its local record for enrollment and recovery. You do not need to copy any IDs.

```sh
/usr/bin/python3 -B operator/fixture.py seed --home "$RUN/source" --origin "$SOURCE_URL" --record "$RUN/fixture.json"
```

Stop unless the helper succeeds. A failed seed may already have created an item. Preserve the record and inspect before retrying. Open the printed original URL and confirm **12 synthetic trials**, two distinct versions, the comment on v1, confidential classification and restricted access. In a separate signed-out browser window, the report must be unreadable. Never share it. Stop editing now.

## 05 · Enroll a private backup

Use a new key pair per track. The fly backup-key command is the shared key generator for all three providers. The scheduler gets only the public recipient. Store a protected copy of the private identity outside this Mac, separately from the encrypted archives, and confirm you can retrieve it. Never send the identity to Codex, Drive, the receipt Hub or Slack. Arrange a separate trusted device or approved private store for both final archive readbacks.

```sh
export KEY="$RUN/identity"
export PUBLIC="$RUN/recipient"
(set -C && nhub fly backup-key --out "$KEY" > "$PUBLIC")
```

In Finder press Command-Shift-G and enter your private run directory to locate the files. The identity decrypts backups. Only the public recipient belongs in the scheduler. Retrieve the protected copy independently and compare it with the original privately before marking custody. Never send a key to a chat or attach it to a task.

```sh
nhub_progress --mark custody
```

Use the same empty Drive folder you checked in step 1. If its owner or permissions changed, stop.

```sh
export RUNHOME="$RUN/backups/$SOURCE"
/usr/bin/python3 -B operator/enroll.py --provider cloudflare --vercel-cli "$NHUB_VERCEL_CLI" --scope "$SCOPE" --state-dir "$STATE" --app "$SOURCE" --base "$RUN/backups" --recipient-file "$PUBLIC" --folder "$FOLDER" --fixture-record "$RUN/fixture.json"
/usr/bin/python3 -B "$RUNHOME/runner.py" instructions
```

## 06 · Let the scheduler make the first archive

Enrollment checks your Terminal session. Each generated backup task starts by checking Docker and the installed CLI inside the scheduled context. If Docker is denied there, keep the task stopped and use the approved access process. A Terminal success or a locally run probe cannot prove scheduled access. To diagnose without uploading, use the following optional command to print instructions for a separate one-time scheduled probe. Remove the probe after it runs.

```sh
/usr/bin/python3 -B "$RUNHOME/runner.py" probe-instructions
```

Enrollment creates no schedule. In **Codex Desktop → Scheduled**, create a **one-time local task** on this Mac. Name it with this provider and the source suffix. Paste only the generated instructions as the task body. Keep the absolute runner path, normal Mac account and same native connectors. Set a time a few minutes ahead, check the time zone and save. Confirm a single future run appears. Leave Codex open and the Mac awake with Docker running.

If an approval appears, inspect the exact command, destination and requested permission. A human may approve only the intended operation within the agreed scope. Record every intervention and mark unattended execution incomplete if the task needed help. Never switch to unrestricted permissions, bypass an approval, broaden folder access or change the generated task to work around a connector failure.

- Do not manually run prepare, fresh, or the task. Record the due time and actual start from Scheduled. If the local one-time option is unavailable, mark this step blocked.
- Wait for completion. Confirm exactly one new owner-only encrypted .age file, and a restricted receipt on the independent Hub. Keep its link private.
- Compare the timestamps below with the scheduled run in UTC. Both export_started and download_verified must belong to this run. Record positive encrypted_bytes. A healthy check on an older file does not count.

```sh
/usr/bin/python3 -B "$RUNHOME/runner.py" status
/usr/bin/python3 -B "$RUNHOME/runner.py" check
```

Delete just this one-time task and confirm it cannot run again. If it failed, preserve any pending export and record the failure. Resolve the underlying issue before scheduling another attempt. Check for an existing upload before any retry. A manual backup cannot pass this step.

Only after completing the checks above, record your result.

```sh
nhub_progress --mark scheduled
```

## 07 · Restore a fresh download locally

Use the independent receipt to obtain the expected digest. A digest computed only from the download cannot establish that it is the intended backup. Keep the private archive, key and receipt until cleanup has been verified.

```sh
TRUSTED_DIGEST="$(/usr/bin/python3 -B operator/receipt.py --home "$RUNHOME")" && test "${#TRUSTED_DIGEST}" -eq 64
export ARCHIVE="$RUN/scheduled.age"
/usr/bin/python3 -B "$RUNHOME/runner.py" fetch "$ARCHIVE"
printf '%s  %s\n' "$TRUSTED_DIGEST" "$ARCHIVE" | shasum -a 256 -c -
nhub cloudflare verify --source-app "$SOURCE" --backup "$ARCHIVE" --identity "$KEY" --sha256 "$TRUSTED_DIGEST"
```

Require a successful Docker rehearsal, the expected data and the applicable access checks. If a count is not printed, verify it on the replacement. Any mismatch stops the test. Use a fresh path for each download.

Only after completing the checks above, record your result.

```sh
nhub_progress --mark local
```

## 08 · Recover on a separate hostname

Keep the source intact and stop every writer. Reconfirm approval and available capacity for a second installation. Use the same GitHub owner and verified primary email, identical provider scope and a **fresh private GitHub App**. Save both registration links. Keep the replacement signed out until recovery succeeds.

The CLI rehearses the archive and imports into an unpublished target before registration. Allow several minutes. Keep the same accounts, scope, state directory and primary email. Register the second GitHub App only for the new homepage and callback when prompted.

```sh
nhub deploy cloudflare --scope "$SCOPE" --account "$ACCOUNT" --state-dir "$STATE" --subdomain "$SUB" --source-app "$SOURCE" --backup "$ARCHIVE" --identity "$KEY" --sha256 "$TRUSTED_DIGEST" --no-open
```

After the restoration, GitHub registration and deployment checks all succeed, record the actual replacement name. Stop if the host has not changed.

```sh
export RESTORED=nhub-REPLACE_WITH_NEW_NAME
export RESTORED_URL="https://$RESTORED.$SUB.workers.dev"
test "$RESTORED" != "$SOURCE" && echo "Different hosts"
nhub cloudflare status --app "$RESTORED" --scope "$SCOPE" --account "$ACCOUNT" --state-dir "$STATE" --check
```

For a fresh restore, check both verification summaries for **Access reset verified** and the expected counts. Wait for the final **PostgreSQL, private bindings** readiness message and a successful command exit. A successful local rehearsal alone cannot establish hosted recovery. If a resumed run lacks earlier evidence, keep the target signed out until the coordinator verifies the original import. The replacement preserves the item history while invalidating old sessions, tokens and shared access. The original remains separate and needs its own revocation and cleanup. If a check fails, keep the original and all recovery materials, isolate the replacement and stop. Never overwrite an occupied target or grant access to reproduce the old settings.

## 09 · Prove the recovered report matches

Open the printed login URL. Sign in with the same GitHub owner, then approve the new CLI login in its separate browser tab as in step 3. Confirm whoami names the replacement. Never copy client credentials between hosts.

```sh
printf '%s\n' "$RESTORED_URL/auth/login"
nhub_test_client restored login --url "$RESTORED_URL"
nhub_test_client restored whoami
nhub cloudflare status --app "$RESTORED" --scope "$SCOPE" --account "$ACCOUNT" --state-dir "$STATE" --check --require-owner
/usr/bin/python3 -B operator/fixture.py verify --home "$RUN/restored" --origin "$RESTORED_URL" --record "$RUN/fixture.json"
```

Stop unless the helper confirms the original item and version IDs, exact v1 comment and both downloaded files. Open the recovered report on the new host. Confirm **12 synthetic trials**, confidential classification and restricted access. A separate signed-out browser must be unable to read it. Record any missing checks and keep both deployments unchanged.

Only after completing the checks above, record your result.

```sh
nhub_progress --mark recovered
```

## 10 · Stop writers and revoke both clients

Confirm the temporary schedule is gone and no backup is in progress. The runner has its own lock. Stop all edits and close editors. In the browser, visit **/settings/tokens** on each test Hub. Choose **Revoke** only for that Hub's trial CLI token. Refresh and check **Revoked**. Keep the owner eligible for the final backups. Keep both GitHub Apps for now.

```sh
nhub_test_client source whoami
nhub_test_client restored whoami
```

These are the two expected failures. Confirm both services are reachable and each client is refused as unauthorized, ideally with HTTP 401. Local logout or a network error is insufficient. Then remove the client sessions.

```sh
nhub_test_client source logout
nhub_test_client restored logout
```

## 11 · Protect each Hub before deletion

**Do steps 11 and 12 twice.** Finish the replacement first. Then return here and select the source. Each pass needs its own removal plan, fresh archive, verified download and correctly matched callback. Never use the scheduled source export to authorize replacement removal.

```sh
export TARGET="$RESTORED"
```

For the second pass only, run `export TARGET="$SOURCE"` instead. Confirm the printed origin, provider account, exact IDs and all attachments against your private inventory. Never proceed on a mismatch.

```sh
export TARGET_URL="https://$TARGET.$SUB.workers.dev"
printf '%s\n' "$TARGET_URL" "$TARGET_URL/auth/callback"
nhub cloudflare remove --app "$TARGET" --scope "$SCOPE" --account "$ACCOUNT" --state-dir "$STATE"
```

Record the exact Vercel project ID from this plan. The archive must be from this exact Hub within the last 24 hours. Use a new filename if repeating an export.

```sh
export FINAL="$RUN/$TARGET-final.age"
nhub cloudflare backup --app "$TARGET" --scope "$SCOPE" --account "$ACCOUNT" --state-dir "$STATE" --out "$FINAL" --recipient "$(cat "$PUBLIC")"
FINAL_DIGEST="$(shasum -a 256 "$FINAL" | cut -d ' ' -f 1)"
printf '%s\n' "$FINAL_DIGEST"
```

Keep this digest independently of the copied archive. Check it against any digest printed by the export.

Transfer only the new ciphertext to a separate trusted device or approved private store. Retrieve it to a **different** local file. Identify the trusted SHA-256 from the original final export and compare the returned file against it. Use the same private key. Never upload the directory. Check for both success messages below before running verification.

```sh
export COPY='REPLACE_WITH_NEW_ABSOLUTE_READBACK_PATH'
test "$COPY" != "$FINAL" && cmp "$FINAL" "$COPY" && echo "Off-device bytes match"
OFFSITE_DIGEST="$(shasum -a 256 "$COPY" | cut -d ' ' -f 1)"
test "$OFFSITE_DIGEST" = "$FINAL_DIGEST" && echo "Digest matches"
nhub cloudflare verify --source-app "$TARGET" --backup "$COPY" --identity "$KEY" --sha256 "$OFFSITE_DIGEST"
```

> Stop unless both matches and the final rehearsal succeeded. Confirm the exact target and keep all writers stopped. Preserve the archive and receipt if any step fails.

## 12 · Retire the callback and release resources

**Permanent action.** Confirm the approved target, verified final archive and exact registration with the cleanup owner. If the source and replacement are unclear or the owner has not approved deletion, stop.

1. Open [GitHub Developer settings](https://github.com/settings/apps) under the original personal account. Match the **full homepage and callback** to the printed target. Check for other dependencies. Choose **Advanced → Delete GitHub App** only for this one private test registration. Confirm it is gone. Uninstalling an app or rotating a secret leaves the registration in place.
2. Go to [Settings → Security log](https://github.com/settings/security-log) on the same account. Search for `action:integration.destroy` and confirm this deletion is present. Export the filtered results as JSON now, within the 90-day log window. Save to a private local location outside cloud sync, using a separate file per target. Never send this file to Codex or upload it.
3. Use its actual absolute path below. The CLI checks the deletion event against the registered client, original owner and creation time. It checks the active gh account and the app's current visibility. The callback string or an inaccessible app page alone cannot release the host.

```sh
export NHUB_GITHUB_SECURITY_LOG='REPLACE_WITH_ABSOLUTE_PATH_TO_FILTERED_JSON'
chmod 600 "$NHUB_GITHUB_SECURITY_LOG"
```

> Keep this private export and the original registration receipt for any retry. If GitHub omits the matching application_client_id, actor_id or created_at, or any check fails, keep the hostname reserved. Ask the coordinator for independent review. Never edit evidence or use manual deletion to bypass a failed check.

Use the project ID printed by this specific plan for the **undeployed Vercel database project**, never the Worker ID. Check it again for the second pass. Permanent deletion will follow.

```sh
export PROJECT=REPLACE_WITH_THIS_TARGET_PROJECT_ID
nhub cloudflare remove --app "$TARGET" --scope "$SCOPE" --account "$ACCOUNT" --state-dir "$STATE" --confirm "$TARGET" --confirm-project "$PROJECT" --writers-stopped --oauth-retired "$TARGET_URL/auth/callback" --backup "$COPY" --identity "$KEY" --sha256 "$OFFSITE_DIGEST"
```

Verify absence of the Worker, R2 bucket, Hyperdrive connection, Vercel database project and Marketplace Neon database in the provider dashboards. If only the route check is pending, rerun `nhub cloudflare remove --app "$TARGET" --scope "$SCOPE" --account "$ACCOUNT" --state-dir "$STATE" --check-routes`. Do not remove other resources or change the backup digest to force a retry.

After a successful pass, run `unset NHUB_GITHUB_SECURITY_LOG`. Repeat steps 11 and 12 with **TARGET="$SOURCE"**, a fresh readback and a new filtered export. Verify that both registrations and all test resources are gone. Never delete the shared renderer or unrelated builders, databases, integrations or credentials.

## 13 · Close the trial and report

Check the provider inventory and any remaining billable resources. A dead URL alone is insufficient. Confirm the scheduled task cannot run again. Verify the exact folder ID before trashing only the temporary uploads and empty folder. Remove the two off-device test copies and temporary local downloads under your retention rules. Preserve any required audit receipts.

After verifying both hosts, callback retirement, token refusal and schedule removal, record the result before removing local evidence.

```sh
nhub_progress --mark cleanup
```

After successful decommissioning, follow retention rules for the independent receipt, local registration files, filtered security logs and any download copies. Remove only this run's private runner, deployment files, fixture record, test login directories and disposable key copies. Close the test shell. Keep general provider logins, other profiles and unrelated configuration intact. If blocked, **retain recovery materials** and flag the resource type, owner and next action immediately.

Record any remaining costs or unverified cleanup steps privately. Remove the temporary tools folder after confirming the schedule and trial data are gone.

For interrupted operations, consult [registration recovery](GITHUB-RECOVERY.md). Backup details are in the [operator guide](operator/README.md). If safe resumption is uncertain, stop and get help. Reusing a partially provisioned name requires the documented resume checks.
