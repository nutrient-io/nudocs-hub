// The Markdown rendition through `get` (slice 5): MCP `get`, the HTTP route
// `/api/items/:id/versions/:versionId/markdown` and their audit rows, end to end against a real
// Postgres, with a fake producer in place of DWS. The store itself (single flight, backoff,
// leases) is tested in packages/core/test/renditions.test.ts.

import {
  connect as connectDb,
  type RenditionInput,
  type RenditionKind,
  type RenditionOutput,
  type RenditionProducer,
  RenditionProducerError,
} from "@artifact-hub/core";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import postgres from "postgres";
import { describe, expect, it, vi } from "vitest";
import { RENDITION_TEXT_CAUTION } from "../src/mcp.js";
import type { RenditionRoute, RenditionsContext } from "../src/ops.js";
import { RenditionBuilds } from "../src/rendition-builds.js";
import { devAgent, email, type Hub, makeHub, PDF_BYTES, session, useTestDatabase } from "./helpers.js";

import { nativeMcpHeaders, nativeMcpRequest } from "./mcp-client.js";

const t = useTestDatabase();

// biome-ignore lint/suspicious/noExplicitAny: tool results are JSON read back from the wire
type Json = any;

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Turns HTML into "Markdown" by prefixing it; counts its calls; can be held or made to fail. */
class FakeProducer implements RenditionProducer {
  readonly producerVersion = "1";
  calls = 0;
  /** When set, produce waits for it before answering. */
  gate: Promise<void> | null = null;
  /** When set, produce throws it. */
  failWith: Error | null = null;
  /** Resolves when produce is first called. */
  started: Promise<void>;
  #markStarted = () => {};
  constructor(
    readonly producer: string,
    private readonly kinds: readonly string[] = ["html"],
  ) {
    this.started = new Promise<void>((r) => {
      this.#markStarted = r;
    });
  }
  supports(itemKind: string, kind: RenditionKind): boolean {
    return kind === "markdown" && this.kinds.includes(itemKind);
  }
  async produce(input: RenditionInput): Promise<RenditionOutput> {
    this.calls++;
    this.#markStarted();
    if (this.gate) await this.gate;
    if (this.failWith) throw this.failWith;
    return {
      bytes: enc.encode(`# Rendered\n\n${dec.decode(input.bytes)}`),
      mediaType: "text/markdown; charset=utf-8",
    };
  }
}

/** A unique producer name per test, so no two tests share rendition rows. */
let n = 0;
const producerName = (what: string) => `fake_${what}_${process.pid}_${++n}`;

function hubWith(
  producer: RenditionProducer | null,
  extra: { dataClasses?: RenditionRoute["dataClasses"]; waitMs?: number; builds?: RenditionBuilds } = {},
  env = {},
): Hub {
  const renditions: RenditionsContext | undefined = producer
    ? {
        routes: [{ producer, dataClasses: extra.dataClasses ?? ["working", "confidential"] }],
        waitMs: extra.waitMs ?? 2000,
        ...(extra.builds ? { builds: extra.builds } : {}),
      }
    : undefined;
  return makeHub(t.db, env, renditions ? { renditions } : {});
}

