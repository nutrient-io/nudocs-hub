// The `state` capability through the hub's bridge endpoint (Milestone 6, step 6; docs/ARCHITECTURE.md
// "`state` ", "The registry and the methods", "Audit ", "The first exit
// check as a test" and "The hub's tests"). The hub is the build's own: createApp is handed no
// modules, so what is served is BRIDGE_MODULES. Every contract is an exact answer: the status
// and the body byte for byte. Races use barriers (a row lock the test holds, pg_locks, the
// waiting backends of pg_stat_activity), never a sleep.
import { randomBytes } from "node:crypto";
import { connect, type DbHandle, MemoryBlobStore } from "@artifact-hub/core";
import {
  BRIDGE_ANSWER_MAX_BYTES,
  BRIDGE_JSON_MAX_DEPTH,
  bridgeErrorBody,
  utf8Length,
} from "@artifact-hub/sandbox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { BridgeService } from "../src/bridge.js";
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

const MAX = Number.MAX_SAFE_INTEGER;

/** The hubs' own pools, apart from the test's: calls held at a barrier hold a connection each. */
let hubPool: DbHandle | undefined;
let poolerPool: DbHandle | undefined;

/** This test database's URL through the docker-compose PgBouncer (transaction mode). */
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
});
afterAll(async () => {
  await hubPool?.close();
  await poolerPool?.close();
});

// ---- Hubs, items, calls -------------------------------------------------------------------

interface StateHub {
  app: ReturnType<typeof createApp>;
  bridge: BridgeService;
  config: ReturnType<typeof loadConfig>;
}

/** The build's own hub (no bridgeModules handed in). The rates are set high: they are not under test here. */
function stateHub(env: Record<string, string> = {}, opts: { db?: DbHandle["db"] } = {}): StateHub {
  const config = loadConfig(
    baseEnv({ BRIDGE_RATE_MAX_CALLS: "100000", BRIDGE_WRITE_RATE_MAX_CALLS: "100000", ...env }),
  );
  const bridge = new BridgeService(config);
  const app = createApp({
    config,
    db: opts.db ?? (hubPool as DbHandle).db,
    blobs: new MemoryBlobStore(),
    log: silentLog,
    bridge,
  });
  return { app, bridge, config };
}

const PAGE = "<h1>Poll</h1>";

interface Item {
  itemId: string;
  versionId: string;
}

async function publish(
  hub: StateHub,
  headers: Record<string, string>,
  capabilities = ["state"],
): Promise<Item> {
  const path = "X-Dev-Agent" in headers ? "/api/cli/items" : "/api/items";
  const res = await hub.app.request(
    path,
    json(
      "POST",
      {
        kind: "html",
        title: `Poll ${randomBytes(2).toString("hex")}`,
        html: PAGE,
        data_class: "working",
        capabilities,
      },
      headers,
    ),
  );
  expect(res.status, await res.clone().text()).toBe(201);
  const body = (await res.json()) as Json;
  return { itemId: body.item.id, versionId: body.version.id };
}

async function setCaps(hub: StateHub, owner: string, itemId: string, change: Json) {
  const res = await hub.app.request(`/api/items/${itemId}/capabilities`, json("PUT", change, session(owner)));
  expect(res.status, await res.clone().text()).toBe(200);
}

