// Hub integration tests for `connector:github`:
// - `/api/config` reports `connectors.github: { status: "ready" }` when configured and
//   `"not_configured"` otherwise, with zero token leakage.
// - Unapproved `connector:github` refuses bridge calls with `not_approved` (zero upstream calls).
// - Owner approves `connector:github` -> `github.pull`, `github.pulls`, `github.issues`, and
//   `github.runs` succeed for owner and shared viewer.
// - Allowlisted repo enforcement returns `{ pull: null }` for disallowed repos with zero upstream calls.
// - Metadata-only `bridge.connector_read` audit rows (`{ system: "github", operation, resultCount }`)
//   never contain repo names, PR titles, bodies, or tokens.
// - Revoking `connector:github` blocks subsequent calls immediately.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ConnectorRegistry, GitHubConnectorProvider } from "@artifact-hub/core";
import { BRIDGE_PROTOCOL_VERSION, BRIDGE_RENDER_HEADER } from "@artifact-hub/sandbox";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { email, type Hub, json, makeHub, session, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

// biome-ignore lint/suspicious/noExplicitAny: HTTP responses are parsed JSON from the wire
type Json = any;

const GH_TOKEN = "ghp_hubIntegrationSecretToken987654321";

let ghServer: Server;
let ghBaseUrl = "";
let ghHits = 0;

beforeAll(async () => {
  ghServer = createServer((req, res) => {
    ghHits++;
    const url = req.url ?? "";
    if (url === "/repos/example-org/nudocs-hub/pulls/108") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          number: 108,
          title: "SecretPRTitle",
          state: "closed",
          draft: false,
          merged: true,
          user: { login: "jrhyne" },
          head: { ref: "feat" },
          base: { ref: "main" },
          labels: [{ name: "ux" }],
          additions: 10,
          deletions: 2,
          changed_files: 1,
          created_at: "2026-11-30T16:00:00Z",
          updated_at: "2026-11-30T17:00:00Z",
          merged_at: "2026-11-30T17:00:00Z",
          html_url: "https://github.com/example-org/nudocs-hub/pull/108",
          body: "Sensitive PR body text",
        }),
      );
      return;
    }
    if (url.startsWith("/repos/example-org/nudocs-hub/pulls?")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify([
          {
            number: 113,
            title: "Sprint 1",
            state: "open",
            draft: false,
            user: { login: "jrhyne" },
            head: { ref: "sprint1" },
            base: { ref: "main" },
            labels: [],
            created_at: "2026-11-30T18:00:00Z",
            updated_at: "2026-11-30T18:00:00Z",
            html_url: "https://github.com/example-org/nudocs-hub/pull/113",
            body: null,
          },
        ]),
      );
      return;
    }
    if (url.startsWith("/repos/example-org/nudocs-hub/issues?")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify([
          {
            number: 7,
            title: "Track metrics",
            state: "open",
            user: { login: "samira" },
            assignees: [],
            labels: [{ name: "roadmap" }],
            comments: 1,
            created_at: "2026-11-30T12:00:00Z",
            updated_at: "2026-11-30T12:00:00Z",
            html_url: "https://github.com/example-org/nudocs-hub/issues/7",
            body: "Track usage",
          },
        ]),
      );
      return;
    }
    if (url.startsWith("/repos/example-org/nudocs-hub/actions/runs?")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          workflow_runs: [
            {
              id: 9991,
              run_number: 50,
              name: "CI",
              event: "push",
              status: "completed",
              conclusion: "success",
              head_branch: "main",
              head_sha: "abcdef1234567890",
              actor: { login: "jrhyne" },
              created_at: "2026-11-30T18:00:00Z",
              updated_at: "2026-11-30T18:10:00Z",
              html_url: "https://github.com/example-org/nudocs-hub/actions/runs/9991",
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: "Not Found" }));
  });
  await new Promise<void>((resolve) => ghServer.listen(0, "127.0.0.1", resolve));
  const addr = ghServer.address() as AddressInfo;
  ghBaseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => ghServer.close(() => resolve()));
});

beforeEach(() => {
  ghHits = 0;
});

function makeGitHubHub(): Hub {
  const provider = new GitHubConnectorProvider({
    token: GH_TOKEN,
    apiUrl: ghBaseUrl,
    allowedRepos: ["example-org/*"],
  });
  const connectors = new ConnectorRegistry().register(provider);
  return makeHub(t.db, {}, { connectors });
}

async function bridgeCall(
  hub: Hub,
  userEmail: string,
  item: { itemId: string; versionId: string; renderId: string },
  method: string,
  params: Record<string, unknown>,
) {
  const res = await hub.app.request(`/api/items/${item.itemId}/versions/${item.versionId}/bridge`, {
    method: "POST",
    headers: {
      ...session(userEmail),
      "Content-Type": "application/json",
      [BRIDGE_RENDER_HEADER]: item.renderId,
    },
    body: JSON.stringify({
      hub: "call",
      v: BRIDGE_PROTOCOL_VERSION,
      id: "0123456789abcdef",
      method,
      params,
    }),
  });
  return { status: res.status, body: (await res.json()) as Json };
}

