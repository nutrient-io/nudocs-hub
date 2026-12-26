# Contributing to NuDocs Hub

Thank you for your interest in contributing to **NuDocs Hub (`nudocs-hub`)**! This guide covers local development setup, repository layout, building the Go CLI from source, and the verification checks required before opening a pull request.

For a free, self-contained HTML example, start with [Submit a community template](docs/TEMPLATE-SUBMISSIONS.md). It includes a working example, a local checker and a pull request checklist. Maintainers review each version separately before considering it for the gallery.

---

## Prerequisites

- **Node.js `22.24.0`** (the CI and Docker version on the Node 22 line)
- **pnpm `10.x`** (`corepack enable` picks up the pinned `packageManager` version)
- **Go `1.26.2+`** (for `packages/cli`)
- **Docker / Docker Compose** (for local PostgreSQL 16, PgBouncer, and SeaweedFS object storage)

---

## Local Development & Verification

The workspace, browser tests and Docker build run without the Nutrient Web SDK, a Nutrient account or an API key.

Run the verification suite from the repository root on macOS, Linux or WSL2
with Python 3.10+ and Docker Compose 2.24.4+ on a local Linux engine.
The two test commands create their own services. Leave your development stack alone.

```sh
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm hygiene:check
pnpm roadmap:check
pnpm build:web   # OSS runtime without Nutrient Web SDK assets
(cd packages/cli && go test ./...)
pnpm test
pnpm test:e2e
```

### Isolated test services

`pnpm test` and `pnpm test:e2e` use a unique Compose project per run. PostgreSQL
and SeaweedFS use memory-backed storage. Docker assigns loopback ports for
them and PgBouncer. The launcher checks the rendered model, creates stopped
containers and verifies mounts and ownership before starting them. It removes
only the verified project resources on exit.

Use the same launcher for a focused run. Commands inside it should call the
package directly, because the root test commands would start another fixture.

```sh
pnpm test:services -- pnpm --filter @artifact-hub/hub test test/guests.test.ts
pnpm test:services --rehearsal -- pnpm --filter @artifact-hub/core test
```

`--rehearsal` gives a single command fresh project volumes that survive
service restarts during that command. They are removed when it exits.
If the Docker address pool is exhausted, set `HUB_TEST_SUBNET` to an unused
private /24 to /28 for that run. Use different subnets and `E2E_PORT_BASE`
values for concurrent runs. Use separate checkouts for parallel browser
suites because the build and request log are per checkout.

Unset database and test endpoint overrides before running. Never point a test
at existing storage. Changing a Compose project name alone cannot isolate the
explicit development volume names in `docker-compose.yml`. Keep `pnpm db:up`
for development. Direct package commands outside the launcher retain their
existing endpoint defaults.

After an abrupt interruption, inspect the printed project and its mounts.
If ownership is uncertain, leave the resources in place for investigation.
Do not prune the daemon or remove development volumes.

### CLI publication check

Run `python3 -B scripts/test_cli_publication.py` with Bash and `jq` installed.
CI runs the same offline check. It executes the GitHub release step from
`cli-publish.yml` in a temporary directory with synthetic assets and local
stand-ins for Git, GitHub and uploads. It checks approval, publishing, retry
and recovery behavior. Hosted runner permissions and signing still require
the [release checks](docs/RELEASE-CHANNELS.md).

### Mobile release check

Before tagging an application release, run the mobile link suite on WebKit and record the result against the release candidate commit. Keep the PostgreSQL service from the verification steps running.

```sh
pnpm --filter @artifact-hub/web exec playwright install webkit
E2E_IPHONE=1 pnpm test:services -- pnpm --filter @artifact-hub/web exec playwright test --project=iphone
```

Also open a test artifact in Safari on an iPhone. Check a trailing slash, recovery from a duplicated address, an interactive tap and a full minute without an unexpected reload. Use `?diagnostics=1` to distinguish a new navigation from a preview retry. WebKit emulation alone cannot confirm hardware stability.

### Building Docker Images from Source

By default, `docker-compose.local.yml` and `docker-compose.selfhost.yml` pull prebuilt GHCR release images. To build the Hub container from your local working tree instead, layer `docker-compose.build.yml`:

```sh
docker compose -f docker-compose.local.yml -f docker-compose.build.yml up --build
```

### Running Database Migrations Manually

In local development:

```sh
pnpm --filter @artifact-hub/core db:migrate
```

Inside the production Docker image (which intentionally omits `pnpm`):

```sh
node --import tsx /app/packages/core/src/cli/migrate.ts
```

### Sandbox Isolation Negative-Control Suite

To verify HTML sandbox isolation protections across Chromium, Firefox, and WebKit (including fault-injected negative controls):

```sh
pnpm --filter @artifact-hub/sandbox test:controls
```

---

## Building the Go CLI from Source

To build and install `nudocs-hub` (and its short alias `nhub`) directly from a local checkout:

```sh
(cd packages/cli && mkdir -p "$HOME/.local/bin" && \
  for t in "$HOME/.local/bin/nudocs-hub" "$HOME/.local/bin/nhub"; do \
    [ ! -d "$t" ] || { echo "Error: $t already exists as a directory" >&2; exit 1; }; \
  done && \
  go build -o "$HOME/.local/bin/nudocs-hub" . && \
  ln -sf "$HOME/.local/bin/nudocs-hub" "$HOME/.local/bin/nhub") && \
  export PATH="$HOME/.local/bin:$PATH"
```

---

## Repository Layout

| Path | Description |
|---|---|
| `packages/core` | Domain & persistence: PostgreSQL Drizzle schema (`0000_init`), FS/S3 content-addressed blob store, RBAC, capability bridge, and append-only audit log |
| `apps/hub` | HTTP API, Streamable HTTP MCP endpoint + OAuth 2.1 broker, `AUTH_MODE=oidc` / `cloudflare-access` / `dev`, Slack integration, and wildcard content-origin shim server |
| `apps/web` | React 19 + React Aria (Apache-2.0) web application: Library, `Needs my review` inbox, Collections, viewers, inline comments, approvals, external guest links, and admin feature flags |
| `packages/sandbox` | Hardened HTML sandbox: server-side static sanitizer, render-mode chooser, content-origin shim, client mount harness, and Playwright negative-control isolation suite |
| `packages/cli` | Standalone Go CLI (`nudocs-hub` / `nhub`) |
| `examples/` | Ready-to-publish starter HTML artifacts (interactive roadmap with `state` bridge, static RFC review, print-ready executive brief) |
| `packaging/` | MCP client guide and manifest template (`packaging/mcp-registry/server.template.json`) |
| `skills/artifact-hub` | Canonical agent skill for MCP and CLI workflows |
| `docs/` | [SELF-HOSTING.md](docs/SELF-HOSTING.md), [NUTRIENT-DWS.md](docs/NUTRIENT-DWS.md), [ARCHITECTURE.md](docs/ARCHITECTURE.md), [SECURITY-SIGNOFF.md](docs/SECURITY-SIGNOFF.md), and roadmap graph source (`docs/roadmap.json`) |

---

## Roadmap Graph Convention

[`docs/roadmap.json`](docs/roadmap.json) is the single source of truth for the interactive roadmap graph in [`docs/ROADMAP-GRAPH.html`](docs/ROADMAP-GRAPH.html). Never edit `docs/ROADMAP-GRAPH.html` by hand; after editing `docs/roadmap.json`, run:

```sh
pnpm roadmap:build && pnpm roadmap:check
```

---

## Community & Code of Conduct

Participation in this project is governed by our [Code of Conduct](CODE_OF_CONDUCT.md). Use [GitHub Issues](https://github.com/nutrient-io/nudocs-hub/issues) for self-hosting questions and roadmap suggestions.

---

## Security Issues

Please do **not** open public GitHub issues for security vulnerabilities. Follow our responsible disclosure process in **[SECURITY.md](SECURITY.md)**.

## Container release verification

The application release builds one OCI archive for Linux AMD64 and ARM64. The workflow checks the two manifests, attestations, revision, notices and absence of Viewer assets before attaching the archive and its SHA-256 to the release. From a checkout at the release tag, run `python3 scripts/verify-oss-archive.py nudocs-hub.oci.tar "$(git rev-parse HEAD)"` to verify the image index.

Follow the [release channels guide](docs/RELEASE-CHANNELS.md) for signed tags, owner dispatch, explicit deployment approval and recovery of verified bytes. Release the CLI through its own protected workflow before the application beta. During the 48-hour minimum observation window keep changes on branches. The guide covers the stable preparation exception and urgent fixes.
