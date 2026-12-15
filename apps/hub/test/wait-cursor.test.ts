// The wait cursor has its own name (M2 review finding 4): the comments list and wait answer
// `wait_cursor`, to pass to wait as `since`, so it is not confused with the list's paging
// (`next_cursor`, passed back as the `cursor` argument). The old response field `cursor`, the
// same value, stays until its removal; the MCP surface names only `wait_cursor`. Over HTTP and
// over a real MCP client, against a real Postgres.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { WaitService } from "../src/waits.js";
import { devAgent, email, type Hub, json, makeHub, session, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

// biome-ignore lint/suspicious/noExplicitAny: JSON read back from the wire
type Json = any;

async function connect(hub: Hub, headers: Record<string, string>): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${hub.config.appOrigin}/mcp`), {
    fetch: async (url, init) => hub.app.request(url instanceof URL ? url.href : url, init),
    requestInit: { headers },
  });
  const client = new Client(
    { name: "wait-cursor", version: "0.0.0" },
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

async function get(hub: Hub, path: string, headers: Record<string, string>) {
  const res = await hub.app.request(path, { headers });
  const body = (await res.json()) as Json;
  expect(res.status, JSON.stringify(body)).toBe(200);
  return body;
}

/** An item an agent published and shared with a reviewer (commenter), and a way for the reviewer to comment. */
async function setup() {
  const hub = makeHub(t.db, {}, { waits: new WaitService({ pollIntervalMs: 20 }) });
  const headers = devAgent(email("owner"), ["read", "publish", "share"]);
  const agent = await connect(hub, headers);
  const reviewer = email("reviewer");
  const published = await tool(agent, "publish_inline", {
    kind: "html",
    title: "Waited on",
    html: "<h1>v1</h1>",
    share: { people: [{ email: reviewer, role: "commenter" }] },
  });
  const itemId = published.item.id as string;
  const say = async (body: string): Promise<string> => {
    const res = await hub.app.request(
      `/api/items/${itemId}/comments`,
      json("POST", { body }, session(reviewer)),
    );
    expect(res.status).toBe(201);
    return ((await res.json()) as Json).thread.id;
  };
  return { hub, headers, agent, itemId, say };
}

const listPath = (id: string) => `/api/cli/items/${id}/comments`;
const waitPath = (id: string, q: Record<string, string>) =>
  `/api/cli/items/${id}/comments/wait?${new URLSearchParams(q).toString()}`;

describe("wait_cursor", () => {
  it("over HTTP: list and wait answer wait_cursor, and a wait from a list's wait_cursor delivers what came after it and nothing before", async () => {
    const { hub, headers, agent, itemId, say } = await setup();
    const before = await say("Seen in the list");
    const listed = await get(hub, listPath(itemId), headers);
    expect(listed.wait_cursor, "the list answers wait_cursor").toEqual(expect.any(String));
    const after = await say("Written after the list");

    // `before` is still pending (level-triggered), but it is not above the list's wait_cursor.
    const woke = await get(
      hub,
      waitPath(itemId, { since: listed.wait_cursor, timeout_seconds: "5" }),
      headers,
    );
    expect(woke.timed_out).toBe(false);
    expect(
      woke.feedback.map((x: Json) => x.id),
      `only ${after}, not ${before}`,
    ).toEqual([after]);
    expect(woke.wait_cursor, "the wait answers wait_cursor").toEqual(expect.any(String));
    expect(woke.wait_cursor).not.toBe(listed.wait_cursor);

    const quiet = await get(
      hub,
      waitPath(itemId, { since: woke.wait_cursor, timeout_seconds: "1" }),
      headers,
    );
    expect(quiet).toMatchObject({ feedback: [], timed_out: true, wait_cursor: woke.wait_cursor });
    await agent.close();
  });

  it("over MCP: comments list and wait answer wait_cursor, and wait accepts a list's wait_cursor as since", async () => {
    const { agent, itemId, say } = await setup();
    const before = await say("Seen in the list");
    const listed = await tool(agent, "comments", { action: "list", item_id: itemId });
    expect(listed.wait_cursor, "comments list answers wait_cursor").toEqual(expect.any(String));
    const after = await say("Written after the list");

    const woke = await tool(agent, "wait", {
      item_id: itemId,
      since: listed.wait_cursor,
      timeout_seconds: 5,
    });
    expect(woke.timed_out).toBe(false);
    expect(
      woke.feedback.map((x: Json) => x.id),
      `only ${after}, not ${before}`,
    ).toEqual([after]);
    expect(woke.wait_cursor, "wait answers wait_cursor").toEqual(expect.any(String));

    const quiet = await tool(agent, "wait", { item_id: itemId, since: woke.wait_cursor, timeout_seconds: 1 });
    expect(quiet).toMatchObject({ feedback: [], timed_out: true, wait_cursor: woke.wait_cursor });
    await agent.close();
  });

  it("list and wait answer wait_cursor and no longer the old field cursor (D21), over HTTP and MCP", async () => {
    const { hub, headers, agent, itemId, say } = await setup();
    await say("One point");
    const answers: [string, Json][] = [
      ["HTTP list", await get(hub, listPath(itemId), headers)],
      ["HTTP wait with feedback", await get(hub, waitPath(itemId, { timeout_seconds: "1" }), headers)],
      ["MCP comments list", await tool(agent, "comments", { action: "list", item_id: itemId })],
      ["MCP wait with feedback", await tool(agent, "wait", { item_id: itemId, timeout_seconds: 1 })],
    ];
    const latest = answers[3]?.[1].wait_cursor as string;
    answers.push(
      [
        "HTTP wait timed out",
        await get(hub, waitPath(itemId, { since: latest, timeout_seconds: "1" }), headers),
      ],
      [
        "MCP wait timed out",
        await tool(agent, "wait", { item_id: itemId, since: latest, timeout_seconds: 1 }),
      ],
    );
    for (const [where, body] of answers) {
      expect(body.wait_cursor, `${where}: wait_cursor`).toEqual(expect.any(String));
      expect(body, `${where}: the old field cursor is gone`).not.toHaveProperty("cursor");
    }
    expect(answers.slice(4).map(([, b]) => b.timed_out)).toEqual([true, true]);
    await agent.close();
  });

  it("tools/list and the server instructions name wait_cursor, and no description tells an agent to pass cursor to wait", async () => {
    const { agent } = await setup();
    const { tools } = await agent.listTools();
    const waitTool = tools.find((x) => x.name === "wait");
    const commentsTool = tools.find((x) => x.name === "comments");
    const props = (x: (typeof tools)[number] | undefined) =>
      Object.entries((x?.inputSchema.properties ?? {}) as Record<string, { description?: string }>);
    const sinceDesc = props(waitTool).find(([k]) => k === "since")?.[1].description ?? "";
    const instructions = agent.getInstructions() ?? "";

    // Where an agent learns how to wait (the instructions, wait and comments with every argument),
    // the only cursors named are wait_cursor and next_cursor.
    const waitTexts: [string, string][] = [
      ["server instructions", instructions],
      ["wait description", waitTool?.description ?? ""],
      ["comments description", commentsTool?.description ?? ""],
      ...[waitTool, commentsTool].flatMap((x) =>
        props(x).map(([k, v]): [string, string] => [`${x?.name}.${k}`, v.description ?? ""]),
      ),
    ];
    for (const [where, text] of waitTexts) {
      const bare = text.replace(/\b(wait|next)_cursor\b/g, "");
      expect(bare, `${where} names no cursor but wait_cursor and next_cursor`).not.toMatch(/cursor/i);
    }
    // Anywhere else, nothing pairs a cursor other than wait_cursor with since or wait.
    for (const x of tools) {
      for (const [where, text] of [
        [x.name, x.description ?? ""],
        ...props(x).map(([k, v]) => [`${x.name}.${k}`, v.description ?? ""]),
      ] as [string, string][]) {
        const bare = text.replace(/\bwait_cursor\b/g, "");
        expect(bare, `${where} does not tell an agent to pass cursor to wait`).not.toMatch(
          /\bcursor\b[^.]*\b(since|wait)\b|\b(since|wait)\b[^.]*\bcursor\b/i,
        );
      }
    }
    // And they name wait_cursor where an agent is told what to pass.
    expect(waitTool?.description).toMatch(/Returns .*`timed_out` and `wait_cursor`/);
    expect(waitTool?.description).toMatch(/wait again, passing `wait_cursor` as `since`/);
    expect(sinceDesc).toMatch(/^The `wait_cursor` a previous wait or comments list returned\./);
    expect(commentsTool?.description).toMatch(/`wait_cursor` to pass to wait as `since`/);
    expect(instructions).toMatch(/wait again, passing the `wait_cursor` it returned as `since`/);
    await agent.close();
  });
});
