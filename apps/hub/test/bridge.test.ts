// The bridge endpoint, POST /api/items/:id/versions/:versionId/bridge (Milestone 6, step 5;
// docs/ARCHITECTURE.md "The bridge endpoint ", "The bounds", "The deadline", "Errors a page
// can see ", and "The hub's tests"). The tests hand createApp a module of their own (the
// `state` module itself is tested in bridge-state.test.ts): `state` with a reading and a writing method that
// record what they were handed, can be held at a gate the test opens, and can be told to return
// what a method must not. Races use barriers (a held row lock, a gate, a stream the test
// controls, held pool connections, the bridge's own clock), never a sleep.
import { randomBytes } from "node:crypto";
import {
  BridgeError,
  type BridgeMethod,
  type BridgeModule,
  type BridgeScope,
  connect,
  type DbHandle,
  MemoryBlobStore,
  type StateLimits,
} from "@artifact-hub/core";
import {
  BRIDGE_ANSWER_MAX_BYTES,
  BRIDGE_ERROR_STATUS,
  BRIDGE_JSON_MAX_DEPTH,
  BRIDGE_REQUEST_MAX_BYTES,
  bridgeErrorBody,
  decodeBridgeAnswer,
} from "@artifact-hub/sandbox";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createApp } from "../src/app.js";
import { BridgeService, bridgeMethods } from "../src/bridge.js";
import { loadConfig } from "../src/config.js";
import { HttpError } from "../src/errors.js";
import * as ops from "../src/ops.js";
import { WaitService } from "../src/waits.js";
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

/**
 * The hubs' own pool, apart from the test's (t.handle, 5 connections): calls held at a gate
 * hold a connection each, in their transaction, and eleven of them are held at once.
 */
let hubPool: DbHandle | undefined;
/** The advisory lock the hold barrier waits on. */
const HOLD_KEY = 4_242_424;
beforeAll(async () => {
  // The test module's own table: what its writing method stores.
  await t.handle.sql`CREATE TABLE bridge_test_rows (item_id text NOT NULL, value text NOT NULL)`;
  // Barriers on the denied bridge.call row's insert, for the renders a test names: fail it, or
  // hold it behind an advisory lock the test takes.
  await t.handle.sql`CREATE TABLE bridge_test_fail (render_id text PRIMARY KEY)`;
  await t.handle.sql`CREATE TABLE bridge_test_hold (render_id text PRIMARY KEY)`;
  await t.handle.sql.unsafe(`
    CREATE FUNCTION bridge_test_denial_barrier() RETURNS trigger AS $$
    BEGIN
      IF NEW.action = 'bridge.call' THEN
        IF EXISTS (SELECT 1 FROM bridge_test_fail WHERE render_id = NEW.detail->>'renderId') THEN
          RAISE EXCEPTION 'injected failure of a denied row';
        END IF;
        IF EXISTS (SELECT 1 FROM bridge_test_hold WHERE render_id = NEW.detail->>'renderId') THEN
          PERFORM pg_advisory_xact_lock_shared(${HOLD_KEY});
        END IF;
      END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql;
    CREATE TRIGGER bridge_test_denial_barrier BEFORE INSERT ON audit_events
      FOR EACH ROW EXECUTE FUNCTION bridge_test_denial_barrier();`);
  hubPool = connect(t.handle.url, { max: 20 });
});
afterAll(async () => {
  for (const g of gates.values()) g.gate.open();
  await hubPool?.close();
});

// ---- The test's module ------------------------------------------------------------------

interface Gate {
  reached: Promise<void>;
  open(): void;
}
const gates = new Map<string, { gate: Gate; arrive: () => void; opened: Promise<void> }>();
/** A gate a method waits at when its params name it; `reached` resolves when one has arrived. */
function newGate(name = `g${randomBytes(4).toString("hex")}`): Gate & { name: string; arrivals(): number } {
  let arrive!: () => void;
  let open!: () => void;
  let count = 0;
  const reached = new Promise<void>((r) => {
    arrive = r;
  });
  const opened = new Promise<void>((r) => {
    open = r;
  });
  const gate = { reached, open };
  gates.set(name, {
    gate,
    arrive: () => {
      count++;
      arrive();
    },
    opened,
  });
  return { name, reached, open, arrivals: () => count };
}

interface Run {
  method: string;
  args: number;
  scope: BridgeScope;
  params: Params;
}
const runs: Run[] = [];
const runsFor = (itemId: string) => runs.filter((r) => r.scope.itemId === itemId);

const paramsSchema = z
  .object({
    value: z.string().optional(),
    /** Padding, not limited by the module: a message's length is the hub's to judge. */
    filler: z.string().optional(),
    mode: z
      .enum([
        "big",
        "bigint",
        "none",
        "undefined_member",
        "nan",
        "date",
        "throw",
        "write_then_conflict",
        "to_json_member",
        "depth_64",
        "depth_65",
      ])
      .optional(),
    gate: z.string().optional(),
    /** A refusal the method throws from its run, with the extra value of its code. */
    throwCode: z.string().optional(),
    extra: z.union([z.string(), z.number()]).optional(),
  })
  .strict();
type Params = z.infer<typeof paramsSchema>;

function parse(p: Record<string, unknown>, limits: StateLimits): Params {
  const v = paramsSchema.parse(p);
  if (v.value !== undefined && v.value.length > limits.maxValueBytes) throw new BridgeError("too_large");
  return v;
}

function method(name: string, writes: boolean): BridgeMethod<Params> {
  return {
    name,
    writes,
    parse,
    async run(...args: unknown[]) {
      const [tx, scope, params] = args as [Parameters<BridgeMethod["run"]>[0], BridgeScope, Params];
      runs.push({ method: name, args: args.length, scope, params });
      if (params.gate) {
        const g = gates.get(params.gate);
        if (!g) throw new Error(`no gate ${params.gate}`);
        g.arrive();
        await g.opened;
      }
      if (params.throwCode) throw new BridgeError(params.throwCode as BridgeError["code"], params.extra);
      if (writes) {
        // A string query: drizzle is not a dependency of the hub. Both values are the test's own.
        const q = (v: string) => `'${v.replace(/'/g, "''")}'`;
        await tx.execute(
          `INSERT INTO bridge_test_rows (item_id, value) VALUES (${q(scope.itemId)}, ${q(params.value ?? "v")})`,
        );
      }
      // A refusal after the write: the row must go with the transaction (review round 2).
      if (params.mode === "write_then_conflict") throw new BridgeError("conflict", 7);
      switch (params.mode) {
        case "big":
          return { result: "x".repeat(BRIDGE_ANSWER_MAX_BYTES) };
        case "bigint":
          return { result: 1n };
        case "none":
          return { result: undefined };
        case "undefined_member":
          return { result: { a: undefined } };
        case "nan":
          return { result: Number.NaN };
        case "date":
          return { result: new Date(0) };
        case "to_json_member":
          return { result: { value: { toJSON: 1 } } };
        case "depth_64":
          return { result: nested(BRIDGE_JSON_MAX_DEPTH) };
        case "depth_65":
          return { result: nested(BRIDGE_JSON_MAX_DEPTH + 1) };
        case "throw":
          throw new Error("the method failed: secret detail");
        default:
          return { result: { value: params.value ?? null } };
      }
    },
  } as BridgeMethod<Params>;
}

/** A JSON value `depth` levels deep: arrays inside one another around a number, the outermost counting 1. */
function nested(depth: number): unknown {
  let v: unknown = 0;
  for (let i = 0; i < depth; i++) v = [v];
  return v;
}

const MODULE: BridgeModule = {
  capability: "state",
  methods: [method("state.get", false), method("state.set", true)] as BridgeMethod[],
};

// ---- Hubs, items, calls -------------------------------------------------------------------

interface BridgeHub {
  app: ReturnType<typeof createApp>;
  bridge: BridgeService;
  config: ReturnType<typeof loadConfig>;
}

/** A hub with the test's module; `now` is the bridge's clock. */
function bridgeHub(
  env: Record<string, string> = {},
  opts: { now?: () => number; db?: DbHandle["db"]; modules?: BridgeModule[] } = {},
): BridgeHub {
  const config = loadConfig(baseEnv(env));
  const bridge = new BridgeService(config, opts.now ? { now: opts.now } : {});
  const app = createApp({
    config,
    db: opts.db ?? (hubPool as DbHandle).db,
    blobs: new MemoryBlobStore(),
    log: silentLog,
    bridgeModules: opts.modules ?? [MODULE],
    bridge,
  });
  return { app, bridge, config };
}

const PAGE = "<h1>Poll</h1>";

async function publish(
  hub: BridgeHub,
  owner: string,
  opts: { capabilities?: string[]; dataClass?: string } = {},
): Promise<{ itemId: string; versionId: string }> {
  const res = await hub.app.request(
    "/api/items",
    json(
      "POST",
      {
        kind: "html",
        title: `Poll ${randomBytes(2).toString("hex")}`,
        html: PAGE,
        data_class: opts.dataClass ?? "working",
        capabilities: opts.capabilities ?? ["state"],
      },
      session(owner),
    ),
  );
  expect(res.status, await res.clone().text()).toBe(201);
  const body = (await res.json()) as Json;
  return { itemId: body.item.id, versionId: body.version.id };
}

async function approve(hub: BridgeHub, owner: string, itemId: string, change: Json = { approve: ["state"] }) {
  const res = await hub.app.request(`/api/items/${itemId}/capabilities`, json("PUT", change, session(owner)));
  expect(res.status, await res.clone().text()).toBe(200);
}

