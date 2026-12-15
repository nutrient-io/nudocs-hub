// Local in-process Fake Linear GraphQL server for unit, hub integration, and browser E2E tests.
// Speaks the same read-only GraphQL queries (`issue`, `issues`, `searchIssues`, `teams`) and
// auth header format as `https://api.linear.app/graphql`, with fault injection and request capture.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeLinearIssue {
  identifier: string;
  teamKey: string;
  title: string;
  state: string;
  stateType?: string;
  priorityLabel?: string | null;
  assignee?: { displayName: string; name?: string; email?: string; id?: string } | null;
  creator?: { displayName: string; name?: string; email?: string; id?: string } | null;
  labels?: string[];
  createdAt?: string;
  updatedAt?: string;
  description?: string | null;
}

export interface FakeLinearTeam {
  key: string;
  name: string;
  description?: string | null;
  private?: boolean;
}

export interface FakeLinearRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  query: string;
  variables: Record<string, unknown>;
}

export interface FakeLinearFault {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  rawBody?: string;
  delayMs?: number;
  redirectLocation?: string;
  graphqlErrors?: Array<{ message: string; extensions?: Record<string, unknown> }>;
  /** Number of consecutive requests to apply this fault to. Default 1. */
  times?: number;
}

export interface FakeLinearOptions {
  apiKey?: string;
  issues?: FakeLinearIssue[];
  teams?: FakeLinearTeam[];
  port?: number;
}

export class FakeLinear {
  readonly apiKey: string;
  readonly expectedAuthHeader: string;
  readonly requests: FakeLinearRequest[] = [];

  #issues = new Map<string, FakeLinearIssue>();
  #teams = new Map<string, FakeLinearTeam>();
  #faultQueue: FakeLinearFault[] = [];
  #onRequest?: (req: FakeLinearRequest) => Promise<void> | void;
  #server: Server | null = null;
  #url = "";

  constructor(options: FakeLinearOptions = {}) {
    this.apiKey = options.apiKey ?? "lin_api_test_fake_linear_key_1234567890";
    this.expectedAuthHeader = this.apiKey.startsWith("lin_oauth_") ? `Bearer ${this.apiKey}` : this.apiKey;
    for (const team of options.teams ?? DEFAULT_TEAMS) {
      this.#teams.set(team.key, { ...team });
    }
    for (const issue of options.issues ?? DEFAULT_ISSUES) {
      this.#issues.set(issue.identifier, { ...issue });
    }
  }

  get url(): string {
    return this.#url;
  }

  env(opts?: { allowedTeams?: readonly string[] }): Record<string, string> {
    return {
      LINEAR_API_KEY: this.apiKey,
      LINEAR_API_URL: this.#url,
      ...(opts?.allowedTeams ? { LINEAR_ALLOWED_TEAMS: opts.allowedTeams.join(",") } : {}),
    };
  }

  setIssues(issues: FakeLinearIssue[]): void {
    this.#issues.clear();
    for (const issue of issues) {
      this.#issues.set(issue.identifier, { ...issue });
    }
  }

  putIssue(issue: FakeLinearIssue): void {
    this.#issues.set(issue.identifier, { ...issue });
  }

  setTeams(teams: FakeLinearTeam[]): void {
    this.#teams.clear();
    for (const team of teams) {
      this.#teams.set(team.key, { ...team });
    }
  }

  queueFault(fault: FakeLinearFault): void {
    const times = fault.times ?? 1;
    for (let i = 0; i < times; i++) {
      this.#faultQueue.push({ ...fault });
    }
  }

  setRequestHook(hook: ((req: FakeLinearRequest) => Promise<void> | void) | undefined): void {
    this.#onRequest = hook;
  }

  reset(): void {
    this.requests.length = 0;
    this.#faultQueue.length = 0;
    this.#onRequest = undefined;
  }

