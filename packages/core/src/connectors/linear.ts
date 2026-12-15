// Read-only Linear GraphQL API connector (`connector:linear`, Milestone 8,
//). Modelled on the DWS and Slack clients: `linearConnectorFromEnv`
// is the sole reader of `LINEAR_API_KEY`, optional `LINEAR_API_URL`, and optional
// `LINEAR_ALLOWED_TEAMS`. Credentials stay private inside `LinearConnectorProvider`, never enter
// hub Config or responses, and are scrubbed (raw key, URL-encoded key, and generic Linear /
// Bearer token shapes) from every error message.
//
// Strictly read-only: only static, hardcoded GraphQL `query` documents with typed `$variables`
// are ever sent — caller input is never interpolated into GraphQL syntax, so mutations and
// subscriptions are structurally impossible. Every outbound HTTP request enforces
// `redirect: "error"`, streaming response byte caps, and composed `AbortSignal` / timeout
// propagation.

import { ConnectorError, type ConnectorErrorKind, type ConnectorProvider } from "./types.js";

/** The environment variables `linearConnectorFromEnv` reads, and the only ones. */
export const LINEAR_ENV_VARS = ["LINEAR_API_KEY", "LINEAR_API_URL", "LINEAR_ALLOWED_TEAMS"] as const;

export const LINEAR_DEFAULT_API_URL = "https://api.linear.app/graphql";

export const LINEAR_ISSUE_IDENTIFIER_PATTERN = /^[A-Z][A-Z0-9]{0,19}-[1-9][0-9]{0,7}$/;
export const LINEAR_TEAM_KEY_PATTERN = /^[A-Z][A-Z0-9]{0,19}$/;

export const LINEAR_QUERY_MAX_CHARS = 256;
export const LINEAR_STATE_MAX_CHARS = 64;
export const LINEAR_CURSOR_MAX_CHARS = 512;
export const LINEAR_ISSUES_MAX_RESULTS = 25;
export const LINEAR_TEAMS_MAX_RESULTS = 50;

export const LINEAR_DEFAULT_TIMEOUT_MS = 15_000;
export const LINEAR_DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024; // 1 MiB

export const LINEAR_TITLE_MAX_CHARS = 256;
export const LINEAR_DESCRIPTION_MAX_CHARS = 4000;
export const LINEAR_LIST_DESCRIPTION_MAX_CHARS = 500;
export const LINEAR_TEAM_NAME_MAX_CHARS = 128;
export const LINEAR_TEAM_DESCRIPTION_MAX_CHARS = 500;
export const LINEAR_MAX_LABELS = 20;
export const LINEAR_LABEL_MAX_CHARS = 64;

const LINEAR_API_TOKEN_SHAPE = /\blin_(?:api|oauth)_[A-Za-z0-9_-]{8,}\b/g;
const BEARER_HEADER_SHAPE = /\bBearer\s+[A-Za-z0-9._+/=-]{8,}/gi;
const MAX_ERROR_BODY_BYTES = 8192;
const MAX_ERROR_DETAIL_CHARS = 160;
const MAX_RETRY_AFTER_MS = 3_600_000;

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}

export interface LinearIssueSummary {
  identifier: string;
  teamKey: string;
  title: string;
  state: string;
  stateType: string | null;
  priority: string | null;
  assignee: string | null;
  creator: string | null;
  labels: string[];
  createdAt: string | null;
  updatedAt: string | null;
  description: string | null;
}

export interface LinearTeamSummary {
  key: string;
  name: string;
  description: string | null;
  private: boolean;
}

export interface LinearIssuesQuery {
  query?: string;
  team?: string;
  state?: string;
  limit: number;
  after?: string;
}

export interface LinearIssuesResult {
  issues: LinearIssueSummary[];
  endCursor: string | null;
  hasNextPage: boolean;
}

export interface LinearTeamsResult {
  teams: LinearTeamSummary[];
  endCursor: string | null;
  hasNextPage: boolean;
}

