# Changelog

All notable changes to **NuDocs Hub** (`nudocs-hub`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and NuDocs Hub follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html):

- **Application releases** use signed `vX.Y.Z` or `vX.Y.Z-beta.N` tags. See [release channels](docs/RELEASE-CHANNELS.md) for approval, verification and recovery.
- **Standalone Go CLI releases** use signed `cli-vX.Y.Z` tags with a [separate publication workflow](.github/workflows/cli-publish.yml).

## [Unreleased]

### Added

- Open HTML comments follow uniquely matched, unchanged passages across revisions and link back to the original thread. A new minus sign or accounting parentheses on a currency amount leave the earlier comment outdated.

- Import individually selected, verified files from a licensed template bundle in an opt-in development sandbox.

- Search reviewed free templates in the library, CLI and MCP. Create independent private copies and share a verified public original on Hubs with an operator-managed catalog.

- Prepare a private template from a local HTML file or an item you own. Compare supported designs with fictional replacements, download the four proposed files or submit them to an independent reviewer on your Hub.

## [0.1.5] - 2026-12-24 - HTML parser security update

### Security

- Updated the sandbox's HTML parser from parse5 7.3.0 to 8.1.1 to address [GHSA-wp8c-jm64-5g84](https://github.com/advisories/GHSA-wp8c-jm64-5g84). A malformed document could cause the parser to stop responding.

### Upgrade

- Back up the database and document storage together before upgrading. No database migration is required when moving from Hub 0.1.4.
- To roll back, restore the 0.1.4 image and its configuration with matching storage. This also restores the older parser.
- CLI 0.1.1 pins Hub 0.1.4 by digest. Restarting a CLI-managed stack or pulling the latest image does not update that stack.

## [0.1.5-beta.1] - 2026-12-21 - HTML parser security update

### Security

- Updated the sandbox's HTML parser from parse5 7.3.0 to 8.1.1 to address [GHSA-wp8c-jm64-5g84](https://github.com/advisories/GHSA-wp8c-jm64-5g84). A malformed document could cause the parser to stop responding.

### Upgrade

