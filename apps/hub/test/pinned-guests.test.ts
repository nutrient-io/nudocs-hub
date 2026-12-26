import { describe, expect, it, vi } from "vitest";
import { devAgent, email, json, makeHub, multipart, PDF_BYTES, session, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

async function fixture() {
  const hub = makeHub(t.db);
  const alice = email("signoff-owner");
  const bob = email("signoff-reviewer");
  const owner = session(alice);
  const reviewer = session(bob);
  await hub.app.request("/api/me", { headers: reviewer });
  const pub = await hub.app.request(
    "/api/items",
    json(
      "POST",
      {
        kind: "html",
        title: "Launch plan",
        html: "<p>First draft</p>",
        share: { people: [{ email: bob, role: "viewer" }] },
      },
      owner,
    ),
  );
  expect(pub.status).toBe(201);
  const { item } = (await pub.json()) as { item: { id: string; current_version_id: string } };
  const base = `/api/items/${item.id}`;
  const content = "<p>Approved copy</p><script>window.shouldNotRun=true</script>";
  const createVersion = (html: string) =>
    hub.app.request(`${base}/versions`, json("POST", { kind: "html", html }, owner));
  const second = await createVersion(content);
  expect(second.status).toBe(201);
  const version = ((await second.json()) as { version: { id: string } }).version.id;
  const input = { email: "partner@example.test", allow_download: true };
  const issue = (version_id = version, headers = owner, allow_download = true) =>
    hub.app.request(`${base}/guests/pinned`, json("POST", { ...input, version_id, allow_download }, headers));
  const requestApproval = async (email: string) => {
    const req = await hub.app.request(`${base}/approvals`, json("POST", { email }, owner));
    expect(req.status).toBe(201);
    return ((await req.json()) as { approval: { id: string } }).approval.id;
  };
  const approve = async (approvalId?: string) => {
    const id = approvalId ?? (await requestApproval(bob));
    const res = await hub.app.request(
      `${base}/approvals/${id}/decide`,
      json("POST", { decision: "approved" }, reviewer),
    );
    expect(res.status).toBe(200);
    return id;
  };
  return {
    hub,
    alice,
    bob,
    owner,
    reviewer,
    item,
    base,
    content,
    version,
    createVersion,
    input,
    issue,
    approve,
    requestApproval,
  };
}

async function unpack(res: Response) {
  expect(res.status).toBe(201);
  const { url, invite } = (await res.json()) as {
    url: string;
    invite: { id: string; pinned_version_id?: string };
  };
  const shell = new URL(url).pathname;
  return { shell, api: `/api/guest/${shell.slice(3)}`, invite };
}

// Confirm the request reached the conflicting lock before committing the
// decision. The request's transaction timestamp now predates the decision.
async function acrossWithdrawal(itemId: string, approvalId: string, start: () => Promise<Response>) {
  let pending: Promise<Response> | undefined;
  await t.handle.sql.begin(async (tx) => {
    const [self] = await tx`SELECT pg_backend_pid() AS pid FROM items WHERE id = ${itemId} FOR UPDATE`;
    await tx`SELECT id FROM guest_invites WHERE item_id = ${itemId} FOR UPDATE`;
    pending = start();
    await expect
      .poll(
        async () => {
          const [row] = await t.handle.sql`
            SELECT count(*)::int AS waiting FROM pg_stat_activity
            WHERE datname = current_database() AND ${self?.pid} = ANY(pg_blocking_pids(pid))`;
          return row?.waiting;
        },
        { timeout: 5000 },
      )
      .toBeGreaterThan(0);
    await tx`UPDATE version_approvals SET status = 'changes_requested', decided_at = now() WHERE id = ${approvalId}`;
  });
  if (!pending) throw new Error("request never started");
  return pending;
}

describe("approved HTML guest links", () => {
  it("uses the item lock order for concurrent approval, issuance and resume", async () => {
    const { hub, item, base, owner, reviewer, bob, issue, requestApproval } = await fixture();
    const id = await requestApproval(bob);
    const approve = async () =>
      hub.app.request(`${base}/approvals/${id}/decide`, json("POST", { decision: "approved" }, reviewer));
    expect((await approve()).status).toBe(200);
    const pin = await unpack(await issue());
    const resume = async () =>
      hub.app.request(`${base}/guests/${pin.invite.id}/resume`, json("POST", {}, owner));
    expect((await acrossWithdrawal(item.id, id, async () => issue())).status).toBe(409);
    expect((await hub.app.request(pin.shell)).status).toBe(404);
    expect((await approve()).status).toBe(200);
    expect((await acrossWithdrawal(item.id, id, resume)).status).toBe(409);
    expect((await hub.app.request(pin.shell)).status).toBe(404);
    expect((await approve()).status).toBe(200);
    expect((await resume()).status).toBe(200);
    // Reapproval started before the pause but writes after it in lock order.
    expect((await acrossWithdrawal(item.id, id, approve)).status).toBe(200);
    expect((await hub.app.request(pin.shell)).status).toBe(404);
    expect((await resume()).status).toBe(200);
    expect((await hub.app.request(pin.shell)).status).toBe(200);
    // A guest which found an active invitation before the pause must
    // recheck when the competing writer releases the invitation row.
    const open = async () => hub.app.request(`${pin.api}/item`);
    expect((await acrossWithdrawal(item.id, id, open)).status).toBe(404);
  });

  it.each(["pending", "cancelled"])(
    "requires fresh independent approval after a pause even if the other request is %s",
    async (state) => {
      const { hub, base, owner, approve, issue, requestApproval, alice } = await fixture();
      const second = email("second-reviewer");
      const reviewer = session(second);
      await hub.app.request("/api/me", { headers: reviewer });
      const share = await hub.app.request(
        `${base}/share`,
        json("POST", { people: [{ email: second, role: "viewer" }] }, owner),
      );
      expect(share.status).toBe(200);
      const first = await approve();
      const id = await requestApproval(second);
      const review = `${base}/approvals/${id}`;
      const decide = async (decision: string) => {
        const res = await hub.app.request(`${review}/decide`, json("POST", { decision }, reviewer));
        expect(res.status).toBe(200);
      };
      await decide("approved");
      const pin = await unpack(await issue());
      const resume = () => hub.app.request(`${base}/guests/${pin.invite.id}/resume`, json("POST", {}, owner));
      const expectEligibility = async (canResume: boolean) => {
        const res = await hub.app.request(`${base}/guests`, { headers: owner });
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
          invites: [{ id: pin.invite.id, status: "paused", can_resume: canResume }],
        });
      };
      await decide("changes_requested");
      expect((await hub.app.request(pin.shell)).status).toBe(404);
      expect(await requestApproval(second)).toBe(id);
      if (state === "cancelled") {
        expect((await hub.app.request(review, { method: "DELETE", headers: owner })).status).toBe(200);
      }
      expect((await resume()).status).toBe(409);
      await expectEligibility(false);
      expect((await issue()).status).toBe(409);
      const self = await requestApproval(alice);
      const own = await hub.app.request(
        `${base}/approvals/${self}/decide`,
        json("POST", { decision: "approved" }, owner),
      );
      expect(own.status).toBe(200);
      expect((await resume()).status).toBe(409);
      expect((await issue()).status).toBe(409);
      if (state === "cancelled") expect(await requestApproval(second)).toBe(id);
      await decide("approved");
      await expectEligibility(true);
      const replacement = await unpack(await issue());
      expect((await hub.app.request(replacement.shell)).status).toBe(200);
      expect((await hub.app.request(pin.shell)).status).toBe(404);
      expect((await resume()).status).toBe(200);
      expect((await hub.app.request(pin.shell)).status).toBe(200);
      // A withdrawal without a change request still invalidates any
      // earlier sign-off and pauses every active pin on this version.
      await approve(first);
      await t.handle.sql`DELETE FROM version_approvals WHERE id = ${id}`;
      expect((await hub.app.request(replacement.shell)).status).toBe(404);
      expect((await hub.app.request(pin.shell)).status).toBe(404);
      expect((await resume()).status).toBe(409);
      expect((await issue()).status).toBe(409);
    },
  );

  it("keeps a fresh approval blocked by another change request and resets eligibility on a new pause", async () => {
    const { hub, base, owner, bob, reviewer, issue, requestApproval } = await fixture();
    const first = await requestApproval(bob);
    const approve = async () => {
      const response = await hub.app.request(
        `${base}/approvals/${first}/decide`,
        json("POST", { decision: "approved" }, reviewer),
      );
      expect(response.status).toBe(200);
    };
    await approve();
    const pin = await unpack(await issue());
    const resume = () => hub.app.request(`${base}/guests/${pin.invite.id}/resume`, json("POST", {}, owner));
    const second = email("second-reviewer");
    const other = session(second);
    await hub.app.request("/api/me", { headers: other });
    const share = await hub.app.request(
      `${base}/share`,
      json("POST", { people: [{ email: second, role: "viewer" }] }, owner),
    );
    expect(share.status).toBe(200);
    const id = await requestApproval(second);
    const requestChanges = async () => {
      const response = await hub.app.request(
        `${base}/approvals/${id}/decide`,
        json("POST", { decision: "changes_requested" }, other),
      );
      expect(response.status).toBe(200);
    };
    await requestChanges();
    await approve();
    expect((await resume()).status).toBe(409);
    // A later objection resets the requirement even before a resume.
    await requestChanges();
    expect(await requestApproval(second)).toBe(id);
    expect((await resume()).status).toBe(409);
    await approve();
    expect((await issue()).status).toBe(409);
    expect((await resume()).status).toBe(200);
    await requestChanges();
    expect(await requestApproval(second)).toBe(id);
    expect((await resume()).status).toBe(409);
    expect((await hub.app.request(pin.shell)).status).toBe(404);
    expect(
      (await hub.app.request(`${base}/approvals/${id}`, { method: "DELETE", headers: owner })).status,
    ).toBe(200);
    expect((await issue()).status).toBe(409);
    expect(
      (await hub.app.request(`${base}/guests/${pin.invite.id}`, { method: "DELETE", headers: owner })).status,
    ).toBe(200);
    expect((await issue()).status).toBe(409);
    await approve();
    expect((await resume()).status).toBe(409);
    expect((await issue()).status).toBe(201);
  });

  it("requires approval after the latest objection even without any prior invitations", async () => {
    const { hub, base, owner, bob, reviewer, requestApproval, issue } = await fixture();
    const first = await requestApproval(bob);
    const approve = async () => {
      const result = await hub.app.request(
        `${base}/approvals/${first}/decide`,
        json("POST", { decision: "approved" }, reviewer),
      );
      expect(result.status).toBe(200);
    };
    await approve();
    const second = email("second-reviewer");
    const other = session(second);
    await hub.app.request("/api/me", { headers: other });
    const share = await hub.app.request(
      `${base}/share`,
      json("POST", { people: [{ email: second, role: "viewer" }] }, owner),
    );
    expect(share.status).toBe(200);
    const id = await requestApproval(second);
    const review = `${base}/approvals/${id}`;
    const changes = await hub.app.request(
      `${review}/decide`,
      json("POST", { decision: "changes_requested" }, other),
    );
    expect(changes.status).toBe(200);
    expect(await requestApproval(second)).toBe(id);
    expect((await hub.app.request(review, { method: "DELETE", headers: owner })).status).toBe(200);
    expect((await issue()).status).toBe(409);
    const confirmations = async (headers: typeof owner) => {
      const response = await hub.app.request(`${base}/approvals`, { headers });
      expect(response.status).toBe(200);
      const { approvals } = (await response.json()) as {
        approvals: { id: string; can_reapprove_for_guests?: boolean }[];
      };
      return approvals.filter((a) => a.can_reapprove_for_guests).map((a) => a.id);
    };
    expect(await confirmations(owner)).toEqual([]);
    expect(await confirmations(other)).toEqual([]);
    expect(await confirmations(reviewer)).toEqual([first]);
    await approve();
    expect(await confirmations(reviewer)).toEqual([]);
    expect((await issue()).status).toBe(201);
  });

  it("does not issue a pin with just the owner's approval", async () => {
    const { hub, owner, alice, base, requestApproval, issue } = await fixture();
    const id = await requestApproval(alice);
    const self = await hub.app.request(
      `${base}/approvals/${id}/decide`,
      json("POST", { decision: "approved" }, owner),
    );
    expect(self.status).toBe(200);
    expect((await issue()).status).toBe(409);
  });

  it("pauses all pinned routes on withdrawal until an owner explicitly resumes after reapproval", async () => {
    const { hub, owner, reviewer, bob, alice, base, requestApproval, issue, input } = await fixture();
    const id = await requestApproval(bob);
    const decide = (decision: string) =>
      hub.app.request(`${base}/approvals/${id}/decide`, json("POST", { decision }, reviewer));
    expect((await decide("approved")).status).toBe(200);
    const pin = await unpack(await issue());
    const current = await unpack(await hub.app.request(`${base}/guests`, json("POST", input, owner)));
    const resume = (headers = owner) =>
      hub.app.request(`${base}/guests/${pin.invite.id}/resume`, json("POST", {}, headers));
    await requestApproval(alice);
    expect((await hub.app.request(pin.shell)).status).toBe(200);
    expect((await decide("changes_requested")).status).toBe(200);
    for (const path of [
      pin.shell,
      ...["/item", "/render", "/content", "/content?download=1"].map((p) => pin.api + p),
    ]) {
      expect((await hub.app.request(path)).status).toBe(404);
    }
    expect((await hub.app.request(current.shell)).status).toBe(200);
    expect((await resume()).status).toBe(409);
    expect((await decide("approved")).status).toBe(200);
    expect((await hub.app.request(pin.shell)).status).toBe(404);
    expect((await resume(reviewer)).status).toBe(403);
    expect((await resume()).status).toBe(200);
    expect((await hub.app.request(pin.shell)).status).toBe(200);
    expect((await resume()).status).toBe(409);
  });

  it("rejects unsupported pin types and mixed approval states", async () => {
    const { hub, base, owner, issue, approve, requestApproval } = await fixture();
    const pdf = await hub.app.request(
      "/api/items",
      multipart(
        {
          kind: "pdf",
          title: "Not pinnable",
          file: new File([PDF_BYTES as Uint8Array<ArrayBuffer>], "plan.pdf", { type: "application/pdf" }),
        },
        owner,
      ),
    );
    expect(pdf.status).toBe(201);
    const { item } = (await pdf.json()) as { item: { id: string; current_version_id: string } };
    const unsupported = await hub.app.request(
      `/api/items/${item.id}/guests/pinned`,
      json("POST", { version_id: item.current_version_id, email: "test@example.org" }, owner),
    );
    expect(unsupported.status).toBe(400);
    await approve();
    const reviewer = email("additional-reviewer");
    await hub.app.request("/api/me", { headers: session(reviewer) });
    expect(
      (
        await hub.app.request(
          `${base}/share`,
          json("POST", { people: [{ email: reviewer, role: "viewer" }] }, owner),
        )
      ).ok,
    ).toBe(true);
    const pending = await requestApproval(reviewer);
    expect((await issue()).status).toBe(409);
    expect(
      (
        await hub.app.request(
          `${base}/approvals/${pending}/decide`,
          json("POST", { decision: "changes_requested" }, session(reviewer)),
        )
      ).status,
    ).toBe(200);
    expect((await issue()).status).toBe(409);
  });
  it("requires an owner in person, the exact current version and completed approval", async () => {
    const { hub, base, alice, version, issue, owner, reviewer, item, approve, input } = await fixture();
    expect((await issue()).status).toBe(409);
    await approve();
    expect((await issue(item.current_version_id)).status).toBe(409);
    expect((await issue(version, reviewer)).status).toBe(403);
    const agent = devAgent(alice, ["read", "share"]);
    expect((await issue(version, agent)).status).toBe(401);
    expect(
      (
        await hub.app.request(
          `/api/cli/items/${item.id}/guests/pinned`,
          json("POST", { ...input, version_id: version }, agent),
        )
      ).status,
    ).toBe(403);
    expect(
      (await hub.app.request(`${base}/guests`, json("POST", { ...input, version_id: version }, owner)))
        .status,
    ).toBe(400);
    expect((await hub.app.request(`${base}/guests/pinned`, json("POST", input, owner))).status).toBe(400);
  });

  it("keeps v2 after v3, rename and restore while the original sharing mode follows the current version", async () => {
    const { hub, owner, base, approve, issue, version, input, createVersion, content, item } =
      await fixture();
    await approve();
    const pin = await unpack(await issue());
    const latest = await unpack(await hub.app.request(`${base}/guests`, json("POST", input, owner)));
    expect(pin.invite.pinned_version_id).toBe(version);
    expect(pin.shell.startsWith("/g/ahgp_")).toBe(true);
    const list = await hub.app.request(`${base}/guests`, { headers: owner });
    expect(await list.json()).toMatchObject({
      invites: expect.arrayContaining([
        expect.objectContaining({ pinned_version_id: version, pinned_version_number: 2 }),
      ]),
    });
    expect((await createVersion("<p>Internal draft three</p>")).status).toBe(201);
    expect((await hub.app.request(base, json("PATCH", { title: "Confidential title" }, owner))).status).toBe(
      200,
    );
    expect((await issue()).status).toBe(409);
    const meta = await (await hub.app.request(`${pin.api}/item`)).json();
    expect(meta).toMatchObject({ item: { version_id: version, version_number: 2, title: "Launch plan" } });
    const shell = await (await hub.app.request(pin.shell)).text();
    expect(shell).toContain("Pinned v2");
    expect(shell).toContain("Approved copy");
    expect(shell).not.toMatch(/Internal draft three|Confidential title|shouldNotRun/);
    const render = await (await hub.app.request(`${pin.api}/render`)).json();
    expect(render).toMatchObject({ version_id: version, render_mode: "static" });
    expect(JSON.stringify(render)).not.toContain("shouldNotRun");
    expect((await hub.app.request(`${pin.api}/content`)).status).toBe(400);
    expect((await hub.app.request(`${pin.api}/preview`)).status).toBe(400);
    const download = `${pin.api}/content?download=1`;
    expect(await (await hub.app.request(download)).text()).toEqual(content);
    expect(await (await hub.app.request(`${latest.api}/content?download=1`)).text()).toContain(
      "Internal draft three",
    );
    expect(
      (await hub.app.request(`${base}/restore`, json("POST", { version_id: item.current_version_id }, owner)))
        .ok,
    ).toBe(true);
    expect(await (await hub.app.request(download)).text()).toEqual(content);
    expect(await (await hub.app.request(`${latest.api}/content?download=1`)).text()).toContain("First draft");
    expect((await hub.app.request(base, { method: "DELETE", headers: owner })).ok).toBe(true);
    expect((await hub.app.request(download)).status).toBe(404);
  });

  it("still enforces no-download, expiry and in-flight revocation", async () => {
    const { hub, owner, base, approve, issue, version } = await fixture();
    await approve();
    const pin = await unpack(await issue(version, owner, false));
    expect((await hub.app.request(`${pin.api}/content?download=1`)).status).toBe(403);
    await t.handle
      .sql`update guest_invites set expires_at=now()-interval '1 second' where id=${pin.invite.id}`;
    expect((await hub.app.request(pin.shell)).status).toBe(404);
    const another = await unpack(await issue());
    const read = hub.blobs.get.bind(hub.blobs);
    vi.spyOn(hub.blobs, "get").mockImplementationOnce(async (ref) => {
      const bytes = await read(ref);
      const revoked = await hub.app.request(`${base}/guests/${another.invite.id}`, {
        method: "DELETE",
        headers: owner,
      });
      expect(revoked.ok).toBe(true);
      return bytes;
    });
    expect((await hub.app.request(`${another.api}/content?download=1`)).status).toBe(404);
    for (const path of [another.shell, `${another.api}/render`, `${another.api}/item`]) {
      expect((await hub.app.request(path)).status).toBe(404);
    }
  });
});
