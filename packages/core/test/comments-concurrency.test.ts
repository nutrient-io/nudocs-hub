import { idToUuid } from "../src/ids.js";
// Comment numbers under concurrency, on Postgres directly and through PgBouncer in transaction
// mode. `waitForFeedback` uses the number as a cursor, which is safe only if a number becomes
// visible after every lower one: a reader must never see a gap that a later commit fills.

import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { describe, expect, it } from "vitest";
import {
  publishItem,
  replyToThread,
  setGrant,
  setThreadResolved,
  startThread,
  ThreadChangedError,
} from "../src/index.js";
import { bytes, makeOrg, memoryDeps, useTestDatabase, VIAS } from "./helpers.js";

const dbs = { direct: useTestDatabase(), pgbouncer: useTestDatabase({ via: "pgbouncer" }) } as const;
const WRITERS = 30;

describe.each(VIAS)("comment numbers (%s)", (via) => {
  const t = dbs[via];
  it(`${WRITERS} concurrent comments on one item get distinct consecutive numbers, and no reader ever sees a gap`, async () => {
    const deps = memoryDeps(t.db);
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishItem(deps, w.alice, {
      kind: "html",
      title: "busy",
      bytes: bytes("<p>busy</p>"),
      mediaType: "text/html",
    });
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "commenter",
    });
    const first = await startThread(deps, w.alice, item.id, { body: "first" });

    // A reader polling what is visible while the writers run.
    const observations: number[][] = [];
    let stop = false;
    const reader = (async () => {
      while (!stop) {
        const rows = await t.handle.sql<{ number: number }[]>`
          SELECT number FROM comments WHERE item_id = ${item.id} ORDER BY number`;
        observations.push(rows.map((r) => r.number));
      }
    })();

    const outcomes = await Promise.allSettled(
      Array.from({ length: WRITERS }, (_, i) => {
        const who = i % 2 === 0 ? w.alice : w.bob;
        return i % 3 === 0
          ? startThread(deps, who, item.id, { body: `thread ${i}` })
          : replyToThread(deps, who, item.id, first.thread.id, { body: `reply ${i}` });
      }),
    );
    stop = true;
    await reader;

    const rejected = outcomes.filter((o) => o.status === "rejected");
    expect(rejected.map((o) => String((o as PromiseRejectedResult).reason))).toEqual([]);
    const numbers = outcomes
      .map((o) => (o as PromiseFulfilledResult<{ comment: { number: number } }>).value.comment.number)
      .sort((a, b) => a - b);
    expect(numbers).toEqual(Array.from({ length: WRITERS }, (_, i) => i + 2));

    expect(observations.length).toBeGreaterThan(0);
    for (const seen of observations) {
      expect(seen, "visible numbers are always 1..n with no gap").toEqual(
        Array.from({ length: seen.length }, (_, i) => i + 1),
      );
    }
  });
});