describe("connector:github bridge capability (W2.2)", () => {
  it("reports readiness in /api/config, gates on owner approval, enforces allowlist, and audits metadata only", async () => {
    const hub = makeGitHubHub();
    const owner = email("gh-owner");
    const viewer = email("gh-viewer");

    const cfgRes = await hub.app.request("/api/config", { headers: session(owner) });
    expect(cfgRes.status).toBe(200);
    const cfgRaw = await cfgRes.text();
    expect(cfgRaw).not.toContain(GH_TOKEN);
    const cfg = JSON.parse(cfgRaw) as Json;
    expect(cfg.connectors.github).toEqual({ status: "ready" });

    // Publish HTML declaring connector:github.
    const pubRes = await hub.app.request(
      "/api/items",
      json(
        "POST",
        {
          kind: "html",
          title: "Release Dashboard",
          html: "<!doctype html><h1>Release Dashboard</h1><script>void 0</script>",
          data_class: "working",
          capabilities: ["connector:github"],
        },
        session(owner),
      ),
    );
    expect(pubRes.status).toBe(201);
    const pub = (await pubRes.json()) as Json;
    const itemId = pub.item.id as string;
    const versionId = pub.version.id as string;

    const renderRes = await hub.app.request(`/api/items/${itemId}/versions/current/render`, {
      headers: session(owner),
    });
    const renderId = ((await renderRes.json()) as Json).render_id as string;
    const ctxItem = { itemId, versionId, renderId };

    // Unapproved -> not_approved with zero upstream hits.
    const unapproved = await bridgeCall(hub, owner, ctxItem, "github.pull", {
      repo: "example-org/nudocs-hub",
      number: 108,
    });
    expect(unapproved.body).toMatchObject({ ok: false, error: { code: "not_approved" } });
    expect(ghHits).toBe(0);

    // Owner approves connector:github and shares with viewer.
    expect(
      (
        await hub.app.request(
          `/api/items/${itemId}/capabilities`,
          json("PUT", { approve: ["connector:github"] }, session(owner)),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await hub.app.request(
          `/api/items/${itemId}/share`,
          json("POST", { people: [{ email: viewer, role: "viewer" }] }, session(owner)),
        )
      ).status,
    ).toBe(200);

    const viewerRenderId = (
      (await (
        await hub.app.request(`/api/items/${itemId}/versions/current/render`, {
          headers: session(viewer),
        })
      ).json()) as Json
    ).render_id as string;
    const viewerItem = { itemId, versionId, renderId: viewerRenderId };

    // All 4 read-only methods succeed for the shared viewer.
    const pull = await bridgeCall(hub, viewer, viewerItem, "github.pull", {
      repo: "example-org/nudocs-hub",
      number: 108,
    });
    expect(pull.status).toBe(200);
    expect(pull.body.ok).toBe(true);
    expect(pull.body.result.pull.title).toBe("SecretPRTitle");

    const pulls = await bridgeCall(hub, viewer, viewerItem, "github.pulls", {
      repo: "example-org/nudocs-hub",
      state: "open",
    });
    expect(pulls.body.ok).toBe(true);
    expect(pulls.body.result.pulls).toHaveLength(1);

    const issues = await bridgeCall(hub, viewer, viewerItem, "github.issues", {
      repo: "example-org/nudocs-hub",
    });
    expect(issues.body.ok).toBe(true);
    expect(issues.body.result.issues).toHaveLength(1);

    const runs = await bridgeCall(hub, viewer, viewerItem, "github.runs", {
      repo: "example-org/nudocs-hub",
      branch: "main",
      status: "completed",
    });
    expect(runs.body.ok).toBe(true);
    expect(runs.body.result.runs).toHaveLength(1);

    // Disallowed repo returns pull: null without hitting upstream.
    const beforeDisallowed = ghHits;
    const disallowed = await bridgeCall(hub, viewer, viewerItem, "github.pull", {
      repo: "other-org/secret-repo",
      number: 1,
    });
    expect(disallowed.body).toEqual({ ok: true, result: { pull: null } });
    expect(ghHits).toBe(beforeDisallowed);

    // Audit rows contain metadata only (never repo name, PR title, body, or token).
    const auditRes = await hub.app.request(`/api/items/${itemId}/audit`, { headers: session(owner) });
    const auditBody = (await auditRes.json()) as Json;
    const reads = auditBody.events.filter((e: Json) => e.action === "bridge.connector_read");
    expect(reads).toHaveLength(5);
    const serialized = JSON.stringify(reads);
    expect(serialized).not.toContain("SecretPRTitle");
    expect(serialized).not.toContain("Sensitive PR body");
    expect(serialized).not.toContain("example-org");
    expect(serialized).not.toContain(GH_TOKEN);

    // Revoking connector:github blocks subsequent calls immediately.
    expect(
      (
        await hub.app.request(
          `/api/items/${itemId}/capabilities`,
          json("PUT", { revoke: ["connector:github"] }, session(owner)),
        )
      ).status,
    ).toBe(200);
    const afterRevoke = await bridgeCall(hub, viewer, viewerItem, "github.pulls", {
      repo: "example-org/nudocs-hub",
    });
    expect(afterRevoke.body).toMatchObject({ ok: false, error: { code: "not_approved" } });
  });
});