export interface LinearConnectorOptions {
  apiKey: string;
  /** Optional GraphQL endpoint URL. Default `https://api.linear.app/graphql`. */
  apiUrl?: string;
  /** Optional allowlist of uppercase Linear team keys. Null/undefined means unrestricted. */
  allowedTeams?: readonly string[] | null;
  /** Per-request timeout in ms. Default 15 000 ms. */
  timeoutMs?: number;
  /** Maximum HTTP response body bytes accepted before cancelling with `too_large`. Default 1 MiB. */
  maxResponseBytes?: number;
  /** Test seam. */
  fetch?: typeof fetch;
}

export interface LinearFromEnvConfig {
  /** Runtime environment (e.g. "production", "development", "test"). Defaults to `env.NODE_ENV`. */
  nodeEnv?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  fetch?: typeof fetch;
}

/** Thrown by `linearConnectorFromEnv`; names variables and structural problems, never secret values. */
export class LinearConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Linear configuration: ${problems.join("; ")}`);
    this.name = "LinearConfigError";
  }
}

type Json = Record<string, unknown>;

function isPlainRecord(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Truncates `text` to at most `maxChars` UTF-16 code units without splitting a surrogate pair
 * (preserving well-formed UTF-16 for `bridge-protocol.ts`).
 */
function capText(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return "…";
  let end = maxChars - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return `${text.slice(0, end)}…`;
}

function cleanString(v: unknown, maxChars: number): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  if (!trimmed) return null;
  return capText(trimmed, maxChars);
}

function normalizeApiUrl(raw: string, requireHttps: boolean): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new LinearConfigError(["LINEAR_API_URL must be a valid http(s) URL"]);
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new LinearConfigError(["LINEAR_API_URL must be an http(s) URL"]);
  }
  if (requireHttps && u.protocol !== "https:") {
    throw new LinearConfigError(["LINEAR_API_URL must be https in production"]);
  }
  if (u.username || u.password) {
    throw new LinearConfigError(["LINEAR_API_URL must not contain embedded credentials"]);
  }
  if (u.search || u.hash) {
    throw new LinearConfigError(["LINEAR_API_URL must not contain a query string or fragment"]);
  }
  return u.toString();
}

function parseAllowedTeams(raw: string): string[] {
  const parts = raw.split(",");
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed || !LINEAR_TEAM_KEY_PATTERN.test(trimmed)) {
      throw new LinearConfigError([
        "LINEAR_ALLOWED_TEAMS must be a comma-separated list of uppercase team keys matching ^[A-Z][A-Z0-9]{0,19}$",
      ]);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      keys.push(trimmed);
    }
  }
  if (keys.length === 0) {
    throw new LinearConfigError(["LINEAR_ALLOWED_TEAMS must not be empty when set"]);
  }
  return keys;
}

// ---- Static read-only GraphQL documents ------------------------------------------------------
// Never interpolate user input into these queries; every parameter travels strictly via `variables`.

const ISSUE_SELECTION = `
  identifier
  title
  description
  priorityLabel
  createdAt
  updatedAt
  state {
    name
    type
  }
  team {
    key
  }
  assignee {
    displayName
    name
  }
  creator {
    displayName
    name
  }
  labels(first: ${LINEAR_MAX_LABELS}) {
    nodes {
      name
    }
  }
