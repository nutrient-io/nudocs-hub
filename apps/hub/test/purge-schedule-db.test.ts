// The scheduled purge against a real database: the case it exists for (bytes left by a process
// that died mid-upload), first through startPurgeSchedule in this process (P2), then through
// the real entry point, src/server.ts, as `pnpm start` runs it (W1); and the comment rows an
// item deleted by pre-Milestone-2 code left behind, swept by the real server's run (W2); and the
// working-copy re-key sweep the real server starts even with the purge off (W3).
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type BlobAddress,
  type BlobStore,
  blobKey,
  createOrg,
  createUser,
  deleteComment,
  FsBlobStore,
  MemoryBlobStore,
  newId,
  publishItem,
  purgePendingBlobs,
  replyToThread,
  sha256Hex,
  startThread,
} from "@artifact-hub/core";
import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { startPurgeSchedule } from "../src/purge-schedule.js";
import { APP_ORIGIN, CONTENT_ORIGIN_TEMPLATE, useTestDatabase, WEB_FIXTURE } from "./helpers.js";

const t = useTestDatabase();
const hubDir = fileURLToPath(new URL("..", import.meta.url));

/** Polls `check` every 50 ms until it is true or `ms` have passed; returns the last answer. */
async function within(ms: number, check: () => boolean | Promise<boolean>): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/**
 * What a process that died mid-upload leaves: a reservation older than the default 30 minutes
 * (DEFAULT_STALE_UPLOAD_MS), its bytes in the store under the reserved key, and no blob row.
 */
async function deadUpload(store: BlobStore, label: string): Promise<{ orgId: string; address: BlobAddress }> {
  const org = await createOrg(t.db, { name: `org-${randomBytes(4).toString("hex")}` });
  const data = new TextEncoder().encode(`<p>${label}, orphaned by a crash</p>`);
  const address = { namespace: org.id, sha256: sha256Hex(data) };
  await store.put(org.id, data, "text/html");
  await t.handle.sql`INSERT INTO blob_uploads (id, org_id, sha256, storage_key, created_at)
    VALUES (${newId("blobUpload")}, ${org.id}, ${address.sha256}, ${blobKey(address)},
            now() - interval '31 minutes')`;
  expect(await store.has(address)).toBe(true);
  return { orgId: org.id, address };
}

async function orgPurgeState(orgId: string) {
  const [row] = await t.handle.sql<{ uploads: number; completed: number; pending: number; audits: number }[]>`
    SELECT
      (SELECT count(*)::int FROM blob_uploads WHERE org_id = ${orgId}) AS uploads,
      (SELECT count(*)::int FROM blob_purges WHERE org_id = ${orgId} AND completed_at IS NOT NULL) AS completed,
      (SELECT count(*)::int FROM blob_purges WHERE org_id = ${orgId} AND completed_at IS NULL) AS pending,
      (SELECT count(*)::int FROM audit_events
        WHERE org_id = ${orgId} AND action = 'blob.purge' AND detail->>'bytesDeleted' = 'true') AS audits`;
  return row;
}

