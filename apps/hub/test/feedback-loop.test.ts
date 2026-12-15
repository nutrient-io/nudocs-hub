// The Milestone 2 exit check as one test: an agent (a real MCP client) publishes; a person
// comments over HTTP; the agent's `wait`, started before the comment, returns it; the agent
// publishes a new version with `update`, replies and resolves; a second `wait` then blocks.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { WaitService } from "../src/waits.js";
import { devAgent, email, type Hub, json, makeHub, session, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

// biome-ignore lint/suspicious/noExplicitAny: tool results are JSON read back from the wire
type Json = any;

async function connect(hub: Hub, headers: Record<string, string>): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${hub.config.appOrigin}/mcp`), {
    fetch: async (url, init) => hub.app.request(url instanceof URL ? url.href : url, init),
    requestInit: { headers },
  });
  const client = new Client(
    { name: "feedback-loop", version: "0.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(transport);
  return client;
}

async function tool(client: Client, name: string, args: Record<string, unknown>): Promise<Json> {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as { text: string }[])[0]?.text ?? "null";
  if (res.isError) throw new Error(`${name} failed: ${text}`);
  return JSON.parse(text);
}

describe("the feedback loop", () => {
  it("publish, wait, a person comments, update, reply, resolve, and the next wait blocks", async () => {
    const hub = makeHub(t.db, {}, { waits: new WaitService({ pollIntervalMs: 25 }) });
    const author = email("author");
    const agent = await connect(hub, devAgent(author, ["read", "publish", "share"]));
    const reviewer = email("reviewer");

    // The agent publishes and shares with the reviewer as commenter.
    const published = await tool(agent, "publish_inline", {
      kind: "html",
      title: "Q3 pipeline",
      html: "<h1>Q3 pipeline</h1><p>EMEA total: 12</p>",
      message: "first draft",
      share: { people: [{ email: reviewer, role: "commenter" }] },
    });
    const itemId = published.item.id as string;

    // The agent starts waiting before anyone has commented.
    const waiting = tool(agent, "wait", { item_id: itemId, timeout_seconds: 30 });
    await new Promise((resolve) => setTimeout(resolve, 200));

    // The reviewer comments in the browser (HTTP, a signed-in session).
    const commented = await hub.app.request(
      `/api/items/${itemId}/comments`,
      json("POST", { body: "The EMEA total should be 14", quote: "EMEA total: 12" }, session(reviewer)),
    );
    expect(commented.status).toBe(201);
    const threadId = ((await commented.json()) as Json).thread.id as string;

    // The wait returns the comment, nobody pasting anything.
    const feedback = await waiting;
    expect(feedback.timed_out).toBe(false);
    expect(feedback.feedback).toHaveLength(1);
    expect(feedback.feedback[0]).toMatchObject({ id: threadId, quote: "EMEA total: 12", outdated: false });
    expect(feedback.feedback[0].comments[0]).toMatchObject({
      body: "The EMEA total should be 14",
      author: { email: reviewer },
      agent: null,
    });

    // The agent addresses it with a new version of the same item, then replies and resolves.
    const updated = await tool(agent, "update", {
      item_id: itemId,
      html: "<h1>Q3 pipeline</h1><p>EMEA total: 14</p>",
      message: "Fix the EMEA total (comment #1)",
    });
    expect(updated.version.number).toBe(2);
    expect(updated.url).toBe(published.url);
    await tool(agent, "comments", {
      action: "reply",
      item_id: itemId,
      thread_id: threadId,
      body: "Fixed in version 2",
    });
    const resolved = await tool(agent, "comments", {
      action: "resolve",
      item_id: itemId,
      thread_id: threadId,
    });
    expect(resolved.thread.resolved).not.toBeNull();
    expect(resolved.thread.outdated).toBe(true);

    // The next wait blocks: nothing is pending, nothing new since the cursor.
    const started = Date.now();
    const next = await tool(agent, "wait", {
      item_id: itemId,
      since: feedback.wait_cursor,
      timeout_seconds: 1,
    });
    expect(next).toMatchObject({ feedback: [], timed_out: true });
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    const levelNext = await tool(agent, "wait", { item_id: itemId, timeout_seconds: 1 });
    expect(levelNext).toMatchObject({ feedback: [], timed_out: true });

    // The reviewer sees the new version and the agent's reply.
    const seen = (await (
      await hub.app.request(`/api/items/${itemId}/comments`, { headers: session(reviewer) })
    ).json()) as Json;
    expect(seen.threads[0].comments.map((c: Json) => [c.number, c.body, c.agent?.id ?? null])).toEqual([
      [1, "The EMEA total should be 14", null],
      [2, "Fixed in version 2", expect.stringMatching(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/)],
    ]);
    const item = (await (
      await hub.app.request(`/api/items/${itemId}`, { headers: session(reviewer) })
    ).json()) as Json;
    expect(item.item.current_version_number).toBe(2);
    await agent.close();
  });
});
