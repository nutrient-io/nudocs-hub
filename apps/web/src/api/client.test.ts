import {
  BRIDGE_ANSWER_MAX_BYTES,
  BRIDGE_FILE_ID_HEADER,
  BRIDGE_FILE_MEDIA_TYPE_HEADER,
  BRIDGE_FILE_NAME_HEADER,
  BRIDGE_FILE_SIZE_HEADER,
  BRIDGE_UNAVAILABLE,
  BRIDGE_VIEWER_NOTICE_HEADER,
  bridgeErrorBody,
} from "@artifact-hub/sandbox/client";
import { describe, expect, it, vi } from "vitest";
import { ApiError, createApiClient, downloadUrl, fileDownloadUrl, NETWORK_ERROR_MESSAGE } from "./client";

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function recorder(response: Response | (() => Promise<Response>)) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return typeof response === "function" ? response() : response.clone();
  });
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch };
}

describe("api client requests", () => {
  it("publishes a private HTML copy without forwarding template metadata, grants or capabilities", async () => {
    const r = recorder(jsonResponse(201, { item: { id: "itm_1" } }));
    const api = createApiClient({ fetch: r.fetchImpl });
    const template = { title: "Campaign recap", html: "<h1>18%</h1>", id: "marketing", label: "Marketing" };
    const result = await api.publishHtml(template);
    expect(result.item.id).toBe("itm_1");
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]?.url).toBe("/api/items");
    expect(r.calls[0]?.init.method).toBe("POST");
    expect(JSON.parse(String(r.calls[0]?.init.body))).toEqual({
      kind: "html",
      title: template.title,
      html: template.html,
    });
  });

  it("GET: same-origin credentials, no X-Hub-Request, no body", async () => {
    const r = recorder(jsonResponse(200, { items: [], next_cursor: null }));
    const api = createApiClient({ fetch: r.fetchImpl });
    await api.listItems("abc");
    expect(r.calls[0]?.url).toBe("/api/items?limit=50&cursor=abc");
    const init = r.calls[0]?.init ?? {};
    expect(init.method).toBe("GET");
    expect(init.credentials).toBe("same-origin");
    expect((init.headers as Record<string, string>)["X-Hub-Request"]).toBeUndefined();
    expect(init.body).toBeUndefined();
  });

  it("searchPeople: the query is encoded into ?q= and the signal is passed on", async () => {
    const r = recorder(jsonResponse(200, { available: true, people: [] }));
    const api = createApiClient({ fetch: r.fetchImpl });
    const controller = new AbortController();
    await api.searchPeople("ann & co/é", controller.signal);
    expect(r.calls[0]?.url).toBe("/api/people?q=ann+%26+co%2F%C3%A9");
    expect(r.calls[0]?.init.method).toBe("GET");
    expect(r.calls[0]?.init.signal).toBe(controller.signal);
  });

  it("every non-GET carries X-Hub-Request: 1 and a JSON content type, with a JSON body", async () => {
    const r = recorder(jsonResponse(200, { sharing: {} }));
    const api = createApiClient({ fetch: r.fetchImpl });
    await api.share("itm_1", { people: [{ email: "b@nutrient.io", role: "viewer" }] });
    await api.renameItem("itm_1", "New Title");
    await api.deleteItem("itm_1");
    await api.devSignOut();
    for (const call of r.calls) {
      const headers = call.init.headers as Record<string, string>;
      expect(call.init.method).not.toBe("GET");
      expect(headers["X-Hub-Request"]).toBe("1");
      expect(headers["Content-Type"]).toBe("application/json");
      expect(call.init.credentials).toBe("same-origin");
    }
    expect(JSON.parse(String(r.calls[0]?.init.body))).toEqual({
      people: [{ email: "b@nutrient.io", role: "viewer" }],
    });
    expect(r.calls[0]?.url).toBe("/api/items/itm_1/share");
    expect(r.calls[1]?.url).toBe("/api/items/itm_1");
    expect(r.calls[1]?.init.method).toBe("PATCH");
    expect(JSON.parse(String(r.calls[1]?.init.body))).toEqual({ title: "New Title" });
  });

  it("resolve sends the newest comment number seen; reopen sends only resolved: false", async () => {
    const r = recorder(jsonResponse(200, { thread: {} }));
    const api = createApiClient({ fetch: r.fetchImpl });
    await api.resolveThread("itm_1", "thr_1", 7);
    await api.reopenThread("itm_1", "thr_1");
    expect(r.calls.map((c) => [c.url, c.init.method, JSON.parse(String(c.init.body))])).toEqual([
      ["/api/items/itm_1/comments/thr_1/resolved", "PUT", { resolved: true, last_seen_comment: 7 }],
      ["/api/items/itm_1/comments/thr_1/resolved", "PUT", { resolved: false }],
    ]);
  });

  it("encodes path segments", async () => {
    const r = recorder(jsonResponse(200, {}));
    const api = createApiClient({ fetch: r.fetchImpl });
    await api.render("itm/../x", "current");
    expect(r.calls[0]?.url).toBe("/api/items/itm%2F..%2Fx/versions/current/render");
    expect(r.calls[0]?.init.headers).toMatchObject({ "X-Hub-Comment-Anchors": "1" });
    expect(downloadUrl("itm_1", "ver_2")).toBe("/api/items/itm_1/versions/ver_2/content?download=1");
  });
});

