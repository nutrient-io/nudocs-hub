import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SkillsClient, SkillVerificationError } from "@modelcontextprotocol/client/ext/skills";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { MCP_TOOL_NAMES } from "../src/mcp.js";
import { loadMcpSkills, MCP_SKILL_RESOURCE_URIS, MCP_SKILL_URI, MCP_SKILLS_ROOT } from "../src/mcp-skills.js";
import { WaitService } from "../src/waits.js";
import { devAgent, email, type Hub, makeHub, session, useTestDatabase } from "./helpers.js";
import { nativeMcpHeaders, nativeMcpRequest } from "./mcp-client.js";

// biome-ignore lint/suspicious/noExplicitAny: JSON-RPC envelopes read back from the wire
type Json = any;
async function responseJson(response: Response): Promise<Json> {
  return response.json();
}

const t = useTestDatabase();
const clients: Client[] = [];
const roots: string[] = [];
let catalog: SkillCatalog;
beforeAll(async () => {
  catalog = await loadMcpSkills();
});
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function connect(hub: Hub, headers: Record<string, string>) {
  const exchanges: { request: Request; response: Response }[] = [];
  const client = new Client(
    { name: "native-skills-test", version: "1" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${hub.config.appOrigin}/mcp`), {
      requestInit: { headers },
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const response = await hub.app.request(request);
        exchanges.push({ request, response });
        return response;
      },
    }),
  );
  return { client, skills: new SkillsClient(client), exchanges };
}

async function rawPost(
  hub: Hub,
  headers: Record<string, string>,
  method: string,
  params: Record<string, unknown> = {},
  signal?: AbortSignal,
) {
  return hub.app.request("/mcp", {
    method: "POST",
    headers: {
      ...nativeMcpHeaders(method, typeof params.name === "string" ? params.name : undefined),
      // Resource names are already URIs; the protocol compares the header with params.uri verbatim.
      ...(typeof params.uri === "string" ? { "Mcp-Name": params.uri } : {}),
      ...headers,
    },
    signal,
    body: JSON.stringify(nativeMcpRequest(method, params)),
  });
}

async function fixtureRoot() {
  const root = await mkdtemp(join(tmpdir(), "hub-mcp-skills-"));
  roots.push(root);
  return root;
}

async function fixtureCatalog(root: string) {
  await mkdir(join(root, "artifact-hub/references"), { recursive: true });
  await writeFile(
    join(root, "artifact-hub/SKILL.md"),
    "---\nname: artifact-hub\ndescription: Publish and revise internal artifacts.\n---\n# Artifact Hub\n",
  );
  await writeFile(join(root, "artifact-hub/references/cli.md"), "# CLI\nUse hub.\n");
  await writeFile(join(root, "artifact-hub/references/mcp.md"), "# MCP\nUse the tools.\n");
  return loadMcpSkills(root);
}

function toolBody(result: { content?: unknown }) {
  const content = result.content as { type: string; text: string }[];
  expect(content).toHaveLength(1);
  expect(content[0]?.type).toBe("text");
  return JSON.parse(content[0]?.text ?? "null");
}

describe("native MCP Skills", () => {
  it("discovers one skill, its exact manifest and verified bytes through the modern SDK", async () => {
    const hub = makeHub(t.db, {}, { mcpSkills: catalog });
    const headers = devAgent(email("skills-reader"), ["read"]);
    const { client, skills, exchanges } = await connect(hub, headers);
    expect(client.getInstructions()).toContain(`load the \`artifact-hub\` skill at \`${MCP_SKILL_URI}\``);
    expect(client.getInstructions()).toContain(
      "If native skill loading is unavailable, use `resources/read`",
    );
    expect(client.getServerCapabilities()).toMatchObject({
      tools: { listChanged: false },
      resources: { listChanged: false },
      extensions: { "io.modelcontextprotocol/skills": {} },
    });
    const listing = await skills.list();
    expect(listing).toMatchObject({ invalid: [], ttlMs: 0, cacheScope: "private" });
    expect(listing.skills).toHaveLength(1);
    const skill = listing.skills[0];
    if (!skill) throw new Error("expected the Artifact Hub skill");
    expect(skill.uri).toBe(MCP_SKILL_URI);
    expect(skill.frontmatter.name).toBe("artifact-hub");
    if (!Array.isArray(skill.resources)) throw new Error("expected a static manifest");
    expect(skill.resources).toHaveLength(3);
    expect(skill.resources.map((resource) => resource.uri).sort()).toEqual(
      [...MCP_SKILL_RESOURCE_URIS].sort(),
    );
    expect((await skills.get(MCP_SKILL_URI)).skill).toEqual(skill);
    for (const resource of skill.resources) {
      const relative = resource.uri.slice("skill://artifact-hub/".length);
      const bytes = await readFile(join(MCP_SKILLS_ROOT, "artifact-hub", relative));
      expect(resource.size).toBe(bytes.length);
      expect(resource.digest).toBe(`sha256:${createHash("sha256").update(bytes).digest("hex")}`);
      const verified = await skills.read(skill, relative === "SKILL.md" ? undefined : relative);
      expect(verified.verified).toBe(true);
      expect(Buffer.from(verified.bytes)).toEqual(bytes);
    }
    const resources = await client.listResources();
    // Progressive discovery lists the skill entry; its manifest names every available reference.
    expect(resources.resources.map((resource) => resource.uri)).toEqual([MCP_SKILL_URI]);
    for (const { request, response } of exchanges) {
      expect(request.method).toBe("POST");
      expect(request.headers.get("MCP-Protocol-Version")).toBe("2026-07-28");
      expect(response.headers.get("Content-Type")).toContain("application/json");
      expect(response.headers.get("MCP-Session-Id")).toBeNull();
    }
  });

  it("serves raw skills methods and resource reads with modern server metadata", async () => {
    const hub = makeHub(t.db, {}, { mcpSkills: catalog });
    const headers = devAgent(email("raw-skills"), ["read"]);
    const listed = await rawPost(hub, headers, "skills/list");
    expect(listed.status).toBe(200);
    const body = await responseJson(listed);
    expect(body.result.skills).toEqual(catalog.entries);
    expect(body.result._meta["io.modelcontextprotocol/serverInfo"].name).toBe("artifact-hub");
    expect(
      (await responseJson(await rawPost(hub, headers, "skills/get", { uri: MCP_SKILL_URI }))).result.skill,
    ).toEqual(catalog.entries[0]);
    const read = await rawPost(hub, headers, "resources/read", { uri: MCP_SKILL_URI });
    const readBody = await responseJson(read);
    expect(readBody.error).toBeUndefined();
    expect(readBody.result.contents[0]).toMatchObject({
      uri: MCP_SKILL_URI,
      text: expect.stringContaining("artifact-hub"),
    });
    const listen = await rawPost(hub, headers, "subscriptions/listen", { notifications: {} });
    expect(listen.headers.get("Content-Type")).toContain("application/json");
    expect((await responseJson(listen)).error).toMatchObject({
      code: -32603,
      message: "Subscription limit reached",
    });
  });

  it("refuses unlisted paths and altered digests, including direct resource requests", async () => {
    const hub = makeHub(t.db, {}, { mcpSkills: catalog });
    const headers = devAgent(email("skills-paths"), ["read"]);
    const { skills } = await connect(hub, headers);
    const skill = (await skills.list()).skills[0];
    if (!skill) throw new Error("expected the Artifact Hub skill");
    const altered = structuredClone(skill);
    if (!Array.isArray(altered.resources)) throw new Error("expected a static manifest");
    const manifest = altered.resources.find((resource) => resource.uri === MCP_SKILL_URI);
    if (!manifest) throw new Error("expected the skill manifest");
    manifest.digest = `sha256:${"0".repeat(64)}`;
    await expect(skills.read(altered)).rejects.toBeInstanceOf(SkillVerificationError);
    for (const path of ["../../package.json", "%2e%2e/package.json", "references/not-shipped.md"]) {
      await expect(skills.read(skill, path)).rejects.toThrow();
      const response = await rawPost(hub, headers, "resources/read", {
        uri: `skill://artifact-hub/${path}`,
      });
      const answer = await responseJson(response);
      expect(answer.error).toBeDefined();
      expect(answer.error.code).not.toBe(-32020); // Rejected resource, rather than a header/body mismatch.
      expect(answer.result).toBeUndefined();
    }
    const unknown = await rawPost(hub, headers, "skills/get", {
      uri: "skill://unknown/SKILL.md",
    });
    expect((await responseJson(unknown)).error).toBeDefined();
  });

  it("requires agent authentication for every native skill and resource method", async () => {
    const hub = makeHub(t.db, {}, { mcpSkills: catalog });
    const owner = email("skills-auth");
    for (const headers of [{}, { Authorization: "Bearer invalid" }, session(owner)]) {
      for (const [method, params] of [
        ["skills/list", {}],
        ["skills/get", { uri: MCP_SKILL_URI }],
        ["resources/list", {}],
        ["resources/templates/list", {}],
        ["resources/read", { uri: MCP_SKILL_URI }],
      ] as const) {
        const response = await rawPost(hub, headers, method, params);
        expect(response.status, method).toBe(401);
        expect((await responseJson(response)).error.code).toBe("unauthenticated");
      }
    }
    const headers = devAgent(owner, ["read"]);
    for (const method of ["GET", "DELETE"]) {
      expect((await hub.app.request("/mcp", { method, headers })).status).toBe(405);
    }
  });

  it("retains tool metadata, strict Hub errors and per-request principal isolation", async () => {
    const hub = makeHub(t.db, {}, { mcpSkills: catalog });
    const a = await connect(hub, devAgent(email("skills-alice"), ["publish", "read"]));
    const b = await connect(hub, devAgent(email("skills-bob"), ["read"]));
    const { tools } = await a.client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([...MCP_TOOL_NAMES]);
    expect(tools.find((tool) => tool.name === "delete_comment")?.annotations?.destructiveHint).toBe(true);
    expect(tools.find((tool) => tool.name === "get")?.inputSchema.additionalProperties).toBe(false);
    for (const [name, args] of [
      ["unknown", {}],
      ["get", {}],
      ["list", { misspelt: true }],
    ] as const) {
      const result = await a.client.callTool({ name, arguments: args });
      expect(result.isError).toBe(true);
      expect(toolBody(result).error.code).toBe("invalid");
    }
    const published = toolBody(
      await a.client.callTool({
        name: "publish_inline",
        arguments: { kind: "html", title: "Alice private", html: "<!doctype html><h1>Alice</h1>" },
      }),
    );
    const denied = await b.client.callTool({ name: "get", arguments: { item_id: published.item.id } });
    expect(denied.isError).toBe(true);
    expect(toolBody(denied).error.code).toBe("not_found");
    expect(
      toolBody(await a.client.callTool({ name: "get", arguments: { item_id: published.item.id } })).item.id,
    ).toBe(published.item.id);
    expect(await a.skills.list()).toEqual(await b.skills.list());
  });

  it("finishes a modern wait and cancels abandoned waits without retaining their slots", async () => {
    const waits = new WaitService({ pollIntervalMs: 10 });
    const hub = makeHub(t.db, {}, { mcpSkills: catalog, waits });
    const headers = devAgent(email("modern-wait"), ["publish", "read"]);
    const { client } = await connect(hub, headers);
    const published = toolBody(
      await client.callTool({
        name: "publish_inline",
        arguments: { kind: "html", title: "Wait", html: "<!doctype html><h1>Wait</h1>" },
      }),
    );
    const finished = await client.callTool({
      name: "wait",
      arguments: { item_id: published.item.id, timeout_seconds: 1 },
    });
    expect(finished.isError).not.toBe(true);
    expect(toolBody(finished).timed_out).toBe(true);
    expect(waits.active).toBe(0);
    const controller = new AbortController();
    const pending = rawPost(
      hub,
      headers,
      "tools/call",
      {
        name: "wait",
        arguments: { item_id: published.item.id, timeout_seconds: 50 },
      },
      controller.signal,
    ).catch(() => undefined);
    await expect.poll(() => waits.active).toBe(1);
    controller.abort();
    await pending;
    await expect.poll(() => waits.active).toBe(0);
  });

  it("refuses files changed after the startup catalog was loaded", async () => {
    const root = await fixtureRoot();
    const fixture = await fixtureCatalog(root);
    const hub = makeHub(t.db, {}, { mcpSkills: fixture });
    const headers = devAgent(email("skills-integrity"), ["read"]);
    const { client } = await connect(hub, headers);
    await writeFile(join(root, "artifact-hub/references/cli.md"), "Changed after startup\n");
    await expect(client.readResource({ uri: "skill://artifact-hub/references/cli.md" })).rejects.toThrow();
  });
});

describe("packaged MCP skills validation", () => {
  it("fails on missing, empty, malformed and unexpectedly expanded catalogs", async () => {
    const root = await fixtureRoot();
    await expect(loadMcpSkills(join(root, "missing"))).rejects.toThrow();
    await expect(loadMcpSkills(root)).rejects.toThrow(/exactly/);
    await fixtureCatalog(root);
    await writeFile(join(root, "artifact-hub/SKILL.md"), "missing frontmatter\n");
    await expect(loadMcpSkills(root)).rejects.toThrow();
    await fixtureCatalog(root);
    await writeFile(join(root, "artifact-hub/references/extra.md"), "Must not ship\n");
    await expect(loadMcpSkills(root)).rejects.toThrow(/exactly/);
  });
});