`;

const GET_ISSUE_QUERY = `query GetIssue($id: String!) {
  issue(id: $id) {${ISSUE_SELECTION}  }
}`;

const LIST_ISSUES_QUERY = `query ListIssues($first: Int!, $after: String, $filter: IssueFilter) {
  issues(first: $first, after: $after, filter: $filter) {
    nodes {${ISSUE_SELECTION}    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}`;

const SEARCH_ISSUES_QUERY = `query SearchIssues($term: String!, $first: Int!, $after: String, $filter: IssueFilter) {
  searchIssues(term: $term, first: $first, after: $after, filter: $filter) {
    nodes {${ISSUE_SELECTION}    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}`;

const LIST_TEAMS_QUERY = `query ListTeams($first: Int!, $after: String, $filter: TeamFilter) {
  teams(first: $first, after: $after, filter: $filter) {
    nodes {
      key
      name
      description
      private
    }
    pageInfo {
      hasNextPage
      endCursor
    }
  }
}`;

// ---- Projection helpers ----------------------------------------------------------------------

function extractPersonName(raw: unknown): string | null {
  if (!isPlainRecord(raw)) return null;
  return cleanString(raw.displayName, 128) ?? cleanString(raw.name, 128);
}

function extractLabels(raw: unknown): string[] {
  if (!isPlainRecord(raw) || !Array.isArray(raw.nodes)) return [];
  const out: string[] = [];
  for (const node of raw.nodes) {
    if (out.length >= LINEAR_MAX_LABELS) break;
    if (!isPlainRecord(node)) continue;
    const label = cleanString(node.name, LINEAR_LABEL_MAX_CHARS);
    if (label) out.push(label);
  }
  return out;
}

function projectIssue(raw: unknown, descriptionMaxChars: number): LinearIssueSummary | null {
  if (!isPlainRecord(raw)) return null;
  const identifier = typeof raw.identifier === "string" ? raw.identifier.trim() : "";
  if (!LINEAR_ISSUE_IDENTIFIER_PATTERN.test(identifier)) return null;

  const teamObj = isPlainRecord(raw.team) ? raw.team : null;
  const teamKey =
    typeof teamObj?.key === "string" && LINEAR_TEAM_KEY_PATTERN.test(teamObj.key.trim())
      ? teamObj.key.trim()
      : (identifier.split("-")[0] ?? "");
  if (!LINEAR_TEAM_KEY_PATTERN.test(teamKey)) return null;

  const stateObj = isPlainRecord(raw.state) ? raw.state : null;
  const state = cleanString(stateObj?.name, 64) ?? "Unknown";
  const stateType = cleanString(stateObj?.type, 32);

  return {
    identifier,
    teamKey,
    title: cleanString(raw.title, LINEAR_TITLE_MAX_CHARS) ?? "",
    state,
    stateType,
    priority: cleanString(raw.priorityLabel, 32),
    assignee: extractPersonName(raw.assignee),
    creator: extractPersonName(raw.creator),
    labels: extractLabels(raw.labels),
    createdAt: cleanString(raw.createdAt, 64),
    updatedAt: cleanString(raw.updatedAt, 64),
    description: cleanString(raw.description, descriptionMaxChars),
  };
}

function projectTeam(raw: unknown): LinearTeamSummary | null {
  if (!isPlainRecord(raw)) return null;
  const key = typeof raw.key === "string" ? raw.key.trim() : "";
  if (!LINEAR_TEAM_KEY_PATTERN.test(key)) return null;
  return {
    key,
    name: cleanString(raw.name, LINEAR_TEAM_NAME_MAX_CHARS) ?? key,
    description: cleanString(raw.description, LINEAR_TEAM_DESCRIPTION_MAX_CHARS),
    private: raw.private === true,
  };
}

function parsePageInfo(raw: unknown): { endCursor: string | null; hasNextPage: boolean } {
  if (!isPlainRecord(raw)) return { endCursor: null, hasNextPage: false };
  const hasNextPage = raw.hasNextPage === true;
  const endCursor =
    hasNextPage &&
    typeof raw.endCursor === "string" &&
    raw.endCursor.length > 0 &&
    raw.endCursor.length <= LINEAR_CURSOR_MAX_CHARS
      ? raw.endCursor
      : null;
  return { endCursor, hasNextPage: hasNextPage && endCursor !== null };
}

function parseRetryAfterMs(headers: Headers): number | null {
  const retryAfter = headers.get("retry-after");
  if (retryAfter) {
    const trimmed = retryAfter.trim();
    if (/^\d+$/.test(trimmed)) {
      return Math.min(MAX_RETRY_AFTER_MS, Number.parseInt(trimmed, 10) * 1000);
    }
    const parsedDate = Date.parse(trimmed);
    if (!Number.isNaN(parsedDate)) {
      return Math.max(0, Math.min(MAX_RETRY_AFTER_MS, parsedDate - Date.now()));
    }
  }
  const resetHeader = headers.get("x-ratelimit-requests-reset");
  if (resetHeader) {
    const trimmed = resetHeader.trim();
    if (/^\d+$/.test(trimmed)) {
      const resetMs = Number.parseInt(trimmed, 10);
      if (resetMs > 1_000_000_000_000) {
        return Math.max(0, Math.min(MAX_RETRY_AFTER_MS, resetMs - Date.now()));
      }
      if (resetMs > 1_000_000_000) {
        return Math.max(0, Math.min(MAX_RETRY_AFTER_MS, resetMs * 1000 - Date.now()));
      }
    }
  }
  return null;
}

async function readStreamCapped(
  res: Response,
  maxBytes: number,
  onTooLarge: () => ConnectorError,
): Promise<Uint8Array> {
  const contentLength = res.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await res.body?.cancel();
      } catch {
        // best-effort cancel
      }
      throw onTooLarge();
    }
  }
  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > maxBytes) throw onTooLarge();
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw onTooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function readBoundedErrorText(res: Response): Promise<string> {
  if (!res.body) {
    try {
      return capText(await res.text(), MAX_ERROR_DETAIL_CHARS);
    } catch {
      return "";
    }
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < MAX_ERROR_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const take = Math.min(value.byteLength, MAX_ERROR_BODY_BYTES - total);
      chunks.push(take === value.byteLength ? value : value.subarray(0, take));
      total += take;
      if (total >= MAX_ERROR_BODY_BYTES) {
        await reader.cancel();
        break;
      }
    }
  } catch {
    // best-effort error body read
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder("utf-8", { fatal: false }).decode(combined).trim();
  if (!text) return "";
  try {
    const parsed = JSON.parse(text) as unknown;
    if (isPlainRecord(parsed) && Array.isArray(parsed.errors) && parsed.errors.length > 0) {
      const first = parsed.errors[0];
      if (isPlainRecord(first) && typeof first.message === "string" && first.message.trim()) {
        return capText(first.message.trim(), MAX_ERROR_DETAIL_CHARS);
      }
    }
    if (isPlainRecord(parsed) && typeof parsed.message === "string" && parsed.message.trim()) {
      return capText(parsed.message.trim(), MAX_ERROR_DETAIL_CHARS);
    }
  } catch {
    // non-JSON error body
  }
  return capText(text.replace(/\s+/g, " "), MAX_ERROR_DETAIL_CHARS);
}

function classifyGraphQLError(errObj: unknown): { kind: ConnectorErrorKind; detail: string } {
  if (!isPlainRecord(errObj)) {
    return { kind: "unavailable", detail: "GraphQL error" };
  }
  const rawMessage = typeof errObj.message === "string" ? errObj.message.trim() : "";
  const extensions = isPlainRecord(errObj.extensions) ? errObj.extensions : null;
  const code = typeof extensions?.code === "string" ? extensions.code.toUpperCase() : "";
  const detail = capText(rawMessage || code || "GraphQL error", MAX_ERROR_DETAIL_CHARS);
  const lower = rawMessage.toLowerCase();

  if (code === "AUTHENTICATION_ERROR" || code === "FORBIDDEN" || lower.includes("authentication")) {
    return { kind: "auth", detail };
  }
  if (code === "RATELIMITED" || lower.includes("rate limit")) {
    return { kind: "rate_limited", detail };
  }
  if (code === "NOT_FOUND" || lower.includes("entity not found") || lower.includes("not found: issue")) {
    return { kind: "not_found", detail };
  }
  if (code === "INVALID_INPUT" || code === "BAD_USER_INPUT" || code === "GRAPHQL_VALIDATION_FAILED") {
    return { kind: "invalid_request", detail };
  }
  return { kind: "unavailable", detail };
}

function composeSignal(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Linear request timed out after ${timeoutMs} ms`));
  }, timeoutMs);
  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason ?? new Error("Linear request aborted"));
  };
  if (callerSignal) {
    if (callerSignal.aborted) {
      onCallerAbort();
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    },
  };
}

