// Full hub integration tests for the `ai` bridge capability (`ai.ask`, Milestone 7,
//): D8 Option (a) policy gating, `served` gating when unconfigured,
// parameter validation, per-artifact rate limiting across viewers/renders, per-item and
// process-wide concurrency caps, 24h rolling token budget exhaustion & window reset,
// Phase 3 mid-call revocation (capability revoke & share removal), upstream error mapping,
// audit hygiene, and secret isolation with `echoSecrets = true`.

import { DwsAiGatewayClient, stateBridgeModule } from "@artifact-hub/core";
import { type FakeAiGateway, startFakeAiGateway } from "@artifact-hub/core/testing/ai";
import { BRIDGE_PROTOCOL_VERSION } from "@artifact-hub/sandbox";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BridgeService } from "../src/bridge.js";
import { loadConfig } from "../src/config.js";
import { baseEnv, email, type Hub, json, makeHub, session, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

// biome-ignore lint/suspicious/noExplicitAny: HTTP responses are parsed JSON from the wire
type Json = any;

let gateway: FakeAiGateway;

beforeAll(async () => {
  gateway = await startFakeAiGateway();
});

afterAll(async () => {
  await gateway.stop();
});

beforeEach(() => {
  gateway.reset();
});

function callBody(params: Record<string, unknown>, method = "ai.ask"): string {
  return JSON.stringify({ hub: "call", v: BRIDGE_PROTOCOL_VERSION, id: "0123456789abcdef", method, params });
}

interface AiHubResult {
  hub: Hub;
  bridge: BridgeService;
  logs: string[];
  client: DwsAiGatewayClient;
}

function makeAiHub(
  env: Record<string, string | undefined> = {},
  opts: { now?: () => number; client?: Partial<ConstructorParameters<typeof DwsAiGatewayClient>[0]> } = {},
): AiHubResult {
  const logs: string[] = [];
  const fullEnv = { AI_GATEWAY_API_KEY: gateway.apiKey, AI_GATEWAY_BASE_URL: gateway.baseUrl, ...env };
  const config = loadConfig(baseEnv(fullEnv));
  const client = new DwsAiGatewayClient({
    apiKey: gateway.apiKey,
    baseUrl: gateway.baseUrl,
    allowedModels: config.ai.models,
    defaultModel: config.ai.defaultModel,
    ...opts.client,
  });
  const bridge = new BridgeService(config, opts.now ? { now: opts.now } : {});
  const hub = makeHub(t.db, fullEnv, {
    ai: client,
    bridge,
    log: {
      warn: (m: unknown) => logs.push(String(m)),
      error: (m: unknown) => logs.push(String(m)),
    },
  });
  return { hub, bridge, logs, client };
}

async function publishAiItem(
  hub: Hub,
  ownerEmail: string,
  opts: { capabilities?: string[]; dataClass?: "working" | "confidential" | "customer"; title?: string } = {},
) {
  const res = await hub.app.request(
    "/api/items",
    json(
      "POST",
      {
        kind: "html",
        title: opts.title ?? "AI Page",
        html: "<!doctype html><h1>AI Page</h1><script>void 0</script>",
        data_class: opts.dataClass ?? "working",
        capabilities: opts.capabilities ?? ["ai"],
      },
      session(ownerEmail),
    ),
  );
  expect(res.status, await res.clone().text()).toBe(201);
  const body = (await res.json()) as Json;
  return { itemId: body.item.id as string, versionId: body.version.id as string };
}

async function approveAi(hub: Hub, ownerEmail: string, itemId: string) {
  const res = await hub.app.request(
    `/api/items/${itemId}/capabilities`,
    json("PUT", { approve: ["ai"] }, session(ownerEmail)),
  );
  expect(res.status, await res.clone().text()).toBe(200);
}

async function renderItem(hub: Hub, userEmail: string, itemId: string) {
  const res = await hub.app.request(`/api/items/${itemId}/versions/current/render`, {
    headers: session(userEmail),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  const body = (await res.json()) as Json;
  return body.render_id as string;
}

async function callAi(
  hub: Hub,
  userEmail: string,
  item: { itemId: string; versionId: string },
  renderId: string,
  params: Record<string, unknown>,
  extra: { signal?: AbortSignal; rawBody?: string } = {},
) {
  const res = await hub.app.request(`/api/items/${item.itemId}/versions/${item.versionId}/bridge`, {
    method: "POST",
    headers: {
      ...session(userEmail),
      "Content-Type": "application/json",
      "X-Hub-Render": renderId,
    },
    body: extra.rawBody ?? callBody(params),
    ...(extra.signal ? { signal: extra.signal } : {}),
  });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Json, headers: res.headers };
}

async function auditRowsFor(itemId: string, action?: string) {
  if (action) {
    return t.handle.sql<
      { action: string; outcome: string; reason: string | null; actor_user_id: string | null; detail: Json }[]
    >`SELECT action, outcome, reason, actor_user_id, detail
      FROM audit_events WHERE item_id = ${itemId} AND action = ${action} ORDER BY at, id`;
  }
  return t.handle.sql<
    { action: string; outcome: string; reason: string | null; actor_user_id: string | null; detail: Json }[]
  >`SELECT action, outcome, reason, actor_user_id, detail
    FROM audit_events WHERE item_id = ${itemId} ORDER BY at, id`;
}

describe("ai capability policy & served gating (D8 Option (a))", () => {
  it("when AI is unconfigured, ai is not_effective, cannot be approved, and ai.ask is unknown_method", async () => {
    const hub = makeHub(t.db);
    const owner = email("unconf-owner");
    const item = await publishAiItem(hub, owner);

    const getRes = await hub.app.request(`/api/items/${item.itemId}`, { headers: session(owner) });
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as Json;
    expect(getBody.item.capabilities.status).toEqual({ ai: "not_effective" });
    expect(getBody.item.capabilities.effective).toEqual([]);

    const approveRes = await hub.app.request(
      `/api/items/${item.itemId}/capabilities`,
      json("PUT", { approve: ["ai"] }, session(owner)),
    );
    expect(approveRes.status).toBe(400);

    const renderId = await renderItem(hub, owner, item.itemId);
    const ans = await callAi(hub, owner, item, renderId, { prompt: "hello" });
    expect(ans.status).toBe(400);
    expect(ans.body).toMatchObject({ ok: false, error: { code: "unknown_method" } });
    expect(gateway.requests).toHaveLength(0);
  });

  it("confidential (even interactive) and customer items keep ai not_effective and unapprovable", async () => {
    const { hub } = makeAiHub();
    const owner = email("dataclass-owner");

    const conf = await publishAiItem(hub, owner, { dataClass: "confidential" });
    expect(
      (
        await hub.app.request(
          `/api/items/${conf.itemId}/render-mode`,
          json("PUT", { interactive: true }, session(owner)),
        )
      ).status,
    ).toBe(200);
    const confGet = (await (
      await hub.app.request(`/api/items/${conf.itemId}`, { headers: session(owner) })
    ).json()) as Json;
    expect(confGet.item.capabilities.status).toEqual({ ai: "not_effective" });
    expect(
      (
        await hub.app.request(
          `/api/items/${conf.itemId}/capabilities`,
          json("PUT", { approve: ["ai"] }, session(owner)),
        )
      ).status,
    ).toBe(400);
    const confRender = await renderItem(hub, owner, conf.itemId);
    const confCall = await callAi(hub, owner, conf, confRender, { prompt: "secret data" });
    expect(confCall.status).toBe(403);
    expect(confCall.body).toMatchObject({
      ok: false,
      error: { code: "not_effective", capability: "ai" },
    });

    const cust = await publishAiItem(hub, owner, { dataClass: "working" });
    await t.handle
      .sql`UPDATE items SET data_class = 'customer', html_interactive = true WHERE id = ${cust.itemId}`;
    const custGet = (await (
      await hub.app.request(`/api/items/${cust.itemId}`, { headers: session(owner) })
    ).json()) as Json;
    expect(custGet.item.capabilities.status).toEqual({ ai: "not_effective" });
    expect(
      (
        await hub.app.request(
          `/api/items/${cust.itemId}/capabilities`,
          json("PUT", { approve: ["ai"] }, session(owner)),
        )
      ).status,
    ).toBe(400);
    expect(gateway.requests).toHaveLength(0);
  });

  it("working interactive item: not_declared -> not_approved -> approved succeeds -> revoked returns not_approved", async () => {
    const { hub } = makeAiHub();
    const owner = email("lifecycle-owner");

    // Undeclared
    const undeclared = await publishAiItem(hub, owner, { capabilities: [] });
    const undeclaredRender = await renderItem(hub, owner, undeclared.itemId);
    const r0 = await callAi(hub, owner, undeclared, undeclaredRender, { prompt: "hi" });
    expect(r0.status).toBe(403);
    expect(r0.body).toMatchObject({ ok: false, error: { code: "not_declared", capability: "ai" } });

    // Declared, unapproved
    const item = await publishAiItem(hub, owner, { capabilities: ["ai"] });
    const renderId = await renderItem(hub, owner, item.itemId);
    const r1 = await callAi(hub, owner, item, renderId, { prompt: "hi" });
    expect(r1.status).toBe(403);
    expect(r1.body).toMatchObject({ ok: false, error: { code: "not_approved", capability: "ai" } });
    expect(gateway.requests).toHaveLength(0);

    // Approve -> succeeds on the same render
    await approveAi(hub, owner, item.itemId);
    gateway.reply = () => ({
      text: "The answer is 42.",
      model: "nutrient-m",
      finishReason: "stop",
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    });
    const r2 = await callAi(hub, owner, item, renderId, { prompt: "What is the answer?" });
    expect(r2.status).toBe(200);
    expect(r2.body).toEqual({
      ok: true,
      result: {
        text: "The answer is 42.",
        model: "nutrient-m",
        finish_reason: "stop",
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      },
    });

    // Revoke -> immediate refusal
    const revokeRes = await hub.app.request(
      `/api/items/${item.itemId}/capabilities`,
      json("PUT", { revoke: ["ai"] }, session(owner)),
    );
    expect(revokeRes.status).toBe(200);
    const r3 = await callAi(hub, owner, item, renderId, { prompt: "still allowed?" });
    expect(r3.status).toBe(403);
    expect(r3.body).toMatchObject({ ok: false, error: { code: "not_approved", capability: "ai" } });
    expect(gateway.completions()).toHaveLength(1);
  });
});

describe("ai.ask strict parameter validation", () => {
  it("validates prompt/messages/system/model/max_tokens/temperature and maxInputChars before any upstream request", async () => {
    const { hub } = makeAiHub({ AI_MAX_OUTPUT_TOKENS: "512", AI_MAX_INPUT_CHARS: "200" });
    const owner = email("params-owner");
    const item = await publishAiItem(hub, owner);
    await approveAi(hub, owner, item.itemId);
    const renderId = await renderItem(hub, owner, item.itemId);

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["neither prompt nor messages", {}],
      ["both prompt and messages", { prompt: "hi", messages: [{ role: "user", content: "hi" }] }],
      ["unknown key", { prompt: "hi", user_id: "leak" }],
      ["empty prompt", { prompt: "" }],
      ["whitespace prompt", { prompt: "   " }],
      ["empty system", { prompt: "hi", system: "  " }],
      ["empty messages", { messages: [] }],
      ["bad message role", { messages: [{ role: "tool", content: "hi" }] }],
      ["message extra key", { messages: [{ role: "user", content: "hi", name: "alice" }] }],
      ["empty message content", { messages: [{ role: "user", content: "   " }] }],
      ["disallowed model", { prompt: "hi", model: "gpt-4o" }],
      ["max_tokens zero", { prompt: "hi", max_tokens: 0 }],
      ["max_tokens float", { prompt: "hi", max_tokens: 12.5 }],
      ["max_tokens over ceiling", { prompt: "hi", max_tokens: 513 }],
      ["temperature negative", { prompt: "hi", temperature: -0.1 }],
      ["temperature over 2", { prompt: "hi", temperature: 2.1 }],
    ];

    for (const [label, params] of invalidCases) {
      const res = await callAi(hub, owner, item, renderId, params);
      expect([label, res.status, res.body.error?.code]).toEqual([label, 400, "invalid_params"]);
    }

    // Lone surrogate in JSON-escaped string is refused as invalid_params.
    const surrogateRaw =
      '{"hub":"call","v":1,"id":"0123456789abcdef","method":"ai.ask","params":{"prompt":"\\ud800"}}';
    const surrRes = await callAi(hub, owner, item, renderId, {}, { rawBody: surrogateRaw });
    expect([surrRes.status, surrRes.body.error?.code]).toEqual([400, "invalid_params"]);

    // Over AI_MAX_INPUT_CHARS (counting system + prompt combined) -> 413 too_large
    const tooLong = await callAi(hub, owner, item, renderId, {
      system: "s".repeat(100),
      prompt: "p".repeat(101),
    });
    expect([tooLong.status, tooLong.body.error?.code]).toEqual([413, "too_large"]);

    expect(gateway.requests).toHaveLength(0);

    // Valid messages + system + model + max_tokens + temperature succeeds and sends exact payload
    const ok = await callAi(hub, owner, item, renderId, {
      system: "Be brief.",
      messages: [
        { role: "user", content: "Hi" },
        { role: "assistant", content: "Hello" },
        { role: "user", content: "Summarize" },
      ],
      model: "nutrient-s",
      max_tokens: 512,
      temperature: 0.5,
    });
    expect(ok.status).toBe(200);
    expect(gateway.completions()).toHaveLength(1);
    expect(gateway.completions()[0]?.body).toEqual({
      model: "nutrient-s",
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Hi" },
        { role: "assistant", content: "Hello" },
        { role: "user", content: "Summarize" },
      ],
      max_tokens: 512,
      temperature: 0.5,
    });
  });
});