async function renderId(hub: BridgeHub, who: Record<string, string>, itemId: string, versionId = "current") {
  const prefix = "X-Dev-Agent" in who ? "/api/cli" : "/api";
  const res = await hub.app.request(`${prefix}/items/${itemId}/versions/${versionId}/render`, {
    headers: who,
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as Json).render_id as string;
}

async function share(
  hub: BridgeHub,
  owner: string,
  itemId: string,
  people: { email: string; role: string }[],
) {
  const res = await hub.app.request(`/api/items/${itemId}/share`, json("POST", { people }, session(owner)));
  expect(res.status, await res.clone().text()).toBe(200);
}

/** An approved, working, interactive item declaring state, and the owner's render of it. */
async function ready(hub: BridgeHub, ownerName = "owner") {
  const owner = email(ownerName);
  const item = await publish(hub, owner);
  await approve(hub, owner, item.itemId);
  const render = await renderId(hub, session(owner), item.itemId);
  return { owner, ...item, render };
}

const callText = (m: string, params: Record<string, unknown> = {}) =>
  JSON.stringify({ hub: "call", v: 2, id: randomBytes(8).toString("hex"), method: m, params });

/** A valid state.get call whose `filler` value holds the byte 0xff in place of an "X". */
function invalidUtf8Call(): Uint8Array {
  const bytes = new TextEncoder().encode(callText("state.get", { filler: "aXb" }));
  const at = bytes.indexOf(0x58);
  if (at < 0) throw new Error("no X in the call");
  const out = bytes.slice();
  out[at] = 0xff;
  return out;
}

/** A body the test can watch: `pulled` says whether the server read a byte of it. */
function watchedBody(text: string) {
  const state = { pulled: false };
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(c) {
        state.pulled = true;
        c.enqueue(bytes);
        c.close();
      },
    },
    { highWaterMark: 0 },
  );
  return { stream, state };
}

interface CallOpts {
  headers?: Record<string, string>;
  body?: string | Uint8Array | ReadableStream<Uint8Array>;
  signal?: AbortSignal;
  versionId?: string;
}

/** A call as the app page's api.bridge sends one: the person's session, the render, JSON. */
function call(
  hub: BridgeHub,
  who: string,
  item: { itemId: string; versionId: string },
  render: string | null,
  text: string,
  opts: CallOpts = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    ...session(who),
    "Content-Type": "application/json",
    ...(render !== null ? { "X-Hub-Render": render } : {}),
    ...opts.headers,
  };
  const init: RequestInit & { duplex?: string } = {
    method: "POST",
    headers,
    body: opts.body ?? text,
    ...(opts.signal ? { signal: opts.signal } : {}),
  };
  if (opts.body instanceof ReadableStream) init.duplex = "half";
  return Promise.resolve(
    hub.app.request(
      new Request(
        `${APP_ORIGIN}/api/items/${item.itemId}/versions/${opts.versionId ?? item.versionId}/bridge`,
        init,
      ),
    ),
  );
}

async function answer(
  res: Response,
): Promise<{ status: number; body: Json; text: string; headers: Headers }> {
  const text = await res.text();
  return { status: res.status, body: JSON.parse(text), text, headers: res.headers };
}

/** The exact body of a bridge error answer. */
const errorText = (code: Parameters<typeof bridgeErrorBody>[0], extra?: unknown) =>
  JSON.stringify({ ok: false, error: bridgeErrorBody(code, extra) });

async function testRows(itemId: string): Promise<number> {
  const [r] = await t.handle.sql<
    { n: number }[]
  >`SELECT count(*)::int AS n FROM bridge_test_rows WHERE item_id = ${itemId}`;
  return r?.n ?? 0;
}

async function bridgeRows(itemId: string) {
  return t.handle.sql<{ outcome: string; reason: string | null; detail: Json; actor_user_id: string }[]>`
    SELECT outcome, reason, detail, actor_user_id FROM audit_events WHERE item_id = ${itemId} AND action = 'bridge.call'
    ORDER BY at, id`;
}
async function grantsOf(itemId: string): Promise<string[]> {
  return (
    await t.handle.sql<
      { capability: string }[]
    >`SELECT capability FROM capability_grants WHERE item_id = ${itemId} ORDER BY capability`
  ).map((r) => r.capability);
}
async function auditCount(itemId: string): Promise<number> {
  const [r] = await t.handle.sql<
    { n: number }[]
  >`SELECT count(*)::int AS n FROM audit_events WHERE item_id = ${itemId}`;
  return r?.n ?? 0;
}
async function userId(address: string): Promise<string> {
  const [u] = await t.handle.sql<{ id: string }[]>`SELECT id FROM users WHERE email = ${address}`;
  if (!u) throw new Error(`no user ${address}`);
  return u.id;
}

/** Polls `f` until it holds, yielding to the event loop between looks (a barrier, not a sleep). */
async function until(f: () => boolean | Promise<boolean>, what: string, limit = 20_000): Promise<void> {
  const start = Date.now();
  while (!(await f())) {
    if (Date.now() - start > limit) throw new Error(`never: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/**
 * Runs `change` in a transaction of the test's own that first locks the item row FOR UPDATE (as
 * a sharing change, an approval and a deletion do), then starts `write`, waits until `write` is
 * blocked behind this transaction's backend (pg_blocking_pids), runs `whileBlocked`, and commits.
 * Returns `write`'s promise.
 */
async function behindLockedChange<T>(
  itemId: string,
  change: (tx: DbHandle["sql"]) => Promise<unknown>,
  write: () => Promise<T>,
  whileBlocked: () => Promise<void> | void = () => {},
): Promise<T> {
  let started: Promise<T> | undefined;
  await t.handle.sql.begin(async (tx) => {
    const [me] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    await tx`SELECT id FROM items WHERE id = ${itemId} FOR UPDATE`;
    await change(tx as unknown as DbHandle["sql"]);
    started = write();
    started.catch(() => {});
    await until(async () => {
      const [b] = await t.handle.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${me?.pid ?? -1} = ANY(pg_blocking_pids(pid))`;
      return (b?.n ?? 0) > 0;
    }, "the write waited for the item row lock");
    await whileBlocked();
  });
  if (!started) throw new Error("the write never started");
  return started;
}

const zero = (hub: BridgeHub) => hub.bridge.admission.inFlight === 0 && hub.bridge.admission.items === 0;

// ---- Who may call (step 1, step 2) --------------------------------------------------------

describe("who may call", () => {
  it("an agent token is 403 in the general body, before a place is taken or a byte read", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const agent = devAgent(s.owner, ["read", "publish"]);
    const body = watchedBody(callText("state.get"));
    const res = await hub.app.request(
      new Request(`${APP_ORIGIN}/api/cli/items/${s.itemId}/versions/${s.versionId}/bridge`, {
        method: "POST",
        headers: { ...agent, "Content-Type": "application/json", "X-Hub-Render": s.render },
        body: body.stream,
        duplex: "half",
      } as RequestInit),
    );
    const a = await answer(res);
    expect(a.status).toBe(403);
    expect(a.body).toEqual({ error: { code: "forbidden", message: expect.any(String) } });
    expect(body.state.pulled).toBe(false);
    expect(runsFor(s.itemId)).toEqual([]);
  });

  it("a signed-in call without Origin, with another Origin and without X-Hub-Request is 403 each (rule (d)); no sign-in is 401", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const cases: [string, Record<string, string>, number][] = [
      ["no Origin", { "X-Dev-User": s.owner, "X-Hub-Request": "1" }, 403],
      [
        "another Origin",
        { "X-Dev-User": s.owner, Origin: "https://evil.example", "X-Hub-Request": "1" },
        403,
      ],
      ["no X-Hub-Request", { "X-Dev-User": s.owner, Origin: APP_ORIGIN }, 403],
      ["no sign-in", { Origin: APP_ORIGIN, "X-Hub-Request": "1" }, 401],
    ];
    for (const [what, headers, status] of cases) {
      const body = watchedBody(callText("state.get"));
      const res = await hub.app.request(
        new Request(`${APP_ORIGIN}/api/items/${s.itemId}/versions/${s.versionId}/bridge`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json", "X-Hub-Render": s.render },
          body: body.stream,
          duplex: "half",
        } as RequestInit),
      );
      const a = await answer(res);
      expect([what, a.status, "ok" in a.body, body.state.pulled]).toEqual([what, status, false, false]);
    }
    expect(runsFor(s.itemId)).toEqual([]);
  });
});

// ---- The render (step 4) ------------------------------------------------------------------

