// N19 / ART-16 tests:
// - GET /api/items/:id/versions/:versionId/cover?cached=1 (204 without calling producer; 200 once ready)
// - Batched has_cover boolean on GET /api/items
// - Fire-and-forget async /cover pre-warming on publish & update routed through RenditionBuilds
// - D20 / C2 data-class enforcement: disallowed confidential and customer items never touch producer

import {
  DwsBuildProducer,
  type RenditionInput,
  type RenditionOutput,
  type RenditionProducer,
} from "@artifact-hub/core";
import { describe, expect, it } from "vitest";
import { RenditionBuilds } from "../src/rendition-builds.js";
import { email, json, makeHub, session, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

const FAKE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

async function waitUntil(check: () => Promise<boolean> | boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timed out waiting for condition");
}

describe("N19: cached /cover reads, has_cover list flag & async cover pre-warming", () => {
  it("returns 204 with Cache-Control: private, max-age=30 on ?cached=1 without calling producer, and serves 200 once ready", async () => {
    let buildCalls = 0;
    const producer = new DwsBuildProducer({
      apiKey: "test-key",
      fetch: async () => {
        buildCalls += 1;
        return new Response(FAKE_PNG, { status: 200, headers: { "Content-Type": "image/png" } });
      },
    });
    const alice = email("alice-cached");
    const bob = email("bob-cached");

    // Hub with NO cover route configured: publish does not pre-warm.
    const orgEnv = { ORG_NAME: "cover-cached-org" };
    const hubNoCover = makeHub(t.db, orgEnv);
    const pub = await hubNoCover.app.request(
      "/api/items",
      json("POST", { kind: "html", title: "Uncached Slide", html: "<h1>Slide</h1>" }, session(alice)),
    );
    expect(pub.status).toBe(201);
    const { item, version } = (await pub.json()) as { item: { id: string }; version: { id: string } };

    // GET /api/items reports has_cover: false.
    const list1 = await hubNoCover.app.request("/api/items", { headers: session(alice) });
    expect(list1.status).toBe(200);
    const list1Body = (await list1.json()) as { items: Array<{ id: string; has_cover: boolean }> };
    expect(list1Body.items.find((i) => i.id === item.id)?.has_cover).toBe(false);

    // Now mount a hub with the DWS producer configured, sharing the same org, DB + blobs.
    const hubWithCover = makeHub(t.db, orgEnv, {
      blobs: hubNoCover.blobs,
      renditions: {
        routes: [{ producer, dataClasses: ["working"] }],
      },
    });

    // Invalid ?cached param is refused with 400 (never silently falls through to metered build).
    const badParam = await hubWithCover.app.request(
      `/api/items/${item.id}/versions/${version.id}/cover?cached=true`,
      { headers: session(alice) },
    );
    expect(badParam.status).toBe(400);
    expect(buildCalls).toBe(0);

    // Unauthorized user gets 404 on ?cached=1.
    const unauth = await hubWithCover.app.request(
      `/api/items/${item.id}/versions/${version.id}/cover?cached=1`,
      { headers: session(bob) },
    );
    expect(unauth.status).toBe(404);
    expect(buildCalls).toBe(0);

    // Authorized user on ?cached=1 gets 204 No Content with zero producer calls!
    const miss = await hubWithCover.app.request(
      `/api/items/${item.id}/versions/${version.id}/cover?cached=1`,
      { headers: session(alice) },
    );
    expect(miss.status).toBe(204);
    expect(miss.headers.get("cache-control")).toBe("private, max-age=30");
    expect(buildCalls).toBe(0);

    // Explicit non-cached /cover builds the cover once.
    const built = await hubWithCover.app.request(`/api/items/${item.id}/versions/${version.id}/cover`, {
      headers: session(alice),
    });
    expect(built.status).toBe(200);
    expect(built.headers.get("content-type")).toBe("image/png");
    expect(built.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(buildCalls).toBe(1);

    // Subsequent ?cached=1 returns 200 image/png with zero additional producer calls, even on the hub without routes!
    const hit = await hubNoCover.app.request(`/api/items/${item.id}/versions/${version.id}/cover?cached=1`, {
      headers: session(alice),
    });
    expect(hit.status).toBe(200);
    expect(hit.headers.get("content-type")).toBe("image/png");
    expect(hit.headers.get("cache-control")).toBe("no-store");
    expect(hit.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(Buffer.from(await hit.arrayBuffer())).toEqual(FAKE_PNG);
    expect(buildCalls).toBe(1);

    // GET /api/items now reports has_cover: true.
    const list2 = await hubNoCover.app.request("/api/items", { headers: session(alice) });
    const list2Body = (await list2.json()) as { items: Array<{ id: string; has_cover: boolean }> };
    expect(list2Body.items.find((i) => i.id === item.id)?.has_cover).toBe(true);
  });

  it("pre-warms covers asynchronously on publish and update without blocking responses and respects data-class allowlists", async () => {
    let releaseBuild: (() => void) | null = null;
    const calledPayloads: string[] = [];
    const producer: RenditionProducer = {
      producer: "fake_async_cover",
      producerVersion: "1",
      external: true,
      supports: (_itemKind, kind) => kind === "cover",
      async produce(input: RenditionInput): Promise<RenditionOutput> {
        calledPayloads.push(new TextDecoder().decode(input.bytes));
        if (releaseBuild) {
          await new Promise<void>((resolve) => {
            const done = releaseBuild;
            releaseBuild = null;
            void done;
            // Wait until the test unblocks via gate.
            gatePromise.then(resolve);
          });
        }
        return { bytes: new Uint8Array(FAKE_PNG), mediaType: "image/png" };
      },
    };
    let resolveGate = () => {};
    const gatePromise = new Promise<void>((r) => {
      resolveGate = r;
    });
    releaseBuild = resolveGate;

    const builds = new RenditionBuilds();
    const hub = makeHub(
      t.db,
      { ALLOW_CUSTOMER_DATA_CLASS: "1" },
      {
        renditions: {
          // Even if a misconfigured route mistakenly included "customer", pre-warm MUST strip it.
          routes: [{ producer, dataClasses: ["working", "customer"] }],
          builds,
        },
      },
    );
    const alice = email("alice-prewarm");

    // 1. Publishing a working item returns 201 immediately while the cover build is still blocked!
    const pub = await hub.app.request(
      "/api/items",
      json("POST", { kind: "html", title: "Working Deck", html: "<h1>WORKING_V1</h1>" }, session(alice)),
    );
    expect(pub.status).toBe(201);
    const { item, version: v1 } = (await pub.json()) as { item: { id: string }; version: { id: string } };

    // Wait until background pre-warm starts calling the producer.
    await waitUntil(() => calledPayloads.includes("<h1>WORKING_V1</h1>"));
    expect(builds.inFlight).toBe(1);

    // While pending, ?cached=1 returns 204 and has_cover is still false.
    const pendingRes = await hub.app.request(`/api/items/${item.id}/versions/${v1.id}/cover?cached=1`, {
      headers: session(alice),
    });
    expect(pendingRes.status).toBe(204);

    // Release the producer and wait for pre-warm to settle.
    resolveGate();
    await waitUntil(() => builds.inFlight === 0);

    // Now has_cover is true and ?cached=1 returns 200 image/png!
    const listAfterV1 = await hub.app.request("/api/items", { headers: session(alice) });
    const listAfterV1Body = (await listAfterV1.json()) as {
      items: Array<{ id: string; has_cover: boolean }>;
    };
    expect(listAfterV1Body.items.find((i) => i.id === item.id)?.has_cover).toBe(true);
    const hitV1 = await hub.app.request(`/api/items/${item.id}/versions/${v1.id}/cover?cached=1`, {
      headers: session(alice),
    });
    expect(hitV1.status).toBe(200);

    // 2. Updating the working item pre-warms v2 asynchronously as well.
    const upd = await hub.app.request(
      `/api/items/${item.id}/versions`,
      json("POST", { kind: "html", html: "<h1>WORKING_V2</h1>", message: "v2" }, session(alice)),
    );
    expect(upd.status).toBe(201);
    const { version: v2 } = (await upd.json()) as { version: { id: string } };
    await waitUntil(() => builds.inFlight === 0 && calledPayloads.includes("<h1>WORKING_V2</h1>"));
    const hitV2 = await hub.app.request(`/api/items/${item.id}/versions/${v2.id}/cover?cached=1`, {
      headers: session(alice),
    });
    expect(hitV2.status).toBe(200);

    // 3. Confidential item (not in allowlist) NEVER triggers pre-warm!
    const conf = await hub.app.request(
      "/api/items",
      json(
        "POST",
        {
          kind: "html",
          title: "Confidential Doc",
          html: "<h1>CONFIDENTIAL_SECRET</h1>",
          data_class: "confidential",
        },
        session(alice),
      ),
    );
    expect(conf.status).toBe(201);
    const { item: confItem } = (await conf.json()) as { item: { id: string } };
    expect(builds.inFlight).toBe(0);

    // 4. Customer item NEVER triggers pre-warm (even though the test route listed "customer")!
    const cust = await hub.app.request(
      "/api/items",
      json(
        "POST",
        {
          kind: "html",
          title: "Customer Doc",
          html: "<h1>CUSTOMER_SECRET</h1>",
          data_class: "customer",
        },
        session(alice),
      ),
    );
    expect(cust.status).toBe(201);
    const { item: custItem } = (await cust.json()) as { item: { id: string } };
    expect(builds.inFlight).toBe(0);

    // Wait a tick to ensure nothing asynchronously dispatches for confidential/customer.
    await new Promise((r) => setTimeout(r, 50));
    expect(calledPayloads).toEqual(["<h1>WORKING_V1</h1>", "<h1>WORKING_V2</h1>"]);

    const listAll = await hub.app.request("/api/items", { headers: session(alice) });
    const listAllBody = (await listAll.json()) as { items: Array<{ id: string; has_cover: boolean }> };
    expect(listAllBody.items.find((i) => i.id === confItem.id)?.has_cover).toBe(false);
    expect(listAllBody.items.find((i) => i.id === custItem.id)?.has_cover).toBe(false);
  });

  it("catches and logs producer failures during pre-warm without failing publish, and drains cleanly on shutdown", async () => {
    const warnings: string[] = [];
    const failingProducer: RenditionProducer = {
      producer: "fake_fail_cover",
      producerVersion: "1",
      external: true,
      supports: (_itemKind, kind) => kind === "cover",
      async produce() {
        throw new Error("SENSITIVE_PRODUCER_BODY_DO_NOT_LOG");
      },
    };
    const builds = new RenditionBuilds();
    const hub = makeHub(
      t.db,
      {},
      {
        log: {
          warn: (msg) => warnings.push(String(msg)),
          error: () => {},
        },
        renditions: {
          routes: [{ producer: failingProducer, dataClasses: ["working"] }],
          builds,
        },
      },
    );
    const alice = email("alice-fail-prewarm");
    const pub = await hub.app.request(
      "/api/items",
      json("POST", { kind: "html", title: "Fails Cover", html: "<h1>Test</h1>" }, session(alice)),
    );
    expect(pub.status).toBe(201);
    const { item } = (await pub.json()) as { item: { id: string } };
    await builds.drain(2_000, 1_000);
    // Producer error is recorded cleanly as failed attempt; publish succeeded and never leaked raw error body.
    expect(warnings.every((w) => !w.includes("SENSITIVE_PRODUCER_BODY_DO_NOT_LOG"))).toBe(true);
    const coverRes = await hub.app.request(`/api/items/${item.id}/versions/current/cover?cached=1`, {
      headers: session(alice),
    });
    expect(coverRes.status).toBe(204);
  });

  it("bounds concurrent background cover pre-warm builds and skips excess bursts gracefully", async () => {
    const releases: Array<() => void> = [];
    const seenPayloads: string[] = [];
    const producer: RenditionProducer = {
      producer: "fake_bounded_cover",
      producerVersion: "1",
      external: true,
      supports: (_itemKind, kind) => kind === "cover",
      async produce(input: RenditionInput): Promise<RenditionOutput> {
        seenPayloads.push(new TextDecoder().decode(input.bytes));
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        return { bytes: new Uint8Array(FAKE_PNG), mediaType: "image/png" };
      },
    };
    const builds = new RenditionBuilds();
    const hub = makeHub(
      t.db,
      {},
      {
        renditions: {
          routes: [{ producer, dataClasses: ["working"] }],
          builds,
        },
      },
    );
    const alice = email("alice-bounded");

    // Publish 3 items back-to-back while the first 2 background builds stay blocked:
    // the 3rd must skip pre-warming (cap = 2) without blocking publish.
    for (const n of [1, 2, 3]) {
      const res = await hub.app.request(
        "/api/items",
        json("POST", { kind: "html", title: `Burst ${n}`, html: `<h1>BURST_${n}</h1>` }, session(alice)),
      );
      expect(res.status).toBe(201);
    }
    await waitUntil(() => releases.length === 2);
    expect(builds.backgroundInFlight).toBe(2);
    expect([...seenPayloads].sort()).toEqual(["<h1>BURST_1</h1>", "<h1>BURST_2</h1>"]);

    // Release both in-flight builds and verify a subsequent publish pre-warms again once slots are free.
    for (const release of releases.splice(0)) release();
    await waitUntil(() => builds.backgroundInFlight === 0);

    const res4 = await hub.app.request(
      "/api/items",
      json("POST", { kind: "html", title: "Burst 4", html: "<h1>BURST_4</h1>" }, session(alice)),
    );
    expect(res4.status).toBe(201);
    await waitUntil(() => releases.length === 1);
    for (const release of releases.splice(0)) release();
    await waitUntil(() => builds.backgroundInFlight === 0);
    expect([...seenPayloads].sort()).toEqual(["<h1>BURST_1</h1>", "<h1>BURST_2</h1>", "<h1>BURST_4</h1>"]);
  });

  it("skips automatic cover pre-warming for static confidential HTML until owner opts into interactive mode (C10)", async () => {
    const calledPayloads: string[] = [];
    const producer: RenditionProducer = {
      producer: "fake_c10_cover",
      producerVersion: "1",
      external: true,
      supports: (_itemKind, kind) => kind === "cover",
      async produce(input: RenditionInput): Promise<RenditionOutput> {
        calledPayloads.push(new TextDecoder().decode(input.bytes));
        return { bytes: new Uint8Array(FAKE_PNG), mediaType: "image/png" };
      },
    };
    const builds = new RenditionBuilds();
    const hub = makeHub(
      t.db,
      {},
      {
        renditions: {
          // Even when confidential is allowed for DWS renditions, static HTML must not be auto-rendered.
          routes: [{ producer, dataClasses: ["working", "confidential"] }],
          builds,
        },
      },
    );
    const alice = email("alice-c10");

    // 1. Confidential HTML defaults to static mode (htmlInteractive = false) -> NO cover pre-warm!
    const pub = await hub.app.request(
      "/api/items",
      json(
        "POST",
        {
          kind: "html",
          title: "Confidential Static HTML",
          html: "<h1>STATIC_V1</h1><script>evil()</script>",
          data_class: "confidential",
        },
        session(alice),
      ),
    );
    expect(pub.status).toBe(201);
    const { item } = (await pub.json()) as { item: { id: string } };
    expect(builds.inFlight).toBe(0);

    // Updating while still static also skips pre-warm.
    const upd1 = await hub.app.request(
      `/api/items/${item.id}/versions`,
      json("POST", { kind: "html", html: "<h1>STATIC_V2</h1>" }, session(alice)),
    );
    expect(upd1.status).toBe(201);
    expect(builds.inFlight).toBe(0);
    await new Promise((r) => setTimeout(r, 40));
    expect(calledPayloads).toEqual([]);

    // 2. Once the owner explicitly opts into interactive mode, subsequent updates may pre-warm.
    const optIn = await hub.app.request(
      `/api/items/${item.id}/render-mode`,
      json("PUT", { interactive: true }, session(alice)),
    );
    expect(optIn.status).toBe(200);

    const upd2 = await hub.app.request(
      `/api/items/${item.id}/versions`,
      json("POST", { kind: "html", html: "<h1>INTERACTIVE_V3</h1>" }, session(alice)),
    );
    expect(upd2.status).toBe(201);
    await waitUntil(() => builds.inFlight === 0 && calledPayloads.includes("<h1>INTERACTIVE_V3</h1>"));
    expect(calledPayloads).toEqual(["<h1>INTERACTIVE_V3</h1>"]);
  });
});
