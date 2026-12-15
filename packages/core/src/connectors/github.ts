// Read-only GitHub REST API connector (`connector:github`).
// Modelled on `linear.ts`: `githubConnectorFromEnv` is the sole reader of `GITHUB_TOKEN`,
// optional `GITHUB_API_URL`, and optional `GITHUB_ALLOWED_REPOS`. Credentials stay private inside
// `GitHubConnectorProvider`, never enter hub Config or responses, and are scrubbed (raw token,
// URL-encoded token, and GitHub/Bearer token shapes) from every error message.
//
// Strictly read-only: only HTTP GET requests against explicit, validated REST paths
// (`/repos/{owner}/{repo}/pulls`, `/pulls/{number}`, `/issues`, `/actions/runs`). Every outbound
// request enforces `redirect: "error"`, streaming response byte caps, and composed
// `AbortSignal` / timeout propagation.

import { ConnectorError, type ConnectorErrorKind, type ConnectorProvider } from "./types.js";

/** The environment variables `githubConnectorFromEnv` reads, and the only ones. */
export const GITHUB_ENV_VARS = ["GITHUB_TOKEN", "GITHUB_API_URL", "GITHUB_ALLOWED_REPOS"] as const;

export const GITHUB_DEFAULT_API_URL = "https://api.github.com";

/** Exact `owner/repo` repository identifier (disallowing `.` / `..` path traversal). */
export const GITHUB_REPO_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?\/[A-Za-z0-9._-]{1,100}$/;
/** Allowlist entry: either exact `owner/repo` or org wildcard `owner/*`. */
export const GITHUB_ALLOWLIST_ENTRY_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?\/(?:\*|[A-Za-z0-9._-]{1,100})$/;
export const GITHUB_BRANCH_PATTERN = /^[A-Za-z0-9._/-]{1,128}$/;
export const GITHUB_LABELS_MAX_CHARS = 256;

export const GITHUB_PULL_STATES = ["open", "closed", "all"] as const;
export type GitHubPullState = (typeof GITHUB_PULL_STATES)[number];
export const GITHUB_RUN_STATUSES = [
  "completed",
  "action_required",
  "cancelled",
  "failure",
  "neutral",
  "skipped",
  "stale",
  "success",
  "timed_out",
  "in_progress",
  "queued",
  "requested",
  "waiting",
  "pending",
] as const;
export type GitHubRunStatus = (typeof GITHUB_RUN_STATUSES)[number];

export const GITHUB_PULLS_MAX_RESULTS = 25;
export const GITHUB_ISSUES_MAX_RESULTS = 25;
export const GITHUB_RUNS_MAX_RESULTS = 25;
export const GITHUB_MAX_PAGE = 100;

export const GITHUB_DEFAULT_TIMEOUT_MS = 15_000;
export const GITHUB_DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024; // 1 MiB

export const GITHUB_TITLE_MAX_CHARS = 256;
export const GITHUB_BODY_MAX_CHARS = 4000;
export const GITHUB_LIST_BODY_MAX_CHARS = 500;
export const GITHUB_MAX_LABELS = 20;
export const GITHUB_LABEL_MAX_CHARS = 64;

const GITHUB_TOKEN_SHAPE = /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{12,}\b|\bgithub_pat_[A-Za-z0-9_]{16,}\b/g;
const BEARER_HEADER_SHAPE = /\b(?:Bearer|token)\s+[A-Za-z0-9._+/=-]{8,}/gi;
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

export function isSafeGitHubRepo(repo: string): boolean {
  if (!GITHUB_REPO_PATTERN.test(repo)) return false;
  const [owner, name] = repo.split("/");
  if (!owner || !name) return false;
  if (owner === "." || owner === ".." || name === "." || name === "..") return false;
  if (owner.includes("..") || name.includes("..")) return false;
  return true;
}