describe("the render a call names", () => {
  it("a call of the owner's own render is served, with exactly the body the method's answer encodes", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const a = await answer(await call(hub, s.owner, s, s.render, callText("state.get", { value: "hi" })));
    expect(a.status).toBe(200);
    expect(a.text).toBe('{"ok":true,"result":{"value":"hi"}}');
    expect(a.headers.get("content-type")).toBe("application/json");
    expect(a.headers.get("cache-control")).toBe("no-store");
    expect(decodeBridgeAnswer(a.body)).toEqual({ ok: true, result: { value: "hi" } });
  });

  it("no header, another person's render, another item's, another version's, a static render, a raw read's row and an agent's render: each render_required, not audited", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const bob = email("bob");
    await share(hub, s.owner, s.itemId, [{ email: bob, role: "editor" }]);
    const bobsRender = await renderId(hub, session(bob), s.itemId);
    const other = await publish(hub, s.owner);
    const otherRender = await renderId(hub, session(s.owner), other.itemId);
    // Another version: version 2 is current; the owner's render is of version 1.
    const v2 = await hub.app.request(
      `/api/items/${s.itemId}/versions`,
      json("POST", { kind: "html", html: "<p>2</p>" }, session(s.owner)),
    );
    expect(v2.status).toBe(201);
    const v2Id = ((await v2.json()) as Json).version.id as string;
    const confidential = await publish(hub, s.owner, { dataClass: "confidential" });
    const staticRender = await renderId(hub, session(s.owner), confidential.itemId);
    const raw = await hub.app.request(`/api/items/${s.itemId}/versions/${s.versionId}/content`, {
      headers: session(s.owner),
    });
    expect(raw.status).toBe(200);
    const [rawRow] = await t.handle.sql<{ id: string }[]>`
      SELECT id FROM audit_events WHERE item_id = ${s.itemId} AND action = 'item.open' AND detail->>'mode' IS NULL`;
    const agent = devAgent(s.owner, ["read"]);
    const agentRender = await renderId(hub, agent, s.itemId, s.versionId);

    const before = await auditCount(s.itemId);
    const cases: [string, string, { itemId: string; versionId: string }, string | null][] = [
      ["no X-Hub-Render", s.owner, s, null],
      ["a malformed id", s.owner, s, "not-a-render"],
      ["another person's render", s.owner, s, bobsRender],
      ["a render of another item", s.owner, s, otherRender],
      ["a render of another version", s.owner, { itemId: s.itemId, versionId: v2Id }, s.render],
      ["a static render", s.owner, confidential, staticRender],
      ["the item.open row of a raw read", s.owner, s, rawRow?.id ?? ""],
      ["the person's agent's render", s.owner, s, agentRender],
      ["`current` is not a version", s.owner, { itemId: s.itemId, versionId: "current" }, s.render],
    ];
    for (const [what, who, item, render] of cases) {
      const body = watchedBody(callText("state.get"));
      const a = await answer(await call(hub, who, item, render, "", { body: body.stream }));
      expect([what, a.status, a.body]).toEqual([
        what,
        403,
        { error: { code: "render_required", message: expect.any(String) } },
      ]);
      expect([what, body.state.pulled]).toEqual([what, false]);
    }
    expect(await auditCount(s.itemId)).toBe(before);
    expect(await auditCount(confidential.itemId), "its publish and its render, nothing more").toBe(2);
    expect(runs.filter((r) => [s.itemId, confidential.itemId].includes(r.scope.itemId))).toEqual([]);
  });

  it("after a call that was served, the same id sent by another person who can open the item is render_required (control: the memory keyed by the id alone)", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const bob = email("bob");
    await share(hub, s.owner, s.itemId, [{ email: bob, role: "editor" }]);
    expect((await call(hub, s.owner, s, s.render, callText("state.get"))).status).toBe(200);
    const a = await answer(await call(hub, bob, s, s.render, callText("state.get")));
    expect([a.status, a.body.error?.code]).toEqual([403, "render_required"]);
  });

  it("a render older than the limit is render_required; one served once and remembered is render_required once the clock passes the limit (control: the age judged only when the row is read)", async () => {
    let now = Date.now();
    const hub = bridgeHub({ BRIDGE_RENDER_MAX_AGE_SECONDS: "60" }, { now: () => now });
    const s = await ready(hub);
    expect((await call(hub, s.owner, s, s.render, callText("state.get"))).status).toBe(200);
    now += 61_000;
    const a = await answer(await call(hub, s.owner, s, s.render, callText("state.get")));
    expect([a.status, a.body.error?.code]).toEqual([403, "render_required"]);

    // Never remembered: a second render, first named after the limit.
    const fresh = await renderId(hub, session(s.owner), s.itemId);
    now += 61_000;
    const b = await answer(await call(hub, s.owner, s, fresh, callText("state.get")));
    expect([b.status, b.body.error?.code]).toEqual([403, "render_required"]);
  });
});

// ---- The capability (step 12) -------------------------------------------------------------

describe("the capability", () => {
  it("not declared, on a confidential item with scripts on, not approved: 403 with the bridge answer of each code, one denied row each after ten calls", async () => {
    const hub = bridgeHub();
    const owner = email("caps-owner");
    const none = await publish(hub, owner, { capabilities: [] });
    const conf = await publish(hub, owner, { dataClass: "confidential" });
    const mode = await hub.app.request(
      `/api/items/${conf.itemId}/render-mode`,
      json("PUT", { interactive: true }, session(owner)),
    );
    expect(mode.status).toBe(200);
    const waiting = await publish(hub, owner);
    for (const [item, code] of [
      [none, "not_declared"],
      [conf, "not_effective"],
      [waiting, "not_approved"],
    ] as const) {
      const r = await renderId(hub, session(owner), item.itemId);
      for (let i = 0; i < 10; i++) {
        const a = await answer(await call(hub, owner, item, r, callText("state.get")));
        expect([code, a.status, a.text]).toEqual([code, 403, errorText(code, "state")]);
      }
      const rows = await bridgeRows(item.itemId);
      expect(rows).toEqual([
        {
          outcome: "denied",
          reason: code,
          detail: { method: "state.get", code, renderId: r },
          actor_user_id: await userId(owner),
        },
      ]);
      expect(runsFor(item.itemId)).toEqual([]);
    }
  });

  it("revoked since the render: the next call is not_approved; approved again: served", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    expect((await call(hub, s.owner, s, s.render, callText("state.get"))).status).toBe(200);
    await approve(hub, s.owner, s.itemId, { revoke: ["state"] });
    const a = await answer(await call(hub, s.owner, s, s.render, callText("state.get")));
    expect([a.status, a.text]).toEqual([403, errorText("not_approved", "state")]);
    await approve(hub, s.owner, s.itemId);
    expect((await call(hub, s.owner, s, s.render, callText("state.get"))).status).toBe(200);
  });

  it("with an empty registry a call is unknown_method, the one answer such a build can give", async () => {
    const hub = bridgeHub({}, { modules: [] });
    const owner = email("empty-owner");
    const item = await publish(hub, owner);
    const r = await renderId(hub, session(owner), item.itemId);
    const a = await answer(await call(hub, owner, item, r, callText("none.none")));
    expect([a.status, a.text]).toEqual([400, errorText("unknown_method")]);
    const b = await answer(await call(hub, owner, item, r, callText("state.get")));
    expect([b.status, b.text]).toEqual([400, errorText("unknown_method")]);
  });
});

// ---- Access (step 11) ---------------------------------------------------------------------

describe("access", () => {
  it("removed between two calls: the standard 404 and one denied row, also after ten calls; given back: served", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const bob = email("bob");
    await share(hub, s.owner, s.itemId, [{ email: bob, role: "viewer" }]);
    const r = await renderId(hub, session(bob), s.itemId);
    expect((await call(hub, bob, s, r, callText("state.get"))).status).toBe(200);
    const removed = await hub.app.request(
      `/api/items/${s.itemId}/share`,
      json("POST", { remove_people: [bob] }, session(s.owner)),
    );
    expect(removed.status).toBe(200);
    for (let i = 0; i < 11; i++) {
      const a = await answer(await call(hub, bob, s, r, callText("state.get")));
      expect([a.status, a.body]).toEqual([404, { error: { code: "not_found", message: "not found" } }]);
    }
    expect(await bridgeRows(s.itemId)).toEqual([
      {
        outcome: "denied",
        reason: "no_access",
        detail: { method: "state.get", code: "not_found", renderId: r },
        actor_user_id: await userId(bob),
      },
    ]);
    await share(hub, s.owner, s.itemId, [{ email: bob, role: "viewer" }]);
    expect((await call(hub, bob, s, r, callText("state.get"))).status).toBe(200);
  });

  it("removed while a write waits for the item row lock: the write is refused and stores nothing (control: loadItemWithRank locking and reading the rank in one statement)", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const bob = email("bob");
    await share(hub, s.owner, s.itemId, [{ email: bob, role: "editor" }]);
    const r = await renderId(hub, session(bob), s.itemId);
    const bobId = await userId(bob);
    const res = await behindLockedChange(
      s.itemId,
      (tx) =>
        tx`DELETE FROM grants WHERE item_id = ${s.itemId} AND principal_type = 'user' AND principal_id = ${bobId}`,
      () => call(hub, bob, s, r, callText("state.set", { value: "late" })),
    );
    const a = await answer(res);
    expect([a.status, a.body]).toEqual([404, { error: { code: "not_found", message: "not found" } }]);
    expect(await testRows(s.itemId)).toBe(0);
    expect(runsFor(s.itemId)).toEqual([]);
  });

  it("a revocation while a write waits for the item row lock: the write is not_approved and stores nothing (control: the grants read before the lock)", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const res = await behindLockedChange(
      s.itemId,
      (tx) => tx`DELETE FROM capability_grants WHERE item_id = ${s.itemId}`,
      () => call(hub, s.owner, s, s.render, callText("state.set", { value: "late" })),
    );
    const a = await answer(res);
    expect([a.status, a.text]).toEqual([403, errorText("not_approved", "state")]);
    expect(await testRows(s.itemId)).toBe(0);
    expect(runsFor(s.itemId)).toEqual([]);
  });

  it("a method is handed three arguments and a scope of exactly orgId, itemId and limits", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    expect((await call(hub, s.owner, s, s.render, callText("state.set", { value: "a" }))).status).toBe(200);
    const [run] = runsFor(s.itemId);
    expect(run?.args).toBe(3);
    expect(Object.keys(run?.scope ?? {}).sort()).toEqual(["itemId", "limits", "orgId"]);
    expect(run?.params).toEqual({ value: "a" });
    expect(await testRows(s.itemId)).toBe(1);
  });
});

// ---- Bounds (steps 3, 5, 6, 10) -----------------------------------------------------------

