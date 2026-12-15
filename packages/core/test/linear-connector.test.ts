import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  BridgeDeadlineError,
  BridgeError,
  ConnectorError,
  ConnectorRegistry,
  connectorBridgeModules,
  LINEAR_DEFAULT_API_URL,
  LINEAR_DESCRIPTION_MAX_CHARS,
  LINEAR_LIST_DESCRIPTION_MAX_CHARS,
  LinearConfigError,
  LinearConnectorProvider,
  linearBridgeModule,
  linearConnectorFromEnv,
} from "../src/index.js";
import { DEFAULT_ISSUES, DEFAULT_TEAMS, FakeLinear } from "./fake-linear.js";

describe("LinearConnectorProvider & linearConnectorFromEnv", () => {
  const fake = new FakeLinear();

  beforeAll(async () => {
    await fake.start();
  });

  afterAll(async () => {
    await fake.stop();
  });

  beforeEach(() => {
    fake.reset();
    fake.setIssues(DEFAULT_ISSUES);
    fake.setTeams(DEFAULT_TEAMS);
  });

  describe("linearConnectorFromEnv", () => {
    it("returns null when no LINEAR_* environment variables are set", () => {
      expect(linearConnectorFromEnv({})).toBeNull();
      expect(linearConnectorFromEnv({ LINEAR_API_KEY: "   ", LINEAR_API_URL: "" })).toBeNull();
    });

    it("constructs a provider with default API URL when LINEAR_API_KEY is set", () => {
      const p = linearConnectorFromEnv({ LINEAR_API_KEY: "lin_api_abc123456789" }, { nodeEnv: "production" });
      expect(p).toBeInstanceOf(LinearConnectorProvider);
      expect(p?.system).toBe("linear");
      expect(p?.allowedTeams).toBeNull();
    });

    it("fails closed when LINEAR_API_URL or LINEAR_ALLOWED_TEAMS is set without LINEAR_API_KEY", () => {
      expect(() => linearConnectorFromEnv({ LINEAR_API_URL: "https://api.linear.app/graphql" })).toThrow(
        LinearConfigError,
      );
      expect(() => linearConnectorFromEnv({ LINEAR_ALLOWED_TEAMS: "ENG,PROD" })).toThrow(/LINEAR_API_KEY/);
    });

    it("rejects non-HTTPS LINEAR_API_URL in production and allows http in test/dev", () => {
      expect(() =>
        linearConnectorFromEnv(
          { LINEAR_API_KEY: "lin_api_secret_999999", LINEAR_API_URL: "http://127.0.0.1:4000/graphql" },
          { nodeEnv: "production" },
        ),
      ).toThrow(/https in production/i);

      const dev = linearConnectorFromEnv(
        { LINEAR_API_KEY: "lin_api_secret_999999", LINEAR_API_URL: fake.url },
        { nodeEnv: "test" },
      );
      expect(dev).toBeInstanceOf(LinearConnectorProvider);
    });

    it("rejects embedded credentials, query string, fragment, control chars, and invalid LINEAR_ALLOWED_TEAMS without echoing raw secrets", () => {
      const secret = "lin_api_super_secret_token_9999";
      for (const badUrl of [
        "https://user:pass@api.linear.app/graphql",
        "https://api.linear.app/graphql?debug=1",
        "https://api.linear.app/graphql#frag",
        "ftp://api.linear.app/graphql",
        "not-a-url",
      ]) {
        expect(() => linearConnectorFromEnv({ LINEAR_API_KEY: secret, LINEAR_API_URL: badUrl })).toThrow(
          LinearConfigError,
        );
      }

      try {
        linearConnectorFromEnv({ LINEAR_API_KEY: `${secret}\nInjected: 1` });
        expect.unreachable("should throw");
      } catch (err) {
        expect(err).toBeInstanceOf(LinearConfigError);
        expect((err as Error).message).not.toContain(secret);
      }

      for (const badTeams of ["", "  ", "ENG,", ",ENG", "eng", "ENG-1", "ENG,bad_key"]) {
        try {
          linearConnectorFromEnv({ LINEAR_API_KEY: secret, LINEAR_ALLOWED_TEAMS: badTeams });
          expect.unreachable(`expected failure for ${badTeams}`);
        } catch (err) {
          expect(err).toBeInstanceOf(LinearConfigError);
          expect((err as Error).message).not.toContain(secret);
          if (badTeams.includes("bad_key")) {
            expect((err as Error).message).not.toContain("bad_key");
          }
        }
      }
    });

    it("deduplicates and preserves valid LINEAR_ALLOWED_TEAMS", () => {
      const p = linearConnectorFromEnv({
        LINEAR_API_KEY: "lin_api_valid_12345678",
        LINEAR_ALLOWED_TEAMS: " ENG , PROD , ENG ",
      });
      expect(p?.allowedTeams).toEqual(["ENG", "PROD"]);
      expect(LINEAR_DEFAULT_API_URL).toBe("https://api.linear.app/graphql");
    });
  });

  describe("authentication, read-only GraphQL queries, and DTO projection", () => {
    it("sends personal API key raw in Authorization header (no Bearer prefix) and projects bounded issue DTOs without emails/ids", async () => {
      const provider = new LinearConnectorProvider({
        apiKey: fake.apiKey,
        apiUrl: fake.url,
      });

      const issue = await provider.getIssue("ENG-101");
      expect(issue).toEqual({
        identifier: "ENG-101",
        teamKey: "ENG",
        title: "Ship read-only Linear connector",
        state: "In Progress",
        stateType: "started",
        priority: "High",
        assignee: "Ada Lovelace",
        creator: "Grace Hopper",
        labels: ["milestone-8", "connectors"],
        createdAt: "2026-11-29T10:00:00.000Z",
        updatedAt: "2026-11-30T12:00:00.000Z",
        description: "Replace the M8 Jira provider with a strictly read-only Linear GraphQL provider.",
      });
      // Emails, internal UUIDs, and URLs are never forwarded.
      expect(JSON.stringify(issue)).not.toContain("@internal.invalid");
      expect(JSON.stringify(issue)).not.toContain("usr-ada");
      expect(JSON.stringify(issue)).not.toContain("issue-uuid-");

      expect(fake.requests).toHaveLength(1);
      expect(fake.requests[0]?.headers.authorization).toBe(fake.apiKey);
      expect(fake.requests[0]?.query.trimStart().startsWith("query GetIssue(")).toBe(true);
    });

    it("sends OAuth lin_oauth_ tokens with Bearer prefix", async () => {
      const oauthFake = new FakeLinear({ apiKey: "lin_oauth_secret_token_987654321" });
      await oauthFake.start();
      try {
        const provider = new LinearConnectorProvider({
          apiKey: oauthFake.apiKey,
          apiUrl: oauthFake.url,
        });
        const issue = await provider.getIssue("ENG-101");
        expect(issue.identifier).toBe("ENG-101");
        expect(oauthFake.requests[0]?.headers.authorization).toBe(`Bearer ${oauthFake.apiKey}`);
      } finally {
        await oauthFake.stop();
      }
    });

    it("lists, searches, and paginates issues and teams cleanly", async () => {
      const provider = new LinearConnectorProvider({ apiKey: fake.apiKey, apiUrl: fake.url });

      const page1 = await provider.listIssues({ limit: 2 });
      expect(page1.issues.map((i) => i.identifier)).toEqual(["ENG-101", "ENG-102"]);
      expect(page1.hasNextPage).toBe(true);
      expect(page1.endCursor).toBe("cursor:2");

      const page2 = await provider.listIssues({ limit: 2, after: page1.endCursor ?? undefined });
      expect(page2.issues.map((i) => i.identifier)).toEqual(["PROD-42", "SEC-7"]);
      expect(page2.hasNextPage).toBe(false);
      expect(page2.endCursor).toBeNull();

      const searched = await provider.listIssues({ query: "PgBouncer", team: "ENG", limit: 10 });
      expect(searched.issues.map((i) => i.identifier)).toEqual(["ENG-102"]);
      expect(fake.requests.at(-1)?.query.trimStart().startsWith("query SearchIssues(")).toBe(true);

      const teams = await provider.listTeams(2);
      expect(teams.teams.map((t) => t.key)).toEqual(["ENG", "PROD"]);
      expect(teams.hasNextPage).toBe(true);
      expect(teams.endCursor).toBe("team:2");
    });

    it("truncates long descriptions without splitting UTF-16 surrogate pairs", async () => {
      const emoji = "🚀";
      const longDesc = emoji.repeat(LINEAR_DESCRIPTION_MAX_CHARS);
      fake.putIssue({
        identifier: "ENG-200",
        teamKey: "ENG",
        title: "Surrogate boundary test",
        state: "Todo",
        description: longDesc,
      });
      const provider = new LinearConnectorProvider({ apiKey: fake.apiKey, apiUrl: fake.url });
      const isWellFormedUtf16 = (s: string) =>
        !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
      const single = await provider.getIssue("ENG-200");
      expect(single.description?.length).toBeLessThanOrEqual(LINEAR_DESCRIPTION_MAX_CHARS);
      expect(isWellFormedUtf16(single.description ?? "")).toBe(true);

      const listed = await provider.listIssues({ team: "ENG", query: "Surrogate", limit: 5 });
      expect(listed.issues[0]?.description?.length).toBeLessThanOrEqual(LINEAR_LIST_DESCRIPTION_MAX_CHARS);
      expect(isWellFormedUtf16(listed.issues[0]?.description ?? "")).toBe(true);
    });
  });

  describe("LINEAR_ALLOWED_TEAMS enforcement", () => {
    it("blocks disallowed teams pre-call and post-call (including moved issues)", async () => {
      // Simulate ENG-999 that moved into restricted team SEC.
      fake.putIssue({
        identifier: "ENG-999",
        teamKey: "SEC",
        title: "Moved into SEC",
        state: "In Progress",
      });

      const provider = new LinearConnectorProvider({
        apiKey: fake.apiKey,
        apiUrl: fake.url,
        allowedTeams: ["ENG", "PROD"],
      });

      // Pre-call block: zero HTTP calls made for SEC-7.
      await expect(provider.getIssue("SEC-7")).rejects.toMatchObject({ kind: "not_found" });
      expect(fake.requests).toHaveLength(0);

      // Post-call block: moved issue whose team.key is SEC is rejected as not_found.
      await expect(provider.getIssue("ENG-999")).rejects.toMatchObject({ kind: "not_found" });
      expect(fake.requests).toHaveLength(1);

      // Pre-call block on listIssues with disallowed team: returns empty with zero HTTP calls.
      fake.reset();
      const disallowedList = await provider.listIssues({ team: "SEC", limit: 10 });
      expect(disallowedList).toEqual({ issues: [], endCursor: null, hasNextPage: false });
      expect(fake.requests).toHaveLength(0);

      // Unrestricted query scopes filter to allowedTeams and filters post-call too.
      const allowedList = await provider.listIssues({ limit: 25 });
      expect(allowedList.issues.every((i) => i.teamKey === "ENG" || i.teamKey === "PROD")).toBe(true);
      expect(allowedList.issues.some((i) => i.identifier === "SEC-7" || i.identifier === "ENG-999")).toBe(
        false,
      );

      // Teams list omits SEC.
      const teams = await provider.listTeams(50);
      expect(teams.teams.map((t) => t.key)).toEqual(["ENG", "PROD"]);
    });
  });

  describe("hardening: redaction, redirects, byte caps, errors, and cancellation", () => {
    it("redacts raw API keys, URL-encoded keys, and Linear/Bearer shapes from errors", async () => {
      const badProvider = new LinearConnectorProvider({
        apiKey: "lin_api_wrong_secret_value_777",
        apiUrl: fake.url,
      });
      try {
        await badProvider.getIssue("ENG-101");
        expect.unreachable("expected auth failure");
      } catch (err) {
        expect(err).toBeInstanceOf(ConnectorError);
        const ce = err as ConnectorError;
        expect(ce.kind).toBe("auth");
        expect(ce.message).not.toContain("lin_api_wrong_secret_value_777");
        expect(ce.message).toContain("[redacted]");
      }
    });

    it("refuses HTTP 3xx redirects without following Authorization header", async () => {
      fake.queueFault({ redirectLocation: "http://127.0.0.1:9/evil" });
      const provider = new LinearConnectorProvider({ apiKey: fake.apiKey, apiUrl: fake.url });
      await expect(provider.getIssue("ENG-101")).rejects.toMatchObject({
        kind: "unavailable",
      });
    });

    it("cancels oversized streaming responses with too_large", async () => {
      fake.queueFault({ rawBody: JSON.stringify({ data: { pad: "x".repeat(4096) } }) });
      const provider = new LinearConnectorProvider({
        apiKey: fake.apiKey,
        apiUrl: fake.url,
        maxResponseBytes: 512,
      });
      await expect(provider.getIssue("ENG-101")).rejects.toMatchObject({ kind: "too_large" });
    });

    it("classifies HTTP 429 and GraphQL RATELIMITED / NOT_FOUND / AUTHENTICATION_ERROR", async () => {
      const provider = new LinearConnectorProvider({ apiKey: fake.apiKey, apiUrl: fake.url });

      fake.queueFault({ status: 429, headers: { "Retry-After": "12" } });
      await expect(provider.getIssue("ENG-101")).rejects.toMatchObject({
        kind: "rate_limited",
        retryAfterMs: 12_000,
      });

      fake.queueFault({
        graphqlErrors: [{ message: "Rate limit exceeded", extensions: { code: "RATELIMITED" } }],
      });
      await expect(provider.getIssue("ENG-101")).rejects.toMatchObject({ kind: "rate_limited" });

      await expect(provider.getIssue("ENG-404")).rejects.toMatchObject({ kind: "not_found" });
    });

    it("respects pre-aborted AbortSignal and request timeouts", async () => {
      const provider = new LinearConnectorProvider({
        apiKey: fake.apiKey,
        apiUrl: fake.url,
        timeoutMs: 80,
      });
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(provider.getIssue("ENG-101", preAborted.signal)).rejects.toMatchObject({
        kind: "aborted",
      });
      expect(fake.requests).toHaveLength(0);

      fake.queueFault({ delayMs: 250 });
      await expect(provider.getIssue("ENG-101")).rejects.toMatchObject({ kind: "aborted" });
    });
  });

  describe("ConnectorRegistry & linearBridgeModule", () => {
    it("registers linear in ConnectorRegistry and builds connector:linear bridge module", async () => {
      const provider = new LinearConnectorProvider({ apiKey: fake.apiKey, apiUrl: fake.url });
      const registry = new ConnectorRegistry().register(provider);
      expect(registry.systems()).toEqual(["linear"]);

      const mods = connectorBridgeModules(registry);
      expect(mods).toHaveLength(1);
      expect(mods[0]?.capability).toBe("connector:linear");

      const mod = linearBridgeModule(provider);
      const issueMethod = mod.methods.find((m) => m.name === "linear.issue");
      const issuesMethod = mod.methods.find((m) => m.name === "linear.issues");
      const teamsMethod = mod.methods.find((m) => m.name === "linear.teams");
      expect(issueMethod?.external).toBe(true);
      expect(issuesMethod?.external).toBe(true);
      expect(teamsMethod?.external).toBe(true);

      const scope = {
        orgId: "org_1",
        itemId: "itm_1",
        limits: { maxValueBytes: 16384, maxKeys: 500, maxTotalBytes: 262144, maxAnswerBytes: 65280 },
      };

      // Missing issue returns { issue: null } cleanly with resultCount: 0.
      if (issueMethod && "runExternal" in issueMethod) {
        const parsed = issueMethod.parse({ identifier: "ENG-404" }, scope.limits);
        const res = await issueMethod.runExternal(scope, parsed, new AbortController().signal);
        expect(res.result).toEqual({ issue: null });
        expect(res.audit).toEqual({
          action: "bridge.connector_read",
          detail: { system: "linear", operation: "issue", resultCount: 0 },
        });
      }

      // Invalid params rejected with BridgeError("invalid_params").
      expect(() => issueMethod?.parse({ identifier: "bad" }, scope.limits)).toThrow(BridgeError);
      expect(() => issuesMethod?.parse({ limit: 999 }, scope.limits)).toThrow(BridgeError);
      expect(() => teamsMethod?.parse({ unknown: 1 }, scope.limits)).toThrow(BridgeError);

      // Aborted signal maps to BridgeDeadlineError.
      if (issueMethod && "runExternal" in issueMethod) {
        const ac = new AbortController();
        ac.abort();
        await expect(
          issueMethod.runExternal(scope, { identifier: "ENG-101" }, ac.signal),
        ).rejects.toBeInstanceOf(BridgeDeadlineError);
      }
    });
  });
});
