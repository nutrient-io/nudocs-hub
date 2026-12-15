// The bridge's core half (Milestone 6, step 5; docs/ARCHITECTURE.md "The bridge endpoint ",
// "Errors a page can see ", "The registry and the methods", the "render" rows of "Seams
// between the steps"): BridgeError, readBridgeRender, runBridgeMethod, and what the render's
// read gains (the version it resolved, the id of its row). The endpoint's order of checks, its
// bounds and its barrier tests are the hub's (apps/hub/test/bridge.test.ts).
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { newId } from "../src/ids.js";
import {
  type Actor,
  AUDIT_ACTIONS,
  BRIDGE_HUB_ERROR_CODES,
  BridgeAccessDenied,
  BridgeDeadlineError,
  BridgeError,
  type BridgeExternalMethod,
  type BridgeMethod,
  type BridgeModule,
  type BridgeScope,
  createAgentToken,
  isExternalBridgeMethod,
  NotFoundError,
  publishItem,
  readBridgeRender,
  readVersionBytes,
  readVersionPrepared,
  removeGrant,
  resolveActor,
  resolveAgentToken,
  runBridgeMethod,
  runExternalBridgeMethod,
  type StateLimits,
  servedCapabilities,
  setCapabilityApprovals,
  setGrant,
} from "../src/index.js";
import { bytes, makeOrg, memoryDeps, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

const html = (title: string, dataClass: "working" | "confidential" = "working") => ({
  kind: "html" as const,
  title,
  bytes: bytes(`<p>${title}</p>`),
  mediaType: "text/html",
  dataClass,
});

const LIMITS: StateLimits = {
  maxValueBytes: 16384,
  maxKeys: 500,
  maxTotalBytes: 262144,
  maxAnswerBytes: 65280,
};

/** A render as ops.render makes one: the prepared read, its row's detail with mode and declared. */
async function renderOf(
  deps: ReturnType<typeof memoryDeps>,
  who: Parameters<typeof readVersionPrepared>[1],
  itemId: string,
  detail: Record<string, unknown> = { mode: "interactive", declared: ["state"], capabilities: [] },
) {
  return readVersionPrepared(deps, who, itemId, null, {
    purpose: "open",
    prepare: () => "prepared",
    auditDetail: () => detail,
  });
}

describe("BridgeError: the eleven codes the hub answers, a closed set", () => {
  it("each code has its status and the one extra field of its code", () => {
    expect([...BRIDGE_HUB_ERROR_CODES]).toEqual([
      "invalid_params",
      "unknown_method",
      "not_declared",
      "not_effective",
      "not_approved",
      "not_found",
      "conflict",
      "not_an_integer",
      "limit_reached",
      "too_large",
      "rate_limited",
    ]);
    const made = [
      new BridgeError("invalid_params"),
      new BridgeError("unknown_method"),
      new BridgeError("not_declared", "state"),
      new BridgeError("not_effective", "state"),
      new BridgeError("not_approved", "state"),
      new BridgeError("not_found"),
      new BridgeError("conflict", 7),
      new BridgeError("not_an_integer"),
      new BridgeError("limit_reached", "keys"),
      new BridgeError("limit_reached", "files"),
      new BridgeError("limit_reached", "file_bytes"),
      new BridgeError("too_large"),
      new BridgeError("rate_limited", 3000),
    ];
    expect(made.map((e) => [e.code, e.status, e.extra])).toEqual([
      ["invalid_params", 400, undefined],
      ["unknown_method", 400, undefined],
      ["not_declared", 403, "state"],
      ["not_effective", 403, "state"],
      ["not_approved", 403, "state"],
      ["not_found", 404, undefined],
      ["conflict", 409, 7],
      ["not_an_integer", 409, undefined],
      ["limit_reached", 409, "keys"],
      ["limit_reached", 409, "files"],
      ["limit_reached", 409, "file_bytes"],
      ["too_large", 413, undefined],
      ["rate_limited", 429, 3000],
    ]);
    for (const e of made) expect(e).toBeInstanceOf(Error);
    const aiBudget = new BridgeError("limit_reached", "ai_budget");
    expect([aiBudget.code, aiBudget.status, aiBudget.extra]).toEqual(["limit_reached", 409, "ai_budget"]);
  });

  it("refuses a code outside the set (`unavailable` included), a missing extra and an extra a code has not", () => {
    expect(() => new BridgeError("unavailable" as never)).toThrow(TypeError);
    expect(() => new BridgeError("forbidden" as never)).toThrow(TypeError);
    expect(() => new BridgeError("not_approved")).toThrow(TypeError);
    expect(() => new BridgeError("conflict")).toThrow(TypeError);
    expect(() => new BridgeError("invalid_params", "why")).toThrow(TypeError);
    expect(() => new BridgeError("limit_reached", "rows")).toThrow(TypeError);
  });
});

describe("audit actions", () => {
  it("bridge.call, bridge.viewer_read, bridge.ai_call, and bridge.connector_read are audit actions", () => {
    expect(AUDIT_ACTIONS).toContain("bridge.call");
    expect(AUDIT_ACTIONS).toContain("bridge.viewer_read");
    expect(AUDIT_ACTIONS).toContain("bridge.ai_call");
    expect(AUDIT_ACTIONS).toContain("bridge.connector_read");
  });
});

describe("readVersionPrepared: the version it resolved, the id of its row", () => {
  it("prepare is handed the version, and the result carries the allowed row's id", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item, version } = await publishItem(deps, w.alice, html("Prepared"));
    const seen: unknown[] = [];
    const r = await readVersionPrepared(deps, w.alice, item.id, null, {
      purpose: "open",
      prepare: (_b, _item, v) => {
        seen.push(v);
        return 1;
      },
    });
    expect(seen).toEqual([{ id: version.id }]);
    const rows = await t.handle.sql<{ id: string; outcome: string }[]>`
      SELECT id, outcome FROM audit_events WHERE item_id = ${item.id} AND action = 'item.open'`;
    expect(rows).toEqual([{ id: r.auditId, outcome: "allowed" }]);
  });
});