export function isSafeGitHubAllowlistEntry(entry: string): boolean {
  if (!GITHUB_ALLOWLIST_ENTRY_PATTERN.test(entry)) return false;
  const [owner, name] = entry.split("/");
  if (!owner || !name) return false;
  if (owner === "." || owner === ".." || owner.includes("..")) return false;
  if (name === "*") return true;
  if (name === "." || name === ".." || name.includes("..")) return false;
  return true;
}

export interface GitHubPullSummary {
  repo: string;
  number: number;
  title: string;
  state: string;
  draft: boolean;
  merged: boolean;
  author: string | null;
  headRef: string | null;
  baseRef: string | null;
  labels: string[];
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
  createdAt: string | null;
  updatedAt: string | null;
  mergedAt: string | null;
  htmlUrl: string | null;
  body: string | null;
}

export interface GitHubIssueSummary {
  repo: string;
  number: number;
  title: string;
  state: string;
  author: string | null;
  assignees: string[];
  labels: string[];
  comments: number;
  createdAt: string | null;
  updatedAt: string | null;
  htmlUrl: string | null;
  body: string | null;
}

export interface GitHubRunSummary {
  repo: string;
  id: number;
  runNumber: number;
  name: string;
  event: string | null;
  status: string | null;
  conclusion: string | null;
  headBranch: string | null;
  headSha: string | null;
  actor: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  htmlUrl: string | null;
}

export interface GitHubPullsQuery {
  repo: string;
  state?: GitHubPullState;
  limit: number;
  page?: number;
}

export interface GitHubIssuesQuery {
  repo: string;
  state?: GitHubPullState;
  labels?: string;
  limit: number;
  page?: number;
}

export interface GitHubRunsQuery {
  repo: string;
  branch?: string;
  status?: GitHubRunStatus;
  limit: number;
  page?: number;
}

export interface GitHubPullsResult {
  pulls: GitHubPullSummary[];
  page: number;
  hasNextPage: boolean;
}

export interface GitHubIssuesResult {
  issues: GitHubIssueSummary[];
  page: number;
  hasNextPage: boolean;
}

export interface GitHubRunsResult {
  runs: GitHubRunSummary[];
  page: number;
  hasNextPage: boolean;
}

export interface GitHubConnectorOptions {
  token: string;
  /** Optional GitHub REST API base URL. Default `https://api.github.com`. */
  apiUrl?: string;
  /** Optional allowlist of `owner/repo` or `owner/*` entries (case-insensitive). */
  allowedRepos?: readonly string[] | null;
  timeoutMs?: number;
  maxResponseBytes?: number;
  fetch?: typeof fetch;
}

export interface GitHubFromEnvConfig {
  nodeEnv?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  fetch?: typeof fetch;
}

/** Thrown by `githubConnectorFromEnv`; names variables and structural problems, never secret values. */
export class GitHubConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`GitHub configuration: ${problems.join("; ")}`);
    this.name = "GitHubConfigError";
  }
}

type Json = Record<string, unknown>;

function isPlainRecord(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function capText(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars === 1) return "…";
  let end = maxChars - 1;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

function optionalString(v: unknown, maxChars: number): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  return trimmed.length === 0 ? null : capText(trimmed, maxChars);
}

function optionalSafeUrl(v: unknown): string | null {
  if (typeof v !== "string") return null;
  try {
    const u = new URL(v);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (u.username || u.password) return null;
    return capText(u.toString(), 512);
  } catch {
    return null;
  }
}

function optionalNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function extractLabels(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    if (out.length >= GITHUB_MAX_LABELS) break;
    const raw = isPlainRecord(item) ? item.name : typeof item === "string" ? item : null;
    if (typeof raw === "string" && raw.trim().length > 0) {
      out.push(capText(raw.trim(), GITHUB_LABEL_MAX_CHARS));
    }
  }
  return out;
}

function extractLogin(v: unknown): string | null {
  if (!isPlainRecord(v)) return null;
  return optionalString(v.login, 128);
}

