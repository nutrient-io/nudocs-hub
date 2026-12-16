// Nutrient DWS AI Gateway client.
// Modelled on slackFromEnv (slack/client.ts) and dwsViewerClientFromEnv (viewerstore/dws.ts):
// `aiGatewayFromEnv` is the ONLY reader of AI_GATEWAY_API_KEY; the key stays in a private field
// on DwsAiGatewayClient and never enters the hub config object, logs, error messages, audit rows,
// or responses. Upstream bodies are capped in bytes before UTF-8 decoding and JSON parsing.

import { hubUserAgent } from "../user-agent.js";
import {
  AI_MESSAGE_ROLES,
  AI_MODEL_NAME_PATTERN,
  type AiCompletionRequest,
  type AiCompletionResult,
  AiGatewayError,
  type AiGatewayErrorKind,
  type AiGatewayProvider,
} from "./types.js";

export const AI_GATEWAY_DEFAULT_BASE_URL = "https://api.nutrient.io/ai/v1";
export const AI_GATEWAY_DEFAULT_MODELS: readonly string[] = Object.freeze([
  "nutrient-s",
  "nutrient-m",
  "nutrient-l",
]);
export const AI_GATEWAY_DEFAULT_MODEL = "nutrient-m";
/** Default per-request timeout covering response headers and body. */
export const AI_GATEWAY_DEFAULT_TIMEOUT_MS = 20_000;
/** Default max upstream response body bytes read before JSON parsing (256 KiB). */
export const AI_GATEWAY_DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024;
/** Max upstream error response body bytes read before extracting structured fields. */
export const AI_GATEWAY_MAX_ERROR_BYTES = 64 * 1024;

/** The environment variables `aiGatewayFromEnv` reads, and the only ones. */
export const AI_GATEWAY_ENV_VARS = [
  "AI_GATEWAY_API_KEY",
  "AI_GATEWAY_BASE_URL",
  "AI_GATEWAY_MODELS",
  "AI_GATEWAY_DEFAULT_MODEL",
] as const;

const BEARER_SHAPE = /\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const API_KEY_SHAPE = /\b(?:sk-[A-Za-z0-9_-]{6,}|(?:dws|nut|nutrient)_[A-Za-z0-9_-]{6,})\b/gi;
const MAX_DETAIL = 200;

export interface DwsAiGatewayClientOptions {
  /** The DWS AI Gateway API key (AI_GATEWAY_API_KEY). */
  apiKey: string;
  /** Default https://api.nutrient.io/ai/v1. Preserves base path segments. */
  baseUrl?: string;
  /** Managed model allowlist. Default ["nutrient-s", "nutrient-m", "nutrient-l"]. */
  allowedModels?: readonly string[];
  /** Default model when request.model is omitted. Default "nutrient-m". */
  defaultModel?: string;
  /** Per-request timeout in ms (headers + body). Default 20_000 ms. */
  timeoutMs?: number;
  /** Max upstream response bytes read before JSON.parse. Default 256 KiB. */
  maxResponseBytes?: number;
  /** Test seam. */
  fetch?: typeof fetch;
}

function normalizeBaseUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new TypeError("baseUrl is not a valid URL");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new TypeError("baseUrl must be http(s)");
  }
  if (u.username || u.password || u.search || u.hash) {
    throw new TypeError("baseUrl must not contain credentials, query or fragment");
  }
  return u;
}

function normalizeAllowedModels(models: readonly string[]): readonly string[] {
  const out: string[] = [];
  for (const raw of models) {
    if (typeof raw !== "string") throw new TypeError("allowedModels must contain model name strings");
    const name = raw.trim();
    if (!AI_MODEL_NAME_PATTERN.test(name)) {
      throw new TypeError("allowedModels contains an invalid model name");
    }
    if (!out.includes(name)) out.push(name);
  }
  if (out.length === 0) throw new TypeError("allowedModels must be non-empty");
  return Object.freeze(out);
}

