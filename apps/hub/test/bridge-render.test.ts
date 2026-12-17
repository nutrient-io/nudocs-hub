// The render a bridge call names (Milestone 6, step 5; docs/ARCHITECTURE.md "The render a call names",
// H18, and the render rows of "Seams between the steps"): the render answer gains `render_id`
// and `capabilities`, the allowed item.open row gains `declared` and `capabilities`, and the
// prepared page is given the effective list and the item's content origin, the same for every
// person who can open the item. The endpoint itself is apps/hub/test/bridge.test.ts.
import type { BridgeModule } from "@artifact-hub/core";
import { contentOriginFor, prepareArtifactHtml } from "@artifact-hub/sandbox";
import { describe, expect, it, vi } from "vitest";
import * as renderer from "../src/render-html.js";
import { email, type Hub, json, makeHub, session, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

// biome-ignore lint/suspicious/noExplicitAny: answers are JSON read back from the wire
type Json = any;

/** A module of the test's own: `state`, with one method that is never called here. */
const STATE: BridgeModule = {
  capability: "state",
  methods: [{ name: "state.get", writes: false, parse: (p) => p, run: async () => ({ result: null }) }],
};

const PAGE = "<h1>Poll</h1><script>document.title = 'x'</script>";

async function publish(hub: Hub, owner: string, capabilities: string[], dataClass = "working") {
  const res = await hub.app.request(
    "/api/items",
    json(
      "POST",
      { kind: "html", title: "Poll", html: PAGE, data_class: dataClass, capabilities },
      session(owner),
    ),
  );
  expect(res.status, await res.clone().text()).toBe(201);
  return (await res.json()) as { item: { id: string }; version: { id: string } };
}

async function render(hub: Hub, itemId: string, headers: Record<string, string>, versionId = "current") {
  const res = await hub.app.request(`/api/items/${itemId}/versions/${versionId}/render`, { headers });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as Json;
}

async function opens(itemId: string) {
  return t.handle.sql<{ id: string; outcome: string; actor_user_id: string; detail: Json }[]>`
    SELECT id, outcome, actor_user_id, detail FROM audit_events
    WHERE item_id = ${itemId} AND action = 'item.open' ORDER BY at, id`;
}

describe("the render answer and its row", () => {
  it("render_id is the id of the allowed item.open row, whose detail gains declared and capabilities", async () => {
    const hub = makeHub(t.db);
    const owner = email("rid-owner");
    const pub = await publish(hub, owner, ["files", "state"]);
    const r = await render(hub, pub.item.id, session(owner));
    const rows = await opens(pub.item.id);
    expect(rows.map((x) => x.id)).toEqual([r.render_id]);
    expect(rows[0]?.detail).toEqual({
      role: "original",
      sha256: expect.any(String),
      mode: "interactive",
      declared: ["files", "state"],
      capabilities: [],
    });
    expect(r.capabilities).toEqual([]);
  });

  it("with a build that serves state and the owner's approval, the effective list is in the answer, the row and the page", async () => {
    const hub = makeHub(t.db, {}, { bridgeModules: [STATE] });
    const owner = email("eff-owner");
    const pub = await publish(hub, owner, ["state", "viewer"]);
    const before = await render(hub, pub.item.id, session(owner));
    expect(before.capabilities).toEqual([]);
    const approve = await hub.app.request(
      `/api/items/${pub.item.id}/capabilities`,
      json("PUT", { approve: ["state"] }, session(owner)),
    );
    expect(approve.status).toBe(200);
    const after = await render(hub, pub.item.id, session(owner));
    expect(after.capabilities).toEqual(["state"]);
    const origin = contentOriginFor(hub.config.contentOriginTemplate, pub.item.id);
    expect(after.content_origin).toBe(origin);
    expect(after.html).toBe(
      prepareArtifactHtml(PAGE, { mode: "interactive", capabilities: ["state"], contentOrigin: origin }).html,
    );
    expect(before.html).toBe(
      prepareArtifactHtml(PAGE, { mode: "interactive", capabilities: [], contentOrigin: origin }).html,
    );
    const rows = await opens(pub.item.id);
    expect(rows.map((x) => [x.id, x.detail.declared, x.detail.capabilities])).toEqual([
      [before.render_id, ["state", "viewer"], []],
      [after.render_id, ["state", "viewer"], ["state"]],
    ]);
  });

  it("does not deliver a render containing an approval revoked before the worker returns", async () => {
    const hub = makeHub(t.db, {}, { bridgeModules: [STATE] });
    const address = email("render-grant");
    const owner = session(address);
    const pub = await publish(hub, address, ["state"]);
    const base = `/api/items/${pub.item.id}`;
    const change = (op: "approve" | "revoke") =>
      hub.app.request(`${base}/capabilities`, json("PUT", { [op]: ["state"] }, owner));
    expect((await change("approve")).status).toBe(200);
    const prepare = renderer.prepareHubHtml;
    const delayed = vi.spyOn(renderer, "prepareHubHtml").mockImplementationOnce(async (...args) => {
      const result = await prepare(...args);
      expect((await change("revoke")).status).toBe(200);
      return result;
    });
    try {
      const res = await hub.app.request(`${base}/versions/current/render`, { headers: owner });
      expect(res.status).toBe(409);
      expect((await opens(pub.item.id)).map((row) => row.outcome)).toEqual(["denied"]);
    } finally {
      delayed.mockRestore();
    }
    expect((await render(hub, pub.item.id, owner)).capabilities).toEqual([]);
  });

  it("with an empty registry a declared state is left out of the render, as get reports it not_effective", async () => {
    const hub = makeHub(t.db, {}, { bridgeModules: [] });
    const owner = email("empty-owner");
    const pub = await publish(hub, owner, ["state"]);
    const got = (await (
      await hub.app.request(`/api/items/${pub.item.id}`, { headers: session(owner) })
    ).json()) as Json;
    expect(got.item.capabilities.status).toEqual({ state: "not_effective" });
    const r = await render(hub, pub.item.id, session(owner));
    expect(r.capabilities).toEqual([]);
    expect(r.html).toBe(
      prepareArtifactHtml(PAGE, {
        mode: "interactive",
        capabilities: [],
        contentOrigin: contentOriginFor(hub.config.contentOriginTemplate, pub.item.id),
      }).html,
    );
  });

  it("a static render (a confidential item) has no capabilities and its row the mode static", async () => {
    const hub = makeHub(t.db, {}, { bridgeModules: [STATE] });
    const owner = email("static-owner");
    const pub = await publish(hub, owner, ["state"], "confidential");
    const r = await render(hub, pub.item.id, session(owner));
    expect([r.mode, r.capabilities]).toEqual(["static", []]);
    expect((await opens(pub.item.id))[0]?.detail).toMatchObject({
      mode: "static",
      declared: ["state"],
      capabilities: [],
    });
    expect(r.html).not.toContain("window.hub");
  });

  it("an owner, an editor and a viewer get the same answer in every member but render_id, and none holds who they are", async () => {
    const hub = makeHub(t.db, {}, { bridgeModules: [STATE] });
    const owner = email("sym-owner");
    const editor = email("sym-editor");
    const viewer = email("sym-viewer");
    const pub = await publish(hub, owner, ["state"]);
    await hub.app.request(
      `/api/items/${pub.item.id}/capabilities`,
      json("PUT", { approve: ["state"] }, session(owner)),
    );
    const share = await hub.app.request(
      `/api/items/${pub.item.id}/share`,
      json(
        "POST",
        {
          people: [
            { email: editor, role: "editor" },
            { email: viewer, role: "viewer" },
          ],
        },
        session(owner),
      ),
    );
    expect(share.status).toBe(200);
    const answers = [];
    for (const who of [owner, editor, viewer]) answers.push(await render(hub, pub.item.id, session(who)));
    const ids = answers.map((a) => a.render_id);
    expect(new Set(ids).size).toBe(3);
    const rest = answers.map(({ render_id: _id, ...a }) => a);
    expect(rest[1]).toEqual(rest[0]);
    expect(rest[2]).toEqual(rest[0]);
    expect(rest[0].capabilities).toEqual(["state"]);
    const text = JSON.stringify(rest);
    for (const who of [owner, editor, viewer]) {
      const [local, domainPart] = who.split("@") as [string, string];
      expect(text).not.toContain(local);
      expect(text).not.toContain(who);
      expect(domainPart.length).toBeGreaterThan(0);
    }
    const [userIds] = [
      await t.handle.sql<
        { id: string }[]
      >`SELECT id FROM users WHERE email IN (${owner}, ${editor}, ${viewer})`,
    ];
    for (const u of userIds) expect(text).not.toContain(u.id);
  });
});
