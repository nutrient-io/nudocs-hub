import { describe, expect, it } from "vitest";
import { devAgent, email, json, makeHub, publishHtml, session, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

const grant = (id: string, principal: unknown, role: string, headers: Record<string, string>) =>
  [`/api/items/${id}/grants`, json("PUT", { principal, role }, headers)] as const;

describe("sharing", () => {
  it("grant by email to a never-signed-in address; their first sign-in then sees the item", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const newcomer = email("newcomer");
    const { item } = await publishHtml(hub, session(owner), "For the newcomer");
    const res = await hub.app.request(
      ...grant(item.id, { type: "user", email: newcomer.toUpperCase() }, "viewer", session(owner)),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ before: null, after: "viewer", invited: true });
    const [row] = await t.handle.sql`SELECT signed_in_at FROM users WHERE email = ${newcomer}`;
    expect(row?.signed_in_at).toBeNull();

    const grants = (await (
      await hub.app.request(`/api/items/${item.id}/grants`, { headers: session(owner) })
    ).json()) as {
      grants: { principal: { email: string; signed_in: boolean }; role: string }[];
    };
    expect(grants.grants).toEqual([
      expect.objectContaining({
        principal: expect.objectContaining({ email: newcomer, signed_in: false }),
        role: "viewer",
      }),
    ]);

    const list = (await (await hub.app.request("/api/items", { headers: session(newcomer) })).json()) as {
      items: { id: string; role: string }[];
    };
    expect(list.items.map((i) => [i.id, i.role])).toEqual([[item.id, "viewer"]]);
    const [after] = await t.handle.sql`SELECT signed_in_at FROM users WHERE email = ${newcomer}`;
    expect(after?.signed_in_at).not.toBeNull();
  });

  it("a grant to an address outside ALLOWED_EMAIL_DOMAINS is rejected and creates no user", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const { item } = await publishHtml(hub, session(owner));
    for (const outside of ["someone@gmail.com", "x@evilnutrient.io", "x@nutrient.io.evil.com"]) {
      const res = await hub.app.request(
        ...grant(item.id, { type: "user", email: outside }, "viewer", session(owner)),
      );
      expect(res.status, outside).toBe(400);
      const rows = await t.handle.sql`SELECT count(*)::int AS n FROM users WHERE email = ${outside}`;
      expect(rows[0]?.n).toBe(0);
    }
  });

  it("only the owner can read grants and audit and change sharing", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const editor = email("editor");
    const { item } = await publishHtml(hub, session(owner));
    await hub.app.request(...grant(item.id, { type: "user", email: editor }, "editor", session(owner)));
    expect((await hub.app.request(`/api/items/${item.id}/grants`, { headers: session(editor) })).status).toBe(
      403,
    );
    expect((await hub.app.request(`/api/items/${item.id}/audit`, { headers: session(editor) })).status).toBe(
      403,
    );
    expect(
      (
        await hub.app.request(
          ...grant(item.id, { type: "user", email: email("friend") }, "viewer", session(editor)),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await hub.app.request(
          `/api/items/${item.id}/link`,
          json("PUT", { mode: "organisation" }, session(editor)),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await hub.app.request(
          `/api/items/${item.id}/grants`,
          json("DELETE", { principal: { type: "user", email: editor } }, session(editor)),
        )
      ).status,
    ).toBe(403);
    // An agent of the owner needs the share scope.
    const noShare = devAgent(owner, ["read", "publish"]);
    expect((await hub.app.request(`/api/cli/items/${item.id}/grants`, { headers: noShare })).status).toBe(
      403,
    );
    const withShare = devAgent(owner, ["read", "share"]);
    expect((await hub.app.request(`/api/cli/items/${item.id}/grants`, { headers: withShare })).status).toBe(
      200,
    );
    expect((await hub.app.request(`/api/items/${item.id}/grants`, { headers: session(owner) })).status).toBe(
      200,
    );
    expect((await hub.app.request(`/api/items/${item.id}/audit`, { headers: session(owner) })).status).toBe(
      200,
    );
  });

  it("the owner cannot be removed or re-granted", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const { item } = await publishHtml(hub, session(owner));
    const rm = await hub.app.request(
      `/api/items/${item.id}/grants`,
      json("DELETE", { principal: { type: "user", email: owner } }, session(owner)),
    );
    expect(rm.status).toBe(400);
    const regrant = await hub.app.request(
      ...grant(item.id, { type: "user", email: owner }, "viewer", session(owner)),
    );
    expect(regrant.status).toBe(400);
    expect(
      (
        (await (await hub.app.request(`/api/items/${item.id}`, { headers: session(owner) })).json()) as {
          item: { role: string };
        }
      ).item.role,
    ).toBe("owner");
  });

  it("org grants, removal and link mode round-trip", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const colleague = email("colleague");
    const { item } = await publishHtml(hub, session(owner));
    expect(
      (await hub.app.request(...grant(item.id, { type: "org" }, "commenter", session(owner)))).status,
    ).toBe(200);
    const list = (await (await hub.app.request("/api/items", { headers: session(colleague) })).json()) as {
      items: { role: string }[];
    };
    expect(list.items.map((i) => i.role)).toEqual(["commenter"]);
    const rm = await hub.app.request(
      `/api/items/${item.id}/grants`,
      json("DELETE", { principal: { type: "org" } }, session(owner)),
    );
    expect(await rm.json()).toEqual({ removed: true });
    expect((await hub.app.request(`/api/items/${item.id}`, { headers: session(colleague) })).status).toBe(
      404,
    );
    const back = await hub.app.request(
      `/api/items/${item.id}/link`,
      json("PUT", { mode: "restricted" }, session(owner)),
    );
    expect(await back.json()).toEqual({ link: { mode: "restricted", role: null } });
    const badRole = await hub.app.request(...grant(item.id, { type: "org" }, "owner", session(owner)));
    expect(badRole.status).toBe(400);
  });
});