describe("bounds", () => {
  it("the rate for a render: the call over it is rate_limited with the counter's seconds times 1000, its body not read; a second render is untouched", async () => {
    const now = Date.now();
    const hub = bridgeHub(
      { BRIDGE_RATE_MAX_CALLS: "3", BRIDGE_RATE_WINDOW_SECONDS: "10" },
      { now: () => now },
    );
    const s = await ready(hub);
    for (let i = 0; i < 3; i++)
      expect((await call(hub, s.owner, s, s.render, callText("state.get"))).status).toBe(200);
    const body = watchedBody(callText("state.get"));
    const a = await answer(await call(hub, s.owner, s, s.render, "", { body: body.stream }));
    expect([a.status, a.text, body.state.pulled]).toEqual([429, errorText("rate_limited", 10_000), false]);
    const second = await renderId(hub, session(s.owner), s.itemId);
    expect((await call(hub, s.owner, s, second, callText("state.get"))).status).toBe(200);
  });

  it("the write rate set to 3: the fourth write is rate_limited, a read is served", async () => {
    const now = Date.now();
    const hub = bridgeHub(
      { BRIDGE_WRITE_RATE_MAX_CALLS: "3", BRIDGE_WRITE_RATE_WINDOW_SECONDS: "60" },
      { now: () => now },
    );
    const s = await ready(hub);
    for (let i = 0; i < 3; i++) {
      expect((await call(hub, s.owner, s, s.render, callText("state.set", { value: `${i}` }))).status).toBe(
        200,
      );
    }
    const a = await answer(await call(hub, s.owner, s, s.render, callText("state.set", { value: "4" })));
    expect([a.status, a.text]).toEqual([429, errorText("rate_limited", 60_000)]);
    expect(await testRows(s.itemId)).toBe(3);
    expect((await call(hub, s.owner, s, s.render, callText("state.get"))).status).toBe(200);
  });

  it("one more than the item's count in flight is 503 busy, its body not read, while another item is served; the counts end at zero", async () => {
    const hub = bridgeHub({ BRIDGE_MAX_IN_FLIGHT_PER_ITEM: "2" });
    const s = await ready(hub);
    const other = await ready(hub, "other");
    const g = newGate();
    const held = [0, 1].map(() => call(hub, s.owner, s, s.render, callText("state.get", { gate: g.name })));
    await until(() => g.arrivals() === 2, "both calls reached the gate");
    expect(hub.bridge.admission.inFlightFor(s.itemId)).toBe(2);
    const body = watchedBody(callText("state.get"));
    const a = await answer(await call(hub, s.owner, s, s.render, "", { body: body.stream }));
    expect([
      a.status,
      a.body.error?.code,
      "ok" in a.body,
      a.headers.get("retry-after"),
      body.state.pulled,
    ]).toEqual([503, "busy", false, "1", false]);
    expect((await call(hub, other.owner, other, other.render, callText("state.get"))).status).toBe(200);
    g.open();
    for (const r of await Promise.all(held)) expect(r.status).toBe(200);
    await until(() => zero(hub), "the counts are at zero");
  });

  it("one more than the process's count in flight is 503 busy, its body not read", async () => {
    const hub = bridgeHub({ BRIDGE_MAX_IN_FLIGHT: "2" });
    const s = await ready(hub);
    const other = await ready(hub, "other");
    const g = newGate();
    const held = [0, 1].map(() => call(hub, s.owner, s, s.render, callText("state.get", { gate: g.name })));
    await until(() => g.arrivals() === 2, "both calls reached the gate");
    const body = watchedBody(callText("state.get"));
    const a = await answer(await call(hub, other.owner, other, other.render, "", { body: body.stream }));
    expect([a.status, a.body.error?.code, "ok" in a.body, body.state.pulled]).toEqual([
      503,
      "busy",
      false,
      false,
    ]);
    g.open();
    await Promise.all(held);
    await until(() => zero(hub), "the counts are at zero");
  });

  it("eleven calls of one render held at a barrier are all admitted: the broker's ten is no limit of the hub's", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const g = newGate();
    const held = Array.from({ length: 11 }, () =>
      call(hub, s.owner, s, s.render, callText("state.get", { gate: g.name })),
    );
    await until(() => g.arrivals() === 11, "eleven calls reached the gate");
    g.open();
    expect((await Promise.all(held)).map((r) => r.status)).toEqual(Array(11).fill(200));
  });

  it("after an answer, an error and a client that went away, the counts are at zero", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    expect((await call(hub, s.owner, s, s.render, callText("state.get"))).status).toBe(200);
    expect((await call(hub, s.owner, s, s.render, "not json")).status).toBe(400);
    const g = newGate();
    const client = new AbortController();
    const gone = call(hub, s.owner, s, s.render, callText("state.get", { gate: g.name }), {
      signal: client.signal,
    });
    await g.reached;
    client.abort();
    await gone.catch(() => null);
    g.open();
    await until(() => zero(hub), "the counts are at zero");
  });
});

// ---- The body (step 7) --------------------------------------------------------------------

describe("the body", () => {
  it("over the limit in bytes: by Content-Length before a byte is read, and without one cut off at the limit; both 413 too_large", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const over = BRIDGE_REQUEST_MAX_BYTES + 1;
    const declared = watchedBody("x".repeat(over));
    const a = await answer(
      await call(hub, s.owner, s, s.render, "", {
        body: declared.stream,
        headers: { "Content-Length": String(over) },
      }),
    );
    expect([a.status, a.text, declared.state.pulled]).toEqual([413, errorText("too_large"), false]);
    let pulled = 0;
    const chunk = new Uint8Array(16 * 1024).fill(0x41);
    const endless = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          pulled += chunk.byteLength;
          c.enqueue(chunk);
        },
      },
      { highWaterMark: 0 },
    );
    const b = await answer(await call(hub, s.owner, s, s.render, "", { body: endless }));
    expect([b.status, b.text]).toEqual([413, errorText("too_large")]);
    expect(pulled).toBeLessThanOrEqual(BRIDGE_REQUEST_MAX_BYTES + 2 * chunk.byteLength);
    expect(runsFor(s.itemId)).toEqual([]);
  });

  it("a well-formed call of 65537 characters, all ASCII, is 413 too_large and not run (control: the length check taken out answers 400); exactly 65536, and one of three-byte characters within the cap, are served", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const base = callText("state.get", { filler: "" });
    const pad = (n: number, c = "a") => callText("state.get", { filler: c.repeat(n) });
    const exact = pad(65536 - base.length);
    expect(exact.length).toBe(65536);
    const longer = pad(65537 - base.length);
    expect(longer.length).toBe(65537);
    const a = await answer(await call(hub, s.owner, s, s.render, longer));
    expect([a.status, a.text]).toEqual([413, errorText("too_large")]);
    expect(runsFor(s.itemId)).toEqual([]);
    // Three bytes each: 60000 characters, 180000 bytes, within the cap and the byte limit.
    const wide = pad(60000, "€");
    expect(wide.length).toBeLessThanOrEqual(65536);
    expect(new TextEncoder().encode(wide).byteLength).toBeLessThan(BRIDGE_REQUEST_MAX_BYTES);
    expect(new TextEncoder().encode(wide).byteLength).toBeGreaterThan(65536 * 2);
    for (const text of [exact, wide]) {
      const r = await answer(await call(hub, s.owner, s, s.render, text));
      expect([r.status, r.text]).toEqual([200, '{"ok":true,"result":{"value":null}}']);
    }
    expect(runsFor(s.itemId)).toHaveLength(2);
  });

  it("not JSON, not UTF-8, another media type and JSON that is not a call are 400 invalid_params, and nothing is run", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const cases: [string, CallOpts | string][] = [
      ["not JSON", "{nope"],
      // One byte inside a quoted value replaced by 0xff, the only fault of an otherwise valid call
      // to a registered method: a decoder without `fatal` would read U+FFFD there, inside valid JSON.
      ["not UTF-8", { body: invalidUtf8Call() }],
      ["another media type", { body: callText("state.get"), headers: { "Content-Type": "text/plain" } }],
      ["not a call", JSON.stringify({ hub: "call", v: 2, method: "state.get", params: {} })],
      [
        "an unnamed member",
        JSON.stringify({ hub: "call", v: 2, id: "0123456789abcdef", method: "state.get", params: {}, x: 1 }),
      ],
    ];
    for (const [what, c] of cases) {
      const a = await answer(
        typeof c === "string"
          ? await call(hub, s.owner, s, s.render, c)
          : await call(hub, s.owner, s, s.render, "", c),
      );
      expect([what, runsFor(s.itemId).length], "the method was not run").toEqual([what, 0]);
      expect([what, a.status, a.text]).toEqual([what, 400, errorText("invalid_params")]);
    }
    expect(runsFor(s.itemId)).toEqual([]);
  });

  it("the three bytes of a byte order mark and then a valid call are 400 invalid_params, not run (control: the decoder that drops the mark serves it)", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const text = new TextEncoder().encode(callText("state.get"));
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...text]);
    const a = await answer(await call(hub, s.owner, s, s.render, "", { body: withBom }));
    expect([a.status, a.text]).toEqual([400, errorText("invalid_params")]);
    expect(runsFor(s.itemId)).toEqual([]);
  });

  it("a call within the limits made of three-byte characters is served", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const text = callText("state.get", { value: "€".repeat(16000) });
    expect(new TextEncoder().encode(text).byteLength).toBeGreaterThan(48_000);
    const a = await answer(await call(hub, s.owner, s, s.render, text));
    expect(a.status).toBe(200);
    expect(a.body.result.value).toBe("€".repeat(16000));
  });
});

// ---- The answer ---------------------------------------------------------------------------

describe("the answer", () => {
  it("an error from the method's parse is the fixed invalid_params body: no text of the ZodError reaches the wire", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const a = await answer(await call(hub, s.owner, s, s.render, callText("state.get", { unexpected: 1 })));
    expect([a.status, a.text]).toEqual([400, errorText("invalid_params")]);
    expect(decodeBridgeAnswer(a.body)).toEqual(a.body);
    expect(a.text).not.toMatch(/unexpected|Unrecognized|key/i);
    const big = await answer(
      await call(hub, s.owner, s, s.render, callText("state.get", { value: "v".repeat(16385) })),
    );
    expect([big.status, big.text]).toEqual([413, errorText("too_large")]);
  });

  it("a writing method whose result is over BRIDGE_ANSWER_MAX_BYTES, or a BigInt, is the general 500 without ok, and its write is not kept (control: the body encoded after the commit)", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    for (const mode of ["big", "bigint"]) {
      const a = await answer(await call(hub, s.owner, s, s.render, callText("state.set", { mode })));
      expect([mode, a.status, a.body]).toEqual([
        mode,
        500,
        { error: { code: "internal", message: "internal error" } },
      ]);
    }
    expect(runsFor(s.itemId)).toHaveLength(2);
    expect(await testRows(s.itemId)).toBe(0);
  });

  it("a writing method with no result, a member that is undefined, NaN or a Date is the general 500, nothing committed (control: the encoder without its walk of the value)", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    for (const mode of ["none", "undefined_member", "nan", "date"]) {
      const a = await answer(await call(hub, s.owner, s, s.render, callText("state.set", { mode })));
      expect([mode, a.status, "ok" in a.body]).toEqual([mode, 500, false]);
    }
    expect(await testRows(s.itemId)).toBe(0);
  });

  it("a method that throws is the general 500 and the text it threw is not on the wire", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const a = await answer(await call(hub, s.owner, s, s.render, callText("state.set", { mode: "throw" })));
    expect([a.status, a.text]).toEqual([
      500,
      JSON.stringify({ error: { code: "internal", message: "internal error" } }),
    ]);
    // One log line, with the method's name and the error's name, never its text.
    expect(logged.mock.calls.map((c) => String(c[0]))).toEqual([
      "hub: bridge: the method state.set failed (Error)",
    ]);
    logged.mockRestore();
    expect(await testRows(s.itemId)).toBe(0);
  });
});