describe("per-artifact rate limiting, concurrency caps, and 24h rolling token budget", () => {
  it("enforces per-artifact AI rate limit across two viewers/renders of the same item without affecting other items", async () => {
    let now = Date.now();
    const { hub } = makeAiHub({ AI_RATE_MAX_CALLS: "2", AI_RATE_WINDOW_SECONDS: "60" }, { now: () => now });
    const owner = email("rate-owner");
    const viewer = email("rate-viewer");

    const item1 = await publishAiItem(hub, owner, { title: "Shared Item" });
    const item2 = await publishAiItem(hub, owner, { title: "Other Item" });
    await approveAi(hub, owner, item1.itemId);
    await approveAi(hub, owner, item2.itemId);
    expect(
      (
        await hub.app.request(
          `/api/items/${item1.itemId}/share`,
          json("POST", { people: [{ email: viewer, role: "viewer" }] }, session(owner)),
        )
      ).status,
    ).toBe(200);

    const ownerRender1 = await renderItem(hub, owner, item1.itemId);
    const viewerRender1 = await renderItem(hub, viewer, item1.itemId);
    const ownerRender2 = await renderItem(hub, owner, item2.itemId);

    // Call 1 (owner on item1) -> 200
    expect((await callAi(hub, owner, item1, ownerRender1, { prompt: "one" })).status).toBe(200);
    // Call 2 (viewer on item1, different render & person!) -> 200
    expect((await callAi(hub, viewer, item1, viewerRender1, { prompt: "two" })).status).toBe(200);
    // Call 3 (viewer on item1) -> 429 rate_limited (shared artifact bucket!)
    const limited = await callAi(hub, viewer, item1, viewerRender1, { prompt: "three" });
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({
      ok: false,
      error: { code: "rate_limited", retry_after_ms: 60_000 },
    });
    expect(gateway.completions()).toHaveLength(2);

    // Item 2 is completely unaffected
    expect((await callAi(hub, owner, item2, ownerRender2, { prompt: "item2" })).status).toBe(200);

    // Advance clock past the 60s window -> item1 allowed again
    now += 60_000;
    expect((await callAi(hub, owner, item1, ownerRender1, { prompt: "after window" })).status).toBe(200);
  });

  it("enforces per-item and process-wide AI concurrency limits and releases slots after completion", async () => {
    const { hub, bridge } = makeAiHub({
      AI_MAX_IN_FLIGHT_PER_ITEM: "2",
      AI_MAX_IN_FLIGHT: "3",
    });
    const owner = email("conc-owner");
    const item1 = await publishAiItem(hub, owner, { title: "Conc 1" });
    const item2 = await publishAiItem(hub, owner, { title: "Conc 2" });
    await approveAi(hub, owner, item1.itemId);
    await approveAi(hub, owner, item2.itemId);
    const r1 = await renderItem(hub, owner, item1.itemId);
    const r2 = await renderItem(hub, owner, item2.itemId);

    const h1 = gateway.holdNext();
    const h2 = gateway.holdNext();
    const h3 = gateway.holdNext();

    const p1 = callAi(hub, owner, item1, r1, { prompt: "c1" });
    await h1.arrived;
    const p2 = callAi(hub, owner, item1, r1, { prompt: "c2" });
    await h2.arrived;

    // 3rd concurrent call on item1 hits AI_MAX_IN_FLIGHT_PER_ITEM=2 -> 503 busy
    const overItem = await callAi(hub, owner, item1, r1, { prompt: "c3-item" });
    expect(overItem.status).toBe(503);
    expect(overItem.body).toMatchObject({ error: { code: "busy" } });
    expect(overItem.headers.get("retry-after")).toBe("1");

    // 1st concurrent call on item2 takes the 3rd process-wide slot
    const p3 = callAi(hub, owner, item2, r2, { prompt: "c3-proc" });
    await h3.arrived;
    expect(bridge.aiAdmission.inFlight).toBe(3);

    // 2nd call on item2 hits AI_MAX_IN_FLIGHT=3 -> 503 busy
    const overProc = await callAi(hub, owner, item2, r2, { prompt: "c4-proc" });
    expect(overProc.status).toBe(503);
    expect(overProc.body).toMatchObject({ error: { code: "busy" } });

    h1.release();
    h2.release();
    h3.release();
    const [res1, res2, res3] = await Promise.all([p1, p2, p3]);
    expect([res1.status, res2.status, res3.status]).toEqual([200, 200, 200]);
    expect(bridge.aiAdmission.inFlight).toBe(0);
    expect(bridge.aiAdmission.items).toBe(0);
  });

  it("enforces per-artifact 24h rolling token budget and resets as entries age out", async () => {
    let now = Date.now();
    const { hub, bridge } = makeAiHub(
      { AI_DAILY_TOKEN_BUDGET_PER_ITEM: "100", BRIDGE_RENDER_MAX_AGE_SECONDS: "172800" },
      { now: () => now },
    );
    const owner = email("budget-owner");
    const viewer = email("budget-viewer");
    const item = await publishAiItem(hub, owner);
    await approveAi(hub, owner, item.itemId);
    expect(
      (
        await hub.app.request(
          `/api/items/${item.itemId}/share`,
          json("POST", { people: [{ email: viewer, role: "viewer" }] }, session(owner)),
        )
      ).status,
    ).toBe(200);
    const ownerRender = await renderItem(hub, owner, item.itemId);
    const viewerRender = await renderItem(hub, viewer, item.itemId);

    // Call 1 at t0: 60 tokens
    gateway.reply = () => ({
      text: "first",
      usage: { promptTokens: 20, completionTokens: 40, totalTokens: 60 },
    });
    expect((await callAi(hub, owner, item, ownerRender, { prompt: "first" })).status).toBe(200);
    expect(bridge.aiTokens.used(item.itemId)).toBe(60);

    // Call 2 at t0 + 1000ms (viewer): 50 tokens -> total 110 >= 100
    now += 1000;
    gateway.reply = () => ({
      text: "second",
      usage: { promptTokens: 20, completionTokens: 30, totalTokens: 50 },
    });
    expect((await callAi(hub, viewer, item, viewerRender, { prompt: "second" })).status).toBe(200);
    expect(bridge.aiTokens.used(item.itemId)).toBe(110);

    // Call 3: budget exhausted -> 409 limit_reached (ai_budget), zero upstream call
    const exhausted = await callAi(hub, owner, item, ownerRender, { prompt: "third" });
    expect(exhausted.status).toBe(409);
    expect(exhausted.body).toEqual({
      ok: false,
      error: {
        code: "limit_reached",
        message: "A limit of this item has been reached.",
        limit: "ai_budget",
      },
    });
    expect(gateway.completions()).toHaveLength(2);

    // 1 ms before the first entry expires (24h - 1001ms after call 2 = 24h - 1ms after call 1)
    now += 24 * 60 * 60 * 1000 - 1001;
    expect((await callAi(hub, owner, item, ownerRender, { prompt: "still over" })).status).toBe(409);

    // Exact 24h after call 1: first 60 tokens roll off, leaving 50 < 100 -> allowed again!
    now += 1;
    expect(bridge.aiTokens.used(item.itemId)).toBe(50);
    gateway.reply = () => ({
      text: "recovered",
      usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
    });
    const afterReset = await callAi(hub, owner, item, ownerRender, { prompt: "after 24h" });
    expect(afterReset.status).toBe(200);
    expect(bridge.aiTokens.used(item.itemId)).toBe(70);
  });
});

