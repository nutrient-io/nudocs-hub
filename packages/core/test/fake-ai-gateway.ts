// Local fake Nutrient DWS AI Gateway server for unit, hub, and E2E tests.
// Runs a real node:http server on 127.0.0.1:0 implementing:
//   POST <basePath>/chat/completions  (default /ai/v1/chat/completions)
//   GET  <basePath>/models            (default /ai/v1/models)
// Records every received request (method, path, headers, rawBody, parsed JSON body, keyOk, aborted)
// and provides deterministic hooks for delays, in-flight barriers (holdNext), HTTP/transport/shape
// failures (failNext), secret-echo testing (echoSecrets), and custom replies.

import { randomBytes } from "node:crypto";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { AI_GATEWAY_DEFAULT_MODELS } from "../src/aigateway/dws.js";
import { stripTrailingSlashes } from "../src/url.js";

export interface FakeAiGatewayRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  rawBody: string;
  body: Record<string, unknown> | null;
  keyOk: boolean;
  aborted: boolean;
}

export interface FakeAiGatewayReply {
  text?: string;
  model?: string;
  finishReason?: string | null;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
}

export interface FakeAiGatewayFailure {
  /** HTTP status to return (e.g. 401, 429, 500, 400, 413, 302). */
  status?: number;
  /** Custom JSON object or raw string body. */
  body?: unknown;
  /** Extra HTTP response headers. */
  headers?: Record<string, string>;
  /** Retry-After header value (defaults to "2" when status is 429). */
  retryAfter?: string;
  /** Return HTTP 200 with syntactically invalid JSON. */
  malformed?: boolean;
  /** Return HTTP 200 valid JSON response exceeding this byte count. */
  oversizedBytes?: number;
  /** When paired with oversizedBytes, stream in chunks without Content-Length. */
  chunked?: boolean;
  /** Return HTTP 200 with this arbitrary JSON payload (e.g. missing choices). */
  invalidShape?: unknown;
  /** Destroy the socket immediately to simulate a network drop. */
  dropConnection?: boolean;
  /** Number of subsequent completion requests to apply this failure to (default 1). */
  times?: number;
}

export interface FakeAiGatewayHold {
  /** Resolves once the held request has reached the fake gateway. */
  readonly arrived: Promise<FakeAiGatewayRequest>;
  /** Releases the held request so the fake gateway finishes responding. */
  release(): void;
}

export interface FakeAiGatewayOptions {
  apiKey?: string;
  /** Default "/ai/v1". */
  basePath?: string;
  /** Default ["nutrient-s", "nutrient-m", "nutrient-l"]. */
  models?: readonly string[];
}

interface PendingHold {
  resolveArrived: (req: FakeAiGatewayRequest) => void;
  released: Promise<void>;
  release: () => void;
}

export class FakeAiGateway {
  readonly apiKey: string;
  readonly basePath: string;
  readonly models: readonly string[];
  readonly requests: FakeAiGatewayRequest[] = [];
  delayMs = 0;
  echoSecrets = false;
  reply?: (req: FakeAiGatewayRequest) => FakeAiGatewayReply | Promise<FakeAiGatewayReply>;
  url = "";
  baseUrl = "";

  #server: Server | null = null;
  #failures: FakeAiGatewayFailure[] = [];
  #holds: PendingHold[] = [];
  #activeReleases = new Set<() => void>();
  #seq = 0;

  constructor(opts: FakeAiGatewayOptions = {}) {
    this.apiKey = opts.apiKey ?? `dws_ai_fake_${randomBytes(12).toString("hex")}`;
    const rawPath = (opts.basePath ?? "/ai/v1").trim();
    const cleaned = stripTrailingSlashes(rawPath);
    this.basePath = cleaned === "" ? "" : cleaned.startsWith("/") ? cleaned : `/${cleaned}`;
    this.models = [...(opts.models ?? AI_GATEWAY_DEFAULT_MODELS)];
  }

  /** Environment variables pointing aiGatewayFromEnv at this fake server. */
  env(): Record<string, string> {
    return {
      AI_GATEWAY_API_KEY: this.apiKey,
      AI_GATEWAY_BASE_URL: this.baseUrl,
    };
  }

  /** Recorded POST <basePath>/chat/completions requests. */
  completions(): FakeAiGatewayRequest[] {
    return this.requests.filter((r) => r.method === "POST" && r.path === `${this.basePath}/chat/completions`);
  }

