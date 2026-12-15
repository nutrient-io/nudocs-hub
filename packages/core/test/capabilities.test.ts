// Bridge capabilities in core (Milestone 6, step 2; docs/ARCHITECTURE.md "Declaration ", "Approval
// ", "Lifecycle"): the normaliser, the declaration's blob made by core, inheritance under
// the item row lock, a version's declared set, the owner's approvals, the delete and the sweep.
import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  addVersion,
  BRIDGE_MODULES,
  type BridgeModule,
  type CoreDeps,
  createAgentToken,
  declaredCapabilities,
  deleteItem,
  ForbiddenError,
  InvalidError,
  listCapabilityApprovals,
  type MemoryBlobStore,
  NotFoundError,
  normalizeCapabilities,
  publishItem,
  purgeDeletedItemPageData,
  resolveAgentToken,
  restoreVersion,
  servedCapabilities,
  setCapabilityApprovals,
  setGrant,
  type UserPrincipal,
} from "../src/index.js";
import { bytes, makeOrg, memoryDeps, text, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

const html = (s: string, capabilities?: string[]) => ({
  kind: "html" as const,
  title: s,
  bytes: bytes(`<p>${s} ${randomBytes(3).toString("hex")}</p>`),
  mediaType: "text/html",
  ...(capabilities !== undefined ? { capabilities } : {}),
});
const page = (s: string) => ({
  bytes: bytes(`<p>${s} ${randomBytes(3).toString("hex")}</p>`),
  mediaType: "text/html",
});

/** Every name approvable: the policy is the hub's; core only asks it. */
const ANY = { approvable: () => true };

async function declared(deps: CoreDeps, orgId: string, itemId: string, versionId: string) {
  return declaredCapabilities(deps, orgId, itemId, versionId);
}

async function capabilitiesBlobOf(versionId: string) {
  const [row] = await t.handle.sql<{ sha: string }[]>`
    SELECT blob_sha256 AS sha FROM version_blobs WHERE version_id = ${versionId} AND role = 'capabilities'`;
  return row?.sha ?? null;
}

async function auditFor(itemId: string, action: string) {
  return t.handle.sql<{ outcome: string; reason: string | null; detail: Record<string, unknown> }[]>`
    SELECT outcome, reason, detail FROM audit_events WHERE item_id = ${itemId} AND action = ${action}
    ORDER BY at, id`;
}

describe("normalizeCapabilities", () => {
  it("takes an array and nothing else: sorted, without repeats, at most 32 names", () => {
    expect(normalizeCapabilities(["viewer", "state", "state", "connector:slack"])).toEqual([
      "connector:slack",
      "state",
      "viewer",
    ]);
    expect(normalizeCapabilities([])).toEqual([]);
    for (const bad of [undefined, null, "state", { state: true }, 1]) {
      expect(() => normalizeCapabilities(bad), JSON.stringify(bad)).toThrow(InvalidError);
    }
    for (const bad of [["network"], [""], ["State"], [1], ["connector:"], ["connector:-x"]]) {
      expect(() => normalizeCapabilities(bad), JSON.stringify(bad)).toThrow(InvalidError);
    }
    const many = Array.from({ length: 33 }, (_, i) => `connector:s${i}`);
    expect(() => normalizeCapabilities(many)).toThrow(InvalidError);
    expect(normalizeCapabilities(many.slice(0, 32))).toHaveLength(32);
  });
});

describe("the declaration's blob is core's", () => {
  it("a publish stores {declared} from the names it is given, normalised; left out and [] store none", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const a = await publishItem(deps, w.alice, html("Declares", ["viewer", "state", "viewer"]));
    expect(a.version.blobs.map((b) => b.role)).toEqual(["capabilities", "original"]);
    const blob = a.version.blobs.find((b) => b.role === "capabilities");
    const stored = await deps.blobs.get({
      namespace: w.orgId,
      sha256: blob?.sha256 ?? "",
      size: blob?.size ?? 0,
    });
    expect(text(stored)).toBe('{"declared":["state","viewer"]}');
    expect(await declared(deps, w.orgId, a.item.id, a.version.id)).toEqual(["state", "viewer"]);
    for (const caps of [undefined, []]) {
      const b = await publishItem(deps, w.alice, html("Declares nothing", caps));
      expect(
        b.version.blobs.map((x) => x.role),
        JSON.stringify(caps),
      ).toEqual(["original"]);
      expect(await declared(deps, w.orgId, b.item.id, b.version.id)).toEqual([]);
    }
  });

  it("a list that is not empty on an item that is not html is refused; null and bad names are refused", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const pdf = {
      kind: "pdf" as const,
      title: "P",
      bytes: bytes("%PDF-1.4 x"),
      mediaType: "application/pdf",
    };
    await expect(publishItem(deps, w.alice, { ...pdf, capabilities: ["state"] })).rejects.toThrow(
      InvalidError,
    );
    const ok = await publishItem(deps, w.alice, { ...pdf, capabilities: [] });
    await expect(
      addVersion(deps, w.alice, ok.item.id, {
        bytes: bytes("%PDF-1.4 y"),
        mediaType: "application/pdf",
        capabilities: ["state"],
      }),
    ).rejects.toThrow(InvalidError);
    await expect(
      publishItem(deps, w.alice, { ...html("Null"), capabilities: null as unknown as string[] }),
    ).rejects.toThrow(InvalidError);
    await expect(publishItem(deps, w.alice, html("Bad", ["network"]))).rejects.toThrow(InvalidError);
    const { item } = await publishItem(deps, w.alice, html("Then null"));
    await expect(
      addVersion(deps, w.alice, item.id, { ...page("null"), capabilities: null as unknown as string[] }),
    ).rejects.toThrow(InvalidError);
  });

  it("a blob handed to core under the role capabilities is refused, on publish and on a new version", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const forged = {
      role: "capabilities",
      bytes: bytes('{"declared":["state"]}'),
      mediaType: "application/json",
    };
    await expect(publishItem(deps, w.alice, { ...html("Forged"), extraBlobs: [forged] })).rejects.toThrow(
      /made by core/,
    );
    const { item } = await publishItem(deps, w.alice, html("Forged later"));
    await expect(addVersion(deps, w.alice, item.id, { ...page("v2"), extraBlobs: [forged] })).rejects.toThrow(
      /made by core/,
    );
    const [n] = await t.handle.sql<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM versions WHERE item_id = ${item.id}`;
    expect(n?.n).toBe(1);
  });
});

describe("a new version's declared set", () => {
  it("left out (or 'inherit') keeps the current version's set by its digest; a list replaces it; [] clears", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item, version: v1 } = await publishItem(deps, w.alice, html("Inherit", ["state"]));
    const v2 = await addVersion(deps, w.alice, item.id, page("left out"));
    expect(await capabilitiesBlobOf(v2.id)).toBe(await capabilitiesBlobOf(v1.id));
    expect(await declared(deps, w.orgId, item.id, v2.id)).toEqual(["state"]);
    const v3 = await addVersion(deps, w.alice, item.id, { ...page("inherit"), capabilities: "inherit" });
    expect(await declared(deps, w.orgId, item.id, v3.id)).toEqual(["state"]);
    const v4 = await addVersion(deps, w.alice, item.id, {
      ...page("list"),
      capabilities: ["viewer", "state"],
    });
    expect(await declared(deps, w.orgId, item.id, v4.id)).toEqual(["state", "viewer"]);
    const v5 = await addVersion(deps, w.alice, item.id, { ...page("clear"), capabilities: [] });
    expect(v5.blobs.map((b) => b.role)).toEqual(["original"]);
    expect(await declared(deps, w.orgId, item.id, v5.id)).toEqual([]);
    const v6 = await addVersion(deps, w.alice, item.id, page("left out after the clear"));
    expect(await declared(deps, w.orgId, item.id, v6.id)).toEqual([]);
    // A version's declared set never changes.
    expect(await declared(deps, w.orgId, item.id, v1.id)).toEqual(["state"]);
  });

  it("a restore declares what the restored version declared", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item, version: v1 } = await publishItem(deps, w.alice, html("Restore", ["state"]));
    await addVersion(deps, w.alice, item.id, { ...page("cleared"), capabilities: [] });
    const v3 = await restoreVersion(deps, w.alice, item.id, v1.id);
    expect(await declared(deps, w.orgId, item.id, v3.id)).toEqual(["state"]);
    const v4 = await addVersion(deps, w.alice, item.id, { ...page("clear again"), capabilities: [] });
    const v5 = await restoreVersion(deps, w.alice, item.id, v4.id);
    expect(await declared(deps, w.orgId, item.id, v5.id)).toEqual([]);
  });

  it("an update that leaves capabilities out, racing an explicit clear: the clear holds", async () => {
    // The update is held after its upload, before the transaction that records it (afterUpload).
    // Meanwhile another update clears the set and commits. The held update then records under the
    // item row lock and must bind what is current then: nothing. A set read before that lock
    // (in the update's first check) would bring `state` back.
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Race", ["state"]));
    let reached: () => void = () => {};
    const atGate = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const held: CoreDeps = {
      ...deps,
      hooks: {
        async afterUpload(op) {
          if (op !== "version.create") return;
          reached();
          await gate;
        },
      },
    };
    const pending = addVersion(held, w.alice, item.id, page("left out, held"));
    pending.catch(() => {});
    try {
      await atGate;
      const clear = await addVersion(deps, w.alice, item.id, { ...page("the clear"), capabilities: [] });
      expect(await declared(deps, w.orgId, item.id, clear.id)).toEqual([]);
    } finally {
      open();
    }
    const late = await pending;
    expect(late.number).toBe(3);
    expect(await declared(deps, w.orgId, item.id, late.id), "the update undid the clear").toEqual([]);
  });

  it("an inheriting update that waits for the item row lock behind an uncommitted clear binds what the clear left: nothing", async () => {
    // The interleaving that tells "bound under the lock" from "read just before it": the clear
    // holds the item row lock in its recording transaction (held at beforeCommit, not yet
    // committed); the inheriting update, already past its upload, starts its recording
    // transaction and is seen waiting for that lock; only then does the clear commit. A
    // declaration read before the lock would see the version before the clear (`state`).
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Race at the lock", ["state"]));
    const barrier = () => {
      let reach: () => void = () => {};
      let release: () => void = () => {};
      const reached = new Promise<void>((r) => {
        reach = r;
      });
      const released = new Promise<void>((r) => {
        release = r;
      });
      return { reached, released, reach, release };
    };
    const inheritGate = barrier();
    const clearGate = barrier();
    const inheriting = addVersion(
      {
        ...deps,
        hooks: {
          async afterUpload(op) {
            if (op !== "version.create") return;
            inheritGate.reach();
            await inheritGate.released;
          },
        },
      },
      w.alice,
      item.id,
      page("left out, waits for the lock"),
    );
    inheriting.catch(() => {});
    let clearing: Promise<{ id: string }> | undefined;
    try {
      await inheritGate.reached;
      clearing = addVersion(
        {
          ...deps,
          hooks: {
            async beforeCommit(op) {
              if (op !== "version.create") return;
              clearGate.reach();
              await clearGate.released;
            },
          },
        },
        w.alice,
        item.id,
        { ...page("the clear, held before commit"), capabilities: [] },
      );
      clearing.catch(() => {});
      await clearGate.reached;
      inheritGate.release();
      // The barrier: some backend of this database waits for a lock (the item row the clear
      // holds). Matched by the wait's kind, never by a statement's bound values; polled, no sleep.
      const deadline = Date.now() + 10_000;
      for (;;) {
        const [waiting] = await t.handle.sql<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND datname = current_database()`;
        if ((waiting?.n ?? 0) > 0) break;
        if (Date.now() > deadline) throw new Error("the inheriting update never waited for the item's lock");
        await new Promise((resolve) => setImmediate(resolve));
      }
    } finally {
      inheritGate.release();
      clearGate.release();
    }
    const clear = await (clearing as Promise<{ id: string }>);
    const late = await inheriting;
    expect(await declared(deps, w.orgId, item.id, clear.id)).toEqual([]);
    expect(late.parentVersionId, "the inheriting update recorded after the clear").toBe(clear.id);
    expect(
      await declared(deps, w.orgId, item.id, late.id),
      "a declaration read before the lock came back",
    ).toEqual([]);
  });
});