// ---- LinearConnectorProvider -----------------------------------------------------------------

/**
 * Strictly read-only Linear GraphQL API client (`connector:linear`).
 * Holds API credentials strictly in private fields and never leaks them into logs, errors, or DTOs.
 */
export class LinearConnectorProvider implements ConnectorProvider {
  readonly system = "linear" as const;
  readonly allowedTeams: readonly string[] | null;

  readonly #apiUrl: string;
  readonly #apiKey: string;
  readonly #urlEncodedKey: string;
  readonly #authHeader: string;
  readonly #allowedTeamSet: ReadonlySet<string> | null;
  readonly #timeoutMs: number;
  readonly #maxResponseBytes: number;
  readonly #fetch: typeof fetch;

  constructor(options: LinearConnectorOptions) {
    const apiKey = options.apiKey.trim();
    if (!apiKey || hasControlChar(apiKey)) {
      throw new LinearConfigError(["LINEAR_API_KEY must be a non-empty string without control characters"]);
    }
    const apiUrl = normalizeApiUrl(options.apiUrl ?? LINEAR_DEFAULT_API_URL, false);
    if (options.allowedTeams && options.allowedTeams.length > 0) {
      const normalized: string[] = [];
      const seen = new Set<string>();
      for (const k of options.allowedTeams) {
        const trimmed = k.trim();
        if (!LINEAR_TEAM_KEY_PATTERN.test(trimmed)) {
          throw new LinearConfigError([
            "LINEAR_ALLOWED_TEAMS must contain uppercase team keys matching ^[A-Z][A-Z0-9]{0,19}$",
          ]);
        }
        if (!seen.has(trimmed)) {
          seen.add(trimmed);
          normalized.push(trimmed);
        }
      }
      this.allowedTeams = Object.freeze(normalized);
      this.#allowedTeamSet = new Set(normalized);
    } else {
      this.allowedTeams = null;
      this.#allowedTeamSet = null;
    }

    this.#apiUrl = apiUrl;
    this.#apiKey = apiKey;
    this.#urlEncodedKey = encodeURIComponent(apiKey);
    // Linear Personal API keys (`lin_api_...`) are sent raw in `Authorization`; OAuth tokens use `Bearer `.
    this.#authHeader = apiKey.startsWith("lin_oauth_") ? `Bearer ${apiKey}` : apiKey;
    this.#timeoutMs = options.timeoutMs ?? LINEAR_DEFAULT_TIMEOUT_MS;
    this.#maxResponseBytes = options.maxResponseBytes ?? LINEAR_DEFAULT_MAX_RESPONSE_BYTES;
    this.#fetch = options.fetch ?? fetch;
  }