export class DwsAiGatewayClient implements AiGatewayProvider {
  readonly baseUrl: string;
  readonly allowedModels: readonly string[];
  readonly defaultModel: string;
  readonly #apiKey: string;
  readonly #timeoutMs: number;
  readonly #maxResponseBytes: number;
  readonly #fetch: typeof fetch;

  constructor(options: DwsAiGatewayClientOptions) {
    if (typeof options.apiKey !== "string" || options.apiKey.trim() === "") {
      throw new TypeError("DwsAiGatewayClient: missing apiKey");
    }
    const base = normalizeBaseUrl(options.baseUrl ?? AI_GATEWAY_DEFAULT_BASE_URL);
    const trimmedPath = base.pathname.replace(/\/+$/, "");
    this.baseUrl = `${base.origin}${trimmedPath}`;
    this.#apiKey = options.apiKey.trim();

    this.allowedModels = normalizeAllowedModels(options.allowedModels ?? AI_GATEWAY_DEFAULT_MODELS);
    const defaultModel =
      options.defaultModel !== undefined
        ? options.defaultModel.trim()
        : this.allowedModels.includes(AI_GATEWAY_DEFAULT_MODEL)
          ? AI_GATEWAY_DEFAULT_MODEL
          : (this.allowedModels[0] as string);
    if (!AI_MODEL_NAME_PATTERN.test(defaultModel) || !this.allowedModels.includes(defaultModel)) {
      throw new TypeError("DwsAiGatewayClient: defaultModel must be one of allowedModels");
    }
    this.defaultModel = defaultModel;

    this.#timeoutMs = options.timeoutMs ?? AI_GATEWAY_DEFAULT_TIMEOUT_MS;
    this.#maxResponseBytes = options.maxResponseBytes ?? AI_GATEWAY_DEFAULT_MAX_RESPONSE_BYTES;
    this.#fetch = options.fetch ?? fetch;
    for (const [name, n] of [
      ["timeoutMs", this.#timeoutMs],
      ["maxResponseBytes", this.#maxResponseBytes],
    ] as const) {
      if (!Number.isSafeInteger(n) || n < 1) {
        throw new TypeError(`DwsAiGatewayClient: ${name} must be a positive integer`);
      }
    }
  }

  /** Removes this client's key and any Bearer/API-key token shapes from text. */
  redact(text: string): string {
    return text
      .split(this.#apiKey)
      .join("[redacted]")
      .replace(BEARER_SHAPE, "Bearer [redacted]")
      .replace(API_KEY_SHAPE, "[redacted]");
  }

  async complete(request: AiCompletionRequest, signal?: AbortSignal): Promise<AiCompletionResult> {
    const model = request.model ?? this.defaultModel;
    if (typeof model !== "string" || !this.allowedModels.includes(model)) {
      throw this.#fail("invalid_request", null, "AI gateway: requested model is not allowed");
    }
    if (!Array.isArray(request.messages) || request.messages.length === 0) {
      throw this.#fail("invalid_request", null, "AI gateway: messages must be a non-empty array");
    }
    const messages: Array<{ role: string; content: string }> = [];
    for (const m of request.messages) {
      if (
        !m ||
        typeof m !== "object" ||
        !(AI_MESSAGE_ROLES as readonly string[]).includes(m.role) ||
        typeof m.content !== "string"
      ) {
        throw this.#fail("invalid_request", null, "AI gateway: invalid message entry");
      }
      messages.push({ role: m.role, content: m.content });
    }
    if (
      request.maxTokens !== undefined &&
      (!Number.isSafeInteger(request.maxTokens) || request.maxTokens < 1)
    ) {
      throw this.#fail("invalid_request", null, "AI gateway: maxTokens must be a positive integer");
    }
    if (
      request.temperature !== undefined &&
      (typeof request.temperature !== "number" ||
        !Number.isFinite(request.temperature) ||
        request.temperature < 0 ||
        request.temperature > 2)
    ) {
      throw this.#fail("invalid_request", null, "AI gateway: temperature must be between 0 and 2");
    }
    if (signal?.aborted) {
      throw this.#fail("aborted", null, "AI gateway: request aborted");
    }

    const payload: Record<string, unknown> = { model, messages };
    if (request.maxTokens !== undefined) payload.max_tokens = request.maxTokens;
    if (request.temperature !== undefined) payload.temperature = request.temperature;

    const timeoutSignal = AbortSignal.timeout(this.#timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;

    let res: Response;
    try {
      res = await this.#fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.#apiKey}`,
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": hubUserAgent(),
        },
        body: JSON.stringify(payload),
        signal: combinedSignal,
        redirect: "error",
      });
    } catch (err) {
      throw this.#transportError(err, signal, timeoutSignal);
    }

    if (res.status !== 200) {
      const retryAfterMs = res.status === 429 ? parseRetryAfterMs(res.headers.get("retry-after")) : null;
      let errBody: { bytes: Uint8Array; over: boolean };
      try {
        errBody = await readLimited(res, AI_GATEWAY_MAX_ERROR_BYTES, combinedSignal);
      } catch (err) {
        throw this.#transportError(err, signal, timeoutSignal);
      }
      const text = errBody.over ? "" : new TextDecoder().decode(errBody.bytes);
      throw this.#httpError(res.status, text, retryAfterMs);
    }

    let body: { bytes: Uint8Array; over: boolean };
    try {
      body = await readLimited(res, this.#maxResponseBytes, combinedSignal);
    } catch (err) {
      throw this.#transportError(err, signal, timeoutSignal);
    }
    if (body.over) {
      throw this.#fail("too_large", 200, `AI gateway: response exceeded ${this.#maxResponseBytes} bytes`);
    }

    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(body.bytes);
    } catch {
      throw this.#fail("unavailable", 200, "AI gateway: response is not valid UTF-8");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw this.#fail("unavailable", 200, "AI gateway: response is not valid JSON");
    }
    return this.#parseCompletion(parsed, model);
  }

  #parseCompletion(parsed: unknown, requestedModel: string): AiCompletionResult {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw this.#fail("unavailable", 200, "AI gateway: malformed completion response");
    }
    const obj = parsed as Record<string, unknown>;
    const choices = obj.choices;
    if (!Array.isArray(choices) || choices.length === 0) {
      throw this.#fail("unavailable", 200, "AI gateway: completion response has no choices");
    }
    const first = choices[0];
    if (!first || typeof first !== "object" || Array.isArray(first)) {
      throw this.#fail("unavailable", 200, "AI gateway: malformed choice entry");
    }
    const firstObj = first as Record<string, unknown>;
    const msg = firstObj.message;
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      throw this.#fail("unavailable", 200, "AI gateway: choice has no message");
    }
    const content = (msg as Record<string, unknown>).content;
    if (typeof content !== "string") {
      throw this.#fail("unavailable", 200, "AI gateway: choice message has no text content");
    }
    const finishReason = typeof firstObj.finish_reason === "string" ? firstObj.finish_reason : null;
    const rawModel = typeof obj.model === "string" ? obj.model.trim() : "";
    const responseModel = rawModel !== "" && AI_MODEL_NAME_PATTERN.test(rawModel) ? rawModel : requestedModel;

    const rawUsage =
      obj.usage && typeof obj.usage === "object" && !Array.isArray(obj.usage)
        ? (obj.usage as Record<string, unknown>)
        : null;
    const promptTokens = nonNegativeInt(rawUsage?.prompt_tokens) ?? 0;
    const completionTokens = nonNegativeInt(rawUsage?.completion_tokens) ?? 0;
    const totalTokens = nonNegativeInt(rawUsage?.total_tokens) ?? promptTokens + completionTokens;

    return {
      text: content,
      model: responseModel,
      finishReason,
      usage: { promptTokens, completionTokens, totalTokens },
    };
  }

  #fail(
    kind: AiGatewayErrorKind,
    status: number | null,
    message: string,
    retryAfterMs: number | null = null,
  ) {
    return new AiGatewayError(kind, status, this.redact(message), retryAfterMs);
  }

  #transportError(err: unknown, callerSignal: AbortSignal | undefined, timeoutSignal: AbortSignal) {
    if (callerSignal?.aborted) {
      return this.#fail("aborted", null, "AI gateway: request aborted");
    }
    const name = (err as Error)?.name ?? "Error";
    if (timeoutSignal.aborted || name === "TimeoutError") {
      return this.#fail("unavailable", null, `AI gateway: timed out after ${this.#timeoutMs} ms`);
    }
    return this.#fail("unavailable", null, `AI gateway: network error (${name})`);
  }

  #httpError(status: number, text: string, retryAfterMs: number | null) {
    const fields = extractErrorFields(text)
      .replace(/[\p{Cc}]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
    // Redact before truncating so a key fragment at the truncation boundary can never leak.
    const detail = this.redact(fields).slice(0, MAX_DETAIL);

    let kind: AiGatewayErrorKind;
    if (status === 401 || status === 403) kind = "auth";
    else if (status === 429) kind = "rate_limited";
    else if (status === 413) kind = "too_large";
    else if (status === 400 || status === 404 || status === 422) kind = "invalid_request";
    else kind = "unavailable";

    return this.#fail(
      kind,
      status,
      `AI gateway: HTTP ${status} (${kind})${detail ? `: ${detail}` : ""}`,
      kind === "rate_limited" ? retryAfterMs : null,
    );
  }
}

