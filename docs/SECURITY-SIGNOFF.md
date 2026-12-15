# Customer Data-Class Readiness & Operator Verification Guide

This document defines the security invariants and operator verification checklist before enabling `ALLOW_CUSTOMER_DATA_CLASS=1` in a self-hosted production deployment (see [`docs/ARCHITECTURE.md`](ARCHITECTURE.md)).

---

## 1. Automated Verification Matrix (`packages/core/test/security-compliance.test.ts`)

Every invariant below is continuously enforced by automated tests in CI:

| Control | `working` | `confidential` | `customer` | Enforcement Point |
|---|---|---|---|---|
| Publish gate | Always on | Always on | Gated by `ALLOW_CUSTOMER_DATA_CLASS=1` | `packages/core/src/services/items.ts` |
| HTML interactive scripts | Default on | Static by default (owner opt-in) | **FORBIDDEN — static always (`400` on opt-in)** | `packages/core/src/services/rendermode.ts` |
| Bridge capabilities (`state`, `files`, `viewer`, `ai`, `connector:*`) | Allowed (owner-approved) | Refused | **FORBIDDEN at publish & approval** | `packages/core/src/services/items.ts`, `capabilities.ts` |
| DWS Viewer API (PDF / Office) | Allowed (per config) | Allowed (per config) | **FORBIDDEN — zero DWS egress** | `apps/hub/src/config.ts`, `dws-viewer.ts` |
| DWS `/viewer/build` Renditions | Allowed (per config) | Allowed (per config) | **FORBIDDEN — zero DWS egress** | `apps/hub/src/config.ts`, `renditions.ts` |
| Local Hub HTML → Markdown | Allowed (local) | Allowed (local) | Allowed (100% local, zero vendor egress) | `packages/core/src/renditions/html-markdown.ts` |
| AI Gateway (`ai.ask`) | Allowed | Refused | **FORBIDDEN — zero AI egress** | `packages/core/src/services/ai-capability.ts` |
| Internal Connectors (`connector:linear`, `connector:github`) | Allowed | Refused | **FORBIDDEN — zero connector egress** | `packages/core/src/services/connector-capability.ts` |
| External Guest Links (`/g/:token`) | Allowed (owner in person) | Allowed (owner in person) | **FORBIDDEN (`400`)** | `packages/core/src/services/guests.ts` |
| Slack comment text mirroring | Allowed | Suppressed (metadata-only) | **SUPPRESSED (metadata-only)** | `apps/hub/src/slack-posts.ts` |

---

## 2. Sandbox & Bridge Isolation Invariants

Verified by automated unit tests, E2E checks, and the `packages/sandbox` Playwright negative-control suite:

- **Separate Registrable Content Domain:** Every HTML artifact renders on a unique per-item subdomain under `CONTENT_ORIGIN_TEMPLATE`, strictly different-site from `APP_ORIGIN` and `AGENT_ORIGIN` (validated fail-closed at startup by `apps/hub/src/config.ts`).
- **CSP & Response Headers:** `default-src 'none'`, `frame-ancestors 'none'` on app pages, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`.
- **BFCache Revocation Guard:** Item pages and the sandbox content shim reload on `pageshow` (`event.persisted`) so revoked sessions never replay cached renders from browser back/forward cache.
- **Bridge Bounds & Role Symmetry:** Differential 3-role proof (`viewer`, `commenter`, `editor`) ensures zero identity leakage outside approved `viewer.get`; payload size, concurrency, rate, and deadline caps are enforced outside database transactions.
- **Guest Hard Isolation:** External guest links store only SHA-256 hashes; `/g/:token` renders a zero-JS isolated HTML page with `<iframe sandbox="">`; guest tokens return `401` on every internal `/api/*` and `/mcp` endpoint.

---

## 3. Token, Credential & Audit Invariants

- **Zero Plaintext Secrets in DB or Config:** Agent tokens, CLI device codes, and external guest links persist SHA-256 hashes only; vendor keys (`DWS_API_KEY`, `AI_GATEWAY_API_KEY`, `SLACK_*`, `LINEAR_API_KEY`, `GITHUB_TOKEN`, `STORAGE2_API_KEY`) never enter public config responses, structured logs, `/api/config`, or `audit_events`.
- **Human-in-Person Gates:** Interactive HTML opt-in, capability approvals, version approval decisions, CLI device-code approvals, org feature-flag changes, and external guest link creation/revocation all refuse agent tokens (`403`). *(Item sharing grants may also be updated by an owner's explicitly delegated agent carrying the `share` scope.)*
- **Append-Only Audit Trail:** PostgreSQL triggers block `UPDATE`, `DELETE`, and `TRUNCATE` on `audit_events` (verified by `packages/core/test/schema.test.ts`). *(Automated retention TTLs, legal holds, and SIEM NDJSON export are not included in v0.1 OSS core.)*

---

## 4. Self-Hosting Operator Pre-Flight Checklist (`ALLOW_CUSTOMER_DATA_CLASS=1`)

Before enabling `ALLOW_CUSTOMER_DATA_CLASS=1` in your own environment, confirm the following infrastructure controls:

1. **Storage & Database Encryption:** PostgreSQL 16 and your S3-compatible object store are provisioned in an approved region with encryption at rest (e.g., KMS/SSE-KMS) and TLS in transit.
2. **Wildcard TLS & Separate Content Domain:** `APP_ORIGIN` and `CONTENT_ORIGIN_TEMPLATE` use distinct registrable domains with valid HTTPS certificates (see [`docs/SELF-HOSTING.md`](SELF-HOSTING.md)).
3. **Identity Provider & Access Policies:** `AUTH_MODE=oidc` (or `cloudflare-access`) is configured with your organization's IdP, MFA policies, and session lifetime requirements.
4. **Vendor Data Policy:** Confirm your internal compliance review accounts for zero external vendor egress on `customer` items (enforced in code above) and covers any optional vendor integrations (`DWS_API_KEY`, Slack, Linear, GitHub) enabled for `working` or `confidential` items.