// ---- The deadline -------------------------------------------------------------------------

describe("the deadline", () => {
  it("a write behind a lock the test holds is answered 503 at the deadline, stores nothing, and its places are back once the statement has returned (control: no timeouts set)", async () => {
    const hub = bridgeHub({ BRIDGE_CALL_DEADLINE_SECONDS: "1" });
    const s = await ready(hub);
    let res: Response | undefined;
    let placesBackWhileHeld = false;
    await t.handle.sql.begin(async (tx) => {
      await tx`SELECT id FROM items WHERE id = ${s.itemId} FOR UPDATE`;
      res = await call(hub, s.owner, s, s.render, callText("state.set", { value: "late" }));
      // The lock is still held: only the lock timeout can have ended the statement.
      try {
        await until(() => zero(hub), "the places are back while the lock is held", 5000);
        placesBackWhileHeld = true;
      } catch {
        placesBackWhileHeld = false;
      }
    });
    const a = await answer(res as Response);
    expect([a.status, a.body]).toEqual([
      503,
      { error: { code: "deadline_exceeded", message: expect.any(String) } },
    ]);
    expect(placesBackWhileHeld).toBe(true);
    await until(() => zero(hub), "the counts are at zero");
    expect(await testRows(s.itemId)).toBe(0);
    expect(runsFor(s.itemId)).toEqual([]);
  });

  it("a body of which half is sent is answered 503 at the deadline, its places are back while the body is open, and it is never parsed (control: the reader not given the signal)", async () => {
    const hub = bridgeHub({ BRIDGE_CALL_DEADLINE_SECONDS: "1" });
    const s = await ready(hub);
    const bytes = new TextEncoder().encode(callText("state.get"));
    const half = Math.floor(bytes.length / 2);
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        c.enqueue(bytes.slice(0, half));
      },
      cancel() {
        cancelled = true;
      },
    });
    const a = await answer(await call(hub, s.owner, s, s.render, "", { body: stream }));
    expect([a.status, a.body.error?.code]).toEqual([503, "deadline_exceeded"]);
    let back = false;
    try {
      await until(() => zero(hub), "the places are back while the body is still open", 5000);
      back = true;
    } catch {
      back = false;
    }
    expect(back).toBe(true);
    expect(cancelled).toBe(true);
    try {
      controller.enqueue(bytes.slice(half));
      controller.close();
    } catch {
      // cancelled: nothing more can be sent
    }
    await until(() => zero(hub), "the counts are at zero");
    expect(runsFor(s.itemId)).toEqual([]);
  });

  it("a client that goes away during a method leaves nothing committed and the counts at zero (control: the request's signal left out)", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const g = newGate();
    const client = new AbortController();
    const res = call(hub, s.owner, s, s.render, callText("state.set", { value: "gone", gate: g.name }), {
      signal: client.signal,
    });
    await g.reached;
    client.abort();
    // The method goes on at once; only the look before the commit can stop its write now.
    g.open();
    const a = await answer(await res);
    expect([a.status, a.body.error?.code]).toEqual([503, "deadline_exceeded"]);
    await until(() => zero(hub), "the counts are at zero");
    expect(await testRows(s.itemId)).toBe(0);
  });

  it("a client that goes away while its write waits for the item row lock, which the test then gives: the method is not run (control: no look at the signal before the method)", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const client = new AbortController();
    let res: Response | undefined;
    await behindLockedChange(
      s.itemId,
      async () => {},
      () =>
        call(hub, s.owner, s, s.render, callText("state.set", { value: "waited" }), {
          signal: client.signal,
        }),
      async () => {
        client.abort();
      },
    ).then((r) => {
      res = r;
    });
    const a = await answer(res as Response);
    expect([a.status, a.body.error?.code]).toEqual([503, "deadline_exceeded"]);
    await until(() => zero(hub), "the counts are at zero");
    expect(runsFor(s.itemId)).toEqual([]);
    expect(await testRows(s.itemId)).toBe(0);
  });

  it("the stated limit: with every connection of the hub's pool held, a request to the route waits in its sign-in, takes no place and is served once a connection is let go (a direct call, answered at its deadline, is the barrier)", async () => {
    const setup = bridgeHub();
    const s = await ready(setup);
    const small = connect(t.handle.url, { max: 2 });
    try {
      // The same organisation as the hub that made the render (the sign-in finds the person by it).
      const config = loadConfig(
        baseEnv({ BRIDGE_CALL_DEADLINE_SECONDS: "1", ORG_NAME: setup.config.orgName }),
      );
      const bridge = new BridgeService(config);
      const deps = { db: small.db, blobs: new MemoryBlobStore() };
      const ctx: ops.OpsContext = {
        config,
        deps,
        waits: new WaitService(),
        served: new Set(["state"]),
        bridgeMethods: bridgeMethods([MODULE]),
        bridge,
      };
      const app = createApp({
        config,
        db: small.db,
        blobs: deps.blobs,
        log: silentLog,
        bridgeModules: [MODULE],
        bridge,
      });
      // Warm both connections, then hold them.
      await Promise.all([small.sql`SELECT 1`, small.sql`SELECT 1`]);
      const held = [await small.sql.reserve(), await small.sql.reserve()];
      const ownerId = await userId(s.owner);
      // The route: its sign-in waits for a connection, before any place is taken.
      let routeAnswered = false;
      const route = Promise.resolve(
        app.request(
          new Request(`${APP_ORIGIN}/api/items/${s.itemId}/versions/${s.versionId}/bridge`, {
            method: "POST",
            headers: { ...session(s.owner), "Content-Type": "application/json", "X-Hub-Render": s.render },
            body: callText("state.get"),
          }),
        ),
      ).then((r) => {
        routeAnswered = true;
        return r;
      });
      let settled = false;
      const direct = ops
        .bridgeCall(
          ctx,
          { kind: "user", userId: ownerId },
          {
            itemId: s.itemId,
            versionId: s.versionId,
            request: new Request("http://x/", {
              method: "POST",
              headers: { "Content-Type": "application/json", "X-Hub-Render": s.render },
              body: callText("state.get"),
            }),
          },
        )
        .then(
          () => "served",
          (e: unknown) => (e instanceof HttpError ? e.code : String(e)),
        )
        .finally(() => {
          settled = true;
        });
      let answeredWhileHeld = false;
      try {
        await until(() => settled, "ops.bridgeCall answered while the pool is held", 6000);
        answeredWhileHeld = true;
      } catch {
        answeredWhileHeld = false;
      }
      expect(answeredWhileHeld).toBe(true);
      expect(await direct).toBe("deadline_exceeded");
      expect(bridge.admission.inFlight, "the direct call keeps its place; the route's took none").toBe(1);
      expect(routeAnswered).toBe(false);
      held[0]?.release();
      await until(() => bridge.admission.inFlight === 0, "the place is back once a connection is let go");
      const r = await route;
      expect(r.status).toBe(200);
      held[1]?.release();
    } finally {
      await small.close();
    }
  });
});

describe("configuration", () => {
  it("the bridge's variables have the design's defaults, and the deadline is at most 20 seconds", () => {
    expect(loadConfig(baseEnv()).bridge).toEqual({
      rateMaxCalls: 200,
      rateWindowSeconds: 10,
      writeRateMaxCalls: 60,
      writeRateWindowSeconds: 60,
      renderMaxAgeSeconds: 86_400,
      maxInFlightPerItem: 30,
      maxInFlight: 100,
      maxFileInFlight: 4,
      callDeadlineSeconds: 20,
    });
    expect(() => loadConfig(baseEnv({ BRIDGE_CALL_DEADLINE_SECONDS: "21" }))).toThrow(/at most 20/);
    expect(() => loadConfig(baseEnv({ BRIDGE_MAX_IN_FLIGHT: "0" }))).toThrow(/BRIDGE_MAX_IN_FLIGHT/);
  });
});

// ---- Review round 1 -------------------------------------------------------------------------

