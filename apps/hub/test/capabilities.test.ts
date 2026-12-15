// Declaration and approval at the hub (Milestone 6, step 2; docs/ARCHITECTURE.md "Declaration ",
// "Approval ", "Where a capability is effective ", and the last bullet of "The hub's
// tests"). The tests hand createApp a module of their own where they need a grant, and an empty
// registry where they show what a build that serves nothing reports.
import { type BridgeModule, type Db, deleteItem, MemoryBlobStore } from "@artifact-hub/core";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import {
  devAgent,
  email,
  type Hub,
  json,
  makeHub,
  multipart,
  PDF_BYTES,
  session,
  useTestDatabase,
} from "./helpers.js";

const t = useTestDatabase();

// biome-ignore lint/suspicious/noExplicitAny: answers are JSON read back from the wire
type Json = any;

/** A module of the test's own: the capability `state` with one method that never runs here. */
const STATE_MODULE: BridgeModule = {
  capability: "state",
  methods: [{ name: "state.get", writes: false, parse: (p) => p, run: async () => ({ result: null }) }],
};
const withState = (env: Record<string, string> = {}) => makeHub(t.db, env, { bridgeModules: [STATE_MODULE] });

const blob = (s: string | Uint8Array) =>
  new Blob([(typeof s === "string" ? new TextEncoder().encode(s) : s) as Uint8Array<ArrayBuffer>]);
const page = (s: string) => `<!doctype html><p>${s}</p>`;