async function render(hub: StateHub, who: string, itemId: string, versionId = "current") {
  const res = await hub.app.request(`/api/items/${itemId}/versions/${versionId}/render`, {
    headers: session(who),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as Json;
}

async function share(
  hub: StateHub,
  owner: string,
  itemId: string,
  people: { email: string; role: string }[],
) {
  const res = await hub.app.request(`/api/items/${itemId}/share`, json("POST", { people }, session(owner)));
  expect(res.status, await res.clone().text()).toBe(200);
}

/** One person's open page: their render of one version. */
interface Page {
  who: string;
  item: Item;
  renderId: string;
}

/** An approved, working, interactive item declaring state, and the owner's page of it. */
async function ready(hub: StateHub, name = "owner"): Promise<Page & { owner: string }> {
  const owner = email(name);
  const item = await publish(hub, session(owner));
  await setCaps(hub, owner, item.itemId, { approve: ["state"] });
  const r = await render(hub, owner, item.itemId);
  return { owner, who: owner, item, renderId: r.render_id };
}

async function pageOf(hub: StateHub, who: string, item: Item, versionId = item.versionId): Promise<Page> {
  const r = await render(hub, who, item.itemId, versionId);
  return { who, item: { itemId: item.itemId, versionId }, renderId: r.render_id };
}

const callText = (m: string, params: Record<string, unknown> = {}) =>
  JSON.stringify({ hub: "call", v: 2, id: randomBytes(8).toString("hex"), method: m, params });

/** A call written by hand, for parameters JSON.stringify cannot write (1e999). */
const rawCall = (m: string, paramsText: string) =>
  `{"hub":"call","v":2,"id":"${randomBytes(8).toString("hex")}","method":"${m}","params":${paramsText}}`;

interface Answer {
  status: number;
  text: string;
  body: Json;
}

/** A call as the app page's api.bridge sends one: the person's session, the render, JSON. */
async function send(hub: StateHub, page: Page, text: string): Promise<Answer> {
  const res = await hub.app.request(
    new Request(`${APP_ORIGIN}/api/items/${page.item.itemId}/versions/${page.item.versionId}/bridge`, {
      method: "POST",
      headers: { ...session(page.who), "Content-Type": "application/json", "X-Hub-Render": page.renderId },
      body: text,
    }),
  );
  const body = await res.text();
  return { status: res.status, text: body, body: JSON.parse(body) };
}

const callOn = (hub: StateHub, page: Page, m: string, params: Record<string, unknown> = {}) =>
  send(hub, page, callText(m, params));

/** The exact body of a success and of a bridge error. */
const okText = (result: unknown) => JSON.stringify({ ok: true, result });
const errorText = (code: Parameters<typeof bridgeErrorBody>[0], extra?: unknown) =>
  JSON.stringify({ ok: false, error: bridgeErrorBody(code, extra) });
const exact = (a: Answer) => [a.status, a.text];
const ok = (result: unknown) => [200, okText(result)];
const refused = (status: number, code: Parameters<typeof bridgeErrorBody>[0], extra?: unknown) => [
  status,
  errorText(code, extra),
];

async function stateOf(itemId: string) {
  const keys = await t.handle.sql<{ key: string; text: string; version: string; bytes: number }[]>`
    SELECT key, value::text AS text, version, bytes FROM artifact_state WHERE item_id = ${itemId}
    ORDER BY key COLLATE "C"`;
  const [rev] = await t.handle.sql<{ revision: string }[]>`
    SELECT revision FROM artifact_state_revisions WHERE item_id = ${itemId}`;
  return {
    keys: keys.map((k) => [k.key, k.text, Number(k.version), k.bytes]),
    revision: rev ? Number(rev.revision) : 0,
  };
}

async function writeRows(itemId: string) {
  return t.handle.sql<{ actor_user_id: string; detail: Json; outcome: string }[]>`
    SELECT actor_user_id, detail, outcome FROM audit_events
    WHERE item_id = ${itemId} AND action = 'artifact_state.write' ORDER BY at, id`;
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

/** Backends of this test database waiting for a lock. */
async function waitingForLocks(): Promise<number> {
  const [r] = await t.handle.sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock'`;
  return r?.n ?? 0;
}

/**
 * Starts `calls` while the test holds the row of the item's state revision (FOR UPDATE): a
 * write reads its key and the revision with plain reads, and then waits here when it takes the
 * revision. Lets go once `waiters` backends of this database wait for a lock, so every call is
 * under way at the same moment, and resolves with their answers.
 */
async function heldAtTheRevision<T>(
  itemId: string,
  waiters: number,
  calls: () => Promise<T>[],
): Promise<T[]> {
  let started: Promise<T>[] = [];
  await t.handle.sql.begin(async (tx) => {
    const [row] =
      await tx`SELECT revision FROM artifact_state_revisions WHERE item_id = ${itemId} FOR UPDATE`;
    if (!row) throw new Error("the item has no revision yet");
    started = calls();
    for (const p of started) p.catch(() => {});
    await until(async () => (await waitingForLocks()) >= waiters, `${waiters} calls waited for a lock`);
  });
  return Promise.all(started);
}

/**
 * Runs `change` in a transaction of the test's own that first locks the item row FOR UPDATE (as
 * a sharing change, an approval and a deletion do), then starts `write`, waits until `write` is
 * blocked behind this transaction's backend (pg_blocking_pids), and commits.
 */
async function behindLockedChange<T>(
  itemId: string,
  change: (tx: DbHandle["sql"]) => Promise<unknown>,
  write: () => Promise<T>,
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
  });
  if (!started) throw new Error("the write never started");
  return started;
}

// ---- The poll, without a browser (the first exit check) -----------------------------------

/**
 * The first exit check's sequence ("The first exit check as a test"), on a hub whose database is
 * `db`: an agent publishes the poll, the owner approves, a viewer opens it, the two vote at the
 * same moment, the agent publishes a new version, the owner revokes and approves again.
 */
async function pollSequence(db: DbHandle["db"]) {
  const hub = stateHub({}, { db });
  const owner = email("poll-owner");
  const viewer = email("poll-viewer");
  const agent = devAgent(owner, ["read", "publish"]);
  const item = await publish(hub, agent);

  // The owner opens it before approving: an empty list, and a vote is not_approved.
  const before = await render(hub, owner, item.itemId);
  expect(before.capabilities).toEqual([]);
  const early: Page = { who: owner, item, renderId: before.render_id };
  expect(exact(await callOn(hub, early, "state.incr", { key: "votes:yes" }))).toEqual(
    refused(403, "not_approved", "state"),
  );

  // The owner approves; the owner's page is rendered again with `state`.
  await setCaps(hub, owner, item.itemId, { approve: ["state"] });
  const mine = await render(hub, owner, item.itemId);
  expect(mine.capabilities).toEqual(["state"]);
  const ownerPage: Page = { who: owner, item, renderId: mine.render_id };
  // The page sets its question first (and so the item has a revision to hold the votes at).
  expect(exact(await callOn(hub, ownerPage, "state.set", { key: "question", value: "Lunch?" }))).toEqual(
    ok({ version: 1 }),
  );

  // Shared with a viewer, who opens it.
  await share(hub, owner, item.itemId, [{ email: viewer, role: "viewer" }]);
  const viewerPage = await pageOf(hub, viewer, item);

  // The two vote at the same moment: both are under way, held at the item's revision, then go
  // together. The answers are 1 and 2 in some order.
  const votes = await heldAtTheRevision(item.itemId, 2, () => [
    callOn(hub, ownerPage, "state.incr", { key: "votes:yes" }),
    callOn(hub, viewerPage, "state.incr", { key: "votes:yes" }),
  ]);
  expect(votes.map((v) => v.status)).toEqual([200, 200]);
  expect(votes.map((v) => v.body.result.value).sort()).toEqual([1, 2]);
  expect(votes.map((v) => v.body.result.version).sort()).toEqual([2, 3]);
  // After a reload each page shows two votes.
  for (const p of [ownerPage, viewerPage]) {
    expect(exact(await callOn(hub, p, "state.get", { key: "votes:yes" }))).toEqual(
      ok({ value: 2, version: 3 }),
    );
  }

  // The agent publishes a new version without naming capabilities: inherited, and the state kept.
  const v2 = await hub.app.request(
    `/api/cli/items/${item.itemId}/versions`,
    json("POST", { kind: "html", html: "<h1>Poll, corrected</h1>" }, agent),
  );
  expect(v2.status, await v2.clone().text()).toBe(201);
  const v2Id = ((await v2.json()) as Json).version.id as string;
  const got = (await (
    await hub.app.request(`/api/items/${item.itemId}`, { headers: session(owner) })
  ).json()) as Json;
  expect(got.item.capabilities).toMatchObject({
    version_id: v2Id,
    declared: ["state"],
    status: { state: "effective" },
  });
  const fresh = await pageOf(hub, viewer, item, v2Id);
  expect(exact(await callOn(hub, fresh, "state.get", { key: "votes:yes" }))).toEqual(
    ok({ value: 2, version: 3 }),
  );

  // The owner revokes: the next call of both open pages is not_approved.
  await setCaps(hub, owner, item.itemId, { revoke: ["state"] });
  for (const p of [ownerPage, viewerPage]) {
    expect(exact(await callOn(hub, p, "state.get", { key: "votes:yes" }))).toEqual(
      refused(403, "not_approved", "state"),
    );
  }
  // Approved again: the next call of the viewer's page, not rendered again, is served.
  await setCaps(hub, owner, item.itemId, { approve: ["state"] });
  expect(exact(await callOn(hub, viewerPage, "state.incr", { key: "votes:yes" }))).toEqual(
    ok({ value: 3, version: 4 }),
  );
  return { hub, item };
}

describe("the poll (the first exit check, without a browser)", () => {
  it("published by an agent, approved by the owner, two votes at the same moment both count, kept across a new version, revoked and approved again", async () => {
    await pollSequence((hubPool as DbHandle).db);
  });

  it("the same through PgBouncer in transaction mode", async () => {
    await pollSequence((poolerPool as DbHandle).db);
  });

  it("two state.incr at the same moment both count: 1 and 2 (control: state.incr without the item row lock, held at the barrier so both read before either writes, counts 1)", async () => {
    const hub = stateHub();
    const s = await ready(hub, "race-owner");
    const editor = email("race-editor");
    await share(hub, s.owner, s.item.itemId, [{ email: editor, role: "editor" }]);
    const other = await pageOf(hub, editor, s.item);
    expect(exact(await callOn(hub, s, "state.set", { key: "seed", value: 0 }))).toEqual(ok({ version: 1 }));
    const both = await heldAtTheRevision(s.item.itemId, 2, () => [
      callOn(hub, s, "state.incr", { key: "n" }),
      callOn(hub, other, "state.incr", { key: "n" }),
    ]);
    expect(both.map((a) => a.text).sort()).toEqual([
      okText({ value: 1, version: 2 }),
      okText({ value: 2, version: 3 }),
    ]);
    expect(exact(await callOn(hub, s, "state.get", { key: "n" }))).toEqual(ok({ value: 2, version: 3 }));
  });
});

// ---- The contracts of `state`, each an exact answer -----------------------------------------

describe("versions and conditions", () => {
  it("the first write of an item answers version 1; every applied write takes the next revision, across keys", async () => {
    const hub = stateHub();
    const s = await ready(hub, "first-owner");
    expect(exact(await callOn(hub, s, "state.set", { key: "a", value: 1 }))).toEqual(ok({ version: 1 }));
    expect(exact(await callOn(hub, s, "state.incr", { key: "b" }))).toEqual(ok({ value: 1, version: 2 }));
    expect(exact(await callOn(hub, s, "state.delete", { key: "a" }))).toEqual(ok({ deleted: true }));
    expect(exact(await callOn(hub, s, "state.set", { key: "a", value: 1 }))).toEqual(ok({ version: 4 }));
    expect(exact(await callOn(hub, s, "state.get", { key: "a" }))).toEqual(ok({ value: 1, version: 4 }));
    expect(exact(await callOn(hub, s, "state.get", { key: "never" }))).toEqual(
      ok({ value: null, version: 0 }),
    );
  });

  it("a state.set and a state.delete with the version read before someone else deleted the key and set it again are conflict, and change nothing", async () => {
    const hub = stateHub();
    const s = await ready(hub, "cas-owner");
    const editor = email("cas-editor");
    await share(hub, s.owner, s.item.itemId, [{ email: editor, role: "editor" }]);
    const other = await pageOf(hub, editor, s.item);
    expect(exact(await callOn(hub, s, "state.set", { key: "k", value: "a" }))).toEqual(ok({ version: 1 }));
    const read = (await callOn(hub, s, "state.get", { key: "k" })).body.result.version;
    expect(read).toBe(1);
    expect(exact(await callOn(hub, other, "state.delete", { key: "k" }))).toEqual(ok({ deleted: true }));
    expect(exact(await callOn(hub, other, "state.set", { key: "k", value: "b" }))).toEqual(
      ok({ version: 3 }),
    );
    expect(exact(await callOn(hub, s, "state.set", { key: "k", value: "c", if_version: read }))).toEqual(
      refused(409, "conflict", 3),
    );
    expect(exact(await callOn(hub, s, "state.delete", { key: "k", if_version: read }))).toEqual(
      refused(409, "conflict", 3),
    );
    expect(await stateOf(s.item.itemId)).toEqual({ keys: [["k", '"b"', 3, 4]], revision: 3 });
    // With the version as it is, both are applied.
    expect(exact(await callOn(hub, s, "state.set", { key: "k", value: "c", if_version: 3 }))).toEqual(
      ok({ version: 4 }),
    );
    expect(exact(await callOn(hub, s, "state.delete", { key: "k", if_version: 4 }))).toEqual(
      ok({ deleted: true }),
    );
  });

  it("a state.set with if_version 0 sent twice is applied once; sent a third time after someone else deleted the key it is applied again (the stated limit of if_version 0)", async () => {
    const hub = stateHub();
    const s = await ready(hub, "zero-owner");
    const editor = email("zero-editor");
    await share(hub, s.owner, s.item.itemId, [{ email: editor, role: "editor" }]);
    const other = await pageOf(hub, editor, s.item);
    const create = { key: "vote:7f", value: "yes", if_version: 0 };
    expect(exact(await callOn(hub, s, "state.set", create))).toEqual(ok({ version: 1 }));
    expect(exact(await callOn(hub, s, "state.set", create))).toEqual(refused(409, "conflict", 1));
    expect(exact(await callOn(hub, other, "state.delete", { key: "vote:7f" }))).toEqual(
      ok({ deleted: true }),
    );
    expect(exact(await callOn(hub, s, "state.set", create))).toEqual(ok({ version: 3 }));
  });

  it("a state.set of the value a key already holds, with the key's version, takes the next revision and writes its audit row; sent again it is conflict", async () => {
    const hub = stateHub();
    const s = await ready(hub, "same-owner");
    expect(exact(await callOn(hub, s, "state.set", { key: "k", value: { a: 1 } }))).toEqual(
      ok({ version: 1 }),
    );
    expect(exact(await callOn(hub, s, "state.set", { key: "k", value: { a: 1 }, if_version: 1 }))).toEqual(
      ok({ version: 2 }),
    );
    expect(exact(await callOn(hub, s, "state.set", { key: "k", value: { a: 1 }, if_version: 1 }))).toEqual(
      refused(409, "conflict", 2),
    );
    const rows = await writeRows(s.item.itemId);
    expect(rows.map((r) => r.detail)).toEqual([
      { method: "state.set", bytes: 1 + 7, renderId: s.renderId },
      { method: "state.set", bytes: 1 + 7, renderId: s.renderId },
    ]);
  });

  it("a state.delete of a key that is not set answers deleted false with any if_version and changes nothing; of a key that is set it is conflict with if_version 0", async () => {
    const hub = stateHub();
    const s = await ready(hub, "del-owner");
    for (const params of [{ key: "nope" }, { key: "nope", if_version: 0 }, { key: "nope", if_version: 7 }]) {
      expect(exact(await callOn(hub, s, "state.delete", params))).toEqual(ok({ deleted: false }));
    }
    expect(await stateOf(s.item.itemId)).toEqual({ keys: [], revision: 0 });
    expect(await writeRows(s.item.itemId)).toEqual([]);
    expect(exact(await callOn(hub, s, "state.set", { key: "k", value: 1 }))).toEqual(ok({ version: 1 }));
    expect(exact(await callOn(hub, s, "state.delete", { key: "k", if_version: 0 }))).toEqual(
      refused(409, "conflict", 1),
    );
    expect(exact(await callOn(hub, s, "state.delete", { key: "k", if_version: 2 }))).toEqual(
      refused(409, "conflict", 1),
    );
    expect(exact(await callOn(hub, s, "state.delete", { key: "k" }))).toEqual(ok({ deleted: true }));
    const rows = await writeRows(s.item.itemId);
    expect(rows.map((r) => r.detail)).toEqual([
      { method: "state.set", bytes: 2, renderId: s.renderId },
      { method: "state.delete", bytes: 2, renderId: s.renderId },
    ]);
  });
});

describe("values", () => {
  it("1e999, U+0000 and an unpaired surrogate, as a value, nested and in a member name, are invalid_params and nothing is stored", async () => {
    const hub = stateHub();
    const s = await ready(hub, "bad-owner");
    const bad = [
      '{"key":"k","value":1e999}',
      '{"key":"k","value":-1e999}',
      '{"key":"k","value":{"a":[1,1e999]}}',
      '{"key":"k","value":"a\\u0000b"}',
      '{"key":"k","value":["\\u0000"]}',
      '{"key":"k","value":{"\\u0000":1}}',
      '{"key":"k","value":"\\ud800"}',
      '{"key":"k","value":"x\\udc00"}',
      '{"key":"k","value":{"a":{"b":"\\udbff."}}}',
      '{"key":"k","value":{"\\ud800":1}}',
      '{"key":"k","value":[{"\\udfff":1}]}',
    ];
    for (const p of bad) {
      expect([p, ...exact(await send(hub, s, rawCall("state.set", p)))]).toEqual([
        p,
        ...refused(400, "invalid_params"),
      ]);
    }
    // A pair is not unpaired, and U+FFFF is a character like any other.
    expect(
      exact(await send(hub, s, rawCall("state.set", '{"key":"ok","value":"\\ud83d\\ude00\\uffff"}'))),
    ).toEqual(ok({ version: 1 }));
    expect((await stateOf(s.item.itemId)).keys.map((k) => k[0])).toEqual(["ok"]);
  });

  it("a value nests at most 32 levels; one more is invalid_params", async () => {
    const hub = stateHub();
    const s = await ready(hub, "deep-owner");
    const nest = (n: number) => `${"[".repeat(n)}${"]".repeat(n)}`;
    const nestObj = (n: number) => `${'{"a":'.repeat(n - 1)}{}${"}".repeat(n - 1)}`;
    expect(exact(await send(hub, s, rawCall("state.set", `{"key":"k","value":${nest(32)}}`)))).toEqual(
      ok({ version: 1 }),
    );
    expect(exact(await send(hub, s, rawCall("state.set", `{"key":"k","value":${nestObj(32)}}`)))).toEqual(
      ok({ version: 2 }),
    );
    expect(exact(await send(hub, s, rawCall("state.set", `{"key":"k","value":${nest(33)}}`)))).toEqual(
      refused(400, "invalid_params"),
    );
    expect(exact(await send(hub, s, rawCall("state.set", `{"key":"k","value":${nestObj(33)}}`)))).toEqual(
      refused(400, "invalid_params"),
    );
  });

  it("what a page reads back is the value it wrote: nested objects with their members' order, large and small numbers, null, the empty string; bytes is the key's length and the value's JSON text in UTF-8", async () => {
    const hub = stateHub();
    const s = await ready(hub, "trip-owner");
    const values: unknown[] = [
      { zeta: 1, alpha: { b: [3, 2, 1], a: null, "10": "ten", "": "" }, mid: true, aa: { y: 1, x: [{}] } },
      // (No -0: JSON has none, and the page's own JSON.stringify writes it as 0.)
      [1.7976931348623157e308, 5e-324, -5e-324, 1e21, 0.1, 123456789012345680000, MAX, -MAX, 2 ** -1074],
      null,
      "",
      "é€😀 and ｗｉｄｅ",
      false,
      0,
    ];
    for (const [i, v] of values.entries()) {
      const key = `v${i}`;
      expect(exact(await callOn(hub, s, "state.set", { key, value: v }))).toEqual(ok({ version: i + 1 }));
      const a = await callOn(hub, s, "state.get", { key });
      // Byte for byte: the members in the order the page wrote them, every number as it was.
      expect(a.text).toBe(`{"ok":true,"result":{"value":${JSON.stringify(v)},"version":${i + 1}}}`);
      expect(a.body.result.value).toEqual(v);
    }
    const list = await callOn(hub, s, "state.list", { prefix: "v" });
    expect(list.body.result.entries.map((e: Json) => JSON.stringify(e.value))).toEqual(
      values.map((v) => JSON.stringify(v)),
    );
    for (const [key, text, , bytes] of (await stateOf(s.item.itemId)).keys as [
      string,
      string,
      number,
      number,
    ][]) {
      expect([key, bytes]).toEqual([key, key.length + utf8Length(text)]);
    }
  });

  it("a value over ARTIFACT_STATE_MAX_VALUE_BYTES is too_large, measured in UTF-8 bytes of its JSON text; one at the limit is stored", async () => {
    const hub = stateHub({ ARTIFACT_STATE_MAX_VALUE_BYTES: "100" });
    const s = await ready(hub, "big-owner");
    // "é" is two bytes: a string of 49 is 98 bytes and its quotes make 100.
    expect(exact(await callOn(hub, s, "state.set", { key: "k", value: "é".repeat(49) }))).toEqual(
      ok({ version: 1 }),
    );
    expect(exact(await callOn(hub, s, "state.set", { key: "k", value: `${"é".repeat(49)}x` }))).toEqual(
      refused(413, "too_large"),
    );
    expect(exact(await callOn(hub, s, "state.get", { key: "k" }))).toEqual(
      ok({ value: "é".repeat(49), version: 1 }),
    );
  });
});

describe("parameters", () => {
  it("an unnamed member, a missing or ill-typed one, and a state.set without value are invalid_params; value null is stored", async () => {
    const hub = stateHub();
    const s = await ready(hub, "params-owner");
    const cases: [string, Record<string, unknown>][] = [
      ["state.get", {}],
      ["state.get", { key: "k", extra: 1 }],
      ["state.get", { key: "" }],
      ["state.get", { key: "has space" }],
      ["state.get", { key: "k".repeat(129) }],
      ["state.get", { key: 5 }],
      ["state.set", { key: "k" }],
      ["state.set", { key: "k", value: 1, if_version: -1 }],
      ["state.set", { key: "k", value: 1, if_version: 1.5 }],
      ["state.set", { key: "k", value: 1, if_version: "1" }],
      ["state.set", { key: "k", value: 1, if_version: MAX + 1 }],
      ["state.set", { key: "k", value: 1, if_version: null }],
      ["state.set", { key: "k", value: 1, by: 1 }],
      ["state.incr", { key: "k", by: 0 }],
      ["state.incr", { key: "k", by: 1.5 }],
      ["state.incr", { key: "k", by: "1" }],
      ["state.incr", { key: "k", by: 1_000_000_001 }],
      ["state.incr", { key: "k", by: -1_000_000_001 }],
      ["state.incr", { key: "k", value: 1 }],
      ["state.delete", { key: "k", if_version: -1 }],
      ["state.delete", {}],
      ["state.list", { limit: 0 }],
      ["state.list", { limit: 101 }],
      ["state.list", { limit: 1.5 }],
      ["state.list", { prefix: "a b" }],
      ["state.list", { prefix: "p".repeat(129) }],
      ["state.list", { prefix: "a", cursor: "b" }],
      ["state.list", { cursor: "" }],
      ["state.list", { key: "k" }],
    ];
    for (const [m, p] of cases) {
      expect([m, p, ...exact(await callOn(hub, s, m, p))]).toEqual([m, p, ...refused(400, "invalid_params")]);
    }
    expect(await stateOf(s.item.itemId)).toEqual({ keys: [], revision: 0 });
    expect(exact(await callOn(hub, s, "state.set", { key: "k", value: null }))).toEqual(ok({ version: 1 }));
    expect(exact(await callOn(hub, s, "state.incr", { key: "j", by: 1_000_000_000 }))).toEqual(
      ok({ value: 1_000_000_000, version: 2 }),
    );
    expect(exact(await callOn(hub, s, "state.incr", { key: "j", by: -1_000_000_000 }))).toEqual(
      ok({ value: 0, version: 3 }),
    );
    expect(exact(await callOn(hub, s, "state.list", { prefix: "p".repeat(128), limit: 100 }))).toEqual(
      ok({ entries: [], next_cursor: null }),
    );
  });
});

describe("state.incr", () => {
  it("on 1.5, a string or null is not_an_integer; on 9007199254740991, and to a sum outside the safe range, limit_reached with number; nothing changes", async () => {
    const hub = stateHub();
    const s = await ready(hub, "incr-owner");
    const seeds: [string, unknown][] = [
      ["frac", 1.5],
      ["str", "3"],
      ["nul", null],
      ["obj", { n: 1 }],
      ["top", MAX],
      ["bottom", -MAX],
      ["huge", 1e300],
      ["near", MAX - 1],
    ];
    for (const [key, value] of seeds)
      expect((await callOn(hub, s, "state.set", { key, value })).status).toBe(200);
    const before = await stateOf(s.item.itemId);
    for (const key of ["frac", "str", "nul", "obj"]) {
      expect([key, ...exact(await callOn(hub, s, "state.incr", { key }))]).toEqual([
        key,
        ...refused(409, "not_an_integer"),
      ]);
    }
    for (const [key, by] of [
      ["top", 1],
      ["bottom", -1],
      ["huge", -1],
      ["near", 2],
    ] as const) {
      expect([key, ...exact(await callOn(hub, s, "state.incr", { key, by }))]).toEqual([
        key,
        ...refused(409, "limit_reached", "number"),
      ]);
    }
    expect(await stateOf(s.item.itemId)).toEqual(before);
    // To the top exactly is served; a stored whole number counts down as well.
    expect(exact(await callOn(hub, s, "state.incr", { key: "near" }))).toEqual(
      ok({ value: MAX, version: 9 }),
    );
    expect(exact(await callOn(hub, s, "state.incr", { key: "top", by: -1_000_000_000 }))).toEqual(
      ok({ value: MAX - 1_000_000_000, version: 10 }),
    );
    // A key that is not set counts as 0 and is created.
    expect(exact(await callOn(hub, s, "state.incr", { key: "new", by: -5 }))).toEqual(
      ok({ value: -5, version: 11 }),
    );
  });
});

describe("state.list", () => {
  it("byte order and starts_with: `_` is a key character, not a wildcard; a prefix is paged to the end with null last; a cursor need not be stored any more", async () => {
    const hub = stateHub();
    const s = await ready(hub, "list-owner");
    for (const key of ["a", "B", "_", "p_1", "p_2", "pX3", "p_3", "q"]) {
      expect((await callOn(hub, s, "state.set", { key, value: key })).status).toBe(200);
    }
    const all = await callOn(hub, s, "state.list", {});
    expect(all.body.result.entries.map((e: Json) => e.key)).toEqual([
      "B",
      "_",
      "a",
      "pX3",
      "p_1",
      "p_2",
      "p_3",
      "q",
    ]);
    expect(all.body.result.next_cursor).toBeNull();

    const pages: Json[] = [];
    let cursor: string | null = null;
    do {
      const a = await callOn(hub, s, "state.list", { prefix: "p_", limit: 2, ...(cursor ? { cursor } : {}) });
      expect(a.status).toBe(200);
      pages.push(a.body.result);
      cursor = a.body.result.next_cursor;
    } while (cursor !== null);
    expect(pages).toEqual([
      {
        entries: [
          { key: "p_1", value: "p_1", version: 4 },
          { key: "p_2", value: "p_2", version: 5 },
        ],
        next_cursor: "p_2",
      },
      { entries: [{ key: "p_3", value: "p_3", version: 7 }], next_cursor: null },
    ]);
    // A full page that holds the last matching key ends with null.
    expect(
      (await callOn(hub, s, "state.list", { prefix: "p_", limit: 3 })).body.result.next_cursor,
    ).toBeNull();
    // A cursor that is no longer stored still pages on.
    expect((await callOn(hub, s, "state.delete", { key: "p_1" })).status).toBe(200);
    expect(exact(await callOn(hub, s, "state.list", { prefix: "p_", cursor: "p_1", limit: 1 }))).toEqual(
      ok({ entries: [{ key: "p_2", value: "p_2", version: 5 }], next_cursor: "p_2" }),
    );
    // A cursor that does not begin with the prefix is refused.
    expect(exact(await callOn(hub, s, "state.list", { prefix: "p_", cursor: "pX3" }))).toEqual(
      refused(400, "invalid_params"),
    );
  });

  it("with values at the limit, every answer is within BRIDGE_ANSWER_MAX_BYTES, carries at least one entry, and the pages hold every key once", async () => {
    const hub = stateHub();
    const s = await ready(hub, "fill-owner");
    // "é" is two bytes: 8191 of them and the quotes are 16384 bytes, the default limit.
    const keys = Array.from({ length: 9 }, (_, i) => `k${"x".repeat(120)}${i}`);
    for (const key of keys) {
      expect((await callOn(hub, s, "state.set", { key, value: "é".repeat(8191) })).status).toBe(200);
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const a = await callOn(hub, s, "state.list", cursor ? { cursor } : {});
      expect(a.status).toBe(200);
      expect(utf8Length(a.text)).toBeLessThanOrEqual(BRIDGE_ANSWER_MAX_BYTES);
      expect(a.body.result.entries.length).toBeGreaterThan(0);
      seen.push(...a.body.result.entries.map((e: Json) => e.key));
      cursor = a.body.result.next_cursor;
      pages++;
    } while (cursor !== null);
    expect(seen).toEqual(keys);
    // Three entries of about 16.5 KB fit 65280 bytes and a fourth does not.
    expect(pages).toBe(3);
  });
});

describe("limits", () => {
  it("at the key limit a state.set of a new key is limit_reached keys, and with a stale if_version conflict; an existing key is still written", async () => {
    const hub = stateHub({ ARTIFACT_STATE_MAX_KEYS: "3" });
    const s = await ready(hub, "keys-owner");
    for (const key of ["a", "b", "c"])
      expect((await callOn(hub, s, "state.set", { key, value: 1 })).status).toBe(200);
    expect(exact(await callOn(hub, s, "state.set", { key: "d", value: 1 }))).toEqual(
      refused(409, "limit_reached", "keys"),
    );
    expect(exact(await callOn(hub, s, "state.incr", { key: "d" }))).toEqual(
      refused(409, "limit_reached", "keys"),
    );
    expect(exact(await callOn(hub, s, "state.set", { key: "d", value: 1, if_version: 2 }))).toEqual(
      refused(409, "conflict", 0),
    );
    expect(exact(await callOn(hub, s, "state.set", { key: "a", value: 2 }))).toEqual(ok({ version: 4 }));
    expect(exact(await callOn(hub, s, "state.incr", { key: "a" }))).toEqual(ok({ value: 3, version: 5 }));
    expect((await stateOf(s.item.itemId)).revision).toBe(5);
  });

  it("at the byte limit a write that grows the sum over it is limit_reached bytes, with a stale if_version conflict; one that leaves the sum no larger is served", async () => {
    // a: 1 + 62 bytes; the limit 100 leaves 37.
    const hub = stateHub({ ARTIFACT_STATE_MAX_TOTAL_BYTES: "100" });
    const s = await ready(hub, "bytes-owner");
    expect(exact(await callOn(hub, s, "state.set", { key: "a", value: "x".repeat(60) }))).toEqual(
      ok({ version: 1 }),
    );
    expect(exact(await callOn(hub, s, "state.set", { key: "b", value: "x".repeat(34) }))).toEqual(
      ok({ version: 2 }),
    );
    // b is 1 + 36 = 37: the sum is exactly 100. One byte more on either key is refused.
    expect(exact(await callOn(hub, s, "state.set", { key: "b", value: "x".repeat(35) }))).toEqual(
      refused(409, "limit_reached", "bytes"),
    );
    expect(exact(await callOn(hub, s, "state.set", { key: "c", value: 1 }))).toEqual(
      refused(409, "limit_reached", "bytes"),
    );
    expect(exact(await callOn(hub, s, "state.set", { key: "c", value: 1, if_version: 9 }))).toEqual(
      refused(409, "conflict", 0),
    );
    // Same size, and smaller: served.
    expect(exact(await callOn(hub, s, "state.set", { key: "b", value: "y".repeat(34) }))).toEqual(
      ok({ version: 3 }),
    );
    expect(exact(await callOn(hub, s, "state.set", { key: "a", value: 7 }))).toEqual(ok({ version: 4 }));
    expect((await stateOf(s.item.itemId)).keys.map((k) => k[3])).toEqual([2, 37]);
  });

  it("when a write breaks more than one rule the design's order answers: invalid_params, too_large, conflict, not_an_integer, limit_reached number, keys, bytes", async () => {
    const hub = stateHub({
      ARTIFACT_STATE_MAX_KEYS: "2",
      ARTIFACT_STATE_MAX_TOTAL_BYTES: "40",
      ARTIFACT_STATE_MAX_VALUE_BYTES: "64",
    });
    const s = await ready(hub, "order-owner");
    expect((await callOn(hub, s, "state.set", { key: "s", value: "x".repeat(30) })).status).toBe(200); // 1 + 32
    expect((await callOn(hub, s, "state.set", { key: "t", value: 1 })).status).toBe(200); // 2: at both limits
    const big = "x".repeat(70);
    // invalid_params before too_large (both in parse).
    expect(exact(await callOn(hub, s, "state.set", { key: "n", value: big, extra: 1 }))).toEqual(
      refused(400, "invalid_params"),
    );
    // too_large before conflict and the item's limits.
    expect(exact(await callOn(hub, s, "state.set", { key: "n", value: big, if_version: 5 }))).toEqual(
      refused(413, "too_large"),
    );
    // conflict before keys and bytes.
    expect(
      exact(await callOn(hub, s, "state.set", { key: "n", value: "x".repeat(30), if_version: 5 })),
    ).toEqual(refused(409, "conflict", 0));
    // keys before bytes.
    expect(exact(await callOn(hub, s, "state.set", { key: "n", value: "x".repeat(30) }))).toEqual(
      refused(409, "limit_reached", "keys"),
    );
    // With the revision at the top: not_an_integer before number, number before keys.
    await t.handle
      .sql`UPDATE artifact_state_revisions SET revision = ${MAX} WHERE item_id = ${s.item.itemId}`;
    expect(exact(await callOn(hub, s, "state.incr", { key: "s" }))).toEqual(refused(409, "not_an_integer"));
    expect(exact(await callOn(hub, s, "state.incr", { key: "n" }))).toEqual(
      refused(409, "limit_reached", "number"),
    );
    expect(exact(await callOn(hub, s, "state.set", { key: "t", value: 2 }))).toEqual(
      refused(409, "limit_reached", "number"),
    );
    expect(exact(await callOn(hub, s, "state.delete", { key: "t" }))).toEqual(
      refused(409, "limit_reached", "number"),
    );
    // conflict still before number.
    expect(exact(await callOn(hub, s, "state.set", { key: "t", value: 2, if_version: 1 }))).toEqual(
      refused(409, "conflict", 2),
    );
    expect((await stateOf(s.item.itemId)).keys).toEqual([
      ["s", JSON.stringify("x".repeat(30)), 1, 33],
      ["t", "1", 2, 2],
    ]);
    expect((await writeRows(s.item.itemId)).length).toBe(2);
  });

  it("with the key and byte limits lowered under what is stored, every state.delete is served, and a write that adds nothing is served", async () => {
    const orgName = `org-${randomBytes(4).toString("hex")}`;
    const wide = stateHub({ ORG_NAME: orgName });
    const s = await ready(wide, "lower-owner");
    for (const key of ["a", "b", "c", "d"])
      expect((await callOn(wide, s, "state.set", { key, value: 9 })).status).toBe(200);
    // The same organisation and database, with limits under what the item holds (4 keys, 8 bytes).
    const narrow = stateHub({
      ORG_NAME: orgName,
      ARTIFACT_STATE_MAX_KEYS: "1",
      ARTIFACT_STATE_MAX_TOTAL_BYTES: "1",
    });
    expect(exact(await callOn(narrow, s, "state.set", { key: "a", value: 8 }))).toEqual(ok({ version: 5 }));
    expect(exact(await callOn(narrow, s, "state.incr", { key: "a" }))).toEqual(ok({ value: 9, version: 6 }));
    expect(exact(await callOn(narrow, s, "state.incr", { key: "a" }))).toEqual(
      refused(409, "limit_reached", "bytes"),
    );
    for (const key of ["a", "b", "c", "d"]) {
      expect(exact(await callOn(narrow, s, "state.delete", { key }))).toEqual(ok({ deleted: true }));
    }
    expect(await stateOf(s.item.itemId)).toEqual({ keys: [], revision: 10 });
  });
});

describe("audit and rows", () => {
  it("every applied write writes one artifact_state.write row with exactly method, bytes and renderId, never a key or a value; reads and refusals write none, and no state row names a person", async () => {
    const hub = stateHub();
    const s = await ready(hub, "audit-owner");
    const secretKey = `secret${randomBytes(4).toString("hex")}`;
    const secretValue = `value${randomBytes(4).toString("hex")}`;
    expect((await callOn(hub, s, "state.set", { key: secretKey, value: secretValue })).status).toBe(200);
    expect((await callOn(hub, s, "state.incr", { key: "n", by: 10 })).status).toBe(200);
    expect((await callOn(hub, s, "state.get", { key: secretKey })).status).toBe(200);
    expect((await callOn(hub, s, "state.list", {})).status).toBe(200);
    expect((await callOn(hub, s, "state.incr", { key: secretKey })).status).toBe(409);
    expect((await callOn(hub, s, "state.delete", { key: "missing" })).status).toBe(200);
    expect((await callOn(hub, s, "state.delete", { key: secretKey })).status).toBe(200);
    const owner = await userId(s.owner);
    expect(await writeRows(s.item.itemId)).toEqual([
      {
        outcome: "allowed",
        actor_user_id: owner,
        detail: {
          method: "state.set",
          bytes: secretKey.length + secretValue.length + 2,
          renderId: s.renderId,
        },
      },
      {
        outcome: "allowed",
        actor_user_id: owner,
        detail: { method: "state.incr", bytes: 3, renderId: s.renderId },
      },
      {
        outcome: "allowed",
        actor_user_id: owner,
        detail: {
          method: "state.delete",
          bytes: secretKey.length + secretValue.length + 2,
          renderId: s.renderId,
        },
      },
    ]);
    const all = await t.handle.sql<{ action: string; detail: Json }[]>`
      SELECT action, detail FROM audit_events WHERE item_id = ${s.item.itemId}`;
    expect(all.map((r) => r.action).sort()).toEqual([
      "artifact_state.write",
      "artifact_state.write",
      "artifact_state.write",
      "item.capabilities",
      "item.open",
      "item.publish",
    ]);
    const text = JSON.stringify(all);
    expect(text).not.toContain(secretKey);
    expect(text).not.toContain(secretValue);
    const rows =
      JSON.stringify(await t.handle.sql`SELECT * FROM artifact_state WHERE item_id = ${s.item.itemId}`) +
      JSON.stringify(
        await t.handle.sql`SELECT * FROM artifact_state_revisions WHERE item_id = ${s.item.itemId}`,
      );
    expect(rows).not.toContain(owner);
    expect(rows).not.toContain(s.owner);
  });
});

// ---- The bridge step's two barrier tests, again with state.set ------------------------------

describe("access, with state.set", () => {
  it("removed while a state.set waits for the item row lock: the write is refused with the standard 404 and stores nothing (control: loadItemWithRank locking and reading the rank in one statement)", async () => {
    const hub = stateHub();
    const s = await ready(hub, "rm-owner");
    const bob = email("rm-editor");
    await share(hub, s.owner, s.item.itemId, [{ email: bob, role: "editor" }]);
    const bobs = await pageOf(hub, bob, s.item);
    const bobId = await userId(bob);
    const a = await behindLockedChange(
      s.item.itemId,
      (tx) =>
        tx`DELETE FROM grants WHERE item_id = ${s.item.itemId} AND principal_type = 'user' AND principal_id = ${bobId}`,
      () => callOn(hub, bobs, "state.set", { key: "late", value: 1 }),
    );
    expect([a.status, a.body]).toEqual([404, { error: { code: "not_found", message: "not found" } }]);
    expect(await stateOf(s.item.itemId)).toEqual({ keys: [], revision: 0 });
    expect(await writeRows(s.item.itemId)).toEqual([]);
  });

  it("a revocation while a state.set waits for the item row lock: the write is not_approved and stores nothing (control: the grants read before the lock)", async () => {
    const hub = stateHub();
    const s = await ready(hub, "rv-owner");
    const a = await behindLockedChange(
      s.item.itemId,
      (tx) => tx`DELETE FROM capability_grants WHERE item_id = ${s.item.itemId}`,
      () => callOn(hub, s, "state.set", { key: "late", value: 1 }),
    );
    expect(exact(a)).toEqual(refused(403, "not_approved", "state"));
    expect(await stateOf(s.item.itemId)).toEqual({ keys: [], revision: 0 });
    expect(await writeRows(s.item.itemId)).toEqual([]);
  });
});

describe("the registry and the configuration", () => {
  it("the build's own hub serves state: get reports it effective once approved, and a page of a version that does not declare it is not_declared", async () => {
    const hub = stateHub();
    const s = await ready(hub, "reg-owner");
    const got = (await (
      await hub.app.request(`/api/items/${s.item.itemId}`, { headers: session(s.owner) })
    ).json()) as Json;
    expect(got.item.capabilities).toMatchObject({
      approved: ["state"],
      effective: ["state"],
      status: { state: "effective" },
    });
    const plain = await publish(hub, session(s.owner), []);
    const p = await pageOf(hub, s.owner, plain);
    expect(exact(await callOn(hub, p, "state.get", { key: "k" }))).toEqual(
      refused(403, "not_declared", "state"),
    );
  });

  it("ARTIFACT_STATE_* have the design's defaults; the value limit is from 64 to 32768; the methods get them with BRIDGE_ANSWER_MAX_BYTES", () => {
    const config = loadConfig(baseEnv());
    expect(config.state).toEqual({ maxValueBytes: 16_384, maxKeys: 500, maxTotalBytes: 262_144 });
    expect(new BridgeService(config).limits).toEqual({
      maxValueBytes: 16_384,
      maxKeys: 500,
      maxTotalBytes: 262_144,
      maxAnswerBytes: BRIDGE_ANSWER_MAX_BYTES,
    });
    expect(loadConfig(baseEnv({ ARTIFACT_STATE_MAX_VALUE_BYTES: "64" })).state.maxValueBytes).toBe(64);
    expect(loadConfig(baseEnv({ ARTIFACT_STATE_MAX_VALUE_BYTES: "32768" })).state.maxValueBytes).toBe(32_768);
    for (const bad of ["63", "32769", "0", "x"]) {
      expect(() => loadConfig(baseEnv({ ARTIFACT_STATE_MAX_VALUE_BYTES: bad }))).toThrow(
        /ARTIFACT_STATE_MAX_VALUE_BYTES/,
      );
    }
    expect(() => loadConfig(baseEnv({ ARTIFACT_STATE_MAX_KEYS: "0" }))).toThrow(/ARTIFACT_STATE_MAX_KEYS/);
    expect(() => loadConfig(baseEnv({ ARTIFACT_STATE_MAX_TOTAL_BYTES: "-1" }))).toThrow(
      /ARTIFACT_STATE_MAX_TOTAL_BYTES/,
    );
  });
});

// ---- Review round 1 of step 6, and the relay's rules on the moved stack -------------------

/** How deep a JSON value nests: an array or an object is one level more than its deepest member. */
function depthOf(v: unknown): number {
  if (v === null || typeof v !== "object") return 0;
  const inner = Array.isArray(v) ? v : Object.values(v as Record<string, unknown>);
  return 1 + Math.max(0, ...inner.map(depthOf));
}

describe("after review round 1", () => {
  it("state.list ends a page before an entry that would not fit if the page ended there, without looking ahead (review round 1, F4, not followed): the review's fixture is paged a, then the rest, every body within the limit", async () => {
    const hub = stateHub({
      ARTIFACT_STATE_MAX_VALUE_BYTES: "32768",
      ARTIFACT_STATE_MAX_TOTAL_BYTES: "200000",
    });
    const s = await ready(hub, "f4-owner");
    const long = "x".repeat(32_498);
    const b = "b".repeat(128);
    for (const [key, value] of [
      ["a", long],
      [b, long],
      ["c", 0],
    ] as const) {
      expect((await callOn(hub, s, "state.set", { key, value })).status).toBe(200);
    }
    const first = await callOn(hub, s, "state.list", {});
    expect(first.status).toBe(200);
    expect(first.body.result.entries.map((e: Json) => e.key)).toEqual(["a"]);
    expect(first.body.result.next_cursor).toBe("a");
    // The three entries with a null cursor would be exactly the limit: the page did not look ahead.
    const all = okText({
      entries: [
        { key: "a", value: long, version: 1 },
        { key: b, value: long, version: 2 },
        { key: "c", value: 0, version: 3 },
      ],
      next_cursor: null,
    });
    expect(utf8Length(all)).toBe(BRIDGE_ANSWER_MAX_BYTES);
    const second = await callOn(hub, s, "state.list", { cursor: "a" });
    expect(exact(second)).toEqual(
      ok({
        entries: [
          { key: b, value: long, version: 2 },
          { key: "c", value: 0, version: 3 },
        ],
        next_cursor: null,
      }),
    );
    for (const a of [first, second]) expect(utf8Length(a.text)).toBeLessThanOrEqual(BRIDGE_ANSWER_MAX_BYTES);
  });

  it("a page of exactly BRIDGE_ANSWER_MAX_BYTES is answered whole, with a null cursor; one byte more and it splits (review round 2, F4)", async () => {
    const hub = stateHub({
      ARTIFACT_STATE_MAX_VALUE_BYTES: "32768",
      ARTIFACT_STATE_MAX_TOTAL_BYTES: "200000",
    });
    const s = await ready(hub, "fit-owner");
    const a = "x".repeat(32_600);
    const b = "y".repeat(32_557);
    expect(exact(await callOn(hub, s, "state.set", { key: "a", value: a }))).toEqual(ok({ version: 1 }));
    expect(exact(await callOn(hub, s, "state.set", { key: "b", value: b }))).toEqual(ok({ version: 2 }));
    const whole = okText({
      entries: [
        { key: "a", value: a, version: 1 },
        { key: "b", value: b, version: 2 },
      ],
      next_cursor: null,
    });
    // The fixture's arithmetic, checked: the page that ends with b and a null cursor is exactly the limit.
    expect(utf8Length(whole)).toBe(BRIDGE_ANSWER_MAX_BYTES);
    const fits = await callOn(hub, s, "state.list", {});
    expect([fits.status, fits.text === whole, utf8Length(fits.text)]).toEqual([
      200,
      true,
      BRIDGE_ANSWER_MAX_BYTES,
    ]);
    // One byte more on b: the page ends before it, with a as the cursor, and b comes next.
    expect(exact(await callOn(hub, s, "state.set", { key: "b", value: `${b}y` }))).toEqual(
      ok({ version: 3 }),
    );
    expect(exact(await callOn(hub, s, "state.list", {}))).toEqual(
      ok({ entries: [{ key: "a", value: a, version: 1 }], next_cursor: "a" }),
    );
    expect(exact(await callOn(hub, s, "state.list", { cursor: "a" }))).toEqual(
      ok({ entries: [{ key: "b", value: `${b}y`, version: 3 }], next_cursor: null }),
    );
  });

  it("a value with a member named toJSON, at the top and nested, is stored and read back byte for byte through state.get and state.list", async () => {
    const hub = stateHub();
    const s = await ready(hub, "tojson-owner");
    const values: [string, unknown, string][] = [
      ["top", { toJSON: 1 }, '{"toJSON":1}'],
      ["nested", { a: [{ toJSON: "x" }] }, '{"a":[{"toJSON":"x"}]}'],
    ];
    for (const [i, [key, value, text]] of values.entries()) {
      expect(JSON.stringify(value)).toBe(text);
      expect(exact(await callOn(hub, s, "state.set", { key, value }))).toEqual(ok({ version: i + 1 }));
      const got = await callOn(hub, s, "state.get", { key });
      expect([got.status, got.text]).toEqual([
        200,
        `{"ok":true,"result":{"value":${text},"version":${i + 1}}}`,
      ]);
    }
    const list = await callOn(hub, s, "state.list", {});
    expect([list.status, list.text]).toEqual([
      200,
      `{"ok":true,"result":{"entries":[{"key":"nested","value":${values[1]?.[2]},"version":2},{"key":"top","value":${values[0]?.[2]},"version":1}],"next_cursor":null}}`,
    ]);
  });

  it("a value nested exactly 32 deep is stored and read back through state.get and state.list, every answer within BRIDGE_JSON_MAX_DEPTH; 33 is invalid_params", async () => {
    const hub = stateHub();
    const s = await ready(hub, "depth-owner");
    const nest = (n: number): unknown => (n === 0 ? 1 : n % 2 ? [nest(n - 1)] : { d: nest(n - 1) });
    const deep = nest(32);
    expect(depthOf(deep)).toBe(32);
    expect(exact(await callOn(hub, s, "state.set", { key: "deep", value: deep }))).toEqual(
      ok({ version: 1 }),
    );
    const got = await callOn(hub, s, "state.get", { key: "deep" });
    expect(exact(got)).toEqual(ok({ value: deep, version: 1 }));
    const list = await callOn(hub, s, "state.list", {});
    expect(exact(list)).toEqual(
      ok({ entries: [{ key: "deep", value: deep, version: 1 }], next_cursor: null }),
    );
    // The answer's result, as the relay counts it: state.get's is 33 levels, state.list's 35.
    expect(depthOf(got.body.result)).toBe(33);
    expect(depthOf(list.body.result)).toBe(35);
    expect(depthOf(list.body.result)).toBeLessThanOrEqual(BRIDGE_JSON_MAX_DEPTH);
    expect(exact(await callOn(hub, s, "state.set", { key: "deeper", value: nest(33) }))).toEqual(
      refused(400, "invalid_params"),
    );
  });
});