  /** Removes Linear credentials and generic Linear/Bearer token shapes from any text. */
  redact(text: string): string {
    let out = text;
    if (this.#authHeader) out = out.split(this.#authHeader).join("[redacted]");
    if (this.#apiKey) out = out.split(this.#apiKey).join("[redacted]");
    if (this.#urlEncodedKey && this.#urlEncodedKey !== this.#apiKey) {
      out = out.split(this.#urlEncodedKey).join("[redacted]");
    }
    out = out.replace(LINEAR_API_TOKEN_SHAPE, "[redacted]");
    out = out.replace(BEARER_HEADER_SHAPE, "Bearer [redacted]");
    return out;
  }

  #error(
    operation: string,
    kind: ConnectorErrorKind,
    rawMessage: string,
    extra: { status?: number | null; retryAfterMs?: number | null; cause?: unknown } = {},
  ): ConnectorError {
    return new ConnectorError({
      system: this.system,
      operation,
      kind,
      message: this.redact(rawMessage),
      status: extra.status ?? null,
      retryAfterMs: extra.retryAfterMs ?? null,
      cause: extra.cause,
    });
  }

  async #graphql(
    operation: string,
    query: string,
    variables: Record<string, unknown>,
    callerSignal?: AbortSignal,
  ): Promise<Json> {
    if (callerSignal?.aborted) {
      throw this.#error(operation, "aborted", `Linear ${operation} aborted before request`);
    }
    const { signal, cleanup } = composeSignal(callerSignal, this.#timeoutMs);
    let res: Response;
    try {
      res = await this.#fetch(this.#apiUrl, {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          Authorization: this.#authHeader,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ query, variables }),
      });
    } catch (err) {
      cleanup();
      if (signal.aborted || callerSignal?.aborted) {
        throw this.#error(operation, "aborted", `Linear ${operation} aborted or timed out`, { cause: err });
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw this.#error(operation, "unavailable", `Linear ${operation} network error: ${msg}`, {
        cause: err,
      });
    }

