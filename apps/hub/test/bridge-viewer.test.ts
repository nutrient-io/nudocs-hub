// The `viewer` capability through the hub's bridge endpoint (Milestone 6b, Option (a), D30):
// policy (`working` + `interactive` + owner approval), immediate revocation, `X-Hub-Viewer-Notice: 1`
// enforcement, strict `{name, email}` payload with zero role/id/org/token leakage, `bridge.viewer_read`
// audit deduplication (at most once per render, zero PII, release on failure, bounded eviction), and
// PgBouncer transaction-mode compatibility.
import { randomBytes } from "node:crypto";
import { BridgeDeadlineError, connect, type DbHandle, MemoryBlobStore } from "@artifact-hub/core";
import { BRIDGE_RENDER_HEADER, BRIDGE_VIEWER_NOTICE_HEADER, bridgeErrorBody } from "@artifact-hub/sandbox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { BRIDGE_VIEWER_READ_ROWS_MAX, BridgeService } from "../src/bridge.js";
import { loadConfig } from "../src/config.js";
import {
  APP_ORIGIN,
  baseEnv,
  devAgent,
  email,
  json,
  session,
  silentLog,
  useTestDatabase,
} from "./helpers.js";

const t = useTestDatabase();

// biome-ignore lint/suspicious/noExplicitAny: answers are JSON read back from the wire
type Json = any;

let hubPool: DbHandle | undefined;
let poolerPool: DbHandle | undefined;

function poolerUrl(direct: string): string {
  const pooler = new URL(
    process.env.TEST_PGBOUNCER_URL ?? "postgres://artifact_hub:artifact_hub@127.0.0.1:54330/artifact_hub",
  );
  pooler.pathname = new URL(direct).pathname;
  return pooler.toString();
}

beforeAll(async () => {
  await t.handle.sql`CREATE TABLE viewer_test_fail (render_id text PRIMARY KEY)`;
  await t.handle.sql`CREATE TABLE viewer_test_fail_once (render_id text PRIMARY KEY)`;
  await t.handle.sql`CREATE SEQUENCE viewer_test_once_seq START 1`;
  await t.handle.sql.unsafe(`
    CREATE FUNCTION viewer_test_audit_barrier() RETURNS trigger AS $$
    BEGIN
      IF NEW.action = 'bridge.viewer_read' THEN
        IF EXISTS (SELECT 1 FROM viewer_test_fail WHERE render_id = NEW.detail->>'renderId') THEN
          RAISE EXCEPTION 'injected failure of bridge.viewer_read';
        END IF;
        IF EXISTS (SELECT 1 FROM viewer_test_fail_once WHERE render_id = NEW.detail->>'renderId') THEN
          IF nextval('viewer_test_once_seq') = 1 THEN
            RAISE EXCEPTION 'injected first-attempt failure of bridge.viewer_read';
          END IF;
        END IF;
      END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql;
    CREATE TRIGGER viewer_test_audit_barrier BEFORE INSERT ON audit_events
      FOR EACH ROW EXECUTE FUNCTION viewer_test_audit_barrier();`);
  hubPool = connect(t.handle.url, { max: 20 });
  poolerPool = connect(poolerUrl(t.handle.url), { max: 4 });
});

afterAll(async () => {
  await hubPool?.close();
  await poolerPool?.close();
});

const PAGE = "<!doctype html><title>Viewer</title><p>Hello</p><script>void 0</script>";

function viewerHub(env: Record<string, string> = {}, opts: { db?: DbHandle["db"] } = {}) {
  const config = loadConfig(
    baseEnv({
      ORG_NAME: `org-viewer-${randomBytes(4).toString("hex")}`,
      BRIDGE_RATE_MAX_CALLS: "100000",
      BRIDGE_WRITE_RATE_MAX_CALLS: "100000",
      ...env,
    }),
  );
  const bridge = new BridgeService(config);
  const blobs = new MemoryBlobStore();
  const app = createApp({
    config,
    db: opts.db ?? (hubPool as DbHandle).db,
    blobs,
    log: silentLog,
    bridge,
  });
  return { app, bridge, blobs, config };
}