describe("readBridgeRender: one read of the render's row", () => {
  it("answers the row of a render made for this person in person, for this item and version, with its declared set and time", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item, version } = await publishItem(deps, w.alice, html("Render"));
    const r = await renderOf(deps, w.alice, item.id);
    const actor = await resolveActor(t.db, w.alice);
    const got = await readBridgeRender(t.db, actor, item.id, version.id, r.auditId);
    expect(got?.id).toBe(r.auditId);
    expect(got?.declared).toEqual(["state"]);
    expect(got?.at).toBeInstanceOf(Date);
  });

  it("does not judge the age: a row made long ago is answered, with its time", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item, version } = await publishItem(deps, w.alice, html("Old"));
    const id = newId("audit");
    await t.handle.sql`
      INSERT INTO audit_events (id, org_id, at, actor_user_id, action, item_id, version_id, outcome, detail)
      VALUES (${id}, ${w.orgId}, now() - interval '30 days', ${w.alice.userId}, 'item.open', ${item.id}, ${version.id},
              'allowed', '{"mode":"interactive","declared":[]}'::jsonb)`;
    const got = await readBridgeRender(t.db, await resolveActor(t.db, w.alice), item.id, version.id, id);
    expect(got?.id).toBe(id);
    expect(Date.now() - (got?.at.getTime() ?? 0)).toBeGreaterThan(29 * 86_400_000);
  });

  it("is null for another person, another item, another version, a render by an agent, a raw read, a static render and a row without declared", async () => {
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const deps = memoryDeps(t.db);
    const { item, version } = await publishItem(deps, w.alice, html("Main"));
    const other = await publishItem(deps, w.alice, html("Other"));
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "viewer",
    });
    const alice = await resolveActor(t.db, w.alice);
    const bob = await resolveActor(t.db, w.bob);
    const mine = await renderOf(deps, w.alice, item.id);

    expect(await readBridgeRender(t.db, bob, item.id, version.id, mine.auditId), "another person").toBeNull();
    expect(
      await readBridgeRender(t.db, alice, other.item.id, other.version.id, mine.auditId),
      "another item",
    ).toBeNull();
    expect(
      await readBridgeRender(t.db, alice, item.id, other.version.id, mine.auditId),
      "another version",
    ).toBeNull();
    expect(
      await readBridgeRender(t.db, alice, other.item.id, version.id, mine.auditId),
      "another item, this version",
    ).toBeNull();

    const token = await createAgentToken(t.db, w.alice, { name: "a", scopes: ["read"], kind: "delegated" });
    const agent = await resolveAgentToken(t.db, token.rawToken);
    if (!agent) throw new Error("no agent");
    const byAgent = await renderOf(deps, agent, item.id);
    expect(
      await readBridgeRender(t.db, alice, item.id, version.id, byAgent.auditId),
      "a render with the person's agent token is not the person's own",
    ).toBeNull();
    const agentActor = await resolveActor(t.db, agent);
    expect(
      await readBridgeRender(t.db, agentActor, item.id, version.id, byAgent.auditId),
      "an agent is never a render's caller",
    ).toBeNull();
    expect(
      await readBridgeRender(t.db, agentActor, item.id, version.id, mine.auditId),
      "an agent acting for the person is not the person's caller of the person's own render",
    ).toBeNull();

    await readVersionBytes(deps, w.alice, item.id, null, "original", "open");
    const [raw] = await t.handle.sql<{ id: string }[]>`
      SELECT id FROM audit_events WHERE item_id = ${item.id} AND action = 'item.open' AND detail->>'mode' IS NULL`;
    expect(await readBridgeRender(t.db, alice, item.id, version.id, raw?.id ?? ""), "a raw read").toBeNull();

    const staticRender = await renderOf(deps, w.alice, item.id, {
      mode: "static",
      declared: [],
      capabilities: [],
    });
    expect(
      await readBridgeRender(t.db, alice, item.id, version.id, staticRender.auditId),
      "static",
    ).toBeNull();
    const noDeclared = await renderOf(deps, w.alice, item.id, { mode: "interactive" });
    expect(
      await readBridgeRender(t.db, alice, item.id, version.id, noDeclared.auditId),
      "no declared",
    ).toBeNull();
    expect(
      await readBridgeRender(t.db, alice, item.id, version.id, "aud_nonsense"),
      "no such row",
    ).toBeNull();
  });

  it("is null for a denied item.open row and for a row of another action", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item, version } = await publishItem(deps, w.alice, html("Denied"));
    const alice = await resolveActor(t.db, w.alice);
    const rows = await t.handle.sql<{ id: string }[]>`
      INSERT INTO audit_events (id, org_id, actor_user_id, action, item_id, version_id, outcome, detail)
      VALUES (gen_random_uuid(), ${w.orgId}, ${w.alice.userId}, 'item.open', ${item.id}, ${version.id}, 'denied',
              '{"mode":"interactive","declared":[]}'::jsonb),
             (gen_random_uuid(), ${w.orgId}, ${w.alice.userId}, 'item.get', ${item.id}, ${version.id}, 'allowed',
              '{"mode":"interactive","declared":[]}'::jsonb)
      RETURNING id`;
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(await readBridgeRender(t.db, alice, item.id, version.id, r.id)).toBeNull();
  });
});

