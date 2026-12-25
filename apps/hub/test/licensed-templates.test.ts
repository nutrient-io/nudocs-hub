import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RenditionProducer } from "@artifact-hub/core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { RenditionBuilds } from "../src/rendition-builds.js";
import {
  baseEnv,
  devAgent,
  email,
  type Hub,
  json,
  makeHub,
  session,
  useTestDatabase,
  WEB_FIXTURE,
} from "./helpers.js";
import { nativeMcpHeaders, nativeMcpRequest } from "./mcp-client.js";

const t = useTestDatabase();
const route = "/api/licensed-templates";
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const file = (id: string, title: string) => {
  const html = `<!doctype html><h1>${title}</h1><p>Fictional premium example · ${id}</p>\n`;
  return { id, title, version: "1.0.1", sha256: digest(html), html };
};
const first = file("brief", "Studio brief");
const second = file("quote", "Project estimate");

async function person(hub: Hub) {
  const address = email("buyer");
  const headers = session(address);
  const get = (path: string) => hub.app.request(path, { headers });
  const { user } = (await (await get("/api/me")).json()) as { user: { id: string } };
  return {
    address,
    id: user.id,
    get,
    list: () => get(`${route}?as_user=${user.id}`),
    copy: (choice: object) => hub.app.request(`${route}/import`, json("POST", choice, headers)),
  };
}

