// Slice 4c: `subject` on audit events, so the web app can say who a sharing change was about.

import { describe, expect, it } from "vitest";
import { subjectRef } from "../src/subjects.js";
import { devAgent, email, json, makeHub, publishHtml, session, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

// biome-ignore lint/suspicious/noExplicitAny: response bodies are JSON read back from the wire
type Json = Record<string, any>;

describe("audit events carry the subject of a sharing change", () => {
  it("grant.set, grant.remove and user.invite name the person; other events have subject null", async () => {
    const hub = makeHub(t.db);
    const owner = email("owner");
    const bob = email("bob");
    const { item } = await publishHtml(hub, session(owner));
    const share = await hub.app.request(
      `/api/items/${item.id}/share`,
      json("POST", { people: [{ email: bob, role: "viewer" }], organisation: "commenter" }, session(owner)),
    );
    expect(share.status).toBe(200);
    const remove = await hub.app.request(
      `/api/items/${item.id}/grants`,
      json("DELETE", { principal: { type: "user", email: bob } }, session(owner)),
    );
    expect(remove.status).toBe(200);

    const res = await hub.app.request(`/api/items/${item.id}/audit`, { headers: session(owner) });
    expect(res.status).toBe(200);
    const events = ((await res.json()) as Json).events as Json[];
    const byAction = (a: string) => events.filter((e) => e.action === a);

    const bobSubject = { type: "user", email: bob, name: bob.slice(0, bob.indexOf("@")) };
    expect(byAction("user.invite")).toHaveLength(1);
    expect(byAction("user.invite")[0]?.subject).toMatchObject(bobSubject);
    expect(byAction("grant.set")).toHaveLength(1);
    expect(byAction("grant.set")[0]?.subject).toMatchObject(bobSubject);
    expect(byAction("grant.set")[0]?.subject.id).toBe(byAction("grant.set")[0]?.detail.principalId);
    expect(byAction("grant.remove")[0]?.subject).toMatchObject(bobSubject);
    expect(byAction("item.link_mode")[0]?.subject).toBeNull();
    expect(byAction("item.publish")[0]?.subject).toBeNull();
  });

  it("an organisation grant is {type: org}; the owner's agent with share reads the same subjects", async () => {
    // Agent grants need a service agent, which no route creates yet; subjectRef covers that shape.
    const hub = makeHub(t.db);
    const owner = email("owner");
    const { item } = await publishHtml(hub, session(owner));
    const r = await hub.app.request(
      `/api/items/${item.id}/grants`,
      json("PUT", { principal: { type: "org" }, role: "viewer" }, session(owner)),
    );
    expect(r.status).toBe(200);
    const agent = devAgent(owner, ["read", "share"]);
    for (const [prefix, headers] of [
      ["/api", session(owner)],
      ["/api/cli", agent],
    ] as const) {
      const res = await hub.app.request(`${prefix}/items/${item.id}/audit`, { headers });
      expect(res.status).toBe(200);
      const sets = (((await res.json()) as Json).events as Json[]).filter((e) => e.action === "grant.set");
      expect(sets.map((e) => e.subject)).toEqual([{ type: "org" }]);
    }
  });

  it("subjectRef reads sharing events and docx_edit.end when holderId differs from actorUserId", () => {
    expect(subjectRef("item.open", { principalType: "user", principalId: "usr_x" })).toBeNull();
    expect(subjectRef("grant.set", { principalType: "user", principalId: "usr_x" })).toEqual({
      type: "user",
      id: "usr_x",
    });
    expect(subjectRef("user.invite", { userId: "usr_y" })).toEqual({ type: "user", id: "usr_y" });
    expect(subjectRef("grant.set", { principalType: "user" })).toBeNull();
    // docx_edit.end resolves holderId when ended by someone else or system (expired/null actor),
    // and returns null when the holder ended their own session.
    expect(subjectRef("docx_edit.end", { holderId: "usr_alice" }, "usr_bob")).toEqual({
      type: "user",
      id: "usr_alice",
    });
    expect(subjectRef("docx_edit.end", { holderId: "usr_alice" }, null)).toEqual({
      type: "user",
      id: "usr_alice",
    });
    expect(subjectRef("docx_edit.end", { holderId: "usr_alice" })).toEqual({
      type: "user",
      id: "usr_alice",
    });
    expect(subjectRef("docx_edit.end", { holderId: "usr_alice" }, "usr_alice")).toBeNull();
    expect(subjectRef("docx_edit.start", { holderId: "usr_alice" }, "usr_bob")).toBeNull();
  });
});
