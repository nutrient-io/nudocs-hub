# Architecture & Security Model

This document describes the architecture, data model, sandbox isolation invariants, and optional server-side document processing shipped in **NuDocs Hub (`v0.1.4`)**.

---

## Core Principles

1. **Originals are immutable.** Every publish, update, restore, or PDF markup save writes a new content-addressed version recording the human owner and, when applicable, the acting agent.
2. **The hub decides access; engines enforce scoped sessions.** PostgreSQL is the sole source of truth for permissions. Optional document engines only ever receive short-lived, single-user, single-document sessions.
3. **Agent-generated HTML is untrusted by default.** HTML artifacts mount on a separate registrable content domain (`*.contentdomain.com`), hold zero app cookies or credentials, and reach the hub only through an explicit, owner-approved capability bridge.
4. **Human decisions.** Only a signed-in person can create external guest links, approve capabilities or sign off on a version. An authorized agent can change workspace sharing within its delegated permissions.
5. **Apache-2.0 core with optional services.** HTML review, browser PDF preview, version history, comments, approvals, the CLI and MCP work without a Nutrient account. Optional integrations such as Slack and Nutrient DWS require their own credentials.

---

## System Components

| Component | Role |
|---|---|
| **Hub server (`apps/hub`)** | TypeScript HTTP API, Streamable HTTP MCP server + OAuth 2.1 broker, `AUTH_MODE=oidc` / `cloudflare-access` / `dev` authentication, Slack event handler, and wildcard content-origin shim server (routed by `Host` header). |
| **Web app (`apps/web`)** | React 19 + React Aria (Apache-2.0) SPA: Library with cover thumbnails, `Needs my review` inbox, Collections, version history, DOM/text comment pins, approvals, external guest management, and admin feature flags. |
| **HTML sandbox (`packages/sandbox`)** | Server-side static HTML sanitizer, two-mode render-mode chooser, content-origin shim, client mount harness, and negative-control Playwright isolation test suite. |
| **Core & persistence (`packages/core`)** | Drizzle PostgreSQL schema (`0000_init`), PgBouncer transaction-mode-safe connection pool, filesystem/S3 content-addressed blob store, RBAC, capability bridge dispatcher, and append-only audit log. |
| **Go CLI (`packages/cli`)** | Standalone single-binary CLI (`nudocs-hub` / `nhub`) for agents and humans: browser OAuth 2.1, headless `--device` login, `publish`, `update`, `get`, `comments`, `wait`, `approvals`, `collections`, `state`, and `files`. |
| **Optional Nutrient DWS (`DWS_API_KEY`)** | Server-side conversions, including Office-to-PDF previews for guest links, Markdown extraction and cover images. |

---

## Data Model

All tenant tables are scoped by `org_id` with composite foreign keys enforcing cross-tenant isolation:

| Table(s) | Purpose |
|---|---|
| `orgs`, `users` | Organizations and users bound to immutable `(oidc_issuer, oidc_sub)` identities. |
| `agents`, `agent_tokens`, `oauth_*`, `device_codes` | Delegated and service agents, SHA-256 hashed scoped bearer tokens (`aht.*`), OAuth 2.1 + PKCE grants, and device-code login flows. |
| `items`, `versions`, `blobs`, `renditions` | Logical artifacts (`html`, `pdf`, `docx`, `xlsx`), immutable version history, SHA-256 content-addressed blobs, and rebuildable derived views (Markdown, PDF snapshot, PNG cover). |
| `grants`, `collections`, `collection_items`, `guest_invites`, `guest_stale_approvals` | Per-item/org RBAC (`viewer`, `commenter`, `editor`, `owner`), flat library collections, hashed external guest links and approval eligibility for pinned versions. |
| `comment_threads`, `comments`, `version_approvals` | Version-pinned comment threads with DOM/text anchors, monotonic per-item comment numbering, and human-only version sign-offs. |
| `version_alerts`, `version_alert_mutes` | Publishing or restoring a version adds one in-app alert per prior approver who still has Library access. The alert links to the exact update and cites that person's most recent approved version. The inbox checks access again on read. Dismissing an alert or muting a document leaves all review requests and decisions intact. Unmuting in Approvals resumes future alerts. |
| `capability_grants`, `artifact_state`, `artifact_files` | Per-item owner-approved HTML capability grants, shared key-value state, and artifact file attachments. |
| `viewer_documents`, `pdf_working_copies` | Document cache and PDF working copies for the separate Viewer integration, unavailable in the 0.1.4 OSS image. |
| `slack_posts`, `slack_comment_messages`, `slack_user_bindings` | Optional two-way Slack channel posts, thread sync, and directory bindings. |
| `audit_events` | Append-only audit log recording actor, acting agent, action, target item/version, outcome (`allowed`/`denied`), and metadata (never comment bodies or secrets). |