/** Waits until some backend is blocked behind `pid` (pg_blocking_pids), polling, never sleeping a fixed time. */
async function blockedBehind(pid: number, what: string, atLeast = 1): Promise<void> {
  await until(async () => {
    const [b] = await t.handle.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`;
    return (b?.n ?? 0) >= atLeast;
  }, what);
}

describe("the denied row: reserved while its insert is in flight (review F2)", () => {
  it("an insert that fails does not use up the render's row, and does not change the answer: one row after two more calls", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    await approve(hub, s.owner, s.itemId, { revoke: ["state"] });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await t.handle.sql`INSERT INTO bridge_test_fail (render_id) VALUES (${s.render})`;
      const first = await answer(await call(hub, s.owner, s, s.render, callText("state.get")));
      expect(await bridgeRows(s.itemId)).toEqual([]);
      await t.handle.sql`DELETE FROM bridge_test_fail WHERE render_id = ${s.render}`;
      const second = await answer(await call(hub, s.owner, s, s.render, callText("state.get")));
      const third = await answer(await call(hub, s.owner, s, s.render, callText("state.get")));
      for (const a of [first, second, third]) {
        expect([a.status, a.text]).toEqual([403, errorText("not_approved", "state")]);
      }
      expect((await bridgeRows(s.itemId)).map((r) => [r.reason, r.detail.code])).toEqual([
        ["not_approved", "not_approved"],
      ]);
      expect(logged.mock.calls.map((c) => String(c[0]))).toEqual([
        expect.stringMatching(/^hub: bridge: the denied bridge\.call row could not be written \(/),
      ]);
    } finally {
      logged.mockRestore();
    }
  });

  it("two calls at the same moment write one row: the second, met while the first's insert is held, writes nothing", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    await approve(hub, s.owner, s.itemId, { revoke: ["state"] });
    await t.handle.sql`INSERT INTO bridge_test_hold (render_id) VALUES (${s.render})`;
    let second: { status: number; text: string } | undefined;
    let first: Promise<Response> | undefined;
    await t.handle.sql.begin(async (tx) => {
      const [me] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await tx`SELECT pg_advisory_xact_lock(${HOLD_KEY})`;
      first = call(hub, s.owner, s, s.render, callText("state.get"));
      first.catch(() => {});
      await blockedBehind(me?.pid ?? -1, "the first call's denied row waits at the barrier");
      // The second call: answered while the first's insert is held, or held there too.
      let secondDone = false;
      const pending = call(hub, s.owner, s, s.render, callText("state.get")).then(async (r) => {
        secondDone = true;
        return answer(r);
      });
      pending.catch(() => {});
      await until(async () => {
        if (secondDone) return true;
        const [b] = await t.handle.sql<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${me?.pid ?? -1} = ANY(pg_blocking_pids(pid))`;
        return (b?.n ?? 0) >= 2;
      }, "the second call was answered or held at the barrier too");
      if (secondDone) second = await pending;
      else void pending.then((a) => (second = a));
    });
    const a = await answer(await (first as Promise<Response>));
    await until(() => second !== undefined, "the second call was answered");
    for (const x of [a, second as { status: number; text: string }]) {
      expect([x.status, x.text]).toEqual([403, errorText("not_approved", "state")]);
    }
    expect(await bridgeRows(s.itemId)).toHaveLength(1);
    await t.handle.sql`DELETE FROM bridge_test_hold WHERE render_id = ${s.render}`;
  });
});

describe("the order of neighbouring checks (review F3)", () => {
  it("4 before 5: another person's render, whose rate is used up, is render_required, not rate_limited", async () => {
    const now = Date.now();
    const hub = bridgeHub({ BRIDGE_RATE_MAX_CALLS: "1" }, { now: () => now });
    const s = await ready(hub);
    const bob = email("bob");
    await share(hub, s.owner, s.itemId, [{ email: bob, role: "viewer" }]);
    expect((await call(hub, s.owner, s, s.render, callText("state.get"))).status).toBe(200);
    expect((await call(hub, s.owner, s, s.render, callText("state.get"))).status).toBe(429);
    const a = await answer(await call(hub, bob, s, s.render, callText("state.get")));
    expect([a.status, a.body.error?.code]).toEqual([403, "render_required"]);
  });

  it("3 before 4: with the process full, a call naming no render is 503 busy", async () => {
    const hub = bridgeHub({ BRIDGE_MAX_IN_FLIGHT: "1" });
    const s = await ready(hub);
    const g = newGate();
    const held = call(hub, s.owner, s, s.render, callText("state.get", { gate: g.name }));
    await g.reached;
    const a = await answer(await call(hub, s.owner, s, null, callText("state.get")));
    expect([a.status, a.body.error?.code]).toEqual([503, "busy"]);
    g.open();
    await held;
  });

  it("5 before 6: a render whose rate is used up, on an item at its count in flight, is rate_limited", async () => {
    const now = Date.now();
    const hub = bridgeHub(
      { BRIDGE_RATE_MAX_CALLS: "3", BRIDGE_MAX_IN_FLIGHT_PER_ITEM: "2" },
      { now: () => now },
    );
    const s = await ready(hub);
    const g = newGate();
    const held = [0, 1].map(() => call(hub, s.owner, s, s.render, callText("state.get", { gate: g.name })));
    await until(() => g.arrivals() === 2, "both calls reached the gate");
    const third = await answer(await call(hub, s.owner, s, s.render, callText("state.get")));
    expect([third.status, third.body.error?.code]).toEqual([503, "busy"]);
    const fourth = await answer(await call(hub, s.owner, s, s.render, callText("state.get")));
    expect([fourth.status, fourth.text]).toEqual([429, errorText("rate_limited", 10_000)]);
    g.open();
    await Promise.all(held);
  });

  it("6 before 7: with the item full, a call of another media type is 503 busy and its body is not read", async () => {
    const hub = bridgeHub({ BRIDGE_MAX_IN_FLIGHT_PER_ITEM: "1" });
    const s = await ready(hub);
    const g = newGate();
    const held = call(hub, s.owner, s, s.render, callText("state.get", { gate: g.name }));
    await g.reached;
    const body = watchedBody("not a call");
    const a = await answer(
      await call(hub, s.owner, s, s.render, "", {
        body: body.stream,
        headers: { "Content-Type": "text/plain" },
      }),
    );
    expect([a.status, a.body.error?.code, body.state.pulled]).toEqual([503, "busy", false]);
    g.open();
    await held;
  });

  it("7 before 8: a message over the cap for a method no hub has is too_large", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const base = callText("none.none", { filler: "" });
    const text = callText("none.none", { filler: "a".repeat(65537 - base.length) });
    expect(text.length).toBe(65537);
    const a = await answer(await call(hub, s.owner, s, s.render, text));
    expect([a.status, a.text]).toEqual([413, errorText("too_large")]);
  });

  it("8 before 9: a method no hub has, with parameters every method here would refuse, is unknown_method", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const a = await answer(await call(hub, s.owner, s, s.render, callText("none.none", { unexpected: 1 })));
    expect([a.status, a.text]).toEqual([400, errorText("unknown_method")]);
  });

  it("9 before 10: malformed parameters of a writing method, with the write rate used up, are invalid_params", async () => {
    const now = Date.now();
    const hub = bridgeHub({ BRIDGE_WRITE_RATE_MAX_CALLS: "3" }, { now: () => now });
    const s = await ready(hub);
    for (let i = 0; i < 3; i++) {
      expect((await call(hub, s.owner, s, s.render, callText("state.set", { value: `${i}` }))).status).toBe(
        200,
      );
    }
    const a = await answer(await call(hub, s.owner, s, s.render, callText("state.set", { unexpected: 1 })));
    expect([a.status, a.text]).toEqual([400, errorText("invalid_params")]);
  });

  it("10 before 11: a write whose rate is used up, by a person who has lost access, is rate_limited", async () => {
    const now = Date.now();
    const hub = bridgeHub({ BRIDGE_WRITE_RATE_MAX_CALLS: "3" }, { now: () => now });
    const s = await ready(hub);
    const bob = email("bob");
    await share(hub, s.owner, s.itemId, [{ email: bob, role: "editor" }]);
    const r = await renderId(hub, session(bob), s.itemId);
    for (let i = 0; i < 3; i++) {
      expect((await call(hub, bob, s, r, callText("state.set", { value: `${i}` }))).status).toBe(200);
    }
    const removed = await hub.app.request(
      `/api/items/${s.itemId}/share`,
      json("POST", { remove_people: [bob] }, session(s.owner)),
    );
    expect(removed.status).toBe(200);
    const a = await answer(await call(hub, bob, s, r, callText("state.set", { value: "x" })));
    expect([a.status, a.text]).toEqual([429, errorText("rate_limited", 60_000)]);
  });

  it("11 before 12: lost access and a revoked approval at once is the standard 404", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const bob = email("bob");
    await share(hub, s.owner, s.itemId, [{ email: bob, role: "viewer" }]);
    const r = await renderId(hub, session(bob), s.itemId);
    expect((await call(hub, bob, s, r, callText("state.get"))).status).toBe(200);
    await approve(hub, s.owner, s.itemId, { revoke: ["state"] });
    const removed = await hub.app.request(
      `/api/items/${s.itemId}/share`,
      json("POST", { remove_people: [bob] }, session(s.owner)),
    );
    expect(removed.status).toBe(200);
    const a = await answer(await call(hub, bob, s, r, callText("state.get")));
    expect([a.status, a.body]).toEqual([404, { error: { code: "not_found", message: "not found" } }]);
  });

  it("12 before 13: a revoked capability is not_approved, whatever the method would have answered", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    await approve(hub, s.owner, s.itemId, { revoke: ["state"] });
    const a = await answer(
      await call(hub, s.owner, s, s.render, callText("state.set", { throwCode: "conflict", extra: 3 })),
    );
    expect([a.status, a.text]).toEqual([403, errorText("not_approved", "state")]);
    expect(runsFor(s.itemId)).toEqual([]);
  });
});

describe("the render row's read, held (review F4)", () => {
  it("held at its own barrier after the actor was read: answered 503 at the deadline while held; let go with a valid row, no byte of the body is read, no method runs, and the place comes back only then (control: the read awaited without the race)", async () => {
    const setup = bridgeHub();
    const s = await ready(setup);
    const config = loadConfig(baseEnv({ BRIDGE_CALL_DEADLINE_SECONDS: "1", ORG_NAME: setup.config.orgName }));
    const bridge = new BridgeService(config);
    const ctx: ops.OpsContext = {
      config,
      deps: { db: (hubPool as DbHandle).db, blobs: new MemoryBlobStore() },
      waits: new WaitService(),
      served: new Set(["state"]),
      bridgeMethods: bridgeMethods([MODULE]),
      bridge,
    };
    const ownerId = await userId(s.owner);
    const body = watchedBody(callText("state.get"));
    let settled = false;
    let answeredWhileHeld = false;
    let direct: Promise<string> | undefined;
    await t.handle.sql.begin(async (tx) => {
      const [me] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      // The barrier: audit_events locked, so the render row's read waits on the server. The
      // actor's read (users) is not held.
      await tx`LOCK TABLE audit_events IN ACCESS EXCLUSIVE MODE`;
      direct = ops
        .bridgeCall(
          ctx,
          { kind: "user", userId: ownerId },
          {
            itemId: s.itemId,
            versionId: s.versionId,
            request: new Request("http://x/", {
              method: "POST",
              headers: { "Content-Type": "application/json", "X-Hub-Render": s.render },
              body: body.stream,
              duplex: "half",
            } as RequestInit),
          },
        )
        .then(
          () => "served",
          (e: unknown) => (e instanceof HttpError ? e.code : String(e)),
        )
        .finally(() => {
          settled = true;
        });
      await blockedBehind(me?.pid ?? -1, "the render row's read is held");
      const [held] = await t.handle.sql<{ q: string }[]>`
        SELECT query AS q FROM pg_stat_activity WHERE ${me?.pid ?? -1} = ANY(pg_blocking_pids(pid))`;
      expect(held?.q).toMatch(/from "audit_events"/);
      expect(settled, "the read was reached before the deadline").toBe(false);
      try {
        await until(() => settled, "answered while the read is held", 5000);
        answeredWhileHeld = true;
      } catch {
        answeredWhileHeld = false;
      }
      expect(bridge.admission.inFlight, "the place is held while the read is").toBe(1);
    });
    expect(answeredWhileHeld).toBe(true);
    expect(await direct).toBe("deadline_exceeded");
    await until(() => bridge.admission.inFlight === 0, "the place is back once the read has returned");
    expect(body.state.pulled).toBe(false);
    expect(runsFor(s.itemId)).toEqual([]);
  });
});

