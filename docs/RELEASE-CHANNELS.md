# Release channels

The [application workflow](../.github/workflows/release-channels.yml) builds and publishes `ghcr.io/nutrient-io/nudocs-hub-oss` in this repository. The [CLI workflow](../.github/workflows/cli-publish.yml) has its own controls and no package write permission. Both use owner dispatch from public `main` and default to disabled. The legacy files preserve workflow IDs. Older tags can still run earlier publishers until those IDs are disabled.

These examples assume a future application patch after 0.1.4. Check the live release inventory and all signed tags before choosing the next version.

| Channel | Example signed tag | Mutable reference | Required switches |
| --- | --- | --- | --- |
| Application beta | `v0.1.5-beta.1` | `beta` | `ENABLE_OSS_CHANNELS` |
| Application stable | `v0.1.5` | `latest` | `ENABLE_OSS_CHANNELS` and `ENABLE_OSS_STABLE` |
| Standalone CLI | `cli-v0.1.1` | Optional CLI bucket manifest | `ENABLE_CLI_RELEASES` |

Pin exact versions or index digests for self-hosted deployments. Only the latest stable version line is supported.

## Job permissions

| Job | Contents | Actions | Packages | Environment |
|---|---|---|---|---|
| Application preparation | Read | Read | None | None |
| Application publication or alias repair | Write | Read | Write | `release` |
| CLI preparation | Read | Read | None | None |
| CLI publication | Write | Read | None | `release-cli` |