describe("api client errors", () => {
  it("parses {error:{code,message}} into ApiError", async () => {
    const r = recorder(
      jsonResponse(400, {
        error: { code: "invalid", message: "can only share with addresses at nutrient.io" },
      }),
    );
    const api = createApiClient({ fetch: r.fetchImpl });
    const err = await api.share("itm_1", {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      status: 400,
      code: "invalid",
      message: "can only share with addresses at nutrient.io",
    });
  });

  it("a 404 is ApiError.isNotFound with the hub's body", async () => {
    const r = recorder(jsonResponse(404, { error: { code: "not_found", message: "not found" } }));
    const err = (await createApiClient({ fetch: r.fetchImpl })
      .getItem("itm_x")
      .catch((e: unknown) => e)) as ApiError;
    expect(err.isNotFound).toBe(true);
    expect(err.code).toBe("not_found");
  });

  it("a non-JSON error body gets a generic message for the status", async () => {
    const r = recorder(new Response("web app not built", { status: 503 }));
    const err = (await createApiClient({ fetch: r.fetchImpl })
      .config()
      .catch((e: unknown) => e)) as ApiError;
    expect(err).toMatchObject({
      status: 503,
      code: "http_503",
      message: "The hub had a problem. Try again.",
    });
  });

  it("a network failure becomes ApiError(0, network)", async () => {
    const api = createApiClient({
      fetch: (async () => {
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch,
    });
    const err = (await api.me().catch((e: unknown) => e)) as ApiError;
    expect(err).toMatchObject({ status: 0, code: "network", message: NETWORK_ERROR_MESSAGE });
  });

  it("a 401 anywhere calls onUnauthorized once and still throws", async () => {
    const onUnauthorized = vi.fn();
    const r = recorder(jsonResponse(401, { error: { code: "unauthenticated", message: "sign in" } }));
    const api = createApiClient({ fetch: r.fetchImpl, onUnauthorized });
    await expect(api.listItems()).rejects.toMatchObject({ status: 401 });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    const r403 = recorder(jsonResponse(403, { error: { code: "forbidden", message: "no" } }));
    await expect(
      createApiClient({ fetch: r403.fetchImpl, onUnauthorized }).listItems(),
    ).rejects.toMatchObject({
      status: 403,
    });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("a late 401 from a superseded session generation does not trigger onUnauthorized", async () => {
    const onUnauthorized = vi.fn();
    let gen = 1;
    let releaseLate!: () => void;
    const lateHeld = new Promise<void>((r) => {
      releaseLate = r;
    });
    const fetchImpl = (async () => {
      await lateHeld;
      return jsonResponse(401, { error: { code: "unauthenticated", message: "expired" } });
    }) as unknown as typeof fetch;
    const api = createApiClient({
      fetch: fetchImpl,
      onUnauthorized,
      getSessionGeneration: () => gen,
    });
    const lateReq = api.listVersions("itm_1");
    const lateBridge = api.bridge("itm_1", "ver_1", "rnd_1", "{}", new AbortController().signal);
    gen = 2; // user signed in as a new session
    releaseLate();
    await expect(lateReq).rejects.toMatchObject({ status: 401 });
    await lateBridge;
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("an abort is rethrown as is, not turned into a network error", async () => {
    const api = createApiClient({
      fetch: (async () => {
        throw new DOMException("aborted", "AbortError");
      }) as unknown as typeof fetch,
    });
    await expect(api.me()).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("page access (Milestone 6a, step 3)", () => {
  it("setCapabilities: PUT /api/items/:id/capabilities with both lists, the cross-site header and the hub's answer", async () => {
    const answer = { item_id: "itm_1", changes: { approved: ["state"], revoked: [] }, approved: ["state"] };
    const r = recorder(jsonResponse(200, answer));
    const api = createApiClient({ fetch: r.fetchImpl });
    const out = await api.setCapabilities("itm/1", { approve: ["state"], revoke: [] });
    expect(out).toEqual(answer);
    expect(r.calls).toHaveLength(1);
    const call = r.calls[0] ?? { url: "", init: {} };
    expect(call.url).toBe("/api/items/itm%2F1/capabilities");
    expect(call.init.method).toBe("PUT");
    expect((call.init.headers as Record<string, string>)["X-Hub-Request"]).toBe("1");
    expect(JSON.parse(String(call.init.body))).toEqual({ approve: ["state"], revoke: [] });
  });

  it("setCapabilities is never sent a second time by the client: one request on a 503 and on a network failure (H2)", async () => {
    const r503 = recorder(jsonResponse(503, { error: { code: "unavailable", message: "busy" } }));
    await expect(
      createApiClient({ fetch: r503.fetchImpl }).setCapabilities("itm_1", { approve: ["state"], revoke: [] }),
    ).rejects.toMatchObject({ status: 503 });
    expect(r503.calls).toHaveLength(1);
    let calls = 0;
    const offline = createApiClient({
      fetch: (async () => {
        calls++;
        throw new TypeError("Failed to fetch");
      }) as unknown as typeof fetch,
    });
    await expect(offline.setCapabilities("itm_1", { approve: [], revoke: ["state"] })).rejects.toMatchObject({
      code: "network",
    });
    expect(calls).toBe(1);
  });
});

// ---- The bridge (step 5; docs/ARCHITECTURE.md "The relay's tests", the api.bridge cases) ----

describe("api.bridge", () => {
  const MESSAGE = JSON.stringify({
    hub: "call",
    v: 2,
    id: "0123456789abcdef",
    method: "state.get",
    params: { k: "é€😀" },
  });
  const UNAVAILABLE = { ok: false, error: BRIDGE_UNAVAILABLE };

  /** A body of `total` bytes in chunks, read only when asked; `pulled` counts what was read. */
  function body(text: string | number, chunk = 1024) {
    const bytes = typeof text === "string" ? new TextEncoder().encode(text) : new Uint8Array(text).fill(0x20);
    const state = { pulled: 0, cancelled: false };
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(c) {
          if (state.pulled >= bytes.length) {
            c.close();
            return;
          }
          const next = bytes.slice(state.pulled, state.pulled + chunk);
          state.pulled += next.length;
          c.enqueue(next);
        },
        cancel() {
          state.cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    return { stream, state };
  }

  /** Hands `response` itself to the client (never a clone, whose body is a branch of a tee). */
  const bridgeOf = (response: Response, onUnauthorized = vi.fn()) => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return response;
    });
    return {
      api: createApiClient({ fetch: fetchImpl as unknown as typeof fetch, onUnauthorized }),
      calls,
      onUnauthorized,
    };
  };

  it("sends the message byte for byte with X-Hub-Request, X-Hub-Render and a JSON type, same-origin, with the signal", async () => {
    const b = bridgeOf(jsonResponse(200, { ok: true, result: { value: 1 } }));
    const signal = new AbortController().signal;
    const got = await b.api.bridge("itm_1", "ver_2", "aud_3", MESSAGE, signal);
    expect(got).toEqual({ ok: true, result: { value: 1 } });
    const call = b.calls[0];
    expect(call?.url).toBe("/api/items/itm_1/versions/ver_2/bridge");
    expect(call?.init.method).toBe("POST");
    expect(call?.init.body).toBe(MESSAGE);
    expect(call?.init.credentials).toBe("same-origin");
    expect(call?.init.signal).toBe(signal);
    const headers = call?.init.headers as Record<string, string>;
    expect(headers["X-Hub-Request"]).toBe("1");
    expect(headers["X-Hub-Render"]).toBe("aud_3");
    expect(headers["Content-Type"]).toBe("application/json");
    expect(Object.hasOwn(headers, BRIDGE_VIEWER_NOTICE_HEADER)).toBe(false);
    expect(b.onUnauthorized).not.toHaveBeenCalled();
  });

  it("attaches X-Hub-Viewer-Notice: 1 only when viewerNotice is explicitly true", async () => {
    const withNotice = bridgeOf(
      jsonResponse(200, { ok: true, result: { name: "A", email: "a@nutrient.io" } }),
    );
    await withNotice.api.bridge("itm_1", "ver_2", "aud_3", MESSAGE, new AbortController().signal, {
      viewerNotice: true,
    });
    const withHeaders = (withNotice.calls[0]?.init.headers ?? {}) as Record<string, string>;
    expect(withHeaders[BRIDGE_VIEWER_NOTICE_HEADER]).toBe("1");

    const withoutNotice = bridgeOf(jsonResponse(200, { ok: true, result: null }));
    await withoutNotice.api.bridge("itm_1", "ver_2", "aud_3", MESSAGE, new AbortController().signal, {
      viewerNotice: false,
    });
    const withoutHeaders = (withoutNotice.calls[0]?.init.headers ?? {}) as Record<string, string>;
    expect(Object.hasOwn(withoutHeaders, BRIDGE_VIEWER_NOTICE_HEADER)).toBe(false);

    const emptyOpts = bridgeOf(jsonResponse(200, { ok: true, result: null }));
    await emptyOpts.api.bridge("itm_1", "ver_2", "aud_3", MESSAGE, new AbortController().signal, {});
    const emptyHeaders = (emptyOpts.calls[0]?.init.headers ?? {}) as Record<string, string>;
    expect(Object.hasOwn(emptyHeaders, BRIDGE_VIEWER_NOTICE_HEADER)).toBe(false);
  });

  it("each error is forwarded under its own code's status, and only there (review F5)", async () => {
    const cases: [number, Record<string, unknown>][] = [
      [400, { code: "invalid_params", message: "m" }],
      [400, { code: "unknown_method", message: "m" }],
      [403, { code: "not_approved", message: "m", capability: "state" }],
      [409, { code: "conflict", message: "m", current_version: 4 }],
      [409, { code: "limit_reached", message: "m", limit: "keys" }],
      [413, { code: "too_large", message: "m" }],
      [429, { code: "rate_limited", message: "m", retry_after_ms: 1000 }],
    ];
    for (const [status, error] of cases) {
      const b = bridgeOf(jsonResponse(status, { ok: false, error }));
      const got = await b.api.bridge("i", "v", "r", MESSAGE, new AbortController().signal);
      expect([status, got.ok, got.ok ? null : got.error.code]).toEqual([status, false, error.code]);
    }
  });

  it("an error answer comes back as decodeBridgeAnswer rebuilds it: the protocol's own message, whatever the hub wrote", async () => {
    const b = bridgeOf(
      jsonResponse(403, {
        ok: false,
        error: { code: "not_approved", message: "other text", capability: "state" },
      }),
    );
    expect(await b.api.bridge("i", "v", "r", MESSAGE, new AbortController().signal)).toEqual({
      ok: false,
      error: bridgeErrorBody("not_approved", "state"),
    });
  });

  it("a 401 is unavailable and tells the app it is signed out; a 404, a 503 and a body without ok are unavailable and do not", async () => {
    const cases: [Response, boolean][] = [
      [jsonResponse(401, { error: { code: "unauthenticated", message: "x" } }), true],
      [jsonResponse(404, { error: { code: "not_found", message: "not found" } }), false],
      [jsonResponse(503, { error: { code: "busy", message: "x" } }), false],
      [
        jsonResponse(503, { ok: false, error: { code: "rate_limited", message: "x", retry_after_ms: 1 } }),
        false,
      ],
      [jsonResponse(403, { error: { code: "forbidden", message: "x" } }), false],
      [jsonResponse(200, { result: 1 }), false],
      [jsonResponse(200, { ok: false, error: { code: "unknown_method", message: "x" } }), false],
      [jsonResponse(400, { ok: true, result: 1 }), false],
      // A well-formed error under another code's status (review F5).
      [
        jsonResponse(400, { ok: false, error: { code: "not_approved", message: "x", capability: "state" } }),
        false,
      ],
      [jsonResponse(409, { ok: false, error: { code: "too_large", message: "x" } }), false],
      [
        jsonResponse(403, { ok: false, error: { code: "conflict", message: "x", current_version: 1 } }),
        false,
      ],
      [new Response("not json", { status: 200 }), false],
    ];
    for (const [res, signedOut] of cases) {
      const b = bridgeOf(res);
      expect(await b.api.bridge("i", "v", "r", MESSAGE, new AbortController().signal)).toEqual(UNAVAILABLE);
      expect(b.onUnauthorized).toHaveBeenCalledTimes(signedOut ? 1 : 0);
    }
  });

  it("a body one byte over BRIDGE_ANSWER_MAX_BYTES is unavailable, with Content-Length unread and without it not read further", async () => {
    const over = BRIDGE_ANSWER_MAX_BYTES + 1;
    const declared = body(over);
    const b1 = bridgeOf(
      new Response(declared.stream, { status: 200, headers: { "Content-Length": String(over) } }),
    );
    expect(await b1.api.bridge("i", "v", "r", MESSAGE, new AbortController().signal)).toEqual(UNAVAILABLE);
    expect(declared.state.pulled).toBe(0);

    const endless = body(4 * BRIDGE_ANSWER_MAX_BYTES, 4096);
    const b2 = bridgeOf(new Response(endless.stream, { status: 200 }));
    expect(await b2.api.bridge("i", "v", "r", MESSAGE, new AbortController().signal)).toEqual(UNAVAILABLE);
    expect(endless.state.pulled).toBeGreaterThan(BRIDGE_ANSWER_MAX_BYTES);
    expect(endless.state.pulled).toBeLessThanOrEqual(BRIDGE_ANSWER_MAX_BYTES + 4096);
    expect(endless.state.cancelled).toBe(true);

    // Exactly at the limit is read.
    const fits = `{"ok":true,"result":"${"x".repeat(BRIDGE_ANSWER_MAX_BYTES - 23)}"}`;
    expect(new TextEncoder().encode(fits).length).toBe(BRIDGE_ANSWER_MAX_BYTES);
    const b3 = bridgeOf(new Response(body(fits).stream, { status: 200 }));
    expect((await b3.api.bridge("i", "v", "r", MESSAGE, new AbortController().signal)).ok).toBe(true);
  });

  it("a network failure and an abort are unavailable, and nothing is sent a second time", async () => {
    const failing = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const api = createApiClient({ fetch: failing as unknown as typeof fetch });
    expect(await api.bridge("i", "v", "r", MESSAGE, new AbortController().signal)).toEqual(UNAVAILABLE);
    expect(failing).toHaveBeenCalledTimes(1);
    const aborting = vi.fn(async () => {
      throw new DOMException("aborted", "AbortError");
    });
    const api2 = createApiClient({ fetch: aborting as unknown as typeof fetch });
    const c = new AbortController();
    c.abort();
    expect(await api2.bridge("i", "v", "r", MESSAGE, c.signal)).toEqual(UNAVAILABLE);
    expect(aborting).toHaveBeenCalledTimes(1);
  });

  it("bridgeAddFile sends application/octet-stream with encoded file headers and decodes bridge answers", async () => {
    const fileMeta = {
      id: "af_1",
      name: "hello world.txt",
      media_type: "text/plain",
      size: 5,
      created_at: "2026-01-01T00:00:00.000Z",
    };
    const b = bridgeOf(jsonResponse(200, { ok: true, result: fileMeta }));
    const bytes = new TextEncoder().encode("hello");
    const got = await b.api.bridgeAddFile(
      "itm_1",
      "ver_2",
      "aud_3",
      { name: "hello world.txt", mediaType: "text/plain", data: bytes },
      new AbortController().signal,
    );
    expect(got).toEqual({ ok: true, result: fileMeta });
    const call = b.calls[0];
    expect(call?.url).toBe("/api/items/itm_1/versions/ver_2/bridge/files");
    expect(call?.init.method).toBe("POST");
    const headers = call?.init.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/octet-stream");
    expect(headers["X-Hub-Request"]).toBe("1");
    expect(headers["X-Hub-Render"]).toBe("aud_3");
    expect(headers[BRIDGE_FILE_NAME_HEADER]).toBe(encodeURIComponent("hello world.txt"));
    expect(headers[BRIDGE_FILE_MEDIA_TYPE_HEADER]).toBe("text/plain");

    // 409 limit_reached forwarded with protocol message
    const limited = bridgeOf(
      jsonResponse(409, { ok: false, error: { code: "limit_reached", message: "custom", limit: "files" } }),
    );
    expect(
      await limited.api.bridgeAddFile(
        "itm_1",
        "ver_2",
        "aud_3",
        { name: "a.bin", data: bytes },
        new AbortController().signal,
      ),
    ).toEqual({ ok: false, error: bridgeErrorBody("limit_reached", "files") });

    // Header-unsafe mediaType returns invalid_params without invoking fetch (never TypeError -> unavailable)
    const neverCalled = bridgeOf(jsonResponse(200, { ok: true, result: fileMeta }));
    for (const badMedia of [
      "text/plain\r\nX-Evil: 1",
      "text/plain\n",
      "text/plain\0",
      'text/plain; a="日本語"',
    ]) {
      expect(
        await neverCalled.api.bridgeAddFile(
          "itm_1",
          "ver_2",
          "aud_3",
          { name: "a.bin", mediaType: badMedia, data: bytes },
          new AbortController().signal,
        ),
        JSON.stringify(badMedia),
      ).toEqual({ ok: false, error: bridgeErrorBody("invalid_params") });
    }
    expect(neverCalled.calls).toHaveLength(0);
  });

  it("bridgeGetFile checks headers + Content-Length before buffering, decodes bytes, and handles bridge errors vs hub 404", async () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5]);
    const okRes = new Response(payload, {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": "5",
        [BRIDGE_FILE_ID_HEADER]: "af_1",
        [BRIDGE_FILE_NAME_HEADER]: encodeURIComponent("a b.bin"),
        [BRIDGE_FILE_MEDIA_TYPE_HEADER]: "application/octet-stream",
        [BRIDGE_FILE_SIZE_HEADER]: "5",
      },
    });
    const b = bridgeOf(okRes);
    const got = await b.api.bridgeGetFile("itm_1", "ver_2", "aud_3", "af_1", new AbortController().signal);
    expect(got).toEqual({
      ok: true,
      file: { id: "af_1", name: "a b.bin", media_type: "application/octet-stream", size: 5 },
      bytes: payload,
    });

    // Bridge 404 not_found (file deleted) vs Hub 404 (item deleted)
    const missingFile = bridgeOf(
      jsonResponse(404, { ok: false, error: { code: "not_found", message: "missing" } }),
    );
    expect(
      await missingFile.api.bridgeGetFile("itm_1", "ver_2", "aud_3", "af_1", new AbortController().signal),
    ).toEqual({ ok: false, error: bridgeErrorBody("not_found") });

    const missingItem = bridgeOf(jsonResponse(404, { error: { code: "not_found", message: "not found" } }));
    expect(
      await missingItem.api.bridgeGetFile("itm_1", "ver_2", "aud_3", "af_1", new AbortController().signal),
    ).toEqual(UNAVAILABLE);

    // Path-segment traversal ids (".", "..", slashes) return invalid_params without invoking fetch
    const noFetch = bridgeOf(okRes);
    for (const badId of [".", "..", "../other", "a/b"]) {
      expect(
        await noFetch.api.bridgeGetFile("itm_1", "ver_2", "aud_3", badId, new AbortController().signal),
        badId,
      ).toEqual({ ok: false, error: bridgeErrorBody("invalid_params") });
    }
    expect(noFetch.calls).toHaveLength(0);

    // Oversize declared header cancels stream without pulling
    const over = body(1024);
    const bOver = bridgeOf(
      new Response(over.stream, {
        status: 200,
        headers: {
          "Content-Length": "1024",
          [BRIDGE_FILE_ID_HEADER]: "af_1",
          [BRIDGE_FILE_NAME_HEADER]: "big.bin",
          [BRIDGE_FILE_MEDIA_TYPE_HEADER]: "application/octet-stream",
          [BRIDGE_FILE_SIZE_HEADER]: "1024",
        },
      }),
    );
    expect(
      await bOver.api.bridgeGetFile("itm_1", "ver_2", "aud_3", "af_1", new AbortController().signal, 100),
    ).toEqual(UNAVAILABLE);
    expect(over.state.pulled).toBe(0);
  });

  it("listFiles, deleteFile, and fileDownloadUrl use the Hub Files tab endpoints", async () => {
    const b1 = bridgeOf(jsonResponse(200, { files: [], next_cursor: null }));
    expect(await b1.api.listFiles("itm_1", "cur_2")).toEqual({ files: [], next_cursor: null });
    expect(b1.calls[0]?.url).toBe("/api/items/itm_1/files?limit=50&cursor=cur_2");
    expect(b1.calls[0]?.init.method).toBe("GET");

    const b2 = bridgeOf(jsonResponse(200, { deleted: true }));
    expect(await b2.api.deleteFile("itm_1", "af_9")).toEqual({ deleted: true });
    expect(b2.calls[0]?.url).toBe("/api/items/itm_1/files/af_9");
    expect(b2.calls[0]?.init.method).toBe("DELETE");
    const delHeaders = (b2.calls[0]?.init.headers ?? {}) as Record<string, string>;
    expect(delHeaders["X-Hub-Request"]).toBe("1");
    expect(fileDownloadUrl("itm_1", "af_9")).toBe("/api/items/itm_1/files/af_9/content");
  });
});
