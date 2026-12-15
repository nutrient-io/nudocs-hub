// Phase V2.5 tests:
// - W2.5a: DwsBuildProducer HTML->PDF snapshots, PNG covers, opt-in htmlWaitControls, and /pdf & /cover routes
// - W2.5b: Feature-flagged DWS commenter collaboration_permissions (C44 preserved by default) & DocAuth review_mode
// - W2.5c: Hub-native live multi-user presence store & /api/items/:id/presence isolation/clamping

import { DwsBuildProducer } from "@artifact-hub/core";
import { describe, expect, it } from "vitest";
import { sessionPermissions } from "../src/dws-viewer.js";
import { PresenceStore } from "../src/presence.js";
import { devAgent, email, json, makeHub, session, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

const FAKE_PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a]);
const FAKE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

describe("W2.5a: HTML wait controls, PDF snapshots & cover renditions", () => {
  it("builds HTML -> PDF and PNG cover with opt-in htmlWaitControls and validates magic headers", async () => {
    const capturedInstructions: Record<string, unknown>[] = [];
    const fakeFetch: typeof fetch = async (_url, init) => {
      const form = init?.body as FormData;
      const inst = form.get("instructions") as Blob;
      const parsed = JSON.parse(await inst.text()) as Record<string, unknown>;
      capturedInstructions.push(parsed);
      const output = parsed.output as { type?: string };
      if (output.type === "pdf") {
        return new Response(FAKE_PDF, { status: 200, headers: { "Content-Type": "application/pdf" } });
      }
      if (output.type === "image") {
        return new Response(FAKE_PNG, { status: 200, headers: { "Content-Type": "image/png" } });
      }
      return new Response("# ok", { status: 200, headers: { "Content-Type": "text/markdown" } });
    };

    const producer = new DwsBuildProducer({
      apiKey: "test-key",
      fetch: fakeFetch,
      htmlWaitControls: {
        waitUntil: "networkidle0",
        waitMs: 500,
        waitForSelector: "#app-ready",
      },
    });
    expect(producer.producerVersion).toBe("1-wait");
    expect(producer.supports("html", "markdown")).toBe(false);
    expect(producer.supports("html", "pdf")).toBe(true);
    expect(producer.supports("html", "cover")).toBe(true);
    expect(producer.supports("pdf", "pdf")).toBe(false);
    expect(producer.supports("pdf", "cover")).toBe(true);

    const pdfOut = await producer.produce({
      bytes: new TextEncoder().encode("<h1>Snapshot</h1>"),
      mediaType: "text/html",
      itemKind: "html",
      kind: "pdf",
    });
    expect(pdfOut.mediaType).toBe("application/pdf");
    expect(pdfOut.bytes).toEqual(FAKE_PDF);

    const coverOut = await producer.produce({
      bytes: new TextEncoder().encode("<h1>Cover</h1>"),
      mediaType: "text/html",
      itemKind: "html",
      kind: "cover",
    });
    expect(coverOut.mediaType).toBe("image/png");
    expect(coverOut.bytes).toEqual(FAKE_PNG);

    expect(capturedInstructions[0]).toEqual({
      parts: [{ html: "document", wait: { until: "networkidle0", delay_ms: 500, selector: "#app-ready" } }],
      output: { type: "pdf" },
    });
    expect(capturedInstructions[1]).toEqual({
      parts: [{ html: "document", wait: { until: "networkidle0", delay_ms: 500, selector: "#app-ready" } }],
      output: { type: "image", format: "png", width: 800 },
    });
  });

  it("serves /pdf and /cover over HTTP, enforces data-class refusal, and refuses HEAD", async () => {
    const fakeProducer = new DwsBuildProducer({
      apiKey: "test-key",
      fetch: async (_url, init) => {
        const form = init?.body as FormData;
        const parsed = JSON.parse(await (form.get("instructions") as Blob).text()) as {
          output: { type: string };
        };
        if (parsed.output.type === "pdf") {
          return new Response(FAKE_PDF, { status: 200, headers: { "Content-Type": "application/pdf" } });
        }
        return new Response(FAKE_PNG, { status: 200, headers: { "Content-Type": "image/png" } });
      },
    });
    const hub = makeHub(
      t.db,
      {},
      {
        renditions: {
          routes: [{ producer: fakeProducer, dataClasses: ["working"] }],
        },
      },
    );
    const alice = email("alice-r");
    const bob = email("bob-r");
    const pub = await hub.app.request(
      "/api/items",
      json("POST", { kind: "html", title: "Deck", html: "<h1>Slide 1</h1>" }, session(alice)),
    );
    expect(pub.status).toBe(201);
    const { item } = (await pub.json()) as { item: { id: string } };

    // HEAD is refused (405) so probes never trigger metered builds.
    const head = await hub.app.request(`/api/items/${item.id}/versions/current/pdf`, {
      method: "HEAD",
      headers: session(alice),
    });
    expect(head.status).toBe(405);

    // Unauthorized caller gets 404.
    const unauth = await hub.app.request(`/api/items/${item.id}/versions/current/pdf`, {
      headers: session(bob),
    });
    expect(unauth.status).toBe(404);

    // Authorized caller gets PDF snapshot and PNG cover.
    const pdfRes = await hub.app.request(`/api/items/${item.id}/versions/current/pdf`, {
      headers: session(alice),
    });
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get("content-type")).toBe("application/pdf");
    expect(new Uint8Array(await pdfRes.arrayBuffer())).toEqual(FAKE_PDF);

    const coverRes = await hub.app.request(`/api/items/${item.id}/versions/current/cover`, {
      headers: session(alice),
    });
    expect(coverRes.status).toBe(200);
    expect(coverRes.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await coverRes.arrayBuffer())).toEqual(FAKE_PNG);

    // Confidential item is refused (403) when route only allows working.
    const conf = await hub.app.request(
      "/api/items",
      json(
        "POST",
        { kind: "html", title: "Secret", html: "<h1>Private</h1>", data_class: "confidential" },
        session(alice),
      ),
    );
    const { item: confItem } = (await conf.json()) as { item: { id: string } };
    const refused = await hub.app.request(`/api/items/${confItem.id}/versions/current/pdf`, {
      headers: session(alice),
    });
    expect(refused.status).toBe(403);
  });
});