    try {
      if (res.status >= 300 && res.status < 400) {
        try {
          await res.body?.cancel();
        } catch {
          // ignore
        }
        throw this.#error(operation, "unavailable", `Linear ${operation} refused redirect (${res.status})`, {
          status: res.status,
        });
      }

      if (!res.ok) {
        const detail = await readBoundedErrorText(res);
        const retryAfterMs = res.status === 429 ? parseRetryAfterMs(res.headers) : null;
        let kind: ConnectorErrorKind = "unavailable";
        if (res.status === 401 || res.status === 403) kind = "auth";
        else if (res.status === 404) kind = "not_found";
        else if (res.status === 429) kind = "rate_limited";
        else if (res.status === 400 || res.status === 422) kind = "invalid_request";
        const suffix = detail ? `: ${detail}` : "";
        throw this.#error(operation, kind, `Linear ${operation} failed with HTTP ${res.status}${suffix}`, {
          status: res.status,
          retryAfterMs,
        });
      }

      const bytes = await readStreamCapped(res, this.#maxResponseBytes, () =>
        this.#error(
          operation,
          "too_large",
          `Linear ${operation} response exceeded ${this.#maxResponseBytes} bytes`,
          { status: res.status },
        ),
      );
      const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        throw this.#error(operation, "unavailable", `Linear ${operation} returned invalid JSON`, {
          status: res.status,
          cause: err,
        });
      }
      if (!isPlainRecord(parsed)) {
        throw this.#error(operation, "unavailable", `Linear ${operation} returned unexpected JSON shape`, {
          status: res.status,
        });
      }

      if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
        const classified = classifyGraphQLError(parsed.errors[0]);
        const retryAfterMs = classified.kind === "rate_limited" ? parseRetryAfterMs(res.headers) : null;
        throw this.#error(
          operation,
          classified.kind,
          `Linear ${operation} GraphQL error: ${classified.detail}`,
          { status: res.status, retryAfterMs },
        );
      }

      if (!isPlainRecord(parsed.data)) {
        throw this.#error(operation, "unavailable", `Linear ${operation} returned no data`, {
          status: res.status,
        });
      }
      return parsed.data;
    } catch (err) {
      if (err instanceof ConnectorError) throw err;
      if (signal.aborted || callerSignal?.aborted) {
        throw this.#error(operation, "aborted", `Linear ${operation} aborted while reading response`, {
          cause: err,
        });
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw this.#error(operation, "unavailable", `Linear ${operation} read error: ${msg}`, { cause: err });
    } finally {
      cleanup();
    }
  }

  /**
   * Reads a single Linear issue by identifier (e.g. `ENG-123`).
   * Enforces `LINEAR_ALLOWED_TEAMS` both pre-call (on identifier prefix) and post-call (on
   * `issue.team.key`) so moved issues never leak across restricted teams.
   */
  async getIssue(identifier: string, signal?: AbortSignal): Promise<LinearIssueSummary> {
    if (!LINEAR_ISSUE_IDENTIFIER_PATTERN.test(identifier)) {
      throw this.#error("issue", "invalid_request", "invalid Linear issue identifier");
    }
    const prefix = identifier.split("-")[0] ?? "";
    if (this.#allowedTeamSet && !this.#allowedTeamSet.has(prefix)) {
      throw this.#error("issue", "not_found", "Linear issue not found", { status: 404 });
    }

    const data = await this.#graphql("issue", GET_ISSUE_QUERY, { id: identifier }, signal);
    if (data.issue === null || data.issue === undefined) {
      throw this.#error("issue", "not_found", "Linear issue not found", { status: 404 });
    }
    const projected = projectIssue(data.issue, LINEAR_DESCRIPTION_MAX_CHARS);
    if (!projected) {
      throw this.#error("issue", "unavailable", "Linear issue returned unexpected shape");
    }
    if (this.#allowedTeamSet) {
      const returnedPrefix = projected.identifier.split("-")[0] ?? "";
      if (!this.#allowedTeamSet.has(projected.teamKey) || !this.#allowedTeamSet.has(returnedPrefix)) {
        throw this.#error("issue", "not_found", "Linear issue not found", { status: 404 });
      }
    }
    return projected;
  }

  /**
   * Lists or searches Linear issues with optional text query, team key, state name, limit, and cursor.
   * Enforces `LINEAR_ALLOWED_TEAMS` both in the GraphQL `$filter` and on returned nodes.
   */
  async listIssues(params: LinearIssuesQuery, signal?: AbortSignal): Promise<LinearIssuesResult> {
    const limit = params.limit;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > LINEAR_ISSUES_MAX_RESULTS) {
      throw this.#error("issues", "invalid_request", "invalid limit");
    }
    const rawQuery = params.query;
    const query = rawQuery !== undefined ? rawQuery.trim() : undefined;
    if (
      rawQuery !== undefined &&
      query !== undefined &&
      (query.length === 0 || rawQuery.length > LINEAR_QUERY_MAX_CHARS || query.includes("\0"))
    ) {
      throw this.#error("issues", "invalid_request", "invalid query");
    }
    const team = params.team !== undefined ? params.team.trim() : undefined;
    if (team !== undefined && !LINEAR_TEAM_KEY_PATTERN.test(team)) {
      throw this.#error("issues", "invalid_request", "invalid team key");
    }
    const rawState = params.state;
    const state = rawState !== undefined ? rawState.trim() : undefined;
    if (
      rawState !== undefined &&
      state !== undefined &&
      (state.length === 0 || rawState.length > LINEAR_STATE_MAX_CHARS || state.includes("\0"))
    ) {
      throw this.#error("issues", "invalid_request", "invalid state name");
    }
    const after = params.after;
    if (
      after !== undefined &&
      (after.trim().length === 0 || after.length > LINEAR_CURSOR_MAX_CHARS || after.includes("\0"))
    ) {
      throw this.#error("issues", "invalid_request", "invalid pagination cursor");
    }

    // Pre-call team allowlist check: requesting a disallowed team returns empty cleanly without HTTP I/O.
    if (team && this.#allowedTeamSet && !this.#allowedTeamSet.has(team)) {
      return { issues: [], endCursor: null, hasNextPage: false };
    }

    const filter: Record<string, unknown> = {};
    if (team) {
      filter.team = { key: { eq: team } };
    } else if (this.allowedTeams) {
      filter.team = { key: { in: [...this.allowedTeams] } };
    }
    if (state) {
      filter.state = { name: { eqIgnoreCase: state } };
    }
    const hasFilter = Object.keys(filter).length > 0;

    const variables: Record<string, unknown> = {
      first: limit,
      ...(after ? { after } : {}),
      ...(hasFilter ? { filter } : {}),
    };

    const data = query
      ? await this.#graphql("issues", SEARCH_ISSUES_QUERY, { ...variables, term: query }, signal)
      : await this.#graphql("issues", LIST_ISSUES_QUERY, variables, signal);

    const conn = query ? data.searchIssues : data.issues;
    if (!isPlainRecord(conn) || !Array.isArray(conn.nodes)) {
      throw this.#error("issues", "unavailable", "Linear issues returned unexpected shape");
    }

    const issues: LinearIssueSummary[] = [];
    for (const node of conn.nodes) {
      if (issues.length >= limit) break;
      const projected = projectIssue(node, LINEAR_LIST_DESCRIPTION_MAX_CHARS);
      if (!projected) continue;
      if (this.#allowedTeamSet) {
        const returnedPrefix = projected.identifier.split("-")[0] ?? "";
        if (!this.#allowedTeamSet.has(projected.teamKey) || !this.#allowedTeamSet.has(returnedPrefix)) {
          continue;
        }
      }
      issues.push(projected);
    }

    const { endCursor, hasNextPage } = parsePageInfo(conn.pageInfo);
    return { issues, endCursor, hasNextPage };
  }

  /**
   * Lists visible Linear teams with cursor pagination.
   * Enforces `LINEAR_ALLOWED_TEAMS` both in `$filter` and on returned nodes.
   */
  async listTeams(limit: number, after?: string, signal?: AbortSignal): Promise<LinearTeamsResult> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > LINEAR_TEAMS_MAX_RESULTS) {
      throw this.#error("teams", "invalid_request", "invalid limit");
    }
    if (
      after !== undefined &&
      (after.trim().length === 0 || after.length > LINEAR_CURSOR_MAX_CHARS || after.includes("\0"))
    ) {
      throw this.#error("teams", "invalid_request", "invalid pagination cursor");
    }

    const variables: Record<string, unknown> = {
      first: limit,
      ...(after ? { after } : {}),
      ...(this.allowedTeams ? { filter: { key: { in: [...this.allowedTeams] } } } : {}),
    };

    const data = await this.#graphql("teams", LIST_TEAMS_QUERY, variables, signal);
    const conn = data.teams;
    if (!isPlainRecord(conn) || !Array.isArray(conn.nodes)) {
      throw this.#error("teams", "unavailable", "Linear teams returned unexpected shape");
    }

    const teams: LinearTeamSummary[] = [];
    for (const node of conn.nodes) {
      if (teams.length >= limit) break;
      const projected = projectTeam(node);
      if (!projected) continue;
      if (this.#allowedTeamSet && !this.#allowedTeamSet.has(projected.key)) {
        continue;
      }
      teams.push(projected);
    }

    const { endCursor, hasNextPage } = parsePageInfo(conn.pageInfo);
    return { teams, endCursor, hasNextPage };
  }
}

