# Deploy NuDocs Hub with GitHub sign-in

**Preview availability.** This source branch requires the second generation of the managed renderer. Confirm the operator has enabled it before creating resources. A successful offline plan checks neither renderer availability nor access to provider accounts. Do not deploy using the release candidate until those checks pass.

Choose one provider. The CLI sets up a private Hub at a provider-assigned HTTPS address, so you do not need to configure DNS. You still need an account with permission to create billable resources and a personal GitHub account to approve a private GitHub App. This preview is designed for a single operator and synthetic content. Use the [self-hosting guide](https://github.com/nutrient-io/nudocs-hub/blob/v0.1.4/docs/SELF-HOSTING.md) if you need independent rendering infrastructure.

## Before you start

The managed renderer at `avelyn.app` supplies code that receives authorized report content in the browser. Use these commands only if you trust that service. Browser isolation does not make arbitrary interactive content safe. Do not put secrets, production or customer documents in a trial.

Check the cost limit and who will remove the resources. Storage can accrue costs while a deployment is idle. Set up a trusted backup location and a separate recovery-key custodian. Use an Apple silicon Mac for the full rehearsal. The cloud commands depend on private local state. Windows cannot establish these permissions. Use the same Mac account throughout. Keep access to your private CLI configuration even if the installation fails.

Sign in to GitHub CLI with access to your verified primary email. In your browser, confirm that the same personal GitHub account is active. Keep the browser, CLI and provider account on the same Mac. Never install the GitHub App on a repository for this flow.

## Pick one provider

Run the read-only checks for the selected provider, preview the resources, then run that provider’s deploy command. Replace the quoted placeholders. The deployment asks you for your verified primary GitHub email and confirmation before it provisions resources. A preview name is only an example.

### Fly.io

Use an authenticated Fly CLI with remote builds and SSH access. Each Hub uses one Machine and one encrypted volume. This development branch pins the OSS 0.1.5-beta.1 image and applies the checked Hub source changes described in [Fly operations](FLY.md). This is independent of the local Docker evaluation stack.

```sh
ORG='your-approved-organization'
nhub doctor --provider fly --org "$ORG"
nhub deploy fly --org "$ORG" --plan
nhub deploy fly --org "$ORG"
```

### Vercel

Use native Node 24 and signed-in Vercel CLI 54.15.1. The team needs the Neon Marketplace integration and an available free_v3 plan. The project uses private Blob storage. Stop on a plan change or unexpected terms.

```sh
SCOPE='your-approved-team'
nhub doctor --provider vercel --scope "$SCOPE"
nhub deploy vercel --scope "$SCOPE" --plan
nhub deploy vercel --scope "$SCOPE"
```

### Cloudflare Workers

Use the Vercel and Neon prerequisites above, plus authenticated Wrangler with Workers, private R2 and Hyperdrive access. Verify R2 billing separately. The database uses a dedicated Vercel project that does not serve the Hub. Use an existing workers.dev subdomain of 1–11 characters. Never rename a shared subdomain for a trial.

```sh
ACCOUNT='your-cloudflare-account-id'
SUB='your-slug'
SCOPE='your-approved-team'
nhub doctor --provider cloudflare --scope "$SCOPE" --account "$ACCOUNT" --subdomain "$SUB"
nhub deploy cloudflare --scope "$SCOPE" --account "$ACCOUNT" --subdomain "$SUB" --plan
nhub deploy cloudflare --scope "$SCOPE" --account "$ACCOUNT" --subdomain "$SUB"
```

## Register and sign in

1. On the local setup page, check the exact new hostname. Until you choose **Continue to GitHub**, you can stop the command and resume with the original settings and `--resume --app NAME`. Wait for the prior command to exit. Use `--no-open` to print links without launching the browser.
2. Choose **Continue to GitHub**, then **Create GitHub App** within ten minutes. The app requests read-only email access. Keep the settings link for cleanup. After clicking Continue, follow [registration recovery](GITHUB-RECOVERY.md) if the callback is uncertain. A missing or private app lookup cannot prove deletion.
3. Wait for deployment to succeed. For a fresh source, sign in on the new Hub. For a replacement, leave it signed out until recovery and access verification finish.
4. To use the CLI as a client, run `nhub login --url` followed by the exact printed HTTPS origin and approve the separate tab. This replaces the current client login. Use the isolated client instructions in the rehearsal guide if you already have a login. Verify the origin with `nhub whoami`.

## Prove recovery and remove the installation

Keep a copy of the installing CLI. The managed Fly runtime supports in-place operations only for the same base revision. Use a separate replacement with a verified backup for other revisions, Vercel and Workers. Check that the source archive format and database ledger are supported before provisioning. Keep the original intact if the checks fail.

Follow the complete [Fly.io](FLY-TRIAL.md), [Vercel](VERCEL.md) or [Workers](CLOUDFLARE.md) rehearsal. Start at step 1 for a new trial. For an existing deployment, keep your original state, skip creation and inspect status before proceeding. A replacement incurs separate costs. The optional [Mac backup tools](operator/README.md) need a local Docker daemon, Codex, a private Drive destination and a separate receipt service. Manual encrypted exports do not depend on Codex. Enrollment does not start a schedule.

Stop writers and revoke test clients before creating fresh final backups. Verify an independent download and restore for each host. Retire its exact GitHub App and preserve filtered deletion evidence **before** releasing any provider name. An incomplete removal can leave billable storage. Check the provider account after removal. Keep the original receipts, archive and recovery key until the inventory matches.

## Build the standalone CLI from source

**Release checks.** Validate the current stable image and deployment overlays before tagging. Preserve the original renderer hosts for existing installations. The public static comment helper has a different script hash from the original renderer. This generation uses distinct host prefixes and a new frame manifest. Test matched and mixed versions with the actual renderer before distribution. Confirm both current and previous versions still initialize comments in their own static frames, and that mixed versions fail closed.

Use the Go version in `go.mod`, Node 24, npm, the repository’s pinned pnpm via Corepack, Bash, tar and Python 3. Run from the repository root.

```sh
cd packages/cli
bash build-cloud-assets.sh
go build -trimpath -tags cloudassets -o nhub .
./nhub --help
```

The release build performs this assembly automatically. A plain Go build omits the embedded Vercel, Workers and backup tools. Rebuild the assets after changing the runtime, dependencies or operator scripts. The CLI reads embedded helpers, never executable code placed beside the installed binary.
