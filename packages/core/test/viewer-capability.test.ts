// Unit and integration tests for the `viewer` capability:
// `viewer.get` parameter validation, fail-closed missing identity check, strict `{name, email}`
// output, and `runBridgeMethod` D30 scope isolation + `bridge.viewer_read` audit behavior.
import { describe, expect, it } from "vitest";
import {
  BRIDGE_MODULES,
  BridgeAccessDenied,
  BridgeError,
  type BridgeScope,
  createAgentToken,
  publishItem,
  resolveActor,
  resolveAgentToken,
  runBridgeMethod,
  type StateLimits,
  servedCapabilities,
  viewerBridgeModule,
} from "../src/index.js";
import { bytes, makeOrg, memoryDeps, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

const LIMITS: StateLimits = Object.freeze({
  maxValueBytes: 16384,
  maxKeys: 500,
  maxTotalBytes: 262144,
  maxAnswerBytes: 65280,
});

const viewerGet = (() => {
  const m = viewerBridgeModule.methods[0];
  if (!m || m.external) throw new Error("expected db-backed viewer.get method");
  return m;
})();

describe("viewerBridgeModule: registry and parameter validation", () => {
  it("registers capability `viewer` with one non-writing method `viewer.get` in BRIDGE_MODULES", () => {
    expect(viewerBridgeModule.capability).toBe("viewer");
    expect(viewerBridgeModule.methods.map((m) => [m.name, m.writes])).toEqual([["viewer.get", false]]);
    expect(Object.isFrozen(viewerBridgeModule)).toBe(true);
    expect(BRIDGE_MODULES).toContain(viewerBridgeModule);
    expect(servedCapabilities(BRIDGE_MODULES).has("viewer")).toBe(true);
  });

  it("viewer.get.parse accepts an empty plain object and rejects unknown keys or non-plain objects", () => {
    expect(viewerGet.parse({}, LIMITS)).toEqual({});
    expect(viewerGet.parse(Object.create(null) as Record<string, unknown>, LIMITS)).toEqual({});

    const withSymbol: Record<PropertyKey, unknown> = {};
    withSymbol[Symbol("x")] = 1;
    const withNonEnum = {};
    Object.defineProperty(withNonEnum, "hidden", { value: 1, enumerable: false });

    const invalidInputs: unknown[] = [
      { extra: 1 },
      { name: "Alice" },
      { email: "a@b.com" },
      withSymbol,
      withNonEnum,
      [],
      null,
      undefined,
      "hello",
      42,
      true,
      new Date(),
      new Map(),
    ];
    for (const bad of invalidInputs) {
      let caught: unknown;
      try {
        viewerGet.parse(bad as Record<string, unknown>, LIMITS);
      } catch (err) {
        caught = err;
      }
      expect(caught, `input ${String(bad)}`).toBeInstanceOf(BridgeError);
      expect((caught as BridgeError).code, `input ${String(bad)}`).toBe("invalid_params");
    }
  });

  it("viewer.get.run fails closed when scope.viewerIdentity is absent", async () => {
    const scopeWithoutIdentity: BridgeScope = Object.freeze({
      orgId: "org_1",
      itemId: "itm_1",
      limits: LIMITS,
    });
    const err = await viewerGet.run(t.db, scopeWithoutIdentity, {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BridgeError);
    expect((err as BridgeError).code).toBe("not_effective");
    expect((err as BridgeError).extra).toBe("viewer");
  });

  it("viewer.get.run returns strictly {name, email} and audit action bridge.viewer_read with empty detail", async () => {
    const scopeWithExtra: BridgeScope = Object.freeze({
      orgId: "org_1",
      itemId: "itm_1",
      limits: LIMITS,
      viewerIdentity: Object.freeze({
        name: "Alice Example",
        email: "alice@example.com",
        userId: "usr_secret",
        role: "owner",
      } as { name: string; email: string }),
    });
    const out = await viewerGet.run(t.db, scopeWithExtra, {});
    expect(out.result).toEqual({ name: "Alice Example", email: "alice@example.com" });
    expect(Object.keys(out.result as Record<string, unknown>).sort()).toEqual(["email", "name"]);
    expect(out.audit).toEqual({ action: "bridge.viewer_read", detail: {} });
  });
});

describe("runBridgeMethod with viewer.get and D30 isolation", () => {
  async function setUp() {
    const w = await makeOrg(t.db, ["alice"]);
    await t.handle.sql`UPDATE users SET display_name = 'Alice Wonderland' WHERE id = ${w.alice.userId}`;
    const deps = memoryDeps(t.db);
    const { item, version } = await publishItem(deps, w.alice, {
      kind: "html",
      title: "Viewer Test",
      bytes: bytes("<p>Hi</p>"),
      mediaType: "text/html",
      dataClass: "working",
    });
    const actor = await resolveActor(t.db, w.alice);
    return { w, deps, item, version, actor };
  }

  it("populates viewerIdentity only when capability is viewer, and audits bridge.viewer_read only when auditRead is true", async () => {
    const s = await setUp();
    const base = {
      actor: s.actor,
      itemId: s.item.id,
      versionId: s.version.id,
      renderId: "aud_render_1",
      capability: "viewer",
      method: viewerGet,
      params: {},
      gate: () => {},
      encode: (result: unknown) => JSON.stringify({ ok: true, result }),
      limits: LIMITS,
      deadline: new Date(Date.now() + 5000),
      signal: new AbortController().signal,
    };

    const first = await runBridgeMethod(s.deps, { ...base, auditRead: true });
    expect(JSON.parse(first)).toEqual({
      ok: true,
      result: { name: "Alice Wonderland", email: "alice@example.test" },
    });

    const second = await runBridgeMethod(s.deps, { ...base, auditRead: false });
    expect(JSON.parse(second)).toEqual({
      ok: true,
      result: { name: "Alice Wonderland", email: "alice@example.test" },
    });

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
      WHERE item_id = ${s.item.id} AND action = 'bridge.viewer_read'`;
    expect(rows).toEqual([
      {
        action: "bridge.viewer_read",
        outcome: "allowed",
        actor_user_id: s.w.alice.userId,
        version_id: s.version.id,
        detail: { method: "viewer.get", renderId: "aud_render_1" },
      },
    ]);
  });

  it("fails closed when capability is not viewer (no viewerIdentity injected) or when caller is an agent", async () => {
    const s = await setUp();
    const withoutViewerCap = await runBridgeMethod(s.deps, {
      actor: s.actor,
      itemId: s.item.id,
      versionId: s.version.id,
      renderId: "aud_render_2",
      capability: "state",
      method: viewerGet,
      params: {},
      gate: () => {},
      encode: (result: unknown) => JSON.stringify({ ok: true, result }),
      limits: LIMITS,
      deadline: new Date(Date.now() + 5000),
      signal: new AbortController().signal,
    }).catch((e: unknown) => e);
    expect(withoutViewerCap).toBeInstanceOf(BridgeError);
    expect((withoutViewerCap as BridgeError).code).toBe("not_effective");

    const token = await createAgentToken(t.db, s.w.alice, {
      name: "agent-viewer",
      scopes: ["read"],
      kind: "delegated",
    });
    const agent = await resolveAgentToken(t.db, token.rawToken);
    if (!agent) throw new Error("expected agent");
    const agentActor = await resolveActor(t.db, agent);
    const byAgent = await runBridgeMethod(s.deps, {
      actor: agentActor,
      itemId: s.item.id,
      versionId: s.version.id,
      renderId: "aud_render_3",
      capability: "viewer",
      method: viewerGet,
      params: {},
      gate: () => {},
      encode: (result: unknown) => JSON.stringify({ ok: true, result }),
      limits: LIMITS,
      deadline: new Date(Date.now() + 5000),
      signal: new AbortController().signal,
    }).catch((e: unknown) => e);
    expect(byAgent).toBeInstanceOf(BridgeAccessDenied);
  });
});