describe("runBridgeMethod", () => {
  type Tx = Parameters<BridgeMethod["run"]>[0];
  /** A method of the test's own that records what it was handed and what its transaction is. */
  function probe(writes: boolean, body: (tx: Tx) => Promise<unknown> = async () => ({ ok: 1 })) {
    const calls: {
      args: number;
      scope: BridgeScope;
      params: unknown;
      iso: string;
      ro: string;
      timeout: string;
      lockTimeout: string;
    }[] = [];
    const method: BridgeMethod = {
      name: writes ? "probe.write" : "probe.read",
      writes,
      parse: (p) => p,
      async run(...args: unknown[]) {
        const [tx, scope, params] = args as [Tx, BridgeScope, unknown];
        const [s] = (await tx.execute(sql`SELECT current_setting('transaction_isolation') AS iso,
          current_setting('transaction_read_only') AS ro, current_setting('statement_timeout') AS timeout,
          current_setting('lock_timeout') AS lock_timeout`)) as unknown as {
          iso: string;
          ro: string;
          timeout: string;
          lock_timeout: string;
        }[];
        calls.push({
          args: args.length,
          scope,
          params,
          iso: s?.iso ?? "",
          ro: s?.ro ?? "",
          timeout: s?.timeout ?? "",
          lockTimeout: s?.lock_timeout ?? "",
        });
        const result = await body(tx);
        return writes ? { result, audit: { action: "item.get" as const, detail: { bytes: 3 } } } : { result };
      },
    };
    return { method, calls };
  }

  async function setUp() {
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const deps = memoryDeps(t.db);
    const { item, version } = await publishItem(deps, w.alice, html("Bridge"));
    const actor: Actor = await resolveActor(t.db, w.alice);
    return { w, deps, item, version, actor };
  }

  type Call = Parameters<typeof runBridgeMethod>[1];
  const callOf = (
    s: Awaited<ReturnType<typeof setUp>>,
    method: BridgeMethod,
    extra: Partial<Call> = {},
  ): Call => ({
    actor: s.actor,
    itemId: s.item.id,
    versionId: s.version.id,
    renderId: "aud_render",
    method,
    params: { a: 1 },
    gate: () => {},
    encode: (result) => JSON.stringify({ ok: true, result }),
    limits: LIMITS,
    deadline: new Date(Date.now() + 5000),
    signal: new AbortController().signal,
    ...extra,
  });

  it("a method is handed three arguments, a scope of exactly orgId, itemId and limits, and the params", async () => {
    const s = await setUp();
    const { method, calls } = probe(false);
    const body = await runBridgeMethod(s.deps, callOf(s, method));
    expect(body).toBe('{"ok":true,"result":{"ok":1}}');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toBe(3);
    expect(Object.keys(calls[0]?.scope ?? {}).sort()).toEqual(["itemId", "limits", "orgId"]);
    expect(calls[0]?.scope).toEqual({ orgId: s.w.orgId, itemId: s.item.id, limits: LIMITS });
    expect(Object.isFrozen(calls[0]?.scope)).toBe(true);
    expect(calls[0]?.params).toEqual({ a: 1 });
  });

  it("a reading method runs in one read-only transaction at repeatable read (the design's [Likely], run); a write there fails", async () => {
    const s = await setUp();
    const { method, calls } = probe(false);
    await runBridgeMethod(s.deps, callOf(s, method));
    expect([calls[0]?.iso, calls[0]?.ro]).toEqual(["repeatable read", "on"]);
    expect(calls[0]?.timeout).not.toBe("0");
    const writer = probe(false, async (tx) =>
      tx.execute(sql`UPDATE items SET title = 'x' WHERE id = ${s.item.id}`),
    );
    await expect(runBridgeMethod(s.deps, callOf(s, writer.method))).rejects.toThrow();
    const [row] = await t.handle.sql<{ title: string }[]>`SELECT title FROM items WHERE id = ${s.item.id}`;
    expect(row?.title).toBe("Bridge");
  });

  it("a writing method runs at read committed holding the item row lock, and its audit row names the method and the render", async () => {
    const s = await setUp();
    let locked: string | null = null;
    const { method, calls } = probe(true, async () => {
      // A second connection cannot take the item row lock while the method runs.
      try {
        await t.handle.sql.begin(async (tx) => {
          await tx`SELECT id FROM items WHERE id = ${s.item.id} FOR UPDATE NOWAIT`;
        });
        locked = "free";
      } catch (err) {
        locked = (err as { code?: string }).code ?? "error";
      }
      return { done: true };
    });
    await runBridgeMethod(s.deps, callOf(s, method, { renderId: "aud_r1" }));
    expect([calls[0]?.iso, calls[0]?.ro]).toEqual(["read committed", "off"]);
    expect(locked).toBe("55P03");
    const rows = await t.handle.sql<
      { action: string; outcome: string; detail: Record<string, unknown>; version_id: string }[]
    >`SELECT action, outcome, detail, version_id FROM audit_events WHERE item_id = ${s.item.id} AND action = 'item.get'`;
    expect(rows).toEqual([
      {
        action: "item.get",
        outcome: "allowed",
        version_id: s.version.id,
        detail: { bytes: 3, method: "probe.write", renderId: "aud_r1" },
      },
    ]);
  });

  it("what encode throws rolls the write back, the audit row included", async () => {
    const s = await setUp();
    const { method } = probe(true, async (tx) => {
      await tx.execute(sql`UPDATE items SET title = 'changed' WHERE id = ${s.item.id}`);
      return 1;
    });
    const boom = new RangeError("too big");
    await expect(
      runBridgeMethod(
        s.deps,
        callOf(s, method, {
          encode: () => {
            throw boom;
          },
        }),
      ),
    ).rejects.toBe(boom);
    const [row] = await t.handle.sql<{ title: string }[]>`SELECT title FROM items WHERE id = ${s.item.id}`;
    expect(row?.title).toBe("Bridge");
    const audit = await t.handle
      .sql`SELECT 1 FROM audit_events WHERE item_id = ${s.item.id} AND action = 'item.get'`;
    expect(audit.length).toBe(0);
  });

  it("no access is BridgeAccessDenied (the standard not-found) with its reason, and core writes no row for it", async () => {
    const s = await setUp();
    const bob = await resolveActor(t.db, s.w.bob);
    const { method, calls } = probe(false);
    const err = await runBridgeMethod(s.deps, callOf(s, method, { actor: bob })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BridgeAccessDenied);
    expect(err).toBeInstanceOf(NotFoundError);
    expect((err as BridgeAccessDenied).reason).toBe("no_access");
    expect(calls).toEqual([]);
    const rows = await t.handle
      .sql`SELECT 1 FROM audit_events WHERE item_id = ${s.item.id} AND outcome = 'denied'`;
    expect(rows.length).toBe(0);
  });

  it("a version that is not the item's is the standard not-found", async () => {
    const s = await setUp();
    const other = await publishItem(s.deps, s.w.alice, html("Elsewhere"));
    const { method, calls } = probe(false);
    const err = await runBridgeMethod(s.deps, callOf(s, method, { versionId: other.version.id })).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(BridgeAccessDenied);
    expect(calls).toEqual([]);
  });

  it("the gate is handed the item and the grants, and what it throws stops the method", async () => {
    const s = await setUp();
    const { method, calls } = probe(false);
    const seen: unknown[] = [];
    const err = await runBridgeMethod(
      s.deps,
      callOf(s, method, {
        gate: (facts) => {
          seen.push([facts.item.id, facts.item.kind, facts.approved]);
          throw new BridgeError("not_approved", "state");
        },
      }),
    ).catch((e) => e);
    expect(err).toBeInstanceOf(BridgeError);
    expect(seen).toEqual([[s.item.id, "html", []]]);
    expect(calls).toEqual([]);
  });

  it("an item that is not html is invalid_params before the gate", async () => {
    const s = await setUp();
    const pdf = await publishItem(s.deps, s.w.alice, {
      kind: "pdf",
      title: "Doc",
      bytes: new Uint8Array([...bytes("%PDF-1.7\n%"), 0xe2, 0xe3, 0xcf, 0xd3, ...bytes("\n%%EOF\n")]),
      mediaType: "application/pdf",
    });
    const { method, calls } = probe(false);
    let gated = false;
    const err = await runBridgeMethod(
      s.deps,
      callOf(s, method, {
        itemId: pdf.item.id,
        versionId: pdf.version.id,
        gate: () => {
          gated = true;
        },
      }),
    ).catch((e) => e);
    expect([err instanceof BridgeError ? err.code : err, gated, calls.length]).toEqual([
      "invalid_params",
      false,
      0,
    ]);
  });

  it("an aborted signal or a deadline already passed starts no method: BridgeDeadlineError", async () => {
    const s = await setUp();
    const { method, calls } = probe(true);
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      runBridgeMethod(s.deps, callOf(s, method, { signal: aborted.signal })),
    ).rejects.toBeInstanceOf(BridgeDeadlineError);
    await expect(
      runBridgeMethod(s.deps, callOf(s, method, { deadline: new Date(Date.now() - 1) })),
    ).rejects.toBeInstanceOf(BridgeDeadlineError);
    expect(calls).toEqual([]);
  });

  it("a signal that aborts while the method runs rolls the write back before commit", async () => {
    const s = await setUp();
    const controller = new AbortController();
    const { method } = probe(true, async (tx) => {
      await tx.execute(sql`UPDATE items SET title = 'during' WHERE id = ${s.item.id}`);
      controller.abort();
      return 1;
    });
    await expect(
      runBridgeMethod(s.deps, callOf(s, method, { signal: controller.signal })),
    ).rejects.toBeInstanceOf(BridgeDeadlineError);
    const [row] = await t.handle.sql<{ title: string }[]>`SELECT title FROM items WHERE id = ${s.item.id}`;
    expect(row?.title).toBe("Bridge");
  });

  /** A setting such as "4998ms" or "5s" in milliseconds; NaN for anything else. */
  const settingMs = (v: string | undefined) => {
    const m = /^(\d+)(ms|s)$/.exec(v ?? "");
    return m ? Number(m[1]) * (m[2] === "s" ? 1000 : 1) : Number.NaN;
  };

  it("both the statement timeout and the lock timeout are set to the time left, for a write and for a read", async () => {
    const s = await setUp();
    for (const writes of [true, false]) {
      const { method, calls } = probe(writes);
      await runBridgeMethod(s.deps, callOf(s, method, { deadline: new Date(Date.now() + 5000) }));
      const statement = settingMs(calls[0]?.timeout);
      const lock = settingMs(calls[0]?.lockTimeout);
      expect([writes, statement > 3000 && statement <= 5000]).toEqual([writes, true]);
      expect([writes, lock > 3000 && lock <= 5000]).toEqual([writes, true]);
    }
  });

  it("the lock timeout alone cancels a wait for the item row lock (55P03), mapped to BridgeDeadlineError", async () => {
    const s = await setUp();
    // The test seam gives the statement timeout a longer budget, so only lock_timeout can end the wait.
    const deps = { ...s.deps, hooks: { bridgeStatementTimeoutMs: 60_000 } };
    const { method, calls } = probe(true);
    let call: Promise<unknown> | undefined;
    const outcome = await t.handle.sql.begin(async (tx) => {
      const [me] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await tx`SELECT id FROM items WHERE id = ${s.item.id} FOR UPDATE`;
      call = runBridgeMethod(deps, callOf(s, method, { deadline: new Date(Date.now() + 2000) }));
      call.catch(() => {});
      // The barrier: the call's statement is seen waiting for this transaction's lock.
      for (let i = 0; ; i++) {
        const [b] = await t.handle.sql<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${me?.pid ?? -1} = ANY(pg_blocking_pids(pid))`;
        if ((b?.n ?? 0) > 0) break;
        if (i > 4000) throw new Error("the call never waited for the lock");
        await new Promise((r) => setImmediate(r));
      }
      // The bound of 8 s only lets the test fail on its assertion when nothing ends the wait.
      return Promise.race([
        call.then(
          () => "served",
          (e: unknown) => e,
        ),
        new Promise((resolve) => setTimeout(() => resolve("still waiting for the lock after 8 s"), 8000)),
      ]);
    });
    await call?.catch(() => {});
    expect(outcome).toBeInstanceOf(BridgeDeadlineError);
    let cause: unknown = (outcome as Error).cause;
    while (cause && typeof (cause as { code?: unknown }).code !== "string") cause = (cause as Error).cause;
    expect((cause as { code?: string } | undefined)?.code).toBe("55P03");
    expect(calls).toEqual([]);
  });

  it("a statement the lock timeout cancels is BridgeDeadlineError, not the database's error", async () => {
    const s = await setUp();
    const { method, calls } = probe(true);
    let call: Promise<unknown> | undefined;
    const outcome = await t.handle.sql.begin(async (tx) => {
      await tx`SELECT id FROM items WHERE id = ${s.item.id} FOR UPDATE`;
      // 300 ms left: lock_timeout cancels the wait for the row this transaction holds. The
      // bound of 5 s only lets the test fail on its assertion when nothing cancels the wait.
      call = runBridgeMethod(s.deps, callOf(s, method, { deadline: new Date(Date.now() + 300) }));
      call.catch(() => {});
      return Promise.race([
        call.then(
          () => "served",
          (e: unknown) => (e instanceof BridgeDeadlineError ? "deadline" : String(e)),
        ),
        new Promise((resolve) => setTimeout(() => resolve("still waiting for the lock after 5 s"), 5000)),
      ]);
    });
    expect(outcome).toBe("deadline");
    await call?.catch(() => {});
    expect(calls).toEqual([]);
  });

  it("auditRead on a reading method runs at repeatable read read-write without taking the item row lock, and writes out.audit only when auditRead is true", async () => {
    const s = await setUp();
    let lockStatus: string | null = null;
    const auditedReader: BridgeMethod = {
      name: "probe.audited_read",
      writes: false,
      parse: (p) => p,
      async run(tx) {
        const [meta] = (await tx.execute(
          sql`SELECT current_setting('transaction_isolation') AS iso, current_setting('transaction_read_only') AS ro`,
        )) as unknown as { iso: string; ro: string }[];
        try {
          await t.handle.sql.begin(async (otherTx) => {
            await otherTx`SELECT id FROM items WHERE id = ${s.item.id} FOR UPDATE NOWAIT`;
          });
          lockStatus = "free";
        } catch (err) {
          lockStatus = (err as { code?: string }).code ?? "error";
        }
        return {
          result: { iso: meta?.iso, ro: meta?.ro },
          audit: { action: "bridge.viewer_read" as const, detail: {} },
        };
      },
    };

    const withAudit = JSON.parse(
      await runBridgeMethod(s.deps, callOf(s, auditedReader, { renderId: "aud_r_audit", auditRead: true })),
    ) as { result: { iso: string; ro: string } };
    expect(withAudit.result).toEqual({ iso: "repeatable read", ro: "off" });
    expect(lockStatus, "reading method with auditRead must not lock the item row").toBe("free");

    const withoutAudit = JSON.parse(
      await runBridgeMethod(s.deps, callOf(s, auditedReader, { renderId: "aud_r_noaudit" })),
    ) as { result: { iso: string; ro: string } };
    expect(withoutAudit.result).toEqual({ iso: "repeatable read", ro: "on" });

    const rows = await t.handle.sql<{ detail: Record<string, unknown> }[]>`
      SELECT detail FROM audit_events WHERE item_id = ${s.item.id} AND action = 'bridge.viewer_read'`;
    expect(rows).toEqual([{ detail: { method: "probe.audited_read", renderId: "aud_r_audit" } }]);
  });

  it("D30: viewerIdentity is injected on scope ONLY when capability is viewer, never for non-viewer capabilities", async () => {
    const s = await setUp();
    await t.handle.sql`UPDATE users SET display_name = 'Alice Scope' WHERE id = ${s.w.alice.userId}`;
    const nonViewer = probe(false);
    await runBridgeMethod(s.deps, callOf(s, nonViewer.method, { capability: "state" }));
    await runBridgeMethod(s.deps, callOf(s, nonViewer.method, { capability: "files" }));
    await runBridgeMethod(s.deps, callOf(s, nonViewer.method));
    for (const c of nonViewer.calls) {
      expect(Reflect.ownKeys(c.scope).map(String).sort()).toEqual(["itemId", "limits", "orgId"]);
      expect("viewerIdentity" in c.scope).toBe(false);
    }

    const viewerProbe = probe(false);
    await runBridgeMethod(s.deps, callOf(s, viewerProbe.method, { capability: "viewer" }));
    expect(viewerProbe.calls).toHaveLength(1);
    const vScope = viewerProbe.calls[0]?.scope;
    expect(
      Reflect.ownKeys(vScope ?? {})
        .map(String)
        .sort(),
    ).toEqual(["itemId", "limits", "orgId", "viewerIdentity"]);
    expect(Object.isFrozen(vScope?.viewerIdentity)).toBe(true);
    expect(vScope?.viewerIdentity).toEqual({ name: "Alice Scope", email: "alice@example.test" });
    expect(
      Reflect.ownKeys(vScope?.viewerIdentity ?? {})
        .map(String)
        .sort(),
    ).toEqual(["email", "name"]);
  });
});

describe("runExternalBridgeMethod", () => {
  async function setUp() {
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const deps = memoryDeps(t.db);
    const { item, version } = await publishItem(deps, w.alice, html("ExternalBridge"));
    const actor: Actor = await resolveActor(t.db, w.alice);
    return { w, deps, item, version, actor };
  }

  type ExternalCall = Parameters<typeof runExternalBridgeMethod>[1];
  const extCallOf = (
    s: Awaited<ReturnType<typeof setUp>>,
    method: BridgeExternalMethod,
    extra: Partial<ExternalCall> = {},
  ): ExternalCall => ({
    actor: s.actor,
    itemId: s.item.id,
    versionId: s.version.id,
    renderId: "aud_ext_render",
    method,
    params: { prompt: "hello" },
    gate: () => {},
    encode: (result) => JSON.stringify({ ok: true, result }),
    limits: LIMITS,
    deadline: new Date(Date.now() + 5000),
    signal: new AbortController().signal,
    ...extra,
  });

  it("hands runExternal (scope, params, signal) with no tx or caller identity, runs admit/recordUsage, and audits in Phase 3", async () => {
    const s = await setUp();
    const events: string[] = [];
    const seen: { args: number; scope: BridgeScope; params: unknown; signal: AbortSignal }[] = [];
    const method: BridgeExternalMethod = {
      name: "ai.ask",
      external: true,
      writes: false,
      parse: (p) => p,
      async runExternal(...args: unknown[]) {
        const [scope, params, signal] = args as [BridgeScope, unknown, AbortSignal];
        events.push("runExternal");
        seen.push({ args: args.length, scope, params, signal });
        return {
          result: { text: "answer" },
          tokensUsed: 42,
          audit: {
            action: "bridge.ai_call",
            detail: { model: "nutrient-m", promptTokens: 12, completionTokens: 30, totalTokens: 42 },
          },
        };
      },
    };
    const recorded: { itemId: string; tokens: number }[] = [];
    let gates = 0;
    const body = await runExternalBridgeMethod(
      s.deps,
      extCallOf(s, method, {
        renderId: "aud_ext_1",
        gate: () => {
          gates++;
          events.push(`gate:${gates}`);
        },
        admit: (scope) => {
          events.push(`admit:${scope.itemId}`);
          return () => events.push("release");
        },
        recordUsage: (scope, tokens) => {
          events.push(`usage:${tokens}`);
          recorded.push({ itemId: scope.itemId, tokens });
        },
      }),
    );

    expect(body).toBe('{"ok":true,"result":{"text":"answer"}}');
    expect(events).toEqual(["gate:1", `admit:${s.item.id}`, "runExternal", "usage:42", "release", "gate:2"]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.args).toBe(3);
    expect(Object.keys(seen[0]?.scope ?? {}).sort()).toEqual(["itemId", "limits", "orgId"]);
    expect(Object.isFrozen(seen[0]?.scope)).toBe(true);
    expect(seen[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(recorded).toEqual([{ itemId: s.item.id, tokens: 42 }]);

    const rows = await t.handle.sql<
      { action: string; outcome: string; version_id: string; detail: Record<string, unknown> }[]
    >`SELECT action, outcome, version_id, detail FROM audit_events WHERE item_id = ${s.item.id} AND action = 'bridge.ai_call'`;
    expect(rows).toEqual([
      {
        action: "bridge.ai_call",
        outcome: "allowed",
        version_id: s.version.id,
        detail: {
          model: "nutrient-m",
          promptTokens: 12,
          completionTokens: 30,
          totalTokens: 42,
          method: "ai.ask",
          renderId: "aud_ext_1",
        },
      },
    ]);
  });

  it("refuses delivery in Phase 3 if capability is revoked mid-call, still charges tokens, and writes zero bridge.ai_call rows", async () => {
    const s = await setUp();
    let calls = 0;
    let revoked = false;
    const recorded: number[] = [];
    const method: BridgeExternalMethod = {
      name: "ai.ask",
      external: true,
      writes: false,
      parse: (p) => p,
      async runExternal() {
        revoked = true;
        return {
          result: { text: "must not be delivered" },
          tokensUsed: 75,
          audit: {
            action: "bridge.ai_call",
            detail: { model: "nutrient-m", promptTokens: 25, completionTokens: 50, totalTokens: 75 },
          },
        };
      },
    };
    const err = await runExternalBridgeMethod(
      s.deps,
      extCallOf(s, method, {
        gate: () => {
          calls++;
          if (revoked) throw new BridgeError("not_approved", "ai");
        },
        recordUsage: (_scope, tokens) => recorded.push(tokens),
      }),
    ).catch((e: unknown) => e);

    expect(calls).toBe(2);
    expect(err).toBeInstanceOf(BridgeError);
    expect((err as BridgeError).code).toBe("not_approved");
    expect(recorded).toEqual([75]);
    const rows = await t.handle
      .sql`SELECT 1 FROM audit_events WHERE item_id = ${s.item.id} AND action = 'bridge.ai_call'`;
    expect(rows).toHaveLength(0);
  });

  it("always releases admission slot even when runExternal or encode throws", async () => {
    const s = await setUp();
    let released = 0;
    const failing: BridgeExternalMethod = {
      name: "ai.ask",
      external: true,
      writes: false,
      parse: (p) => p,
      async runExternal() {
        throw new Error("upstream boom");
      },
    };
    await expect(
      runExternalBridgeMethod(
        s.deps,
        extCallOf(s, failing, {
          admit: () => () => {
            released++;
          },
        }),
      ),
    ).rejects.toThrow("upstream boom");
    expect(released).toBe(1);

    const big: BridgeExternalMethod = {
      name: "ai.ask",
      external: true,
      writes: false,
      parse: (p) => p,
      async runExternal() {
        return { result: { text: "ok" }, tokensUsed: 10 };
      },
    };
    const recorded: number[] = [];
    await expect(
      runExternalBridgeMethod(
        s.deps,
        extCallOf(s, big, {
          admit: () => () => {
            released++;
          },
          recordUsage: (_scope, n) => recorded.push(n),
          encode: () => {
            throw new RangeError("too big");
          },
        }),
      ),
    ).rejects.toBeInstanceOf(RangeError);
    expect(released).toBe(2);
    expect(recorded).toEqual([10]);
  });
});

describe("runExternalBridgeMethod (transaction-free 3-phase execution)", () => {
  function externalProbe(
    body: (
      scope: BridgeScope,
      params: unknown,
      signal: AbortSignal,
    ) => Promise<{
      result: unknown;
      audit?: { action: "bridge.connector_read"; detail: Record<string, unknown> };
    }> = async () => ({
      result: { ok: 1 },
      audit: {
        action: "bridge.connector_read",
        detail: { system: "linear", operation: "issue", resultCount: 1 },
      },
    }),
  ) {
    const calls: { args: number; scope: BridgeScope; params: unknown; signal: AbortSignal }[] = [];
    const method: BridgeExternalMethod = {
      name: "ext.read",
      writes: false,
      external: true,
      parse: (p) => p,
      async runExternal(...args: unknown[]) {
        const [scope, params, signal] = args as [BridgeScope, unknown, AbortSignal];
        calls.push({ args: args.length, scope, params, signal });
        return body(scope, params, signal);
      },
    };
    return { method, calls };
  }

  async function setUpExternal(capabilities: string[] = ["connector:linear"]) {
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const deps = memoryDeps(t.db);
    const { item, version } = await publishItem(deps, w.alice, {
      ...html("External Bridge"),
      capabilities,
    });
    const actor: Actor = await resolveActor(t.db, w.alice);
    return { w, deps, item, version, actor };
  }

  type ExtCall = Parameters<typeof runExternalBridgeMethod>[1];
  const extCallOf = (
    s: Awaited<ReturnType<typeof setUpExternal>>,
    method: BridgeExternalMethod,
    extra: Partial<ExtCall> = {},
  ): ExtCall => ({
    actor: s.actor,
    itemId: s.item.id,
    versionId: s.version.id,
    renderId: "aud_ext_render",
    method,
    params: { key: "ENG-1" },
    gate: () => {},
    encode: (result) => JSON.stringify({ ok: true, result }),
    limits: LIMITS,
    deadline: new Date(Date.now() + 5000),
    signal: new AbortController().signal,
    ...extra,
  });

  it("identifies external methods via isExternalBridgeMethod and registers them in servedCapabilities", () => {
    const { method } = externalProbe();
    const dbMethod: BridgeMethod = {
      name: "db.read",
      writes: false,
      parse: (p) => p,
      run: async () => ({ result: 1 }),
    };
    expect(isExternalBridgeMethod(method)).toBe(true);
    expect(isExternalBridgeMethod(dbMethod)).toBe(false);

    const mod: BridgeModule = { capability: "connector:linear", methods: [method] };
    expect([...servedCapabilities([mod])]).toEqual(["connector:linear"]);
  });

  it("hands runExternal a frozen {orgId, itemId, limits} scope and AbortSignal, and writes bridge.connector_read audit", async () => {
    const s = await setUpExternal();
    const { method, calls } = externalProbe();
    const events: string[] = [];

    const body = await runExternalBridgeMethod(
      s.deps,
      extCallOf(s, method, {
        renderId: "aud_r_ext_1",
        admit: () => {
          events.push("admit");
          return () => {
            events.push("release");
          };
        },
      }),
    );

    expect(body).toBe('{"ok":true,"result":{"ok":1}}');
    expect(events).toEqual(["admit", "release"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toBe(3);
    expect(Object.keys(calls[0]?.scope ?? {}).sort()).toEqual(["itemId", "limits", "orgId"]);
    expect(calls[0]?.scope).toEqual({ orgId: s.w.orgId, itemId: s.item.id, limits: LIMITS });
    expect(Object.isFrozen(calls[0]?.scope)).toBe(true);
    expect(calls[0]?.params).toEqual({ key: "ENG-1" });
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);

    const rows = await t.handle.sql<
      { action: string; outcome: string; version_id: string; detail: Record<string, unknown> }[]
    >`SELECT action, outcome, version_id, detail FROM audit_events
      WHERE item_id = ${s.item.id} AND action = 'bridge.connector_read'`;
    expect(rows).toEqual([
      {
        action: "bridge.connector_read",
        outcome: "allowed",
        version_id: s.version.id,
        detail: {
          system: "linear",
          operation: "issue",
          resultCount: 1,
          method: "ext.read",
          renderId: "aud_r_ext_1",
        },
      },
    ]);
  });

  it("enforces Phase 1 access, version, kind, and gate checks before admit or runExternal", async () => {
    const s = await setUpExternal();
    const bob = await resolveActor(t.db, s.w.bob);
    const other = await publishItem(s.deps, s.w.alice, html("Other"));
    const pdf = await publishItem(s.deps, s.w.alice, {
      kind: "pdf",
      title: "Doc",
      bytes: new Uint8Array([...bytes("%PDF-1.7\n%"), 0xe2, 0xe3, 0xcf, 0xd3, ...bytes("\n%%EOF\n")]),
      mediaType: "application/pdf",
    });

    const { method, calls } = externalProbe();
    let admitCalls = 0;
    const admit = () => {
      admitCalls++;
      return () => {};
    };

    // No access
    const noAccess = await runExternalBridgeMethod(s.deps, extCallOf(s, method, { actor: bob, admit })).catch(
      (e: unknown) => e,
    );
    expect(noAccess).toBeInstanceOf(BridgeAccessDenied);
    expect((noAccess as BridgeAccessDenied).reason).toBe("no_access");

    // Wrong version
    const badVersion = await runExternalBridgeMethod(
      s.deps,
      extCallOf(s, method, { versionId: other.version.id, admit }),
    ).catch((e: unknown) => e);
    expect(badVersion).toBeInstanceOf(BridgeAccessDenied);

    // Non-html item
    const notHtml = await runExternalBridgeMethod(
      s.deps,
      extCallOf(s, method, { itemId: pdf.item.id, versionId: pdf.version.id, admit }),
    ).catch((e: unknown) => e);
    expect(notHtml).toBeInstanceOf(BridgeError);
    expect((notHtml as BridgeError).code).toBe("invalid_params");

    // Gate refusal in Phase 1
    const unapproved = await runExternalBridgeMethod(
      s.deps,
      extCallOf(s, method, {
        admit,
        gate: () => {
          throw new BridgeError("not_approved", "connector:linear");
        },
      }),
    ).catch((e: unknown) => e);
    expect(unapproved).toBeInstanceOf(BridgeError);
    expect((unapproved as BridgeError).code).toBe("not_approved");

    expect(admitCalls).toBe(0);
    expect(calls).toEqual([]);
  });

  it("releases the admit slot on runExternal failure and Phase 3 failure, and stops if admit throws", async () => {
    const s = await setUpExternal();
    let released = 0;

    // runExternal failure still invokes release
    const failing = externalProbe(async () => {
      throw new Error("upstream boom");
    });
    await expect(
      runExternalBridgeMethod(
        s.deps,
        extCallOf(s, failing.method, {
          admit: () => () => {
            released++;
          },
        }),
      ),
    ).rejects.toThrow("upstream boom");
    expect(released).toBe(1);

    // Phase 3 encode failure invokes release and writes no audit row
    const ok = externalProbe();
    const encodeBoom = new RangeError("too big");
    await expect(
      runExternalBridgeMethod(
        s.deps,
        extCallOf(s, ok.method, {
          admit: () => () => {
            released++;
          },
          encode: () => {
            throw encodeBoom;
          },
        }),
      ),
    ).rejects.toBe(encodeBoom);
    expect(released).toBe(2);

    const audit = await t.handle
      .sql`SELECT 1 FROM audit_events WHERE item_id = ${s.item.id} AND action = 'bridge.connector_read'`;
    expect(audit).toHaveLength(0);

    // admit refusal stops before runExternal
    const never = externalProbe();
    const rateErr = await runExternalBridgeMethod(
      s.deps,
      extCallOf(s, never.method, {
        admit: () => {
          throw new BridgeError("rate_limited", 2000);
        },
      }),
    ).catch((e: unknown) => e);
    expect(rateErr).toBeInstanceOf(BridgeError);
    expect((rateErr as BridgeError).code).toBe("rate_limited");
    expect((rateErr as BridgeError).extra).toBe(2000);
    expect(never.calls).toEqual([]);
  });

  it("mid-call grant revocation refuses delivery in Phase 3 and writes no allowed audit row", async () => {
    const s = await setUpExternal(["connector:linear"]);
    await setCapabilityApprovals(
      s.deps,
      s.w.alice,
      s.item.id,
      { approve: ["connector:linear"], revoke: [] },
      { approvable: () => true },
    );

    let encoded = false;
    let released = false;
    const { method } = externalProbe(async () => {
      // Owner revokes connector:linear while the external call is in flight.
      await setCapabilityApprovals(
        s.deps,
        s.w.alice,
        s.item.id,
        { approve: [], revoke: ["connector:linear"] },
        { approvable: () => true },
      );
      return {
        result: { issue: { key: "ENG-1", summary: "Must never be delivered" } },
        audit: {
          action: "bridge.connector_read",
          detail: { system: "linear", operation: "issue", resultCount: 1 },
        },
      };
    });

    const err = await runExternalBridgeMethod(
      s.deps,
      extCallOf(s, method, {
        admit: () => () => {
          released = true;
        },
        gate: ({ approved }) => {
          if (!approved.includes("connector:linear")) {
            throw new BridgeError("not_approved", "connector:linear");
          }
        },
        encode: (r) => {
          encoded = true;
          return JSON.stringify({ ok: true, result: r });
        },
      }),
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BridgeError);
    expect((err as BridgeError).code).toBe("not_approved");
    expect((err as BridgeError).extra).toBe("connector:linear");
    expect(encoded).toBe(false);
    expect(released).toBe(true);

    const rows = await t.handle
      .sql`SELECT 1 FROM audit_events WHERE item_id = ${s.item.id} AND action = 'bridge.connector_read'`;
    expect(rows).toHaveLength(0);
  });

  it("mid-call access removal throws BridgeAccessDenied in Phase 3 and delivers nothing", async () => {
    const s = await setUpExternal(["connector:linear"]);
    await setGrant(s.deps, s.w.alice, s.item.id, {
      principalType: "user",
      principalId: s.w.bob.userId,
      role: "viewer",
    });
    const bob = await resolveActor(t.db, s.w.bob);

    let encoded = false;
    let released = false;
    const { method } = externalProbe(async () => {
      // Owner removes Bob's access while the external call is in flight.
      await removeGrant(s.deps, s.w.alice, s.item.id, {
        principalType: "user",
        principalId: s.w.bob.userId,
      });
      return {
        result: { issue: { key: "ENG-1" } },
        audit: {
          action: "bridge.connector_read",
          detail: { system: "linear", operation: "issue", resultCount: 1 },
        },
      };
    });

    const err = await runExternalBridgeMethod(
      s.deps,
      extCallOf(s, method, {
        actor: bob,
        admit: () => () => {
          released = true;
        },
        encode: (r) => {
          encoded = true;
          return JSON.stringify({ ok: true, result: r });
        },
      }),
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(BridgeAccessDenied);
    expect((err as BridgeAccessDenied).reason).toBe("no_access");
    expect(encoded).toBe(false);
    expect(released).toBe(true);

    const rows = await t.handle
      .sql`SELECT 1 FROM audit_events WHERE item_id = ${s.item.id} AND action = 'bridge.connector_read'`;
    expect(rows).toHaveLength(0);
  });

  it("enforces deadline and AbortSignal across Phase 2 without writing an audit row", async () => {
    const s = await setUpExternal();
    let released = 0;
    let sawAbort = false;

    const slow = externalProbe(async (_scope, _params, signal) => {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 5000);
        signal.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            sawAbort = true;
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });
      return { result: { ok: 1 } };
    });

    await expect(
      runExternalBridgeMethod(
        s.deps,
        extCallOf(s, slow.method, {
          deadline: new Date(Date.now() + 80),
          admit: () => () => {
            released++;
          },
        }),
      ),
    ).rejects.toBeInstanceOf(BridgeDeadlineError);

    expect(sawAbort).toBe(true);
    expect(released).toBe(1);

    const rows = await t.handle
      .sql`SELECT 1 FROM audit_events WHERE item_id = ${s.item.id} AND action = 'bridge.connector_read'`;
    expect(rows).toHaveLength(0);
  });
});
