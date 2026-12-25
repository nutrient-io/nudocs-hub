<h1>
  <picture>
    <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset=".github/assets/header-compact-dark.png">
    <source media="(max-width: 600px)" srcset=".github/assets/header-compact-light.png">
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/header-dark.png">
    <img src=".github/assets/header-light.png" alt="NuDocs Hub by Nutrient. Give your AI artifacts a home." width="100%">
  </picture>
</h1>

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-062f30.svg)](LICENSE) [![CI](https://github.com/nutrient-io/nudocs-hub/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/nutrient-io/nudocs-hub/actions/workflows/ci.yml) [![Latest release](https://img.shields.io/github/v/release/nutrient-io/nudocs-hub?color=062f30)](https://github.com/nutrient-io/nudocs-hub/releases/latest)

**NuDocs Hub** by [Nutrient](https://www.nutrient.io/) is an open-source, self-hosted workspace for reviewing interactive HTML with your team and your AI agents.

Publish a draft and invite a teammate to pin a comment in the browser. Ask another agent to make the change. Your teammate can open the same link and resolve the comment. When the draft is ready, they can approve that specific version.

**[Run locally](#quick-start)** · [Live demo](https://hub.nudocs.ai/#review) · [Install the CLI](#install-the-cli) · [First review](#try-a-review) · [Self-host for a team](docs/SELF-HOSTING.md) · [Contribute](CONTRIBUTING.md)

<a href="https://hub.nudocs.ai/#review">
  <picture>
    <source media="(prefers-reduced-motion: reduce), (max-width: 1024px)" srcset=".github/assets/review-line-still.png">
    <img src=".github/assets/review-line.gif" alt="The Review Line. Leo asks for a Pricing link in a draft by Claude Code. Codex updates the menu at the same URL. Leo resolves his comment. Open the live demo." width="100%">
  </picture>
</a>

Open a read-only guest demo without signing in — [HTML report snapshot](https://hub.nudocs.ai/html/) · [multi-page PDF](https://hub.nudocs.ai/pdf/) · [Word proposal](https://hub.nudocs.ai/docx/).

The Word demo shows a PDF preview generated with [Nutrient Document Web Services (DWS)](https://www.nutrient.io/api/?utm_source=nudocs_hub&utm_medium=readme&utm_campaign=oss_launch&utm_content=readme_word). DWS is optional. The HTML review loop and built-in read-only PDF preview work without a Nutrient account.

## Quick start

With Docker running and Compose v2 installed, [CLI 0.1.3](https://github.com/nutrient-io/nudocs-hub/releases/tag/cli-v0.1.3) starts **Hub 0.1.5** and PostgreSQL on your computer. Already have a team Hub? Install the CLI and [sign in](#sign-in) to your team's URL.

### Install the CLI

**Already using `nhub up`?** Projects created with CLI 0.1.2 keep the same Hub and data. Install 0.1.3 and run `nhub up` without `--upgrade`. For CLI 0.1.1 projects, [stop Hub and back up your data first](packages/cli/README.md#local-troubleshooting-and-upgrades).

On macOS or Linux, the installer checks the binary against the release checksums and installs both `nudocs-hub` and its short alias `nhub`. For Windows or a manual install, see [binaries and checksums](packages/cli/README.md#manual-download).

```sh
curl -q --proto '=https' --proto-redir '=https' -fsSL https://raw.githubusercontent.com/nutrient-io/nudocs-hub/cli-v0.1.3/packages/cli/install.sh | NUDOCS_HUB_VERSION=0.1.3 sh
export PATH="$HOME/.local/bin:$PATH"
nhub --version
```

### Start Hub locally

For a new local project, check that the version above is `hub 0.1.3`, then run these commands.

```sh
nhub doctor
nhub up
```

Open the URL printed by `nhub up` and [sign in](#sign-in). Use `nhub stop` to stop both services and keep your data, then `nhub up` to resume. If port 8080 is busy, try `nhub up --port 8181`.

If Docker runs out of network addresses on first startup, `nhub up` checks Docker networks and local routes, including VPN routes. It retries once if it finds a free private subnet. If it asks you to confirm a subnet, [check for overlap](packages/cli/README.md#local-troubleshooting-and-upgrades) before using it.

Local Docker management was tested on Apple silicon and is experimental on Intel Macs, Linux and Windows. For an existing team deployment, follow the [self-hosting upgrade guide](docs/SELF-HOSTING.md#upgrading-from-an-earlier-01-release).

<details>
<summary>Start Hub 0.1.5 with Docker Compose instead</summary>

Choose one startup method. Manual Compose and `nhub up` use separate volumes and both default to port 8080. Switching methods opens a different library. You can skip the CLI installation for browser-only reviews.

With Docker running and Compose v2 installed, start in an empty directory. This command selects the 0.1.5 image even if your shell has a different default.

> **Already tried Hub with Compose?** By default, Compose reuses the `nudocs-hub-local` project and its data volumes even in a new directory. Hub runs migrations on startup. Back up both volumes before upgrading. For a separate trial, first run `export COMPOSE_PROJECT_NAME=nudocs-trial LOCAL_HUB_PORT=8181` with an unused project name and port. Keep the same shell for shutdown.

```sh
curl -fsSLO https://raw.githubusercontent.com/nutrient-io/nudocs-hub/v0.1.5/docker-compose.local.yml &&
DWS_API_KEY='' DWS_RENDITIONS=0 NUDOCS_HUB_IMAGE=ghcr.io/nutrient-io/nudocs-hub-oss:0.1.5 \
  docker compose -f docker-compose.local.yml up -d --wait
```

> **Docker address pools exhausted?** Manual Compose won’t retry with a different subnet. For a new library, [install CLI 0.1.3](#install-the-cli) and run `nhub up`. On first startup, it retries once if it finds a free private subnet. To keep your existing Compose data, stay with the same Compose project.

Open [hub.localhost:8080](http://hub.localhost:8080) (or your chosen port) and [sign in](#sign-in). To stop Hub and keep its data, run `docker compose -f docker-compose.local.yml down` in the same directory.

</details>

### Sign in

Both local setups keep cloud conversions off and bind Hub to loopback. Use sample data and keep the development server private. Anyone who can reach it can sign in with an `@example.com` address.

Open the same Hub in two separate browser profiles. For Compose, use [port 8080](http://hub.localhost:8080) by default or [port 8181](http://hub.localhost:8181) for the separate trial above. For a CLI-managed project, use the URL printed by `nhub up`. Sign in as `author@example.com` in your default profile and `reviewer@example.com` in the other. Use a browser that resolves both `hub.localhost` and `*.hubcontent.localhost` to loopback.

To try a review immediately, choose **Marketing campaign** in an empty library. Pin a question to the 18% conversion rate. Your copy stays restricted until you share it.

For a team deployment, follow the [self-hosting guide](docs/SELF-HOSTING.md). It covers the two domains, wildcard TLS, OIDC or GitHub sign-in, backups and upgrades.

**Check the destination before publishing.** Starting Hub leaves your saved CLI login unchanged. Signing in replaces it. With `HUB_TOKEN` and `HUB_URL` unset, sign in as the author and verify the account and Hub address.

Use the URL printed by `nhub up`. The example below uses the default port. If you chose another port, replace `8080` with that port. For a team Hub, use its HTTPS origin and your reviewer's real email.

```sh
nhub login --url http://hub.localhost:8080
nhub whoami
```

For manual Compose, run `nhub login --url "http://hub.localhost:${LOCAL_HUB_PORT:-8080}"` in the same shell you used to start Hub, then run `nhub whoami`.

On a headless machine, add `--device` to `nhub login` if your deployment supports it. Background update checks are opt-in through `HUB_RELEASE_URL`.

## Try a review

**Building an agent for everyday work?** Start with [six ready-to-review HTML reports and agent prompts](examples/business-reviews/README.md). Ask where a marketing conversion rate came from, reconcile an invoice total, or check a sales forecast. Your agent can make the correction at the original URL while you keep control of sharing and approval.

The first example works with a shell agent and the CLI, or an MCP client connected to your Hub. For a manual walkthrough with two people, use the interactive model below.

### 1. Publish a sample launch model

Keep the same shell open for all steps. Items start private. The grant below gives one reviewer permission to comment. Copying the URL alone doesn't give anyone access.

```sh
curl -fsSL https://hub.nudocs.ai/files/q1-launch-model.html.txt -o q1-model.html
url=$(nhub publish q1-model.html --title "Q1 2027 launch model" \
  --share-with reviewer@example.com:commenter)
echo "$url"
```

### 2. Leave a comment and read it from the CLI

In the reviewer’s browser, open the printed URL. Select **Infrastructure Margin Floor (80%)** and leave a comment asking the author to label the 80% floor as a target. Return to the author’s terminal.

```sh
nhub wait "$url" --timeout 30 --json
```

Each call waits once for comment feedback (1–50 seconds, default 30). A timeout exits successfully with `timed_out: true`. To continue, pass the last response’s `wait_cursor` to `nhub wait "$url" --since "$cursor" --timeout 30 --json` after assigning that value to `cursor`. The `next_cursor` from paginated comments is for paging only.

### 3. Revise the heading and request approval

```sh
sed 's/Infrastructure Margin Floor (80%)/Infrastructure Margin Floor (80% target)/' q1-model.html > q1-model-v2.html
nhub update "$url" q1-model-v2.html --message "Label the 80% margin floor as a target"
nhub approvals request "$url" --reviewer reviewer@example.com
```

In the reviewer’s browser, reload the same link, check the revised heading and select **Approve v2** in the approvals panel. Check the decision separately from comment feedback.

```sh
nhub approvals list "$url"
```

Approval applies to the uploaded version. A new version needs a new decision. Interactive pages can also have shared state, such as votes, which can change after approval. Include any values that need sign-off in the uploaded file itself.

When finished, run `nhub stop` for a CLI-managed stack or `docker compose -f docker-compose.local.yml down` for manual Compose. Both keep your data.

## Review with your own tools

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset=".github/assets/nudocs-hub-demo-still.png">
  <img src=".github/assets/nudocs-hub-demo.gif" alt="A reviewer comments on an interactive HTML model, an agent responds and the reviewer approves a version" width="100%">
</picture>

- **CLI** — Run the commands above from a terminal or an agent with shell access. See the [CLI reference](packages/cli/README.md) and [starter templates](examples/).
- **MCP** — Connect a client that supports Streamable HTTP and Hub’s OAuth flow to `https://hub.yourdomain.com/mcp`. See [client setup](docs/SELF-HOSTING.md#5-connect-agents-and-the-cli) and the [agent skill](skills/artifact-hub/SKILL.md).
- **Browser** — Browse the library, review versions and create revocable guest links. Hub serves HTML artifacts from a separate site in a sandboxed frame. See [architecture](docs/ARCHITECTURE.md) for the isolation model and page permissions.

**Library and review inbox** — See what needs your review and which artifacts have been approved.

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/library-dark.png">
    <img src=".github/assets/library-light.png" alt="The library lists an approved HTML launch model, a Word proposal and a PDF report. One item needs review." width="100%">
  </picture>
</p>

**Built-in PDF viewer** — Read the quarterly operations report in the browser.

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/pdf-viewer-dark.png">
    <img src=".github/assets/pdf-viewer-light.png" alt="The PDF viewer shows three page thumbnails and a chart of on-time starts rising from 92% in January to 96% in March." width="100%">
  </picture>
</p>

**Word preview** — Open the [sample proposal](https://hub.nudocs.ai/docx/) as a read-only PDF.

![Read-only PDF preview of the Word proposal on hub.nudocs.ai](.github/assets/guest-docx-preview.png)

### Troubleshoot an artifact link

If a pasted link contains extra text, Hub offers **Open artifact** only when it recognizes the same artifact address twice. This opens the clean link with the usual sign-in and access checks. Ask the sender for a new link if Hub cannot identify one safely.

To investigate a blank preview or repeated loading, append `?diagnostics=1` to an item URL, or `&diagnostics=1` if it already has a query. Open **Diagnostics** in the lower left. The tab keeps up to 64 events across visits when session storage is available. The report contains event names and elapsed seconds, without URLs, artifact content, account details or raw errors. Hub does not upload it. Use **Copy report** to share it manually or **Stop and clear** to erase it and remove the flag.

Each new page starts a new clock. A second render request within the same page can mean a preview retry. **Frame ready** records the HTML viewer handshake. For a native PDF, Hub records the preview request because the browser controls rendering. A browser can hide redirects before Hub starts, so the report cannot confirm every sign-in step or identify the cause of a browser crash.

## Images and optional document processing

**NuDocs Hub 0.1.5 ships one image**, `ghcr.io/nutrient-io/nudocs-hub-oss:0.1.5`, for Linux AMD64 and ARM64. It includes interactive HTML review, read-only browser PDF preview and downloads of original Office files. It works without a Nutrient account.

The `latest` tag tracks the current stable release. For a reproducible deployment, [verify the multi-platform index](CONTRIBUTING.md#container-release-verification) from the [0.1.5 release archive](https://github.com/nutrient-io/nudocs-hub/releases/tag/v0.1.5). Set `NUDOCS_HUB_IMAGE` to `ghcr.io/nutrient-io/nudocs-hub-oss@` followed by the full `sha256:` value on the verifier’s `digest=` line. The lines labeled `Verified linux/amd64` and `Verified linux/arm64` identify individual architectures.

For server-side conversions, add a Nutrient Cloud API key with access to the DWS build endpoint. **Review [what leaves your Hub](docs/NUTRIENT-DWS.md) before adding a key.** In the self-hosted stack, a key enables conversions of eligible `working` items by default, including HTML for cover images. Set `DWS_RENDITIONS=0` to disable them. The local demo requires explicit opt-in with `DWS_RENDITIONS=1`. Hub excludes `customer` items from DWS.

Collaborative PDF markup and in-browser Office viewing are planned for a separate Viewer edition under commercial terms.

### Licensing

[Apache 2.0](LICENSE) covers the Hub source. You can install, build, test and run Hub without downloading the Nutrient Web SDK or obtaining a key. Optional hosted conversions use the [Nutrient Cloud API under separate terms](https://www.nutrient.io/legal/cloud-terms/). See [Contributing](CONTRIBUTING.md) for local builds and tests.

The OSS image includes web dependency notices in `/app/THIRD-PARTY-NOTICES.md`. The CLI release includes `THIRD-PARTY-NOTICES.txt`.

Read the [operator checklist](docs/SECURITY-SIGNOFF.md) or [report a vulnerability privately](SECURITY.md).