describe("Phase 3 mid-call revocation enforcement", () => {
  it("refuses delivery when ai capability is revoked mid-call, writes denied bridge.call and zero bridge.ai_call, and still charges tokens", async () => {
    const { hub, bridge } = makeAiHub();
    const owner = email("revcap-owner");
    const item = await publishAiItem(hub, owner);
    await approveAi(hub, owner, item.itemId);
    const renderId = await renderItem(hub, owner, item.itemId);

    const secretCompletion = "CONFIDENTIAL_MODEL_OUTPUT_MUST_NOT_BE_DELIVERED";
    gateway.reply = () => ({
      text: secretCompletion,
      usage: { promptTokens: 30, completionTokens: 45, totalTokens: 75 },
    });

    const hold = gateway.holdNext();
    const pending = callAi(hub, owner, item, renderId, { prompt: "mid-call revoke test" });
    await hold.arrived;

    // Owner revokes `ai` while the upstream AI call is in flight.
    const revokeRes = await hub.app.request(
      `/api/items/${item.itemId}/capabilities`,
      json("PUT", { revoke: ["ai"] }, session(owner)),
    );
    expect(revokeRes.status).toBe(200);

    hold.release();
    const res = await pending;
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ ok: false, error: { code: "not_approved", capability: "ai" } });
    expect(res.text).not.toContain(secretCompletion);

    // Spent tokens were still metered so mid-flight revocation cannot bypass budgets.
    expect(bridge.aiTokens.used(item.itemId)).toBe(75);

    // Denied bridge.call written; ZERO bridge.ai_call written.
    expect(await auditRowsFor(item.itemId, "bridge.ai_call")).toEqual([]);
    const deniedRows = await auditRowsFor(item.itemId, "bridge.call");
    expect(deniedRows).toHaveLength(1);
    expect(deniedRows[0]).toMatchObject({
      action: "bridge.call",
      outcome: "denied",
      reason: "not_approved",
      detail: { method: "ai.ask", code: "not_approved", renderId },
    });
  });

  it("refuses delivery when viewer share is removed mid-call, writes denied bridge.call and zero bridge.ai_call, and still charges tokens", async () => {
    const { hub, bridge } = makeAiHub();
    const owner = email("revshare-owner");
    const viewer = email("revshare-viewer");
    const item = await publishAiItem(hub, owner);
    await approveAi(hub, owner, item.itemId);
    expect(
      (
        await hub.app.request(
          `/api/items/${item.itemId}/share`,
          json("POST", { people: [{ email: viewer, role: "viewer" }] }, session(owner)),
        )
      ).status,
    ).toBe(200);
    const viewerRender = await renderItem(hub, viewer, item.itemId);

    const secretCompletion = "REVOKED_VIEWER_MUST_NOT_SEE_THIS";
    gateway.reply = () => ({
      text: secretCompletion,
      usage: { promptTokens: 20, completionTokens: 25, totalTokens: 45 },
    });

    const hold = gateway.holdNext();
    const pending = callAi(hub, viewer, item, viewerRender, { prompt: "mid-call unshare test" });
    await hold.arrived;

    // Owner removes viewer's share while Phase 2 is in flight.
    const unshareRes = await hub.app.request(
      `/api/items/${item.itemId}/share`,
      json("POST", { remove_people: [viewer] }, session(owner)),
    );
    expect(unshareRes.status).toBe(200);

    hold.release();
    const res = await pending;
    expect(res.status).toBe(404);
    expect(res.text).not.toContain(secretCompletion);
    expect(bridge.aiTokens.used(item.itemId)).toBe(45);

    expect(await auditRowsFor(item.itemId, "bridge.ai_call")).toEqual([]);
    const deniedRows = await auditRowsFor(item.itemId, "bridge.call");
    expect(deniedRows).toHaveLength(1);
    expect(deniedRows[0]).toMatchObject({
      action: "bridge.call",
      outcome: "denied",
      reason: "no_access",
      detail: { method: "ai.ask", code: "not_found", renderId: viewerRender },
    });
  });
});

