// Bridge capability modules for external read-only connectors (Milestone 8,
//). Every method is a strictly read-only `BridgeExternalMethod`
// (`writes: false, external: true`) executed transaction-free by `runExternalBridgeMethod`:
// - Zero caller identity reaches the provider (D30 symmetry).
// - Zero credentials leave the provider; `ConnectorError` messages are already redacted.
// - Audit details carry only `{ system, operation, resultCount }` (dispatcher adds `method` and
//   `renderId`) — never issue identifiers, titles, descriptions, queries, or credentials.

import {
  ConnectorError,
  type ConnectorRegistry,
  GITHUB_BRANCH_PATTERN,
  GITHUB_ISSUES_MAX_RESULTS,
  GITHUB_LABELS_MAX_CHARS,
  GITHUB_MAX_PAGE,
  GITHUB_PULL_STATES,
  GITHUB_PULLS_MAX_RESULTS,
  GITHUB_RUN_STATUSES,
  GITHUB_RUNS_MAX_RESULTS,
  GitHubConnectorProvider,
  type GitHubIssueSummary,
  type GitHubPullState,
  type GitHubPullSummary,
  type GitHubRunStatus,
  type GitHubRunSummary,
  isSafeGitHubRepo,
  LINEAR_CURSOR_MAX_CHARS,
  LINEAR_ISSUE_IDENTIFIER_PATTERN,
  LINEAR_ISSUES_MAX_RESULTS,
  LINEAR_QUERY_MAX_CHARS,
  LINEAR_STATE_MAX_CHARS,
  LINEAR_TEAM_KEY_PATTERN,
  LINEAR_TEAMS_MAX_RESULTS,
  LinearConnectorProvider,
  type LinearIssueSummary,
  type LinearTeamSummary,
} from "../connectors/index.js";
import { BridgeDeadlineError, BridgeError, type BridgeExternalMethod, type BridgeModule } from "./bridge.js";

export const LINEAR_ISSUES_DEFAULT_LIMIT = 10;
export const LINEAR_TEAMS_DEFAULT_LIMIT = 25;
export const GITHUB_PULLS_DEFAULT_LIMIT = 10;
export const GITHUB_ISSUES_DEFAULT_LIMIT = 10;
export const GITHUB_RUNS_DEFAULT_LIMIT = 10;

const DEFAULT_RETRY_AFTER_MS = 1000;
const MAX_RETRY_AFTER_MS = 3_600_000;

const invalid = () => new BridgeError("invalid_params");
const utf8 = (s: string) => Buffer.byteLength(s, "utf8");

/** `params` has no own enumerable keys outside `allowed`, and has every own key in `required`. */
function members(
  params: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
): void {
  for (const k of Object.keys(params)) if (!allowed.includes(k)) throw invalid();
  for (const k of required) if (!Object.hasOwn(params, k)) throw invalid();
}

function wholeOf(v: unknown, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) throw invalid();
  return v;
}

function clampRetryAfterMs(ms: number | null): number {
  if (ms === null || !Number.isFinite(ms)) return DEFAULT_RETRY_AFTER_MS;
  return Math.max(0, Math.min(MAX_RETRY_AFTER_MS, Math.round(ms)));
}

function mapConnectorError(err: unknown): never {
  if (err instanceof ConnectorError) {
    switch (err.kind) {
      case "invalid_request":
        throw new BridgeError("invalid_params");
      case "too_large":
        throw new BridgeError("too_large");
      case "rate_limited":
        throw new BridgeError("rate_limited", clampRetryAfterMs(err.retryAfterMs));
      case "aborted":
        throw new BridgeDeadlineError(err);
      case "auth":
      case "not_found":
      case "unavailable":
        throw err;
    }
  }
  throw err;
}

function connectorRead(operation: "issue" | "issues" | "teams", resultCount: number) {
  return {
    action: "bridge.connector_read" as const,
    detail: { system: "linear", operation, resultCount },
  };
}

interface LinearIssueParams {
  identifier: string;
}

interface LinearIssuesParams {
  query: string | undefined;
  team: string | undefined;
  state: string | undefined;
  limit: number;
  after: string | undefined;
}

interface LinearTeamsParams {
  limit: number;
  after: string | undefined;
}