function nonNegativeInt(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (!trimmed) return null;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : null;
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, timestamp - Date.now());
  }
  return null;
}

/** Extracts only structured error fields from JSON; never falls back to raw response text. */
function extractErrorFields(text: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "";
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "";
  const obj = parsed as Record<string, unknown>;
  const parts: string[] = [];
  for (const k of ["error", "code", "type", "message"]) {
    const v = obj[k];
    if (typeof v === "string") {
      parts.push(v);
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      const inner = v as Record<string, unknown>;
      for (const ik of ["code", "type", "message"]) {
        if (typeof inner[ik] === "string") parts.push(inner[ik] as string);
      }
    }
  }
  return parts.join(" - ");
}

/** Reads at most `max` bytes from `res`; sets `over: true` and cancels the stream if exceeded. */
async function readLimited(
  res: Response,
  max: number,
  signal: AbortSignal,
): Promise<{ bytes: Uint8Array; over: boolean }> {
  const clHeader = res.headers.get("content-length");
  if (clHeader !== null && /^\d+$/.test(clHeader.trim())) {
    const declared = Number(clHeader.trim());
    if (Number.isSafeInteger(declared) && declared > max) {
      await res.body?.cancel().catch(() => {});
      return { bytes: new Uint8Array(0), over: true };
    }
  }
  const reader = res.body?.getReader();
  if (!reader) return { bytes: new Uint8Array(0), over: false };

  const onAbort = () => {
    void reader.cancel(signal.reason).catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });

  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    if (signal.aborted) {
      await reader.cancel(signal.reason).catch(() => {});
      throw signal.reason;
    }
    for (;;) {
      const { done, value } = await reader.read();
      if (signal.aborted) {
        await reader.cancel(signal.reason).catch(() => {});
        throw signal.reason;
      }
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        return { bytes: new Uint8Array(0), over: true };
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }

  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: out, over: false };
}