- Back up the database and document storage together. This patch adds no database migrations. For beta testing, use the published beta image digest with [isolated storage](https://github.com/nutrient-io/nudocs-hub/blob/main/docs/RELEASE-CHANNELS.md#beta-before-stable).
- CLI 0.1.1 still starts Hub 0.1.4. Updating the CLI or restarting a CLI-managed stack does not install this application patch.

### Documentation

- The README now illustrates how a teammate and two agents review a draft at one link. It links to a live demo and shows still images in place of animations when readers prefer reduced motion.

## [0.1.4] - 2026-12-21 - Sample reviews, mobile links and more reliable HTML previews

An empty library now offers six reports with fictional data. Choose a campaign recap, project update, purchase request, invoice reconciliation, sales forecast or onboarding checklist. Hub creates a private copy that you can comment on and revise.

### Review with your team

- Open artifact links with a trailing slash, including when you need to sign in. When Hub recognizes a duplicated address in a pasted link, choose **Open artifact** to try the clean link. The usual access checks still apply.
- Add `?diagnostics=1` to an artifact link to inspect sign-in and viewer activity in the current tab. Use **Copy report** to share the events yourself or **Stop and clear** to remove them.
- Give your agent one of the [six business reports](https://github.com/nutrient-io/nudocs-hub/blob/v0.1.4/examples/business-reviews/README.md). Each includes a question to pin and a change to check in the next version.
- Copy a review link without changing who can open it. The sharing dialog explains when a link requires access or works only on your computer.
- In comment mode, a finger or pen tap places a pin on an HTML report. Hub distinguishes taps from scrolling gestures.

### Preview and export fixes

- Readers opening the same HTML version can share preview work. Hub checks each reader's access before returning the result. When capacity runs out, the preview API returns HTTP 503 with a retry delay.
- Markdown exports preserve table columns when inline code contains an escaped pipe. Hub regenerates older cached Markdown on demand. Original files are unchanged.

### Upgrade from 0.1.3

- No database migration or CLI update is required. The current CLI is still 0.1.0. The application image remains independent of the Nutrient Web SDK.
- Keep your existing database, file storage and secrets. Set `NUDOCS_HUB_IMAGE=ghcr.io/nutrient-io/nudocs-hub-oss:0.1.4` in your current Compose deployment and recreate the Hub service. Clear conflicting shell overrides. To roll back, restore the 0.1.3 image and recreate the service against the same storage.
- The default HTML upload limit remains 5 MiB. Deployments with a higher upload limit should account for a 64 MiB HTML preview input limit. A document above that limit returns HTTP 413 from the preview API.
- Maintainers can use the [merged changes report](https://github.com/nutrient-io/nudocs-hub/blob/v0.1.4/docs/UNRELEASED.md) to see what has landed since the latest application and CLI releases.

## [0.1.3] - 2026-12-17 - Availability and reliability

**Upgrade promptly if you run Hub 0.1.0–0.1.2.** This update addresses service availability. No database migration or CLI update is required. The 0.1.0 CLI remains compatible.

### Security

- A reader requesting Markdown for a complex HTML document could delay unrelated requests. Hub now runs local conversions in dedicated workers with time and memory limits.
- After someone published a complex HTML document, opening it could stall the Hub for other users. This affected signed-in readers and people with guest links. A separate worker now prepares previews. Hub rechecks access before returning the result.
- On deployments using OIDC or development authentication, repeated requests to the OAuth broker could keep the server busy before sign-in. Hub now validates resource indicators in a single pass and rejects values longer than 2,048 characters.

### Maintenance

- Normalize trailing slashes in OIDC and Slack endpoint settings in a single pass.
- Harden the sandbox test server and strengthen the browser checks for inline scripts and event handlers.
- Preserve literal backslashes in sandbox reports and test Markdown table conversion with escaped separators.
- Validate colors and safely embed data in the standalone roadmap. On narrow screens, the details panel now sits below the cards so they remain selectable.

### Operational changes

- Local Markdown conversion runs in up to two workers per Hub process. Up to 64 requests can wait for capacity for up to 60 seconds before loading a document. The CLI can stop waiting while conversion is still pending. Retry the same version later. The five-second conversion deadline excludes time spent waiting for a worker or reading and saving data.
- A conversion timeout may delay another attempt, initially by one minute and up to six hours. Documents exceeding 8,192 nested or unclosed elements can be refused for 24 hours. The original file remains available. Existing cached Markdown stays valid.
- Each Hub process prepares one HTML preview at a time in a separate worker. Small pages may take slightly longer to open. Up to 64 requests can wait for up to 15 seconds, subject to a shared input limit. Preparation has a separate 10-second deadline and a 320 MiB worker old-generation heap limit.
- When many people open documents at once, some readers may need to retry. Signed-in readers see “Preview temporarily unavailable” and can try again. Guest pages keep the original download permissions. The preview API returns HTTP 503 with a retry hint for temporary failures and HTTP 422 when static rendering refuses the document for safety.
- HTML preparation limits the parser to 1,024 open elements. Static mode refuses deeper pages. Interactive mode retains the sandbox and skips the optional rewrite for in-page scrolling on those pages. Fixed duplicate edits to links in malformed HTML.
- Use Node.js 22.24.0 or later for source installations. Start with at least 1 CPU and 1 GiB of memory for the Hub container, excluding the database and object storage. Concurrent large conversions can time out on smaller instances. Measure your own workload and allow additional resources as needed.

### Upgrade and rollback

1. Back up your database, document storage and settings together. Record the previous full image reference and digest.
2. For Compose, set `NUDOCS_HUB_IMAGE=ghcr.io/nutrient-io/nudocs-hub-oss:0.1.3` in the environment used by your deployment. Clear conflicting shell overrides. Pull and recreate the Hub service with the same volumes, even if you previously used `latest`. The original 0.1.0 Compose files require the explicit public image override.
3. For source builds, rebuild from `v0.1.3`. For offline installs, verify the release archive against the attached SHA-256 checksum before importing it into your registry.
4. Check health, sign-in, an existing item and Markdown conversion. For an emergency rollback, restore the recorded full image reference or `ghcr.io/nutrient-io/nudocs-hub-oss:0.1.2` with the same data. This restores the earlier availability risks.

## [0.1.2] - Development server security and release fixes

### Security

- Update Vite to 8.3.7 to fix [GHSA-p4f5-76q4-ffq7](https://github.com/advisories/GHSA-p4f5-76q4-ffq7) in network-exposed development servers. The production image serves prebuilt web assets and does not include Vite.

### Fixed

- Use a clean Docker configuration for public CI and build images. Verify each published architecture by its own manifest digest.
- Pin both Compose installations to `ghcr.io/nutrient-io/nudocs-hub-oss:0.1.2`.

### Upgrade

Follow the [upgrade and rollback guide](https://github.com/nutrient-io/nudocs-hub/blob/v0.1.2/docs/SELF-HOSTING.md#upgrading-from-010-or-011). There are no schema changes. The standalone CLI remains at 0.1.0.

## [0.1.1] - Security and installation fixes

### Security

- Update Node.js to 22.24.0 and `@hono/node-server` to 2.1.13, including fixes for [GHSA-jpvv-r467-5p4w](https://github.com/advisories/GHSA-jpvv-r467-5p4w) and [GHSA-qv5m-9pm6-hqp3](https://github.com/advisories/GHSA-qv5m-9pm6-hqp3).
- Update development dependencies for the MCP client and Drizzle tooling.

### Fixed

- Use `ghcr.io/nutrient-io/nudocs-hub-oss:0.1.1` for both Compose installations. Keep releases in draft until image verification completes.
- Report the running application version in DWS requests.
- Make application files readable by the unprivileged container user even when built from a restrictive checkout.

### Upgrade

Follow the [upgrade and rollback instructions](https://github.com/nutrient-io/nudocs-hub/blob/v0.1.1/docs/SELF-HOSTING.md#upgrading-from-010) to replace any old image override. No database migration or CLI update is required.

## [0.1.0] - Initial release

NuDocs Hub gives your team a stable link for reviewing an agent’s work. The Apache-2.0 core runs on your own infrastructure.

### Added

- Publish interactive HTML reports, PDFs and Office files from the `nhub` CLI or a Streamable HTTP MCP client. Use the same link for every revision.
- Pin feedback to a passage, use `nhub wait` to check for comments, and request human approval of a specific version.
- Review changes in the library, organize documents into collections and share read-only guest snapshots.
- Run the local Docker Compose evaluation without an account or API key. It uses browser PDF preview and defaults to disabled cloud conversions.
- Deploy with PostgreSQL, filesystem or object storage, and a supported sign-in provider. Optional Slack synchronization requires Slack credentials.
- Enable optional server-side conversions with a Nutrient Cloud API key. The source install, build, tests and runtime require no Nutrient Web SDK. Cloud processing is subject to [separate service terms](https://www.nutrient.io/legal/cloud-terms/).
- Distribute the CLI for macOS, Linux and Windows with SHA-256 checksums and third-party notices.

See the [walkthrough](https://github.com/nutrient-io/nudocs-hub#try-a-review), [self-hosting guide](https://github.com/nutrient-io/nudocs-hub/blob/v0.1.0/docs/SELF-HOSTING.md) and [document processing guide](https://github.com/nutrient-io/nudocs-hub/blob/v0.1.0/docs/NUTRIENT-DWS.md).