const req = (hub: ReturnType<typeof viewerHub>, path: string, init: RequestInit = {}) =>
  hub.app.request(new Request(`${APP_ORIGIN}${path}`, init));

const callBody = (method: string, params: Record<string, unknown> = {}) =>
  JSON.stringify({ hub: "call", v: 2, id: "0123456789abcdef", method, params });

async function signInAs(hub: ReturnType<typeof viewerHub>, addr: string, displayName: string) {
  expect((await req(hub, "/api/me", { headers: session(addr) })).status).toBe(200);
  await t.handle.sql`UPDATE users SET display_name = ${displayName} WHERE email = ${addr}`;
  const [u] = await t.handle.sql<{ id: string }[]>`SELECT id FROM users WHERE email = ${addr}`;
  return { email: addr, name: displayName, id: u?.id ?? "" };
}

async function publishHtml(
  hub: ReturnType<typeof viewerHub>,
  ownerEmail: string,
  capabilities: string[],
  dataClass: "working" | "confidential" = "working",
) {
  const res = await req(
    hub,
    "/api/items",
    json(
      "POST",
      { kind: "html", title: "Viewer Page", html: PAGE, data_class: dataClass, capabilities },
      session(ownerEmail),
    ),
  );
  expect(res.status, await res.clone().text()).toBe(201);
  const b = (await res.json()) as Json;
  return { itemId: b.item.id as string, versionId: b.version.id as string };
}

async function renderHtml(hub: ReturnType<typeof viewerHub>, userEmail: string, itemId: string) {
  const res = await req(hub, `/api/items/${itemId}/versions/current/render`, { headers: session(userEmail) });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as Json;
}

async function callBridge(
  hub: ReturnType<typeof viewerHub>,
  userEmail: string,
  item: { itemId: string; versionId: string },
  renderId: string,
  body: string,
  extraHeaders: Record<string, string> = {},
) {
  const res = await req(hub, `/api/items/${item.itemId}/versions/${item.versionId}/bridge`, {
    method: "POST",
    headers: {
      ...session(userEmail),
      "Content-Type": "application/json",
      [BRIDGE_RENDER_HEADER]: renderId,
      ...extraHeaders,
    },
    body,
  });
  return { status: res.status, text: await res.text() };
}

