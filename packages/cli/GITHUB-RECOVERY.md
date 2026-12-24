# Interrupted GitHub registration

The coordinator is the person authorized by your organization to operate the installation and account for provider charges. For ambiguous registration or billing history, use the provider's private support channel. Never post a security log, callback URL, provider receipt or credential in a public issue.

**Keep the hostname reserved.** A private GitHub App can still point at it even when deployment failed. Keep the source online and unchanged during a replacement rehearsal. Pause the affected test, stop other operators and record any billable resources with the cost owner immediately.

## Discard retries

After a failed Fly `--discard-empty` or `--discard-recovery`, check the original Mac profile, app, Machine, volume, callback and provider history with the coordinator. Storage can remain billable. If the CLI confirmed a clean stop, it records a private receipt valid for 20 minutes. It creates no backup. For a failed recovery keep the original verified archive and key available.

Only if you have established continuous custody, no restart, no mounts or writes since the stop, and no pending operations, repeat **the exact original discard command** with both `--resume-discard --unchanged-since-stop` added. This requires the original callback deletion proof and exact stopped instance or confirmed detachment of its recorded volume. It never repeats an issued destroy request. Missing evidence, incomplete stop, changed inventory, an uncertain request or an expired window requires manual inspection. Keep the hostname reserved. This procedure does not apply to ordinary retirement or setup discard.

## Vercel and Workers project reservation

The CLI saves a local registration intent before creating the project. If it stops after saving the provider project ID and before completing the binding, use the original deployment command with `--resume --app NAME` from the same profile and account. Missing evidence or an unconfirmed creation requires investigation. Never use a project name as proof of ownership.

## Before choosing Continue to GitHub

Opening the readiness page leaves the registration receipt unchanged. Use the deadline shown on that page. If you stop before choosing Continue, close the tab, end the command and resume the same target. The ten-minute registration window starts only on Continue. From that point a lost response can leave a real GitHub App. Keep the name reserved if status is pending. The [private Fly resume procedure](FLY.md#resume-a-staged-private-github-app) is only for a successfully registered, staged app.

## Decide whether a retry is safe

| What the CLI reports                                                                    | What to do                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Setup needs a fresh consent window                                                      | No new registration started. Fly, Vercel and Workers require at least 12 minutes available for a ten-minute consent. Check the saved target, then repeat the original deployment command with `--resume --app` and its exact name. |
| Setup stopped before serving the form                                                   | The listener closed before the manifest was handed off. The prior receipt remains unchanged. Check the same target and resume as above. Fly checks the original setup receipt and matching provider inventory before it resumes.   |
| Pending, missing or inconsistent registration, unexpected owner, or a failed checkpoint | Stop. Use the incident procedure below. A closed tab, a timeout or a failed command does not establish that no app was created.                                                                                                    |
| Registration succeeded but activation failed                                            | Inspect the exact provider stage and GitHub App first. Keep the app for a recorded deployment or Worker version. Use the provider runbook to check whether ordinary resume or a confirmed registration retry applies.              |

Keep the original account, installation name, state directory, organization or team and all original recovery arguments. Never use a second deployment to bypass a lock. Never edit, fabricate or delete a receipt to force progress. Do not use `--retry-github` for a pending handoff.

### Fly setup checkpoints

Keep the provider setup receipt under the original account’s private deployments directory along with the GitHub receipt. When consent succeeds, Fly gets a fresh bounded build window. Use [the Fly resume procedure](FLY.md#interrupted-deployment) only for a proven, never-launched resource set. Keep any failed recovery target isolated and use [the failed recovery guide](RECOVERY.md#discard-a-failed-fly-recovery) instead of resuming setup.

## When an installation stops

Keep one operator responsible for the exact installation and record its cost limit. Do not sign in to any new Hub until the deploy command finishes. Keep a recovery target signed out through restore. Preserve all receipts if you lose connectivity.

- **Fly build failure** · A build attempt can incur charges even if no Machine appears. Check the exact app, Machine, volume, IPs and deployment history by ID. Wait for pending changes to finish. Use the original resume procedure only with matching evidence. An unhealthy Machine or uncertain mount history needs coordinator review. Never infer unused storage from an empty list. If removal stops after detaching a volume, preserve the independent archive and consult the [20-minute resume procedure](FLY.md#retire-and-remove) immediately. Record the Fly CLI version and inventory format privately.
- **Vercel or Workers readiness failure** · If anyone signed in early, preserve the live project and its storage. Resolve readiness on that same installation using the provider guide. Once ready, follow the full backup and retirement flow. Do not use an empty discard on a signed-in installation.
- **Interrupted sample publication** · A partial fixture record is intentional. Do not publish again. Use the isolated client to examine the private library, compare item and version IDs, file hashes and comment location against the original evidence, and record the last confirmed step. If a write is uncertain, retain the record and contact the coordinator. Do not fabricate a completed record, schedule a partial sample or repeat a comment.

## Coordinator incident procedure

1. **Freeze changes.** Close the setup tab and stop any scheduled writes. Verify no command is still running. Record the UTC attempt window, exact homepage, callback, expected owner and provider IDs privately. Preserve both the provider receipt and the local `github` directory. Vercel and Workers use the original state directory. Fly uses `$HOME/Library/Application Support/artifact-hub/github` on macOS. Keep keys, private exports and restored data out of support messages.
2. **Reconstruct the handoff with the account owner.** Inspect [GitHub Developer settings](https://github.com/settings/apps) under every account that may have been used. Match the entire homepage and callback, including the generated hostname. Check the app ID, client ID and owner against any surviving registration evidence. A similar display name or missing slug is insufficient. Check for other dependencies before any deletion.
3. **Match creation and deletion.** In the owner's [security log](https://github.com/settings/security-log), search for `action:integration.create` over the attempt window. Reconcile each candidate with its exact app, owner, client ID and timestamp. Check for changes, renames and transfers. Only with explicit approval for the exact disposable app, have its owner delete it in Developer settings. Find the corresponding `action:integration.destroy` for the same client after creation. Removing an installation or credential leaves the app in place. Export filtered events separately as JSON within the 90-day window. Store each locally with owner-only permissions. Never send the exports to a chat or place them in the backup folder.
4. **Document the decision.** The coordinator and owner must account for every possible registration. Missing fields, an unmatched creation, an unknown account, missing history or any ambiguity keeps the incident open. Preserve the hostname, report continuing costs and escalate to the account administrator or GitHub support for independent verification. A search with no results cannot authorize release.
5. **Recover only from verified state.** For a saved, matching `registered` receipt, follow the applicable provider guide and use the filtered deletion export when required. For a missing or damaged receipt, use only a verified, unmodified copy from this exact installation and stage. Never roll back to a pre-consent copy after a form was served. A `pending` receipt has no automatic clearance path. Even a reconciled history does not convert it to `registered`. Keep the name reserved and escalate to the pilot maintainer for a reviewed recovery procedure. Do not delete a provider project, storage or hostname manually to bypass the gate.

Check [Fly operations](FLY.md), [Vercel](VERCEL.md) or [Workers](CLOUDFLARE.md) for provider-specific recovery and data protection requirements. Preserve the independently verified archive and key until cleanup is confirmed.