describe("declaredCapabilities", () => {
  it("null for a version that is not one of this live item; [] without the blob", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const other = await makeOrg(t.db, ["bob"]);
    const deps = memoryDeps(t.db);
    const a = await publishItem(deps, w.alice, html("A", ["state"]));
    const b = await publishItem(deps, w.alice, html("B"));
    expect(await declared(deps, w.orgId, b.item.id, b.version.id)).toEqual([]);
    expect(await declared(deps, w.orgId, b.item.id, a.version.id), "another item's version").toBeNull();
    expect(await declared(deps, other.orgId, a.item.id, a.version.id), "another organisation").toBeNull();
    expect(await declared(deps, w.orgId, a.item.id, "ver_missing")).toBeNull();
    await deleteItem(deps, w.alice, a.item.id);
    expect(await declared(deps, w.orgId, a.item.id, a.version.id), "a deleted item").toBeNull();
  });

  it("a blob of any other content reads as declaring nothing, with a line in the log", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const content of [
        '{"state":true}',
        '{"declared":["network"]}',
        '{"declared":["state"],"x":1}',
        "not json",
      ]) {
        const { item, version } = await publishItem(deps, w.alice, html(`Odd ${content}`));
        // What a writer from before this rule could have stored under the role.
        const body = bytes(content);
        const ref = await deps.blobs.put(w.orgId, body, "application/json");
        await t.handle.sql`INSERT INTO blobs (org_id, sha256, size, media_type, storage_key)
          VALUES (${w.orgId}, ${ref.sha256}, ${ref.size}, 'application/json', ${ref.key}) ON CONFLICT DO NOTHING`;
        await t.handle.sql`INSERT INTO version_blobs (org_id, version_id, role, blob_sha256)
          VALUES (${w.orgId}, ${version.id}, 'capabilities', ${ref.sha256})`;
        warn.mockClear();
        expect(await declared(deps, w.orgId, item.id, version.id), content).toEqual([]);
        expect(warn, content).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]?.[0])).toContain(version.id);
        expect(String(warn.mock.calls[0]?.[0])).not.toContain(content);
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("a failed read of storage throws", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item, version } = await publishItem(deps, w.alice, html("Store down", ["state"]));
    const down: CoreDeps = {
      ...deps,
      blobs: Object.assign(Object.create(deps.blobs), {
        get: async () => {
          throw new Error("store down");
        },
      }),
    };
    await expect(declared(down, w.orgId, item.id, version.id)).rejects.toThrow("store down");
  });
});

