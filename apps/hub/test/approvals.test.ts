// Version-pinned approvals / sign-offs — HTTP API, C7 human-only decision enforcement,
// version pinning (new version never carries forward old sign-offs), audit privacy, and item delete cleanup.

import { describe, expect, it } from "vitest";
import { devAgent, email, json, makeHub, session, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

describe("W2.5 version approvals", () => {
  it("enforces version pinning, human-only decisions, audit privacy, and clean delete", async () => {
    const hub = makeHub(t.db);
    const alice = email("alice");
    const bob = email("bob");
    const carol = email("carol");

    // Ensure Bob and Carol exist as Hub users.
    await hub.app.request("/api/me", { headers: session(bob) });
    await hub.app.request("/api/me", { headers: session(carol) });

    // Alice publishes v1 shared with Bob (viewer) and Carol (commenter).
    const pub = await hub.app.request(
      "/api/items",
      json(
        "POST",
        {
          kind: "html",
          title: "Launch Spec",
          html: "<h1>v1</h1>",
          share: {
            people: [
              { email: bob, role: "viewer" },
              { email: carol, role: "commenter" },
            ],
          },
        },
        session(alice),
      ),
    );
    expect(pub.status).toBe(201);
    const { item } = (await pub.json()) as { item: { id: string; current_version_id: string } };
    const v1Id = item.current_version_id;

    // Requesting approval from someone without access is refused.
    const noAccessUser = email("stranger");
    await hub.app.request("/api/me", { headers: session(noAccessUser) });
    const badReq = await hub.app.request(
      `/api/items/${item.id}/approvals`,
      json("POST", { email: noAccessUser }, session(alice)),
    );
    expect(badReq.status).toBe(400);

    // Agent with publish scope CAN request human approval on v1.
    const aliceAgent = devAgent(alice, ["read", "publish"]);
    const reqRes = await hub.app.request(
      `/api/cli/items/${item.id}/approvals`,
      json("POST", { email: bob }, aliceAgent),
    );
    expect(reqRes.status).toBe(201);
    const { approval } = (await reqRes.json()) as {
      approval: { id: string; version_id: string; version_number: number; status: string };
    };
    expect(approval.version_id).toBe(v1Id);
    expect(approval.version_number).toBe(1);
    expect(approval.status).toBe("pending");

    // Even Bob's own delegated agent CANNOT decide the approval (human in-person only!).
    const bobAgent = devAgent(bob, ["read", "comment", "publish"]);
    const agentDecide = await hub.app.request(
      `/api/cli/items/${item.id}/approvals/${approval.id}/decide`,
      json("POST", { decision: "approved", note: "Agent trying to self-approve" }, bobAgent),
    );
    expect(agentDecide.status).toBe(403);

    // Unassigned user Carol CANNOT decide Bob's approval.
    const carolDecide = await hub.app.request(
      `/api/items/${item.id}/approvals/${approval.id}/decide`,
      json("POST", { decision: "approved" }, session(carol)),
    );
    expect(carolDecide.status).toBe(403);

    // Bob (human in person) requests changes first, then approves after re-request.
    const changesRes = await hub.app.request(
      `/api/items/${item.id}/approvals/${approval.id}/decide`,
      json("POST", { decision: "changes_requested", note: "Fix Q3 table" }, session(bob)),
    );
    expect(changesRes.status).toBe(200);
    expect(await changesRes.json()).toMatchObject({
      approval: { id: approval.id, status: "changes_requested", note: "Fix Q3 table" },
    });

    // Re-request resets to pending; Bob approves v1.
    const reReq = await hub.app.request(
      `/api/items/${item.id}/approvals`,
      json("POST", { email: bob }, session(alice)),
    );
    expect(reReq.status).toBe(201);
    expect(await reReq.json()).toMatchObject({
      approval: { id: approval.id, status: "pending", note: null },
    });

    const approveRes = await hub.app.request(
      `/api/items/${item.id}/approvals/${approval.id}/decide`,
      json("POST", { decision: "approved", note: "SECRET_NOTE_NEVER_IN_AUDIT" }, session(bob)),
    );
    expect(approveRes.status).toBe(200);

    // Verify audit log recorded approval.request & approval.decide WITHOUT leaking review note text.
    const auditRes = await hub.app.request(`/api/items/${item.id}/audit`, { headers: session(alice) });
    const { events } = (await auditRes.json()) as {
      events: { action: string; outcome: string; detail: Record<string, unknown> }[];
    };
    expect(events.some((e) => e.action === "approval.request" && e.outcome === "allowed")).toBe(true);
    expect(
      events.some(
        (e) => e.action === "approval.decide" && e.outcome === "allowed" && e.detail.decision === "approved",
      ),
    ).toBe(true);
    expect(JSON.stringify(events)).not.toContain("SECRET_NOTE_NEVER_IN_AUDIT");

    // Version pinning: publishing v2 marks v1 approval outdated and keeps v2 unapproved (summary 0/0/0).
    const v2Res = await hub.app.request(
      `/api/items/${item.id}/versions`,
      json("POST", { kind: "html", html: "<h1>v2</h1>" }, session(alice)),
    );
    expect(v2Res.status).toBe(201);
    const { version: v2 } = (await v2Res.json()) as { version: { id: string; number: number } };
    expect(v2.number).toBe(2);

    const listAfterV2 = (await (
      await hub.app.request(`/api/items/${item.id}/approvals`, { headers: session(alice) })
    ).json()) as {
      approvals: { id: string; outdated: boolean; status: string }[];
      summary: {
        version_id: string;
        pending: number;
        approved: number;
        changes_requested: number;
        prior_approved: number;
        pending_for_me: boolean;
        revision: number;
      };
    };
    expect(listAfterV2.summary).toEqual({
      version_id: v2.id,
      pending: 0,
      approved: 0,
      changes_requested: 0,
      prior_approved: 1,
      pending_for_me: false,
      revision: 4,
    });
    // Version-scoped fetch for v2 transfers zero historical rows while preserving prior_approved count.
    const scopedV2 = (await (
      await hub.app.request(`/api/items/${item.id}/approvals?version_id=${v2.id}`, {
        headers: session(bob),
      })
    ).json()) as typeof listAfterV2;
    expect(scopedV2.approvals).toEqual([]);
    expect(scopedV2.summary).toEqual({
      version_id: v2.id,
      pending: 0,
      approved: 0,
      changes_requested: 0,
      prior_approved: 1,
      pending_for_me: false,
      revision: 4,
    });

    // Inverse check: an approval on v2 must NOT count as an earlier-version approval when inspecting v1.
    const reqV2Approve = await hub.app.request(
      `/api/items/${item.id}/approvals`,
      json("POST", { email: bob, version_id: v2.id }, session(alice)),
    );
    expect(reqV2Approve.status).toBe(201);
    const { approval: v2Approval } = (await reqV2Approve.json()) as { approval: { id: string } };
    // Summary-only endpoint returns aggregate counts + pending_for_me without loading approval rows.
    const summaryForBob = (await (
      await hub.app.request(`/api/items/${item.id}/approvals?version_id=${v2.id}&summary=1`, {
        headers: session(bob),
      })
    ).json()) as typeof listAfterV2;
    expect(summaryForBob.approvals).toEqual([]);
    expect(summaryForBob.summary).toEqual({
      version_id: v2.id,
      pending: 1,
      approved: 0,
      changes_requested: 0,
      prior_approved: 1,
      pending_for_me: true,
      revision: 5,
    });
    const summaryForAlice = (await (
      await hub.app.request(`/api/items/${item.id}/approvals?version_id=${v2.id}&summary=1`, {
        headers: session(alice),
      })
    ).json()) as typeof listAfterV2;
    expect(summaryForAlice.approvals).toEqual([]);
    expect(summaryForAlice.summary.pending_for_me).toBe(false);

    const approveV2 = await hub.app.request(
      `/api/items/${item.id}/approvals/${v2Approval.id}/decide`,
      json("POST", { decision: "approved" }, session(bob)),
    );
    expect(approveV2.status).toBe(200);
    expect(await approveV2.json()).toMatchObject({
      approval: { id: v2Approval.id, status: "approved" },
      summary: {
        version_id: v2.id,
        pending: 0,
        approved: 1,
        changes_requested: 0,
        prior_approved: 1,
        pending_for_me: false,
        revision: 6,
      },
    });
    const scopedV1 = (await (
      await hub.app.request(`/api/items/${item.id}/approvals?version_id=${v1Id}`, {
        headers: session(bob),
      })
    ).json()) as typeof listAfterV2;
    expect(scopedV1.summary).toEqual({
      version_id: v1Id,
      pending: 0,
      approved: 1,
      changes_requested: 0,
      prior_approved: 0,
      pending_for_me: false,
      revision: 6,
    });
    expect(listAfterV2.approvals[0]).toMatchObject({ id: approval.id, outdated: true, status: "approved" });

    // Request on v2 and cancel it.
    const reqV2 = await hub.app.request(
      `/api/items/${item.id}/approvals`,
      json("POST", { email: carol }, session(alice)),
    );
    expect(reqV2.status).toBe(201);
    const v2AprId = ((await reqV2.json()) as { approval: { id: string } }).approval.id;

    const cancelRes = await hub.app.request(`/api/items/${item.id}/approvals/${v2AprId}`, {
      method: "DELETE",
      headers: session(alice),
    });
    expect(cancelRes.status).toBe(200);
    expect(await cancelRes.json()).toMatchObject({
      approval: { id: v2AprId, status: "cancelled" },
      summary: { revision: 8 },
    });

    // Rolling deploy invariant: even an older hub release that updates `version_approvals`
    // directly without touching `items.approval_revision` advances the revision via DB trigger.
    await t.handle
      .sql`UPDATE version_approvals SET status = 'pending', decided_at = NULL WHERE id = ${v2AprId}`;
    const afterRawWrite = (await (
      await hub.app.request(`/api/items/${item.id}/approvals?version_id=${v2.id}&summary=1`, {
        headers: session(alice),
      })
    ).json()) as typeof listAfterV2;
    expect(afterRawWrite.summary.revision).toBe(9);
    expect(afterRawWrite.summary.pending).toBe(1);

    // Deleting the item deletes its approval rows cleanly.
    const delRes = await hub.app.request(`/api/items/${item.id}`, {
      method: "DELETE",
      headers: session(alice),
    });
    expect(delRes.status).toBe(200);
    const left = await t.handle
      .sql`SELECT count(*)::int AS n FROM version_approvals WHERE item_id = ${item.id}`;
    expect((left[0] as { n: number }).n).toBe(0);
  });
});
