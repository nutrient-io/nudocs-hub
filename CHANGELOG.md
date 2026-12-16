# Changelog

All notable changes to **NuDocs Hub** (`nudocs-hub`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and NuDocs Hub follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html):

- **Application releases** use `vX.Y.Z` tags (handled by `.github/workflows/release.yml`, attaching a verified multi-architecture OSS archive and optionally publishing it to GHCR).
- **Standalone Go CLI releases** use `cli-vX.Y.Z` tags (handled separately by `.github/workflows/cli-release.yml`).

## [Unreleased]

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