/** Thrown by `aiGatewayFromEnv`; names the variables, never a value. */
export class AiGatewayConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`AI Gateway configuration: ${problems.join("; ")}`);
    this.name = "AiGatewayConfigError";
  }
}

export interface AiGatewayFromEnvConfig {
  /** Override NODE_ENV for production HTTPS enforcement (defaults to env.NODE_ENV). */
  nodeEnv?: string;
  /** Override allowed models (otherwise read from AI_GATEWAY_MODELS or default allowlist). */
  allowedModels?: readonly string[];
  /** Override default model (otherwise read from AI_GATEWAY_DEFAULT_MODEL or default). */
  defaultModel?: string;
  /** Per-request timeout in ms. */
  timeoutMs?: number;
  /** Max upstream response bytes before JSON parsing. */
  maxResponseBytes?: number;
  /** Test seam. */
  fetch?: typeof fetch;
}

/**
 * The ONLY reader of AI_GATEWAY_API_KEY in the repository.
 * Reads AI_GATEWAY_API_KEY, AI_GATEWAY_BASE_URL, AI_GATEWAY_MODELS, and AI_GATEWAY_DEFAULT_MODEL.
 * Enforces HTTPS for AI_GATEWAY_BASE_URL when (config.nodeEnv ?? env.NODE_ENV) === "production".
 */