function parseRetryAfterMs(headers: Headers): number | null {
  const retryAfter = headers.get("retry-after");
  if (retryAfter) {
    const trimmed = retryAfter.trim();
    if (/^\d+$/.test(trimmed)) {
      return Math.min(MAX_RETRY_AFTER_MS, Number(trimmed) * 1000);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) {
      return Math.max(0, Math.min(MAX_RETRY_AFTER_MS, parsed - Date.now()));
    }
  }
  const reset = headers.get("x-ratelimit-reset");
  if (reset && /^\d+$/.test(reset.trim())) {
    const ms = Number(reset.trim()) * 1000 - Date.now();
    return Math.max(1000, Math.min(MAX_RETRY_AFTER_MS, ms));
  }
  return null;
}

function linkHasNextPage(linkHeader: string | null): boolean {
  if (!linkHeader) return false;
  return /;\s*rel="next"/.test(linkHeader);
}

async function readBodyCapped(
  res: Response,
  maxBytes: number,
  onTooLarge: () => ConnectorError,
): Promise<Uint8Array> {
  const declared = res.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared.trim()) > maxBytes) {
    void res.body?.cancel().catch(() => {});
    throw onTooLarge();
  }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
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

function mapPull(repo: string, raw: unknown, bodyLimit: number): GitHubPullSummary | null {
  if (!isPlainRecord(raw)) return null;
  const num = optionalNumber(raw.number);
  const title = optionalString(raw.title, GITHUB_TITLE_MAX_CHARS);
  const state = optionalString(raw.state, 32);
  if (num === null || !Number.isSafeInteger(num) || num < 1 || !title || !state) return null;
  const head = isPlainRecord(raw.head) ? optionalString(raw.head.ref, 128) : null;
  const base = isPlainRecord(raw.base) ? optionalString(raw.base.ref, 128) : null;
  const mergedAt = optionalString(raw.merged_at, 64);
  return {
    repo,
    number: num,
    title,
    state,
    draft: raw.draft === true,
    merged: raw.merged === true || mergedAt !== null,
    author: extractLogin(raw.user),
    headRef: head,
    baseRef: base,
    labels: extractLabels(raw.labels),
    additions: optionalNumber(raw.additions),
    deletions: optionalNumber(raw.deletions),
    changedFiles: optionalNumber(raw.changed_files),
    createdAt: optionalString(raw.created_at, 64),
    updatedAt: optionalString(raw.updated_at, 64),
    mergedAt,
    htmlUrl: optionalSafeUrl(raw.html_url),
    body: optionalString(raw.body, bodyLimit),
  };
}

function mapIssue(repo: string, raw: unknown, bodyLimit: number): GitHubIssueSummary | null {
  if (!isPlainRecord(raw)) return null;
  // GitHub's /issues endpoint includes PRs with a `pull_request` object; skip them so
  // `github.issues` returns issues only.
  if (Object.hasOwn(raw, "pull_request") && raw.pull_request !== null && raw.pull_request !== undefined) {
    return null;
  }
  const num = optionalNumber(raw.number);
  const title = optionalString(raw.title, GITHUB_TITLE_MAX_CHARS);
  const state = optionalString(raw.state, 32);
  if (num === null || !Number.isSafeInteger(num) || num < 1 || !title || !state) return null;
  const assignees: string[] = [];
  if (Array.isArray(raw.assignees)) {
    for (const a of raw.assignees) {
      if (assignees.length >= 10) break;
      const login = extractLogin(a);
      if (login) assignees.push(login);
    }
  }
  return {
    repo,
    number: num,
    title,
    state,
    author: extractLogin(raw.user),
    assignees,
    labels: extractLabels(raw.labels),
    comments: optionalNumber(raw.comments) ?? 0,
    createdAt: optionalString(raw.created_at, 64),
    updatedAt: optionalString(raw.updated_at, 64),
    htmlUrl: optionalSafeUrl(raw.html_url),
    body: optionalString(raw.body, bodyLimit),
  };
}