describe("a body whose cancel never settles (review F6)", () => {
  it("the 413 is answered and the places are back before the cancel settles", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    let letGo!: () => void;
    const cancelHeld = new Promise<void>((r) => {
      letGo = r;
    });
    let cancelled = false;
    const chunk = new Uint8Array(16 * 1024).fill(0x41);
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          c.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
          return cancelHeld;
        },
      },
      { highWaterMark: 0 },
    );
    const res = call(hub, s.owner, s, s.render, "", { body: stream });
    const outcome = await Promise.race([
      res.then(answer),
      new Promise<"pending">((r) => setTimeout(() => r("pending"), 5000)),
    ]);
    try {
      expect(outcome === "pending" ? outcome : [outcome.status, outcome.text]).toEqual([
        413,
        errorText("too_large"),
      ]);
      await until(() => zero(hub), "the places are back while the cancel is pending", 5000);
      expect(cancelled).toBe(true);
    } finally {
      letGo();
    }
  });
});

describe("the render memory's key (review F7)", () => {
  it("a remembered render of version 1 is render_required on version 2, which declares nothing (control: the version out of the key)", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    expect((await call(hub, s.owner, s, s.render, callText("state.get"))).status).toBe(200);
    const v2 = await hub.app.request(
      `/api/items/${s.itemId}/versions`,
      json("POST", { kind: "html", html: "<p>2</p>", capabilities: [] }, session(s.owner)),
    );
    expect(v2.status).toBe(201);
    const v2Id = ((await v2.json()) as Json).version.id as string;
    const before = runsFor(s.itemId).length;
    const body = watchedBody(callText("state.get"));
    const a = await answer(
      await call(hub, s.owner, { itemId: s.itemId, versionId: v2Id }, s.render, "", { body: body.stream }),
    );
    expect([a.status, a.body.error?.code, body.state.pulled]).toEqual([403, "render_required", false]);
    expect(runsFor(s.itemId).length).toBe(before);
  });

  it("a remembered render of one item is render_required on another item's route (control: the item out of the key)", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const other = await publish(hub, s.owner);
    await approve(hub, s.owner, other.itemId);
    expect((await call(hub, s.owner, s, s.render, callText("state.get"))).status).toBe(200);
    const body = watchedBody(callText("state.get"));
    const a = await answer(
      await call(hub, s.owner, { itemId: other.itemId, versionId: s.versionId }, s.render, "", {
        body: body.stream,
      }),
    );
    expect([a.status, a.body.error?.code, body.state.pulled]).toEqual([403, "render_required", false]);
    expect(runsFor(other.itemId)).toEqual([]);
  });
});

describe("every code through the endpoint (review F8)", () => {
  it("each code a method can throw: its status, its exact body, and what decodeBridgeAnswer makes of it; nothing kept (control: conflict out of toBridgeResponse)", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const cases: [string, string | number | undefined][] = [
      ["conflict", 7],
      ["not_an_integer", undefined],
      ["limit_reached", "keys"],
      ["limit_reached", "bytes"],
      ["limit_reached", "number"],
      ["limit_reached", "ai_budget"],
      ["too_large", undefined],
      ["invalid_params", undefined],
    ];
    for (const [code, extra] of cases) {
      const a = await answer(
        await call(
          hub,
          s.owner,
          s,
          s.render,
          callText("state.set", { throwCode: code, ...(extra !== undefined ? { extra } : {}) }),
        ),
      );
      const want = errorText(code as never, extra);
      expect([code, extra, a.status, a.text]).toEqual([
        code,
        extra,
        BRIDGE_ERROR_STATUS[code as keyof typeof BRIDGE_ERROR_STATUS],
        want,
      ]);
      expect(decodeBridgeAnswer(a.body)).toEqual(JSON.parse(want));
    }
    expect(await testRows(s.itemId)).toBe(0);
  });

  it("the dispatcher's own codes through real requests: unknown_method, the three capability codes, rate_limited", async () => {
    const now = Date.now();
    const hub = bridgeHub({ BRIDGE_RATE_MAX_CALLS: "1" }, { now: () => now });
    const owner = email("codes-owner");
    const none = await publish(hub, owner, { capabilities: [] });
    const conf = await publish(hub, owner, { dataClass: "confidential" });
    expect(
      (
        await hub.app.request(
          `/api/items/${conf.itemId}/render-mode`,
          json("PUT", { interactive: true }, session(owner)),
        )
      ).status,
    ).toBe(200);
    const waiting = await publish(hub, owner);
    const ok = await publish(hub, owner);
    await approve(hub, owner, ok.itemId);
    const cases: [{ itemId: string; versionId: string }, string, string, unknown][] = [
      [ok, "none.none", "unknown_method", undefined],
      [none, "state.get", "not_declared", "state"],
      [conf, "state.get", "not_effective", "state"],
      [waiting, "state.get", "not_approved", "state"],
    ];
    for (const [item, m, code, extra] of cases) {
      const r = await renderId(hub, session(owner), item.itemId);
      const a = await answer(await call(hub, owner, item, r, callText(m)));
      const want = errorText(code as never, extra);
      expect([code, a.status, a.text]).toEqual([
        code,
        BRIDGE_ERROR_STATUS[code as keyof typeof BRIDGE_ERROR_STATUS],
        want,
      ]);
      expect(decodeBridgeAnswer(a.body)).toEqual(JSON.parse(want));
      if (code === "unknown_method") {
        const limited = await answer(await call(hub, owner, item, r, callText("state.get")));
        expect([limited.status, limited.text]).toEqual([429, errorText("rate_limited", 10_000)]);
        expect(decodeBridgeAnswer(limited.body)).toEqual(JSON.parse(errorText("rate_limited", 10_000)));
      }
    }
  });

  it("core's BridgeError statuses are the protocol's BRIDGE_ERROR_STATUS (two copies, one table; review F5)", () => {
    const extraFor: Record<string, string | number | undefined> = {
      not_declared: "state",
      not_effective: "state",
      not_approved: "state",
      conflict: 1,
      limit_reached: "keys",
      rate_limited: 1000,
    };
    const core = Object.fromEntries(
      Object.keys(BRIDGE_ERROR_STATUS).map((code) => [
        code,
        new BridgeError(code as BridgeError["code"], extraFor[code]).status,
      ]),
    );
    expect(core).toEqual({ ...BRIDGE_ERROR_STATUS });
  });
});

// ---- Review round 2 -------------------------------------------------------------------------

/** A context for ops.bridgeCall past the sign-in, on the hubs' pool, with the core test seams given. */
function directContext(orgName: string, hooks: Record<string, number>, deadlineSeconds = "1") {
  const config = loadConfig(baseEnv({ BRIDGE_CALL_DEADLINE_SECONDS: deadlineSeconds, ORG_NAME: orgName }));
  const bridge = new BridgeService(config);
  const ctx: ops.OpsContext = {
    config,
    deps: { db: (hubPool as DbHandle).db, blobs: new MemoryBlobStore(), hooks },
    waits: new WaitService(),
    served: new Set(["state"]),
    bridgeMethods: bridgeMethods([MODULE]),
    bridge,
  };
  return { ctx, bridge };
}

/** One direct call; resolves with "served", or the code of the HTTP error it was answered with. */
function directCall(
  ctx: ops.OpsContext,
  userIdOf: string,
  item: { itemId: string; versionId: string },
  render: string,
) {
  return ops
    .bridgeCall(
      ctx,
      { kind: "user", userId: userIdOf },
      {
        itemId: item.itemId,
        versionId: item.versionId,
        request: new Request("http://x/", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Hub-Render": render },
          body: callText("state.get"),
        }),
      },
    )
    .then(
      (r) => (r.status === 200 ? "served" : JSON.parse(r.body).error.code),
      (e: unknown) => {
        // The general errors: an HttpError, or core's not-found, both with their code.
        const code = (e as { code?: unknown }).code;
        return typeof code === "string" ? code : String(e);
      },
    );
}