describe("upstream error mapping, audit hygiene, and zero secret leakage", () => {
  it("maps upstream 429/400/413/401/500/abort cleanly and never leaks API key even with echoSecrets=true", async () => {
    gateway.echoSecrets = true;
    const { hub, bridge, logs } = makeAiHub({ BRIDGE_CALL_DEADLINE_SECONDS: "5" });
    const owner = email("errors-owner");
    const item = await publishAiItem(hub, owner);
    await approveAi(hub, owner, item.itemId);
    const renderId = await renderItem(hub, owner, item.itemId);

    const responseTexts: string[] = [];

    // 429 -> 429 rate_limited with retry_after_ms
    gateway.failNext({ status: 429, retryAfter: "3" });
    const r429 = await callAi(hub, owner, item, renderId, { prompt: "rate" });
    responseTexts.push(r429.text);
    expect(r429.status).toBe(429);
    expect(r429.body).toMatchObject({ ok: false, error: { code: "rate_limited", retry_after_ms: 3000 } });

    // 400 -> 400 invalid_params
    gateway.failNext({ status: 400 });
    const r400 = await callAi(hub, owner, item, renderId, { prompt: "bad" });
    responseTexts.push(r400.text);
    expect(r400.status).toBe(400);
    expect(r400.body).toMatchObject({ ok: false, error: { code: "invalid_params" } });

    // 413 -> 413 too_large
    gateway.failNext({ status: 413 });
    const r413 = await callAi(hub, owner, item, renderId, { prompt: "big" });
    responseTexts.push(r413.text);
    expect(r413.status).toBe(413);
    expect(r413.body).toMatchObject({ ok: false, error: { code: "too_large" } });

    // 401 -> 503 unavailable (redacted log, zero key anywhere)
    gateway.failNext({ status: 401 });
    const r401 = await callAi(hub, owner, item, renderId, { prompt: "auth" });
    responseTexts.push(r401.text);
    expect(r401.status).toBe(503);
    expect(r401.body).toMatchObject({ error: { code: "unavailable" } });

    // 500 -> 503 unavailable (redacted log, zero key anywhere)
    gateway.failNext({ status: 500 });
    const r500 = await callAi(hub, owner, item, renderId, { prompt: "boom" });
    responseTexts.push(r500.text);
    expect(r500.status).toBe(503);
    expect(r500.body).toMatchObject({ error: { code: "unavailable" } });

    // Client abort mid-call -> 503 deadline_exceeded and slot released
    const hold = gateway.holdNext();
    const ac = new AbortController();
    const pending = callAi(hub, owner, item, renderId, { prompt: "abort me" }, { signal: ac.signal });
    await hold.arrived;
    ac.abort();
    const rAbort = await pending;
    hold.release();
    responseTexts.push(rAbort.text);
    expect(rAbort.status).toBe(503);
    expect(rAbort.body).toMatchObject({ error: { code: "deadline_exceeded" } });
    // Wait a tick for finally() release to settle.
    await new Promise((r) => setTimeout(r, 20));
    expect(bridge.aiAdmission.inFlight).toBe(0);

    // /api/config readiness & zero key leakage
    const cfgRes = await hub.app.request("/api/config", { headers: session(owner) });
    const cfgText = await cfgRes.text();
    responseTexts.push(cfgText);
    expect(JSON.parse(cfgText).ai).toEqual({
      status: "ready",
      models: ["nutrient-s", "nutrient-m", "nutrient-l"],
    });

    // Verify zero API key anywhere in config, responses, or logs.
    expect(logs.length).toBeGreaterThanOrEqual(2);
    const everything = JSON.stringify({ config: hub.config, responseTexts, logs });
    expect(everything).not.toContain(gateway.apiKey);
    expect(everything).not.toContain(gateway.apiKey.slice(0, 12));
    expect(logs.some((l) => l.includes("[redacted]"))).toBe(true);
  });

  it("writes bridge.ai_call audit row with exact token counts and ZERO prompt text, completion text, or API key", async () => {
    const { hub } = makeAiHub();
    const owner = email("audit-owner");
    const item = await publishAiItem(hub, owner);
    await approveAi(hub, owner, item.itemId);
    const renderId = await renderItem(hub, owner, item.itemId);

    const promptSentinel = "SENSITIVE_PROMPT_SENTINEL_8842";
    const completionSentinel = "SENSITIVE_COMPLETION_SENTINEL_9917";
    gateway.reply = () => ({
      text: completionSentinel,
      model: "nutrient-l",
      finishReason: "stop",
      usage: { promptTokens: 17, completionTokens: 29, totalTokens: 46 },
    });

    const res = await callAi(hub, owner, item, renderId, {
      prompt: promptSentinel,
      model: "nutrient-l",
    });
    expect(res.status).toBe(200);
    expect(res.body.result.text).toBe(completionSentinel);

    const rows = await auditRowsFor(item.itemId, "bridge.ai_call");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: "bridge.ai_call",
      outcome: "allowed",
      detail: {
        method: "ai.ask",
        model: "nutrient-l",
        promptTokens: 17,
        completionTokens: 29,
        totalTokens: 46,
        renderId,
      },
    });
    const allAudits = JSON.stringify(await auditRowsFor(item.itemId));
    expect(allAudits).not.toContain(promptSentinel);
    expect(allAudits).not.toContain(completionSentinel);
    expect(allAudits).not.toContain(gateway.apiKey);
  });

  it("maps completions over BRIDGE_ANSWER_MAX_BYTES (65,280 B) and under 256 KiB to 413 too_large, charges tokens, and logs no defect", async () => {
    const { hub, bridge, logs } = makeAiHub();
    const owner = email("oversized-owner");
    const item = await publishAiItem(hub, owner);
    await approveAi(hub, owner, item.itemId);
    const renderId = await renderItem(hub, owner, item.itemId);

    // 70,000 bytes fits under DwsAiGatewayClient's 256 KiB cap but exceeds BRIDGE_ANSWER_MAX_BYTES (65,280).
    const bigText = "x".repeat(70_000);
    gateway.reply = () => ({
      text: bigText,
      model: "nutrient-m",
      finishReason: "stop",
      usage: { promptTokens: 25, completionTokens: 17_500, totalTokens: 17_525 },
    });

    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await callAi(hub, owner, item, renderId, { prompt: "write a huge answer" });
      expect(res.status).toBe(413);
      expect(res.body).toEqual({
        ok: false,
        error: {
          code: "too_large",
          message: "The message or the value is too large.",
        },
      });
      // Upstream tokens were still metered, slots were released, no defect logged, no allowed audit written.
      expect(bridge.aiTokens.used(item.itemId)).toBe(17_525);
      expect(bridge.aiAdmission.inFlight).toBe(0);
      expect(bridge.aiAdmission.items).toBe(0);
      expect(logs).toEqual([]);
      expect(consoleSpy).not.toHaveBeenCalled();
      expect(await auditRowsFor(item.itemId, "bridge.ai_call")).toEqual([]);
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it("falls back to requestedModel when upstream returns an oversized or invalid model name, keeping Phase 3 audit valid", async () => {
    const { hub } = makeAiHub();
    const owner = email("modelbound-owner");
    const item = await publishAiItem(hub, owner);
    await approveAi(hub, owner, item.itemId);
    const renderId = await renderItem(hub, owner, item.itemId);

    for (const badModel of ["m".repeat(5000), "<script>alert(1)</script>"]) {
      gateway.reply = () => ({
        text: "safe answer",
        model: badModel,
        finishReason: "stop",
        usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
      });
      const res = await callAi(hub, owner, item, renderId, { prompt: "hi", model: "nutrient-s" });
      expect(res.status).toBe(200);
      expect(res.body.result.model).toBe("nutrient-s");
    }

    const rows = await auditRowsFor(item.itemId, "bridge.ai_call");
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.detail.model)).toEqual(["nutrient-s", "nutrient-s"]);
  });

  it("checks token budget before rate limit so repeated calls on an exhausted artifact stay 409 ai_budget", async () => {
    const { hub } = makeAiHub({
      AI_RATE_MAX_CALLS: "2",
      AI_RATE_WINDOW_SECONDS: "60",
      AI_DAILY_TOKEN_BUDGET_PER_ITEM: "50",
    });
    const owner = email("budget-order-owner");
    const item = await publishAiItem(hub, owner);
    await approveAi(hub, owner, item.itemId);
    const renderId = await renderItem(hub, owner, item.itemId);

    gateway.reply = () => ({
      text: "spent",
      usage: { promptTokens: 20, completionTokens: 40, totalTokens: 60 },
    });
    expect((await callAi(hub, owner, item, renderId, { prompt: "exhaust" })).status).toBe(200);

    // Repeated calls beyond AI_RATE_MAX_CALLS must keep answering 409 limit_reached (ai_budget), never 429.
    for (let i = 0; i < 4; i++) {
      const res = await callAi(hub, owner, item, renderId, { prompt: `after-${i}` });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ ok: false, error: { code: "limit_reached", limit: "ai_budget" } });
    }
    expect(gateway.completions()).toHaveLength(1);
  });

  it("GET /api/config reports ai not_configured when bridgeModules omits the ai module", async () => {
    const fullEnv = { AI_GATEWAY_API_KEY: gateway.apiKey, AI_GATEWAY_BASE_URL: gateway.baseUrl };
    const client = new DwsAiGatewayClient({ apiKey: gateway.apiKey, baseUrl: gateway.baseUrl });
    const hub = makeHub(t.db, fullEnv, {
      ai: client,
      bridgeModules: [stateBridgeModule],
    });
    const owner = email("unserved-owner");
    const res = await hub.app.request("/api/config", { headers: session(owner) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Json;
    expect(body.ai).toEqual({ status: "not_configured", models: [] });
  });
});