function parseOptionalCursor(params: Record<string, unknown>): string | undefined {
  if (!Object.hasOwn(params, "after")) return undefined;
  const raw = params.after;
  if (
    typeof raw !== "string" ||
    raw.trim().length === 0 ||
    raw.length > LINEAR_CURSOR_MAX_CHARS ||
    raw.includes("\0")
  ) {
    throw invalid();
  }
  return raw;
}

/**
 * Builds the `connector:linear` read-only bridge module backed by `provider`:
 * - `linear.issue`: single issue lookup (`{ issue: LinearIssueSummary | null }`)
 * - `linear.issues`: bounded list / search (`{ issues: LinearIssueSummary[], end_cursor: string | null, has_next_page: boolean }`)
 * - `linear.teams`: paginated team listing (`{ teams: LinearTeamSummary[], end_cursor: string | null, has_next_page: boolean }`)
 */
export function linearBridgeModule(provider: LinearConnectorProvider): BridgeModule {
  const issueMethod: BridgeExternalMethod<LinearIssueParams> = {
    name: "linear.issue",
    writes: false,
    external: true,
    parse(params) {
      members(params, ["identifier"], ["identifier"]);
      if (typeof params.identifier !== "string" || !LINEAR_ISSUE_IDENTIFIER_PATTERN.test(params.identifier)) {
        throw invalid();
      }
      return { identifier: params.identifier };
    },
    async runExternal(scope, { identifier }, signal) {
      try {
        const issue = await provider.getIssue(identifier, signal);
        const result = { issue };
        if (utf8(JSON.stringify({ ok: true, result })) > scope.limits.maxAnswerBytes) {
          throw new BridgeError("too_large");
        }
        return { result, audit: connectorRead("issue", 1) };
      } catch (err) {
        if (err instanceof ConnectorError && err.kind === "not_found") {
          const result = { issue: null };
          if (utf8(JSON.stringify({ ok: true, result })) > scope.limits.maxAnswerBytes) {
            throw new BridgeError("too_large");
          }
          return { result, audit: connectorRead("issue", 0) };
        }
        throw mapConnectorError(err);
      }
    },
  };

  const issuesMethod: BridgeExternalMethod<LinearIssuesParams> = {
    name: "linear.issues",
    writes: false,
    external: true,
    parse(params) {
      members(params, ["query", "team", "state", "limit", "after"], []);
      let query: string | undefined;
      if (Object.hasOwn(params, "query")) {
        if (typeof params.query !== "string") throw invalid();
        const trimmed = params.query.trim();
        if (trimmed.length === 0 || params.query.length > LINEAR_QUERY_MAX_CHARS || trimmed.includes("\0")) {
          throw invalid();
        }
        query = trimmed;
      }
      let team: string | undefined;
      if (Object.hasOwn(params, "team")) {
        if (typeof params.team !== "string" || !LINEAR_TEAM_KEY_PATTERN.test(params.team)) {
          throw invalid();
        }
        team = params.team;
      }
      let state: string | undefined;
      if (Object.hasOwn(params, "state")) {
        if (typeof params.state !== "string") throw invalid();
        const trimmed = params.state.trim();
        if (trimmed.length === 0 || params.state.length > LINEAR_STATE_MAX_CHARS || trimmed.includes("\0")) {
          throw invalid();
        }
        state = trimmed;
      }
      const limit = Object.hasOwn(params, "limit")
        ? wholeOf(params.limit, 1, LINEAR_ISSUES_MAX_RESULTS)
        : LINEAR_ISSUES_DEFAULT_LIMIT;
      const after = parseOptionalCursor(params);
      return { query, team, state, limit, after };
    },
    async runExternal(scope, { query, team, state, limit, after }, signal) {
      let res: Awaited<ReturnType<LinearConnectorProvider["listIssues"]>>;
      try {
        res = await provider.listIssues(
          {
            limit,
            ...(query !== undefined ? { query } : {}),
            ...(team !== undefined ? { team } : {}),
            ...(state !== undefined ? { state } : {}),
            ...(after !== undefined ? { after } : {}),
          },
          signal,
        );
      } catch (err) {
        throw mapConnectorError(err);
      }

      const head = utf8('{"ok":true,"result":{"issues":[');
      const tail = utf8(
        `],"end_cursor":${JSON.stringify(res.endCursor)},"has_next_page":${res.hasNextPage}}}`,
      );
      if (head + tail > scope.limits.maxAnswerBytes) {
        throw new BridgeError("too_large");
      }

      const issues: LinearIssueSummary[] = [];
      let size = head;
      for (const issue of res.issues) {
        const itemBytes = (issues.length > 0 ? 1 : 0) + utf8(JSON.stringify(issue));
        if (size + itemBytes + tail > scope.limits.maxAnswerBytes) {
          if (issues.length === 0) throw new BridgeError("too_large");
          break;
        }
        issues.push(issue);
        size += itemBytes;
      }

      return {
        result: { issues, end_cursor: res.endCursor, has_next_page: res.hasNextPage },
        audit: connectorRead("issues", issues.length),
      };
    },
  };

  const teamsMethod: BridgeExternalMethod<LinearTeamsParams> = {
    name: "linear.teams",
    writes: false,
    external: true,
    parse(params) {
      members(params, ["limit", "after"], []);
      const limit = Object.hasOwn(params, "limit")
        ? wholeOf(params.limit, 1, LINEAR_TEAMS_MAX_RESULTS)
        : LINEAR_TEAMS_DEFAULT_LIMIT;
      const after = parseOptionalCursor(params);
      return { limit, after };
    },
    async runExternal(scope, { limit, after }, signal) {
      let res: Awaited<ReturnType<LinearConnectorProvider["listTeams"]>>;
      try {
        res = await provider.listTeams(limit, after, signal);
      } catch (err) {
        throw mapConnectorError(err);
      }

      const head = utf8('{"ok":true,"result":{"teams":[');
      const tail = utf8(
        `],"end_cursor":${JSON.stringify(res.endCursor)},"has_next_page":${res.hasNextPage}}}`,
      );
      if (head + tail > scope.limits.maxAnswerBytes) {
        throw new BridgeError("too_large");
      }

      const teams: LinearTeamSummary[] = [];
      let size = head;
      for (const team of res.teams) {
        const itemBytes = (teams.length > 0 ? 1 : 0) + utf8(JSON.stringify(team));
        if (size + itemBytes + tail > scope.limits.maxAnswerBytes) {
          if (teams.length === 0) throw new BridgeError("too_large");
          break;
        }
        teams.push(team);
        size += itemBytes;
      }

      return {
        result: { teams, end_cursor: res.endCursor, has_next_page: res.hasNextPage },
        audit: connectorRead("teams", teams.length),
      };
    },
  };

  return {
    capability: "connector:linear",
    methods: [
      issueMethod as BridgeExternalMethod,
      issuesMethod as BridgeExternalMethod,
      teamsMethod as BridgeExternalMethod,
    ],
  };
}