  async start(port = 0): Promise<string> {
    if (this.#server) return this.#url;
    const server = createServer((req, res) => {
      void this.#handle(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    this.#server = server;
    this.#url = `http://127.0.0.1:${addr.port}/graphql`;
    return this.#url;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    this.#url = "";
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawText = Buffer.concat(chunks).toString("utf8");
    let query = "";
    let variables: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(rawText) as { query?: unknown; variables?: unknown };
      if (typeof parsed.query === "string") query = parsed.query;
      if (parsed.variables && typeof parsed.variables === "object" && !Array.isArray(parsed.variables)) {
        variables = parsed.variables as Record<string, unknown>;
      }
    } catch {
      // malformed JSON
    }

    const record: FakeLinearRequest = {
      method: req.method ?? "GET",
      url: req.url ?? "/",
      headers: { ...req.headers },
      query,
      variables,
    };
    this.requests.push(record);

    if (this.#onRequest) {
      await this.#onRequest(record);
    }

    const fault = this.#faultQueue.shift();
    if (fault) {
      if (fault.delayMs) {
        await new Promise((r) => setTimeout(r, fault.delayMs));
      }
      if (fault.redirectLocation) {
        res.writeHead(fault.status ?? 302, { Location: fault.redirectLocation, ...(fault.headers ?? {}) });
        res.end();
        return;
      }
      if (fault.graphqlErrors) {
        res.writeHead(fault.status ?? 200, {
          "Content-Type": "application/json",
          ...(fault.headers ?? {}),
        });
        res.end(JSON.stringify({ data: null, errors: fault.graphqlErrors }));
        return;
      }
      if (fault.rawBody !== undefined) {
        res.writeHead(fault.status ?? 200, {
          "Content-Type": "application/json",
          ...(fault.headers ?? {}),
        });
        res.end(fault.rawBody);
        return;
      }
      res.writeHead(fault.status ?? 500, {
        "Content-Type": "application/json",
        ...(fault.headers ?? {}),
      });
      res.end(JSON.stringify(fault.body ?? { errors: [{ message: "Injected error" }] }));
      return;
    }

    if (req.method !== "POST" || req.url !== "/graphql") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ errors: [{ message: "Not found" }] }));
      return;
    }

    if (req.headers.authorization !== this.expectedAuthHeader) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          errors: [
            {
              message: `Authentication failed for token ${req.headers.authorization ?? ""}`,
              extensions: { code: "AUTHENTICATION_ERROR" },
            },
          ],
        }),
      );
      return;
    }

    if (/^\s*mutation\b/i.test(query)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ errors: [{ message: "Mutations are forbidden in read-only connector" }] }));
      return;
    }

    if (query.includes("query GetIssue(")) {
      const id = typeof variables.id === "string" ? variables.id : "";
      const found = this.#issues.get(id);
      if (!found) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: null,
            errors: [{ message: `Entity not found: Issue`, extensions: { code: "NOT_FOUND" } }],
          }),
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: { issue: serializeIssue(found) } }));
      return;
    }

    if (query.includes("query SearchIssues(") || query.includes("query ListIssues(")) {
      const isSearch = query.includes("query SearchIssues(");
      const term = isSearch && typeof variables.term === "string" ? variables.term.toLowerCase() : null;
      const first = typeof variables.first === "number" ? variables.first : 10;
      const after = typeof variables.after === "string" ? variables.after : null;
      const filter =
        variables.filter && typeof variables.filter === "object"
          ? (variables.filter as Record<string, unknown>)
          : null;

      let list = [...this.#issues.values()];
      if (filter) {
        const teamFilter = filter.team as { key?: { eq?: string; in?: string[] } } | undefined;
        if (teamFilter?.key?.eq) {
          list = list.filter((i) => i.teamKey === teamFilter.key?.eq);
        }
        if (Array.isArray(teamFilter?.key?.in)) {
          const allow = new Set(teamFilter.key.in);
          list = list.filter((i) => allow.has(i.teamKey));
        }
        const stateFilter = filter.state as { name?: { eqIgnoreCase?: string; eq?: string } } | undefined;
        const wantedState = stateFilter?.name?.eqIgnoreCase ?? stateFilter?.name?.eq;
        if (wantedState) {
          const lower = wantedState.toLowerCase();
          list = list.filter((i) => i.state.toLowerCase() === lower);
        }
      }
      if (term) {
        list = list.filter(
          (i) =>
            i.title.toLowerCase().includes(term) ||
            (i.description ?? "").toLowerCase().includes(term) ||
            i.identifier.toLowerCase().includes(term),
        );
      }

      const startIndex = after ? Number.parseInt(after.replace(/^cursor:/, ""), 10) || 0 : 0;
      const slice = list.slice(startIndex, startIndex + first);
      const nextIndex = startIndex + slice.length;
      const hasNextPage = nextIndex < list.length;
      const endCursor = hasNextPage ? `cursor:${nextIndex}` : null;
      const payload = {
        nodes: slice.map(serializeIssue),
        pageInfo: { hasNextPage, endCursor },
      };

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: isSearch ? { searchIssues: payload } : { issues: payload },
        }),
      );
      return;
    }

    if (query.includes("query ListTeams(")) {
      const first = typeof variables.first === "number" ? variables.first : 25;
      const after = typeof variables.after === "string" ? variables.after : null;
      const filter =
        variables.filter && typeof variables.filter === "object"
          ? (variables.filter as Record<string, unknown>)
          : null;

      let list = [...this.#teams.values()];
      const keyFilter = filter?.key as { in?: string[] } | undefined;
      if (Array.isArray(keyFilter?.in)) {
        const allow = new Set(keyFilter.in);
        list = list.filter((t) => allow.has(t.key));
      }

      const startIndex = after ? Number.parseInt(after.replace(/^team:/, ""), 10) || 0 : 0;
      const slice = list.slice(startIndex, startIndex + first);
      const nextIndex = startIndex + slice.length;
      const hasNextPage = nextIndex < list.length;
      const endCursor = hasNextPage ? `team:${nextIndex}` : null;

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: {
            teams: {
              nodes: slice.map((t) => ({
                id: `team-uuid-${t.key}`,
                key: t.key,
                name: t.name,
                description: t.description ?? null,
                private: t.private === true,
              })),
              pageInfo: { hasNextPage, endCursor },
            },
          },
        }),
      );
      return;
    }

    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ errors: [{ message: "Unknown GraphQL operation" }] }));
  }
}