Each job gets its own [GitHub Actions token](https://docs.github.com/en/actions/concepts/security/github_token). The application publisher uses `github.token` as `GH_TOKEN` for the GitHub CLI and passes it to Skopeo login on standard input with the dispatching actor as username. A private temporary directory holds the login for one destination copy. Registry reads use anonymous access. Never put a token in an artifact, a command argument, a build input or a summary. No separate registry user or long-lived registry secret is needed. These job tokens do not sign release tags.

The package grants access to the repository. It cannot distinguish an approved job from another workflow asking for the same access. An environment review protects only a job that uses that environment. Review all workflows, writable refs, forks, integrations and historical runs before commissioning. Use pinned actions and clean hosted runners. Never execute untrusted code from a pull request with a privileged token. See [GitHub's runner security guidance](https://docs.github.com/en/actions/concepts/security/compromised-runners).

## Commissioning checklist

Each operation requires administrator authorization. Stop on missing evidence, an unexpected identity or a mismatch. Check the settings before the first dispatch and after changes.

1. Freeze all application and CLI tagging. Finish or cancel previous runs. Preserve the stable version, release assets and both alias digests. Record signing-key and incident-response ownership. Leave all four publication and repair switches unset.
2. Designate two release owners. Require a PR, resolved threads and all eight CI checks on `main`, with no bypass. The individual owners may each merge their own PRs with zero required reviews. Keep required code-owner review and approval of the latest push off. Configure a separate branch ruleset with only **Restrict updates** on `main`. Give only those two individual GitHub accounts a **For pull requests only** exception to that rule. Never add the exception to the PR or CI rules. Keep force pushes and deletions blocked. Use the [ownership file](CODEOWNERS.example) to route review requests to a visible team with write permission. Set `RELEASE_OWNER_TEAM` to its exact team reference including the leading @. Membership alone does not grant merge authority. Restrict updates on non-main branches separately to the same two accounts. Contributors can submit and update PRs from forks.
3. Restrict creation, update and deletion of all non-main branches and all tags to the two individual owners. Use one active ruleset for all branches except `refs/heads/main` and one for all tags, both with `~ALL` and only the two named user exceptions. Keep a separate active tag ruleset for `refs/tags/v*` and `refs/tags/cli-v*` that prevents updates and deletions with no exceptions, even for owners. Review all existing refs and keep the exclusive main PR and check rules above.
4. Disable legacy IDs **455309277** (application), **457041010** (recovery) and **455309276** (CLI). Check with `gh api repos/nutrient-io/nudocs-hub/actions/workflows`. Every ID must remain `disabled_manually`, even after integration. Remove the legacy `PUBLISH_GHCR` variable. Confirm there is no active, pending or queued historical run. Never rerun one. Inert files in main alone cannot protect historical tags.
5. Verify that the [OSS package](https://github.com/orgs/nutrient-io/packages/container/nudocs-hub-oss/settings) is public, repository inheritance is off, and this repository alone has explicit **Write** under Manage Actions access. Do not grant Admin or change historical packages. Verify separately that the repository token cannot write any other existing package, including the private predecessor. The GitHub API may not expose all grants. Resolve unexpected access before activation. Keep the repository default token permissions read-only. Require approval of all external fork workflow runs and keep write tokens and secrets out of fork PR jobs.
6. Keep [protected environments](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) named `release` and `release-cli`. Select only the two individual owners as required reviewers. Leave **Prevent self-review** off so either owner can dispatch and explicitly approve a release. Disallow administrator bypass. Limit deployment to the single custom branch rule `main` with no tag rule. Do not configure registry secrets. Leave `CLI_RELEASE_BUCKET` and its optional object-store credentials unset unless separately approved. Verify reviewer and branch settings and the administrator bypass flag independently if the API omits it.
7. Set `RELEASE_OWNER_IDS` to a comma-separated list of numeric GitHub IDs matching the reviewers. Set `RELEASE_SIGNING_KEYS` to the approved public SSH signing keys, one `ssh-ed25519` key and payload per line, without comments. Keep a separately reviewed mapping from public fingerprints to maintainers. Confirm the signing keys are registered with GitHub. Never store private signing keys in the workflow.
8. Integrate the workflows via a reviewed PR with publication off. Confirm required checks and legacy states again. If a historical ID disappears, is deleted or becomes active, stop and investigate. Validate workflow parsing and approval API access on GitHub before activation. Enable each channel separately by setting its required switch to `true` after explicit approval. Use beta before stable. A change of variables does not recall a queued job.

## Check for settings changes

Before tagging, dispatching or changing settings, verify the baseline from a clean checkout at the checked `main` tip. Supply the separately approved `RELEASE_OWNER_TEAM`, `RELEASE_OWNER_IDS` and `RELEASE_SIGNING_KEYS` (public keys only). Run `python3 -B scripts/release_channels.py audit` using the GitHub CLI as a ruleset administrator. This read-only command compares the variables, checks retirement of all three legacy workflows, and validates both environments, CODEOWNERS, main branch protections, all non-main branch and tag restrictions, the two named owner exceptions and immutable release tags. Missing or redacted exception lists fail the operator audit. The workflow checks the rules and uses the lists when visible. Do not grant it ruleset administration to reveal hidden lists.

Merging a PR does not approve a publication. Either of the two designated owners may dispatch and then approve the same protected deployment. Check the exact revision, signer and artifact digest in the preparation summary before approving. A dispatch alone cannot publish.

Keep administrator access narrowly assigned. Independently compare the approved administrator and team membership lists, ruleset bypass actors, environment bypass flags, publication switches, secret scopes and registry permissions. The script cannot verify all of these. A repository administrator can change the publisher and its settings. Keep the approval record outside the repository. Have the organization audit-log owner route unexpected changes to these settings or signing keys to the release owners through the approved private alert process. Until monitoring is verified, review the audit log manually before each operation. On drift, stop publication, preserve evidence, reconcile changes with a second administrator and rerun the checks. No notification is sent by the audit command.

## CLI before the application beta

Use only the protected `cli-publish.yml` route for CLI 0.1.1. Bring the CLI changes into a reviewed tree that already includes the protected workflows. Complete commissioning and confirm every legacy ID is disabled before creating **any** tag. Complete the CLI release and verify its assets before tagging the application beta. If the CLI slips, defer its changes until after stable or start a new application beta after they land. Never push `cli-v0.1.1` against a CLI-only checkout with the old tag publisher. The CLI workflow runs on owner dispatch from `main` and uses a separate `release-cli` approval.

## Every release

1. Review the change and its rollback plan. Include one nonempty, calendar-dated `## [X.Y.Z] - YYYY-MM-DD` or `## [X.Y.Z-beta.N] - YYYY-MM-DD` section in [CHANGELOG.md](../CHANGELOG.md) for an application cut. Before the beta, set the Hub image defaults in both `docker-compose.local.yml` and `docker-compose.selfhost.yml` to the **target stable version**. Keep public installation instructions linked to the last verified stable tag until the new stable artifacts are verified.
2. Freeze main for the cut. Check all eight CI jobs on the push to this exact main tip, the three CodeQL analyses and Sandbox controls. If the sandbox filter skipped the tip, dispatch controls manually on main. Review the isolation evidence and open code scanning alerts separately. Cancelled or skipped jobs cannot count as success.
3. An authorized maintainer signs an annotated SSH tag pointing at the reviewed main tip. Verify both locally and on GitHub. Confirm no legacy publisher runs after tagging. If one starts, stop it and investigate before proceeding. Tags are immutable.
4. An owner dispatches the appropriate workflow on main with the signed tag. Fresh builds need no recovery inputs. Preparation is read-only and does not receive publication secrets. The approval summary includes the revision, key fingerprint and digest. The handoff is bound to the Actions artifact ID and retained for seven days. Public repository readers may download it. Never send confidential inputs through a public workflow.
5. The approving release owner must verify the source, fingerprint against the signing roster, asset identity, notes and requested scope. Approve the exact deployment only. Rejected, stale or expired preparations require a fresh dispatch. The protected job rechecks the source, owners, policy and artifact. [Publication concurrency](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency) queues publication jobs by channel family. A newer main commit may invalidate an older dispatch.
6. Application publication attaches the verified OCI tar and SHA-256 to a draft, checks the versioned public image, runs a non-root application and preview probe on both architectures, publishes the release, then updates and anonymously verifies the appropriate alias. The index digest identifies the image. The tar checksum identifies the transport. The CLI prepares six binaries, their six compatibility copies and four notice/checksum files. Its approved inventory digest covers all sixteen files. It rechecks assets at upload, at release and before optional bucket publication. Neither betas nor CLI releases may move the stable GitHub release.
7. Independently verify public assets, checksums, fresh installation and an upgrade with retained data. Exercise rollback from the previous digest with its original configuration and storage. Update public installation references only after verification. Never republish a bad version. Correct it with a new version.

## Beta before stable

Keep the stable switch off for the first beta. Verify the beta alias and matching immutable version anonymously, test both platforms and confirm the old stable image and GitHub latest release are unchanged. Retain the successful publication run ID.

For example, the pre-beta PR for `v0.1.5-beta.1` sets both Compose defaults to `ghcr.io/nutrient-io/nudocs-hub-oss:0.1.5`. That image will only exist after stable publication. Update the matching comment in `.env.selfhost.example` at the same time. For a beta trial use the signed checkout with an explicit image override. The local Compose file declares a fixed project name, so even a different checkout can reuse your stable database. Startup applies migrations automatically.

Run this example with an unused port. A random project name gives the trial separate storage. Record the project name so you can stop it later.

```sh
trial="nhub-beta-$(python3 -c 'import secrets; print(secrets.token_hex(8))')" &&
  printf 'Trial project %s\n' "$trial" &&
  LOCAL_HUB_PORT=8181 NUDOCS_HUB_IMAGE=ghcr.io/nutrient-io/nudocs-hub-oss:0.1.5-beta.1 \
  DWS_API_KEY='' DWS_RENDITIONS=0 docker compose --env-file /dev/null \
  -p "$trial" -f docker-compose.local.yml up -d --wait
```

Visit `http://hub.localhost:8181` and check a sample review. Stop only this project from the same shell. For an upgrade rehearsal, use a disposable copy of both data volumes.

```sh
docker compose --env-file /dev/null -p "${trial:?Set trial to the recorded project name}" \
  -f docker-compose.local.yml stop
```

Pause merges to `main` from the beta tag through stable alias verification, except for the stable preparation PR below. Continue development on branches. Observe the beta for at least 48 hours. The clock starts at the later of the beta release's `published_at` and the successful beta workflow run's `updated_at`. This conservative timestamp can delay eligibility if GitHub updates the run after it finishes.

After observation, allow one reviewed stable preparation PR limited to the existing regular files `CHANGELOG.md`, `README.md` and `docs/SELF-HOSTING.md`. Update public installation links in a separate PR after stable verification. The publisher checks the first-parent history and the final difference. A CLI, CI, Compose, dependency or runtime change invalidates this beta even if later reverted. A newer beta also supersedes the recorded run. Restart with a fresh numbered beta at the checked tip and a new observation period.

### Urgent fix during observation

1. Prioritize containment. Suspend the candidate, reject pending approvals and stop active publication runs. Disable the affected publishing workflows while investigating. Preserve the last verified stable digest and evidence. Follow [SECURITY.md](../SECURITY.md) privately for sensitive issues.
2. Have the incident owner and release owner agree on mitigation. Only recommend a prior digest if it is unaffected and compatible. Treat any alias change or rollback as a separate approval. Do not expose confidential patches through a public build.
3. Abandon the affected beta as evidence for stable. When cleared for public integration, merge the fix through the normal PR checks, verify CI, CodeQL and Sandbox controls on the new tip, and repeat commissioning checks. With approval, sign a new numbered beta and publish through the protected workflow. Observe it for a fresh 48 hours before stable. A repair run, old tag or emergency switch cannot shorten the wait.
4. If containment cannot cover the wait, escalate immediately for a separately reviewed incident response. This workflow provides no expedited stable path. Do not weaken its checks or reactivate a prior publisher.

An alias-only **Repair** run cannot qualify a failed beta publication for stable, even after the alias is correct. If main is still at the signed beta tip, complete a fresh normal **Application** dispatch for that same version with the original verified digest. If main advanced, prepare a new numbered beta on the new tip. Start a fresh 48-hour observation window from the successful normal publication and use its run ID. Do not reuse the failed or repair run ID.

A stable dispatch requires separate authorization, its own signed tag and `beta_run_id` for the matching successful beta. The policy checks the exact run, explicit owner approval, completed publish job, signed source, ancestry, prerelease, age, assets, release digest, immutable version and current beta alias. A newer beta tag supersedes the earlier beta even before its image reaches the registry.

Both preparation and publication download the beta archive and checksum, verify them against GitHub's asset digests and the signed beta revision, then compare the archive index with the two registry references and release notes. Within each job, repeated checks reuse the verified index only while the tag, source revision, asset IDs and hashes still match. Stable rebuilds with final version metadata. Compare and test the new bytes independently. Do not relabel the beta image as stable.

## Interruption and recovery

- Re-dispatch from a frozen main with a fresh approval. Do not use **Re-run jobs**. To restore an uploaded archive, pass its original index digest as `resume_digest`. The publisher downloads the original bytes, verifies them and fills missing assets only. A changed draft, checksum, immutable tag or release body stops publication. If the initial handoff expires before a draft exists, repeat preparation and approve the new digest.
- If main advanced during an incomplete draft, stop. Preserve the draft and seek an explicit fix-forward plan. Never retag. If only the alias is missing after publication, a separately approved repair can use an ancestor of current main.
- For alias repair, freeze writers, verify current main and the original tag checks, verify the published release and immutable digest, and inspect any newer versions. Enable `ENABLE_OSS_REPAIR` alongside the normal switches only for this recovery. Dispatch from current main with the original tag, the released index as `resume_digest`, the current alias digest as `repair_alias_from` and the original beta run ID for a stable repair. Only the first beta can use `absent` when the alias does not exist. Recheck the proposed old and new digest independently before approval. The job may only move the alias after checking the signed source, verified archive, public manifests, previous lower version and unchanged release. It cannot build or republish. External registry writes cannot be made atomic with the preflight, so keep all other writers frozen. Disable repair and independently check the alias afterward.
- During an incident, disable publication workflows and stop active runs. Reject pending approvals. Preserve the last verified stable digest. Do not reactivate historical publishers, remove package versions or delete release archives without a separately reviewed recovery plan.

## Offline checks

Run `python3 -B scripts/test_release_channels.py`, `python3 -B scripts/test_channel_compose.py` and `(cd packages/cli && go test ./... && go vet ./...)`. The Compose checks and both application release jobs need Docker Compose v2 with `config --no-interpolate --format json` support. The Compose tests create no resources.

The old archive retry script and fixture are retained for historical investigation only. Their behavior does not establish channel readiness. Offline tests cannot establish hosted permissions, approvals, execution timing, artifact transport or live publication behavior.
