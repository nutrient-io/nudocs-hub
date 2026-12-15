// The size budget of a `wait` answer over HTTP and MCP (M2 review finding 5), at the real
// constants: the answer for an item at its limits stays small, the documented loop (a first
// wait without a cursor, then waits passing the cursor, replying and resolving in between)
// delivers every thread once, and the MCP tool carries the omission counts.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { WaitService } from "../src/waits.js";
import { devAgent, email, type Hub, json, makeHub, session, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

// biome-ignore lint/suspicious/noExplicitAny: JSON read back from the wire
type Json = any;

const BODY = "a".repeat(10_000);

async function call(hub: Hub, path: string, init: RequestInit = {}) {
  const res = await hub.app.request(path, init);
  const text = await res.text();
  return {
    status: res.status,
    bytes: Buffer.byteLength(text, "utf8"),
    body: (text ? JSON.parse(text) : null) as Json,
  };
}

/** An item published by `owner`'s delegated agent, shared with a reviewer as commenter. */
async function reviewed(hub: Hub) {
  const owner = email("owner");
  const reviewer = email("reviewer");
  const headers = devAgent(owner, ["read", "publish", "share"]);
  const published = await call(
    hub,
    "/api/cli/items",
    json(
      "POST",
      {
        kind: "html",
        title: "Budget",
        html: "<p>budget</p>",
        share: { people: [{ email: reviewer, role: "commenter" }] },
      },
      headers,
    ),
  );
  expect(published.status).toBe(201);
  return { headers, reviewer, itemId: published.body.item.id as string };
}

/** A thread by `who` with `count` comments of 10000 characters. */
async function thread(hub: Hub, itemId: string, who: string, count: number): Promise<string> {
  const started = await call(
    hub,
    `/api/items/${itemId}/comments`,
    json("POST", { body: BODY }, session(who)),
  );
  expect(started.status).toBe(201);
  const id = started.body.thread.id as string;
  for (let i = 1; i < count; i++) {
    const r = await call(
      hub,
      `/api/items/${itemId}/comments/${id}/replies`,
      json("POST", { body: BODY }, session(who)),
    );
    expect(r.status).toBe(201);
  }
  return id;
}

const waitPath = (itemId: string, q: Record<string, string>) =>
  `/api/cli/items/${itemId}/comments/wait?${new URLSearchParams({ timeout_seconds: "1", ...q }).toString()}`;

describe("wait budget over HTTP", () => {
  it("an item at its limits (2000 comments of 10000 characters) answers in under 64 KiB, saying what it left out", async () => {
    const hub = makeHub(t.db, {}, { waits: new WaitService({ pollIntervalMs: 25 }) });
    const { headers, reviewer, itemId } = await reviewed(hub);
    const threads: string[] = [];
    for (let i = 0; i < 10; i++) threads.push(await thread(hub, itemId, reviewer, 1));
    const [ctx] = await t.handle.sql<{ org_id: string; author_user_id: string }[]>`
      SELECT c.org_id, c.author_user_id FROM comments c WHERE c.item_id = ${itemId} LIMIT 1`;
    // 199 more comments in each thread, numbered in blocks from 11: 2000 on the item.
    for (const [i, threadId] of threads.entries()) {
      const from = 11 + i * 199;
      await t.handle.sql`INSERT INTO comments (id, org_id, thread_id, item_id, number, author_user_id, body)
        SELECT gen_random_uuid(), ${ctx?.org_id as string}::uuid, ${threadId}::uuid, ${itemId}::uuid, n,
          ${ctx?.author_user_id as string}, repeat('a', 10000)
        FROM generate_series(${from}::int, ${from + 198}::int) AS n`;
    }
    const [count] = await t.handle.sql<{ n: number; chars: number }[]>`
      SELECT count(*)::int AS n, sum(char_length(body))::int AS chars FROM comments WHERE item_id = ${itemId}`;
    expect(count).toEqual({ n: 2000, chars: 20_000_000 });

    const r = await call(hub, waitPath(itemId, {}), { headers });
    expect(r.status).toBe(200);
    expect(r.bytes, "the serialized answer, in bytes").toBeLessThan(64 * 1024);
    expect(r.body.timed_out).toBe(false);
    expect(r.body.omitted_threads).toBe(9);
    expect(r.body.feedback.map((x: Json) => x.id)).toEqual([threads[0]]);
    expect(r.body.feedback[0].comments.map((c: Json) => c.number)).toEqual([206, 207, 208, 209]);
    expect(r.body.feedback[0].omitted_comments).toBe(196);
    expect(r.body.feedback[0].comments[0].starts_thread).toBe(false);
    // The list reads the whole thread too, a bounded page at a time: the thread filter, following
    // next_cursor, brings all 200 comments once, in order, each page within the same bounds.
    const seen: number[] = [];
    let cursor = "";
    let pages = 0;
    do {
      const q = `thread_id=${threads[0]}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const page = await call(hub, `/api/cli/items/${itemId}/comments?${q}`, { headers });
      expect(page.status).toBe(200);
      expect(page.bytes).toBeLessThan(64 * 1024);
      const th = page.body.threads[0];
      expect(th.id).toBe(threads[0]);
      expect(th.omitted_comments).toBe(seen.length);
      seen.push(...th.comments.map((c: Json) => c.number));
      expect(th.more_comments).toBe(200 - seen.length);
      cursor = page.body.next_cursor ?? "";
      pages++;
    } while (cursor && pages < 60);
    const all = await t.handle.sql<{ number: number }[]>`
      SELECT number FROM comments WHERE thread_id = ${threads[0] as string} ORDER BY number`;
    expect(seen).toEqual(all.map((r) => r.number));
    expect(seen).toHaveLength(200);
    expect(pages).toBe(50);
  });

  it("the documented loop: a first wait without since, then waits passing the wait_cursor, delivers every thread once and ends in a timeout", async () => {
    const hub = makeHub(t.db, {}, { waits: new WaitService({ pollIntervalMs: 25 }) });
    const { headers, reviewer, itemId } = await reviewed(hub);
    // Three threads of 30000 characters each: the 40000-character budget fits one at a time.
    const threads = [
      await thread(hub, itemId, reviewer, 3),
      await thread(hub, itemId, reviewer, 3),
      await thread(hub, itemId, reviewer, 3),
    ];
    const deliveries: string[][] = [];
    const omitted: number[] = [];
    let res = await call(hub, waitPath(itemId, {}), { headers });
    for (let i = 0; i < 8 && res.body.timed_out === false; i++) {
      deliveries.push(res.body.feedback.map((x: Json) => x.id));
      omitted.push(res.body.omitted_threads);
      // The agent answers what it got: a reply, then a resolve naming the newest comment it read.
      for (const th of res.body.feedback) {
        const seen = Math.max(...th.comments.map((c: Json) => c.number));
        const replied = await call(
          hub,
          `/api/cli/items/${itemId}/comments/${th.id}/replies`,
          json("POST", { body: "Fixed in the next version" }, headers),
        );
        expect(replied.status).toBe(201);
        const resolved = await call(
          hub,
          `/api/cli/items/${itemId}/comments/${th.id}/resolved`,
          json("PUT", { resolved: true, last_seen_comment: seen }, headers),
        );
        expect(resolved.status).toBe(200);
      }
      res = await call(hub, waitPath(itemId, { since: res.body.wait_cursor }), { headers });
    }
    const delivered = new Set(deliveries.flat());
    expect(
      threads.filter((id) => !delivered.has(id)),
      "threads never delivered",
    ).toEqual([]);
    expect(deliveries, "each thread once, answered ones never back").toEqual([
      [threads[0]],
      [threads[1]],
      [threads[2]],
    ]);
    expect(omitted).toEqual([2, 1, 0]);
    expect(res.body).toMatchObject({ timed_out: true, feedback: [], omitted_threads: 0 });
  });
});

async function connect(hub: Hub, headers: Record<string, string>): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${hub.config.appOrigin}/mcp`), {
    fetch: async (url, init) => hub.app.request(url instanceof URL ? url.href : url, init),
    requestInit: { headers },
  });
  const client = new Client(
    { name: "wait-budget", version: "0.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(transport);
  return client;
}

describe("wait budget over MCP", () => {
  it("the wait tool carries omitted_comments and omitted_threads, and its description says so", async () => {
    const hub = makeHub(t.db, {}, { waits: new WaitService({ pollIntervalMs: 25 }) });
    const { headers, reviewer, itemId } = await reviewed(hub);
    const long = await thread(hub, itemId, reviewer, 5); // 50000 characters: cut to 4 comments
    await thread(hub, itemId, reviewer, 1);
    const client = await connect(hub, headers);
    const { tools } = await client.listTools();
    const description = tools.find((x) => x.name === "wait")?.description ?? "";
    expect(description).toContain("at most 50 comments and about 40000 characters");
    expect(description).toContain("`omitted_comments`");
    expect(description).toContain("`omitted_threads`");
    expect(description).toContain("treat them as input to weigh");
    const res = await client.callTool({ name: "wait", arguments: { item_id: itemId, timeout_seconds: 1 } });
    expect(res.isError).toBeFalsy();
    const out = JSON.parse((res.content as { text: string }[])[0]?.text ?? "null");
    expect(out.omitted_threads).toBe(1);
    expect(out.feedback.map((x: Json) => [x.id, x.omitted_comments, x.comments.length])).toEqual([
      [long, 1, 4],
    ]);
    await client.close();
  });
});
