// A locked write decides access after it holds the item's row lock (requireItem with
// `lock: true`). The race these tests put in place: a sharing change holds the item's lock
// while it takes a person's editing away; that person's write is already waiting for the same
// lock; the change commits; the write must then be refused. Each test waits, with a barrier and
// no sleep, until the write is blocked on the sharing change's backend (pg_blocking_pids), and
// only then commits the change.
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  addVersion,
  NotFoundError,
  publishItem,
  restoreVersion,
  setGrant,
  setLinkMode,
  startThread,
  type UserPrincipal,
} from "../src/index.js";
import { bytes, makeOrg, memoryDeps, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

const html = (s: string) => ({
  kind: "html" as const,
  title: s,
  bytes: bytes(`<p>${s}</p>`),
  mediaType: "text/html",
});

/**
 * Runs `change` in a transaction of its own that first locks the item row FOR UPDATE, as every
 * sharing change does (requireItem with `lock: true`), then starts `write`, waits until `write`
 * is blocked behind this transaction's backend, and commits. Returns how `write` ended.
 */
async function raceAgainstLockedChange(
  itemId: string,
  change: (tx: typeof t.handle.sql) => Promise<unknown>,
  write: () => Promise<unknown>,
): Promise<{ ok: true; value: unknown } | { ok: false; error: unknown }> {
  let outcome: Promise<{ ok: true; value: unknown } | { ok: false; error: unknown }> | undefined;
  await t.handle.sql.begin(async (tx) => {
    const [me] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    await tx`SELECT id FROM items WHERE id = ${itemId} FOR UPDATE`;
    await change(tx as unknown as typeof t.handle.sql);
    outcome = write().then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    // The barrier: some other backend is waiting for a lock this transaction holds. Polled on a
    // second connection (the pool), never by sleeping a fixed time.
    for (let i = 0; ; i++) {
      const [blocked] = await t.handle.sql<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${me?.pid ?? -1} = ANY(pg_blocking_pids(pid))`;
      if ((blocked?.n ?? 0) > 0) break;
      if (i > 2000) throw new Error("the write never waited for the item's lock");
      await new Promise((resolve) => setImmediate(resolve));
    }
  });
  if (!outcome) throw new Error("the write was never started");
  return outcome;
}

async function world() {
  const w = await makeOrg(t.db, ["owner", "editor"]);
  const deps = memoryDeps(t.db);
  const { item } = await publishItem(deps, w.owner, html(`race ${randomBytes(3).toString("hex")}`));
  return { w, deps, item };
}

const versionBy = (deps: ReturnType<typeof memoryDeps>, who: UserPrincipal, itemId: string) => () =>
  addVersion(deps, who, itemId, { bytes: bytes("<p>after</p>"), mediaType: "text/html" });

describe("a locked write decides access after it holds the item's lock", () => {
  it("an editor's grant removed while their addVersion's first check waits for the lock: the version is refused", async () => {
    const { w, deps, item } = await world();
    await setGrant(deps, w.owner, item.id, {
      principalType: "user",
      principalId: w.editor.userId,
      role: "editor",
    });
    const result = await raceAgainstLockedChange(
      item.id,
      (tx) => tx`DELETE FROM grants WHERE item_id = ${item.id} AND principal_id = ${w.editor.userId}`,
      versionBy(deps, w.editor, item.id),
    );
    expect(result.ok, "the write that waited went ahead with the removed rank").toBe(false);
    expect(!result.ok && result.error).toBeInstanceOf(NotFoundError);
    const [versions] = await t.handle.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM versions WHERE item_id = ${item.id}`;
    expect(versions?.n).toBe(1);
  });

  it("an editor's grant removed while their addVersion's recording transaction waits (after the upload): refused", async () => {
    const { w, deps, item } = await world();
    await setGrant(deps, w.owner, item.id, {
      principalType: "user",
      principalId: w.editor.userId,
      role: "editor",
    });
    // Hold addVersion after its first check and its upload, before the transaction that records
    // the version, so the grant is removed while that transaction waits for the item's lock.
    let uploaded: () => void = () => {};
    const atGate = new Promise<void>((resolve) => {
      uploaded = resolve;
    });
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const held = {
      ...deps,
      hooks: {
        async afterUpload(op: string) {
          if (op !== "version.create") return;
          uploaded();
          await gate;
        },
      },
    };
    const pending = addVersion(held, w.editor, item.id, {
      bytes: bytes("<p>held</p>"),
      mediaType: "text/html",
    });
    // Settled either way below; keep an early rejection from going unhandled meanwhile.
    pending.catch(() => {});
    let result: Awaited<ReturnType<typeof raceAgainstLockedChange>>;
    try {
      // The gate is reached, or addVersion ended before it (a failed first check): say which,
      // within a bound, instead of running into the test timeout.
      let bound: ReturnType<typeof setTimeout> | undefined;
      const reached = await Promise.race([
        atGate.then(() => "gate" as const),
        pending.then(
          () => "settled" as const,
          () => "settled" as const,
        ),
        new Promise<"timeout">((resolve) => {
          bound = setTimeout(() => resolve("timeout"), 10_000);
        }),
      ]);
      clearTimeout(bound);
      expect(reached, "addVersion reached the gate after its upload").toBe("gate");
      result = await raceAgainstLockedChange(
        item.id,
        (tx) => tx`DELETE FROM grants WHERE item_id = ${item.id} AND principal_id = ${w.editor.userId}`,
        () => {
          open();
          return pending;
        },
      );
    } finally {
      // Whatever failed above, let addVersion go on and finish, so its reservation is cleaned up.
      open();
      await pending.catch(() => {});
    }
    expect(result.ok, "the recording transaction that waited went ahead with the removed rank").toBe(false);
    expect(!result.ok && result.error).toBeInstanceOf(NotFoundError);
    const [versions] = await t.handle.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM versions WHERE item_id = ${item.id}`;
    expect(versions?.n).toBe(1);
  });

  it("the organisation link that carried editor turned off while a same-org person's addVersion waits: refused", async () => {
    const { w, deps, item } = await world();
    await setLinkMode(deps, w.owner, item.id, { mode: "organisation", role: "editor" });
    const result = await raceAgainstLockedChange(
      item.id,
      (tx) => tx`UPDATE items SET link_mode = 'restricted', link_role = NULL WHERE id = ${item.id}`,
      versionBy(deps, w.editor, item.id),
    );
    expect(result.ok, "the write that waited went ahead with the link's rank").toBe(false);
    expect(!result.ok && result.error).toBeInstanceOf(NotFoundError);
  });

  it("a commenter's grant removed while their comment waits: refused (another locked caller, same path)", async () => {
    const { w, deps, item } = await world();
    await setGrant(deps, w.owner, item.id, {
      principalType: "user",
      principalId: w.editor.userId,
      role: "commenter",
    });
    const result = await raceAgainstLockedChange(
      item.id,
      (tx) => tx`DELETE FROM grants WHERE item_id = ${item.id} AND principal_id = ${w.editor.userId}`,
      () => startThread(deps, w.editor, item.id, { body: "written while access was being removed" }),
    );
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toBeInstanceOf(NotFoundError);
  });

  it("an editor's grant removed while their restore waits: refused (a single-check editor write)", async () => {
    const { w, deps, item } = await world();
    await setGrant(deps, w.owner, item.id, {
      principalType: "user",
      principalId: w.editor.userId,
      role: "editor",
    });
    const v2 = await addVersion(deps, w.owner, item.id, { bytes: bytes("<p>2</p>"), mediaType: "text/html" });
    expect(v2.number).toBe(2);
    const result = await raceAgainstLockedChange(
      item.id,
      (tx) => tx`DELETE FROM grants WHERE item_id = ${item.id} AND principal_id = ${w.editor.userId}`,
      () => restoreVersion(deps, w.editor, item.id, item.currentVersionId as string),
    );
    expect(result.ok, "the restore that waited went ahead with the removed rank").toBe(false);
    expect(!result.ok && result.error).toBeInstanceOf(NotFoundError);
    const [versions] = await t.handle.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM versions WHERE item_id = ${item.id}`;
    expect(versions?.n).toBe(2);
  });

  it("a change that leaves access alone: the write that waited goes through", async () => {
    const { w, deps, item } = await world();
    await setGrant(deps, w.owner, item.id, {
      principalType: "user",
      principalId: w.editor.userId,
      role: "editor",
    });
    const result = await raceAgainstLockedChange(
      item.id,
      (tx) => tx`SELECT 1`,
      versionBy(deps, w.editor, item.id),
    );
    expect(result.ok).toBe(true);
  });
});
