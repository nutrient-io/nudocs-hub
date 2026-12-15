import { ensureOrg, setOrgFeatureFlag, signInUser } from "@artifact-hub/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_PUBLISHING_RULE,
  renderAgentSetupGuide,
  SETUP_GUIDE_PATH,
  setupGuideRoutes,
} from "../src/setup-guide.js";
import {
  type AccessIdP,
  APP_ORIGIN,
  accessEnv,
  makeHub,
  startAccessIdP,
  useTestDatabase,
} from "./helpers.js";

const t = useTestDatabase();
let idp: AccessIdP;
beforeAll(async () => {
  idp = await startAccessIdP();
});
afterAll(async () => {
  await idp.close();
});

describe("GET /api/public/setup.md", () => {
  it("serves the public Markdown onboarding guide without credentials in both auth modes", async () => {
    for (const [mode, hub, expectMcp, expectCli, expectDevice] of [
      ["dev-tokens-off", makeHub(t.db), false, false, false],
      ["dev-tokens-on", makeHub(t.db, { FEATURE_AGENT_TOKENS: "1" }), true, true, true],
      ["cf-browser-only", makeHub(t.db, accessEnv(idp)), false, false, false],
      [
        "cf-mcp-only",
        makeHub(t.db, accessEnv(idp, { MCP_CF_ACCESS_AUD: "mcp-aud-test" })),
        true,
        false,
        false,
      ],
      [
        "cf-cli-only",
        makeHub(t.db, accessEnv(idp, { CLI_CF_ACCESS_AUD: "cli-aud-test" })),
        false,
        true,
        false,
      ],
    ] as const) {
      const res = await hub.app.request(`${APP_ORIGIN}${SETUP_GUIDE_PATH}`);
      expect(res.status, mode).toBe(200);
      expect(res.headers.get("content-type"), mode).toBe("text/markdown; charset=utf-8");
      expect(res.headers.get("cache-control"), mode).toBe("no-store");
      expect(res.headers.get("x-content-type-options"), mode).toBe("nosniff");
      expect(res.headers.get("content-security-policy"), mode).toContain("default-src 'none'");

      const body = await res.text();
      expect(body, mode).toContain("# NuDocs Hub — Setup Guide for AI Assistants");
      expect(body, mode).not.toContain("Artifact Hub");
      expect(body, mode).toContain(`${APP_ORIGIN}/mcp`);
      // Without a configured CLI release bucket, setup.md must not advertise a dead installer URL.
      expect(body, mode).not.toContain(`${APP_ORIGIN}/api/public/install-hub.sh`);
      if (expectMcp) {
        expect(body, mode).toContain("Claude Cowork");
        expect(body, mode).toContain("ChatGPT Work");
        expect(body, mode).toContain(`claude mcp add --transport http artifact-hub '${APP_ORIGIN}/mcp'`);
        expect(body, mode).toContain(`codex mcp add artifact-hub --url '${APP_ORIGIN}/mcp'`);
      } else {
        expect(body, mode).not.toContain("claude mcp add");
        expect(body, mode).not.toContain("codex mcp add");
        expect(body, mode).not.toContain("Authentication **OAuth**");
        expect(body, mode).not.toContain("do it automatically");
        expect(body, mode).not.toContain("calling `publish_inline`");
        if (mode.startsWith("cf-")) {
          expect(body, mode).toContain("MCP_CF_ACCESS_AUD");
        } else {
          expect(body, mode).toContain(`${APP_ORIGIN}/settings/features`);
          expect(body, mode).not.toContain("FEATURE_AGENT_TOKENS=1");
        }
      }
      if (expectCli) {
        expect(body, mode).toContain(`login --url '${APP_ORIGIN}'`);
      } else if (mode.startsWith("cf-")) {
        expect(body, mode).toContain("CLI_CF_ACCESS_AUD");
        expect(body, mode).not.toContain(`login --url '${APP_ORIGIN}'`);
      }
      if (expectDevice) {
        expect(body, mode).toContain("--device");
      } else {
        expect(body, mode).not.toContain("--device");
      }
      // HTML sandbox wording must distinguish static vs interactive modes accurately.
      expect(body, mode).not.toContain("HTML artifacts run in a strict zero-network sandbox");
      expect(body, mode).toContain("Static rendering");
      expect(body, mode).toContain(DEFAULT_PUBLISHING_RULE);
    }

    // Runtime org override turning agent_tokens OFF even when FEATURE_AGENT_TOKENS=1 must gate
    // ALL client OAuth steps and direct the admin to /settings/features (not FEATURE_AGENT_TOKENS=1).
    const overridden = makeHub(t.db, { FEATURE_AGENT_TOKENS: "1" });
    const org = await ensureOrg(t.db, { name: overridden.config.orgName });
    const admin = await signInUser(t.db, { orgId: org.id, email: "admin@nutrient.io" });
    const adminPrincipal = { kind: "user" as const, orgId: org.id, userId: admin.user.id };
    await setOrgFeatureFlag(t.db, adminPrincipal, "agent_tokens", false, { isAdmin: true });
    const overriddenBody = await (await overridden.app.request(`${APP_ORIGIN}${SETUP_GUIDE_PATH}`)).text();
    expect(overriddenBody).toContain(`${APP_ORIGIN}/settings/features`);
    expect(overriddenBody).not.toContain("FEATURE_AGENT_TOKENS=1");
    expect(overriddenBody).not.toContain("claude mcp add");
    expect(overriddenBody).not.toContain("Authentication **OAuth**");
    await setOrgFeatureFlag(t.db, adminPrincipal, "agent_tokens", null, { isAdmin: true });

    // An empty configured release store must still fall back to source-build instructions (never a 404 installer).
    const emptyStore = makeHub(t.db, undefined, { cliReleases: async () => null });
    const emptyBody = await (await emptyStore.app.request(`${APP_ORIGIN}${SETUP_GUIDE_PATH}`)).text();
    expect(emptyBody).not.toContain(`${APP_ORIGIN}/api/public/install-hub.sh`);

    // When a usable CLI release IS present, setup.md advertises the live installer and fetching it returns 200.
    const sums = [
      `${"1".repeat(64)}  nudocs-hub-linux-amd64`,
      `${"2".repeat(64)}  nudocs-hub-linux-arm64`,
      `${"3".repeat(64)}  nudocs-hub-darwin-amd64`,
      `${"4".repeat(64)}  nudocs-hub-darwin-arm64`,
    ].join("\n");
    const objects = new Map<string, string>([
      ["latest.json", JSON.stringify({ version: "1.0.0" })],
      ["1.0.0/SHA256SUMS", sums],
      ["1.0.0/nudocs-hub-linux-amd64", "bin"],
      ["1.0.0/nudocs-hub-linux-arm64", "bin"],
      ["1.0.0/nudocs-hub-darwin-amd64", "bin"],
      ["1.0.0/nudocs-hub-darwin-arm64", "bin"],
    ]);
    const hosted = makeHub(
      t.db,
      { FEATURE_AGENT_TOKENS: "1" },
      {
        cliReleases: async (key, head) => {
          const content = objects.get(key);
          return content === undefined
            ? null
            : { size: Buffer.byteLength(content), body: head ? null : new Response(content).body };
        },
      },
    );
    const hostedRes = await hosted.app.request(`${APP_ORIGIN}${SETUP_GUIDE_PATH}`);
    expect(hostedRes.status).toBe(200);
    const hostedBody = await hostedRes.text();
    expect(hostedBody).toContain(`'${APP_ORIGIN}/api/public/install-hub.sh'`);
    expect(hostedBody).toContain(`nudocs-hub login --url '${APP_ORIGIN}'`);
    expect((await hosted.app.request(`${APP_ORIGIN}/api/public/install-hub.sh`)).status).toBe(200);

    // Loop 30 P2 #13: IPv6 origins like `https://[::1]:3000` MUST be shell-quoted so zsh does
    // not abort with `no matches found` on bracket globbing!
    const ipv6Guide = renderAgentSetupGuide({
      appOrigin: "https://[::1]:3000",
      orgName: "IPv6 Org",
      cliDownloadsHosted: true,
      brokerLoginAvailable: true,
      deviceLoginAvailable: true,
    });
    expect(ipv6Guide).toContain("claude mcp add --transport http artifact-hub 'https://[::1]:3000/mcp'");
    expect(ipv6Guide).toContain("codex mcp add artifact-hub --url 'https://[::1]:3000/mcp'");
    expect(ipv6Guide).toContain(
      "curl -q --proto '=https' --proto-redir '=https' -fsSL 'https://[::1]:3000/api/public/install-hub.sh' | bash",
    );
    expect(ipv6Guide).toContain("nudocs-hub login --url 'https://[::1]:3000'");
    expect(ipv6Guide).toContain("nudocs-hub login --device --url 'https://[::1]:3000'");
    const ipv6SourceGuide = renderAgentSetupGuide({
      appOrigin: "http://[::1]:3000",
      orgName: "IPv6 Org",
      cliDownloadsHosted: false,
      brokerLoginAvailable: true,
      deviceLoginAvailable: true,
    });
    expect(ipv6SourceGuide).toContain("\"$HOME/.local/bin/nhub\" login --url 'http://[::1]:3000'");
    expect(ipv6SourceGuide).toContain("\"$HOME/.local/bin/nhub\" login --device --url 'http://[::1]:3000'");
    expect(ipv6SourceGuide).toContain(
      "& \"$env:LOCALAPPDATA\\Programs\\nudocs-hub\\nhub.cmd\" login --url 'http://[::1]:3000'",
    );
    expect(ipv6SourceGuide).toContain(
      "& \"$env:LOCALAPPDATA\\Programs\\nudocs-hub\\nhub.cmd\" login --device --url 'http://[::1]:3000'",
    );

    // Partial release (one Unix binary missing): setup.md hides broken install-hub.sh AND links /downloads!
    objects.delete("1.0.0/nudocs-hub-linux-arm64");
    const partialBody = await (await hosted.app.request(`${APP_ORIGIN}${SETUP_GUIDE_PATH}`)).text();
    expect(partialBody).not.toContain(`${APP_ORIGIN}/api/public/install-hub.sh`);
    expect(partialBody).toContain(
      `[Download a verified CLI binary](${APP_ORIGIN}/api/public/release-cli/downloads)`,
    );
    expect(partialBody).not.toContain("does not host prebuilt binaries");

    // Configured release store whose manifest temporarily fails/times out: setup.md MUST NOT claim
    // the Hub does not host prebuilt binaries, and MUST link /downloads for retry!
    const flakyStore = makeHub(
      t.db,
      { FEATURE_AGENT_TOKENS: "1" },
      {
        cliReleases: async () => {
          throw new Error("transient storage timeout");
        },
      },
    );
    const flakyBody = await (await flakyStore.app.request(`${APP_ORIGIN}${SETUP_GUIDE_PATH}`)).text();
    expect(flakyBody).not.toContain(`${APP_ORIGIN}/api/public/install-hub.sh`);
    expect(flakyBody).not.toContain("does not host prebuilt binaries");
    expect(flakyBody).toContain("could not be verified right now");
    expect(flakyBody).toContain(
      `[Check the CLI downloads page](${APP_ORIGIN}/api/public/release-cli/downloads)`,
    );
    // Public setup guide fallback MUST provide both POSIX and Windows PowerShell source-build blocks!
    expect(flakyBody).toContain("**Windows (PowerShell):**");
    expect(flakyBody).toContain("nudocs-hub.exe");
    expect(flakyBody).toContain("$LASTEXITCODE -ne 0");

    // HTTP appOrigin MUST NOT advertise the HTTPS-only one-line installer even when inventory is ready!
    const httpOrigin = "http://localhost:3080";
    const httpGuide = setupGuideRoutes({
      appOrigin: httpOrigin,
      orgName: "Local Dev",
      cliDownloadsHosted: true,
      getCliReleaseAvailability: async () => ({
        installerReady: false,
        hasManualDownloads: true,
        verified: true,
      }),
      authMode: "dev",
    });
    const httpGuideBody = await (await httpGuide.request(`${httpOrigin}${SETUP_GUIDE_PATH}`)).text();
    expect(httpGuideBody).not.toContain(`${httpOrigin}/api/public/install-hub.sh`);
    expect(httpGuideBody).toContain("the one-line installer requires HTTPS");
    expect(httpGuideBody).toContain(`${httpOrigin}/api/public/release-cli/downloads`);

    // Published latest.json with missing or malformed SHA256SUMS MUST ALSO report inconclusive
    // availability and link /downloads (NEVER "does not host prebuilt binaries")!
    for (const badSums of [undefined, "malformed checksum contents\n"]) {
      const brokenSumsHub = makeHub(
        t.db,
        { FEATURE_AGENT_TOKENS: "1" },
        {
          cliReleases: async (key, head) => {
            if (key === "latest.json") {
              const body = JSON.stringify({ version: "1.0.0" });
              return { size: Buffer.byteLength(body), body: head ? null : new Response(body).body };
            }
            if (key === "1.0.0/SHA256SUMS") {
              if (badSums === undefined) return null;
              return { size: Buffer.byteLength(badSums), body: head ? null : new Response(badSums).body };
            }
            return null;
          },
        },
      );
      const brokenBody = await (await brokenSumsHub.app.request(`${APP_ORIGIN}${SETUP_GUIDE_PATH}`)).text();
      expect(brokenBody).not.toContain("does not host prebuilt binaries");
      expect(brokenBody).toContain("could not be verified right now");
      expect(brokenBody).toContain(
        `[Check the CLI downloads page](${APP_ORIGIN}/api/public/release-cli/downloads)`,
      );
    }

    // Failed policy lookup must NEVER turn the public setup guide into HTTP 500, and must omit
    // unconditional OAuth/CLI authorization instructions.
    const resilientGuide = setupGuideRoutes({
      appOrigin: APP_ORIGIN,
      orgName: "Resilient Org",
      authMode: "oidc",
      isBrokerLoginAvailable: async () => {
        throw new Error("db unreachable");
      },
    });
    const resilientRes = await resilientGuide.request(`${APP_ORIGIN}${SETUP_GUIDE_PATH}`);
    expect(resilientRes.status).toBe(200);
    expect(resilientRes.headers.get("cache-control")).toBe("no-store");
    const resilientBody = await resilientRes.text();
    expect(resilientBody).not.toContain("--device");
    expect(resilientBody).not.toContain("claude mcp add");
    expect(resilientBody).not.toContain("Authentication **OAuth**");
    expect(resilientBody).not.toContain("do it automatically");
    expect(resilientBody).not.toContain("calling `publish_inline`");
  });

  it("refuses *.fly.dev and untrusted hosts, and is not served on content origins or /api/cli/*", async () => {
    const { app } = makeHub(t.db);
    expect((await app.request(SETUP_GUIDE_PATH, { headers: { Host: "example-app.fly.dev" } })).status).toBe(
      421,
    );
    expect((await app.request(SETUP_GUIDE_PATH, { headers: { Host: "untrusted.test" } })).status).toBe(421);
    expect(
      (await app.request(SETUP_GUIDE_PATH, { headers: { Host: "itm-abc.hubcontent.test" } })).status,
    ).toBe(404);
    expect((await app.request(`${APP_ORIGIN}/api/cli/public/setup.md`)).status).toBe(401);
  });
});
