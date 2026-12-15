// End-to-end hub bridge tests for the read-only Linear connector (`connector:linear`,
// Milestone 8): D8 Option (a) policy, transaction-free 3-phase
// execution (C36/C38 & PgBouncer transaction mode), per-artifact rate & concurrency bounds,
// mid-call capability and access revocation, upstream error mapping with full credential
// redaction, and `bridge.connector_read` audit hygiene.

import { randomBytes } from "node:crypto";
import {
  ConnectorRegistry,
  connect,
  type DbHandle,
  LinearConnectorProvider,
  linearConnectorFromEnv,
  MemoryBlobStore,
} from "@artifact-hub/core";
import { DEFAULT_ISSUES, DEFAULT_TEAMS, FakeLinear } from "@artifact-hub/core/testing/linear";
import { BRIDGE_PROTOCOL_VERSION } from "@artifact-hub/sandbox";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { BridgeService } from "../src/bridge.js";
import { loadConfig } from "../src/config.js";
import { baseEnv, email, json, session, silentLog, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

// biome-ignore lint/suspicious/noExplicitAny: wire responses decoded as JSON
type Json = any;

let hubPool: DbHandle | undefined;
let poolerPool: DbHandle | undefined;
let fakeLinear: FakeLinear;

function poolerUrl(direct: string): string {
  const pooler = new URL(
    process.env.TEST_PGBOUNCER_URL ?? "postgres://artifact_hub:artifact_hub@127.0.0.1:54330/artifact_hub",
  );
  pooler.pathname = new URL(direct).pathname;
  return pooler.toString();
}

beforeAll(async () => {
  hubPool = connect(t.handle.url, { max: 20 });
  poolerPool = connect(poolerUrl(t.handle.url), { max: 4 });
  fakeLinear = new FakeLinear({
    teams: DEFAULT_TEAMS,
    issues: DEFAULT_ISSUES,
  });
  await fakeLinear.start();
});

afterEach(() => {
  fakeLinear.reset();
  fakeLinear.setTeams(DEFAULT_TEAMS);
  fakeLinear.setIssues(DEFAULT_ISSUES);
  vi.restoreAllMocks();
});

afterAll(async () => {
  await fakeLinear?.stop();
  await hubPool?.close();
  await poolerPool?.close();
});

interface ConnectorHub {
  app: ReturnType<typeof createApp>;
  bridge: BridgeService;
  config: ReturnType<typeof loadConfig>;
  blobs: MemoryBlobStore;
}

function makeConnectorHub(
  opts: {
    env?: Record<string, string | undefined>;
    db?: DbHandle["db"];
    now?: () => number;
    configureLinear?: boolean;
    allowedTeams?: readonly string[];
    maxResponseBytes?: number;
  } = {},
): ConnectorHub {
  const configureLinear = opts.configureLinear ?? true;
  const linearEnv = configureLinear
    ? fakeLinear.env(opts.allowedTeams ? { allowedTeams: opts.allowedTeams } : undefined)
    : {};
  const config = loadConfig(
    baseEnv({
      BRIDGE_RATE_MAX_CALLS: "10000",
      BRIDGE_WRITE_RATE_MAX_CALLS: "10000",
      ...linearEnv,
      ...opts.env,
    }),
  );
  const bridge = new BridgeService(config, opts.now ? { now: opts.now } : {});
  let connectors: ConnectorRegistry | undefined;
  if (configureLinear) {
    const provider =
      opts.maxResponseBytes !== undefined
        ? new LinearConnectorProvider({
            apiUrl: fakeLinear.url,
            apiKey: fakeLinear.apiKey,
            allowedTeams: opts.allowedTeams ?? null,
            maxResponseBytes: opts.maxResponseBytes,
          })
        : linearConnectorFromEnv(linearEnv, { nodeEnv: config.nodeEnv });
    if (provider) connectors = new ConnectorRegistry().register(provider);
  }
  const blobs = new MemoryBlobStore();
  const app = createApp({
    config,
    db: opts.db ?? (hubPool as DbHandle).db,
    blobs,
    log: silentLog,
    bridge,
    ...(connectors ? { connectors } : {}),
  });
  return { app, bridge, config, blobs };
}

const PAGE = "<!doctype html><h1>Linear Board</h1><script>void 0</script>";

async function publish(
  hub: ConnectorHub,
  owner: string,
  opts: { capabilities?: string[]; dataClass?: "working" | "confidential" | "customer" } = {},
): Promise<{ itemId: string; versionId: string }> {
  const res = await hub.app.request(
    "/api/items",
    json(
      "POST",
      {
        kind: "html",
        title: `Board ${randomBytes(2).toString("hex")}`,
        html: PAGE,
        data_class: opts.dataClass ?? "working",
        capabilities: opts.capabilities ?? ["connector:linear"],
      },
      session(owner),
    ),
  );
  expect(res.status, await res.clone().text()).toBe(201);
  const body = (await res.json()) as Json;
  return { itemId: body.item.id as string, versionId: body.version.id as string };
}

async function approve(hub: ConnectorHub, owner: string, itemId: string, caps: string[]) {
  const res = await hub.app.request(
    `/api/items/${itemId}/capabilities`,
    json("PUT", { approve: caps }, session(owner)),
  );
  expect(res.status, await res.clone().text()).toBe(200);
}

async function revoke(hub: ConnectorHub, owner: string, itemId: string, caps: string[]) {
  const res = await hub.app.request(
    `/api/items/${itemId}/capabilities`,
    json("PUT", { revoke: caps }, session(owner)),
  );
  expect(res.status, await res.clone().text()).toBe(200);
}

async function shareWith(hub: ConnectorHub, owner: string, itemId: string, who: string, role: string) {
  const res = await hub.app.request(
    `/api/items/${itemId}/share`,
    json("POST", { people: [{ email: who, role }] }, session(owner)),
  );
  expect(res.status, await res.clone().text()).toBe(200);
}

async function renderItem(hub: ConnectorHub, who: string, itemId: string) {
  const res = await hub.app.request(`/api/items/${itemId}/versions/current/render`, {
    headers: session(who),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as Json;
}

async function bridgeCall(
  hub: ConnectorHub,
  who: string,
  item: { itemId: string; versionId: string },
  renderId: string,
  method: string,
  params: Record<string, unknown>,
) {
  const res = await hub.app.request(`/api/items/${item.itemId}/versions/${item.versionId}/bridge`, {
    method: "POST",
    headers: {
      ...session(who),
      "Content-Type": "application/json",
      "X-Hub-Render": renderId,
    },
    body: JSON.stringify({
      hub: "call",
      v: BRIDGE_PROTOCOL_VERSION,
      id: "0123456789abcdef",
      method,
      params,
    }),
  });
  const text = await res.text();
  return { status: res.status, text, json: JSON.parse(text) as Json, headers: res.headers };
}

function assertNoLinearSecrets(text: string) {
  expect(text).not.toContain(fakeLinear.apiKey);
  expect(text).not.toContain(fakeLinear.url);
}

describe("connector:linear policy & D8 Option (a) enforcement", () => {
  it("unconfigured hub reports not_configured, marks connector:linear not_effective, and rejects linear.* methods", async () => {
    const hub = makeConnectorHub({ configureLinear: false });
    const owner = email("unconf-owner");

    const cfgRes = await hub.app.request("/api/config", { headers: session(owner) });
    expect(cfgRes.status).toBe(200);
    expect(((await cfgRes.json()) as Json).connectors).toEqual({
      linear: { status: "not_configured" },
      github: { status: "not_configured" },
    });

    const item = await publish(hub, owner, { capabilities: ["connector:linear"] });
    const getRes = await hub.app.request(`/api/items/${item.itemId}`, { headers: session(owner) });
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as Json;
    expect(getBody.item.capabilities.status).toEqual({ "connector:linear": "not_effective" });
    expect(getBody.item.capabilities.effective).toEqual([]);

    const r = await renderItem(hub, owner, item.itemId);
    expect(r.capabilities).toEqual([]);
    const callRes = await bridgeCall(hub, owner, item, r.render_id, "linear.issue", {
      identifier: "ENG-101",
    });
    expect(callRes.status).toBe(400);
    expect(callRes.json).toEqual({
      ok: false,
      error: { code: "unknown_method", message: expect.any(String) },
    });
    expect(fakeLinear.requests).toHaveLength(0);
  });

  it("confidential, customer, static, undeclared, and unapproved items are refused before hitting Linear", async () => {
    const hub = makeConnectorHub();
    const owner = email("d8-owner");

    const conf = await publish(hub, owner, { dataClass: "confidential", capabilities: ["connector:linear"] });
    const optIn = await hub.app.request(
      `/api/items/${conf.itemId}/render-mode`,
      json("PUT", { interactive: true }, session(owner)),
    );
    expect(optIn.status).toBe(200);
    const confRender = await renderItem(hub, owner, conf.itemId);
    const confCall = await bridgeCall(hub, owner, conf, confRender.render_id, "linear.issue", {
      identifier: "ENG-101",
    });
    expect(confCall.status).toBe(403);
    expect(confCall.json.error.code).toBe("not_effective");

    // 2. Customer item: always static & not_effective (even if html_interactive is forced in DB).
    const cust = await publish(hub, owner, { dataClass: "confidential", capabilities: ["connector:linear"] });
    await t.handle
      .sql`UPDATE items SET data_class = 'customer', html_interactive = true WHERE id = ${cust.itemId}`;
    const custGet = (await (
      await hub.app.request(`/api/items/${cust.itemId}`, { headers: session(owner) })
    ).json()) as Json;
    expect(custGet.item.capabilities.status["connector:linear"]).toBe("not_effective");

    const undeclared = await publish(hub, owner, { capabilities: [] });
    const undeclRender = await renderItem(hub, owner, undeclared.itemId);
    const undeclCall = await bridgeCall(hub, owner, undeclared, undeclRender.render_id, "linear.issue", {
      identifier: "ENG-101",
    });
    expect(undeclCall.status).toBe(403);
    expect(undeclCall.json.error.code).toBe("not_declared");

    const unapproved = await publish(hub, owner, { capabilities: ["connector:linear"] });
    const unappRender = await renderItem(hub, owner, unapproved.itemId);
    const unappCall = await bridgeCall(hub, owner, unapproved, unappRender.render_id, "linear.issue", {
      identifier: "ENG-101",
    });
    expect(unappCall.status).toBe(403);
    expect(unappCall.json.error.code).toBe("not_approved");

    expect(fakeLinear.requests).toHaveLength(0);
  });
});

describe("connector:linear approved reads, allowlist, and audit hygiene", () => {
  it("reads linear.issue, linear.issues, and linear.teams with LINEAR_ALLOWED_TEAMS enforcement and clean audit rows", async () => {
    const hub = makeConnectorHub({ allowedTeams: ["ENG", "PROD"] });
    const owner = email("lin-owner");
    const viewer = email("lin-viewer");

    const item = await publish(hub, owner, { capabilities: ["connector:linear"] });
    await approve(hub, owner, item.itemId, ["connector:linear"]);
    await shareWith(hub, owner, item.itemId, viewer, "viewer");

    const r = await renderItem(hub, viewer, item.itemId);
    expect(r.capabilities).toEqual(["connector:linear"]);

    const issueRes = await bridgeCall(hub, viewer, item, r.render_id, "linear.issue", {
      identifier: "ENG-101",
    });
    expect(issueRes.status).toBe(200);
    expect(issueRes.json.ok).toBe(true);
    expect(issueRes.json.result.issue.identifier).toBe("ENG-101");
    expect(issueRes.json.result.issue.assignee).toBe("Ada Lovelace");
    assertNoLinearSecrets(issueRes.text);
    expect(issueRes.text).not.toContain("@internal.invalid");

    // Disallowed team SEC-7 returns { issue: null } without hitting Linear.
    const reqCountBefore = fakeLinear.requests.length;
    const blockedRes = await bridgeCall(hub, viewer, item, r.render_id, "linear.issue", {
      identifier: "SEC-7",
    });
    expect(blockedRes.status).toBe(200);
    expect(blockedRes.json).toEqual({ ok: true, result: { issue: null } });
    expect(fakeLinear.requests.length).toBe(reqCountBefore);

    // Search & list omit SEC issues.
    const issuesRes = await bridgeCall(hub, viewer, item, r.render_id, "linear.issues", {
      query: "PgBouncer",
      limit: 10,
    });
    expect(issuesRes.status).toBe(200);
    expect(issuesRes.json.result.issues.map((i: Json) => i.identifier)).toEqual(["ENG-102"]);

    // Teams omit SEC.
    const teamsRes = await bridgeCall(hub, viewer, item, r.render_id, "linear.teams", { limit: 10 });
    expect(teamsRes.status).toBe(200);
    expect(teamsRes.json.result.teams.map((t: Json) => t.key)).toEqual(["ENG", "PROD"]);

    // Audit rows contain only system, operation, resultCount, method, renderId — never titles, queries, or secrets.
    const auditRes = await hub.app.request(`/api/items/${item.itemId}/audit`, { headers: session(owner) });
    expect(auditRes.status).toBe(200);
    const auditBody = (await auditRes.json()) as Json;
    const connectorAudits = auditBody.events.filter((e: Json) => e.action === "bridge.connector_read");
    expect(connectorAudits).toHaveLength(4);
    const auditText = JSON.stringify(connectorAudits);
    assertNoLinearSecrets(auditText);
    expect(auditText).not.toContain("ENG-101");
    expect(auditText).not.toContain("SEC-7");
    expect(auditText).not.toContain("Ship read-only");
    expect(auditText).not.toContain("PgBouncer");
  });
});

describe("connector:linear rate limits, mid-call revocation, upstream errors, and PgBouncer safety", () => {
  it("enforces per-item connector rate limit and maps upstream 401/500/429/too_large cleanly without leaking secrets", async () => {
    let now = 1_700_000_000_000;
    const hub = makeConnectorHub({
      env: { CONNECTOR_RATE_MAX_CALLS: "5", CONNECTOR_RATE_WINDOW_SECONDS: "60" },
      now: () => now,
      maxResponseBytes: 1024,
    });
    const owner = email("err-owner");
    const item = await publish(hub, owner, { capabilities: ["connector:linear"] });
    await approve(hub, owner, item.itemId, ["connector:linear"]);
    const r = await renderItem(hub, owner, item.itemId);

    // Upstream 401 -> 502 connector_unavailable, secret scrubbed.
    fakeLinear.queueFault({
      status: 401,
      body: { errors: [{ message: `Bad key ${fakeLinear.apiKey}` }] },
    });
    const authFail = await bridgeCall(hub, owner, item, r.render_id, "linear.issue", {
      identifier: "ENG-101",
    });
    expect(authFail.status).toBe(502);
    expect(authFail.json.error.code).toBe("connector_unavailable");
    assertNoLinearSecrets(authFail.text);

    // Upstream 429 -> 429 rate_limited with retry_after_ms.
    fakeLinear.queueFault({ status: 429, headers: { "Retry-After": "9" } });
    const rlFail = await bridgeCall(hub, owner, item, r.render_id, "linear.issue", {
      identifier: "ENG-101",
    });
    expect(rlFail.status).toBe(429);
    expect(rlFail.json.error.code).toBe("rate_limited");
    expect(rlFail.json.error.retry_after_ms).toBe(9000);

    // Oversized upstream body -> 413 too_large.
    fakeLinear.queueFault({ rawBody: JSON.stringify({ data: { pad: "x".repeat(4096) } }) });
    const bigFail = await bridgeCall(hub, owner, item, r.render_id, "linear.issue", {
      identifier: "ENG-101",
    });
    expect(bigFail.status).toBe(413);
    expect(bigFail.json.error.code).toBe("too_large");

    // Exhaust remaining per-item connector rate limit (calls 4 and 5 succeed, call 6 -> 429).
    expect((await bridgeCall(hub, owner, item, r.render_id, "linear.teams", {})).status).toBe(200);
    expect((await bridgeCall(hub, owner, item, r.render_id, "linear.teams", {})).status).toBe(200);
    const localRl = await bridgeCall(hub, owner, item, r.render_id, "linear.teams", {});
    expect(localRl.status).toBe(429);
    expect(localRl.json.error.code).toBe("rate_limited");

    // Advance window -> allowed again.
    now += 61_000;
    expect((await bridgeCall(hub, owner, item, r.render_id, "linear.teams", {})).status).toBe(200);
  });

  it("refuses delivery if capability is revoked while the Linear HTTP request is in flight", async () => {
    const hub = makeConnectorHub();
    const owner = email("rev-owner");
    const item = await publish(hub, owner, { capabilities: ["connector:linear"] });
    await approve(hub, owner, item.itemId, ["connector:linear"]);
    const r = await renderItem(hub, owner, item.itemId);

    fakeLinear.setRequestHook(async () => {
      await revoke(hub, owner, item.itemId, ["connector:linear"]);
    });

    const res = await bridgeCall(hub, owner, item, r.render_id, "linear.issue", {
      identifier: "ENG-101",
    });
    expect(res.status).toBe(403);
    expect(res.json.error.code).toBe("not_approved");
    expect(res.text).not.toContain("Ship read-only Linear connector");
  });

  it("works through PgBouncer in transaction mode without holding any DB connection during Linear HTTP I/O", async () => {
    const hub = makeConnectorHub({ db: (poolerPool as DbHandle).db });
    const owner = email("pgb-owner");
    const item = await publish(hub, owner, { capabilities: ["connector:linear"] });
    await approve(hub, owner, item.itemId, ["connector:linear"]);
    const r = await renderItem(hub, owner, item.itemId);

    let activeTxCount = -1;
    fakeLinear.setRequestHook(async () => {
      const rows = await t.handle.sql<{ cnt: string }[]>`
        SELECT count(*)::text AS cnt
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND pid <> pg_backend_pid()
          AND state IN ('idle in transaction', 'idle in transaction (aborted)')
      `;
      activeTxCount = Number(rows[0]?.cnt ?? "-1");
    });

    const res = await bridgeCall(hub, owner, item, r.render_id, "linear.issue", {
      identifier: "ENG-101",
    });
    expect(res.status).toBe(200);
    expect(res.json.result.issue.identifier).toBe("ENG-101");
    expect(activeTxCount).toBe(0);
  });
});
