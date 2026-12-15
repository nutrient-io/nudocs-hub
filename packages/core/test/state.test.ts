// The `state` capability in core (Milestone 6, step 6; docs/ARCHITECTURE.md "`state` (H5, H6, H7,
// H13)", "Lifecycle", "Audit "): the two tables and their checks, their deletes in
// deleteItem, the sweep that learns them, and the module as the registry sees it. The methods'
// contracts are tested through the hub's endpoint (apps/hub/test/bridge-state.test.ts).
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  AUDIT_ACTIONS,
  type BridgeScope,
  type CoreDeps,
  DEFAULT_STATE_LIMITS,
  deleteItem,
  isExternalBridgeMethod,
  publishItem,
  purgeDeletedItemPageData,
  servedCapabilities,
  stateBridgeModule,
} from "../src/index.js";
import { bytes, makeOrg, memoryDeps, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

const html = (s: string) => ({
  kind: "html" as const,
  title: s,
  bytes: bytes(`<p>${s} ${randomBytes(3).toString("hex")}</p>`),
  mediaType: "text/html",
  capabilities: ["state"],
});

const LIMITS = { ...DEFAULT_STATE_LIMITS, maxAnswerBytes: 65_280 };

/** One method of the module, run as the dispatcher runs it: parse, then run in a transaction. */
async function run(orgId: string, itemId: string, name: string, params: Record<string, unknown>) {
  const m = stateBridgeModule.methods.find((x) => x.name === name);
  if (!m || isExternalBridgeMethod(m)) throw new Error(`no method ${name}`);
  const scope: BridgeScope = Object.freeze({ orgId, itemId, limits: LIMITS });
  const parsed = m.parse(params, LIMITS);
  return t.db.transaction((tx) => m.run(tx, scope, parsed), { isolationLevel: "read committed" });
}

async function stateRows(itemId: string) {
  const [keys] = await t.handle.sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM artifact_state WHERE item_id = ${itemId}`;
  const [revisions] = await t.handle.sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM artifact_state_revisions WHERE item_id = ${itemId}`;
  return { keys: keys?.n ?? 0, revisions: revisions?.n ?? 0 };
}

async function auditFor(itemId: string, action: string) {
  return t.handle.sql<{ actor_user_id: string | null; detail: Record<string, unknown> }[]>`
    SELECT actor_user_id, detail FROM audit_events WHERE item_id = ${itemId} AND action = ${action} ORDER BY at, id`;
}

async function withState(deps: CoreDeps, who: Awaited<ReturnType<typeof makeOrg<"alice">>>, title: string) {
  const { item } = await publishItem(deps, who.alice, html(title));
  await run(who.orgId, item.id, "state.set", { key: "a", value: 1 });
  await run(who.orgId, item.id, "state.set", { key: "b", value: "two" });
  return item;
}

describe("the module", () => {
  it("serves `state` with exactly the five methods; two write and three do not", () => {
    expect([...servedCapabilities([stateBridgeModule])]).toEqual(["state"]);
    expect(stateBridgeModule.methods.map((m) => [m.name, m.writes])).toEqual([
      ["state.get", false],
      ["state.list", false],
      ["state.set", true],
      ["state.incr", true],
      ["state.delete", true],
    ]);
    expect(AUDIT_ACTIONS).toContain("artifact_state.write");
  });

  it("a write asks for the artifact_state.write row with the row's bytes only, and the rows name no person", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Rows"));
    expect(await run(w.orgId, item.id, "state.set", { key: "title", value: "Lunch?" })).toEqual({
      result: { version: 1 },
      audit: { action: "artifact_state.write", detail: { bytes: 5 + 8 } },
    });
    const cols = await t.handle.sql<{ table_name: string; column_name: string }[]>`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name IN ('artifact_state', 'artifact_state_revisions')
      ORDER BY table_name, ordinal_position`;
    expect(cols.map((c) => `${c.table_name}.${c.column_name}`)).toEqual([
      "artifact_state.org_id",
      "artifact_state.item_id",
      "artifact_state.key",
      "artifact_state.value",
      "artifact_state.version",
      "artifact_state.bytes",
      "artifact_state.updated_at",
      "artifact_state_revisions.org_id",
      "artifact_state_revisions.item_id",
      "artifact_state_revisions.revision",
    ]);
  });
});

