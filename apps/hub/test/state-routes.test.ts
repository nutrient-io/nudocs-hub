// Hub HTTP API tests (Artifact State Loop: /api/items/:id/state).
// Verifies:
// - Human interacts with an HTML artifact via the `state` bridge -> agent reads & updates the
//   same keys over `/api/items/:id/state` (closing the interactive artifact loop).
// - Works even after the `state` capability is later revoked.
// - Prefix filtering and keyset cursor pagination (`prefix`, `limit`, `cursor`).
// - Optimistic concurrency (`if_version`) returns 409 `state_conflict` with `current_version`.
// - Access control: viewer (and `read`-only agent) can list/get, refused on set/delete (403);
//   editor (and `publish` agent) can set/delete; non-shared caller gets 404.
// - Audit hygiene: `artifact_state.write` records bytes only — never key name or value.

import { BRIDGE_PROTOCOL_VERSION, BRIDGE_RENDER_HEADER } from "@artifact-hub/sandbox";
import { describe, expect, it } from "vitest";
import { devAgent, email, type Hub, json, makeHub, session, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

// biome-ignore lint/suspicious/noExplicitAny: HTTP responses are parsed JSON from the wire
type Json = any;

async function publishStatefulHtml(hub: Hub, ownerEmail: string) {
  const pubRes = await hub.app.request(
    "/api/items",
    json(
      "POST",
      {
        kind: "html",
        title: "Team Poll",
        html: "<!doctype html><h1>Team Poll</h1><script>void 0</script>",
        data_class: "working",
        capabilities: ["state"],
      },
      session(ownerEmail),
    ),
  );
  expect(pubRes.status, await pubRes.clone().text()).toBe(201);
  const pub = (await pubRes.json()) as Json;
  const approveRes = await hub.app.request(
    `/api/items/${pub.item.id}/capabilities`,
    json("PUT", { approve: ["state"] }, session(ownerEmail)),
  );
  expect(approveRes.status).toBe(200);
  const renderRes = await hub.app.request(`/api/items/${pub.item.id}/versions/current/render`, {
    headers: session(ownerEmail),
  });
  expect(renderRes.status).toBe(200);
  const render = (await renderRes.json()) as Json;
  return {
    itemId: pub.item.id as string,
    versionId: pub.version.id as string,
    renderId: render.render_id as string,
  };
}

async function bridgeIncr(
  hub: Hub,
  userEmail: string,
  item: { itemId: string; versionId: string; renderId: string },
  key: string,
  by = 1,
) {
  const res = await hub.app.request(`/api/items/${item.itemId}/versions/${item.versionId}/bridge`, {
    method: "POST",
    headers: {
      ...session(userEmail),
      "Content-Type": "application/json",
      [BRIDGE_RENDER_HEADER]: item.renderId,
    },
    body: JSON.stringify({
      hub: "call",
      v: BRIDGE_PROTOCOL_VERSION,
      id: "0123456789abcdef",
      method: "state.incr",
      params: { key, by },
    }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as Json;
}

describe("Artifact state HTTP routes (/api/items/:id/state)", () => {
  it("closes the human-bridge to agent loop, supports prefix/pagination/if_version, and keeps audit free of keys/values", async () => {
    const hub = makeHub(t.db);
    const owner = email("state-owner");
    const item = await publishStatefulHtml(hub, owner);

    // Human casts votes inside the interactive HTML page via the bridge.
    await bridgeIncr(hub, owner, item, "votes:option_a", 3);
    await bridgeIncr(hub, owner, item, "votes:option_b", 1);

    // Publish-scoped agent for the owner.
    const agent = devAgent(owner, ["read", "publish"]);

    // Agent lists keys with prefix and pagination.
    const page1Res = await hub.app.request(`/api/cli/items/${item.itemId}/state?prefix=votes:&limit=1`, {
      headers: agent,
    });
    expect(page1Res.status).toBe(200);
    expect(page1Res.headers.get("cache-control")).toBe("no-store");
    const page1 = (await page1Res.json()) as Json;
    expect(page1.entries).toHaveLength(1);
    expect(page1.entries[0]).toMatchObject({ key: "votes:option_a", value: 3 });
    expect(page1.next_cursor).toBe("votes:option_a");

    const page2Res = await hub.app.request(
      `/api/cli/items/${item.itemId}/state?prefix=votes:&limit=1&cursor=${encodeURIComponent(page1.next_cursor)}`,
      { headers: agent },
    );
    expect(page2Res.status).toBe(200);
    const page2 = (await page2Res.json()) as Json;
    expect(page2.entries).toHaveLength(1);
    expect(page2.entries[0]).toMatchObject({ key: "votes:option_b", value: 1 });
    expect(page2.next_cursor).toBeNull();

    // Agent writes a summary key with optimistic concurrency (if_version: 0 for unset key).
    const setRes = await hub.app.request(`/api/cli/items/${item.itemId}/state/summary:winner`, {
      method: "PUT",
      headers: { ...agent, "Content-Type": "application/json" },
      body: JSON.stringify({ value: { option: "option_a", total: 4 }, if_version: 0 }),
    });
    expect(setRes.status, await setRes.clone().text()).toBe(200);
    const setBody = (await setRes.json()) as Json;
    expect(setBody.value).toEqual({ option: "option_a", total: 4 });
    expect(setBody.version).toBeGreaterThan(0);

    // Stale if_version returns 409 state_conflict with current_version.
    const conflictRes = await hub.app.request(`/api/cli/items/${item.itemId}/state/summary:winner`, {
      method: "PUT",
      headers: { ...agent, "Content-Type": "application/json" },
      body: JSON.stringify({ value: { option: "option_b" }, if_version: 0 }),
    });
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as Json;
    expect(conflictBody.error.code).toBe("state_conflict");
    expect(conflictBody.error.current_version).toBe(setBody.version);

    // Even after revoking `state` capability, reading & deleting stored state still works.
    const revokeCap = await hub.app.request(
      `/api/items/${item.itemId}/capabilities`,
      json("PUT", { revoke: ["state"] }, session(owner)),
    );
    expect(revokeCap.status).toBe(200);

    const getRes = await hub.app.request(`/api/cli/items/${item.itemId}/state/summary:winner`, {
      headers: agent,
    });
    expect(getRes.status).toBe(200);
    expect(((await getRes.json()) as Json).value).toEqual({ option: "option_a", total: 4 });

    const delRes = await hub.app.request(
      `/api/cli/items/${item.itemId}/state/summary:winner?if_version=${setBody.version}`,
      { method: "DELETE", headers: agent },
    );
    expect(delRes.status).toBe(200);
    expect(((await delRes.json()) as Json).deleted).toBe(true);

    // Reading an unset key returns { value: null, version: 0 }.
    const unsetRes = await hub.app.request(`/api/cli/items/${item.itemId}/state/summary:winner`, {
      headers: agent,
    });
    expect(unsetRes.status).toBe(200);
    expect(await unsetRes.json()).toEqual({
      item_id: item.itemId,
      key: "summary:winner",
      value: null,
      version: 0,
    });

    // Audit trail never contains state keys or values.
    const auditRes = await hub.app.request(`/api/items/${item.itemId}/audit`, { headers: session(owner) });
    const auditBody = (await auditRes.json()) as Json;
    const writes = auditBody.events.filter((e: Json) => e.action === "artifact_state.write");
    expect(writes.length).toBeGreaterThanOrEqual(2);
    const serialized = JSON.stringify(writes);
    expect(serialized).not.toContain("summary:winner");
    expect(serialized).not.toContain("option_a");
  });

  it("enforces viewer read vs editor/publish write and hides unshared items with 404", async () => {
    const hub = makeHub(t.db);
    const owner = email("state-acl-owner");
    const viewer = email("state-acl-viewer");
    const stranger = email("state-acl-stranger");
    const item = await publishStatefulHtml(hub, owner);

    await hub.app.request(
      `/api/items/${item.itemId}/state/status`,
      json("PUT", { value: "open" }, session(owner)),
    );
    await hub.app.request(
      `/api/items/${item.itemId}/share`,
      json("POST", { people: [{ email: viewer, role: "viewer" }] }, session(owner)),
    );

    // Viewer can read, cannot write or delete.
    expect(
      (await hub.app.request(`/api/items/${item.itemId}/state/status`, { headers: session(viewer) })).status,
    ).toBe(200);
    expect(
      (
        await hub.app.request(
          `/api/items/${item.itemId}/state/status`,
          json("PUT", { value: "hacked" }, session(viewer)),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await hub.app.request(`/api/items/${item.itemId}/state/status`, {
          method: "DELETE",
          headers: session(viewer),
        })
      ).status,
    ).toBe(403);

    // Read-only agent for owner can read, cannot write.
    const readAgent = devAgent(owner, ["read"]);
    expect(
      (await hub.app.request(`/api/cli/items/${item.itemId}/state`, { headers: readAgent })).status,
    ).toBe(200);
    expect(
      (
        await hub.app.request(`/api/cli/items/${item.itemId}/state/status`, {
          method: "PUT",
          headers: { ...readAgent, "Content-Type": "application/json" },
          body: JSON.stringify({ value: "nope" }),
        })
      ).status,
    ).toBe(403);

    // Stranger gets 404.
    expect(
      (await hub.app.request(`/api/items/${item.itemId}/state`, { headers: session(stranger) })).status,
    ).toBe(404);
  });
});