async function agentFor(user: UserPrincipal) {
  const created = await createAgentToken(t.db, user, {
    name: "caps",
    scopes: ["read", "publish", "share"],
    kind: "delegated",
  });
  const principal = await resolveAgentToken(t.db, created.rawToken);
  if (!principal) throw new Error("token did not resolve");
  return principal;
}

describe("setCapabilityApprovals", () => {
  it("an agent token is refused before anything about the item is read, also for an item that does not exist", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const agent = await agentFor(w.alice);
    await expect(
      setCapabilityApprovals(
        deps,
        agent,
        "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        { approve: ["state"], revoke: [] },
        ANY,
      ),
    ).rejects.toBeInstanceOf(ForbiddenError);
    // Malformed, too: the agent is refused first.
    await expect(
      setCapabilityApprovals(deps, agent, "01ARZ3NDEKTSV4RRFFQ69G5FAV", { approve: [], revoke: [] }, ANY),
    ).rejects.toBeInstanceOf(ForbiddenError);
    const rows = await auditFor("01ARZ3NDEKTSV4RRFFQ69G5FAV", "item.capabilities");
    expect(rows.map((r) => [r.outcome, r.reason])).toEqual([
      ["denied", "owner_in_person_only"],
      ["denied", "owner_in_person_only"],
    ]);
  });

  it("checks the request: at least one name, no name in both lists, valid names", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Lists", ["state"]));
    for (const change of [
      { approve: [], revoke: [] },
      { approve: ["state"], revoke: ["state"] },
      { approve: ["network"], revoke: [] },
      { approve: null as unknown as string[], revoke: [] },
    ]) {
      await expect(
        setCapabilityApprovals(deps, w.alice, item.id, change, ANY),
        JSON.stringify(change),
      ).rejects.toThrow(InvalidError);
    }
    expect(await listCapabilityApprovals(t.db, item.id)).toEqual([]);
  });

  it("an approval refused by the policy, or of a name not declared, is invalid and writes no grant", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Policy", ["state"]));
    const asked: string[][] = [];
    const never = {
      approvable: (_n: string, d: readonly string[]) => {
        asked.push([...d]);
        return false;
      },
    };
    await expect(
      setCapabilityApprovals(deps, w.alice, item.id, { approve: ["state"], revoke: [] }, never),
    ).rejects.toThrow(/state/);
    expect(asked, "the policy is given the declared set").toEqual([["state"]]);
    await expect(
      setCapabilityApprovals(deps, w.alice, item.id, { approve: ["viewer"], revoke: [] }, ANY),
    ).rejects.toThrow(/viewer/);
    expect(await listCapabilityApprovals(t.db, item.id)).toEqual([]);
  });

  it("a revocation reads no storage; an approval reads the declared set once, outside any transaction", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Reads", ["state"]));
    await setCapabilityApprovals(deps, w.alice, item.id, { approve: ["state"], revoke: [] }, ANY);
    const down: CoreDeps = {
      ...deps,
      blobs: Object.assign(Object.create(deps.blobs), {
        get: async () => {
          throw new Error("store down");
        },
      }),
    };
    const r = await setCapabilityApprovals(
      down,
      w.alice,
      item.id,
      { approve: [], revoke: ["state"] },
      ANY,
    ).catch((err: unknown) => err);
    expect(r, "a revocation read storage").toEqual({
      itemId: item.id,
      approved: [],
      changes: { approved: [], revoked: ["state"] },
    });
    await expect(
      setCapabilityApprovals(down, w.alice, item.id, { approve: ["state"], revoke: [] }, ANY),
    ).rejects.toThrow("store down");
  });

  it("a successful approval reads the declared set exactly once, with no transaction open", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Counted", ["state"]));
    // Every transaction the service opens is counted while its callback runs; every storage
    // read records how many were open at that moment.
    let open = 0;
    const db = new Proxy(deps.db, {
      get(target, prop) {
        if (prop === "transaction") {
          return async (...args: Parameters<typeof target.transaction>) => {
            open++;
            try {
              return await target.transaction(...args);
            } finally {
              open--;
            }
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const openAtRead: number[] = [];
    const store = deps.blobs;
    const counted: CoreDeps = {
      db,
      blobs: Object.assign(Object.create(store), {
        get: async (ref: Parameters<typeof store.get>[0]) => {
          openAtRead.push(open);
          return store.get(ref);
        },
      }),
    };
    const r = await setCapabilityApprovals(
      counted,
      w.alice,
      item.id,
      { approve: ["state"], revoke: [] },
      ANY,
    );
    expect(r.approved).toEqual(["state"]);
    expect(openAtRead, "one read of storage, with no transaction open").toEqual([0]);
  });

  it("another version made current between the fetch and the lock: the grant is written all the same", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Moved on", ["state"]));
    // The store's read of the declared set is the moment between the two transactions: a new
    // version that declares nothing is committed inside it.
    let moved = false;
    const store = deps.blobs as MemoryBlobStore;
    const racing: CoreDeps = {
      ...deps,
      blobs: Object.assign(Object.create(store), {
        get: async (ref: Parameters<MemoryBlobStore["get"]>[0]) => {
          const got = await store.get(ref);
          if (!moved) {
            moved = true;
            await addVersion(deps, w.alice, item.id, { ...page("declares nothing"), capabilities: [] });
          }
          return got;
        },
      }),
    };
    const r = await setCapabilityApprovals(racing, w.alice, item.id, { approve: ["state"], revoke: [] }, ANY);
    expect(moved).toBe(true);
    expect(r.approved).toEqual(["state"]);
    expect(await listCapabilityApprovals(t.db, item.id)).toEqual(["state"]);
  });

  it("the writing transaction waits for the item row lock, and a deletion it waited behind refuses it", async () => {
    // The item row lock orders an approval against everything else that takes it (a deletion, a
    // sharing change, later a bridge write). A transaction holds the lock and tombstones the
    // item; the approval must be seen waiting for that lock (pg_blocking_pids, polled without a
    // sleep), and once the deletion commits it is the standard 404 and writes no grant.
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Locked", ["state"]));
    let outcome: Promise<unknown> | undefined;
    await t.handle.sql.begin(async (tx) => {
      const [me] = await tx<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await tx`SELECT id FROM items WHERE id = ${item.id} FOR UPDATE`;
      await tx`UPDATE items SET deleted_at = now() WHERE id = ${item.id}`;
      outcome = setCapabilityApprovals(deps, w.alice, item.id, { approve: ["state"], revoke: [] }, ANY).then(
        () => "approved",
        (err: unknown) => err,
      );
      for (let i = 0; ; i++) {
        const [blocked] = await t.handle.sql<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${me?.pid ?? -1} = ANY(pg_blocking_pids(pid))`;
        if ((blocked?.n ?? 0) > 0) break;
        if (i > 2000) throw new Error("the approval never waited for the item's lock");
        await new Promise((resolve) => setImmediate(resolve));
      }
    });
    expect(await outcome).toBeInstanceOf(NotFoundError);
    expect(await listCapabilityApprovals(t.db, item.id)).toEqual([]);
  });

  it("an item deleted between the first read and the declared fetch: the locked transaction refuses it, no grant", async () => {
    // The barrier: deps.db wrapped so that right after the first (unlocked) transaction returns
    // the item, the item is deleted; the declared fetch then answers null (read as []), and the
    // locked transaction must refuse a deleted item before check 5 looks at that set.
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Deleted between", ["state"]));
    let armed = true;
    const db = new Proxy(deps.db, {
      get(target, prop) {
        if (prop === "transaction") {
          return async (...args: Parameters<typeof target.transaction>) => {
            const out = await target.transaction(...args);
            if (armed && out && typeof out === "object" && "currentVersionId" in out) {
              armed = false;
              await deleteItem(deps, w.alice, item.id);
            }
            return out;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const err = await setCapabilityApprovals(
      { ...deps, db },
      w.alice,
      item.id,
      { approve: ["state"], revoke: [] },
      ANY,
    ).catch((e: unknown) => e);
    expect(armed, "the deletion ran at the barrier").toBe(false);
    expect(err).toBeInstanceOf(NotFoundError);
    expect(await listCapabilityApprovals(t.db, item.id)).toEqual([]);
  });

  it("no access is the standard 404 and not the owner is Forbidden, each a denied row; an editor cannot approve", async () => {
    const w = await makeOrg(t.db, ["alice", "bob", "eve"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Owner only", ["state"]));
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "editor",
    });
    await expect(
      setCapabilityApprovals(deps, w.eve, item.id, { approve: ["state"], revoke: [] }, ANY),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      setCapabilityApprovals(deps, w.bob, item.id, { approve: ["state"], revoke: [] }, ANY),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect((await auditFor(item.id, "item.capabilities")).map((r) => [r.outcome, r.reason])).toEqual([
      ["denied", "no_access"],
      ["denied", "not_owner"],
    ]);
    expect(await listCapabilityApprovals(t.db, item.id)).toEqual([]);
  });

  it("the owner's change is audited with {approved, revoked, after}, also when nothing changed; grants are sorted", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Audited", ["state", "viewer"]));
    const first = await setCapabilityApprovals(
      deps,
      w.alice,
      item.id,
      { approve: ["viewer", "state"], revoke: [] },
      ANY,
    );
    expect(first).toEqual({
      itemId: item.id,
      approved: ["state", "viewer"],
      changes: { approved: ["state", "viewer"], revoked: [] },
    });
    const again = await setCapabilityApprovals(
      deps,
      w.alice,
      item.id,
      { approve: ["state"], revoke: ["files"] },
      ANY,
    );
    expect(again).toEqual({
      itemId: item.id,
      approved: ["state", "viewer"],
      changes: { approved: [], revoked: [] },
    });
    const rows = await auditFor(item.id, "item.capabilities");
    expect(rows.map((r) => [r.outcome, r.detail])).toEqual([
      ["allowed", { approved: ["state", "viewer"], revoked: [], after: ["state", "viewer"] }],
      ["allowed", { approved: [], revoked: [], after: ["state", "viewer"] }],
    ]);
  });
});

describe("lifecycle", () => {
  it("deleteItem deletes the item's grants in its transaction", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Deleted", ["state"]));
    await setCapabilityApprovals(deps, w.alice, item.id, { approve: ["state"], revoke: [] }, ANY);
    await deleteItem(deps, w.alice, item.id);
    const [n] = await t.handle.sql<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM capability_grants WHERE item_id = ${item.id}`;
    expect(n?.n).toBe(0);
    const [del] = await auditFor(item.id, "item.delete");
    expect(del?.detail).toMatchObject({ capabilityGrantsRemoved: 1 });
  });

  it("a deletion that rolls back keeps the item and its grants: they are removed in the item's own transaction", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Rolled back", ["state"]));
    await setCapabilityApprovals(deps, w.alice, item.id, { approve: ["state"], revoke: [] }, ANY);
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
    const [live] = await t.handle.sql<{ deleted: boolean }[]>`
      SELECT deleted_at IS NOT NULL AS deleted FROM items WHERE id = ${item.id}`;
    expect(live?.deleted, "the item is still live").toBe(false);
    expect(await listCapabilityApprovals(t.db, item.id), "the grant went without the item").toEqual([
      "state",
    ]);
    expect(await auditFor(item.id, "item.delete"), "no item.delete row").toEqual([]);
  });

  it("the sweep removes the grants a deleted item kept (old code), audited as artifact.purge; live items are untouched", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const gone = await publishItem(deps, w.alice, html("Gone", ["state"]));
    const live = await publishItem(deps, w.alice, html("Live", ["state"]));
    for (const id of [gone.item.id, live.item.id]) {
      await setCapabilityApprovals(deps, w.alice, id, { approve: ["state"], revoke: [] }, ANY);
    }
    // What a release from before capability_grants leaves: the tombstone and the rows.
    await t.handle.sql`UPDATE items SET deleted_at = now() WHERE id = ${gone.item.id}`;
    const run = await purgeDeletedItemPageData(deps, { limit: 10_000 });
    expect(run.items).toBeGreaterThanOrEqual(1);
    expect(await listCapabilityApprovals(t.db, gone.item.id)).toEqual([]);
    expect(await listCapabilityApprovals(t.db, live.item.id)).toEqual(["state"]);
    const rows = await t.handle.sql<{ actor_user_id: string | null; detail: Record<string, unknown> }[]>`
      SELECT actor_user_id, detail FROM audit_events WHERE item_id = ${gone.item.id} AND action = 'artifact.purge'`;
    expect(rows).toEqual([{ actor_user_id: null, detail: { counts: { capabilityGrants: 1 } } }]);
    expect(await purgeDeletedItemPageData(deps, { limit: 10_000 }), "a second run finds nothing").toEqual({
      items: 0,
      capabilityGrantsDeleted: 0,
      stateKeysDeleted: 0,
      stateRevisionsDeleted: 0,
      filesDeleted: 0,
      fileRevisionsDeleted: 0,
      blobsPurged: 0,
    });
    const aborted = new AbortController();
    aborted.abort();
    expect(await purgeDeletedItemPageData(deps, { signal: aborted.signal })).toEqual({
      items: 0,
      capabilityGrantsDeleted: 0,
      stateKeysDeleted: 0,
      stateRevisionsDeleted: 0,
      filesDeleted: 0,
      fileRevisionsDeleted: 0,
      blobsPurged: 0,
    });
  });

  it("the database refuses a grant whose name the normaliser would refuse", async () => {
    const w = await makeOrg(t.db, ["alice"]);
    const deps = memoryDeps(t.db);
    const { item } = await publishItem(deps, w.alice, html("Check"));
    await expect(
      t.handle.sql`INSERT INTO capability_grants (org_id, item_id, capability, approved_by_user_id)
        VALUES (${w.orgId}, ${item.id}, 'network', ${w.alice.userId})`,
    ).rejects.toThrow(/capability_grants_capability_format/);
    await t.handle.sql`INSERT INTO capability_grants (org_id, item_id, capability, approved_by_user_id)
      VALUES (${w.orgId}, ${item.id}, 'connector:slack', ${w.alice.userId})`;
    expect(await listCapabilityApprovals(t.db, item.id)).toEqual(["connector:slack"]);
  });
});

describe("the registry", () => {
  const method = (name: string) => ({
    name,
    writes: false,
    parse: (p: Record<string, unknown>) => p,
    run: async () => ({ result: null }),
  });

  it("the build's own list is state, viewer, and files: it serves those capabilities and nothing else", () => {
    expect(BRIDGE_MODULES.map((m) => m.capability)).toEqual(["state", "viewer", "files"]);
    expect([...servedCapabilities(BRIDGE_MODULES)]).toEqual(["state", "viewer", "files"]);
  });

  it("served is the modules' capabilities; a capability or a method given twice throws", () => {
    const a: BridgeModule = { capability: "state", methods: [method("state.get"), method("state.set")] };
    expect([...servedCapabilities([a])]).toEqual(["state"]);
    expect(() => servedCapabilities([a, { capability: "state", methods: [] }])).toThrow(/twice/);
    expect(() => servedCapabilities([a, { capability: "viewer", methods: [method("state.get")] }])).toThrow(
      /twice/,
    );
    // A module without methods would advertise a capability the build cannot run.
    expect(() => servedCapabilities([{ capability: "state", methods: [] }])).toThrow(/no methods/);
  });
});