function githubConnectorRead(operation: "pull" | "pulls" | "issues" | "runs", resultCount: number) {
  return {
    action: "bridge.connector_read" as const,
    detail: { system: "github", operation, resultCount },
  };
}

interface GitHubPullParams {
  repo: string;
  number: number;
}
interface GitHubPullsParams {
  repo: string;
  state: GitHubPullState;
  limit: number;
  page: number;
}
interface GitHubIssuesParams {
  repo: string;
  state: GitHubPullState;
  labels: string | undefined;
  limit: number;
  page: number;
}
interface GitHubRunsParams {
  repo: string;
  branch: string | undefined;
  status: GitHubRunStatus | undefined;
  limit: number;
  page: number;
}

function parseGitHubRepo(v: unknown): string {
  if (typeof v !== "string" || !isSafeGitHubRepo(v)) throw invalid();
  return v;
}

function parseGitHubState(params: Record<string, unknown>): GitHubPullState {
  if (!Object.hasOwn(params, "state")) return "open";
  const s = params.state;
  if (typeof s !== "string" || !(GITHUB_PULL_STATES as readonly string[]).includes(s)) throw invalid();
  return s as GitHubPullState;
}

function parseGitHubPage(params: Record<string, unknown>): number {
  return Object.hasOwn(params, "page") ? wholeOf(params.page, 1, GITHUB_MAX_PAGE) : 1;
}

/**
 * Builds the `connector:github` read-only bridge module backed by `provider`:
 * - `github.pull`: single pull request lookup (`{ pull: GitHubPullSummary | null }`)
 * - `github.pulls`: bounded list of pull requests (`{ pulls, page, has_next_page }`)
 * - `github.issues`: bounded list of issues excluding PRs (`{ issues, page, has_next_page }`)
 * - `github.runs`: bounded list of GitHub Actions workflow runs (`{ runs, page, has_next_page }`)
 */
