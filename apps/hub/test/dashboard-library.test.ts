// Sign-In Home Dashboard (`GET /api/dashboard`) and server-side Library
// `scope`, `sort`, `dir`, keyset pagination, and opt-in `?include=summary` (C6 & C49 invariants).

import { describe, expect, it } from "vitest";
import { devAgent, email, json, makeHub, PDF_BYTES, session, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

const blob = (bytes: Uint8Array) => new Blob([bytes as Uint8Array<ArrayBuffer>]);

describe("server-side library scope, sort, pagination, and opt-in summary", () => {
  it("keeps bare GET /api/items free of comments/review (C49) and attaches both with ?include=summary", async () => {
    const hub = makeHub(t.db);
    const alice = email("alice");
    const bob = email("bob");
    await hub.app.request("/api/me", { headers: session(bob) });

    const pub = await hub.app.request(
      "/api/items",
      json(
        "POST",
        {
          kind: "html",
          title: "Launch Brief",
          html: "<h1>Brief</h1>",
          share: { people: [{ email: bob, role: "commenter" }] },
        },
        session(alice),
      ),
    );
    expect(pub.status).toBe(201);
    const { item } = (await pub.json()) as { item: { id: string } };

    // Bob leaves an open comment and Alice requests Bob's approval.
    const commentRes = await hub.app.request(
      `/api/items/${item.id}/comments`,
      json("POST", { body: "SECRET_COMMENT_BODY_NEVER_ON_LIST" }, session(bob)),
    );
    expect(commentRes.status).toBe(201);
    const reqRes = await hub.app.request(
      `/api/items/${item.id}/approvals`,
      json("POST", { email: bob }, session(alice)),
    );
    expect(reqRes.status).toBe(201);

    // Bare list: C49 says no comments or review fields unless requested.
    const bare = await hub.app.request("/api/items", { headers: session(alice) });
    expect(bare.status).toBe(200);
    const bareBody = (await bare.json()) as { items: Record<string, unknown>[] };
    expect(bareBody.items).toHaveLength(1);
    expect("comments" in (bareBody.items[0] ?? {})).toBe(false);
    expect("review" in (bareBody.items[0] ?? {})).toBe(false);

    // Opt-in summary for Alice (owner): sees 1 open thread, 1 waiting thread (Bob wrote it), 1 pending approval (for Bob, not Alice).
    const aliceSummary = await hub.app.request("/api/items?include=summary", { headers: session(alice) });
    expect(aliceSummary.status).toBe(200);
    const aliceBody = (await aliceSummary.json()) as {
      items: {
        id: string;
        comments?: { threads: number; open_threads: number };
        review?: {
          pending_approval_for_me: boolean;
          pending_approvals: number;
          approved_approvals: number;
          changes_requested_approvals: number;
          waiting_threads_for_me: number;
        };
      }[];
    };
    expect(aliceBody.items[0]).toMatchObject({
      id: item.id,
      comments: { threads: 1, open_threads: 1 },
      review: {
        pending_approval_for_me: false,
        pending_approvals: 1,
        approved_approvals: 0,
        changes_requested_approvals: 0,
        waiting_threads_for_me: 1,
      },
    });
    expect(JSON.stringify(aliceBody)).not.toContain("SECRET_COMMENT_BODY_NEVER_ON_LIST");

    // Opt-in summary for Bob (reviewer & thread author): pending_approval_for_me = true, waiting_threads_for_me = 0 (Bob wrote the comment).
    const bobSummary = await hub.app.request("/api/items?include=summary", { headers: session(bob) });
    expect(bobSummary.status).toBe(200);
    const bobBody = (await bobSummary.json()) as { items: typeof aliceBody.items };
    expect(bobBody.items[0]?.review).toEqual({
      pending_approval_for_me: true,
      pending_approvals: 1,
      approved_approvals: 0,
      changes_requested_approvals: 0,
      waiting_threads_for_me: 0,
    });
  });

  it("paginates server-side sort (title, kind, updated_at) without duplicates or skips and rejects mismatched cursors", async () => {
    const hub = makeHub(t.db);
    const alice = email("alice");
    const headers = session(alice);

    const publish = async (title: string, kind: "html" | "pdf") => {
      if (kind === "html") {
        const res = await hub.app.request(
          "/api/items",
          json("POST", { kind: "html", title, html: `<h1>${title}</h1>` }, headers),
        );
        expect(res.status).toBe(201);
        return ((await res.json()) as { item: { id: string } }).item.id;
      }
      const form = new FormData();
      form.set("kind", "pdf");
      form.set("title", title);
      form.set("file", blob(PDF_BYTES), "doc.pdf");
      const res = await hub.app.request("/api/items", { method: "POST", headers, body: form });
      expect(res.status).toBe(201);
      return ((await res.json()) as { item: { id: string } }).item.id;
    };

    await publish("Delta Memo", "html");
    await publish("alpha Plan", "pdf");
    await publish("Charlie Brief", "html");
    await publish("Bravo Spec", "pdf");
    await publish("Echo Notes", "html");

    // Walk all pages sorted by title asc with limit=2.
    const seenTitles: string[] = [];
    let cursor: string | null = null;
    let firstCursor: string | null = null;
    for (let page = 0; page < 5; page++) {
      const qs = new URLSearchParams({ limit: "2", sort: "title", dir: "asc" });
      if (cursor) qs.set("cursor", cursor);
      const res = await hub.app.request(`/api/items?${qs.toString()}`, { headers });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { items: { title: string }[]; next_cursor: string | null };
      seenTitles.push(...body.items.map((i) => i.title));
      if (!firstCursor && body.next_cursor) firstCursor = body.next_cursor;
      cursor = body.next_cursor;
      if (!cursor) break;
    }
    expect(seenTitles).toEqual(["alpha Plan", "Bravo Spec", "Charlie Brief", "Delta Memo", "Echo Notes"]);

    // Walk all pages sorted by title desc with limit=2.
    const descTitles: string[] = [];
    cursor = null;
    for (let page = 0; page < 5; page++) {
      const qs = new URLSearchParams({ limit: "2", sort: "title", dir: "desc" });
      if (cursor) qs.set("cursor", cursor);
      const res = await hub.app.request(`/api/items?${qs.toString()}`, { headers });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { items: { title: string }[]; next_cursor: string | null };
      descTitles.push(...body.items.map((i) => i.title));
      cursor = body.next_cursor;
      if (!cursor) break;
    }
    expect(descTitles).toEqual(["Echo Notes", "Delta Memo", "Charlie Brief", "Bravo Spec", "alpha Plan"]);

    // Using a title/asc cursor on a kind/asc request is rejected with 400.
    expect(firstCursor).toBeTruthy();
    const mismatch = await hub.app.request(
      `/api/items?limit=2&sort=kind&dir=asc&cursor=${encodeURIComponent(firstCursor ?? "")}`,
      { headers },
    );
    expect(mismatch.status).toBe(400);
  });

  it("enforces scope=owned|shared|review across roles and clears review once acted on", async () => {
    const hub = makeHub(t.db);
    const alice = email("alice");
    const bob = email("bob");
    const carol = email("carol");
    await hub.app.request("/api/me", { headers: session(bob) });
    await hub.app.request("/api/me", { headers: session(carol) });

    // Alice owns item A (shared with Bob as commenter and Carol as viewer).
    const pubA = await hub.app.request(
      "/api/items",
      json(
        "POST",
        {
          kind: "html",
          title: "Alice Owned",
          html: "<h1>A</h1>",
          share: {
            people: [
              { email: bob, role: "commenter" },
              { email: carol, role: "viewer" },
            ],
          },
        },
        session(alice),
      ),
    );
    const itemA = ((await pubA.json()) as { item: { id: string } }).item.id;

    // Bob owns item B (shared with Alice as viewer).
    const pubB = await hub.app.request(
      "/api/items",
      json(
        "POST",
        {
          kind: "html",
          title: "Bob Owned",
          html: "<h1>B</h1>",
          share: { people: [{ email: alice, role: "viewer" }] },
        },
        session(bob),
      ),
    );
    const itemB = ((await pubB.json()) as { item: { id: string } }).item.id;

    // Owned vs Shared scopes for Alice.
    const owned = (await (
      await hub.app.request("/api/items?scope=owned", { headers: session(alice) })
    ).json()) as {
      items: { id: string }[];
    };
    expect(owned.items.map((i) => i.id)).toEqual([itemA]);

    const shared = (await (
      await hub.app.request("/api/items?scope=shared", { headers: session(alice) })
    ).json()) as {
      items: { id: string }[];
    };
    expect(shared.items.map((i) => i.id)).toEqual([itemB]);

    // Bob comments on item A -> Alice (owner) sees it in scope=review, Carol (viewer) does NOT!
    const threadRes = await hub.app.request(
      `/api/items/${itemA}/comments`,
      json("POST", { body: "Can we tighten section 2?" }, session(bob)),
    );
    expect(threadRes.status).toBe(201);
    const { thread } = (await threadRes.json()) as { thread: { id: string } };

    const aliceReview1 = (await (
      await hub.app.request("/api/items?scope=review", { headers: session(alice) })
    ).json()) as { items: { id: string }[] };
    expect(aliceReview1.items.map((i) => i.id)).toEqual([itemA]);

    const carolReview1 = (await (
      await hub.app.request("/api/items?scope=review", { headers: session(carol) })
    ).json()) as { items: { id: string }[] };
    expect(carolReview1.items).toEqual([]);

    // Requesting Carol's formal approval puts item A in Carol's review queue (even as viewer).
    const carolReq = await hub.app.request(
      `/api/items/${itemA}/approvals`,
      json("POST", { email: carol }, session(alice)),
    );
    expect(carolReq.status).toBe(201);
    const carolReview2 = (await (
      await hub.app.request("/api/items?scope=review", { headers: session(carol) })
    ).json()) as { items: { id: string }[] };
    expect(carolReview2.items.map((i) => i.id)).toEqual([itemA]);

    // Alice replies in person -> thread is no longer waiting on Alice, now waiting on Bob!
    const replyRes = await hub.app.request(
      `/api/items/${itemA}/comments/${thread.id}/replies`,
      json("POST", { body: "Tightened!" }, session(alice)),
    );
    expect(replyRes.status).toBe(201);

    const aliceReview2 = (await (
      await hub.app.request("/api/items?scope=review", { headers: session(alice) })
    ).json()) as { items: { id: string }[] };
    expect(aliceReview2.items).toEqual([]);

    const bobReview = (await (
      await hub.app.request("/api/items?scope=review", { headers: session(bob) })
    ).json()) as { items: { id: string }[] };
    expect(bobReview.items.map((i) => i.id)).toEqual([itemA]);

    // Alice's own delegated agent commenting on item A counts as waiting on Alice in person!
    const aliceAgent = devAgent(alice, ["read", "comment"]);
    const agentComment = await hub.app.request(
      `/api/cli/items/${itemA}/comments`,
      json("POST", { body: "Drafted follow-up from agent" }, aliceAgent),
    );
    expect(agentComment.status).toBe(201);

    const aliceReview3 = (await (
      await hub.app.request("/api/items?scope=review", { headers: session(alice) })
    ).json()) as { items: { id: string }[] };
    expect(aliceReview3.items.map((i) => i.id)).toEqual([itemA]);
  });
});

describe("GET /api/dashboard", () => {
  it("groups approvals, waiting threads, and unapproved HTML capabilities while upholding C6 and C49", async () => {
    const hub = makeHub(t.db);
    const alice = email("alice");
    const bob = email("bob");
    await hub.app.request("/api/me", { headers: session(bob) });

    // 1. Alice publishes an HTML item declaring `state` capability (unapproved by default).
    const capPub = await hub.app.request(
      "/api/items",
      json(
        "POST",
        {
          kind: "html",
          title: "Interactive Tracker",
          html: "<h1>Tracker</h1>",
          capabilities: ["state"],
        },
        session(alice),
      ),
    );
    expect(capPub.status).toBe(201);
    const capItemId = ((await capPub.json()) as { item: { id: string } }).item.id;

    // 2. Bob publishes an item shared with Alice (commenter), leaves a comment with quote, and requests Alice's sign-off.
    const sharedPub = await hub.app.request(
      "/api/items",
      json(
        "POST",
        {
          kind: "html",
          title: "Q4 Architecture Review",
          html: "<h1>Q4 Architecture</h1>",
          share: { people: [{ email: alice, role: "commenter" }] },
        },
        session(bob),
      ),
    );
    expect(sharedPub.status).toBe(201);
    const sharedItemId = ((await sharedPub.json()) as { item: { id: string } }).item.id;

    const cRes = await hub.app.request(
      `/api/items/${sharedItemId}/comments`,
      json(
        "POST",
        {
          body: "PRIVATE_DASHBOARD_COMMENT_TEXT",
          quote: "PRIVATE_DASHBOARD_QUOTE_TEXT",
        },
        session(bob),
      ),
    );
    expect(cRes.status).toBe(201);
    const appRes = await hub.app.request(
      `/api/items/${sharedItemId}/approvals`,
      json("POST", { email: alice }, session(bob)),
    );
    expect(appRes.status).toBe(201);

    // 3. Bob publishes an org-link-only item (NOT explicitly shared with Alice) — must NEVER appear on Alice's dashboard.
    const orgOnlyPub = await hub.app.request(
      "/api/items",
      json(
        "POST",
        {
          kind: "html",
          title: "Org Link Only Secret",
          html: "<h1>Org only</h1>",
          share: { organisation: "commenter" },
        },
        session(bob),
      ),
    );
    expect(orgOnlyPub.status).toBe(201);
    const orgOnlyId = ((await orgOnlyPub.json()) as { item: { id: string } }).item.id;
    await hub.app.request(
      `/api/items/${orgOnlyId}/comments`,
      json("POST", { body: "Should never surface to Alice" }, session(bob)),
    );

    // Inspect Alice's dashboard.
    const dashRes = await hub.app.request("/api/dashboard", { headers: session(alice) });
    expect(dashRes.status).toBe(200);
    const rawText = await dashRes.text();

    // Zero raw comment bodies or quotes on unaudited dashboard reads.
    expect(rawText).not.toContain("PRIVATE_DASHBOARD_COMMENT_TEXT");
    expect(rawText).not.toContain("PRIVATE_DASHBOARD_QUOTE_TEXT");
    // Org-link-only item never enumerated.
    expect(rawText).not.toContain(orgOnlyId);
    expect(rawText).not.toContain("Org Link Only Secret");

    const dash = JSON.parse(rawText) as {
      counts: {
        review_items: number;
        pending_approvals: number;
        waiting_threads: number;
        unapproved_capabilities: number;
      };
      review_items: {
        item: { id: string; title: string };
        pending_approval: { id: string; version_number: number } | null;
        waiting_threads: {
          thread_id: string;
          version_number: number;
          comment_count: number;
          reopened: boolean;
        }[];
        waiting_thread_count: number;
        unapproved_capabilities: number;
      }[];
      recent_items: { id: string }[];
    };

    expect(dash.counts).toEqual({
      review_items: 2,
      pending_approvals: 1,
      waiting_threads: 1,
      unapproved_capabilities: 1,
    });
    expect(dash.review_items.map((r) => r.item.id).sort()).toEqual([capItemId, sharedItemId].sort());

    const sharedEntry = dash.review_items.find((r) => r.item.id === sharedItemId);
    expect(sharedEntry?.pending_approval).toMatchObject({ version_number: 1 });
    expect(sharedEntry?.waiting_thread_count).toBe(1);
    expect(sharedEntry?.waiting_threads).toHaveLength(1);
    expect(sharedEntry?.waiting_threads[0]).toMatchObject({
      version_number: 1,
      comment_count: 1,
      reopened: false,
    });

    const capEntry = dash.review_items.find((r) => r.item.id === capItemId);
    expect(capEntry?.unapproved_capabilities).toBe(1);

    // Recent items contains only Alice's visible items (capItemId and sharedItemId), never orgOnlyId.
    expect(dash.recent_items.map((i) => i.id).sort()).toEqual([capItemId, sharedItemId].sort());

    // Approving the capability removes Interactive Tracker from review_items.
    const capApprove = await hub.app.request(
      `/api/items/${capItemId}/capabilities`,
      json("PUT", { approve: ["state"] }, session(alice)),
    );
    expect(capApprove.status).toBe(200);

    const dashAfter = (await (
      await hub.app.request("/api/dashboard", { headers: session(alice) })
    ).json()) as typeof dash;
    expect(dashAfter.counts.unapproved_capabilities).toBe(0);
    expect(dashAfter.counts.review_items).toBe(1);
    expect(dashAfter.review_items.map((r) => r.item.id)).toEqual([sharedItemId]);
  });
});