/**
 * The sole reader of Linear environment variables (`LINEAR_API_KEY`, optional `LINEAR_API_URL`,
 * optional `LINEAR_ALLOWED_TEAMS`). Returns `null` when none are set; throws `LinearConfigError`
 * naming only variable names and structural problems when partially or invalidly configured.
 */
export function linearConnectorFromEnv(
  env: Record<string, string | undefined>,
  config: LinearFromEnvConfig = {},
): LinearConnectorProvider | null {
  const rawKey = env.LINEAR_API_KEY;
  const rawUrl = env.LINEAR_API_URL;
  const rawAllowed = env.LINEAR_ALLOWED_TEAMS;

  const hasKey = rawKey !== undefined && rawKey.trim().length > 0;
  const hasUrl = rawUrl !== undefined && rawUrl.trim().length > 0;
  const hasAllowed = rawAllowed !== undefined;

  if (!hasKey && !hasUrl && !hasAllowed) {
    return null;
  }

  const problems: string[] = [];
  const nodeEnv = config.nodeEnv ?? env.NODE_ENV ?? "development";
  const requireHttps = nodeEnv === "production";

  if (!hasKey) {
    problems.push("LINEAR_API_KEY is required when Linear is configured");
  } else if (hasControlChar(rawKey.trim())) {
    problems.push("LINEAR_API_KEY must not contain control characters or line breaks");
  }

  let apiUrl = LINEAR_DEFAULT_API_URL;
  if (hasUrl) {
    try {
      apiUrl = normalizeApiUrl(rawUrl.trim(), requireHttps);
    } catch (err) {
      if (err instanceof LinearConfigError) problems.push(...err.problems);
      else throw err;
    }
  }

  let allowedTeams: string[] | null = null;
  if (hasAllowed) {
    try {
      allowedTeams = parseAllowedTeams(rawAllowed);
    } catch (err) {
      if (err instanceof LinearConfigError) problems.push(...err.problems);
      else throw err;
    }
  }

  if (problems.length > 0) {
    throw new LinearConfigError(problems);
  }

  return new LinearConnectorProvider({
    apiKey: (rawKey ?? "").trim(),
    apiUrl,
    allowedTeams,
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
    ...(config.maxResponseBytes !== undefined ? { maxResponseBytes: config.maxResponseBytes } : {}),
    ...(config.fetch !== undefined ? { fetch: config.fetch } : {}),
  });
}