function mapRun(repo: string, raw: unknown): GitHubRunSummary | null {
  if (!isPlainRecord(raw)) return null;
  const id = optionalNumber(raw.id);
  const runNumber = optionalNumber(raw.run_number);
  const name =
    optionalString(raw.name, GITHUB_TITLE_MAX_CHARS) ??
    optionalString(raw.display_title, GITHUB_TITLE_MAX_CHARS);
  if (id === null || runNumber === null || !name) return null;
  const rawSha = optionalString(raw.head_sha, 64);
  return {
    repo,
    id,
    runNumber,
    name,
    event: optionalString(raw.event, 64),
    status: optionalString(raw.status, 64),
    conclusion: optionalString(raw.conclusion, 64),
    headBranch: optionalString(raw.head_branch, 128),
    headSha: rawSha ? rawSha.slice(0, 12) : null,
    actor: extractLogin(raw.actor),
    createdAt: optionalString(raw.created_at, 64),
    updatedAt: optionalString(raw.updated_at, 64),
    htmlUrl: optionalSafeUrl(raw.html_url),
  };
}

export class GitHubConnectorProvider implements ConnectorProvider {
  readonly system = "github" as const;

  readonly #token: string;
  readonly #encodedToken: string;
  readonly #apiBaseUrl: string;
  readonly #allowedExact: ReadonlySet<string> | null;
  readonly #allowedOrgs: ReadonlySet<string> | null;
  readonly #timeoutMs: number;
  readonly #maxResponseBytes: number;
  readonly #fetch: typeof fetch;