async function connect(hub: Hub, headers: Record<string, string>): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${hub.config.appOrigin}/mcp`), {
    fetch: async (url, init) => hub.app.request(url instanceof URL ? url.href : url, init),
    requestInit: { headers },
  });
  const client = new Client(
    { name: "caps-test", version: "0.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(transport);
  return client;
}
async function tool(client: Client, name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as { type: string; text: string }[];
  return { isError: res.isError === true, body: JSON.parse(content[0]?.text ?? "null") as Json };
}

async function getItem(hub: Hub, itemId: string, headers: Record<string, string>) {
  const prefix = "X-Dev-Agent" in headers ? "/api/cli" : "/api";
  const res = await hub.app.request(`${prefix}/items/${itemId}`, { headers });
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as Json).item;
}
async function declaredOf(hub: Hub, itemId: string, who: string): Promise<string[]> {
  const item = await getItem(hub, itemId, session(who));
  expect(item, "get reports capabilities on an html item").toHaveProperty("capabilities");
  return item.capabilities.declared;
}

const setCaps = (hub: Hub, itemId: string, body: unknown, headers: Record<string, string>) => {
  const prefix = "X-Dev-Agent" in headers ? "/api/cli" : "/api";
  return hub.app.request(`${prefix}/items/${itemId}/capabilities`, json("PUT", body, headers));
};

async function audit(itemId: string, action: string) {
  return t.handle.sql<{ outcome: string; reason: string | null; detail: Json }[]>`
    SELECT outcome, reason, detail FROM audit_events WHERE item_id = ${itemId} AND action = ${action}
    ORDER BY at, id`;
}
/** The item's item.get rows, allowed and denied. */
async function itemGets(itemId: string) {
  const [row] = await t.handle.sql<{ allowed: number; denied: number }[]>`
    SELECT count(*) FILTER (WHERE outcome = 'allowed')::int AS allowed,
           count(*) FILTER (WHERE outcome = 'denied')::int AS denied
    FROM audit_events WHERE item_id = ${itemId} AND action = 'item.get'`;
  return { allowed: row?.allowed ?? 0, denied: row?.denied ?? 0 };
}

async function grants(itemId: string) {
  return (
    await t.handle.sql<{ capability: string }[]>`
      SELECT capability FROM capability_grants WHERE item_id = ${itemId} ORDER BY capability`
  ).map((r) => r.capability);
}

/** The six ways in: three publish forms and three update forms, each with or without a list. */
interface Paths {
  publish(kind: "json" | "multipart" | "mcp", caps: unknown): Promise<{ status: number; body: Json }>;
  update(
    kind: "json" | "multipart" | "mcp",
    itemId: string,
    caps: unknown,
  ): Promise<{ status: number; body: Json }>;
}
async function paths(hub: Hub, owner: string): Promise<Paths> {
  const client = await connect(hub, devAgent(owner, ["read", "publish"]));
  const leftOut = (caps: unknown) => caps === LEFT_OUT;
  const answer = async (res: Response) => ({ status: res.status, body: (await res.json()) as Json });
  // An MCP tool has no status: 400 or 200 stands for isError, which is kept as well, and a
  // test that cares about the error says which code it expects.
  const mcpAnswer = (r: { isError: boolean; body: Json }) => ({
    status: r.isError ? 400 : 200,
    body: r.body,
    isError: r.isError,
  });
  return {
    async publish(kind, caps) {
      const title = `Paths ${kind}`;
      if (kind === "json") {
        const body = {
          kind: "html",
          title,
          html: page(title),
          ...(leftOut(caps) ? {} : { capabilities: caps }),
        };
        return answer(await hub.app.request("/api/items", json("POST", body, session(owner))));
      }
      if (kind === "multipart") {
        const fields: Record<string, string | Blob> = { kind: "html", title, file: blob(page(title)) };
        if (!leftOut(caps)) fields.capabilities = JSON.stringify(caps);
        return answer(await hub.app.request("/api/items", multipart(fields, session(owner))));
      }
      return mcpAnswer(
        await tool(client, "publish_inline", {
          kind: "html",
          title,
          html: page(title),
          ...(leftOut(caps) ? {} : { capabilities: caps }),
        }),
      );
    },
    async update(kind, itemId, caps) {
      const text = page(`update ${kind} ${Math.random()}`);
      if (kind === "json") {
        const body = { kind: "html", html: text, ...(leftOut(caps) ? {} : { capabilities: caps }) };
        return answer(
          await hub.app.request(`/api/items/${itemId}/versions`, json("POST", body, session(owner))),
        );
      }
      if (kind === "multipart") {
        const fields: Record<string, string | Blob> = { file: blob(text) };
        if (!leftOut(caps)) fields.capabilities = JSON.stringify(caps);
        return answer(
          await hub.app.request(`/api/items/${itemId}/versions`, multipart(fields, session(owner))),
        );
      }
      return mcpAnswer(
        await tool(client, "update", {
          item_id: itemId,
          html: text,
          ...(leftOut(caps) ? {} : { capabilities: caps }),
        }),
      );
    },
  };
}
const LEFT_OUT = Symbol("left out");
const FORMS = ["json", "multipart", "mcp"] as const;

describe("declaration: every path", () => {
  it("one list is normalised alike on every path", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const p = await paths(hub, owner);
    const messy = ["viewer", "state", "viewer", "connector:slack"];
    const want = ["connector:slack", "state", "viewer"];
    for (const form of FORMS) {
      const pub = await p.publish(form, messy);
      expect(pub.status, `${form}: ${JSON.stringify(pub.body)}`).toBeLessThan(300);
      expect(await declaredOf(hub, pub.body.item.id, owner), `publish ${form}`).toEqual(want);
      const base = await p.publish(form, LEFT_OUT);
      const upd = await p.update(form, base.body.item.id, messy);
      expect(upd.status, `${form}: ${JSON.stringify(upd.body)}`).toBeLessThan(300);
      expect(await declaredOf(hub, base.body.item.id, owner), `update ${form}`).toEqual(want);
    }
  });

  it("left out and [] each have one meaning on every path: nothing on a publish; keep and clear on an update", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const p = await paths(hub, owner);
    for (const form of FORMS) {
      for (const caps of [LEFT_OUT, []]) {
        const pub = await p.publish(form, caps);
        expect(pub.status, form).toBeLessThan(300);
        expect(await declaredOf(hub, pub.body.item.id, owner), `publish ${form} ${String(caps)}`).toEqual([]);
      }
      const item = (await p.publish(form, ["state"])).body.item.id as string;
      expect((await p.update(form, item, LEFT_OUT)).status, form).toBeLessThan(300);
      expect(await declaredOf(hub, item, owner), `update ${form} left out keeps`).toEqual(["state"]);
      expect((await p.update(form, item, [])).status, form).toBeLessThan(300);
      expect(await declaredOf(hub, item, owner), `update ${form} [] clears`).toEqual([]);
      expect((await p.update(form, item, LEFT_OUT)).status, form).toBeLessThan(300);
      expect(await declaredOf(hub, item, owner), `update ${form} left out after the clear`).toEqual([]);
    }
  });

  it("null stays refused on every path; the multipart field must be the JSON text of an array, once", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const p = await paths(hub, owner);
    const item = (await p.publish("json", ["state"])).body.item.id as string;
    for (const form of FORMS) {
      const pub = await p.publish(form, null);
      const upd = await p.update(form, item, null);
      for (const [what, r] of [
        [`publish ${form} null`, pub],
        [`update ${form} null`, upd],
      ] as const) {
        expect(r.status, what).toBe(400);
        // The code itself: an MCP tool error has no status, so an `internal` would pass the above.
        expect(r.body?.error?.code, what).toBe("invalid");
        if (form === "mcp") expect((r as { isError?: boolean }).isError, what).toBe(true);
      }
    }
    const multi = async (fields: Record<string, string | Blob>, extra?: [string, string]) => {
      const form = new FormData();
      for (const [k, v] of Object.entries(fields)) form.append(k, v);
      if (extra) form.append(extra[0], extra[1]);
      return hub.app.request("/api/items", { method: "POST", headers: session(owner), body: form });
    };
    const base = { kind: "html", title: "Multipart", file: blob(page("m")) };
    for (const text of ["state", '"state"', '{"declared":["state"]}', "[1]", '["network"]', "", "[state]"]) {
      const res = await multi({ ...base, capabilities: text });
      expect(res.status, JSON.stringify(text)).toBe(400);
    }
    const twice = await multi({ ...base, capabilities: '["state"]' }, ["capabilities", '["viewer"]']);
    expect(twice.status, "the field twice").toBe(400);
    const pdf = await multi({ kind: "pdf", title: "Pdf", file: blob(PDF_BYTES), capabilities: '["state"]' });
    expect(pdf.status, "a list on an item that is not html").toBe(400);
    const pdfEmpty = await multi({ kind: "pdf", title: "Pdf", file: blob(PDF_BYTES), capabilities: "[]" });
    expect(pdfEmpty.status).toBe(201);
    // Nothing above was created but the two good publishes.
    expect(await declaredOf(hub, item, owner)).toEqual(["state"]);
  });

  it("a restore declares what the restored version declared", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const p = await paths(hub, owner);
    const pub = (await p.publish("json", ["state"])).body;
    await p.update("json", pub.item.id, []);
    const res = await hub.app.request(
      `/api/items/${pub.item.id}/restore`,
      json("POST", { version_id: pub.version.id }, session(owner)),
    );
    expect(res.status).toBeLessThan(300);
    expect(await declaredOf(hub, pub.item.id, owner)).toEqual(["state"]);
  });
});

describe("get: the capabilities object", () => {
  it("on html items only, never on a list: declared, approved, effective, status, can_approve, version_id", async () => {
    const hub = makeHub(t.db, {}, { bridgeModules: [] });
    const owner = email("owner");
    const editor = email("editor");
    const p = await paths(hub, owner);
    const pub = (await p.publish("json", ["viewer", "state"])).body;
    const id = pub.item.id as string;
    await hub.app.request(
      `/api/items/${id}/share`,
      json("POST", { people: [{ email: editor, role: "editor" }] }, session(owner)),
    );
    const mine = await getItem(hub, id, session(owner));
    expect(mine.capabilities).toEqual({
      version_id: pub.version.id,
      declared: ["state", "viewer"],
      approved: [],
      effective: [],
      // The hub's registry is empty in this build: nothing is served, so nothing can be effective.
      status: { state: "not_effective", viewer: "not_effective" },
      can_approve: true,
    });
    const theirs = await getItem(hub, id, session(editor));
    expect(theirs.capabilities).toEqual({ ...mine.capabilities, can_approve: false });
    // The owner's own agent is not the owner in person.
    const agent = devAgent(owner, ["read"]);
    const viaAgent = await getItem(hub, id, agent);
    expect(viaAgent.capabilities).toEqual({ ...mine.capabilities, can_approve: false });
    // The MCP get tool (ops.getDetails) reports the same object.
    const mcp = await tool(await connect(hub, agent), "get", { item_id: id });
    expect(mcp.isError).toBe(false);
    expect(mcp.body.item.capabilities).toEqual({ ...mine.capabilities, can_approve: false });
    // Not on a list, not on other kinds.
    const list = (await (await hub.app.request("/api/items", { headers: session(owner) })).json()) as Json;
    for (const it of list.items) expect(it, it.id).not.toHaveProperty("capabilities");
    const pdf = (await (
      await hub.app.request(
        "/api/items",
        multipart({ kind: "pdf", title: "P", file: blob(PDF_BYTES) }, session(owner)),
      )
    ).json()) as Json;
    expect(await getItem(hub, pdf.item.id, session(owner))).not.toHaveProperty("capabilities");
  });

  it("a failed read of storage fails the get, over HTTP and MCP, and writes no allowed item.get row", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const id = (await (await (await paths(hub, owner)).publish("json", ["state"])).body.item.id) as string;
    const agent = devAgent(owner, ["read"]);
    const client = await connect(hub, agent);
    hub.blobs.get = async () => {
      throw new Error("store down");
    };
    const before = await itemGets(id);
    const res = await hub.app.request(`/api/items/${id}`, { headers: session(owner) });
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("capabilities");
    const mcp = await tool(client, "get", { item_id: id });
    expect(mcp.isError).toBe(true);
    expect(mcp.body.error.code).toBe("internal");
    expect(await itemGets(id), "no allowed item.get row for a get that answered nothing").toEqual(before);
  });

  it("a get writes exactly one item.get row: allowed for html and pdf, denied (once) for no access", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const stranger = email("stranger");
    const id = (await (await paths(hub, owner)).publish("json", ["state"])).body.item.id as string;
    const pdf = (await (
      await hub.app.request(
        "/api/items",
        multipart({ kind: "pdf", title: "P", file: blob(PDF_BYTES) }, session(owner)),
      )
    ).json()) as Json;
    await hub.app.request("/api/me", { headers: session(stranger) });
    for (const item of [id, pdf.item.id as string]) {
      const before = await itemGets(item);
      expect((await hub.app.request(`/api/items/${item}`, { headers: session(owner) })).status).toBe(200);
      const after = await itemGets(item);
      expect(after.allowed - before.allowed, item).toBe(1);
      expect(after.denied - before.denied, item).toBe(0);
    }
    const before = await itemGets(id);
    expect((await hub.app.request(`/api/items/${id}`, { headers: session(stranger) })).status).toBe(404);
    const after = await itemGets(id);
    expect([after.allowed - before.allowed, after.denied - before.denied], "one denied row, not two").toEqual(
      [0, 1],
    );
  });

  it("an item deleted between the access check and the declared read is the standard 404, never a made-up empty set", async () => {
    // The barrier: the hub's database, wrapped so that right after the get's first (unaudited)
    // read of the item returns, the item is deleted, before the declared set is read.
    const owner = email("owner");
    let armed = false;
    const wrapped = new Proxy(t.db, {
      get(target, prop) {
        if (prop === "transaction") {
          return async (...args: Parameters<Db["transaction"]>) => {
            const out = await target.transaction(...args);
            const view = out as { kind?: unknown; currentVersionId?: unknown; id?: unknown } | null;
            if (
              armed &&
              view &&
              typeof view === "object" &&
              view.kind === "html" &&
              "currentVersionId" in view
            ) {
              armed = false;
              const [u] = await t.handle.sql<{ id: string }[]>`SELECT id FROM users WHERE email = ${owner}`;
              await deleteItem(
                { db: t.db, blobs: new MemoryBlobStore() },
                { kind: "user", userId: u?.id ?? "" },
                view.id as string,
              );
            }
            return out;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Db;
    const hub = makeHub(t.db, {}, { db: wrapped });
    const id = (await (await paths(hub, owner)).publish("json", ["state"])).body.item.id as string;
    armed = true;
    const res = await hub.app.request(`/api/items/${id}`, { headers: session(owner) });
    expect(armed, "the deletion ran at the barrier").toBe(false);
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(404);
    expect(await res.json()).toEqual({ error: { code: "not_found", message: "not found" } });
    const rows = await itemGets(id);
    expect(rows.allowed, "no allowed item.get row").toBe(0);
    expect(rows.denied, "one denied item.get row, for the deleted item").toBe(1);
  });

  it("a declared read that finds no live version while the item stays live is the standard 404, with no allowed row", async () => {
    // Only the declaration lookup is made to find nothing: the hub's database, wrapped so that
    // the one select of declaredCapabilities (its fields are exactly `sha256` and `size`)
    // answers no row. The item itself stays live, so only get's own handling of `null` can
    // keep it from answering a made-up empty declaration.
    const owner = email("owner");
    let armed = false;
    let hits = 0;
    const noRow = () => {
      const chain: Record<string, unknown> = {};
      for (const m of ["from", "innerJoin", "leftJoin", "where"]) chain[m] = () => chain;
      // biome-ignore lint/suspicious/noThenProperty: a stand-in for drizzle's query builder, which awaits as a thenable
      chain.then = (resolve: (v: unknown[]) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve([]).then(resolve, reject);
      return chain;
    };
    const wrapped = new Proxy(t.db, {
      get(target, prop) {
        if (prop === "select") {
          return (fields?: Record<string, unknown>) => {
            const keys = fields ? Object.keys(fields).sort().join(",") : "";
            if (armed && keys === "sha256,size") {
              hits++;
              return noRow();
            }
            return target.select(fields as never);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Db;
    const hub = makeHub(t.db, {}, { db: wrapped });
    const id = (await (await paths(hub, owner)).publish("json", ["state"])).body.item.id as string;
    armed = true;
    const res = await hub.app.request(`/api/items/${id}`, { headers: session(owner) });
    armed = false;
    expect(hits, "the declaration lookup was the one made to find nothing").toBe(1);
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(404);
    expect(await res.json()).toEqual({ error: { code: "not_found", message: "not found" } });
    expect((await itemGets(id)).allowed, "no allowed item.get row").toBe(0);
    // The item is live: a get without the wrapper answers it.
    expect((await getItem(hub, id, session(owner))).capabilities.declared).toEqual(["state"]);
  });

  it("uses a single database transaction on GET /api/items/:id for PDF and plain HTML items while keeping 2-phase reads for capability-declaring HTML", async () => {
    const owner = email("single-read-owner");
    let txCount = 0;
    const wrapped = new Proxy(t.db, {
      get(target, prop) {
        if (prop === "transaction") {
          return async (...args: Parameters<Db["transaction"]>) => {
            txCount++;
            return target.transaction(...args);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Db;
    const hub = makeHub(t.db, {}, { db: wrapped });

    const plainHtmlId = (await (await paths(hub, owner)).publish("json", undefined)).body.item.id as string;
    const capHtmlId = (await (await paths(hub, owner)).publish("json", ["state"])).body.item.id as string;
    const pdfRes = await hub.app.request(
      "/api/items",
      multipart({ kind: "pdf", title: "Single read PDF", file: blob(PDF_BYTES) }, session(owner)),
    );
    const pdfId = ((await pdfRes.json()) as Json).item.id as string;

    // Plain HTML: 1 transaction, 1 allowed item.get row, capabilities object present.
    txCount = 0;
    const beforeHtml = await itemGets(plainHtmlId);
    const plainRes = await hub.app.request(`/api/items/${plainHtmlId}`, { headers: session(owner) });
    expect(plainRes.status).toBe(200);
    const plainBody = (await plainRes.json()) as Json;
    expect(txCount, "plain HTML get runs in a single transaction").toBe(1);
    expect(plainBody.item.capabilities).toMatchObject({
      declared: [],
      approved: [],
      status: {},
      effective: [],
      can_approve: true,
    });
    expect((await itemGets(plainHtmlId)).allowed - beforeHtml.allowed).toBe(1);

    // PDF: 1 transaction, 1 allowed item.get row.
    txCount = 0;
    const beforePdf = await itemGets(pdfId);
    const getPdf = await hub.app.request(`/api/items/${pdfId}`, { headers: session(owner) });
    expect(getPdf.status).toBe(200);
    expect(txCount, "PDF get runs in a single transaction").toBe(1);
    expect((await itemGets(pdfId)).allowed - beforePdf.allowed).toBe(1);

    // Capability-declaring HTML: still uses 2 transactions (C36 out-of-transaction storage read),
    // and checks blob presence in the initial item query without adding an extra round-trip.
    txCount = 0;
    const capRes = await hub.app.request(`/api/items/${capHtmlId}`, { headers: session(owner) });
    expect(capRes.status).toBe(200);
    expect(((await capRes.json()) as Json).item.capabilities.declared).toEqual(["state"]);
    expect(txCount, "capability-declaring HTML keeps 2-phase C36 read").toBe(2);

    // Deleted plain HTML item returns 404 with one denied item.get and zero allowed rows.
    const [u] = await t.handle.sql<{ id: string }[]>`SELECT id FROM users WHERE email = ${owner}`;
    await deleteItem(
      { db: t.db, blobs: new MemoryBlobStore() },
      { kind: "user", userId: u?.id ?? "" },
      plainHtmlId,
    );
    const beforeDeleted = await itemGets(plainHtmlId);
    const delRes = await hub.app.request(`/api/items/${plainHtmlId}`, { headers: session(owner) });
    expect(delRes.status).toBe(404);
    expect(await delRes.json()).toEqual({ error: { code: "not_found", message: "not found" } });
    const afterDeleted = await itemGets(plainHtmlId);
    expect(afterDeleted.allowed - beforeDeleted.allowed, "no allowed item.get row").toBe(0);
    expect(afterDeleted.denied - beforeDeleted.denied, "one denied item.get row").toBe(1);
  });
});

describe("approval: PUT /api/items/:id/capabilities", () => {
  it("with an empty registry a declared state is not_effective, and an approval of it is 400 with no grant", async () => {
    const hub = makeHub(t.db, {}, { bridgeModules: [] });
    const owner = email("owner");
    const id = (await (await paths(hub, owner)).publish("json", ["state"])).body.item.id as string;
    const res = await setCaps(hub, id, { approve: ["state"] }, session(owner));
    expect(res.status).toBe(400);
    expect(((await res.json()) as Json).error.code).toBe("invalid");
    expect(await grants(id)).toEqual([]);
    expect((await getItem(hub, id, session(owner))).capabilities.status).toEqual({ state: "not_effective" });
  });

  it("an agent token is refused before its body is read or judged: 403 and one denied row each, also for a malformed body", async () => {
    const hub = withState();
    const owner = email("owner");
    const id = (await (await paths(hub, owner)).publish("json", ["state"])).body.item.id as string;
    const agent = devAgent(owner, ["read", "publish", "share"]);
    const raw = (body: string, headers: Record<string, string>) => {
      const prefix = "X-Dev-Agent" in headers ? "/api/cli" : "/api";
      return hub.app.request(`${prefix}/items/${id}/capabilities`, {
        method: "PUT",
        headers: { ...headers, "Content-Type": "application/json" },
        body,
      });
    };
    const bodies: [string, string][] = [
      ["a wrong-typed approve", JSON.stringify({ approve: "state" })],
      ["bytes that are not JSON", "{not json"],
      ["a body over the size limit", JSON.stringify({ approve: ["state"], pad: "x".repeat(70 * 1024) })],
    ];
    for (const [what, body] of bodies) {
      const before = (await audit(id, "item.capabilities")).length;
      const res = await raw(body, agent);
      expect(res.status, what).toBe(403);
      expect(((await res.json()) as Json).error.code, what).toBe("forbidden");
      const rows = (await audit(id, "item.capabilities")).slice(before);
      expect(
        rows.map((r) => [r.outcome, r.reason]),
        what,
      ).toEqual([["denied", "owner_in_person_only"]]);
    }
    // A person's malformed body is still the 400 it was.
    for (const [what, body] of bodies.slice(0, 2)) {
      expect((await raw(body, session(owner))).status, `${what}, from the owner`).toBe(400);
    }
    expect((await raw(bodies[2]?.[1] ?? "", session(owner))).status, "too large, from the owner").toBe(413);
    expect(await grants(id)).toEqual([]);
  });

  it("an agent token is refused without a byte of its body read: 403, one denied row, the stream never pulled", async () => {
    const hub = withState();
    const owner = email("owner");
    const id = (await (await paths(hub, owner)).publish("json", ["state"])).body.item.id as string;
    const agent = devAgent(owner, ["read", "publish", "share"]);
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls++;
          controller.enqueue(new TextEncoder().encode('{"approve":["state"]}'));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const before = (await audit(id, "item.capabilities")).length;
    const res = await hub.app.request(
      new Request(`${hub.config.appOrigin}/api/cli/items/${id}/capabilities`, {
        method: "PUT",
        headers: { ...agent, "Content-Type": "application/json" },
        body,
        duplex: "half",
      } as RequestInit),
    );
    expect(res.status).toBe(403);
    expect((await audit(id, "item.capabilities")).slice(before).map((r) => [r.outcome, r.reason])).toEqual([
      ["denied", "owner_in_person_only"],
    ]);
    expect(pulls, "the agent's body was read").toBe(0);
  });

  it("for a person, access and ownership are judged before the names: a stranger 404, an editor 403, the owner 400", async () => {
    const hub = withState();
    const owner = email("owner");
    const editor = email("editor");
    const stranger = email("stranger");
    const id = (await (await paths(hub, owner)).publish("json", ["state"])).body.item.id as string;
    await hub.app.request(
      `/api/items/${id}/share`,
      json("POST", { people: [{ email: editor, role: "editor" }] }, session(owner)),
    );
    await hub.app.request("/api/me", { headers: session(stranger) });
    // Each passes the route's shape check (two optional lists of strings) and is invalid in core.
    const bodies = [{ approve: ["network"] }, { approve: ["state"], revoke: ["state"] }, {}];
    for (const body of bodies) {
      const what = JSON.stringify(body);
      const rows = async () => (await audit(id, "item.capabilities")).map((r) => [r.outcome, r.reason]);
      let before = (await rows()).length;
      const byStranger = await setCaps(hub, id, body, session(stranger));
      expect(byStranger.status, `stranger ${what}`).toBe(404);
      expect(await byStranger.json()).toEqual({ error: { code: "not_found", message: "not found" } });
      expect((await rows()).slice(before), `stranger ${what}`).toEqual([["denied", "no_access"]]);
      before = (await rows()).length;
      const byEditor = await setCaps(hub, id, body, session(editor));
      expect(byEditor.status, `editor ${what}`).toBe(403);
      expect((await rows()).slice(before), `editor ${what}`).toEqual([["denied", "not_owner"]]);
      before = (await rows()).length;
      const byOwner = await setCaps(hub, id, body, session(owner));
      expect(byOwner.status, `owner ${what}`).toBe(400);
      expect((await rows()).slice(before), `owner ${what}: no row`).toEqual([]);
    }
    expect(await grants(id)).toEqual([]);
  });

  it("a module without methods is refused when the app is built: it would serve a capability it cannot run", () => {
    expect(() => makeHub(t.db, {}, { bridgeModules: [{ capability: "state", methods: [] }] })).toThrow(
      /no methods/,
    );
  });

  it("the three refusals each write a denied row: an agent token, no access, not the owner", async () => {
    const hub = withState();
    const owner = email("owner");
    const editor = email("editor");
    const stranger = email("stranger");
    const id = (await (await paths(hub, owner)).publish("json", ["state"])).body.item.id as string;
    await hub.app.request(
      `/api/items/${id}/share`,
      json("POST", { people: [{ email: editor, role: "editor" }] }, session(owner)),
    );
    await hub.app.request("/api/me", { headers: session(stranger) });
    const agent = devAgent(owner, ["read", "publish", "share"]);
    const byAgent = await setCaps(hub, id, { approve: ["state"] }, agent);
    expect(byAgent.status).toBe(403);
    const byStranger = await setCaps(hub, id, { approve: ["state"] }, session(stranger));
    expect(byStranger.status).toBe(404);
    expect(await byStranger.json()).toEqual({ error: { code: "not_found", message: "not found" } });
    const byEditor = await setCaps(hub, id, { approve: ["state"] }, session(editor));
    expect(byEditor.status).toBe(403);
    expect((await audit(id, "item.capabilities")).map((r) => [r.outcome, r.reason])).toEqual([
      ["denied", "owner_in_person_only"],
      ["denied", "no_access"],
      ["denied", "not_owner"],
    ]);
    expect(await grants(id)).toEqual([]);
  });

  it("the answer holds changes and approved; a revocation is 200 while the blob store fails every read", async () => {
    const hub = withState();
    const owner = email("owner");
    const id = (await (await paths(hub, owner)).publish("json", ["state"])).body.item.id as string;
    const approved = await setCaps(hub, id, { approve: ["state"], revoke: [] }, session(owner));
    expect(approved.status).toBe(200);
    expect(await approved.json()).toEqual({
      item_id: id,
      changes: { approved: ["state"], revoked: [] },
      approved: ["state"],
    });
    hub.blobs.get = async () => {
      throw new Error("store down");
    };
    const revoked = await setCaps(hub, id, { revoke: ["state"] }, session(owner));
    expect(revoked.status, "the route read storage after the write").toBe(200);
    expect(await revoked.json()).toEqual({
      item_id: id,
      changes: { approved: [], revoked: ["state"] },
      approved: [],
    });
    expect(await grants(id)).toEqual([]);
  });

  it("an approval sent twice changes nothing the second time; sent again after a revocation it approves again", async () => {
    const hub = withState();
    const owner = email("owner");
    const id = (await (await paths(hub, owner)).publish("json", ["state"])).body.item.id as string;
    const send = async (body: unknown) =>
      (await (await setCaps(hub, id, body, session(owner))).json()) as Json;
    expect((await send({ approve: ["state"] })).changes).toEqual({ approved: ["state"], revoked: [] });
    expect(await send({ approve: ["state"] })).toEqual({
      item_id: id,
      changes: { approved: [], revoked: [] },
      approved: ["state"],
    });
    expect((await send({ revoke: ["state"] })).changes).toEqual({ approved: [], revoked: ["state"] });
    expect(await send({ revoke: ["state"] })).toEqual({
      item_id: id,
      changes: { approved: [], revoked: [] },
      approved: [],
    });
    expect(await send({ approve: ["state"] })).toEqual({
      item_id: id,
      changes: { approved: ["state"], revoked: [] },
      approved: ["state"],
    });
    expect((await audit(id, "item.capabilities")).map((r) => r.detail)).toEqual([
      { approved: ["state"], revoked: [], after: ["state"] },
      { approved: [], revoked: [], after: ["state"] },
      { approved: [], revoked: ["state"], after: [] },
      { approved: [], revoked: [], after: [] },
      { approved: ["state"], revoked: [], after: ["state"] },
    ]);
    const item = await getItem(hub, id, session(owner));
    expect(item.capabilities).toMatchObject({
      approved: ["state"],
      effective: ["state"],
      status: { state: "effective" },
    });
  });

  it("a grant made through a hub with the module, read through a second hub on the same database without it", async () => {
    const orgName = `org-shared-${Math.random().toString(16).slice(2, 10)}`;
    const served = withState({ ORG_NAME: orgName });
    // Same organisation, same database and the same blob store; only the registry differs.
    const plain = makeHub(t.db, { ORG_NAME: orgName }, { blobs: served.blobs, bridgeModules: [] });
    const owner = email("owner");
    const id = (await (await paths(served, owner)).publish("json", ["state"])).body.item.id as string;
    expect((await setCaps(served, id, { approve: ["state"] }, session(owner))).status).toBe(200);
    const there = await getItem(plain, id, session(owner));
    expect(there.capabilities).toMatchObject({
      approved: ["state"],
      effective: [],
      status: { state: "not_effective" },
    });
    const revoked = await setCaps(plain, id, { revoke: ["state"] }, session(owner));
    expect(revoked.status).toBe(200);
    expect(await grants(id)).toEqual([]);
  });

  it("an approval of a name that is not declared, or not available for the item, is 400 and writes no grant", async () => {
    const hub = withState();
    const owner = email("owner");
    const p = await paths(hub, owner);
    const id = (await p.publish("json", ["viewer"])).body.item.id as string;
    for (const name of ["state", "viewer", "files"]) {
      const res = await setCaps(hub, id, { approve: [name] }, session(owner));
      expect(res.status, name).toBe(400);
      expect(JSON.stringify(await res.json()), name).toContain(name);
    }
    // state declared, on a confidential item whose owner turned scripts on: not available.
    const conf = await hub.app.request(
      "/api/items",
      json(
        "POST",
        { kind: "html", title: "Conf", html: page("c"), data_class: "confidential", capabilities: ["state"] },
        session(owner),
      ),
    );
    const confId = ((await conf.json()) as Json).item.id as string;
    expect(
      (
        await hub.app.request(
          `/api/items/${confId}/render-mode`,
          json("PUT", { interactive: true }, session(owner)),
        )
      ).status,
    ).toBe(200);
    expect((await setCaps(hub, confId, { approve: ["state"] }, session(owner))).status).toBe(400);
    expect(await grants(id)).toEqual([]);
    expect(await grants(confId)).toEqual([]);
  });

  it("a grant outlives a version without the name, is listed in approved, and is effective again when a later version declares it", async () => {
    const hub = withState();
    const owner = email("owner");
    const p = await paths(hub, owner);
    const id = (await p.publish("json", ["state"])).body.item.id as string;
    expect((await setCaps(hub, id, { approve: ["state"] }, session(owner))).status).toBe(200);
    await p.update("json", id, []);
    expect((await getItem(hub, id, session(owner))).capabilities).toMatchObject({
      declared: [],
      approved: ["state"],
      effective: [],
      status: {},
    });
    await p.update("json", id, ["state"]);
    expect((await getItem(hub, id, session(owner))).capabilities).toMatchObject({
      declared: ["state"],
      approved: ["state"],
      effective: ["state"],
      status: { state: "effective" },
    });
  });

  it("the body: two optional lists of names, at least one name, none in both, nothing else", async () => {
    const hub = withState();
    const owner = email("owner");
    const id = (await (await paths(hub, owner)).publish("json", ["state"])).body.item.id as string;
    for (const body of [
      {},
      { approve: [] },
      { approve: ["state"], revoke: ["state"] },
      { approve: "state" },
      { approve: ["state"], extra: 1 },
      { approve: null },
    ]) {
      const res = await setCaps(hub, id, body, session(owner));
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(await grants(id)).toEqual([]);
  });
});
