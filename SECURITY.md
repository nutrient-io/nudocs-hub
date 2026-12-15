# Security Policy

## Threat Model & Sandbox Architecture

NuDocs Hub treats agent-generated and user-uploaded HTML as **untrusted by default**:

- **Cross-site isolation:** Every HTML artifact renders on its own origin under a separate registrable content domain (`CONTENT_ORIGIN_TEMPLATE`), never sharing cookies, storage, or origin access with `APP_ORIGIN`.
- **Two render modes:** `working` items allow sandboxed interactive scripts; `confidential` and `customer` items default to **static mode** (scripts, links, frames, event handlers, and network hints stripped with convergence verification).
- **Capability bridge:** Interactive artifacts cannot access credentials or internal APIs directly; every bridge call (`state`, `files`, `viewer`, `ai`, `connector:*`) requires owner approval, crosses a strict typed `postMessage` relay, and enforces server-side bounds and role symmetry.
- **Empirical negative controls:** `packages/sandbox` includes a Playwright isolation
  suite with negative controls: each gated defense is switched off in turn, and the run
  fails unless the suite catches the resulting breach. Known gaps and open browser
  channels are listed in `packages/sandbox/README.md`.

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) and [`docs/SECURITY-SIGNOFF.md`](docs/SECURITY-SIGNOFF.md) for details.

## Reporting a Vulnerability

Please report security vulnerabilities privately via GitHub Security Advisories or by contacting `security@nutrient.io`. Do not open public issues for undisclosed security findings.
