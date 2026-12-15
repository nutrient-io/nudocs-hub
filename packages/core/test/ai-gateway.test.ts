// Unit tests for the AiGatewayProvider seam (packages/core/src/aigateway/) against the local
// FakeAiGateway HTTP server. Never calls live DWS or spends production credits.

import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  AI_GATEWAY_DEFAULT_BASE_URL,
  AI_GATEWAY_DEFAULT_MODEL,
  AI_GATEWAY_DEFAULT_MODELS,
  AiGatewayConfigError,
  AiGatewayError,
  aiGatewayFromEnv,
  BridgeError,
  type BridgeExternalMethod,
  createAiBridgeModule,
  DEFAULT_STATE_LIMITS,
  DwsAiGatewayClient,
  publishItem,
  resolveActor,
  runExternalBridgeMethod,
  setCapabilityApprovals,
} from "../src/index.js";
import { type FakeAiGateway, startFakeAiGateway } from "./fake-ai-gateway.js";
import {
  bytes,
  createTestDatabase,
  makeOrg,
  memoryDeps,
  type TestDatabase,
  VIAS,
  type Via,
} from "./helpers.js";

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

const makeClient = (extra: Partial<ConstructorParameters<typeof DwsAiGatewayClient>[0]> = {}) =>
  new DwsAiGatewayClient({
    apiKey: gateway.apiKey,
    baseUrl: gateway.baseUrl,
    ...extra,
  });

async function expectGatewayError(promise: Promise<unknown>): Promise<AiGatewayError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof AiGatewayError) return err;
    throw err;
  }
  throw new Error("expected AiGatewayError");
}