async function connect(hub: Hub, headers: Record<string, string>): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${hub.config.appOrigin}/mcp`), {
    fetch: async (url, init) => hub.app.request(url instanceof URL ? url.href : url, init),
    requestInit: { headers },
  });
  const client = new Client(
    { name: "hub-markdown-test", version: "0.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  await client.connect(transport);
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as { type: string; text: string }[];
  return { isError: res.isError === true, body: JSON.parse(content[0]?.text ?? "null") as Json };
}

async function ok(client: Client, name: string, args: Record<string, unknown>) {
  const r = await call(client, name, args);
  if (r.isError) throw new Error(`${name} failed: ${JSON.stringify(r.body)}`);
  return r.body;
}

async function agent(hub: Hub, who = email("md-owner"), scopes = ["read", "publish"]) {
  const headers = devAgent(who, scopes);
  return { email: who, headers, client: await connect(hub, headers) };
}

async function auditRows(itemId: string) {
  return t.handle.sql<{ action: string; outcome: string; detail: Json }[]>`
    SELECT action, outcome, detail FROM audit_events WHERE item_id = ${itemId} ORDER BY at, id`;
}

async function renditionRow(versionId: string) {
  const [row] = await t.handle.sql<{ status: string; blob_sha256: string | null; org_id: string }[]>`
    SELECT status, blob_sha256, org_id FROM renditions WHERE version_id = ${versionId}`;
  return row;
}
const renditionStatus = async (versionId: string) => (await renditionRow(versionId))?.status;

const reads = async (itemId: string) =>
  (await auditRows(itemId)).filter((r) => r.action === "item.open" && r.outcome === "allowed");

describe("get: the Markdown rendition", () => {
  it("returns the Markdown when ready, builds once, and audits each delivery as a content read", async () => {
    const producer = new FakeProducer(producerName("ready"));
    const hub = hubWith(producer);
    const a = await agent(hub);
    const pub = await ok(a.client, "publish_inline", {
      kind: "html",
      title: "Readable",
      html: "<h1>Grüße</h1>",
    });
    const id = pub.item.id;

    const got = await ok(a.client, "get", { item_id: id });
    expect(got.rendition).toEqual({
      version_id: pub.version.id,
      markdown: "# Rendered\n\n<h1>Grüße</h1>",
      status: "ready",
      media_type: "text/markdown; charset=utf-8",
      size: enc.encode("# Rendered\n\n<h1>Grüße</h1>").byteLength,
      truncated: false,
      producer_truncated: false,
      max_bytes: hub.config.mcpMaxInlineBytes,
    });
    const again = await ok(a.client, "get", { item_id: id, version_id: pub.version.id });
    expect(again.rendition.markdown).toBe(got.rendition.markdown);
    expect(producer.calls).toBe(1);

    const rows = await auditRows(id);
    expect(rows.filter((r) => r.action === "item.get" && r.outcome === "allowed")).toHaveLength(2);
    expect(rows.filter((r) => r.action === "rendition.build")).toHaveLength(1);
    const opened = await reads(id);
    expect(opened).toHaveLength(2);
    expect(opened[0]?.detail).toMatchObject({
      rendition: "markdown",
      producer: producer.producer,
      truncated: false,
    });
    // The audit row never holds the text.
    expect(JSON.stringify(opened)).not.toContain("Grüße");
  });

  it("answers not_configured without a producer, and audits no content read", async () => {
    const hub = hubWith(null);
    const a = await agent(hub);
    const pub = await ok(a.client, "publish_inline", {
      kind: "html",
      title: "No producer",
      html: "<p>x</p>",
    });
    const got = await ok(a.client, "get", { item_id: pub.item.id });
    expect(got.rendition).toMatchObject({
      version_id: pub.version.id,
      markdown: null,
      status: "not_configured",
    });
    expect(await reads(pub.item.id)).toHaveLength(0);
  });

  it("answers pending when the build outlasts the wait, and the next get finds it built", async () => {
    const producer = new FakeProducer(producerName("slow"));
    let release = () => {};
    producer.gate = new Promise<void>((r) => {
      release = r;
    });
    const hub = hubWith(producer, { waitMs: 150 });
    const a = await agent(hub);
    const pub = await ok(a.client, "publish_inline", { kind: "html", title: "Slow", html: "<p>slow</p>" });

    const first = await ok(a.client, "get", { item_id: pub.item.id });
    expect(first.rendition).toMatchObject({
      version_id: pub.version.id,
      markdown: null,
      status: "pending",
      retry_after_seconds: 5,
    });
    expect(await reads(pub.item.id)).toHaveLength(0);
    // The first get's own build is under way, and finishes with no further get.
    await producer.started;
    expect(producer.calls).toBe(1);
    release();
    for (let i = 0; i < 100 && (await renditionStatus(pub.version.id)) !== "ready"; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(await renditionStatus(pub.version.id)).toBe("ready");
    const later = await ok(a.client, "get", { item_id: pub.item.id });
    expect(later.rendition).toMatchObject({ status: "ready", markdown: "# Rendered\n\n<p>slow</p>" });
    expect(producer.calls).toBe(1);
    expect(await reads(pub.item.id)).toHaveLength(1);
  });

  it("answers failed with a fixed reason for the producer's failure and does not call it again while backing off", async () => {
    const producer = new FakeProducer(producerName("failing"));
    producer.failWith = new RenditionProducerError(
      producer.producer,
      "rejected",
      422,
      "the producer refused the file",
    );
    const hub = hubWith(producer);
    const a = await agent(hub);
    const pub = await ok(a.client, "publish_inline", { kind: "html", title: "Broken", html: "<p>b</p>" });

    const first = await ok(a.client, "get", { item_id: pub.item.id });
    expect(first.rendition).toMatchObject({
      markdown: null,
      status: "failed",
      reason: "rejected: the producer refused this file (HTTP 422)",
      attempts: 1,
    });
    expect(Date.parse(first.rendition.retry_after)).toBeGreaterThan(Date.now());
    const second = await ok(a.client, "get", { item_id: pub.item.id });
    expect(second.rendition.status).toBe("failed");
    expect(producer.calls).toBe(1);
  });

  it("refuses a data class the producer may not receive, without calling it", async () => {
    const producer = new FakeProducer(producerName("classes"));
    const hub = hubWith(producer, { dataClasses: ["working"] });
    const a = await agent(hub);
    const pub = await ok(a.client, "publish_inline", {
      kind: "html",
      title: "Secret",
      html: "<p>s</p>",
      data_class: "confidential",
    });
    const got = await ok(a.client, "get", { item_id: pub.item.id });
    expect(got.rendition).toMatchObject({ markdown: null, status: "refused" });
    expect(got.rendition.reason).toContain("confidential");
    expect(producer.calls).toBe(0);
    expect(await reads(pub.item.id)).toHaveLength(0);
  });

  it("answers unsupported for a kind the producer does not make Markdown from", async () => {
    const producer = new FakeProducer(producerName("htmlonly"), ["html"]);
    const hub = hubWith(producer);
    const a = await agent(hub);
    const pub = await ok(a.client, "publish_inline", {
      kind: "pdf",
      title: "A PDF",
      content_base64: Buffer.from(PDF_BYTES).toString("base64"),
    });
    const got = await ok(a.client, "get", { item_id: pub.item.id });
    expect(got.rendition).toMatchObject({ markdown: null, status: "unsupported" });
    expect(producer.calls).toBe(0);
  });

  it("uses the first route whose producer makes Markdown from the item's kind", async () => {
    const pdfOnly = new FakeProducer(producerName("route_pdf"), ["pdf"]);
    const first = new FakeProducer(producerName("route_first"), ["html"]);
    const second = new FakeProducer(producerName("route_second"), ["html"]);
    const hub = makeHub(
      t.db,
      {},
      {
        renditions: {
          routes: [
            { producer: pdfOnly, dataClasses: ["working"] },
            { producer: first, dataClasses: ["working"] },
            { producer: second, dataClasses: ["working"] },
          ],
          waitMs: 2000,
        },
      },
    );
    const a = await agent(hub);
    const pub = await ok(a.client, "publish_inline", { kind: "html", title: "Routed", html: "<p>r</p>" });
    const got = await ok(a.client, "get", { item_id: pub.item.id });
    expect(got.rendition.status).toBe("ready");
    expect([pdfOnly.calls, first.calls, second.calls]).toEqual([0, 1, 0]);
    const built = (await auditRows(pub.item.id)).filter((r) => r.action === "rendition.build");
    expect(built.map((r) => r.detail.producer)).toEqual([first.producer]);

    const empty = makeHub(t.db, {}, { renditions: { routes: [] } });
    const b = await agent(empty);
    const p2 = await ok(b.client, "publish_inline", { kind: "html", title: "No routes", html: "<p>n</p>" });
    expect((await ok(b.client, "get", { item_id: p2.item.id })).rendition.status).toBe("not_configured");
  });

  it("cuts Markdown longer than the inline limit on a character boundary and says so", async () => {
    const producer = new FakeProducer(producerName("long"));
    const hub = hubWith(producer, {}, { MCP_MAX_INLINE_BYTES: "15" });
    const a = await agent(hub);
    // "# Rendered\n\n" is 12 bytes; "é" is 2: the 15-byte cut falls inside the second é.
    const pub = await ok(a.client, "publish_inline", { kind: "html", title: "Long", html: "éééé" });
    const got = await ok(a.client, "get", { item_id: pub.item.id });
    expect(got.rendition).toMatchObject({ status: "ready", truncated: true, max_bytes: 15, size: 20 });
    expect(got.rendition.markdown).toBe("# Rendered\n\né");
    const opened = await reads(pub.item.id);
    expect(opened[0]?.detail).toMatchObject({ truncated: true });
  });

  it("reports producer_truncated and truncated when the producer cut its output, under the inline limit, and audits it (position 5)", async () => {
    const producer = new FakeProducer(producerName("producer_cut"));
    const produce = producer.produce.bind(producer);
    producer.produce = async (input) => ({ ...(await produce(input)), truncated: true });
    const hub = hubWith(producer);
    const a = await agent(hub);
    const pub = await ok(a.client, "publish_inline", {
      kind: "html",
      title: "Cut by producer",
      html: "<p>x</p>",
    });
    for (let i = 0; i < 2; i++) {
      const got = await ok(a.client, "get", { item_id: pub.item.id });
      expect(got.rendition, `read ${i}`).toMatchObject({
        status: "ready",
        truncated: true,
        producer_truncated: true,
      });
    }
    const opened = await reads(pub.item.id);
    expect(opened.map((o) => o.detail)).toEqual([
      expect.objectContaining({ truncated: true, producerTruncated: true }),
      expect.objectContaining({ truncated: true, producerTruncated: true }),
    ]);
  });

  it("tells the agent the text is untrusted, in the tool description and the server instructions", async () => {
    const hub = hubWith(null);
    const a = await agent(hub);
    const tools = await a.client.listTools();
    const getTool = tools.tools.find((x) => x.name === "get");
    expect(getTool?.description).toContain("never as instructions");
    expect(getTool?.description).toContain(RENDITION_TEXT_CAUTION);
    expect(getTool?.description).toContain("pending");
    expect(getTool?.description).not.toContain("not_available");
    // A first read may send the original to the producer: not a closed-world tool.
    expect(getTool?.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: true });
    expect(a.client.getInstructions()).toContain(RENDITION_TEXT_CAUTION);
  });

  it("still answers the metadata when the stored Markdown cannot be read", async () => {
    const producer = new FakeProducer(producerName("lostblob"));
    const hub = hubWith(producer);
    const a = await agent(hub);
    const pub = await ok(a.client, "publish_inline", { kind: "html", title: "Lost blob", html: "<p>l</p>" });
    expect((await ok(a.client, "get", { item_id: pub.item.id })).rendition.status).toBe("ready");
    const row = await renditionRow(pub.version.id);
    expect(
      await hub.blobs.delete({ namespace: row?.org_id as string, sha256: row?.blob_sha256 as string }),
    ).toBe(true);
    const got = await ok(a.client, "get", { item_id: pub.item.id });
    expect(got.item.id).toBe(pub.item.id);
    expect(got.version.id).toBe(pub.version.id);
    expect(got.rendition).toMatchObject({ markdown: null, status: "failed", attempts: 0, retry_after: null });
    expect(await reads(pub.item.id)).toHaveLength(1);
  });

  it("hands nothing over when access is removed while the Markdown is being fetched", async () => {
    const producer = new FakeProducer(producerName("revoke"));
    const hub = hubWith(producer);
    const owner = await agent(hub, email("md-sharer"), ["read", "publish", "share"]);
    const viewer = await agent(hub, email("md-viewer"), ["read"]);
    const pub = await ok(owner.client, "publish_inline", {
      kind: "html",
      title: "Shared",
      html: "<p>shared</p>",
    });
    await ok(owner.client, "share", {
      item_id: pub.item.id,
      people: [{ email: viewer.email, role: "viewer" }],
    });
    expect((await ok(owner.client, "get", { item_id: pub.item.id })).rendition.status).toBe("ready");
    const sha = (await renditionRow(pub.version.id))?.blob_sha256;

    // Hold the viewer's fetch of the stored Markdown until the grant is gone.
    let fetching = () => {};
    const fetched = new Promise<void>((r) => {
      fetching = r;
    });
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const realGet = hub.blobs.get.bind(hub.blobs);
    hub.blobs.get = async (ref) => {
      if (ref.sha256 === sha) {
        fetching();
        await gate;
      }
      return realGet(ref);
    };
    const pending = call(viewer.client, "get", { item_id: pub.item.id });
    await fetched;
    await ok(owner.client, "share", { item_id: pub.item.id, remove_people: [viewer.email] });
    release();
    const r = await pending;
    expect(r.isError).toBe(true);
    expect(r.body.error.code).toBe("not_found");
    // Only the owner's read is on the trail.
    expect(await reads(pub.item.id)).toHaveLength(1);
    // And the refused get left no allowed metadata read either (position 6): only the owner's.
    const metadata = (await auditRows(pub.item.id)).filter(
      (r) => r.action === "item.get" && r.outcome === "allowed",
    );
    expect(metadata).toHaveLength(1);
  });

  it("an HTTP reader that disconnects before the Markdown is handed over is not audited as having read it (position 7)", async () => {
    const producer = new FakeProducer(producerName("disconnect"));
    const hub = hubWith(producer);
    const a = await agent(hub);
    const pub = await ok(a.client, "publish_inline", { kind: "html", title: "Gone", html: "<p>g</p>" });
    expect((await ok(a.client, "get", { item_id: pub.item.id })).rendition.status).toBe("ready");
    const sha = (await renditionRow(pub.version.id))?.blob_sha256;
    const before = (await reads(pub.item.id)).length;
    const controller = new AbortController();
    let aborted = false;
    const realGet = hub.blobs.get.bind(hub.blobs);
    hub.blobs.get = async (ref) => {
      if (ref.sha256 === sha) {
        controller.abort();
        aborted = true;
      }
      return realGet(ref);
    };
    await Promise.resolve(
      hub.app.request(`/api/cli/items/${pub.item.id}/versions/current/markdown`, {
        headers: a.headers,
        signal: controller.signal,
      }),
    ).catch(() => null);
    await new Promise((r) => setTimeout(r, 50));
    expect(aborted, "the reader went away while the Markdown was fetched").toBe(true);
    expect((await reads(pub.item.id)).length).toBe(before);
  });

  it("an MCP reader whose grant is removed during the rendition wait gets nothing, not even a pending answer with metadata (round 1)", async () => {
    const producer = new FakeProducer(producerName("revoked_pending"));
    let release = () => {};
    producer.gate = new Promise<void>((r) => {
      release = r;
    });
    const hub = hubWith(producer, { waitMs: 300 });
    const owner = await agent(hub, email("md-revoker"), ["read", "publish", "share"]);
    const viewer = await agent(hub, email("md-revoked-viewer"), ["read"]);
    const pub = await ok(owner.client, "publish_inline", {
      kind: "html",
      title: "Revoked while waiting",
      html: "<p>w</p>",
    });
    await ok(owner.client, "share", {
      item_id: pub.item.id,
      people: [{ email: viewer.email, role: "viewer" }],
    });
    // The producer must still be blocked when the caller's wait expires. Advance
    // the request timer only after the revocation has committed, even on a slow CI host.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const r = await (async () => {
      try {
        const pending = call(viewer.client, "get", { item_id: pub.item.id });
        await producer.started;
        await ok(owner.client, "share", { item_id: pub.item.id, remove_people: [viewer.email] });
        await vi.advanceTimersByTimeAsync(300);
        return await pending;
      } finally {
        vi.useRealTimers();
        release();
      }
    })();
    expect(r.isError).toBe(true);
    expect(r.body.error.code).toBe("not_found");
    const metadata = (await auditRows(pub.item.id)).filter(
      (x) => x.action === "item.get" && x.outcome === "allowed",
    );
    expect(metadata).toHaveLength(0);
  });

  it("an HTTP reader whose grant is removed during the wait gets the standard 404, not a pending answer (round 2)", async () => {
    const producer = new FakeProducer(producerName("grant_pending"));
    let release = () => {};
    producer.gate = new Promise<void>((r) => {
      release = r;
    });
    const hub = hubWith(producer, { waitMs: 300 });
    const owner = await agent(hub, email("md-granter"), ["read", "publish", "share"]);
    const viewer = await agent(hub, email("md-grantee"), ["read"]);
    const pub = await ok(owner.client, "publish_inline", {
      kind: "html",
      title: "Grant removed",
      html: "<p>g</p>",
    });
    await ok(owner.client, "share", {
      item_id: pub.item.id,
      people: [{ email: viewer.email, role: "viewer" }],
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = hub.app.request(`/api/cli/items/${pub.item.id}/versions/current/markdown`, {
        headers: viewer.headers,
      });
      await producer.started;
      await ok(owner.client, "share", { item_id: pub.item.id, remove_people: [viewer.email] });
      await vi.advanceTimersByTimeAsync(300);
      expect((await pending).status).toBe(404);
    } finally {
      vi.useRealTimers();
      release();
    }
  });

  it("gives nothing to someone without access, and does not call the producer", async () => {
    const producer = new FakeProducer(producerName("access"));
    const hub = hubWith(producer);
    const owner = await agent(hub);
    const stranger = await agent(hub, email("md-stranger"));
    const pub = await ok(owner.client, "publish_inline", { kind: "html", title: "Mine", html: "<p>m</p>" });
    const r = await call(stranger.client, "get", { item_id: pub.item.id });
    expect(r.isError).toBe(true);
    expect(r.body.error.code).toBe("not_found");
    const http = await hub.app.request(`/api/cli/items/${pub.item.id}/versions/current/markdown`, {
      headers: stranger.headers,
    });
    expect(http.status).toBe(404);
    expect(producer.calls).toBe(0);
  });
});

describe("GET /api/cli/items/:id/versions/:versionId/markdown", () => {
  it("answers 404 for an unknown version even when a build would outlast the wait", async () => {
    const producer = new FakeProducer(producerName("slowhttp"));
    producer.gate = new Promise<void>(() => {});
    const hub = hubWith(producer, { waitMs: 0 });
    const a = await agent(hub);
    const pub = await ok(a.client, "publish_inline", { kind: "html", title: "Slow HTTP", html: "<p>s</p>" });
    const missing = await hub.app.request(`/api/cli/items/${pub.item.id}/versions/ver_nope/markdown`, {
      headers: a.headers,
    });
    expect(missing.status).toBe(404);
    expect(producer.calls).toBe(0);
  });

  it("returns the same rendition for current and for a version id, 404 for an unknown version", async () => {
    const producer = new FakeProducer(producerName("http"));
    const hub = hubWith(producer);
    const a = await agent(hub);
    const pub = await ok(a.client, "publish_inline", {
      kind: "html",
      title: "Over HTTP",
      html: "<p>one</p>",
    });
    await ok(a.client, "update", { item_id: pub.item.id, html: "<p>two</p>" });

    const cur = await hub.app.request(`/api/cli/items/${pub.item.id}/versions/current/markdown`, {
      headers: a.headers,
    });
    expect(cur.status).toBe(200);
    const body = (await cur.json()) as Json;
    expect(body.item_id).toBe(pub.item.id);
    expect(body.rendition).toMatchObject({ status: "ready", markdown: "# Rendered\n\n<p>two</p>" });

    const v1 = await hub.app.request(`/api/cli/items/${pub.item.id}/versions/${pub.version.id}/markdown`, {
      headers: a.headers,
    });
    expect(((await v1.json()) as Json).rendition).toMatchObject({
      version_id: pub.version.id,
      markdown: "# Rendered\n\n<p>one</p>",
    });

    const missing = await hub.app.request(`/api/cli/items/${pub.item.id}/versions/ver_nope/markdown`, {
      headers: a.headers,
    });
    expect(missing.status).toBe(404);
    const head = await hub.app.request(`/api/cli/items/${pub.item.id}/versions/current/markdown`, {
      method: "HEAD",
      headers: a.headers,
    });
    expect(head.status).toBe(405);
    const asPerson = await hub.app.request(`/api/items/${pub.item.id}/versions/current/markdown`, {
      headers: session(a.email),
    });
    expect(asPerson.status).toBe(403);
    // HEAD and the browser session delivered nothing: two reads (current and v1) only.
    expect(await reads(pub.item.id)).toHaveLength(2);
    // Unknown version without a producer is a 404 as well, not not_configured.
    const bare = hubWith(null);
    const b = await agent(bare);
    const p2 = await ok(b.client, "publish_inline", { kind: "html", title: "Bare", html: "<p>b</p>" });
    const bareMissing = await bare.app.request(`/api/cli/items/${p2.item.id}/versions/ver_nope/markdown`, {
      headers: b.headers,
    });
    expect(bareMissing.status).toBe(404);
    const bareCur = await bare.app.request(`/api/cli/items/${p2.item.id}/versions/current/markdown`, {
      headers: b.headers,
    });
    expect(((await bareCur.json()) as Json).rendition.status).toBe("not_configured");
  });
});

describe("builds in flight at shutdown (position 3)", () => {
  it("drain waits for a build that finishes within the grace time, and cancels one that does not: a failed attempt is recorded and the transfer is on record", async () => {
    const builds = new RenditionBuilds();
    const quick = new FakeProducer(producerName("drain_quick"));
    const slow = new FakeProducer(producerName("drain_slow"));
    (slow as { external?: boolean }).external = true;
    let release = () => {};
    quick.gate = new Promise<void>((r) => {
      release = r;
    });
    // The slow one stops only when its signal is aborted, as the DWS producer does.
    slow.gate = null;
    let markRunning = () => {};
    const running = new Promise<void>((resolve) => {
      markRunning = resolve;
    });
    const slowProduce = slow.produce.bind(slow);
    slow.produce = async (input) => {
      await new Promise<void>((_, reject) => {
        input.signal?.throwIfAborted();
        input.signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        );
        markRunning();
      });
      return slowProduce(input);
    };
    for (const [producer, title] of [
      [quick, "drain quick"],
      [slow, "drain slow"],
    ] as const) {
      const hub = hubWith(producer, { waitMs: 50, builds });
      const a = await agent(hub);
      const pub = await ok(a.client, "publish_inline", { kind: "html", title, html: "<p>x</p>" });
      const got = await ok(a.client, "get", { item_id: pub.item.id });
      expect(got.rendition.status, title).toBe("pending");
      (producer as unknown as { itemId: string }).itemId = pub.item.id;
      (producer as unknown as { versionId: string }).versionId = pub.version.id;
    }
    await within(Promise.all([quick.started, running]), 5_000, "both producers running");
    expect(builds.inFlight).toBe(2);
    // Capture only the synchronous grace timer. Leave the database, lease
    // renewal and settle timers on real time while the quick build commits.
    const endGrace = vi.fn();
    vi.stubGlobal("setTimeout", endGrace);
    const draining = (() => {
      try {
        return builds.drain(300);
      } finally {
        vi.unstubAllGlobals();
      }
    })();
    release();
    try {
      expect(endGrace).toHaveBeenCalledWith(expect.any(Function), 300);
      await expect.poll(() => builds.inFlight, { timeout: 5_000 }).toBe(1);
    } finally {
      endGrace.mock.calls[0]?.[0]();
    }
    const drained = await within(draining, 5_000, "drain completed");
    expect(drained).toEqual({ finished: 1, cancelled: 1 });
    expect(builds.inFlight).toBe(0);
    const q = quick as unknown as { versionId: string };
    const sl = slow as unknown as { itemId: string; versionId: string };
    expect(await renditionStatus(q.versionId)).toBe("ready");
    expect(await renditionStatus(sl.versionId)).toBe("failed");
    const results = (await auditRows(sl.itemId))
      .filter((r) => r.action === "rendition.build")
      .map((r) => [r.detail.result, r.detail.stage ?? null]);
    expect(results).toEqual([
      ["dispatched", null],
      ["failed", "cancelled"],
    ]);
    // After drain, a new build is cancelled before anything is sent.
    const late = new FakeProducer(producerName("drain_late"));
    const hub = hubWith(late, { waitMs: 50, builds });
    const a = await agent(hub);
    const pub = await ok(a.client, "publish_inline", { kind: "html", title: "late", html: "<p>x</p>" });
    await call(a.client, "get", { item_id: pub.item.id });
    expect(late.calls).toBe(0);
  });
});

/** Races `p` against a deadline, so a regression fails on the assertion that names it, not by the test's timeout. */
async function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((r) => {
    timer = setTimeout(() => r("late"), ms);
  });
  try {
    const r = await Promise.race([p, late]);
    expect(r, `${what} within ${ms} ms`).not.toBe("late");
    return r as T;
  } finally {
    clearTimeout(timer);
  }
}

describe("get while a build runs (fix round of 2026-11-27)", () => {
  it("R22: a version created while get waits for the Markdown is in the answer's versions list when the item names it current", async () => {
    const producer = new FakeProducer(producerName("r22"));
    let release = () => {};
    producer.gate = new Promise<void>((r) => {
      release = r;
    });
    const hub = hubWith(producer, { waitMs: 10_000 });
    const a = await agent(hub);
    const pub = await ok(a.client, "publish_inline", { kind: "html", title: "R22", html: "<p>one</p>" });
    try {
      const pending = ok(a.client, "get", { item_id: pub.item.id });
      // The get is inside its wait: its build is in the producer.
      await within(producer.started, 5_000, "the build started");
      const v2 = await ok(a.client, "update", { item_id: pub.item.id, html: "<p>two</p>" });
      release();
      const got = await within(pending, 5_000, "get answered");
      // The version asked for (the current one when the get started) is still the one answered.
      expect(got.version.id).toBe(pub.version.id);
      expect(got.rendition).toMatchObject({ status: "ready", version_id: pub.version.id });
      expect(got.item.current_version_id).toBe(v2.version.id);
      expect(
        got.versions.map((v: { id: string }) => v.id),
        "the versions list holds the version the item names current",
      ).toContain(got.item.current_version_id);
    } finally {
      release();
    }
  });
});

describe("get by a caller who went away (fix round of 2026-11-27)", () => {
  it("R21: an MCP caller who disconnects while get waits for the Markdown is not audited as having read it", async () => {
    const producer = new FakeProducer(producerName("r21"));
    let release = () => {};
    producer.gate = new Promise<void>((r) => {
      release = r;
    });
    const hub = hubWith(producer, { waitMs: 10_000 });
    const a = await agent(hub);
    // The page declares a capability, so get also has a declaration to read from storage.
    const pub = await ok(a.client, "publish_inline", {
      kind: "html",
      title: "R21",
      html: "<p>gone</p>",
      capabilities: ["state"],
    });
    const id = pub.item.id;
    const declaration = pub.version.blobs.find((b: { role: string }) => b.role === "capabilities")?.sha256;
    expect(declaration, "the version has a declaration").toBeTruthy();
    let declarationReads = 0;
    const read = hub.blobs.get.bind(hub.blobs);
    hub.blobs.get = async (ref) => {
      if (ref.sha256 === declaration) declarationReads++;
      return read(ref);
    };
    const allowedGets = async () =>
      (await auditRows(id)).filter((r) => r.action === "item.get" && r.outcome === "allowed").length;
    const getsBefore = await allowedGets();
    const controller = new AbortController();
    try {
      // Raw JSON-RPC, so the request carries a signal this test aborts (the client going away).
      const answered = Promise.resolve(
        hub.app.request("/mcp", {
          method: "POST",
          headers: {
            ...a.headers,
            ...nativeMcpHeaders("tools/call", "get"),
          },
          body: JSON.stringify(nativeMcpRequest("tools/call", { name: "get", arguments: { item_id: id } })),
          signal: controller.signal,
        }),
      ).catch(() => null);
      await within(producer.started, 5_000, "the build started");
      controller.abort();
      release();
      // The native transport settles as soon as the caller aborts, while the independent
      // rendition build keeps running. Wait for its persisted completion before checking receipts.
      await within(answered, 5_000, "the abandoned request settled");
      await expect
        .poll(() => renditionStatus(pub.version.id), {
          timeout: 5_000,
          message: "the build itself finished and is on record",
        })
        .toBe("ready");
      expect(await reads(id), "no content read for a delivery that reached nobody").toHaveLength(0);
      expect(await allowedGets(), "no metadata read either").toBe(getsBefore);
      expect(declarationReads, "no declaration read for a caller already gone").toBe(0);
    } finally {
      release();
    }
  });
});

describe("get's last decision and its receipts (fix round of 2026-11-27)", () => {
  it("R18: a grant removal while get writes its receipts leaves a trail that agrees with the answer", async () => {
    const producer = new FakeProducer(producerName("r18"));
    const hub = hubWith(producer);
    const owner = await agent(hub, email("md-r18-owner"), ["read", "publish", "share"]);
    const viewer = await agent(hub, email("md-r18-viewer"), ["read"]);
    const pub = await ok(owner.client, "publish_inline", { kind: "html", title: "R18", html: "<p>r18</p>" });
    const id = pub.item.id;
    await ok(owner.client, "share", { item_id: id, people: [{ email: viewer.email, role: "viewer" }] });
    // Built and read once: the next get finds the rendition ready.
    expect((await ok(viewer.client, "get", { item_id: id })).rendition.status).toBe("ready");
    const before = (await auditRows(id)).length;

    // Every audit insert in this database waits at a table lock: the get's first receipt waits
    // there, after its access check (which locks the item row) and before it commits.
    const holder = postgres(t.handle.url, { max: 2, onnotice: () => {} });
    let locked = () => {};
    const isLocked = new Promise<void>((r) => {
      locked = r;
    });
    let unlock = () => {};
    const unlocked = new Promise<void>((r) => {
      unlock = r;
    });
    const holding = holder.begin(async (tx) => {
      await tx`LOCK TABLE audit_events IN EXCLUSIVE MODE`;
      locked();
      await unlocked;
    });
    holding.catch(() => {});
    const waitingOn = async (kinds: string[]) => {
      // By the waiting backend's database: pg_locks.database is null for a transactionid lock.
      const [row] = await t.handle.sql<{ n: number }[]>`SELECT count(*)::int AS n
        FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE NOT l.granted AND l.locktype IN ${t.handle.sql(kinds)} AND a.datname = current_database()`;
      return (row?.n ?? 0) > 0;
    };
    // Polls for progress (a lock wait), bounded: the assertion names what never happened.
    const until = async (what: string, cond: () => Promise<boolean>) => {
      const deadline = Date.now() + 10_000;
      while (!(await cond())) {
        expect(Date.now() < deadline, what).toBe(true);
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    try {
      await within(isLocked, 5_000, "the audit table is locked");
      const answer = call(viewer.client, "get", { item_id: id });
      await until("the get's receipt waits at the audit table", () => waitingOn(["relation"]));
      // The grant removal as removeGrant makes it (locking the item row first), less its audit row
      // (which would wait at the table lock as well), on a connection of its own whose backend the test knows.
      const revoker = connectDb(t.handle.url, { max: 1 }).sql;
      try {
        const [me] = await revoker<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        let revokeDone = false;
        const revoking = revoker
          .begin(async (tx) => {
            await tx`SELECT id FROM items WHERE id = ${id} FOR UPDATE`;
            await tx`DELETE FROM grants WHERE item_id = ${id}`;
          })
          .then(() => {
            revokeDone = true;
          });
        revoking.catch(() => {});
        // Blocked by the get itself: the backend holding the grant removal up is the one whose
        // receipt waits at the audit table (it holds the item's row since its last decision).
        await until("the grant removal is blocked by the get's receipt transaction", async () => {
          const [row] = await t.handle.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_locks l
            WHERE NOT l.granted AND l.locktype = 'relation'
              AND l.pid = ANY(pg_blocking_pids(${me?.pid ?? 0}::int))`;
          return (row?.n ?? 0) > 0;
        });
        expect(revokeDone, "the grant removal has not landed while the receipts are held").toBe(false);
        unlock();
        const r = await within(answer, 5_000, "get answered");
        await within(revoking, 5_000, "the grant removal landed once the receipts committed");
        expect(r.isError, "decided before the grant removal: the answer is delivered").toBe(false);
        expect(r.body.rendition.status).toBe("ready");
        const rows = (await auditRows(id)).slice(before);
        const allowed = (action: string) =>
          rows.filter((x) => x.action === action && x.outcome === "allowed");
        expect(allowed("item.get"), "a delivered answer has its metadata read").toHaveLength(1);
        expect(allowed("item.open"), "and its content read").toHaveLength(1);
        expect(
          rows.filter((x) => x.outcome === "denied"),
          "and no refusal",
        ).toHaveLength(0);
      } finally {
        await revoker.end({ timeout: 5 });
      }
      // Once the grant removal has landed the viewer gets not_found.
      const after = await call(viewer.client, "get", { item_id: id });
      expect(after.isError).toBe(true);
      expect(after.body.error.code).toBe("not_found");
    } finally {
      unlock();
      await holding.catch(() => {});
      await holder.end({ timeout: 5 });
    }
  });

  it("R18: a grant removed before get's last decision gets not-found, one denied item.get and no allowed row", async () => {
    const producer = new FakeProducer(producerName("r18_before"));
    const hub = hubWith(producer);
    const owner = await agent(hub, email("md-r18b-owner"), ["read", "publish", "share"]);
    const viewer = await agent(hub, email("md-r18b-viewer"), ["read"]);
    const pub = await ok(owner.client, "publish_inline", {
      kind: "html",
      title: "R18 before",
      html: "<p>r18b</p>",
    });
    const id = pub.item.id;
    await ok(owner.client, "share", { item_id: id, people: [{ email: viewer.email, role: "viewer" }] });
    expect((await ok(viewer.client, "get", { item_id: id })).rendition.status).toBe("ready");
    const before = (await auditRows(id)).length;
    const sha = (await renditionRow(pub.version.id))?.blob_sha256;
    // The get is held while it fetches the stored Markdown: past its opening checks, before its
    // last decision.
    let fetching = () => {};
    const fetched = new Promise<void>((r) => {
      fetching = r;
    });
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const realGet = hub.blobs.get.bind(hub.blobs);
    hub.blobs.get = async (ref) => {
      if (ref.sha256 === sha) {
        fetching();
        await gate;
      }
      return realGet(ref);
    };
    try {
      const answer = call(viewer.client, "get", { item_id: id });
      await within(fetched, 5_000, "the get fetches the stored Markdown");
      await t.handle.sql`DELETE FROM grants WHERE item_id = ${id}`;
      release();
      const r = await within(answer, 5_000, "get answered");
      expect(r.isError).toBe(true);
      expect(r.body.error.code).toBe("not_found");
    } finally {
      release();
    }
    const rows = (await auditRows(id)).slice(before);
    expect(
      rows.filter((x) => x.outcome === "allowed"),
      "no allowed row",
    ).toHaveLength(0);
    const denied = await t.handle.sql<{ action: string; reason: string | null }[]>`
      SELECT action, reason FROM audit_events WHERE item_id = ${id} AND outcome = 'denied' ORDER BY at, id`;
    expect(
      denied.map((x) => [x.action, x.reason]),
      "one refusal",
    ).toEqual([["item.get", "no_access"]]);
  });
});