  /** Queue a failure for the next `times` (default 1) chat completion requests. */
  failNext(failure: FakeAiGatewayFailure): void {
    this.#failures.push({ times: 1, ...failure });
  }

  /**
   * Hold the next chat completion request after it arrives until `release()` is called
   * (or the client aborts / server stops).
   */
  holdNext(): FakeAiGatewayHold {
    let resolveArrived!: (req: FakeAiGatewayRequest) => void;
    const arrived = new Promise<FakeAiGatewayRequest>((resolve) => {
      resolveArrived = resolve;
    });
    let resolveRelease!: () => void;
    const released = new Promise<void>((resolve) => {
      resolveRelease = resolve;
    });
    let done = false;
    const release = () => {
      if (done) return;
      done = true;
      this.#activeReleases.delete(release);
      resolveRelease();
    };
    this.#activeReleases.add(release);
    this.#holds.push({ resolveArrived, released, release });
    return { arrived, release };
  }

  /** Reset recorded requests, failures, holds, and hooks to defaults. */
  reset(): void {
    this.requests.length = 0;
    this.#failures.length = 0;
    this.#holds.length = 0;
    for (const release of [...this.#activeReleases]) release();
    this.#activeReleases.clear();
    this.delayMs = 0;
    this.echoSecrets = false;
    this.reply = undefined;
  }

  async start(): Promise<this> {
    this.#server = createServer((req, res) => {
      void this.#handle(req, res).catch(() => {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
        }
        if (!res.writableEnded) {
          res.end(JSON.stringify({ error: { message: "fake gateway internal error" } }));
        }
      });
    });
    await new Promise<void>((resolve) => this.#server?.listen(0, "127.0.0.1", resolve));
    const { port } = this.#server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${port}`;
    this.baseUrl = `${this.url}${this.basePath}`;
    return this;
  }

  async stop(): Promise<void> {
    for (const release of [...this.#activeReleases]) release();
    this.#activeReleases.clear();
    this.#holds.length = 0;
    const server = this.#server;
    this.#server = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    const keyOk = auth === `Bearer ${this.apiKey}`;

    let parsedBody: Record<string, unknown> | null = null;
    if (rawBody.length > 0) {
      try {
        const parsed = JSON.parse(rawBody);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          parsedBody = parsed as Record<string, unknown>;
        }
      } catch {
        parsedBody = null;
      }
    }

    const record: FakeAiGatewayRequest = {
      method: req.method ?? "GET",
      path,
      headers: { ...req.headers },
      rawBody,
      body: parsedBody,
      keyOk,
      aborted: false,
    };
    this.requests.push(record);

    const onClose = () => {
      if (!res.writableFinished) record.aborted = true;
    };
    res.on("close", onClose);

    const sendError = (
      status: number,
      message: string,
      code: string,
      extraHeaders: Record<string, string> = {},
    ) => {
      const finalMessage = this.echoSecrets && auth ? `${message} (${auth})` : message;
      const body = JSON.stringify({ error: { message: finalMessage, code, type: "api_error" } });
      res.writeHead(status, {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(body)),
        ...extraHeaders,
      });
      res.end(body);
    };

    const modelsPath = `${this.basePath}/models`;
    const completionsPath = `${this.basePath}/chat/completions`;

    if (record.method === "GET" && path === modelsPath) {
      if (!keyOk) {
        sendError(401, "Invalid API key", "invalid_api_key");
        return;
      }
      const body = JSON.stringify({
        object: "list",
        data: this.models.map((id) => ({ id, object: "model", owned_by: "nutrient" })),
      });
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(body)),
      });
      res.end(body);
      return;
    }

    if (record.method !== "POST" || path !== completionsPath) {
      sendError(404, "Route not found", "not_found");
      return;
    }

    const hold = this.#holds.shift();
    if (hold) {
      hold.resolveArrived(record);
      await waitForReleaseOrClose(hold.released, res);
      if (record.aborted || res.destroyed) return;
    }

    if (this.delayMs > 0) {
      await waitDelayOrClose(this.delayMs, res);
      if (record.aborted || res.destroyed) return;
    }

    const failure = this.#nextFailure();
    if (failure) {
      await this.#applyFailure(failure, auth, res);
      return;
    }

    if (!keyOk) {
      sendError(401, "Invalid API key", "invalid_api_key");
      return;
    }

    if (!parsedBody || !Array.isArray(parsedBody.messages) || parsedBody.messages.length === 0) {
      sendError(400, "messages must be a non-empty array", "invalid_request_error");
      return;
    }

    const requestedModel =
      typeof parsedBody.model === "string" ? parsedBody.model : (this.models[0] ?? "nutrient-m");
    const custom = this.reply ? await this.reply(record) : undefined;
    if (record.aborted || res.destroyed) return;

    const lastMsg = parsedBody.messages.at(-1) as { content?: unknown } | undefined;
    const defaultText =
      typeof lastMsg?.content === "string" ? `Fake answer to: ${lastMsg.content}` : "Fake answer";
    const text = custom?.text ?? defaultText;
    const model = custom?.model ?? requestedModel;
    const finishReason = custom?.finishReason === undefined ? "stop" : custom.finishReason;

    const promptChars = JSON.stringify(parsedBody.messages).length;
    const promptTokens = custom?.usage?.promptTokens ?? Math.max(1, Math.ceil(promptChars / 4));
    const completionTokens = custom?.usage?.completionTokens ?? Math.max(1, Math.ceil(text.length / 4));
    const totalTokens = custom?.usage?.totalTokens ?? promptTokens + completionTokens;

    const responseBody = JSON.stringify({
      id: `chatcmpl-fake-${++this.#seq}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: text },
          finish_reason: finishReason,
        },
      ],
      usage: {
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        total_tokens: totalTokens,
      },
    });
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Content-Length": String(Buffer.byteLength(responseBody)),
    });
    res.end(responseBody);
  }

  #nextFailure(): FakeAiGatewayFailure | null {
    const head = this.#failures[0];
    if (!head) return null;
    head.times = (head.times ?? 1) - 1;
    if (head.times <= 0) this.#failures.shift();
    return head;
  }

  async #applyFailure(failure: FakeAiGatewayFailure, auth: string, res: ServerResponse): Promise<void> {
    if (failure.dropConnection) {
      res.socket?.destroy();
      return;
    }
    if (failure.malformed) {
      const bad = "{not valid json";
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(bad)),
      });
      res.end(bad);
      return;
    }
    if (failure.invalidShape !== undefined) {
      const raw = JSON.stringify(failure.invalidShape);
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(raw)),
      });
      res.end(raw);
      return;
    }
    if (failure.oversizedBytes !== undefined) {
      const padding = "x".repeat(failure.oversizedBytes + 64);
      const raw = JSON.stringify({
        id: "chatcmpl-oversized",
        object: "chat.completion",
        model: "nutrient-m",
        choices: [{ index: 0, message: { role: "assistant", content: padding }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1000, total_tokens: 1001 },
      });
      if (failure.chunked) {
        res.writeHead(200, { "Content-Type": "application/json" });
        const chunkSize = 4096;
        for (let i = 0; i < raw.length; i += chunkSize) {
          if (res.destroyed) return;
          res.write(raw.slice(i, i + chunkSize));
        }
        res.end();
      } else {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(raw)),
        });
        res.end(raw);
      }
      return;
    }

    const status = failure.status ?? 500;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...failure.headers,
    };
    if (status === 429 && !("Retry-After" in headers) && !("retry-after" in headers)) {
      headers["Retry-After"] = failure.retryAfter ?? "2";
    } else if (failure.retryAfter !== undefined) {
      headers["Retry-After"] = failure.retryAfter;
    }

    let raw: string;
    if (typeof failure.body === "string") {
      raw = failure.body;
    } else if (failure.body !== undefined) {
      raw = JSON.stringify(failure.body);
    } else {
      const baseMsg = `upstream error ${status}`;
      const message = this.echoSecrets && auth ? `${baseMsg} ${auth}` : baseMsg;
      raw = JSON.stringify({ error: { message, code: `http_${status}` } });
    }
    headers["Content-Length"] = String(Buffer.byteLength(raw));
    res.writeHead(status, headers);
    res.end(raw);
  }
}

function waitForReleaseOrClose(released: Promise<void>, res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      res.off("close", done);
      resolve();
    };
    res.once("close", done);
    void released.then(done);
  });
}

function waitDelayOrClose(ms: number, res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const onClose = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      res.off("close", onClose);
      resolve();
    }, ms);
    res.once("close", onClose);
  });
}

export async function startFakeAiGateway(opts?: FakeAiGatewayOptions): Promise<FakeAiGateway> {
  return new FakeAiGateway(opts).start();
}