describe("the tables", () => {
  it("refuse a key outside the pattern, a version or revision below 1 and a row of another organisation's item", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const other = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Checks"));
    const insert = (orgId: string, key: string, version: number) =>
      t.handle.sql`INSERT INTO artifact_state (org_id, item_id, key, value, version, bytes)
        VALUES (${orgId}, ${item.id}, ${key}, '1'::json, ${version}, 2)`;
    await expect(insert(w.orgId, "has space", 1)).rejects.toThrow(/artifact_state_key_format/);
    await expect(insert(w.orgId, "k".repeat(129), 1)).rejects.toThrow(/artifact_state_key_format/);
    await expect(insert(w.orgId, "ok", 0)).rejects.toThrow(/artifact_state_version_positive/);
    await expect(insert(other.orgId, "ok", 1)).rejects.toThrow(/artifact_state_item_fk/);
    await insert(w.orgId, "A-z_0.9:x", 1);
    await expect(
      t.handle
        .sql`INSERT INTO artifact_state_revisions (org_id, item_id, revision) VALUES (${w.orgId}, ${item.id}, 0)`,
    ).rejects.toThrow(/artifact_state_revisions_positive/);
  });
});

describe("lifecycle", () => {
  it("deleteItem deletes the item's state and its revision in its transaction, and counts the keys", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const item = await withState(deps, w, "Deleted");
    expect(await stateRows(item.id)).toEqual({ keys: 2, revisions: 1 });
    await deleteItem(deps, w.alice, item.id);
    expect(await stateRows(item.id)).toEqual({ keys: 0, revisions: 0 });
    const [del] = await auditFor(item.id, "item.delete");
    expect(del?.detail).toMatchObject({ stateKeysRemoved: 2 });
  });

  it("a deletion that rolls back keeps the item's state", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const item = await withState(deps, w, "Rolled back");
    class Abort extends Error {}
    const failing: CoreDeps = {
      ...deps,
      hooks: {
        beforeCommit(op) {
          if (op === "item.delete") throw new Abort("rolled back at the last step");
        },
      },
    };
    await expect(deleteItem(failing, w.alice, item.id)).rejects.toBeInstanceOf(Abort);
    expect(await stateRows(item.id)).toEqual({ keys: 2, revisions: 1 });
  });

  it("the sweep removes the state a deleted item kept (old code), audited as artifact.purge with the counts; live items are untouched", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const gone = await withState(deps, w, "Gone");
    const live = await withState(deps, w, "Live");
    // A revision without keys: every key deleted, the revision row stays.
    const { item: emptied } = await publishItem(deps, w.alice, html("Emptied"));
    await run(w.orgId, emptied.id, "state.set", { key: "x", value: null });
    await run(w.orgId, emptied.id, "state.delete", { key: "x" });
    // What a release from before these tables leaves: the tombstone and the rows.
    await t.handle.sql`UPDATE items SET deleted_at = now() WHERE id IN (${gone.id}, ${emptied.id})`;
    const r = await purgeDeletedItemPageData(deps, { limit: 10_000 });
    expect(r.items).toBeGreaterThanOrEqual(2);
    expect(r.stateKeysDeleted).toBeGreaterThanOrEqual(2);
    expect(r.stateRevisionsDeleted).toBeGreaterThanOrEqual(2);
    expect(await stateRows(gone.id)).toEqual({ keys: 0, revisions: 0 });
    expect(await stateRows(emptied.id)).toEqual({ keys: 0, revisions: 0 });
    expect(await stateRows(live.id)).toEqual({ keys: 2, revisions: 1 });
    expect(await auditFor(gone.id, "artifact.purge")).toEqual([
      { actor_user_id: null, detail: { counts: { stateKeys: 2, stateRevisions: 1 } } },
    ]);
    expect(await auditFor(emptied.id, "artifact.purge")).toEqual([
      { actor_user_id: null, detail: { counts: { stateRevisions: 1 } } },
    ]);
    expect(await purgeDeletedItemPageData(deps, { limit: 10_000 }), "a second run finds nothing").toEqual({
      items: 0,
      capabilityGrantsDeleted: 0,
      stateKeysDeleted: 0,
      stateRevisionsDeleted: 0,
      filesDeleted: 0,
      fileRevisionsDeleted: 0,
      blobsPurged: 0,
    });
  });
});