async function setup(extra: Parameters<typeof makeHub>[2] = {}) {
  const dir = mkdtempSync(join(tmpdir(), "licensed-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "deliveries.json");
  const catalog = join(dir, "catalog.json");
  writeFileSync(catalog, JSON.stringify({ schemaVersion: 1, templates: [] }));
  const hub = makeHub(t.db, { TEMPLATE_DELIVERIES_PATH: path, TEMPLATE_CATALOG_PATH: catalog }, extra);
  const buyer = await person(hub);
  const other = await person(hub);
  const order = {
    orderId: "order-a",
    offerId: "studio-kit",
    licenseId: "sandbox-team",
    version: "2.0.0",
    reviewDigest: digest("reviewed terms and file pins"),
  };
  const delivery = {
    ...order,
    sellerId: "studio",
    buyerId: buyer.id,
    status: "delivered",
    files: [first, second],
  };
  const save = (deliveries: unknown[], mode = "sandbox") =>
    writeFileSync(path, JSON.stringify({ schemaVersion: 1, mode, deliveries }));
  save([delivery]);
  const choice = { ...order, fileId: second.id, sha256: second.sha256, as_user: buyer.id, confirmed: true };
  return { hub, buyer, other, choice, path, delivery, save };
}

describe("licensed sandbox imports", () => {
  it("is off by default and refuses production, web assets and the free catalog as a destination", async () => {
    const hub = makeHub(t.db);
    const buyer = await person(hub);
    expect(await (await buyer.get("/api/config")).json()).not.toHaveProperty("licensed_templates");
    expect((await buyer.list()).status).toBe(404);
    expect((await buyer.copy({})).status).toBe(404);
    const env = { TEMPLATE_DELIVERIES_PATH: "private.json" };
    expect(() => loadConfig(baseEnv({ ...env, NODE_ENV: "production" }))).toThrow("TEMPLATE_DELIVERIES_PATH");
    expect(() =>
      loadConfig(baseEnv({ TEMPLATE_DELIVERIES_PATH: join(WEB_FIXTURE, "assets", "orders.json") })),
    ).toThrow("outside WEB_DIST");
    expect(() => loadConfig(baseEnv({ ...env, TEMPLATE_CATALOG_PATH: "private.json" }))).toThrow(
      "separate file",
    );
  });

  it("exposes only the signed-in buyer’s metadata and refuses stale accounts and agents", async () => {
    const { hub, buyer, other, choice, delivery } = await setup();
    expect(await (await buyer.get("/api/config")).json()).toMatchObject({ licensed_templates: true });
    const response = await buyer.list();
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    const { buyerId: _buyerId, files, ...metadata } = delivery;
    expect(await response.json()).toEqual({
      deliveries: [{ ...metadata, files: files.map(({ html: _html, ...info }) => info) }],
    });
    expect(await (await other.list()).json()).toEqual({ deliveries: [] });
    expect((await buyer.get(route)).status).toBe(400);
    expect((await other.get(`${route}?as_user=${buyer.id}`)).status).toBe(409);
    expect((await other.copy(choice)).status).toBe(409);
    expect((await other.copy({ ...choice, as_user: other.id })).status).toBe(404);
    const agent = devAgent(buyer.address, ["read", "publish"]);
    expect(
      (await hub.app.request(`/api/cli/licensed-templates?as_user=${buyer.id}`, { headers: agent })).status,
    ).toBe(403);
    expect(
      (await hub.app.request("/api/cli/licensed-templates/import", json("POST", choice, agent))).status,
    ).toBe(403);
  });

  it("imports only the chosen bytes, skips external cover generation and preserves independent copies after revocation", async () => {
    const builds = new RenditionBuilds();
    const producer: RenditionProducer = {
      producer: "fake_licensed_cover",
      producerVersion: "1",
      external: true,
      supports: (_itemKind, kind) => kind === "cover",
      produce: vi.fn(async () => ({ bytes: new Uint8Array([0]), mediaType: "image/png" })),
    };
    const { buyer, other, choice, save } = await setup({
      renditions: { routes: [{ producer, dataClasses: ["working"] }], builds },
    });
    const created = await buyer.copy(choice);
    expect(created.status).toBe(201);
    const result = (await created.json()) as { item: { id: string }; version: { id: string } };
    expect(result).toMatchObject({
      item: {
        title: second.title,
        kind: "html",
        role: "owner",
        owner_user_id: buyer.id,
        link: { mode: "restricted", role: null },
      },
      version: { sha256: second.sha256, number: 1 },
    });
    const item = `/api/items/${result.item.id}`;
    expect(await (await buyer.get(`${item}/grants`)).json()).toMatchObject({ grants: [] });
    expect((await other.get(item)).status).toBe(404);
    const another = await buyer.copy(choice);
    expect(another.status).toBe(201);
    expect(((await another.json()) as typeof result).item.id).not.toBe(result.item.id);
    await builds.drain(2000);
    expect(producer.produce).not.toHaveBeenCalled();
    save([]);
    expect(await (await buyer.list()).json()).toEqual({ deliveries: [] });
    expect((await buyer.copy(choice)).status).toBe(404);
    const original = await buyer.get(`${item}/versions/${result.version.id}/content?download=1`);
    expect(Buffer.from(await original.arrayBuffer())).toEqual(Buffer.from(second.html));
  });

  it("checks the full selection and explicit consent again before any import", async () => {
    const { buyer, choice, delivery, save } = await setup();
    for (const changed of [
      { confirmed: false },
      { confirmed: undefined },
      { as_user: undefined },
      { html: first.html },
      { share: { organisation: "viewer" } },
    ]) {
      expect((await buyer.copy({ ...choice, ...changed })).status).toBe(400);
    }
    for (const changed of [
      { offerId: "different" },
      { version: "1.0.0" },
      { licenseId: "other" },
      { reviewDigest: digest("changed") },
      { fileId: first.id },
      { sha256: first.sha256 },
    ]) {
      expect((await buyer.copy({ ...choice, ...changed })).status).toBe(409);
    }
    save([{ ...delivery, reviewDigest: digest("replacement terms") }]);
    expect((await buyer.copy(choice)).status).toBe(409);
    save([{ ...delivery, files: [first] }]);
    expect((await buyer.copy(choice)).status).toBe(409);
    expect(await (await buyer.get("/api/items")).json()).toMatchObject({ items: [] });
  });

  it("checks the per-file limit in UTF-8 bytes even with a matching digest", async () => {
    const { buyer, choice, delivery, save } = await setup();
    const atLimit = "é".repeat(1024 * 1024);
    for (const html of [atLimit, `${atLimit}x`]) {
      save([{ ...delivery, files: [{ ...first, html, sha256: digest(html) }, second] }]);
      expect((await buyer.copy(choice)).status).toBe(html === atLimit ? 201 : 503);
    }
  });

  it("accepts a valid 32 MiB snapshot but rejects one more byte of JSON whitespace", async () => {
    const { buyer, path } = await setup();
    const limit = 32 * 1024 * 1024;
    appendFileSync(path, Buffer.alloc(limit - statSync(path).size, 0x20));
    expect((await buyer.list()).status).toBe(200);
    appendFileSync(path, "\n");
    expect((await buyer.list()).status).toBe(503);
  });

  it("rejects any bad bundle file, ambiguous or missing delivery, then recovers from a corrected snapshot", async () => {
    const { buyer, choice, delivery, save, path } = await setup();
    for (const entries of [
      [delivery, delivery],
      [{ ...delivery, files: [first, first] }],
      [{ ...delivery, files: [first, second, { ...first, id: "third", html: "changed" }] }],
      [{ ...delivery, status: "refunded" }],
      [{ ...delivery, files: [file("long", "A".repeat(201))] }],
    ]) {
      save(entries);
      expect((await buyer.copy(choice)).status).toBe(503);
    }
    save([delivery], "live");
    expect((await buyer.list()).status).toBe(503);
    writeFileSync(path, "not-json-private-marker");
    const failed = await buyer.list();
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain("private-marker");
    rmSync(path);
    expect((await buyer.copy(choice)).status).toBe(503);
    expect(await (await buyer.get("/api/items")).json()).toMatchObject({ items: [] });
    save([delivery]);
    expect((await buyer.copy(choice)).status).toBe(201);
  });

  it("keeps licensed HTML out of CLI and MCP catalog search and preparation even for the buyer", async () => {
    const { hub, buyer } = await setup();
    const agent = devAgent(buyer.address, ["read", "publish"]);
    const call = async (args: object) => {
      const res = await hub.app.request("/mcp", {
        method: "POST",
        headers: { ...agent, ...nativeMcpHeaders("tools/call", "templates") },
        body: JSON.stringify(nativeMcpRequest("tools/call", { name: "templates", arguments: args })),
      });
      expect(res.status).toBe(200);
      const { result } = (await res.json()) as { result: { content: [{ text: string }] } };
      return JSON.parse(result.content[0].text);
    };
    const search = { action: "search" };
    const prepare = {
      action: "prepare",
      template_id: "studio/studio-kit",
      version: "2.0.0",
      sha256: second.sha256,
      confirmed: true,
    };
    const cli = (body: object) => hub.app.request("/api/cli/templates", json("POST", body, agent));
    expect(await (await cli(search)).json()).toEqual({ templates: [] });
    expect(await call(search)).toEqual({ templates: [] });
    expect((await cli(prepare)).status).toBe(404);
    expect(await call(prepare)).toMatchObject({ error: { code: "not_found" } });
  });
});
