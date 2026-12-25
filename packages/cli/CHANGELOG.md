# NuDocs Hub CLI release notes

## [0.1.3]

- `nhub doctor` warns before first startup when Docker's reported IPv4 pools look full. The check is read-only.
- If Docker runs out of automatic network addresses on first startup, `nhub up` checks Docker, host interfaces and IPv4 routes, then retries once with a non-overlapping private `/24`. It keeps your project, port and volumes. It leaves established projects and explicit subnet choices alone.
- When the CLI cannot verify a route, it offers a command for manual review where possible. If it cannot identify a candidate, it explains how to retry after restoring network capacity. [Docker troubleshooting](README.md#local-troubleshooting-and-upgrades)
- The local server remains Hub 0.1.5. Projects created with CLI 0.1.2 use the same stack definition. `nhub templates inspect` works offline. Search, preview and prepare require a compatible Hub with a configured catalog. [Template requirements](README.md#prepare-a-reviewed-html-template)

## [0.1.2]

- The local stack targets Hub 0.1.5. For a CLI 0.1.1 project, stop Hub and back up both volumes and `local/stack.json` together before running `nhub up --upgrade`. Run `nhub doctor` with CLI 0.1.2 to see the target Hub version first. On a stopped project, `nhub up --upgrade` accepts possible migrations immediately. [Upgrade and restore instructions](README.md#local-troubleshooting-and-upgrades).
- If Docker exits successfully while a plugin keeps its output open, the CLI now stops waiting after five seconds and reports an error. Inspect the project before retrying. Docker may already have started the containers.

## [0.1.1]

- Use `nhub doctor`, `nhub up` and `nhub stop` for local review sessions. These commands use Docker Compose v2 or later and a loopback-only deployment of NuDocs Hub 0.1.4. PostgreSQL and the Hub image are pinned by digest. The CLI checks the Hub version before reporting success. Cloud conversions are disabled in this stack.
- Startup checks both loopback families for conflicting listeners and reports the current publishing destination. Starting the service preserves your account. Change your login explicitly before publishing locally.
- A company HTTP proxy is bypassed for local HTTP traffic. The development hostname `hub.localhost` uses IPv4 only. If you use a separate IPv6-only installation, choose an explicit IPv6 loopback origin configured on that server.
- Repeat starts retain both data volumes. CLI-managed storage stays separate from manually started Compose projects. Changes to the embedded stack require an explicit `nhub up --upgrade` after backup. See [local troubleshooting](README.md#local-troubleshooting-and-upgrades).
- CLI 0.1.0 continues to work with Hub 0.1.4. Reinstall that binary if needed for remote work. Stop any managed stack first. The older CLI cannot manage the new stack.

The local commands were exercised on macOS ARM64. Windows, Intel Mac and Linux Docker management remain experimental. The macOS binaries are not notarized. Windows builds require Linux containers for local setup.