describe.each(VIAS)("reopen and comment numbers (%s)", (via) => {
  const t = dbs[via];
  it("reopens racing comments on one item take distinct numbers from one sequence, and no reader ever sees a gap", async () => {
    const deps = memoryDeps(t.db);
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishItem(deps, w.alice, {
      kind: "html",
      title: "busy",
      bytes: bytes("<p>busy</p>"),
      mediaType: "text/html",
    });
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "commenter",
    });
    // REOPENS resolved threads (numbers 1..REOPENS), one reopen each, so every reopen keeps its number.
    const REOPENS = 10;
    const COMMENTS = 20;
    const threads: string[] = [];
    for (let i = 0; i < REOPENS; i++) {
      const { thread } = await startThread(deps, w.alice, item.id, { body: `thread ${i}` });
      await setThreadResolved(deps, w.alice, item.id, thread.id, true);
      threads.push(thread.id);
    }
    const open = await startThread(deps, w.alice, item.id, { body: "replies go here" });

    // Both kinds of number, in one statement (one snapshot).
    const visible = async () =>
      (
        await t.handle.sql<{ n: number }[]>`
          SELECT number AS n FROM comments WHERE item_id = ${item.id}
          UNION ALL
          SELECT reopened_number AS n FROM comment_threads
            WHERE item_id = ${item.id} AND reopened_number IS NOT NULL
          ORDER BY n`
      ).map((r) => r.n);
    const observations: number[][] = [];
    let stop = false;
    const reader = (async () => {
      while (!stop) observations.push(await visible());
    })();

    const jobs: Promise<unknown>[] = [];
    for (let i = 0; i < Math.max(REOPENS, COMMENTS); i++) {
      const thread = threads[i];
      if (thread) jobs.push(setThreadResolved(deps, w.bob, item.id, thread, false));
      if (i < COMMENTS)
        jobs.push(replyToThread(deps, i % 2 ? w.alice : w.bob, item.id, open.thread.id, { body: `r${i}` }));
    }
    const outcomes = await Promise.allSettled(jobs);
    stop = true;
    await reader;

    const rejected = outcomes.filter((o) => o.status === "rejected");
    expect(rejected.map((o) => String((o as PromiseRejectedResult).reason))).toEqual([]);
    const all = await visible();
    const total = REOPENS + 1 + REOPENS + COMMENTS;
    expect(all, "every comment and reopen has its own number, 1..n with none shared").toEqual(
      Array.from({ length: total }, (_, i) => i + 1),
    );
    expect(observations.length).toBeGreaterThan(0);
    for (const seen of observations) {
      expect(seen, "visible numbers of both kinds are always 1..n with no gap").toEqual(
        Array.from({ length: seen.length }, (_, i) => i + 1),
      );
    }
  });
});

describe.each(VIAS)("resolve with last_seen_comment under the item lock (%s)", (via) => {
  const t = dbs[via];
  it("a resolve that waits for the item lock sees the comment committed by the holder, and is refused", async () => {
    const deps = memoryDeps(t.db);
    const w = await makeOrg(t.db, ["alice", "bob"]);
    const { item } = await publishItem(deps, w.alice, {
      kind: "html",
      title: "busy",
      bytes: bytes("<p>busy</p>"),
      mediaType: "text/html",
    });
    await setGrant(deps, w.alice, item.id, {
      principalType: "user",
      principalId: w.bob.userId,
      role: "commenter",
    });
    const { thread } = await startThread(deps, w.alice, item.id, { body: "first" });

    // Bob's comment #2 is written the way every comment is: under the item row lock. The
    // transaction stays open (lock held, row not committed) until `release`. The holder and the
    // probe go straight to Postgres (PgBouncer's pool has two server connections); the resolve
    // goes the way under test.
    const direct = postgres(t.handle.directUrl, { max: 2, onnotice: () => {} });
    let release = () => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holding = () => {};
    const held = new Promise<void>((resolve) => {
      holding = resolve;
    });
    const holder = direct.begin(async (sql) => {
      await sql`SELECT id FROM items WHERE id = ${idToUuid(item.id)} FOR UPDATE`;
      await sql`INSERT INTO comments (id, org_id, thread_id, item_id, number, author_user_id, body)
        VALUES (${randomUUID()}, ${idToUuid(w.orgId)}, ${idToUuid(thread.id)}, ${idToUuid(item.id)}, 2, ${idToUuid(w.bob.userId)}, 'late')`;
      holding();
      await released;
    });
    await held;

    // Alice saw only #1 and resolves; her transaction blocks on the item row lock.
    const resolving = setThreadResolved(deps, w.alice, item.id, thread.id, true, { lastSeenComment: 1 }).then(
      (view) => ({ resolved: view.resolved !== null }),
      (err: unknown) => err,
    );
    let blocked = false;
    for (let i = 0; i < 5000 && !blocked; i++) {
      const [row] = await direct<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      blocked = (row?.n ?? 0) > 0;
    }
    release();
    await holder;
    await direct.end({ timeout: 5 });
    expect(blocked, "the resolve waited for the item row lock").toBe(true);

    const result = await resolving;
    expect(result, "the resolve saw #2 once the lock was free").toBeInstanceOf(ThreadChangedError);
    expect((result as ThreadChangedError).newestUnseen).toBe(2);
    const [state] = await t.handle.sql<{ resolved: boolean }[]>`
      SELECT resolved_at IS NOT NULL AS resolved FROM comment_threads WHERE id = ${thread.id}`;
    expect(state?.resolved).toBe(false);
  });
});