/** Removes what a case created, so no later general run in this file meets it (audit rows are immutable). */
async function cleanupOrg(orgId: string): Promise<void> {
  await t.handle.sql`DELETE FROM blob_uploads WHERE org_id = ${orgId}`;
  await t.handle.sql`DELETE FROM blob_purges WHERE org_id = ${orgId}`;
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

type Exit = { code: number | null; signal: NodeJS.Signals | null };

/**
 * Starts src/server.ts as the package's start script does (node directly, so the recorded PID
 * is the server itself) on a free port, against this file's database, with the fs driver at
 * `blobRoot` and PURGE_INTERVAL_SECONDS=1 (`extraEnv` adds or overrides variables). `cleanup`
 * kills only that PID if it is still running.
 */
async function startHub(blobRoot: string, extraEnv: Record<string, string> = {}) {
  const port = await freePort();
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    NODE_ENV: "test",
    DATABASE_URL: t.handle.url,
    BLOB_DRIVER: "fs",
    BLOB_ROOT: blobRoot,
    APP_ORIGIN,
    CONTENT_ORIGIN_TEMPLATE,
    WEB_DIST: WEB_FIXTURE,
    AUTH_MODE: "dev",
    ALLOWED_EMAIL_DOMAINS: "nutrient.io",
    ORG_NAME: `org-${randomBytes(4).toString("hex")}`,
    PORT: String(port),
    HOST: "127.0.0.1",
    PURGE_INTERVAL_SECONDS: "1",
    ...extraEnv,
  };
  let out = "";
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    cwd: hubDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pid = child.pid;
  if (!pid) throw new Error("the hub did not start");
  child.stdout?.on("data", (d: Buffer) => {
    out += d.toString();
  });
  child.stderr?.on("data", (d: Buffer) => {
    out += d.toString();
  });
  const exited = new Promise<Exit>((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  );
  const running = () => child.exitCode === null && child.signalCode === null;
  return {
    out: () => out,
    running,
    kill: (signal: NodeJS.Signals) => process.kill(pid, signal),
    /** The exit, or "no exit" after `ms`. */
    exit: (ms: number) =>
      Promise.race([exited, new Promise<"no exit">((resolve) => setTimeout(() => resolve("no exit"), ms))]),
    async cleanup() {
      // Only the PID this test started; never by name.
      if (running()) {
        process.kill(pid, "SIGKILL");
        await exited;
      }
    },
  };
}

describe("scheduled purge with a real database", () => {
  it("P2: the schedule, with the production run and default staleness, purges the bytes of a dead upload", async () => {
    const store = new MemoryBlobStore();
    const { orgId, address } = await deadUpload(store, "P2");
    const lines: string[] = [];
    const errors: string[] = [];
    const deps = { db: t.db, blobs: store };
    // Exactly the production shape (server.ts): no staleUploadMs, no ids.
    const schedule = startPurgeSchedule({
      intervalMs: 100,
      random: () => 0,
      log: (l) => lines.push(l),
      logError: (l) => errors.push(l),
      run: (signal) => purgePendingBlobs(deps, { signal }),
    });
    try {
      const ran = await within(10_000, () => lines.some((l) => l.startsWith("hub: purge run:")));
      await schedule.stop();
      expect(ran, `a scheduled run within 10 s; log: ${JSON.stringify(lines)}`).toBe(true);
      expect(errors).toEqual([]);
      expect(lines[1]).toMatch(
        /^hub: purge run: attempted=1 completed=1 bytesDeleted=1 stillReferenced=0 failed=0 deferred=0 \(\d+ ms\)$/,
      );
      expect(await store.has(address), "the dead upload's bytes are gone from the store").toBe(false);
      expect(await orgPurgeState(orgId), "reservation gone; one completed purge, audited").toEqual({
        uploads: 0,
        completed: 1,
        pending: 0,
        audits: 1,
      });
    } finally {
      await schedule.stop();
      await cleanupOrg(orgId);
    }
  });

  it("W1: the real server started with PURGE_INTERVAL_SECONDS=1 purges a dead upload's bytes and still stops cleanly on SIGTERM", async () => {
    const blobRoot = await mkdtemp(join(tmpdir(), "ah-hub-purge-schedule-"));
    const store = new FsBlobStore(blobRoot);
    const { orgId, address } = await deadUpload(store, "W1");
    const hub = await startHub(blobRoot);
    try {
      const purged = await within(20_000, async () => hub.running() && !(await store.has(address)));
      expect(purged, `the bytes disappear within 20 s; server output:\n${hub.out()}`).toBe(true);
      expect(await within(5_000, () => /hub: purge run: /.test(hub.out())), hub.out()).toBe(true);
      expect(hub.out()).toContain("hub: blob purge every 1 s, first run in ");
      expect(await orgPurgeState(orgId)).toMatchObject({ uploads: 0, completed: 1, pending: 0, audits: 1 });

      hub.kill("SIGTERM");
      expect(await hub.exit(15_000), `the server exits 0 after SIGTERM; output:\n${hub.out()}`).toEqual({
        code: 0,
        signal: null,
      });
      expect(hub.out()).toContain("hub: stopped");
      expect(hub.out()).not.toContain("purge run failed");
    } finally {
      await hub.cleanup();
      await cleanupOrg(orgId);
      await rm(blobRoot, { recursive: true, force: true });
    }
  });

  it("W1b: SIGTERM during a run: the server waits for the run to stop between rows before closing the pool", async () => {
    const blobRoot = await mkdtemp(join(tmpdir(), "ah-hub-purge-schedule-"));
    const store = new FsBlobStore(blobRoot);
    const { orgId, address } = await deadUpload(store, "W1b");
    // Hold the key's transaction lock (the one every writer and the purge take), so the
    // server's first run blocks inside its first row: expiring this reservation.
    const holder = postgres(t.handle.url, { max: 1, onnotice: () => {} });
    const locked = deferred<void>();
    const release = deferred<void>();
    const holding = holder.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${blobKey(address)}::text, 0))`;
      locked.resolve();
      await release.promise;
    });
    holding.catch(() => {});
    await locked.promise;
    const hub = await startHub(blobRoot);
    try {
      const blocked = await within(20_000, async () => {
        const [row] = await t.handle.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
        return (row?.n ?? 0) > 0;
      });
      expect(blocked, `the server's run waits on the key lock; output:\n${hub.out()}`).toBe(true);

      hub.kill("SIGTERM");
      expect(await within(5_000, () => hub.out().includes("hub: SIGTERM received")), hub.out()).toBe(true);
      // Longer than the pool's own grace on close (DbHandle.close: sql.end({ timeout: 5 }), which
      // would end the run's connection), shorter than server.ts's 10 s force timer. The HTTP
      // server closed long ago; only the in-flight run keeps the process up.
      await new Promise((resolve) => setTimeout(resolve, 6000));
      expect(hub.running(), `the server must wait for the in-flight run; output:\n${hub.out()}`).toBe(true);

      release.resolve();
      await holding;
      expect(await hub.exit(15_000), `exit 0 once the run settled; output:\n${hub.out()}`).toEqual({
        code: 0,
        signal: null,
      });
      const out = hub.out();
      expect(out, "no part of the run failed (e.g. on a closed pool)").not.toContain("purge run failed");
      // The row in flight was finished, then the run stopped before the next row, and was
      // logged, all before the pool closed and the process said it stopped.
      const runLine = out.indexOf(
        "hub: purge run: attempted=0 completed=0 bytesDeleted=0 stillReferenced=0 failed=0 deferred=0",
      );
      expect(runLine, `the aborted run's line; output:\n${out}`).toBeGreaterThan(-1);
      expect(out.indexOf("hub: stopped"), "the run settled before the process stopped").toBeGreaterThan(
        runLine,
      );
      // The reservation was expired and its purge queued (the row in flight), but the purge
      // itself was not started after the abort: still pending, no lease, bytes still there.
      expect(await orgPurgeState(orgId)).toEqual({ uploads: 0, completed: 0, pending: 1, audits: 0 });
      const [lease] = await t.handle.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM blob_purges
        WHERE org_id = ${orgId} AND delete_lease_id IS NOT NULL`;
      expect(lease?.n).toBe(0);
      expect(await store.has(address)).toBe(true);
    } finally {
      release.resolve();
      await holding.catch(() => {});
      await holder.end({ timeout: 5 });
      await hub.cleanup();
      await cleanupOrg(orgId);
      await rm(blobRoot, { recursive: true, force: true });
    }
  });
});

describe("scheduled purge: comments of deleted items", () => {
  it("W2: the real server's scheduled run removes the comments and threads an item deleted by old code left, logs the counts, audits it", async () => {
    // An item with two threads (one quoted) and four comments (one deleted), then tombstoned the
    // way pre-Milestone-2 deleteItem did it: deleted_at set, the comment rows left in place.
    const org = await createOrg(t.db, { name: `org-${randomBytes(4).toString("hex")}` });
    const user = await createUser(t.db, { orgId: org.id, email: "w2@example.test", displayName: "w2" });
    const owner = { kind: "user" as const, userId: user.id };
    const deps = { db: t.db, blobs: new MemoryBlobStore() };
    const { item } = await publishItem(deps, owner, {
      kind: "html",
      title: "Deleted by v5",
      bytes: new TextEncoder().encode("<p>v5</p>"),
      mediaType: "text/html",
    });
    await startThread(deps, owner, item.id, { body: "first point", quote: "v5" });
    const b = await startThread(deps, owner, item.id, { body: "second point" });
    const wrong = await replyToThread(deps, owner, item.id, b.thread.id, { body: "pasted wrong" });
    await replyToThread(deps, owner, item.id, b.thread.id, { body: "a reply" });
    await deleteComment(deps, owner, item.id, b.thread.id, wrong.comment.id);
    // And an owner's approval of a capability, which code from before
    // capability_grants also leaves behind.
    await t.handle.sql`INSERT INTO capability_grants (org_id, item_id, capability, approved_by_user_id)
      VALUES (${org.id}, ${item.id}, 'state', ${user.id})`;
    await t.handle.sql`UPDATE items SET deleted_at = now() WHERE id = ${item.id}`;
    const grantRows = async () => {
      const [row] = await t.handle.sql<{ grants: number; audits: number }[]>`
        SELECT (SELECT count(*)::int FROM capability_grants WHERE item_id = ${item.id}) AS grants,
               (SELECT count(*)::int FROM audit_events
                 WHERE item_id = ${item.id} AND action = 'artifact.purge') AS audits`;
      return row;
    };
    expect(await grantRows()).toEqual({ grants: 1, audits: 0 });
    const rows = async () => {
      const [row] = await t.handle.sql<{ threads: number; comments: number; audits: number }[]>`
        SELECT (SELECT count(*)::int FROM comment_threads WHERE item_id = ${item.id}) AS threads,
               (SELECT count(*)::int FROM comments WHERE item_id = ${item.id}) AS comments,
               (SELECT count(*)::int FROM audit_events
                 WHERE item_id = ${item.id} AND action = 'comment.purge') AS audits`;
      return row;
    };
    expect(await rows()).toEqual({ threads: 2, comments: 4, audits: 0 });

    const blobRoot = await mkdtemp(join(tmpdir(), "ah-hub-purge-schedule-"));
    const hub = await startHub(blobRoot);
    try {
      // The first completed run (its line is logged after the sweep and the blob purge both ran).
      const ran = await within(20_000, () => /hub: purge run: /.test(hub.out()));
      expect(ran, `a scheduled run within 20 s; output:\n${hub.out()}`).toBe(true);
      const firstRun = hub.out().match(/hub: purge run: [^\n]*/)?.[0] ?? "";
      expect(firstRun, "the run's line carries the sweep's counts").toMatch(
        / deferred=\d+ deletedItemThreads=2 deletedItemComments=4 deletedItemCapabilityGrants=1 \(\d+ ms\)$/,
      );
      expect(await rows(), "no comment row left for the deleted item; one audit row").toEqual({
        threads: 0,
        comments: 0,
        audits: 1,
      });
      expect(hub.out()).not.toContain("comment sweep failed");
      expect(await grantRows(), "the page-data sweep ran in the same run").toEqual({ grants: 0, audits: 1 });
      expect(hub.out()).not.toContain("page-data sweep failed");
      for (const text of ["first point", "a reply", "second point", "pasted wrong"]) {
        expect(hub.out(), "no comment text in the log").not.toContain(text);
      }

      hub.kill("SIGTERM");
      expect(await hub.exit(15_000), `the server exits 0 after SIGTERM; output:\n${hub.out()}`).toEqual({
        code: 0,
        signal: null,
      });
    } finally {
      await hub.cleanup();
      await rm(blobRoot, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("working-copy re-key sweep in the real server (review of #25)", () => {
  it("W3: with DWS configured and PURGE_INTERVAL_SECONDS=0 the server still starts the minute re-key sweep, and stops cleanly on SIGTERM", async () => {
    const blobRoot = await mkdtemp(join(tmpdir(), "ah-hub-rekey-sweep-"));
    // No DWS call is made at startup; the address is never reached.
    const hub = await startHub(blobRoot, {
      PURGE_INTERVAL_SECONDS: "0",
      DWS_API_KEY: `fake_dws_key_${randomBytes(8).toString("hex")}`,
      DWS_API_URL: "http://127.0.0.1:9",
      DWS_DOCUMENT_ENGINE_ORIGINS: "https://de.fake-engine.example.test",
    });
    try {
      const started = await within(20_000, () => /hub: listening on /.test(hub.out()));
      expect(started, `the server starts; output:\n${hub.out()}`).toBe(true);
      expect(hub.out()).toContain("hub: scheduled blob purge disabled (PURGE_INTERVAL_SECONDS=0)");
      expect(hub.out()).toMatch(/hub: pdf working copy re-key sweep every 60 s, first run in \d+(\.\d)? s/);

      hub.kill("SIGTERM");
      expect(await hub.exit(15_000), `the server exits 0 after SIGTERM; output:\n${hub.out()}`).toEqual({
        code: 0,
        signal: null,
      });
      expect(hub.out()).toContain("hub: stopped");
      expect(hub.out()).not.toContain("re-key sweep failed");
    } finally {
      await hub.cleanup();
      await rm(blobRoot, { recursive: true, force: true });
    }
  });
});
