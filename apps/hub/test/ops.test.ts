// HTTP behaviour that lives in the shared operations layer (ops.ts) and core: `share` on
// publish, the bulk share route, and the audit of explicit metadata reads.

import { describe, expect, it } from "vitest";
import {
  agentFor,
  devAgent,
  email,
  type Hub,
  json,
  makeHub,
  multipart,
  PDF_BYTES,
  publishHtml,
  session,
  useTestDatabase,
} from "./helpers.js";

const t = useTestDatabase();

async function itemCount(hub: Hub): Promise<number> {
  const [row] = await t.handle.sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM items i JOIN orgs o ON o.id = i.org_id WHERE o.name = ${hub.config.orgName}`;
  return row?.n ?? -1;
}

async function actions(hub: Hub, owner: string, itemId: string) {
  const res = await hub.app.request(`/api/items/${itemId}/audit`, { headers: session(owner) });
  const body = (await res.json()) as {
    events: { action: string; outcome: string; actor_user_id: string; actor_agent_id: string | null }[];
  };
  return body.events.reverse();
}

describe("share on publish (HTTP)", () => {
  it("JSON body: grants people and turns on the organisation link in the same request", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const colleague = email("colleague");
    const res = await hub.app.request(
      "/api/items",
      json(
        "POST",
        {
          kind: "html",
          title: "Shared",
          html: "<p>hi</p>",
          share: { people: [{ email: colleague, role: "editor" }], organisation: "viewer" },
        },
        session(owner),
      ),
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      item: { id: string; link: unknown };
      share: { granted: { email: string; after: string; invited: boolean }[]; link: unknown };
    };
    expect(body.item.link).toEqual({ mode: "organisation", role: "viewer" });
    expect(body.share.granted).toEqual([
      expect.objectContaining({ email: colleague, after: "editor", invited: true }),
    ]);
    expect(body.share.link).toEqual({ mode: "organisation", role: "viewer" });
    const got = await hub.app.request(`/api/items/${body.item.id}`, { headers: session(colleague) });
    expect(((await got.json()) as { item: { role: string } }).item.role).toBe("editor");
    expect((await actions(hub, owner, body.item.id)).map((e) => e.action)).toEqual([
      "item.publish",
      "user.invite",
      "grant.set",
      "item.link_mode",
      "item.get",
    ]);
  });

  it("multipart: `share` is a JSON text field; malformed JSON is 400 and creates nothing", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const file = new Blob([PDF_BYTES]);
    const good = await hub.app.request(
      "/api/items",
      multipart(
        { kind: "pdf", title: "Report", file, share: JSON.stringify({ organisation: "commenter" }) },
        session(owner),
      ),
    );
    expect(good.status).toBe(201);
    expect(((await good.json()) as { item: { link: unknown } }).item.link).toEqual({
      mode: "organisation",
      role: "commenter",
    });
    const bad = await hub.app.request(
      "/api/items",
      multipart({ kind: "pdf", title: "Report", file, share: "{organisation:" }, session(owner)),
    );
    expect(bad.status).toBe(400);
    expect(await itemCount(hub)).toBe(1);
  });

  it("an address outside ALLOWED_EMAIL_DOMAINS, or a malformed share, is 400 before anything is created", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    for (const share of [
      { people: [{ email: "someone@gmail.com", role: "viewer" }] },
      { people: [{ email: email("x"), role: "owner" }] },
      { organization: "viewer" },
      {},
      [],
      "viewer",
    ]) {
      const res = await hub.app.request(
        "/api/items",
        json("POST", { kind: "html", title: "x", html: "<p/>", share }, session(owner)),
      );
      expect(res.status, JSON.stringify(share)).toBe(400);
    }
    expect(await itemCount(hub)).toBe(0);
    const rows = await t.handle.sql`SELECT id FROM users WHERE email = 'someone@gmail.com'`;
    expect(rows).toHaveLength(0);
  });

  it("a token without the share scope gets 403 for publish with share: no item, denial audited", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const { headers: agentHeaders, agent_id } = await agentFor(hub, owner, ["read", "publish"]);
    const res = await hub.app.request(
      "/api/cli/items",
      json(
        "POST",
        {
          kind: "html",
          title: "x",
          html: "<p/>",
          share: { people: [{ email: email("c"), role: "viewer" }] },
        },
        agentHeaders,
      ),
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: { code: "forbidden", message: "token lacks the share scope" },
    });
    expect(await itemCount(hub)).toBe(0);
    const [denial] = await t.handle.sql`
      SELECT reason FROM audit_events WHERE action = 'item.publish' AND actor_agent_id = ${agent_id}`;
    expect(denial?.reason).toBe("missing_scope:share");
    // Without share the same agent publishes a private item.
    const plain = await hub.app.request(
      "/api/cli/items",
      json("POST", { kind: "html", title: "x", html: "<p/>" }, agentHeaders),
    );
    expect(plain.status).toBe(201);
  });

  it("update refuses a share field", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const { item, url } = await publishHtml(hub, session(owner));
    const res = await hub.app.request(
      `/api/items/${item.id}/versions`,
      json("POST", { kind: "html", html: "<p>2</p>", share: { organisation: "viewer" } }, session(owner)),
    );
    expect(res.status).toBe(400);
    const ok = await hub.app.request(
      `/api/items/${item.id}/versions`,
      json("POST", { kind: "html", html: "<p>2</p>" }, session(owner)),
    );
    expect(ok.status).toBe(201);
    expect(((await ok.json()) as { url: string }).url).toBe(url);
  });
});

describe("POST /api/items/:id/share", () => {
  it("applies people, removals and the link together and returns the resulting sharing", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const a = email("a");
    const b = email("b");
    const { item } = await publishHtml(hub, session(owner));
    const res = await hub.app.request(
      `/api/items/${item.id}/share`,
      json(
        "POST",
        {
          people: [
            { email: a, role: "viewer" },
            { email: b, role: "commenter" },
          ],
          organisation: "viewer",
        },
        session(owner),
      ),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      sharing: { link: unknown; grants: { principal: { email: string }; role: string }[] };
    };
    expect(body.sharing.link).toEqual({ mode: "organisation", role: "viewer" });
    expect(body.sharing.grants.map((g) => [g.principal.email, g.role])).toEqual([
      [a, "viewer"],
      [b, "commenter"],
    ]);
    // Removing the owner fails, and the grant in the same request does not stick.
    const failed = await hub.app.request(
      `/api/items/${item.id}/share`,
      json(
        "POST",
        { people: [{ email: email("c"), role: "viewer" }], remove_people: [owner] },
        session(owner),
      ),
    );
    expect(failed.status).toBe(400);
    const after = await hub.app.request(`/api/items/${item.id}/grants`, { headers: session(owner) });
    expect(((await after.json()) as { grants: unknown[] }).grants).toHaveLength(2);
  });

  it("a stranger gets the standard 404; a token without share gets 403", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const { item } = await publishHtml(hub, session(owner));
    const stranger = await hub.app.request(
      `/api/items/${item.id}/share`,
      json("POST", { organisation: "viewer" }, session(email("stranger"))),
    );
    expect(stranger.status).toBe(404);
    expect(await stranger.json()).toEqual({ error: { code: "not_found", message: "not found" } });
    const noScope = await hub.app.request(
      `/api/cli/items/${item.id}/share`,
      json("POST", { organisation: "viewer" }, devAgent(owner, ["read", "publish"])),
    );
    expect(noScope.status).toBe(403);
  });
});

describe("item.get audit", () => {
  it("GET /api/items/:id writes an allowed item.get; content reads and updates do not", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const { headers: agentHeaders, agent_id } = await agentFor(hub, owner, ["read", "publish"]);
    const { item, version } = await publishHtml(hub, agentHeaders);
    await hub.app.request(`/api/cli/items/${item.id}/versions/${version.id}/content`, {
      headers: agentHeaders,
    });
    await hub.app.request(
      `/api/cli/items/${item.id}/versions`,
      json("POST", { kind: "html", html: "<p>2</p>" }, agentHeaders),
    );
    expect((await actions(hub, owner, item.id)).map((e) => e.action)).toEqual([
      "item.publish",
      "item.open",
      "version.create",
    ]);
    expect((await hub.app.request(`/api/cli/items/${item.id}`, { headers: agentHeaders })).status).toBe(200);
    expect((await hub.app.request(`/api/items/${item.id}`, { headers: session(owner) })).status).toBe(200);
    const events = await actions(hub, owner, item.id);
    expect(events.slice(3).map((e) => [e.action, e.outcome, e.actor_agent_id])).toEqual([
      ["item.get", "allowed", agent_id],
      ["item.get", "allowed", null],
    ]);
  });
});