function serializeIssue(i: FakeLinearIssue): Record<string, unknown> {
  return {
    id: `issue-uuid-${i.identifier}`,
    url: `https://linear.app/nutrient/issue/${i.identifier}`,
    identifier: i.identifier,
    title: i.title,
    description: i.description ?? null,
    priorityLabel: i.priorityLabel ?? "Medium",
    createdAt: i.createdAt ?? "2026-11-29T10:00:00.000Z",
    updatedAt: i.updatedAt ?? "2026-11-30T12:00:00.000Z",
    state: {
      id: `state-${i.state}`,
      name: i.state,
      type: i.stateType ?? "started",
    },
    team: {
      id: `team-${i.teamKey}`,
      key: i.teamKey,
    },
    assignee: i.assignee ?? null,
    creator: i.creator ?? null,
    labels: {
      nodes: (i.labels ?? []).map((name) => ({ name })),
    },
  };
}

export const DEFAULT_TEAMS: FakeLinearTeam[] = [
  { key: "ENG", name: "Engineering", description: "Core platform & SDKs", private: false },
  { key: "PROD", name: "Product", description: "Product roadmap", private: false },
  { key: "SEC", name: "Security", description: "Internal security reviews", private: true },
];

export const DEFAULT_ISSUES: FakeLinearIssue[] = [
  {
    identifier: "ENG-101",
    teamKey: "ENG",
    title: "Ship read-only Linear connector",
    state: "In Progress",
    stateType: "started",
    priorityLabel: "High",
    assignee: { displayName: "Ada Lovelace", email: "ada@internal.invalid", id: "usr-ada" },
    creator: { displayName: "Grace Hopper", email: "grace@internal.invalid", id: "usr-grace" },
    labels: ["milestone-8", "connectors"],
    description: "Replace the M8 Jira provider with a strictly read-only Linear GraphQL provider.",
  },
  {
    identifier: "ENG-102",
    teamKey: "ENG",
    title: "Audit PgBouncer connection usage under load",
    state: "Todo",
    stateType: "unstarted",
    priorityLabel: "Medium",
    assignee: { displayName: "Grace Hopper", email: "grace@internal.invalid", id: "usr-grace" },
    creator: { displayName: "Ada Lovelace", email: "ada@internal.invalid", id: "usr-ada" },
    labels: ["database"],
    description: "Verify zero DB transactions are held during external bridge network calls.",
  },
  {
    identifier: "PROD-42",
    teamKey: "PROD",
    title: "Q1 artifact-hub launch checklist",
    state: "Done",
    stateType: "completed",
    priorityLabel: "Low",
    assignee: null,
    creator: { displayName: "Linus", email: "linus@internal.invalid", id: "usr-linus" },
    labels: ["launch"],
    description: "Coordinate Slack unfurling, Document Authoring, DWS Viewer, AI Gateway, and Linear.",
  },
  {
    identifier: "SEC-7",
    teamKey: "SEC",
    title: "Restricted security rotation tracking",
    state: "In Progress",
    stateType: "started",
    priorityLabel: "Urgent",
    assignee: { displayName: "Sec Lead", email: "sec@internal.invalid", id: "usr-sec" },
    creator: { displayName: "Sec Lead", email: "sec@internal.invalid", id: "usr-sec" },
    labels: ["restricted"],
    description: "Confidential security team issue that must never leak when LINEAR_ALLOWED_TEAMS omits SEC.",
  },
];
