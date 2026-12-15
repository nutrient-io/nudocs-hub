// Automated Security Compliance Matrix & Storage 2.0 Adapter Contract Tests.
//
// Proves programmatically:
// 1. Central `DATA_CLASS_POLICIES` guarantees zero external egress & static-only HTML for `customer`.
// 2. `customer` publishing is refused by default and allowed ONLY when `allowCustomerDataClass: true`.
// 3. When enabled, `customer` items enforce static-only HTML, refuse interactive opt-in, refuse
//    bridge capabilities, refuse external DWS renditions, and allow local HTML->Markdown.
// 4. `Storage2BlobStore` satisfies the full content-addressed BlobStore contract (put, get, has,
//    delete, idempotent put, integrity verification, secret redaction, namespace isolation).

import { describe, expect, it } from "vitest";
import {
  BlobIntegrityError,
  BlobNotFoundError,
  type CoreDeps,
  DataClassNotEnabledError,
  getOrBuildRendition,
  HtmlMarkdownProducer,
  InvalidError,
  MemoryBlobStore,
  policyForDataClass,
  publishItem,
  Storage2BlobStore,
  setHtmlInteractive,
  storage2BlobStoreFromEnv,
} from "../src/index.js";
import { makeOrg, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

function makeDeps(extra: Partial<CoreDeps> = {}): CoreDeps {
  return { db: t.db, blobs: new MemoryBlobStore(), ...extra };
}

describe("W3.4/W3.5: Data-class security & egress compliance matrix", () => {
  it("policyForDataClass guarantees zero external egress and static-only HTML for customer items", () => {
    const cust = policyForDataClass("customer");
    expect(cust).toEqual({
      dataClass: "customer",
      allowInteractiveHtml: false,
      defaultInteractiveHtml: false,
      allowBridgeCapabilities: false,
      allowDwsViewer: false,
      allowDwsRenditions: false,
      allowLocalHtmlMarkdown: true,
      allowAiGateway: false,
      allowConnectors: false,
      allowGuestLinks: false,
      allowSlackCommentBodies: false,
    });
    expect(policyForDataClass("working").allowInteractiveHtml).toBe(true);
    expect(policyForDataClass("confidential").allowAiGateway).toBe(false);
    expect(policyForDataClass("confidential").allowConnectors).toBe(false);
  });

  it("refuses customer publishes by default (C2) and enforces zero-egress static-only rules when gated on", async () => {
    const { owner: principal } = await makeOrg(t.db, ["owner"]);

    // Default (allowCustomerDataClass unset/false): refused with DataClassNotEnabledError.
    const defaultDeps = makeDeps();
    await expect(
      publishItem(defaultDeps, principal, {
        kind: "html",
        title: "Customer Report",
        bytes: new TextEncoder().encode("<h1>Private</h1>"),
        mediaType: "text/html",
        dataClass: "customer",
      }),
    ).rejects.toThrow(DataClassNotEnabledError);

    // Gated on (allowCustomerDataClass: true):
    const enabledDeps = makeDeps({ allowCustomerDataClass: true });

    // Declaring bridge capabilities on a customer item is refused!
    await expect(
      publishItem(enabledDeps, principal, {
        kind: "html",
        title: "Customer Interactive Attempt",
        bytes: new TextEncoder().encode("<h1>Private</h1>"),
        mediaType: "text/html",
        dataClass: "customer",
        capabilities: ["state"],
      }),
    ).rejects.toThrow(InvalidError);

    // Static customer HTML publishes cleanly.
    const published = await publishItem(enabledDeps, principal, {
      kind: "html",
      title: "Customer Deliverable",
      bytes: new TextEncoder().encode("<h1>Deliverable</h1><p>Strictly static.</p>"),
      mediaType: "text/html",
      dataClass: "customer",
    });
    expect(published.item.dataClass).toBe("customer");
    expect(published.item.htmlInteractive).toBe(false);

    // Interactive opt-in on a customer item is refused.
    await expect(setHtmlInteractive(enabledDeps, principal, published.item.id, true)).rejects.toThrow(
      InvalidError,
    );

    // Local HTML -> Markdown rendition works (zero external egress).
    const localMd = await getOrBuildRendition(
      enabledDeps,
      principal,
      published.item.id,
      published.version.id,
      {
        producer: new HtmlMarkdownProducer(),
        dataClasses: ["working", "confidential", "customer"],
        kind: "markdown",
      },
    );
    expect(localMd.status).toBe("ready");

    // External producer (DWS) with C109 list ["working", "confidential"] refuses customer items!
    const externalRefused = await getOrBuildRendition(
      enabledDeps,
      principal,
      published.item.id,
      published.version.id,
      {
        producer: {
          producer: "fake_external",
          producerVersion: "1",
          external: true,
          supports: () => true,
          produce: async () => {
            throw new Error("must never be called for customer data class");
          },
        },
        dataClasses: ["working", "confidential"],
        kind: "pdf",
      },
    );
    expect(externalRefused.status).toBe("not_allowed");
  });
});

describe("W3.5: Storage2BlobStore adapter contract", () => {
  it("implements put, get, has, delete, idempotency, integrity checks, and secret redaction", async () => {
    const objects = new Map<string, Uint8Array>();
    const secretKey = "s2_live_super_secret_token_9911";

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const auth = (init?.headers as Record<string, string>)?.Authorization;
      if (auth !== `Bearer ${secretKey}`) {
        return new Response(`unauthorized for ${secretKey}`, { status: 401 });
      }
      const method = init?.method ?? "GET";
      if (method === "PUT") {
        const body = new Uint8Array(await new Response(init?.body).arrayBuffer());
        if (objects.has(url)) return new Response(null, { status: 409 });
        objects.set(url, body);
        return new Response(null, { status: 201 });
      }
      if (method === "HEAD") {
        return new Response(null, { status: objects.has(url) ? 200 : 404 });
      }
      if (method === "GET") {
        const found = objects.get(url);
        if (!found) return new Response(null, { status: 404 });
        return new Response(found as Uint8Array<ArrayBuffer>, { status: 200 });
      }
      if (method === "DELETE") {
        const existed = objects.delete(url);
        return new Response(null, { status: existed ? 204 : 404 });
      }
      return new Response(null, { status: 405 });
    };

    const store = storage2BlobStoreFromEnv(
      {
        STORAGE2_ENDPOINT: "https://storage2.example.com",
        STORAGE2_API_KEY: secretKey,
        STORAGE2_TENANT_ID: "nutrient-prod",
      },
      { fetch: fakeFetch },
    );

    const payload = new TextEncoder().encode("hello storage 2.0");
    const stored = await store.put("org_1", payload, "text/plain");
    expect(stored.size).toBe(payload.byteLength);
    expect(await store.has({ namespace: "org_1", sha256: stored.sha256 })).toBe(true);
    // Namespace isolation: org_2 does not see org_1's object.
    expect(await store.has({ namespace: "org_2", sha256: stored.sha256 })).toBe(false);

    // Idempotent PUT returns the same StoredBlob on 409.
    const again = await store.put("org_1", payload, "text/plain");
    expect(again).toEqual(stored);

    // GET verifies digest & size.
    const read = await store.get(stored);
    expect(new TextDecoder().decode(read)).toBe("hello storage 2.0");

    // Corrupted bytes trigger BlobIntegrityError.
    const keyUrl = `https://storage2.example.com/v2/namespaces/org_1/blobs/${stored.sha256}`;
    objects.set(keyUrl, new TextEncoder().encode("CORRUPTED BYTES!!"));
    await expect(store.get(stored)).rejects.toThrow(BlobIntegrityError);

    // Delete removes object; second delete returns false; get throws BlobNotFoundError.
    expect(await store.delete(stored)).toBe(true);
    expect(await store.delete(stored)).toBe(false);
    await expect(store.get(stored)).rejects.toThrow(BlobNotFoundError);

    // Errors redact the API key completely.
    const badStore = new Storage2BlobStore({
      endpoint: "https://storage2.example.com",
      apiKey: "wrong_key_with_secret_abc",
      fetch: async () => new Response("rejected wrong_key_with_secret_abc", { status: 401 }),
    });
    await expect(badStore.put("org_1", payload, "text/plain")).rejects.toThrow(/\[redacted\]/);
  });
});