export function githubBridgeModule(provider: GitHubConnectorProvider): BridgeModule {
  const pullMethod: BridgeExternalMethod<GitHubPullParams> = {
    name: "github.pull",
    writes: false,
    external: true,
    parse(params) {
      members(params, ["repo", "number"], ["repo", "number"]);
      return {
        repo: parseGitHubRepo(params.repo),
        number: wholeOf(params.number, 1, 10_000_000),
      };
    },
    async runExternal(scope, { repo, number }, signal) {
      try {
        const pull = await provider.getPull(repo, number, signal);
        const result = { pull };
        if (utf8(JSON.stringify({ ok: true, result })) > scope.limits.maxAnswerBytes) {
          throw new BridgeError("too_large");
        }
        return { result, audit: githubConnectorRead("pull", 1) };
      } catch (err) {
        if (err instanceof ConnectorError && err.kind === "not_found") {
          const result = { pull: null };
          if (utf8(JSON.stringify({ ok: true, result })) > scope.limits.maxAnswerBytes) {
            throw new BridgeError("too_large");
          }
          return { result, audit: githubConnectorRead("pull", 0) };
        }
        throw mapConnectorError(err);
      }
    },
  };

  const pullsMethod: BridgeExternalMethod<GitHubPullsParams> = {
    name: "github.pulls",
    writes: false,
    external: true,
    parse(params) {
      members(params, ["repo", "state", "limit", "page"], ["repo"]);
      return {
        repo: parseGitHubRepo(params.repo),
        state: parseGitHubState(params),
        limit: Object.hasOwn(params, "limit")
          ? wholeOf(params.limit, 1, GITHUB_PULLS_MAX_RESULTS)
          : GITHUB_PULLS_DEFAULT_LIMIT,
        page: parseGitHubPage(params),
      };
    },
    async runExternal(scope, { repo, state, limit, page }, signal) {
      let res: Awaited<ReturnType<GitHubConnectorProvider["listPulls"]>>;
      try {
        res = await provider.listPulls({ repo, state, limit, page }, signal);
      } catch (err) {
        throw mapConnectorError(err);
      }
      const head = utf8('{"ok":true,"result":{"pulls":[');
      const tail = utf8(`],"page":${res.page},"has_next_page":${res.hasNextPage}}}`);
      if (head + tail > scope.limits.maxAnswerBytes) throw new BridgeError("too_large");
      const pulls: GitHubPullSummary[] = [];
      let size = head;
      for (const pull of res.pulls) {
        const itemBytes = (pulls.length > 0 ? 1 : 0) + utf8(JSON.stringify(pull));
        if (size + itemBytes + tail > scope.limits.maxAnswerBytes) {
          if (pulls.length === 0) throw new BridgeError("too_large");
          break;
        }
        pulls.push(pull);
        size += itemBytes;
      }
      return {
        result: { pulls, page: res.page, has_next_page: res.hasNextPage },
        audit: githubConnectorRead("pulls", pulls.length),
      };
    },
  };

  const issuesMethod: BridgeExternalMethod<GitHubIssuesParams> = {
    name: "github.issues",
    writes: false,
    external: true,
    parse(params) {
      members(params, ["repo", "state", "labels", "limit", "page"], ["repo"]);
      let labels: string | undefined;
      if (Object.hasOwn(params, "labels")) {
        if (typeof params.labels !== "string") throw invalid();
        const trimmed = params.labels.trim();
        if (trimmed.length === 0 || trimmed.length > GITHUB_LABELS_MAX_CHARS || trimmed.includes("\0")) {
          throw invalid();
        }
        labels = trimmed;
      }
      return {
        repo: parseGitHubRepo(params.repo),
        state: parseGitHubState(params),
        labels,
        limit: Object.hasOwn(params, "limit")
          ? wholeOf(params.limit, 1, GITHUB_ISSUES_MAX_RESULTS)
          : GITHUB_ISSUES_DEFAULT_LIMIT,
        page: parseGitHubPage(params),
      };
    },
    async runExternal(scope, { repo, state, labels, limit, page }, signal) {
      let res: Awaited<ReturnType<GitHubConnectorProvider["listIssues"]>>;
      try {
        res = await provider.listIssues(
          { repo, state, limit, page, ...(labels !== undefined ? { labels } : {}) },
          signal,
        );
      } catch (err) {
        throw mapConnectorError(err);
      }
      const head = utf8('{"ok":true,"result":{"issues":[');
      const tail = utf8(`],"page":${res.page},"has_next_page":${res.hasNextPage}}}`);
      if (head + tail > scope.limits.maxAnswerBytes) throw new BridgeError("too_large");
      const issues: GitHubIssueSummary[] = [];
      let size = head;
      for (const issue of res.issues) {
        const itemBytes = (issues.length > 0 ? 1 : 0) + utf8(JSON.stringify(issue));
        if (size + itemBytes + tail > scope.limits.maxAnswerBytes) {
          if (issues.length === 0) throw new BridgeError("too_large");
          break;
        }
        issues.push(issue);
        size += itemBytes;
      }
      return {
        result: { issues, page: res.page, has_next_page: res.hasNextPage },
        audit: githubConnectorRead("issues", issues.length),
      };
    },
  };

  const runsMethod: BridgeExternalMethod<GitHubRunsParams> = {
    name: "github.runs",
    writes: false,
    external: true,
    parse(params) {
      members(params, ["repo", "branch", "status", "limit", "page"], ["repo"]);
      let branch: string | undefined;
      if (Object.hasOwn(params, "branch")) {
        if (typeof params.branch !== "string" || !GITHUB_BRANCH_PATTERN.test(params.branch)) {
          throw invalid();
        }
        branch = params.branch;
      }
      let status: GitHubRunStatus | undefined;
      if (Object.hasOwn(params, "status")) {
        if (
          typeof params.status !== "string" ||
          !(GITHUB_RUN_STATUSES as readonly string[]).includes(params.status)
        ) {
          throw invalid();
        }
        status = params.status as GitHubRunStatus;
      }
      return {
        repo: parseGitHubRepo(params.repo),
        branch,
        status,
        limit: Object.hasOwn(params, "limit")
          ? wholeOf(params.limit, 1, GITHUB_RUNS_MAX_RESULTS)
          : GITHUB_RUNS_DEFAULT_LIMIT,
        page: parseGitHubPage(params),
      };
    },
    async runExternal(scope, { repo, branch, status, limit, page }, signal) {
      let res: Awaited<ReturnType<GitHubConnectorProvider["listRuns"]>>;
      try {
        res = await provider.listRuns(
          {
            repo,
            limit,
            page,
            ...(branch !== undefined ? { branch } : {}),
            ...(status !== undefined ? { status } : {}),
          },
          signal,
        );
      } catch (err) {
        throw mapConnectorError(err);
      }
      const head = utf8('{"ok":true,"result":{"runs":[');
      const tail = utf8(`],"page":${res.page},"has_next_page":${res.hasNextPage}}}`);
      if (head + tail > scope.limits.maxAnswerBytes) throw new BridgeError("too_large");
      const runs: GitHubRunSummary[] = [];
      let size = head;
      for (const run of res.runs) {
        const itemBytes = (runs.length > 0 ? 1 : 0) + utf8(JSON.stringify(run));
        if (size + itemBytes + tail > scope.limits.maxAnswerBytes) {
          if (runs.length === 0) throw new BridgeError("too_large");
          break;
        }
        runs.push(run);
        size += itemBytes;
      }
      return {
        result: { runs, page: res.page, has_next_page: res.hasNextPage },
        audit: githubConnectorRead("runs", runs.length),
      };
    },
  };

  return {
    capability: "connector:github",
    methods: [
      pullMethod as BridgeExternalMethod,
      pullsMethod as BridgeExternalMethod,
      issuesMethod as BridgeExternalMethod,
      runsMethod as BridgeExternalMethod,
    ],
  };
}

/**
 * Builds bridge modules for every registered external connector in `registry`.
 * Unknown provider subclasses fail closed (not exposed unless explicitly wired).
 */
export function connectorBridgeModules(registry: ConnectorRegistry): BridgeModule[] {
  const modules: BridgeModule[] = [];
  for (const provider of registry.list()) {
    if (provider instanceof LinearConnectorProvider) {
      modules.push(linearBridgeModule(provider));
    } else if (provider instanceof GitHubConnectorProvider) {
      modules.push(githubBridgeModule(provider));
    }
  }
  return modules;
}
