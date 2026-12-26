import { describe, expect, it } from "vitest";
import { devAgent, email, json, makeHub, session, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

async function setup() {
  const { app } = makeHub(t.db);
  const owner = email("publisher");
  const reviewer = email("reviewer");
  const other = email("other");
  const get = (url: string, user: string) => app.request(url, { headers: session(user) });
  const post = (url: string, data: unknown, user = owner) =>
    app.request(url, json("POST", data, session(user)));
  const people = [reviewer, other].map((email) => ({ email, role: "viewer" }));
  for (const { email } of people) await get("/api/me", email);
  const publish = async () => {
    const res = await post("/api/items", {
      kind: "html",
      title: "Brief",
      html: "<p>One</p>",
      share: { people },
    });
    expect(res.status).toBe(201);
    const { item } = (await res.json()) as { item: { id: string; current_version_id: string } };
    return { path: `/api/items/${item.id}`, ...item };
  };
  const { path, id, current_version_id } = await publish();
  const decide = async (user: string, decision = "approved", target = path) => {
    const res = await post(`${target}/approvals`, { email: user });
    expect(res.status).toBe(201);
    const { approval } = (await res.json()) as { approval: { id: string } };
    const url = `${target}/approvals/${approval.id}/decide`;
    const result = await post(url, { decision, note: "PRIVATE_DECISION" }, user);
    expect(result.status).toBe(200);
    return url;
  };
  const update = async (target = path) => {
    const res = await post(`${target}/versions`, {
      kind: "html",
      html: "<p>Update</p>",
      message: "Revised graph",
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { version: { id: string } }).version.id;
  };
  const inbox = async (user = reviewer) => {
    const res = await get("/api/dashboard", user);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      review_items: { item: { id: string }; version_alerts: unknown[] }[];
    };
    expect(JSON.stringify(body)).not.toContain("PRIVATE_DECISION");
    return body.review_items;
  };
  const alerts = `${path}/version-alerts`;
  return {
    app,
    owner,
    reviewer,
    other,
    get,
    post,
    publish,
    path,
    id,
    current_version_id,
    decide,
    update,
    inbox,
    alerts,
  };
}

describe("prior approver alerts", () => {
  // Model a pre-alert server during an application rollback. Its approval UPDATE
  // knows nothing about version_alerts and runs without the newer service code.
  const legacyDecision = async (itemId: string, versionId: string, user: string, decision: string) => {
    const changed = await t.handle.sql`
      UPDATE version_approvals SET status = ${decision}, decided_at = now()
      WHERE item_id = ${itemId} AND version_id = ${versionId}
        AND reviewer_user_id = (SELECT id FROM users WHERE email = ${user})
      RETURNING id`;
    expect(changed).toHaveLength(1);
  };

  it("retains later alerts on guest reconfirmation but clears them permanently on a legacy withdrawal", async () => {
    const { id, current_version_id: v1, reviewer, other, decide, update, inbox } = await setup();
    await decide(reviewer);
    await decide(other);
    await update();
    await update();
    await legacyDecision(id, v1, reviewer, "approved");
    expect((await inbox())[0]?.version_alerts).toHaveLength(2);
    await legacyDecision(id, v1, reviewer, "changes_requested");
    expect(await inbox()).toEqual([]);
    await legacyDecision(id, v1, reviewer, "approved");
    expect(await inbox()).toEqual([]);
    await update();
    expect(await inbox()).toMatchObject([
      { version_alerts: [{ version_number: 4, approved_version_number: 1 }] },
    ]);
    expect((await inbox(other))[0]?.version_alerts).toHaveLength(3);
  });

  it.each(["approved", "changes_requested"])(
    "clears just the target alert after a legacy %s decision",
    async (status) => {
      const { id, path, reviewer, other, post, decide, update, inbox } = await setup();
      await decide(reviewer);
      await decide(other);
      const v2 = await update();
      expect((await post(`${path}/approvals`, { email: reviewer })).status).toBe(201);
      await update();
      expect((await inbox())[0]?.version_alerts).toHaveLength(2);
      await legacyDecision(id, v2, reviewer, status);
      expect(await inbox()).toMatchObject([{ version_alerts: [{ version_number: 3 }] }]);
      expect((await inbox(other))[0]?.version_alerts).toHaveLength(2);
    },
  );

  it("keeps one alert per published version and reviewer, separate from human decisions", async () => {
    const { reviewer, other, owner, get, post, path, current_version_id, decide, update, inbox, alerts } =
      await setup();
    await decide(reviewer);
    await decide(other, "changes_requested");
    const v2 = await update();
    const notice = {
      approved_version_number: 1,
      version_number: 2,
      version_id: v2,
      message: "Revised graph",
    };
    expect(await inbox()).toMatchObject([{ pending_approval: null, version_alerts: [notice] }]);
    expect(await inbox(other)).toEqual([]);
    expect(await inbox(owner)).toEqual([]);
    const list = await get(`${path}/approvals`, reviewer);
    expect(await list.json()).toMatchObject({
      summary: { prior_approved: 1, approved: 0, pending: 0, changes_requested: 0, revision: 4 },
      approvals: [{ outdated: true }, { outdated: true }],
    });
    await decide(reviewer);
    expect(await inbox()).toEqual([]);
    const v3 = await update();
    const restored = await post(`${path}/restore`, { version_id: current_version_id });
    expect(restored.ok).toBe(true);
    expect(await inbox()).toMatchObject([
      {
        version_alerts: [
          { approved_version_number: 2, version_number: 4 },
          { approved_version_number: 2, version_number: 3, version_id: v3 },
        ],
      },
    ]);
    for (const user of [other, reviewer, reviewer]) {
      const res = await post(alerts, { dismiss_version_id: v3 }, user);
      expect(res.ok).toBe(true);
      expect((await inbox())[0]?.version_alerts).toHaveLength(user === other ? 2 : 1);
    }
  });

  it("scopes mute to the person and document, preserves explicit requests and does not backfill", async () => {
    const { app, reviewer, other, path, alerts, get, post, publish, decide, update, inbox } = await setup();
    await decide(reviewer);
    await decide(other);
    await update();
    const agent = devAgent(reviewer, ["read", "publish"]);
    const mute = { muted: true };
    expect((await app.request(alerts.replace("/api/", "/api/cli/"), json("POST", mute, agent))).status).toBe(
      403,
    );
    expect((await post(alerts, { ...mute, email: other }, reviewer)).status).toBe(400);
    expect((await post(alerts, { ...mute, as_user: "different-account" }, reviewer)).status).toBe(409);
    expect((await post(alerts, { dismiss_version_id: "invalid" }, reviewer)).status).toBe(400);
    expect((await post(alerts, mute, reviewer)).ok).toBe(true);
    expect(await inbox()).toEqual([]);
    expect(await (await get(`${path}/approvals`, reviewer)).json()).toMatchObject({
      version_alerts_muted: true,
    });
    expect(await (await get(`${path}/approvals`, other)).json()).toMatchObject({
      version_alerts_muted: false,
    });
    await update();
    expect(await inbox()).toEqual([]);
    expect((await inbox(other))[0]?.version_alerts).toHaveLength(2);
    const second = await publish();
    await decide(reviewer, "approved", second.path);
    await update(second.path);
    expect(await inbox()).toMatchObject([{ item: { id: second.id } }]);
    expect((await post(`${path}/approvals`, { email: reviewer })).ok).toBe(true);
    expect(await inbox()).toContainEqual(
      expect.objectContaining({ pending_approval: expect.any(Object), version_alerts: [] }),
    );
    expect((await post(alerts, { muted: false }, reviewer)).ok).toBe(true);
    await update();
    expect(await inbox()).toContainEqual(
      expect.objectContaining({
        version_alerts: [expect.objectContaining({ version_number: 4, approved_version_number: 1 })],
      }),
    );
  });

  it("keeps older alerts behind a bounded preview and removes notices citing a withdrawn approval", async () => {
    const { path, reviewer, get, post, decide, update, inbox, alerts } = await setup();
    const decision = await decide(reviewer);
    for (let i = 0; i < 3; i++) await update();
    const newest = await update();
    expect(await inbox()).toMatchObject([
      {
        version_alert_count: 4,
        version_alerts: [{ version_number: 5 }, { version_number: 4 }, { version_number: 3 }],
      },
    ]);
    expect((await post(alerts, { dismiss_version_id: newest }, reviewer)).ok).toBe(true);
    expect(await inbox()).toMatchObject([
      {
        version_alert_count: 3,
        version_alerts: [{ version_number: 4 }, { version_number: 3 }, { version_number: 2 }],
      },
    ]);
    expect((await post(decision, { decision: "changes_requested" }, reviewer)).ok).toBe(true);
    expect(await inbox()).toEqual([]);
    expect(await (await get(`${path}/approvals`, reviewer)).json()).not.toHaveProperty(
      "version_alerts_muted",
    );
    await update();
    expect(await inbox()).toEqual([]);
  });

  it("requires discoverable access both at publication and when reading the inbox", async () => {
    const { reviewer, owner, path, alerts, app, post, decide, update, inbox, id } = await setup();
    await decide(reviewer);
    await update();
    expect(await inbox()).toHaveLength(1);
    expect((await post(`${path}/share`, { remove_people: [reviewer] })).ok).toBe(true);
    expect(await inbox()).toEqual([]);
    expect((await post(alerts, { muted: true }, reviewer)).status).toBe(404);
    await update();
    expect((await post(`${path}/share`, { organisation: "viewer" })).ok).toBe(true);
    await update();
    expect(await inbox()).toEqual([]);
    expect((await post(`${path}/share`, { people: [{ email: reviewer, role: "viewer" }] })).ok).toBe(true);
    expect(await inbox()).toMatchObject([{ version_alerts: [{ version_number: 2 }] }]);
    await update();
    expect((await inbox())[0]?.version_alerts).toHaveLength(2);
    expect((await app.request(path, { method: "DELETE", headers: session(owner) })).ok).toBe(true);
    expect(await inbox()).toEqual([]);
    expect(await t.handle.sql`SELECT 1 FROM version_alerts WHERE item_id = ${id}`).toHaveLength(0);
  });
});