export function aiGatewayFromEnv(
  env: Record<string, string | undefined>,
  config: AiGatewayFromEnvConfig = {},
): DwsAiGatewayClient {
  const problems: string[] = [];
  const apiKey = env.AI_GATEWAY_API_KEY?.trim();
  if (!apiKey) problems.push("missing AI_GATEWAY_API_KEY");

  const nodeEnv = (config.nodeEnv ?? env.NODE_ENV ?? "").trim().toLowerCase();
  const baseUrlRaw = env.AI_GATEWAY_BASE_URL?.trim() || undefined;
  if (baseUrlRaw !== undefined) {
    let parsed: URL | null = null;
    try {
      parsed = normalizeBaseUrl(baseUrlRaw);
    } catch {
      problems.push("AI_GATEWAY_BASE_URL must be an http(s) URL without credentials, query or fragment");
    }
    if (parsed && nodeEnv === "production" && parsed.protocol !== "https:") {
      problems.push("AI_GATEWAY_BASE_URL must use https in production");
    }
  }

  let allowedModels: readonly string[] | undefined;
  if (config.allowedModels !== undefined) {
    try {
      allowedModels = normalizeAllowedModels(config.allowedModels);
    } catch {
      problems.push("allowedModels must be a non-empty list of valid model names");
    }
  } else {
    const modelsRaw = env.AI_GATEWAY_MODELS?.trim();
    if (modelsRaw) {
      const parts = modelsRaw.split(",").map((s) => s.trim());
      if (parts.some((p) => !AI_MODEL_NAME_PATTERN.test(p))) {
        problems.push("AI_GATEWAY_MODELS must be a comma-separated list of valid model names");
      } else {
        allowedModels = normalizeAllowedModels(parts);
      }
    } else {
      allowedModels = AI_GATEWAY_DEFAULT_MODELS;
    }
  }

  const defaultModelRaw = config.defaultModel ?? (env.AI_GATEWAY_DEFAULT_MODEL?.trim() || undefined);
  let defaultModel: string | undefined;
  if (defaultModelRaw !== undefined) {
    const trimmed = defaultModelRaw.trim();
    const varName = config.defaultModel !== undefined ? "defaultModel" : "AI_GATEWAY_DEFAULT_MODEL";
    if (!AI_MODEL_NAME_PATTERN.test(trimmed)) {
      problems.push(`${varName} must be a valid model name`);
    } else if (allowedModels && !allowedModels.includes(trimmed)) {
      problems.push(`${varName} must be included in the allowed models list`);
    } else {
      defaultModel = trimmed;
    }
  }

  if (config.timeoutMs !== undefined && (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 1)) {
    problems.push("timeoutMs must be a positive integer");
  }
  if (
    config.maxResponseBytes !== undefined &&
    (!Number.isSafeInteger(config.maxResponseBytes) || config.maxResponseBytes < 1)
  ) {
    problems.push("maxResponseBytes must be a positive integer");
  }

  if (problems.length > 0) throw new AiGatewayConfigError(problems);

  return new DwsAiGatewayClient({
    apiKey: apiKey as string,
    ...(baseUrlRaw ? { baseUrl: baseUrlRaw } : {}),
    ...(allowedModels ? { allowedModels } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
    ...(config.maxResponseBytes !== undefined ? { maxResponseBytes: config.maxResponseBytes } : {}),
    ...(config.fetch ? { fetch: config.fetch } : {}),
  });
}
