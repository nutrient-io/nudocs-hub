// Unit & HTTP contract tests for GitHubConnectorProvider (`connector:github`).
// Runs against a real local node:http server verifying GET-only requests, `redirect: "error"`,
// streaming byte caps, repo allowlist (`owner/repo` and `owner/*`), PR filtering out of `/issues`,
// credential redaction, and `githubConnectorFromEnv` validation.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ConnectorError,
  GitHubConfigError,
  GitHubConnectorProvider,
  githubConnectorFromEnv,
} from "../src/connectors/index.js";

interface RecordedReq {
  method: string;
  url: string;
  auth: string | undefined;
}

let server: Server;
let baseUrl = "";
const recorded: RecordedReq[] = [];
let nextHandler: ((req: IncomingMessage, res: ServerResponse) => void) | null = null;

beforeAll(async () => {
  server = createServer((req, res) => {
    recorded.push({
      method: req.method ?? "",
      url: req.url ?? "",
      auth: req.headers.authorization,
    });
    if (nextHandler) {
      const h = nextHandler;
      nextHandler = null;
      h(req, res);
      return;
    }
    const url = req.url ?? "";
    if (url === "/repos/example-org/nudocs-hub/pulls/108") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          number: 108,
          title: "Full-screen artifact view",
          state: "closed",
          draft: false,
          merged: true,
          user: { login: "jrhyne" },
          head: { ref: "fullscreen-artifact-chrome" },
          base: { ref: "main" },
          labels: [{ name: "ux" }, { name: "v1.1" }],
          additions: 412,
          deletions: 85,
          changed_files: 6,
          created_at: "2026-11-30T16:00:00Z",
          updated_at: "2026-11-30T17:15:00Z",
          merged_at: "2026-11-30T17:15:00Z",
          html_url: "https://github.com/example-org/nudocs-hub/pull/108",
          body: "Makes artifacts fill 100% viewport by default.",
        }),
      );
      return;
    }
    if (url.startsWith("/repos/example-org/nudocs-hub/pulls?")) {
      res.writeHead(200, {
        "Content-Type": "application/json",
        Link: '<https://api.github.com/repos/example-org/nudocs-hub/pulls?page=2>; rel="next"',
      });
      res.end(
        JSON.stringify([
          {
            number: 113,
            title: "Sprint 1 release v15",
            state: "open",
            draft: false,
            merged_at: null,
            user: { login: "jrhyne" },
            head: { ref: "sprint1-release-v15" },
            base: { ref: "main" },
            labels: [{ name: "release" }],
            created_at: "2026-11-30T18:00:00Z",
            updated_at: "2026-11-30T18:30:00Z",
            html_url: "https://github.com/example-org/nudocs-hub/pull/113",
            body: "Combines W1.1, W2.3, W1.4",
          },
        ]),
      );
      return;
    }
    if (url.startsWith("/repos/example-org/nudocs-hub/issues?")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify([
          {
            number: 55,
            title: "Actual issue",
            state: "open",
            user: { login: "samira" },
            assignees: [{ login: "jrhyne" }],
            labels: [{ name: "bug" }],
            comments: 3,
            created_at: "2026-11-29T10:00:00Z",
            updated_at: "2026-11-30T10:00:00Z",
            html_url: "https://github.com/example-org/nudocs-hub/issues/55",
            body: "Issue description",
          },
          {
            number: 113,
            title: "PR disguised as issue",
            state: "open",
            pull_request: { url: "https://api.github.com/..." },
            user: { login: "jrhyne" },
          },
        ]),
      );
      return;
    }
    if (url.startsWith("/repos/example-org/nudocs-hub/actions/runs?")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          workflow_runs: [
            {
              id: 46533278208,
              run_number: 412,
              name: "CI",
              event: "pull_request",
              status: "completed",
              conclusion: "success",
              head_branch: "w2-1-chat-with-artifact",
              head_sha: "83d53398995b16fb5688c4917f2a4a717fe22e00",
              actor: { login: "jrhyne" },
              created_at: "2026-11-30T23:05:00Z",
              updated_at: "2026-11-30T23:19:25Z",
              html_url: "https://github.com/example-org/nudocs-hub/actions/runs/46533278208",
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ message: "Not Found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  recorded.length = 0;
  nextHandler = null;
});

describe("GitHubConnectorProvider (W2.2)", () => {
  const TOKEN = "ghp_testSecretToken1234567890abcdef";

  it("reads pull, pulls, issues (excluding PRs), and workflow runs over GET", async () => {
    const gh = new GitHubConnectorProvider({
      token: TOKEN,
      apiUrl: baseUrl,
      allowedRepos: ["example-org/*"],
    });

    const pull = await gh.getPull("example-org/nudocs-hub", 108);
    expect(pull).toMatchObject({
      repo: "example-org/nudocs-hub",
      number: 108,
      title: "Full-screen artifact view",
      merged: true,
      author: "jrhyne",
      additions: 412,
      changedFiles: 6,
      labels: ["ux", "v1.1"],
    });

    const pulls = await gh.listPulls({ repo: "example-org/nudocs-hub", state: "open", limit: 10 });
    expect(pulls.pulls).toHaveLength(1);
    expect(pulls.hasNextPage).toBe(true);

    const issues = await gh.listIssues({ repo: "example-org/nudocs-hub", state: "open", limit: 10 });
    expect(issues.issues).toHaveLength(1);
    expect(issues.issues[0]).toMatchObject({ number: 55, title: "Actual issue", comments: 3 });

    const runs = await gh.listRuns({ repo: "example-org/nudocs-hub", limit: 5 });
    expect(runs.runs).toHaveLength(1);
    expect(runs.runs[0]).toMatchObject({
      id: 46533278208,
      name: "CI",
      conclusion: "success",
      headSha: "83d53398995b",
    });

    expect(recorded.every((r) => r.method === "GET")).toBe(true);
    expect(recorded[0]?.auth).toBe(`Bearer ${TOKEN}`);
  });

  it("enforces GITHUB_ALLOWED_REPOS (exact and org wildcard) without contacting upstream", async () => {
    const gh = new GitHubConnectorProvider({
      token: TOKEN,
      apiUrl: baseUrl,
      allowedRepos: ["example-org/*", "PSPDFKit/nutrient-web"],
    });

    expect(gh.isRepoAllowed("example-org/nudocs-hub")).toBe(true);
    expect(gh.isRepoAllowed("PSPDFKit/nutrient-web")).toBe(true);
    expect(gh.isRepoAllowed("PSPDFKit/other-private-repo")).toBe(false);
    expect(gh.isRepoAllowed("evil/repo")).toBe(false);

    await expect(gh.getPull("evil/repo", 1)).rejects.toMatchObject({
      name: "ConnectorError",
      kind: "not_found",
    });
    expect(recorded).toHaveLength(0);
  });

  it("redacts tokens from echoed upstream errors, enforces redirect:error, and caps response bytes", async () => {
    const gh = new GitHubConnectorProvider({
      token: TOKEN,
      apiUrl: baseUrl,
      maxResponseBytes: 256,
    });

    nextHandler = (_req, res) => {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: `Bad credentials for ${TOKEN} and Bearer secret_xyz123456` }));
    };
    try {
      await gh.getPull("example-org/nudocs-hub", 1);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(ConnectorError);
      expect((err as ConnectorError).kind).toBe("auth");
      expect((err as ConnectorError).message).not.toContain(TOKEN);
      expect((err as ConnectorError).message).not.toContain("secret_xyz123456");
    }

    // Redirect is refused.
    nextHandler = (_req, res) => {
      res.writeHead(302, { Location: `${baseUrl}/other` });
      res.end();
    };
    await expect(gh.getPull("example-org/nudocs-hub", 1)).rejects.toMatchObject({
      name: "ConnectorError",
      kind: "unavailable",
    });

    // Oversized body is refused with too_large.
    nextHandler = (_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ padding: "x".repeat(1024) }));
    };
    await expect(gh.getPull("example-org/nudocs-hub", 1)).rejects.toMatchObject({
      name: "ConnectorError",
      kind: "too_large",
    });
  });

  it("validates env vars strictly in githubConnectorFromEnv", () => {
    expect(githubConnectorFromEnv({})).toBeNull();
    expect(() => githubConnectorFromEnv({ GITHUB_ALLOWED_REPOS: "example-org/*" })).toThrow(
      GitHubConfigError,
    );
    expect(() =>
      githubConnectorFromEnv(
        { GITHUB_TOKEN: TOKEN, GITHUB_API_URL: "http://api.github.com" },
        { nodeEnv: "production" },
      ),
    ).toThrow(/https in production/);
    expect(() => githubConnectorFromEnv({ GITHUB_TOKEN: TOKEN, GITHUB_ALLOWED_REPOS: "../bad" })).toThrow(
      GitHubConfigError,
    );

    const ok = githubConnectorFromEnv({
      GITHUB_TOKEN: TOKEN,
      GITHUB_API_URL: baseUrl,
      GITHUB_ALLOWED_REPOS: "example-org/*",
    });
    expect(ok).toBeInstanceOf(GitHubConnectorProvider);
  });
});