describe("a refusal that arrives after the deadline is not audited (review round 2, F10)", () => {
  // The seams give both timeouts a long budget, so the held read answers after the deadline
  // instead of being cancelled at it: the window F10 needs.
  const LONG = { bridgeStatementTimeoutMs: 60_000, bridgeLockTimeoutMs: 60_000 };

  async function heldPastTheDeadline(table: "capability_grants" | "grants", run: () => Promise<string>) {
    let first: Promise<string> | undefined;
    let answered: string | undefined;
    await t.handle.sql.begin(async (tx) => {
      const [me] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await tx.unsafe(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
      first = run().then((a) => {
        answered = a;
        return a;
      });
      await blockedBehind(me?.pid ?? -1, `the call's read of ${table} is held`);
      await until(
        () => answered !== undefined,
        "the call was answered at its deadline while the read is held",
        6000,
      );
    });
    return { answer: await (first as Promise<string>) };
  }

  it("a capability refusal: the grants read held until the 503; let go, no reservation and no row; the next live call writes the one row", async () => {
    const setup = bridgeHub();
    const s = await ready(setup);
    await approve(setup, s.owner, s.itemId, { revoke: ["state"] });
    const { ctx, bridge } = directContext(setup.config.orgName, LONG);
    const ownerId = await userId(s.owner);
    const held = await heldPastTheDeadline("capability_grants", () => directCall(ctx, ownerId, s, s.render));
    expect(held.answer).toBe("deadline_exceeded");
    await until(
      () => bridge.admission.inFlight === 0 && bridge.admission.items === 0,
      "both places are back",
    );
    expect(await bridgeRows(s.itemId), "no denied row for a call answered at its deadline").toEqual([]);
    // Not reserved: the next live call of the same render meets not_approved and writes the row.
    const live = {
      ...ctx,
      deps: { ...ctx.deps, hooks: {} },
      config: loadConfig(baseEnv({ ORG_NAME: setup.config.orgName })),
    };
    expect(await directCall(live, ownerId, s, s.render)).toBe("not_approved");
    expect((await bridgeRows(s.itemId)).map((r) => [r.reason, r.detail.code])).toEqual([
      ["not_approved", "not_approved"],
    ]);
    expect(runsFor(s.itemId)).toEqual([]);
  });

  it("an access refusal: the access check held until the 503; let go, no row; the next live call writes the one row", async () => {
    const setup = bridgeHub();
    const s = await ready(setup);
    const bob = email("bob");
    await share(setup, s.owner, s.itemId, [{ email: bob, role: "viewer" }]);
    const r = await renderId(setup, session(bob), s.itemId);
    const removed = await setup.app.request(
      `/api/items/${s.itemId}/share`,
      json("POST", { remove_people: [bob] }, session(s.owner)),
    );
    expect(removed.status).toBe(200);
    const { ctx, bridge } = directContext(setup.config.orgName, LONG);
    const bobId = await userId(bob);
    const held = await heldPastTheDeadline("grants", () => directCall(ctx, bobId, s, r));
    expect(held.answer).toBe("deadline_exceeded");
    await until(
      () => bridge.admission.inFlight === 0 && bridge.admission.items === 0,
      "both places are back",
    );
    expect(await bridgeRows(s.itemId)).toEqual([]);
    const live = {
      ...ctx,
      deps: { ...ctx.deps, hooks: {} },
      config: loadConfig(baseEnv({ ORG_NAME: setup.config.orgName })),
    };
    expect(await directCall(live, bobId, s, r)).toBe("not_found");
    expect((await bridgeRows(s.itemId)).map((x) => [x.reason, x.detail.code])).toEqual([
      ["no_access", "not_found"],
    ]);
  });
});

describe("step 2 before step 3, with the process full (review round 2, F11)", () => {
  it("with the only place in the process taken, a valid agent request is still the general 403, its body unread (control: a place taken before the agent refusal)", async () => {
    const hub = bridgeHub({ BRIDGE_MAX_IN_FLIGHT: "1" });
    const s = await ready(hub);
    const agent = devAgent(s.owner, ["read", "publish"]);
    const g = newGate();
    const held = call(hub, s.owner, s, s.render, callText("state.get", { gate: g.name }));
    await g.reached;
    expect(hub.bridge.admission.inFlight).toBe(1);
    const body = watchedBody(callText("state.get"));
    const a = await answer(
      await hub.app.request(
        new Request(`${APP_ORIGIN}/api/cli/items/${s.itemId}/versions/${s.versionId}/bridge`, {
          method: "POST",
          headers: { ...agent, "Content-Type": "application/json", "X-Hub-Render": s.render },
          body: body.stream,
          duplex: "half",
        } as RequestInit),
      ),
    );
    expect([a.status, a.body, body.state.pulled]).toEqual([
      403,
      { error: { code: "forbidden", message: expect.any(String) } },
      false,
    ]);
    g.open();
    await held;
  });
});

describe("each capability predicate the only thing between the call and the method (review round 2, F12)", () => {
  it("not_declared: state approved on version 1, version 2 declares nothing; a render of version 2 is refused and the method does not run (control: the declared predicate taken out)", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const v2 = await hub.app.request(
      `/api/items/${s.itemId}/versions`,
      json("POST", { kind: "html", html: "<p>2</p>", capabilities: [] }, session(s.owner)),
    );
    expect(v2.status).toBe(201);
    const v2Id = ((await v2.json()) as Json).version.id as string;
    expect(await grantsOf(s.itemId)).toEqual(["state"]);
    const r = await renderId(hub, session(s.owner), s.itemId, v2Id);
    const a = await answer(
      await call(hub, s.owner, { itemId: s.itemId, versionId: v2Id }, r, callText("state.get")),
    );
    expect(runsFor(s.itemId), "the method did not run").toEqual([]);
    expect([a.status, a.text]).toEqual([403, errorText("not_declared", "state")]);
  });

  it("not_effective: a confidential item with scripts on that declares state and has a grant is refused and the method does not run (control: the data-class rule taken out)", async () => {
    const hub = bridgeHub();
    const owner = email("conf-owner");
    const conf = await publish(hub, owner, { dataClass: "confidential" });
    const mode = await hub.app.request(
      `/api/items/${conf.itemId}/render-mode`,
      json("PUT", { interactive: true }, session(owner)),
    );
    expect(mode.status).toBe(200);
    // The approval route refuses a name that cannot be effective here, so the grant is seeded.
    const ownerId = await userId(owner);
    const [org] = await t.handle.sql<
      { org_id: string }[]
    >`SELECT org_id FROM items WHERE id = ${conf.itemId}`;
    await t.handle.sql`INSERT INTO capability_grants (org_id, item_id, capability, approved_by_user_id)
      VALUES (${org?.org_id ?? ""}, ${conf.itemId}, 'state', ${ownerId})`;
    const r = await renderId(hub, session(owner), conf.itemId);
    const a = await answer(await call(hub, owner, conf, r, callText("state.get")));
    expect(runsFor(conf.itemId), "the method did not run").toEqual([]);
    expect([a.status, a.text]).toEqual([403, errorText("not_effective", "state")]);
  });
});

describe("a refusal after a write (review round 2, F13)", () => {
  it("a method that writes a row and then throws conflict: the exact 409 body, and the row is not there (control: the method's refusal surfaced after the commit)", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const a = await answer(
      await call(
        hub,
        s.owner,
        s,
        s.render,
        callText("state.set", { value: "sentinel", mode: "write_then_conflict" }),
      ),
    );
    expect([a.status, a.text]).toEqual([409, errorText("conflict", 7)]);
    expect(runsFor(s.itemId)).toHaveLength(1);
    const [row] = await t.handle.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM bridge_test_rows WHERE item_id = ${s.itemId} AND value = 'sentinel'`;
    expect(row?.n, "the sentinel went with the transaction").toBe(0);
  });
});

// ---- The relay's JSON rules, through the endpoint (after the move onto the new stack) -------

describe("a method's result under the relay's JSON rules (toJSON as a member, BRIDGE_JSON_MAX_DEPTH)", () => {
  it("a member named toJSON holding a JSON value is ordinary JSON: 200 with exactly that body, decoded to the same value, the write kept (control: a member named toJSON refused)", async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const a = await answer(
      await call(hub, s.owner, s, s.render, callText("state.set", { value: "kept", mode: "to_json_member" })),
    );
    expect([a.status, a.text]).toEqual([200, '{"ok":true,"result":{"value":{"toJSON":1}}}']);
    const decoded = decodeBridgeAnswer(JSON.parse(a.text));
    expect(decoded).toEqual({ ok: true, result: { value: { toJSON: 1 } } });
    expect(await testRows(s.itemId)).toBe(1);
  });

  it(`a result ${BRIDGE_JSON_MAX_DEPTH} levels deep is served; one level deeper is the general 500 and the write is rolled back (control: the depth limit taken out)`, async () => {
    const hub = bridgeHub();
    const s = await ready(hub);
    const ok = await answer(
      await call(hub, s.owner, s, s.render, callText("state.set", { mode: "depth_64" })),
    );
    expect(ok.status).toBe(200);
    expect(decodeBridgeAnswer(JSON.parse(ok.text))).toEqual({
      ok: true,
      result: nested(BRIDGE_JSON_MAX_DEPTH),
    });
    expect(await testRows(s.itemId)).toBe(1);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const deep = await answer(
        await call(hub, s.owner, s, s.render, callText("state.set", { mode: "depth_65" })),
      );
      expect([deep.status, deep.body]).toEqual([
        500,
        { error: { code: "internal", message: "internal error" } },
      ]);
    } finally {
      logged.mockRestore();
    }
    expect(await testRows(s.itemId), "the deeper write was rolled back").toBe(1);
  });
});

// ---- Final review of the stack: the largest accepted windows --------------------------------

describe("at the largest accepted rate windows a refusal is still rate_limited (final review, F4)", () => {
  it("windows of a day: the call over each rate is 429 with a retry_after_ms of 86400000, which the decoder accepts", async () => {
    const now = Date.now();
    const hub = bridgeHub(
      {
        BRIDGE_RATE_MAX_CALLS: "2",
        BRIDGE_RATE_WINDOW_SECONDS: "86400",
        BRIDGE_WRITE_RATE_MAX_CALLS: "1",
        BRIDGE_WRITE_RATE_WINDOW_SECONDS: "86400",
      },
      { now: () => now },
    );
    const s = await ready(hub);
    expect((await call(hub, s.owner, s, s.render, callText("state.set", { value: "1" }))).status).toBe(200);
    const write = await answer(await call(hub, s.owner, s, s.render, callText("state.set", { value: "2" })));
    expect([write.status, write.text]).toEqual([429, errorText("rate_limited", 86_400_000)]);
    expect(decodeBridgeAnswer(write.body)).toEqual(JSON.parse(errorText("rate_limited", 86_400_000)));
    const read = await answer(await call(hub, s.owner, s, s.render, callText("state.get")));
    expect([read.status, read.text]).toEqual([429, errorText("rate_limited", 86_400_000)]);
    expect(decodeBridgeAnswer(read.body)).toEqual(JSON.parse(errorText("rate_limited", 86_400_000)));
  });
});