describe("DwsAiGatewayClient: request/response contract", () => {
  it("sends POST <baseUrl>/chat/completions with Bearer auth, default model nutrient-m, and parses result", async () => {
    gateway.reply = () => ({
      text: "Hello from Nutrient AI!",
      model: "nutrient-m",
      finishReason: "stop",
      usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 },
    });

    const client = makeClient();
    expect(client.defaultModel).toBe("nutrient-m");
    expect(client.allowedModels).toEqual(["nutrient-s", "nutrient-m", "nutrient-l"]);

    const res = await client.complete({
      messages: [
        { role: "system", content: "Be concise." },
        { role: "user", content: "Say hello" },
      ],
      maxTokens: 128,
      temperature: 0.3,
    });

    expect(res).toEqual({
      text: "Hello from Nutrient AI!",
      model: "nutrient-m",
      finishReason: "stop",
      usage: { promptTokens: 11, completionTokens: 7, totalTokens: 18 },
    });

    expect(gateway.completions()).toHaveLength(1);
    const [req] = gateway.completions();
    expect(req?.keyOk).toBe(true);
    expect(req?.path).toBe("/ai/v1/chat/completions");
    expect(req?.headers["content-type"]).toBe("application/json");
    expect(req?.body).toEqual({
      model: "nutrient-m",
      messages: [
        { role: "system", content: "Be concise." },
        { role: "user", content: "Say hello" },
      ],
      max_tokens: 128,
      temperature: 0.3,
    });
  });

  it("preserves custom base path segments and trailing slashes", async () => {
    const custom = await startFakeAiGateway({ basePath: "/custom/gateway/v2" });
    try {
      const client = new DwsAiGatewayClient({
        apiKey: custom.apiKey,
        baseUrl: `${custom.baseUrl}/`,
      });
      expect(client.baseUrl).toBe(custom.baseUrl);
      const res = await client.complete({
        model: "nutrient-s",
        messages: [{ role: "user", content: "ping" }],
      });
      expect(res.model).toBe("nutrient-s");
      expect(res.text).toBe("Fake answer to: ping");
      expect(custom.completions()[0]?.path).toBe("/custom/gateway/v2/chat/completions");
    } finally {
      await custom.stop();
    }
  });

  it("supports all default managed aliases nutrient-s, nutrient-m, nutrient-l", async () => {
    const client = makeClient();
    for (const alias of ["nutrient-s", "nutrient-m", "nutrient-l"]) {
      const res = await client.complete({
        model: alias,
        messages: [{ role: "user", content: `hi ${alias}` }],
      });
      expect(res.model).toBe(alias);
    }
    expect(gateway.completions().map((r) => r.body?.model)).toEqual([
      "nutrient-s",
      "nutrient-m",
      "nutrient-l",
    ]);
  });

  it("rejects disallowed models and malformed inputs locally before making any HTTP call", async () => {
    const client = makeClient();
    const badModel = await expectGatewayError(
      client.complete({
        model: "gpt-4o-unlisted",
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    expect(badModel.kind).toBe("invalid_request");
    expect(badModel.status).toBeNull();

    const emptyMsgs = await expectGatewayError(client.complete({ messages: [] }));
    expect(emptyMsgs.kind).toBe("invalid_request");

    const badTemp = await expectGatewayError(
      client.complete({ messages: [{ role: "user", content: "hi" }], temperature: 2.5 }),
    );
    expect(badTemp.kind).toBe("invalid_request");

    const badMaxTokens = await expectGatewayError(
      client.complete({ messages: [{ role: "user", content: "hi" }], maxTokens: 0 }),
    );
    expect(badMaxTokens.kind).toBe("invalid_request");

    expect(gateway.requests).toHaveLength(0);
  });

  it("FakeAiGateway also serves GET <basePath>/models with Bearer auth", async () => {
    const unauth = await fetch(`${gateway.baseUrl}/models`);
    expect(unauth.status).toBe(401);

    const ok = await fetch(`${gateway.baseUrl}/models`, {
      headers: { Authorization: `Bearer ${gateway.apiKey}` },
    });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { object: string; data: Array<{ id: string }> };
    expect(body.object).toBe("list");
    expect(body.data.map((m) => m.id)).toEqual(["nutrient-s", "nutrient-m", "nutrient-l"]);
  });
});

describe("DwsAiGatewayClient: HTTP error mapping, redirects, and malformed bodies", () => {
  it("maps 401/403 -> auth, 429 -> rate_limited (with Retry-After), 400/404/422 -> invalid_request, 413 -> too_large, 5xx -> unavailable", async () => {
    const client = makeClient();
    const cases: Array<[number, string, Record<string, string>?]> = [
      [401, "auth"],
      [403, "auth"],
      [429, "rate_limited", { "Retry-After": "4" }],
      [400, "invalid_request"],
      [404, "invalid_request"],
      [422, "invalid_request"],
      [413, "too_large"],
      [500, "unavailable"],
      [502, "unavailable"],
      [503, "unavailable"],
    ];

    for (const [status, expectedKind, headers] of cases) {
      gateway.failNext({ status, headers });
      const err = await expectGatewayError(
        client.complete({ messages: [{ role: "user", content: "test" }] }),
      );
      expect([status, err.kind, err.status]).toEqual([status, expectedKind, status]);
      if (status === 429) {
        expect(err.retryAfterMs).toBe(4000);
      } else {
        expect(err.retryAfterMs).toBeNull();
      }
    }
  });

  it("parses HTTP-date Retry-After on 429", async () => {
    const futureDate = new Date(Date.now() + 10_000).toUTCString();
    gateway.failNext({ status: 429, retryAfter: futureDate });
    const err = await expectGatewayError(
      makeClient().complete({ messages: [{ role: "user", content: "test" }] }),
    );
    expect(err.kind).toBe("rate_limited");
    expect(err.retryAfterMs).not.toBeNull();
    expect(err.retryAfterMs as number).toBeGreaterThan(0);
    expect(err.retryAfterMs as number).toBeLessThanOrEqual(11_000);
  });

  it("treats redirects (302), dropped connections, malformed JSON, and invalid completion shapes as unavailable", async () => {
    const client = makeClient();

    gateway.failNext({ status: 302, headers: { Location: "http://127.0.0.1:1/elsewhere" } });
    expect(
      (await expectGatewayError(client.complete({ messages: [{ role: "user", content: "x" }] }))).kind,
    ).toBe("unavailable");

    gateway.failNext({ dropConnection: true });
    expect(
      (await expectGatewayError(client.complete({ messages: [{ role: "user", content: "x" }] }))).kind,
    ).toBe("unavailable");

    gateway.failNext({ malformed: true });
    expect(
      (await expectGatewayError(client.complete({ messages: [{ role: "user", content: "x" }] }))).kind,
    ).toBe("unavailable");

    gateway.failNext({ invalidShape: { choices: [] } });
    expect(
      (await expectGatewayError(client.complete({ messages: [{ role: "user", content: "x" }] }))).kind,
    ).toBe("unavailable");

    gateway.failNext({ invalidShape: { choices: [{ message: { content: 123 } }] } });
    expect(
      (await expectGatewayError(client.complete({ messages: [{ role: "user", content: "x" }] }))).kind,
    ).toBe("unavailable");
  });

  it("bounds and validates response model names against AI_MODEL_NAME_PATTERN, falling back to requestedModel", async () => {
    const client = makeClient();
    const maxLenModel = "m".repeat(100);
    gateway.reply = () => ({ text: "ok", model: maxLenModel });
    const accepted = await client.complete({
      model: "nutrient-s",
      messages: [{ role: "user", content: "x" }],
    });
    expect(accepted.model).toBe(maxLenModel);

    for (const badModel of ["m".repeat(101), "m".repeat(5000), "<script>alert(1)</script>", "bad model"]) {
      gateway.reply = () => ({ text: "ok", model: badModel });
      const res = await client.complete({
        model: "nutrient-l",
        messages: [{ role: "user", content: "x" }],
      });
      expect(res.model, badModel.slice(0, 30)).toBe("nutrient-l");
    }
  });
});

describe("DwsAiGatewayClient: secret redaction", () => {
  it("never leaks the API key or Bearer token even when upstream echoes Authorization headers", async () => {
    gateway.echoSecrets = true;
    const client = makeClient();

    for (const status of [401, 400, 429, 500]) {
      gateway.failNext({ status });
      const err = await expectGatewayError(
        client.complete({ messages: [{ role: "user", content: "secret test" }] }),
      );
      expect(err.message).not.toContain(gateway.apiKey);
      expect(err.message).not.toContain(gateway.apiKey.slice(0, 10));
      expect(err.message).toContain("[redacted]");
    }

    // Wrong key triggers 401 from FakeAiGateway with echoSecrets enabled.
    const wrongKey = "custom_secret_token_xyz_999";
    const badClient = makeClient({ apiKey: wrongKey });
    const err = await expectGatewayError(
      badClient.complete({ messages: [{ role: "user", content: "secret test" }] }),
    );
    expect(err.kind).toBe("auth");
    expect(err.message).not.toContain(wrongKey);
    expect(err.message).toContain("[redacted]");

    // redact() strips exact key, Bearer tokens, and sk-/dws_ token shapes.
    const redacted = badClient.redact(
      `failed with ${wrongKey}, header Bearer other-token-98765 and sk-proj-abcdef123456`,
    );
    expect(redacted).not.toContain(wrongKey);
    expect(redacted).not.toContain("other-token-98765");
    expect(redacted).not.toContain("sk-proj-abcdef123456");
  });
});

describe("DwsAiGatewayClient: AbortSignal, timeout, and bounded upstream reads", () => {
  it("fails immediately with aborted on a pre-aborted signal without sending any HTTP request", async () => {
    const controller = new AbortController();
    controller.abort();
    const err = await expectGatewayError(
      makeClient().complete({ messages: [{ role: "user", content: "hi" }] }, controller.signal),
    );
    expect(err.kind).toBe("aborted");
    expect(gateway.requests).toHaveLength(0);
  });

  it("aborts an in-flight request with kind=aborted when the caller signal fires", async () => {
    const hold = gateway.holdNext();
    const controller = new AbortController();
    const promise = makeClient({ timeoutMs: 10_000 }).complete(
      { messages: [{ role: "user", content: "slow" }] },
      controller.signal,
    );
    await hold.arrived;
    controller.abort();
    const err = await expectGatewayError(promise);
    hold.release();
    expect(err.kind).toBe("aborted");
  });

  it("maps client timeout expiration to kind=unavailable (distinct from caller abort)", async () => {
    gateway.delayMs = 500;
    const err = await expectGatewayError(
      makeClient({ timeoutMs: 40 }).complete({ messages: [{ role: "user", content: "timeout" }] }),
    );
    expect(err.kind).toBe("unavailable");
    expect(err.message).toContain("timed out");
  });

  it("refuses oversized upstream responses BEFORE JSON parsing (both Content-Length and chunked)", async () => {
    const client = makeClient({ maxResponseBytes: 512 });

    // With Content-Length header
    gateway.failNext({ oversizedBytes: 512, chunked: false });
    const errCl = await expectGatewayError(client.complete({ messages: [{ role: "user", content: "big" }] }));
    expect(errCl.kind).toBe("too_large");

    // Chunked streaming without Content-Length header
    gateway.failNext({ oversizedBytes: 512, chunked: true });
    const errChunked = await expectGatewayError(
      client.complete({ messages: [{ role: "user", content: "big chunked" }] }),
    );
    expect(errChunked.kind).toBe("too_large");

    // A response within maxResponseBytes succeeds
    gateway.reply = () => ({ text: "ok" });
    const ok = await client.complete({ messages: [{ role: "user", content: "small" }] });
    expect(ok.text).toBe("ok");
  });

  it("cancels the response body stream if the caller signal aborts before readLimited attaches its listener", async () => {
    const controller = new AbortController();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('{"choices":[{"message":{"content":"hi"}}]}'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fakeFetch: typeof fetch = async () => {
      // Abort right as fetch resolves so combinedSignal is already aborted before readLimited runs.
      controller.abort();
      return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
    };
    const client = makeClient({ fetch: fakeFetch });
    const err = await expectGatewayError(
      client.complete({ messages: [{ role: "user", content: "hi" }] }, controller.signal),
    );
    expect(err.kind).toBe("aborted");
    expect(cancelled).toBe(true);
  });
});

describe("aiGatewayFromEnv: environment parsing and production HTTPS enforcement", () => {
  it("builds a client with defaults when only AI_GATEWAY_API_KEY is provided", () => {
    const client = aiGatewayFromEnv({ AI_GATEWAY_API_KEY: "test_secret_key_value" });
    expect(client.baseUrl).toBe(AI_GATEWAY_DEFAULT_BASE_URL);
    expect(client.allowedModels).toEqual(AI_GATEWAY_DEFAULT_MODELS);
    expect(client.defaultModel).toBe(AI_GATEWAY_DEFAULT_MODEL);
  });

  it("parses custom base URL, model allowlist, and default model from env", async () => {
    const client = aiGatewayFromEnv({
      ...gateway.env(),
      AI_GATEWAY_MODELS: "nutrient-s, nutrient-l",
      AI_GATEWAY_DEFAULT_MODEL: "nutrient-l",
    });
    expect(client.baseUrl).toBe(gateway.baseUrl);
    expect(client.allowedModels).toEqual(["nutrient-s", "nutrient-l"]);
    expect(client.defaultModel).toBe("nutrient-l");

    const res = await client.complete({ messages: [{ role: "user", content: "hello" }] });
    expect(res.model).toBe("nutrient-l");
  });

  it("enforces HTTPS for AI_GATEWAY_BASE_URL when NODE_ENV=production or config.nodeEnv=production", () => {
    // Allowed in non-production
    expect(() =>
      aiGatewayFromEnv({
        AI_GATEWAY_API_KEY: "secret_nonprod_key",
        AI_GATEWAY_BASE_URL: "http://127.0.0.1:4000/ai/v1",
        NODE_ENV: "development",
      }),
    ).not.toThrow();

    // Refused when env.NODE_ENV === "production"
    let prodErr: unknown;
    try {
      aiGatewayFromEnv({
        AI_GATEWAY_API_KEY: "secret_prod_key_should_not_leak",
        AI_GATEWAY_BASE_URL: "http://internal.example.com/ai/v1",
        NODE_ENV: "production",
      });
    } catch (e) {
      prodErr = e;
    }
    expect(prodErr).toBeInstanceOf(AiGatewayConfigError);
    expect((prodErr as AiGatewayConfigError).message).toContain("AI_GATEWAY_BASE_URL");
    expect((prodErr as AiGatewayConfigError).message).toContain("https");
    expect((prodErr as AiGatewayConfigError).message).not.toContain("secret_prod_key");
    expect((prodErr as AiGatewayConfigError).message).not.toContain("internal.example.com");

    // Refused when config.nodeEnv === "production" even if env.NODE_ENV is unset
    expect(() =>
      aiGatewayFromEnv(
        {
          AI_GATEWAY_API_KEY: "secret_prod_key",
          AI_GATEWAY_BASE_URL: "http://127.0.0.1:4000/ai/v1",
        },
        { nodeEnv: "production" },
      ),
    ).toThrow(AiGatewayConfigError);

    // HTTPS allowed in production
    expect(() =>
      aiGatewayFromEnv({
        AI_GATEWAY_API_KEY: "secret_prod_key",
        AI_GATEWAY_BASE_URL: "https://api.nutrient.io/ai/v1",
        NODE_ENV: "production",
      }),
    ).not.toThrow();
  });

  it("throws AiGatewayConfigError naming variables without values on missing key, bad URL, or invalid model config", () => {
    const check = (env: Record<string, string | undefined>, wantVar: string, forbidden: string[]) => {
      let caught: unknown;
      try {
        aiGatewayFromEnv(env);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(AiGatewayConfigError);
      const msg = (caught as AiGatewayConfigError).message;
      expect(msg).toContain(wantVar);
      for (const secret of forbidden) expect(msg).not.toContain(secret);
    };

    check({}, "AI_GATEWAY_API_KEY", []);
    check({ AI_GATEWAY_API_KEY: "   " }, "AI_GATEWAY_API_KEY", []);
    check({ AI_GATEWAY_API_KEY: "top_secret_123", AI_GATEWAY_BASE_URL: "not-a-url" }, "AI_GATEWAY_BASE_URL", [
      "top_secret_123",
      "not-a-url",
    ]);
    check(
      {
        AI_GATEWAY_API_KEY: "top_secret_123",
        AI_GATEWAY_BASE_URL: "https://user:pass@api.nutrient.io/ai/v1",
      },
      "AI_GATEWAY_BASE_URL",
      ["top_secret_123", "pass"],
    );
    check({ AI_GATEWAY_API_KEY: "top_secret_123", AI_GATEWAY_MODELS: "bad model!" }, "AI_GATEWAY_MODELS", [
      "top_secret_123",
      "bad model!",
    ]);
    check(
      {
        AI_GATEWAY_API_KEY: "top_secret_123",
        AI_GATEWAY_MODELS: "nutrient-s,nutrient-m",
        AI_GATEWAY_DEFAULT_MODEL: "nutrient-l",
      },
      "AI_GATEWAY_DEFAULT_MODEL",
      ["top_secret_123", "nutrient-l"],
    );
  });

  it("keeps AI_GATEWAY_API_KEY reading confined to packages/core/src/aigateway/dws.ts", async () => {
    const repoRoot = resolve(import.meta.dirname, "../../..");
    const srcRoots: string[] = [];
    for (const parent of ["packages", "apps"]) {
      const parentDir = resolve(repoRoot, parent);
      for (const entry of await readdir(parentDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        srcRoots.push(resolve(parentDir, entry.name, "src"));
      }
    }

    const readers: string[] = [];
    const codeMentions: string[] = [];
    const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    const envReadRe = /(?:process\.)?env(?:\.|\[\s*["'])AI_GATEWAY_API_KEY\b/;

    for (const root of srcRoots) {
      let entries: Dirent[];
      try {
        entries = await readdir(root, { recursive: true, withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isFile() || !/\.(?:ts|tsx|js|mjs|cjs)$/.test(entry.name)) continue;
        if (/\.test\./.test(entry.name)) continue;
        const abs = resolve(entry.parentPath, entry.name);
        const rel = relative(repoRoot, abs).replaceAll("\\", "/");
        const code = stripComments(await readFile(abs, "utf8"));
        if (envReadRe.test(code)) readers.push(rel);
        if (/\bAI_GATEWAY_API_KEY\b/.test(code)) codeMentions.push(rel);
      }
    }

    expect(readers).toEqual(["packages/core/src/aigateway/dws.ts"]);
    // Only dws.ts reads the value; apps/hub/src/config.ts reduces it via `presence` only.
    expect(codeMentions.sort()).toEqual(["apps/hub/src/config.ts", "packages/core/src/aigateway/dws.ts"]);
    const configSource = stripComments(await readFile(resolve(repoRoot, "apps/hub/src/config.ts"), "utf8"));
    expect(configSource).toContain("AI_GATEWAY_API_KEY: presence");
    expect(envReadRe.test(configSource)).toBe(false);
  });
});

describe.each(VIAS)(
  "C36/C38 invariant: ZERO DB transaction or connection held during AI Gateway HTTP call (%s)",
  (via: Via) => {
    let h: (TestDatabase & { url: string }) | undefined;
    let observer: postgres.Sql | undefined;

    beforeAll(async () => {
      h = await createTestDatabase({ via });
      observer = postgres(h.directUrl, { max: 1, prepare: false, onnotice: () => {} });
    });

    afterAll(async () => {
      await observer?.end({ timeout: 5 });
      await h?.drop();
    });

    it("pg_stat_activity shows zero active or idle-in-transaction connections while provider.complete is paused in Phase 2", async () => {
      const db = (h as TestDatabase).db;
      const w = await makeOrg(db, ["alice"]);
      const deps = memoryDeps(db);
      const { item, version } = await publishItem(deps, w.alice, {
        kind: "html",
        title: "No DB Held",
        bytes: bytes("<p>ai page</p>"),
        mediaType: "text/html",
        capabilities: ["ai"],
      });
      await setCapabilityApprovals(
        deps,
        w.alice,
        item.id,
        { approve: ["ai"], revoke: [] },
        { approvable: (name) => name === "ai" },
      );

      const client = makeClient();
      const aiModule = createAiBridgeModule(client);
      const aiAsk = aiModule.methods[0] as BridgeExternalMethod;
      const actor = await resolveActor(db, w.alice);
      const limits = { ...DEFAULT_STATE_LIMITS, maxAnswerBytes: 65_280 };
      const parsed = aiAsk.parse({ prompt: "Check pg_stat_activity during HTTP" }, limits);

      gateway.reply = () => ({
        text: "Phase 2 completed cleanly",
        model: "nutrient-m",
        finishReason: "stop",
        usage: { promptTokens: 9, completionTokens: 6, totalTokens: 15 },
      });

      const hold = gateway.holdNext();
      const pending = runExternalBridgeMethod(deps, {
        actor,
        itemId: item.id,
        versionId: version.id,
        renderId: "aud_pgstat_render",
        method: aiAsk,
        params: parsed,
        gate: ({ approved }) => {
          if (!approved.includes("ai")) throw new BridgeError("not_approved", "ai");
        },
        encode: (result) => JSON.stringify({ ok: true, result }),
        limits,
        deadline: new Date(Date.now() + 10_000),
        signal: new AbortController().signal,
      });

      // Wait until the upstream HTTP request is actively paused at the fake gateway (Phase 2).
      await hold.arrived;

      // Inspect pg_stat_activity directly on Postgres: NO backend on this database may be
      // active or in a transaction (idle in transaction / active / xact_start IS NOT NULL).
      const busy = await (observer as postgres.Sql)<
        { pid: number; state: string | null; xact_start: Date | null; query: string | null }[]
      >`SELECT pid, state, xact_start, query
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND pid <> pg_backend_pid()
          AND (state <> 'idle' OR xact_start IS NOT NULL)`;
      expect(busy).toEqual([]);

      // Also verify the database pool is completely free to run other queries while Phase 2 waits.
      const [probe] = await (h as TestDatabase).sql<{ ok: number }[]>`SELECT 1::int AS ok`;
      expect(probe?.ok).toBe(1);

      hold.release();
      const body = await pending;
      expect(JSON.parse(body)).toEqual({
        ok: true,
        result: {
          text: "Phase 2 completed cleanly",
          model: "nutrient-m",
          finish_reason: "stop",
          usage: { prompt_tokens: 9, completion_tokens: 6, total_tokens: 15 },
        },
      });

      const audits = await (h as TestDatabase).sql<
        { action: string; outcome: string; detail: Record<string, unknown> }[]
      >`SELECT action, outcome, detail FROM audit_events WHERE item_id = ${item.id} AND action = 'bridge.ai_call'`;
      expect(audits).toEqual([
        {
          action: "bridge.ai_call",
          outcome: "allowed",
          detail: {
            method: "ai.ask",
            model: "nutrient-m",
            promptTokens: 9,
            completionTokens: 6,
            totalTokens: 15,
            renderId: "aud_pgstat_render",
          },
        },
      ]);
      // Zero prompt/completion text or API key in audit_events.
      expect(JSON.stringify(audits)).not.toContain("Check pg_stat_activity");
      expect(JSON.stringify(audits)).not.toContain("Phase 2 completed cleanly");
      expect(JSON.stringify(audits)).not.toContain(gateway.apiKey);
    });
  },
);