---

## Identity & Access Control

- **People (`AUTH_MODE=oidc` or `cloudflare-access`):** Verifies provider JWT signatures, issuer, audience, and expiry, binds accounts to immutable `(oidc_issuer, oidc_sub)` tuples so recycled email addresses cannot hijack prior accounts, enforces `ALLOWED_EMAIL_DOMAINS`, and issues host-only signed session cookies with CSRF protection.
- **Local evaluation (`AUTH_MODE=dev`):** Available only when `NODE_ENV !== "production"` (startup fails closed if `AUTH_MODE=dev` is combined with `NODE_ENV=production`).
- **Agents (MCP & CLI):** Authenticate exclusively via scoped bearer tokens (`publish`, `read`, `comment`, `share`, `audit`) — never ambient browser cookies. An agent with the `share` scope can manage workspace access for an owner it represents. External guest links, capability approvals and final sign-off remain human decisions.
- **Roles:** `viewer`, `commenter`, `editor`, `owner`. New items default to private (owner-only). Link mode can be set to `restricted` or `organization` with a chosen role.

| Format | Viewer | Commenter | Editor / Owner |
|---|---|---|---|
| **HTML** | Sandboxed render | Hub-owned inline DOM/text threads | Publish new versions; owner approves capabilities & guest links |
| **PDF** | Read-only browser preview | Browser preview + Hub threads | Publish new versions |
| **DOCX / XLSX** | Download original | Download original + Hub threads | Publish new versions. Guest links can show a PDF preview with DWS conversions enabled. |

---

## HTML Artifact Sandbox

Untrusted HTML artifacts are isolated across four layers:

1. **Separate registrable content domain:** The app page fetches artifact HTML from the hub API after checking authorization, then transfers it via `postMessage` (validated by origin, `event.source`, and per-mount nonce) to a static shim on `<item-id>.contentdomain.com`. The content domain serves zero artifact bytes over HTTP and never receives session cookies.
2. **Opaque null-origin execution:** The shim mounts the HTML inside a nested `<iframe sandbox="allow-scripts">` (`srcdoc`) with a strict CSP delivered via both response headers and prepended `<meta>` (`default-src 'none'`, `frame-src 'self'`, no `fetch`/XHR/WebSocket/beacon egress).
3. **Revocation & BFCache protection:** Viewer routes send `Cache-Control: no-store` and `Cross-Origin-Opener-Policy: same-origin`, paired with a `pageshow` (`event.persisted`) reload guard so browser Back/Forward restores always re-run the server access check.
4. **Two render modes by data class:**

| Data Class | Default Render Mode | Notes |
|---|---|---|
| `working` | **Interactive** | Scripts enabled inside opaque `srcdoc` frame; opt-in owner-approved capability bridge available. |
| `confidential` | **Static** (owner opt-in to Interactive) | Server strips all `<script>`, `<link>`, `http-equiv` meta, `<base>`, frames, plugins, and event handlers; outbound links are neutralized. |
| `customer` | **Static only** (operator opt-in) | Never runs scripts, never enables capabilities or connectors, and is never sent to external DWS APIs. |

### Empirically Verified Isolation & Known Browser Channels

The `packages/sandbox` Playwright suite verifies isolation across **Chromium, Firefox, and WebKit** using **negative controls** (each security switch is intentionally disabled in isolation to prove the suite fails on the resulting breach). Two checks have narrower evidence: on Linux CI the foreign-embed test (T7) times out in Firefox, and the no-store control for T10 runs in Chromium only. Details are in `packages/sandbox/README.md`.

- **Static mode:** All tested exfiltration channels — HTTP subresources (images, CSS, fonts, media, frames), navigation (link clicks, form submits, meta refresh), WebRTC, `preconnect`, `dns-prefetch`, and hover/pointer-down leaks — are proven closed in Chromium (and all observable channels in Firefox/WebKit).
- **Interactive mode:** HTTP `fetch`/XHR/WebSocket/beacon egress, app cookie/DOM access, opener leaks, and self-navigation are proven closed across all three engines. Because modern browser engines do not enforce CSP on WebRTC ICE probes, `<link rel="preconnect">`, or `<link rel="dns-prefetch">` from scripted frames, interactive mode treats any scripted artifact as potentially able to leak data it can read — which is why `confidential` defaults to Static, `customer` is Static-only, and every capability bridge grant requires explicit per-item owner approval.

---

## Capability Bridge

Interactive `working` HTML artifacts can declare opt-in capabilities in a version manifest. A capability becomes active **only** when (1) the version declares it, (2) the item's data class & render mode permit it, (3) the server build enables it, and (4) the item's owner approves it in person:

| Capability | Description |
|---|---|
| `state` | Shared per-item key-value store (`get`, `list`, `set` with optimistic version check, atomic `incr`, `delete`) persisted across versions with role-symmetric responses. |
| `files` | Per-item binary attachments stored as content-addressed blobs with size caps and owner revocation/management. |
| `viewer` | Exposes signed-in viewer identity to the page with an explicit, always-visible disclosure banner above the artifact frame. |
| `ai` | Rate-limited, owner-approved model calls mediated server-side (zero API keys in the browser). |
| `connector:linear` / `connector:github` | Read-only scoped queries against configured Linear or GitHub integrations, mediated server-side. |

Every bridge call travels `artifact frame → shim → app page → POST /api/items/:id/versions/:versionId/bridge` under the viewer's session with per-render rate limits, payload size caps, server-side authorization re-checks inside the database transaction, and audit logging on approvals, writes, and refusals.

---

## Agent Surface & Review Loop

One unified core powers the **Streamable HTTP MCP endpoint**, the **Go CLI (`nudocs-hub` / `nhub`)**, and the **bundled agent skill (`skills/artifact-hub`)**:

- **Tools:** `publish`, `update`, `get` (with Markdown/PDF/cover renditions), `download`, `list`, `search`, `collections`, `comments` (`list`, `add`, `reply`, `edit`, `resolve`, `reopen`), `delete_comment`, `delete_thread`, `wait`, `approvals`, `share`, `state`, and `files`.
- **Level-triggered `wait` loop:** Polls PostgreSQL cleanly across PgBouncer transaction pools and multi-replica deployments without session-bound `LISTEN/NOTIFY`, re-checks access on every poll, enforces bounded response payloads (50 comments / 40,000 chars), and guards `resolve` with `last_seen_comment` conflict detection (`thread_changed`) so late human feedback is never silently buried.

---

## External Guest Links (`/g/:token`)

Item owners (never agents) can mint time-limited external guest links (1–90 days) with optional visual watermarks and download blocking:

- PostgreSQL stores only the SHA-256 digest of each opaque guest token (`ahg_*` or `ahgp_*`, 256 bits of entropy).
- Unknown, expired, revoked, or deleted links return a uniform HTTP `404`.
- HTML artifacts render strictly in **static zero-JS mode**; PDFs render inline; eligible DOCX/XLSX items render server-generated inline PDF previews when DWS conversions are enabled.
- Guest responses expose zero organization directory data, zero internal comments, and zero version history.

Existing guest links follow the current version. For HTML only, an owner can choose **Pin approved vN**. Creation uses `POST /api/items/:id/guests/pinned` with the invitation fields and exact current `version_id`. Under the item lock, another person must have approved this version and no review can be pending or requesting changes. The version and title stay fixed through new drafts, renames and restores.

A new pending request alone does not interrupt access. Each change request or withdrawal pauses all active pins on that version and disqualifies earlier approvals for guest pinning, even if no link exists yet. The approval audit records the decision. Guests see the ordinary unavailable response. A fresh independent approval after the latest objection and no outstanding change requests are required for both new pins and resumption. Reopening or cancelling a request cannot make an older approval count. Only the owner in person can resume a specific link. A pending review can coexist with a resume but blocks creation. Expiration and revocation remain final.

The owner list reports `pinnable_version_id` and per-link `can_resume` without reviewer details. The server checks eligibility again under the item lock. The same lock orders review writes, including those from an older server. A trigger maintains `guest_stale_approvals` in the decision transaction, independent of transaction timestamps. An assigned reviewer whose earlier approval no longer counts can explicitly approve again in the review panel. That action clears only their marker on that version. Resumption is audited separately. The markers themselves leave internal approval records and revision counts unchanged.

The additive migration leaves existing rows unpinned and enforces a same-item foreign key for new pins. Previously contested versions need a new sign-off for pinning if a change request is still present or recorded in the approval audit. Older timestamps cannot prove decision order under contention. Uncontested approvals remain eligible. A separate creation route and `ahgp_` token prefix prevent an older server from accidentally issuing or interpreting a pin as a latest-version link. Pinned links will be unavailable on an older server until it is upgraded. Retain the migrated schema if rolling back the application.

---

## Optional Nutrient DWS Integration

NuDocs Hub 0.1.4 uses the browser’s read-only PDF viewer. Word and Excel files are available as original downloads. No Nutrient Web SDK is needed for the source install, tests or runtime. The server will not create Viewer sessions or start Viewer maintenance for this build. The server-side conversions below operate independently.

- **Renditions:** With a key, the self-hosted stack enables DWS renditions by default. Local evaluation requires explicit opt-in with `DWS_RENDITIONS=1`. Renditions are available for Markdown extraction, PDF snapshots, and PNG cover thumbnails on allowed data classes (`working` by default; `customer` is always refused). See [docs/NUTRIENT-DWS.md](./NUTRIENT-DWS.md).