describe("viewer.get: approval, revocation, data class/mode policy, and X-Hub-Viewer-Notice", () => {
  it("enforces declaration, owner approval before notice header, strict {name, email} output per caller, and immediate revocation", async () => {
    const hub = viewerHub();
    const owner = await signInAs(hub, email("clara"), "Clara Vance");
    const editor = await signInAs(hub, email("mateo"), "Mateo Silva");
    const viewer = await signInAs(hub, email("nadia"), "Nadia Okafor");

    // 1. Undeclared viewer -> not_declared (with or without notice header).
    const plain = await publishHtml(hub, owner.email, []);
    const plainRender = await renderHtml(hub, owner.email, plain.itemId);
    for (const headers of [{}, { [BRIDGE_VIEWER_NOTICE_HEADER]: "1" }] as Record<string, string>[]) {
      const res = await callBridge(
        hub,
        owner.email,
        plain,
        plainRender.render_id,
        callBody("viewer.get"),
        headers,
      );
      expect(res.status).toBe(403);
      expect(JSON.parse(res.text)).toEqual({ ok: false, error: bridgeErrorBody("not_declared", "viewer") });
    }

    // 2. Declared viewer, unapproved -> not_approved (even without notice header: policy comes first).
    const item = await publishHtml(hub, owner.email, ["viewer"]);
    expect(
      (
        await req(
          hub,
          `/api/items/${item.itemId}/share`,
          json(
            "POST",
            {
              people: [
                { email: editor.email, role: "editor" },
                { email: viewer.email, role: "viewer" },
              ],
            },
            session(owner.email),
          ),
        )
      ).status,
    ).toBe(200);
    const unapprovedRender = await renderHtml(hub, owner.email, item.itemId);
    expect(unapprovedRender.capabilities).toEqual([]);
    for (const headers of [{}, { [BRIDGE_VIEWER_NOTICE_HEADER]: "1" }] as Record<string, string>[]) {
      const res = await callBridge(
        hub,
        owner.email,
        item,
        unapprovedRender.render_id,
        callBody("viewer.get"),
        headers,
      );
      expect(res.status).toBe(403);
      expect(JSON.parse(res.text)).toEqual({ ok: false, error: bridgeErrorBody("not_approved", "viewer") });
    }

    // 3. Owner approves viewer -> X-Hub-Viewer-Notice: 1 required; missing/bad header -> not_effective.
    const approved = await req(
      hub,
      `/api/items/${item.itemId}/capabilities`,
      json("PUT", { approve: ["viewer"] }, session(owner.email)),
    );
    expect(approved.status).toBe(200);

    const ownerRender = await renderHtml(hub, owner.email, item.itemId);
    expect(ownerRender.capabilities).toEqual(["viewer"]);

    for (const badHeaders of [
      {},
      { [BRIDGE_VIEWER_NOTICE_HEADER]: "" },
      { [BRIDGE_VIEWER_NOTICE_HEADER]: "0" },
      { [BRIDGE_VIEWER_NOTICE_HEADER]: "true" },
      { [BRIDGE_VIEWER_NOTICE_HEADER]: "2" },
    ] as Record<string, string>[]) {
      const res = await callBridge(
        hub,
        owner.email,
        item,
        ownerRender.render_id,
        callBody("viewer.get"),
        badHeaders,
      );
      expect(res.status, JSON.stringify(badHeaders)).toBe(403);
      expect(JSON.parse(res.text)).toEqual({ ok: false, error: bridgeErrorBody("not_effective", "viewer") });
      expect(res.text).not.toContain(owner.name);
      expect(res.text).not.toContain(owner.email);
    }

    // 4. With X-Hub-Viewer-Notice: 1, owner, editor, and viewer each get strictly their own {name, email}.
    const editorRender = await renderHtml(hub, editor.email, item.itemId);
    const viewerRender = await renderHtml(hub, viewer.email, item.itemId);
    const people = [
      { who: owner, renderId: ownerRender.render_id as string },
      { who: editor, renderId: editorRender.render_id as string },
      { who: viewer, renderId: viewerRender.render_id as string },
    ];
    for (const { who, renderId } of people) {
      const res = await callBridge(hub, who.email, item, renderId, callBody("viewer.get"), {
        [BRIDGE_VIEWER_NOTICE_HEADER]: "1",
      });
      expect(res.status).toBe(200);
      const parsed = JSON.parse(res.text) as Json;
      expect(parsed).toEqual({ ok: true, result: { name: who.name, email: who.email } });
      expect(Object.keys(parsed.result).sort()).toEqual(["email", "name"]);
      expect(res.text).not.toContain(who.id);
      expect(res.text).not.toContain("owner");
      expect(res.text).not.toContain("editor");
      expect(res.text).not.toContain("viewer");
      expect(res.text).not.toContain("org_");
      for (const other of people) {
        if (other.who.id === who.id) continue;
        expect(res.text).not.toContain(other.who.name);
        expect(res.text).not.toContain(other.who.email);
      }
    }

    // 5. Invalid params rejected with 400 invalid_params.
    const badParams = await callBridge(
      hub,
      owner.email,
      item,
      ownerRender.render_id,
      callBody("viewer.get", { extra: 1 }),
      { [BRIDGE_VIEWER_NOTICE_HEADER]: "1" },
    );
    expect(badParams.status).toBe(400);
    expect(JSON.parse(badParams.text)).toEqual({ ok: false, error: bridgeErrorBody("invalid_params") });

    // 6. Agent refused.
    const agent = devAgent(owner.email, ["read", "publish", "share"]);
    const agentRes = await req(hub, `/api/cli/items/${item.itemId}/versions/${item.versionId}/bridge`, {
      method: "POST",
      headers: {
        ...agent,
        "Content-Type": "application/json",
        [BRIDGE_RENDER_HEADER]: ownerRender.render_id,
        [BRIDGE_VIEWER_NOTICE_HEADER]: "1",
      },
      body: callBody("viewer.get"),
    });
    expect(agentRes.status).toBe(403);

    // 7. Immediate revocation on the existing render: next viewer.get returns not_approved.
    const revoked = await req(
      hub,
      `/api/items/${item.itemId}/capabilities`,
      json("PUT", { revoke: ["viewer"] }, session(owner.email)),
    );
    expect(revoked.status).toBe(200);
    const afterRevoke = await callBridge(
      hub,
      viewer.email,
      item,
      viewerRender.render_id,
      callBody("viewer.get"),
      {
        [BRIDGE_VIEWER_NOTICE_HEADER]: "1",
      },
    );
    expect(afterRevoke.status).toBe(403);
    expect(JSON.parse(afterRevoke.text)).toEqual({
      ok: false,
      error: bridgeErrorBody("not_approved", "viewer"),
    });
    expect(afterRevoke.text).not.toContain(viewer.name);
    expect(afterRevoke.text).not.toContain(viewer.email);
  });

  it("enforces working + interactive policy: confidential interactive and working static are not_effective", async () => {
    const hub = viewerHub();
    const owner = await signInAs(hub, email("owner"), "Daria Novak");

    // Confidential with interactive opt-in: cannot approve viewer, viewer.get is not_effective.
    const conf = await publishHtml(hub, owner.email, ["viewer"], "confidential");
    expect(
      (
        await req(
          hub,
          `/api/items/${conf.itemId}/render-mode`,
          json("PUT", { interactive: true }, session(owner.email)),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await req(
          hub,
          `/api/items/${conf.itemId}/capabilities`,
          json("PUT", { approve: ["viewer"] }, session(owner.email)),
        )
      ).status,
    ).toBe(400);
    const confRender = await renderHtml(hub, owner.email, conf.itemId);
    expect(confRender.mode).toBe("interactive");
    expect(confRender.capabilities).toEqual([]);
    const confCall = await callBridge(hub, owner.email, conf, confRender.render_id, callBody("viewer.get"), {
      [BRIDGE_VIEWER_NOTICE_HEADER]: "1",
    });
    expect(confCall.status).toBe(403);
    expect(JSON.parse(confCall.text)).toEqual({
      ok: false,
      error: bridgeErrorBody("not_effective", "viewer"),
    });

    // Confidential without scripts (static mode): cannot approve viewer, render is static with no effective capabilities,
    // and its render_id cannot invoke the bridge at all (403 render_required).
    const confStatic = await publishHtml(hub, owner.email, ["viewer"], "confidential");
    expect(
      (
        await req(
          hub,
          `/api/items/${confStatic.itemId}/capabilities`,
          json("PUT", { approve: ["viewer"] }, session(owner.email)),
        )
      ).status,
    ).toBe(400);
    const staticRender = await renderHtml(hub, owner.email, confStatic.itemId);
    expect(staticRender.mode).toBe("static");
    expect(staticRender.capabilities).toEqual([]);
    const onStatic = await callBridge(
      hub,
      owner.email,
      confStatic,
      staticRender.render_id,
      callBody("viewer.get"),
      { [BRIDGE_VIEWER_NOTICE_HEADER]: "1" },
    );
    expect(onStatic.status).toBe(403);
    expect(JSON.parse(onStatic.text)).toEqual({
      error: {
        code: "render_required",
        message: "the call names no render of this item and version for you",
      },
    });
  });
});

describe("bridge.viewer_read audit deduplication, failure release, bounded eviction, and PgBouncer", () => {
  it("writes bridge.viewer_read at most once per render with zero PII, once per new render, and releases reservation on failure", async () => {
    const hub = viewerHub();
    const owner = await signInAs(hub, email("owner"), "Elias Thorne");
    const item = await publishHtml(hub, owner.email, ["viewer"]);

    // Render 1: fails while unapproved (must not keep reservation), then succeeds after approval.
    const r1 = await renderHtml(hub, owner.email, item.itemId);
    const denied = await callBridge(hub, owner.email, item, r1.render_id, callBody("viewer.get"), {
      [BRIDGE_VIEWER_NOTICE_HEADER]: "1",
    });
    expect(denied.status).toBe(403);

    expect(
      (
        await req(
          hub,
          `/api/items/${item.itemId}/capabilities`,
          json("PUT", { approve: ["viewer"] }, session(owner.email)),
        )
      ).status,
    ).toBe(200);

    // Inject a DB failure on bridge.viewer_read insert for r1: transaction rolls back, reservation is released.
    await t.handle.sql`INSERT INTO viewer_test_fail (render_id) VALUES (${r1.render_id})`;
    const failed = await callBridge(hub, owner.email, item, r1.render_id, callBody("viewer.get"), {
      [BRIDGE_VIEWER_NOTICE_HEADER]: "1",
    });
    expect(failed.status).toBe(500);
    await t.handle.sql`DELETE FROM viewer_test_fail WHERE render_id = ${r1.render_id}`;

    // Now call viewer.get 5 times on r1: all succeed, and exactly ONE bridge.viewer_read row is written.
    for (let i = 0; i < 5; i++) {
      const ok = await callBridge(hub, owner.email, item, r1.render_id, callBody("viewer.get"), {
        [BRIDGE_VIEWER_NOTICE_HEADER]: "1",
      });
      expect(ok.status, `call ${i + 1}`).toBe(200);
      expect(JSON.parse(ok.text)).toEqual({ ok: true, result: { name: owner.name, email: owner.email } });
    }

    // Render 2: gets its own single bridge.viewer_read row.
    const r2 = await renderHtml(hub, owner.email, item.itemId);
    for (let i = 0; i < 3; i++) {
      const ok = await callBridge(hub, owner.email, item, r2.render_id, callBody("viewer.get"), {
        [BRIDGE_VIEWER_NOTICE_HEADER]: "1",
      });
      expect(ok.status).toBe(200);
    }

    const rows = await t.handle.sql<
      {
        action: string;
        outcome: string;
        actor_user_id: string;
        version_id: string;
        detail: Record<string, unknown>;
      }[]
    >`SELECT action, outcome, actor_user_id, version_id, detail
      FROM audit_events
      WHERE item_id = ${item.itemId} AND action = 'bridge.viewer_read'
      ORDER BY at ASC, id ASC`;
    expect(rows).toEqual([
      {
        action: "bridge.viewer_read",
        outcome: "allowed",
        actor_user_id: owner.id,
        version_id: item.versionId,
        detail: { method: "viewer.get", renderId: r1.render_id },
      },
      {
        action: "bridge.viewer_read",
        outcome: "allowed",
        actor_user_id: owner.id,
        version_id: item.versionId,
        detail: { method: "viewer.get", renderId: r2.render_id },
      },
    ]);
    // Zero PII in audit detail.
    const serialized = JSON.stringify(rows.map((r) => r.detail));
    expect(serialized).not.toContain(owner.name);
    expect(serialized).not.toContain(owner.email);
  });

  it("coalesces concurrent reservations, never drops auditing when pending fills up, and evicts oldest kept at cap", async () => {
    const config = loadConfig(baseEnv());
    const service = new BridgeService(config);

    // 1. Concurrent waiter blocks while pending, then re-audits if the first reservation releases.
    const first = await service.reserveViewerRead("aud_transient");
    expect(first.audit).toBe(true);
    let waiterResolved = false;
    const waiterPromise = service.reserveViewerRead("aud_transient").then((r) => {
      waiterResolved = true;
      return r;
    });
    await Promise.resolve();
    expect(waiterResolved).toBe(false);

    first.released();
    const second = await waiterPromise;
    expect(second.audit).toBe(true);

    // 2. Once confirmed kept, concurrent waiters proceed with audit: false.
    const afterKeptPromise = service.reserveViewerRead("aud_transient");
    second.kept();
    const afterKept = await afterKeptPromise;
    expect(afterKept.audit).toBe(false);

    // 3. Aborting a waiter's signal while pending rejects with BridgeDeadlineError.
    const held = await service.reserveViewerRead("aud_abort");
    const ac = new AbortController();
    const abortedWaiter = service.reserveViewerRead("aud_abort", ac.signal);
    ac.abort();
    await expect(abortedWaiter).rejects.toBeInstanceOf(BridgeDeadlineError);
    held.released();

    // 4. Even if BRIDGE_VIEWER_READ_ROWS_MAX distinct renders are simultaneously pending, an
    // additional render still audits (never silently dropped to audit: false).
    const pendingAll = [];
    for (let i = 0; i < BRIDGE_VIEWER_READ_ROWS_MAX; i++) {
      const r = await service.reserveViewerRead(`aud_pending_${i}`);
      expect(r.audit).toBe(true);
      pendingAll.push(r);
    }
    const pendingOverflow = await service.reserveViewerRead("aud_pending_overflow");
    expect(pendingOverflow.audit).toBe(true);
    pendingOverflow.released();
    for (const r of pendingAll) r.released();

    // 5. Fill to BRIDGE_VIEWER_READ_ROWS_MAX with kept entries.
    const serviceCap = new BridgeService(config);
    for (let i = 0; i < BRIDGE_VIEWER_READ_ROWS_MAX; i++) {
      const r = await serviceCap.reserveViewerRead(`aud_r_${i}`);
      expect(r.audit).toBe(true);
      r.kept();
    }
    // Duplicate of oldest while still within cap -> deduplicated.
    expect((await serviceCap.reserveViewerRead("aud_r_0")).audit).toBe(false);

    // A new render that fails/releases does not evict `aud_r_0`.
    const transientOverflow = await serviceCap.reserveViewerRead("aud_r_transient_overflow");
    expect(transientOverflow.audit).toBe(true);
    transientOverflow.released();
    expect((await serviceCap.reserveViewerRead("aud_r_0")).audit).toBe(false);

    // One more distinct render that commits evicts the oldest kept entry (`aud_r_0`) and audits.
    const overflow = await serviceCap.reserveViewerRead("aud_r_overflow");
    expect(overflow.audit).toBe(true);
    overflow.kept();

    // `aud_r_1` is still deduplicated; `aud_r_0` was evicted so it audits again if seen.
    expect((await serviceCap.reserveViewerRead("aud_r_1")).audit).toBe(false);
    const reseen = await serviceCap.reserveViewerRead("aud_r_0");
    expect(reseen.audit).toBe(true);
    reseen.kept();
  });

  it("never bypasses bridge.viewer_read auditing under concurrent viewer.get races", async () => {
    const hub = viewerHub();
    const owner = await signInAs(hub, email("raceowner"), "Klara Novak");
    const item = await publishHtml(hub, owner.email, ["viewer"]);
    expect(
      (
        await req(
          hub,
          `/api/items/${item.itemId}/capabilities`,
          json("PUT", { approve: ["viewer"] }, session(owner.email)),
        )
      ).status,
    ).toBe(200);

    // Race A: 6 concurrent viewer.get calls on a fresh render -> all 6 succeed and write exactly 1 row.
    const rBurst = await renderHtml(hub, owner.email, item.itemId);
    const burst = await Promise.all(
      Array.from({ length: 6 }, () =>
        callBridge(hub, owner.email, item, rBurst.render_id, callBody("viewer.get"), {
          [BRIDGE_VIEWER_NOTICE_HEADER]: "1",
        }),
      ),
    );
    for (const res of burst) {
      expect(res.status).toBe(200);
      expect(JSON.parse(res.text)).toEqual({ ok: true, result: { name: owner.name, email: owner.email } });
    }
    const burstRows = await t.handle.sql<{ id: string }[]>`
      SELECT id FROM audit_events
      WHERE item_id = ${item.itemId} AND action = 'bridge.viewer_read' AND detail->>'renderId' = ${rBurst.render_id}`;
    expect(burstRows).toHaveLength(1);

    // Race B: concurrent Promise.all where the first audit insert fails & rolls back (via non-transactional
    // sequence in viewer_test_audit_barrier). Waiters must NOT run read-only and skip auditing: the next
    // call audits and persists exactly 1 bridge.viewer_read row before any identity is delivered.
    const rFailOnce = await renderHtml(hub, owner.email, item.itemId);
    await t.handle.sql`SELECT setval('viewer_test_once_seq', 1, false)`;
    await t.handle.sql`INSERT INTO viewer_test_fail_once (render_id) VALUES (${rFailOnce.render_id})`;
    try {
      const raced = await Promise.all(
        Array.from({ length: 5 }, () =>
          callBridge(hub, owner.email, item, rFailOnce.render_id, callBody("viewer.get"), {
            [BRIDGE_VIEWER_NOTICE_HEADER]: "1",
          }),
        ),
      );
      const statuses = raced.map((r) => r.status).sort((a, b) => a - b);
      expect(statuses).toEqual([200, 200, 200, 200, 500]);
      for (const res of raced.filter((r) => r.status === 200)) {
        expect(JSON.parse(res.text)).toEqual({ ok: true, result: { name: owner.name, email: owner.email } });
      }
    } finally {
      await t.handle.sql`DELETE FROM viewer_test_fail_once WHERE render_id = ${rFailOnce.render_id}`;
    }
    const failOnceRows = await t.handle.sql<{ id: string }[]>`
      SELECT id FROM audit_events
      WHERE item_id = ${item.itemId} AND action = 'bridge.viewer_read' AND detail->>'renderId' = ${rFailOnce.render_id}`;
    expect(failOnceRows).toHaveLength(1);

    // Race C: Call 1 holds a pending reservation and fails gate / releases while Call 2 is already in
    // flight. Call 2 must await Call 1's settlement and persist the audit row when Call 1 releases.
    const rGateRace = await renderHtml(hub, owner.email, item.itemId);
    const pendingCall1 = await hub.bridge.reserveViewerRead(rGateRace.render_id);
    expect(pendingCall1.audit).toBe(true);
    let call2Done = false;
    const call2Promise = callBridge(hub, owner.email, item, rGateRace.render_id, callBody("viewer.get"), {
      [BRIDGE_VIEWER_NOTICE_HEADER]: "1",
    }).then((res) => {
      call2Done = true;
      return res;
    });
    // Give Call 2 time to reach reserveViewerRead; it must wait rather than bypassing auditing.
    await new Promise((r) => setTimeout(r, 30));
    expect(call2Done).toBe(false);
    pendingCall1.released();

    const call2Res = await call2Promise;
    expect(call2Res.status).toBe(200);
    expect(JSON.parse(call2Res.text)).toEqual({ ok: true, result: { name: owner.name, email: owner.email } });
    const gateRaceRows = await t.handle.sql<{ id: string }[]>`
      SELECT id FROM audit_events
      WHERE item_id = ${item.itemId} AND action = 'bridge.viewer_read' AND detail->>'renderId' = ${rGateRace.render_id}`;
    expect(gateRaceRows).toHaveLength(1);
  });

  it("works cleanly through PgBouncer in transaction mode for both audited and deduplicated calls", async () => {
    const hub = viewerHub({}, { db: (poolerPool as DbHandle).db });
    const owner = await signInAs(hub, email("owner"), "Freya Lind");
    const item = await publishHtml(hub, owner.email, ["viewer"]);
    expect(
      (
        await req(
          hub,
          `/api/items/${item.itemId}/capabilities`,
          json("PUT", { approve: ["viewer"] }, session(owner.email)),
        )
      ).status,
    ).toBe(200);
    const render = await renderHtml(hub, owner.email, item.itemId);
    const first = await callBridge(hub, owner.email, item, render.render_id, callBody("viewer.get"), {
      [BRIDGE_VIEWER_NOTICE_HEADER]: "1",
    });
    const second = await callBridge(hub, owner.email, item, render.render_id, callBody("viewer.get"), {
      [BRIDGE_VIEWER_NOTICE_HEADER]: "1",
    });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(JSON.parse(first.text)).toEqual({ ok: true, result: { name: owner.name, email: owner.email } });
    expect(JSON.parse(second.text)).toEqual({ ok: true, result: { name: owner.name, email: owner.email } });
  });
});