  constructor(opts: GitHubConnectorOptions) {
    const token = opts.token.trim();
    if (token.length === 0 || hasControlChar(token)) {
      throw new Error("GITHUB_TOKEN must be a non-empty string without control characters");
    }
    const rawUrl = (opts.apiUrl ?? GITHUB_DEFAULT_API_URL).trim();
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error("GITHUB_API_URL must be a valid http(s) URL");
    }
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) {
      throw new Error("GITHUB_API_URL must be an http(s) URL without embedded credentials");
    }
    if (parsed.search || parsed.hash) {
      throw new Error("GITHUB_API_URL must not contain a query string or fragment");
    }
    this.#token = token;
    this.#encodedToken = encodeURIComponent(token);
    this.#apiBaseUrl = parsed.toString().replace(/\/+$/, "");

    if (opts.allowedRepos && opts.allowedRepos.length > 0) {
      const exact = new Set<string>();
      const orgs = new Set<string>();
      for (const rawEntry of opts.allowedRepos) {
        const entry = rawEntry.trim();
        if (!isSafeGitHubAllowlistEntry(entry)) {
          throw new Error(`invalid GITHUB_ALLOWED_REPOS entry: ${entry}`);
        }
        const lower = entry.toLowerCase();
        if (lower.endsWith("/*")) {
          orgs.add(lower.slice(0, -2));
        } else {
          exact.add(lower);
        }
      }
      this.#allowedExact = exact;
      this.#allowedOrgs = orgs;
    } else {
      this.#allowedExact = null;
      this.#allowedOrgs = null;
    }

    this.#timeoutMs = opts.timeoutMs ?? GITHUB_DEFAULT_TIMEOUT_MS;
    this.#maxResponseBytes = opts.maxResponseBytes ?? GITHUB_DEFAULT_MAX_RESPONSE_BYTES;
    this.#fetch = opts.fetch ?? globalThis.fetch;
  }

  redact(text: string): string {
    let out = text;
    if (this.#token.length > 0) out = out.replaceAll(this.#token, "[REDACTED]");
    if (this.#encodedToken.length > 0 && this.#encodedToken !== this.#token) {
      out = out.replaceAll(this.#encodedToken, "[REDACTED]");
    }
    out = out.replace(GITHUB_TOKEN_SHAPE, "[REDACTED]");
    out = out.replace(BEARER_HEADER_SHAPE, "Bearer [REDACTED]");
    return out;
  }

  isRepoAllowed(repo: string): boolean {
    if (!isSafeGitHubRepo(repo)) return false;
    if (this.#allowedExact === null && this.#allowedOrgs === null) return true;
    const lower = repo.toLowerCase();
    if (this.#allowedExact?.has(lower)) return true;
    const slash = lower.indexOf("/");
    const org = slash > 0 ? lower.slice(0, slash) : "";
    return this.#allowedOrgs?.has(org) === true;
  }

  #assertRepoAllowed(operation: string, repo: string): [string, string] {
    if (!isSafeGitHubRepo(repo)) {
      throw new ConnectorError({
        system: this.system,
        operation,
        kind: "invalid_request",
        message: "invalid GitHub repository identifier",
      });
    }
    if (!this.isRepoAllowed(repo)) {
      throw new ConnectorError({
        system: this.system,
        operation,
        kind: "not_found",
        message: "repository is not in GITHUB_ALLOWED_REPOS",
      });
    }
    const [owner, name] = repo.split("/") as [string, string];
    return [owner, name];
  }

  async #getJson(
    operation: string,
    pathAndQuery: string,
    signal?: AbortSignal,
  ): Promise<{ json: unknown; headers: Headers }> {
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason);
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(new Error("timeout")), this.#timeoutMs);
    timer.unref?.();

    const url = `${this.#apiBaseUrl}${pathAndQuery}`;
    let res: Response;
    try {
      res = await this.#fetch(url, {
        method: "GET",
        redirect: "error",
        signal: controller.signal,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${this.#token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "artifact-hub",
        },
      });
    } catch (err) {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) {
        throw new ConnectorError({
          system: this.system,
          operation,
          kind: "aborted",
          message: "GitHub request aborted",
        });
      }
      const raw = err instanceof Error ? err.message : String(err);
      throw new ConnectorError({
        system: this.system,
        operation,
        kind: "unavailable",
        message: this.redact(`GitHub request failed: ${capText(raw, MAX_ERROR_DETAIL_CHARS)}`),
      });
    }

    try {
      if (!res.ok) {
        let detail = "";
        try {
          const errBytes = await readBodyCapped(
            res,
            MAX_ERROR_BODY_BYTES,
            () =>
              new ConnectorError({
                system: this.system,
                operation,
                kind: "unavailable",
                status: res.status,
                message: `GitHub returned HTTP ${res.status}`,
              }),
          );
          const text = new TextDecoder("utf-8").decode(errBytes);
          try {
            const parsed = JSON.parse(text) as unknown;
            if (isPlainRecord(parsed) && typeof parsed.message === "string") {
              detail = capText(parsed.message, MAX_ERROR_DETAIL_CHARS);
            }
          } catch {
            detail = capText(text.trim(), MAX_ERROR_DETAIL_CHARS);
          }
        } catch {
          // ignore secondary error body read issues
        }

        const retryAfterMs = parseRetryAfterMs(res.headers);
        let kind: ConnectorErrorKind;
        if (res.status === 401) {
          kind = "auth";
        } else if (res.status === 404) {
          kind = "not_found";
        } else if (
          res.status === 429 ||
          (res.status === 403 &&
            (res.headers.get("x-ratelimit-remaining") === "0" || /rate limit/i.test(detail)))
        ) {
          kind = "rate_limited";
        } else if (res.status === 403) {
          kind = "auth";
        } else if (res.status === 422 || res.status === 400) {
          kind = "invalid_request";
        } else {
          kind = "unavailable";
        }

        throw new ConnectorError({
          system: this.system,
          operation,
          kind,
          status: res.status,
          retryAfterMs,
          message: this.redact(
            detail ? `GitHub HTTP ${res.status}: ${detail}` : `GitHub returned HTTP ${res.status}`,
          ),
        });
      }

      const bytes = await readBodyCapped(
        res,
        this.#maxResponseBytes,
        () =>
          new ConnectorError({
            system: this.system,
            operation,
            kind: "too_large",
            status: res.status,
            message: "GitHub response exceeded maximum size",
          }),
      );
      let json: unknown;
      try {
        json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      } catch {
        throw new ConnectorError({
          system: this.system,
          operation,
          kind: "unavailable",
          status: res.status,
          message: "GitHub returned invalid JSON",
        });
      }
      return { json, headers: res.headers };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async getPull(repo: string, number: number, signal?: AbortSignal): Promise<GitHubPullSummary> {
    const [owner, name] = this.#assertRepoAllowed("pull", repo);
    if (!Number.isSafeInteger(number) || number < 1) {
      throw new ConnectorError({
        system: this.system,
        operation: "pull",
        kind: "invalid_request",
        message: "pull request number must be a positive integer",
      });
    }
    const { json } = await this.#getJson(
      "pull",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls/${number}`,
      signal,
    );
    const pull = mapPull(repo, json, GITHUB_BODY_MAX_CHARS);
    if (!pull) {
      throw new ConnectorError({
        system: this.system,
        operation: "pull",
        kind: "unavailable",
        message: "GitHub returned an unexpected pull request payload",
      });
    }
    return pull;
  }

  async listPulls(query: GitHubPullsQuery, signal?: AbortSignal): Promise<GitHubPullsResult> {
    const [owner, name] = this.#assertRepoAllowed("pulls", query.repo);
    const page = query.page ?? 1;
    const params = new URLSearchParams({
      state: query.state ?? "open",
      per_page: String(query.limit),
      page: String(page),
      sort: "updated",
      direction: "desc",
    });
    const { json, headers } = await this.#getJson(
      "pulls",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls?${params.toString()}`,
      signal,
    );
    if (!Array.isArray(json)) {
      throw new ConnectorError({
        system: this.system,
        operation: "pulls",
        kind: "unavailable",
        message: "GitHub returned an unexpected pull request list",
      });
    }
    const pulls: GitHubPullSummary[] = [];
    for (const row of json) {
      if (pulls.length >= query.limit) break;
      const mapped = mapPull(query.repo, row, GITHUB_LIST_BODY_MAX_CHARS);
      if (mapped) pulls.push(mapped);
    }
    return { pulls, page, hasNextPage: linkHasNextPage(headers.get("link")) };
  }

  async listIssues(query: GitHubIssuesQuery, signal?: AbortSignal): Promise<GitHubIssuesResult> {
    const [owner, name] = this.#assertRepoAllowed("issues", query.repo);
    const page = query.page ?? 1;
    const params = new URLSearchParams({
      state: query.state ?? "open",
      per_page: String(query.limit),
      page: String(page),
      sort: "updated",
      direction: "desc",
    });
    if (query.labels) params.set("labels", query.labels);
    const { json, headers } = await this.#getJson(
      "issues",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/issues?${params.toString()}`,
      signal,
    );
    if (!Array.isArray(json)) {
      throw new ConnectorError({
        system: this.system,
        operation: "issues",
        kind: "unavailable",
        message: "GitHub returned an unexpected issue list",
      });
    }
    const issues: GitHubIssueSummary[] = [];
    for (const row of json) {
      if (issues.length >= query.limit) break;
      const mapped = mapIssue(query.repo, row, GITHUB_LIST_BODY_MAX_CHARS);
      if (mapped) issues.push(mapped);
    }
    return { issues, page, hasNextPage: linkHasNextPage(headers.get("link")) };
  }

  async listRuns(query: GitHubRunsQuery, signal?: AbortSignal): Promise<GitHubRunsResult> {
    const [owner, name] = this.#assertRepoAllowed("runs", query.repo);
    const page = query.page ?? 1;
    const params = new URLSearchParams({
      per_page: String(query.limit),
      page: String(page),
    });
    if (query.branch) params.set("branch", query.branch);
    if (query.status) params.set("status", query.status);
    const { json, headers } = await this.#getJson(
      "runs",
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/actions/runs?${params.toString()}`,
      signal,
    );
    const rawRuns = isPlainRecord(json) ? json.workflow_runs : null;
    if (!Array.isArray(rawRuns)) {
      throw new ConnectorError({
        system: this.system,
        operation: "runs",
        kind: "unavailable",
        message: "GitHub returned an unexpected workflow runs payload",
      });
    }
    const runs: GitHubRunSummary[] = [];
    for (const row of rawRuns) {
      if (runs.length >= query.limit) break;
      const mapped = mapRun(query.repo, row);
      if (mapped) runs.push(mapped);
    }
    return { runs, page, hasNextPage: linkHasNextPage(headers.get("link")) };
  }
}