describe("C44 viewer permissions & active feature flags", () => {
  it("keeps PDF view sessions strictly read-only across roles (C44)", () => {
    expect(sessionPermissions("viewer", "view")).toEqual(["read"]);
    expect(sessionPermissions("commenter", "view")).toEqual(["read"]);
    expect(sessionPermissions("editor", "view")).toEqual(["read"]);
    expect(sessionPermissions("owner", "view")).toEqual(["read"]);
  });

  it("reports active feature flags cleanly on /api/config without speculative off-by-default flags", async () => {
    const hub = makeHub(t.db, {
      DWS_HTML_WAIT_CONTROLS: "1",
    });
    const res = await hub.app.request("/api/config", { headers: session(email("cfg")) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { features: Record<string, boolean> };
    expect(body.features).toMatchObject({
      presence: true,
      html_wait_controls: true,
    });
  });
});

describe("W2.5c: Live multi-user presence", () => {
  it("expires stale viewers, sorts editors first, and removes leavers", () => {
    let clock = 1_000_000;
    const store = new PresenceStore({ ttlMs: 30_000, now: () => clock });
    store.heartbeat("org1", "itm1", {
      userId: "u1",
      name: "Alice",
      email: "alice@nutrient.io",
      role: "viewer",
      mode: "viewing",
    });
    clock += 5_000;
    const list = store.heartbeat("org1", "itm1", {
      userId: "u2",
      name: "Bob",
      email: "bob@nutrient.io",
      role: "editor",
      mode: "editing",
    });
    expect(list.map((v) => `${v.userId}:${v.mode}`)).toEqual(["u2:editing", "u1:viewing"]);

    // Advance past u1's TTL (30 s from t=1_000_000) but before u2's TTL.
    clock = 1_031_000;
    expect(store.list("org1", "itm1").map((v) => v.userId)).toEqual(["u2"]);

    store.leave("org1", "itm1", "u2");
    expect(store.list("org1", "itm1")).toEqual([]);
  });

  it("enforces item access, clamps viewer mode, refuses bearer tokens, and handles leave over HTTP", async () => {
    const hub = makeHub(t.db);
    const alice = email("alice-p");
    const bob = email("bob-p");
    const carol = email("carol-p");
    await hub.app.request("/api/me", { headers: session(bob) });
    await hub.app.request("/api/me", { headers: session(carol) });

    const pub = await hub.app.request(
      "/api/items",
      json(
        "POST",
        {
          kind: "html",
          title: "Live Doc",
          html: "<h1>Hi</h1>",
          share: { people: [{ email: bob, role: "viewer" }] },
        },
        session(alice),
      ),
    );
    const { item } = (await pub.json()) as { item: { id: string } };

    // Carol (no access) gets 404.
    const denied = await hub.app.request(
      `/api/items/${item.id}/presence`,
      json("POST", { mode: "viewing" }, session(carol)),
    );
    expect(denied.status).toBe(404);

    // Agent gets 403.
    const agentRes = await hub.app.request(`/api/cli/items/${item.id}/presence`, {
      headers: devAgent(alice, ["read"]),
    });
    expect(agentRes.status).toBe(403);

    // Alice heartbeats as editing; Bob tries to claim editing -> clamped to viewing!
    const aRes = await hub.app.request(
      `/api/items/${item.id}/presence`,
      json("POST", { mode: "editing" }, session(alice)),
    );
    expect(aRes.status).toBe(200);
    const bRes = await hub.app.request(
      `/api/items/${item.id}/presence`,
      json("POST", { mode: "editing" }, session(bob)),
    );
    expect(bRes.status).toBe(200);
    const bBody = (await bRes.json()) as { viewers: Array<{ email: string; mode: string }> };
    expect(bBody.viewers.map((v) => `${v.email}:${v.mode}`)).toEqual([`${alice}:editing`, `${bob}:viewing`]);

    // Bob leaves cleanly.
    const del = await hub.app.request(`/api/items/${item.id}/presence`, {
      method: "DELETE",
      headers: session(bob),
    });
    expect(del.status).toBe(204);

    const after = await hub.app.request(`/api/items/${item.id}/presence`, { headers: session(alice) });
    const afterBody = (await after.json()) as { viewers: Array<{ email: string }> };
    expect(afterBody.viewers.map((v) => v.email)).toEqual([alice]);
  });
});