/**
 * Sole reader of `GITHUB_TOKEN`, optional `GITHUB_API_URL`, and optional `GITHUB_ALLOWED_REPOS`.
 * Returns null when `GITHUB_TOKEN` is unset/blank; throws `GitHubConfigError` on invalid config.
 */
export function githubConnectorFromEnv(
  env: Record<string, string | undefined>,
  cfg: GitHubFromEnvConfig = {},
): GitHubConnectorProvider | null {
  const rawToken = env.GITHUB_TOKEN;
  const rawUrl = env.GITHUB_API_URL;
  const rawAllowed = env.GITHUB_ALLOWED_REPOS;
  const problems: string[] = [];
  const isProd = (cfg.nodeEnv ?? env.NODE_ENV) === "production";

  const token = rawToken?.trim() ?? "";
  if (token.length === 0) {
    if (rawUrl?.trim()) problems.push("GITHUB_API_URL is set without GITHUB_TOKEN");
    if (rawAllowed !== undefined && rawAllowed.trim() !== "") {
      problems.push("GITHUB_ALLOWED_REPOS is set without GITHUB_TOKEN");
    }
    if (problems.length > 0) throw new GitHubConfigError(problems);
    return null;
  }

  if (hasControlChar(token)) {
    problems.push("GITHUB_TOKEN must not contain control characters or line breaks");
  }

  let apiUrl: string | undefined;
  if (rawUrl !== undefined && rawUrl.trim() !== "") {
    const trimmed = rawUrl.trim();
    try {
      const u = new URL(trimmed);
      if (u.protocol !== "https:" && u.protocol !== "http:") {
        problems.push("GITHUB_API_URL must be an http(s) URL");
      } else if (isProd && u.protocol !== "https:") {
        problems.push("GITHUB_API_URL must use https in production");
      } else if (u.username || u.password) {
        problems.push("GITHUB_API_URL must not contain embedded credentials");
      } else if (u.search || u.hash) {
        problems.push("GITHUB_API_URL must not contain a query string or fragment");
      } else {
        apiUrl = trimmed;
      }
    } catch {
      problems.push("GITHUB_API_URL must be a valid http(s) URL");
    }
  }

  let allowedRepos: string[] | null = null;
  if (rawAllowed !== undefined) {
    const parts = rawAllowed.split(",");
    if (rawAllowed.trim() === "" || parts.length === 0) {
      problems.push("GITHUB_ALLOWED_REPOS must be a comma-separated list of owner/repo or owner/* entries");
    } else {
      const parsed: string[] = [];
      for (const part of parts) {
        const entry = part.trim();
        if (!entry || !isSafeGitHubAllowlistEntry(entry)) {
          problems.push(
            "GITHUB_ALLOWED_REPOS must be a comma-separated list of owner/repo or owner/* entries",
          );
          break;
        }
        parsed.push(entry);
      }
      if (parsed.length > 0) allowedRepos = parsed;
    }
  }

  if (problems.length > 0) throw new GitHubConfigError(problems);

  return new GitHubConnectorProvider({
    token,
    ...(apiUrl !== undefined ? { apiUrl } : {}),
    ...(allowedRepos !== null ? { allowedRepos } : {}),
    ...(cfg.timeoutMs !== undefined ? { timeoutMs: cfg.timeoutMs } : {}),
    ...(cfg.maxResponseBytes !== undefined ? { maxResponseBytes: cfg.maxResponseBytes } : {}),
    ...(cfg.fetch !== undefined ? { fetch: cfg.fetch } : {}),
  });
}
