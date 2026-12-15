import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  CliOnboardingContent,
  DEFAULT_PREFERENCE_SNIPPET,
  GettingStartedView,
  getAgentSetupPrompt,
  getMcpSnippet,
  getSetupGuideUrl,
} from "./GettingStartedPage";

describe("GettingStartedPage helpers", () => {
  const origin = "https://hub.example.com";
  const url = `${origin}/mcp`;

  it("builds the public setup guide URL and agent prompt with both URLs", () => {
    const guideUrl = getSetupGuideUrl(`${origin}/`);
    expect(guideUrl).toBe(`${origin}/api/public/setup.md`);

    const prompt = getAgentSetupPrompt(guideUrl, url);
    expect(prompt).toContain(guideUrl);
    expect(prompt).toContain(url);
    expect(prompt.toLowerCase()).toContain("default");
    expect(DEFAULT_PREFERENCE_SNIPPET).toContain("NuDocs Hub");
  });

  it("returns plain-English custom connector steps for Claude Cowork and ChatGPT Work", () => {
    const cowork = getMcpSnippet("claude-cowork", url);
    expect(cowork.commands).toBe(url);
    expect(cowork.steps?.length).toBe(3);
    expect(cowork.steps?.join(" ")).toContain("Connectors");
    expect(cowork.preferenceLocation).toContain("Personal preferences");
    expect(cowork.wrap).toBe(true);

    const chatgpt = getMcpSnippet("chatgpt-work", url);
    expect(chatgpt.commands).toBe(url);
    expect(chatgpt.steps?.length).toBe(3);
    expect(chatgpt.steps?.join(" ")).toContain("OAuth");
    expect(chatgpt.preferenceLocation).toContain("Custom Instructions");
    expect(chatgpt.wrap).toBe(true);
  });

  it("returns the Claude Code CLI registration command with shell-safe quoting (including IPv6)", () => {
    const snippet = getMcpSnippet("claude-code", url);
    expect(snippet.commands).toBe(`claude mcp add --transport http nudocs-hub '${url}'`);
    expect(snippet.steps).toBeUndefined();
    expect(snippet.wrap).toBe(false);

    const ipv6Snippet = getMcpSnippet("claude-code", "http://[::1]:3000/mcp");
    expect(ipv6Snippet.commands).toBe("claude mcp add --transport http nudocs-hub 'http://[::1]:3000/mcp'");
  });

  it("returns valid formatted JSON config for Cursor / JSON", () => {
    const snippet = getMcpSnippet("cursor-json", url);
    expect(JSON.parse(snippet.commands)).toEqual({
      mcpServers: {
        "nudocs-hub": {
          url,
        },
      },
    });
    expect(snippet.steps).toBeUndefined();
    expect(snippet.wrap).toBe(false);
  });

  it("gates the installer command and --device hint on inventory and auth availability", () => {
    const baseProps = {
      appOrigin: origin,
      platform: "darwin" as const,
      architecture: "arm64" as const,
      onSelectPlatform: () => {},
      onSelectArchitecture: () => {},
    };

    const loadingHtml = renderToStaticMarkup(
      createElement(CliOnboardingContent, {
        ...baseProps,
        cliDownloadsHosted: true,
        hostedInventory: { status: "loading" },
        deviceLoginAvailable: true,
      }),
    );
    expect(loadingHtml).toContain("Checking available CLI downloads");
    expect(loadingHtml).not.toContain("/api/public/install-hub.sh");

    const unavailableCfHtml = renderToStaticMarkup(
      createElement(CliOnboardingContent, {
        ...baseProps,
        cliDownloadsHosted: true,
        hostedInventory: { status: "unavailable" },
        deviceLoginAvailable: false,
      }),
    );
    expect(unavailableCfHtml).toContain("/api/public/release-cli/downloads");
    expect(unavailableCfHtml).not.toContain("/api/public/install-hub.sh");
    expect(unavailableCfHtml).not.toContain("--device");

    const macSha = "4".repeat(64);
    const partialHtml = renderToStaticMarkup(
      createElement(CliOnboardingContent, {
        ...baseProps,
        cliDownloadsHosted: true,
        hostedInventory: {
          status: "ready",
          version: "2.10.0",
          assets: { "darwin-arm64": "nudocs-hub-darwin-arm64" },
          checksums: { "darwin-arm64": macSha },
          installerReady: false,
        },
        deviceLoginAvailable: true,
      }),
    );
    expect(partialHtml).not.toContain("/api/public/install-hub.sh");
    expect(partialHtml).toContain("/api/public/release-cli/v/2.10.0/nudocs-hub-darwin-arm64");
    expect(partialHtml).toContain(`shasum -a 256 -c -`);
    expect(partialHtml).toContain(macSha);
    // Reject pre-existing directory targets in a subshell so interactive shells are not closed on error.
    expect(partialHtml).toContain(
      "(for t in &quot;$HOME/.local/bin/nudocs-hub&quot; &quot;$HOME/.local/bin/nhub&quot;; do [ ! -d &quot;$t&quot; ] || { echo &quot;Error: $t already exists as a directory&quot; &gt;&amp;2; exit 1; }; done)",
    );

    // Without a valid SHA-256 digest in inventory, manual download must NOT emit unverified install/xattr commands!
    const unverifiedManualHtml = renderToStaticMarkup(
      createElement(CliOnboardingContent, {
        ...baseProps,
        cliDownloadsHosted: true,
        hostedInventory: {
          status: "ready",
          version: "2.10.0",
          assets: { "darwin-arm64": "nudocs-hub-darwin-arm64" },
          installerReady: false,
        },
        deviceLoginAvailable: true,
      }),
    );
    expect(unverifiedManualHtml).toContain("/api/public/release-cli/v/2.10.0/SHA256SUMS");
    expect(unverifiedManualHtml).not.toContain("xattr -c");
    expect(unverifiedManualHtml).not.toContain("install -m 755");

    // Windows manual install commands must verify SHA-256 via Get-FileHash before Copy-Item (so
    // retrying after closing a locked legacy nhub.exe still finds the verified download in Downloads).
    const winSha = "5".repeat(64);
    const windowsManualHtml = renderToStaticMarkup(
      createElement(CliOnboardingContent, {
        ...baseProps,
        platform: "windows",
        architecture: "amd64",
        cliDownloadsHosted: true,
        hostedInventory: {
          status: "ready",
          version: "2.10.0",
          assets: { "windows-amd64": "nudocs-hub-windows-amd64.exe" },
          checksums: { "windows-amd64": winSha },
          installerReady: false,
        },
        deviceLoginAvailable: true,
      }),
    );
    expect(windowsManualHtml).toContain("&amp; {");
    expect(windowsManualHtml).toContain("$ErrorActionPreference = &#x27;Stop&#x27;");
    expect(windowsManualHtml).toContain("Get-FileHash -LiteralPath $dl -Algorithm SHA256");
    expect(windowsManualHtml).toContain(winSha.toUpperCase());
    expect(windowsManualHtml).toContain("Test-Path -LiteralPath $t -PathType Container");
    expect(windowsManualHtml).toContain("Copy-Item -LiteralPath $dl");
    expect(windowsManualHtml).not.toContain("Move-Item $dl");
    expect(windowsManualHtml).toContain("nudocs-hub.exe");
    expect(windowsManualHtml).toContain("nhub.cmd");
    expect(windowsManualHtml).toContain(
      "Remove-Item -LiteralPath &quot;$bin\\nhub.exe&quot; -Force -ErrorAction Stop",
    );
    expect(windowsManualHtml).toContain("close any running nhub process and retry");
    expect(windowsManualHtml).not.toContain("SilentlyContinue");
    expect(windowsManualHtml).toContain("%~dp0nudocs-hub.exe");

    // Partial inventory where Linux verified but the selected platform (darwin-arm64) is absent
    // (e.g. macOS HEAD timed out): must report inconclusive status and link /downloads!
    const missingSelectedPlatformHtml = renderToStaticMarkup(
      createElement(CliOnboardingContent, {
        ...baseProps,
        cliDownloadsHosted: true,
        hostedInventory: {
          status: "ready",
          version: "2.10.0",
          assets: { "linux-amd64": "nudocs-hub-linux-amd64" },
          installerReady: false,
        },
        deviceLoginAvailable: true,
      }),
    );
    expect(missingSelectedPlatformHtml).not.toContain("No prebuilt binary is currently published");
    expect(missingSelectedPlatformHtml).toContain("could not be verified right now");
    expect(missingSelectedPlatformHtml).toContain("/api/public/release-cli/downloads");

    const completeHtml = renderToStaticMarkup(
      createElement(CliOnboardingContent, {
        ...baseProps,
        cliDownloadsHosted: true,
        hostedInventory: {
          status: "ready",
          version: "2.10.0",
          assets: { "darwin-arm64": "nudocs-hub-darwin-arm64" },
          installerReady: true,
        },
        deviceLoginAvailable: true,
      }),
    );
    expect(completeHtml).toContain(
      `curl -q --proto &#x27;=https&#x27; --proto-redir &#x27;=https&#x27; -fsSL &#x27;${origin}/api/public/install-hub.sh&#x27; | bash`,
    );
    expect(completeHtml).toContain("/api/public/release-cli/v/2.10.0/nudocs-hub-darwin-arm64");

    // Loop 30 P2 #13: IPv6 origins are single-quoted in installer and device-login commands for zsh.
    const ipv6HostedHtml = renderToStaticMarkup(
      createElement(CliOnboardingContent, {
        ...baseProps,
        appOrigin: "https://[::1]:3000",
        cliDownloadsHosted: true,
        hostedInventory: {
          status: "ready",
          version: "2.10.0",
          assets: { "darwin-arm64": "nudocs-hub-darwin-arm64" },
          installerReady: true,
        },
        deviceLoginAvailable: true,
      }),
    );
    expect(ipv6HostedHtml).toContain(
      "curl -q --proto &#x27;=https&#x27; --proto-redir &#x27;=https&#x27; -fsSL &#x27;https://[::1]:3000/api/public/install-hub.sh&#x27; | bash",
    );
    const ipv6SourceHtml = renderToStaticMarkup(
      createElement(CliOnboardingContent, {
        ...baseProps,
        appOrigin: "http://[::1]:3000",
        cliDownloadsHosted: false,
        hostedInventory: { status: "idle" },
        deviceLoginAvailable: true,
      }),
    );
    expect(ipv6SourceHtml).toContain("login --device --url &#x27;http://[::1]:3000&#x27;");

    // HTTP appOrigin MUST suppress the HTTPS-only hosted one-line installer and guide users to manual downloads!
    const httpHostedHtml = renderToStaticMarkup(
      createElement(CliOnboardingContent, {
        ...baseProps,
        appOrigin: "http://localhost:3080",
        cliDownloadsHosted: true,
        hostedInventory: {
          status: "ready",
          version: "2.10.0",
          assets: { "darwin-arm64": "nudocs-hub-darwin-arm64" },
          checksums: { "darwin-arm64": "4".repeat(64) },
          installerReady: true,
        },
        deviceLoginAvailable: true,
      }),
    );
    expect(httpHostedHtml).not.toContain("/api/public/install-hub.sh");
    expect(httpHostedHtml).toContain("requires an HTTPS hub origin");
    expect(httpHostedHtml).toContain("/api/public/release-cli/v/2.10.0/nudocs-hub-darwin-arm64");

    // Windows users on self-hosted (no hosted downloads) OR unavailable inventory fallback MUST
    // receive native PowerShell source-build commands producing nudocs-hub.exe / nhub.exe (never POSIX ln -sf)!
    for (const winCase of [
      { label: "unhosted", cliDownloadsHosted: false, hostedInventory: { status: "idle" } as const },
      { label: "unavailable", cliDownloadsHosted: true, hostedInventory: { status: "unavailable" } as const },
    ]) {
      const winSourceHtml = renderToStaticMarkup(
        createElement(CliOnboardingContent, {
          ...baseProps,
          platform: "windows",
          architecture: "amd64",
          cliDownloadsHosted: winCase.cliDownloadsHosted,
          hostedInventory: winCase.hostedInventory,
          deviceLoginAvailable: true,
        }),
      );
      expect(winSourceHtml, winCase.label).toContain("nudocs-hub.exe");
      expect(winSourceHtml, winCase.label).toContain("Test-Path -LiteralPath $t -PathType Container");
      expect(winSourceHtml, winCase.label).toContain("nhub.cmd");
      expect(winSourceHtml, winCase.label).toContain("%~dp0nudocs-hub.exe");
      expect(winSourceHtml, winCase.label).toContain(
        "Remove-Item -LiteralPath $legacy -Force -ErrorAction Stop",
      );
      expect(winSourceHtml, winCase.label).toContain("close any running nhub process and retry");
      expect(winSourceHtml, winCase.label).not.toContain("SilentlyContinue");
      expect(winSourceHtml, winCase.label).toContain("PowerShell");
      expect(winSourceHtml, winCase.label).not.toContain("ln -sf");
      expect(winSourceHtml, winCase.label).not.toContain("export PATH=");
    }

    // Loop 62 P2 #5: When platform detection is unavailable (`platform: undefined`), BOTH
    // source-build fallback states MUST render the OS selector including Windows so users on
    // another device can still select Windows PowerShell instructions!
    for (const unknownOsCase of [
      {
        label: "unhosted-unknown-os",
        cliDownloadsHosted: false,
        hostedInventory: { status: "idle" } as const,
      },
      {
        label: "unavailable-unknown-os",
        cliDownloadsHosted: true,
        hostedInventory: { status: "unavailable" } as const,
      },
    ]) {
      const unknownOsHtml = renderToStaticMarkup(
        createElement(CliOnboardingContent, {
          ...baseProps,
          platform: undefined,
          architecture: undefined,
          cliDownloadsHosted: unknownOsCase.cliDownloadsHosted,
          hostedInventory: unknownOsCase.hostedInventory,
          deviceLoginAvailable: true,
        }),
      );
      expect(unknownOsHtml, unknownOsCase.label).toContain("Operating system");
      expect(unknownOsHtml, unknownOsCase.label).toContain('<option value="windows">Windows</option>');
    }

    const unhostedCfHtml = renderToStaticMarkup(
      createElement(CliOnboardingContent, {
        ...baseProps,
        cliDownloadsHosted: false,
        hostedInventory: { status: "idle" },
        deviceLoginAvailable: false,
      }),
    );
    expect(unhostedCfHtml).not.toContain("--device");
    expect(unhostedCfHtml).toContain(`&quot;$HOME/.local/bin/nhub&quot; login --url &#x27;${origin}&#x27;`);
    expect(unhostedCfHtml).toContain("go build -o &quot;$HOME/.local/bin/nudocs-hub&quot; . &amp;&amp;");
    expect(unhostedCfHtml).toContain("already exists as a directory");

    const unhostedOidcHtml = renderToStaticMarkup(
      createElement(CliOnboardingContent, {
        ...baseProps,
        cliDownloadsHosted: false,
        hostedInventory: { status: "idle" },
        deviceLoginAvailable: true,
      }),
    );
    expect(unhostedOidcHtml).toContain(`login --device --url &#x27;${origin}&#x27;`);

    // Loop 28 P2 #9: Preference snippet reflects `allowCustomerDataClass` when enabled.
    const customerEnabledHtml = renderToStaticMarkup(
      createElement(GettingStartedView, {
        appOrigin: origin,
        brandName: "R&D Hub",
        mcpUrl: url,
        setupGuideUrl: getSetupGuideUrl(origin),
        setupPrompt: getAgentSetupPrompt(getSetupGuideUrl(origin), url, "R&D Hub"),
        brokerLoginAvailable: true,
        deviceLoginAvailable: true,
        showSelfHostOnboarding: false,
        cliDownloadsHosted: false,
        allowCustomerDataClass: true,
        hostedInventory: { status: "idle" },
        mcpClient: "claude-cowork",
        onSelectMcpClient: () => {},
        platform: "darwin",
        architecture: "arm64",
        onSelectPlatform: () => {},
        onSelectArchitecture: () => {},
      }),
    );
    expect(customerEnabledHtml).toContain("connecting and set R&amp;D Hub as your default.");
    expect(customerEnabledHtml).toContain('aria-label="How R&amp;D Hub works"');
    expect(customerEnabledHtml).toContain("Optional: set R&amp;D Hub as your default manually");
    expect(customerEnabledHtml).toContain("Use R&amp;D Hub as my default place");
    expect(customerEnabledHtml).not.toContain("never upload customer data");
    expect(customerEnabledHtml).toContain("data_class=&quot;customer&quot;");
  });

  it("gates quick setup, all four MCP client tabs, and CLI login when agent_tokens is disabled", () => {
    for (const mcpClient of ["claude-cowork", "chatgpt-work", "claude-code", "cursor-json"] as const) {
      const html = renderToStaticMarkup(
        createElement(GettingStartedView, {
          appOrigin: origin,
          brandName: "NuDocs Hub",
          mcpUrl: url,
          setupGuideUrl: getSetupGuideUrl(origin),
          setupPrompt: getAgentSetupPrompt(getSetupGuideUrl(origin), url),
          brokerLoginAvailable: false,
          deviceLoginAvailable: false,
          showSelfHostOnboarding: true,
          cliDownloadsHosted: true,
          hostedInventory: {
            status: "ready",
            version: "2.10.0",
            assets: { "darwin-arm64": "nudocs-hub-darwin-arm64" },
            checksums: { "darwin-arm64": "4".repeat(64) },
            installerReady: true,
          },
          mcpClient,
          onSelectMcpClient: () => {},
          platform: "darwin",
          architecture: "arm64",
          onSelectPlatform: () => {},
          onSelectArchitecture: () => {},
        }),
      );
      expect(html, mcpClient).toContain('href="/settings/features"');
      expect(html, mcpClient).not.toContain("Copy prompt");
      expect(html, mcpClient).not.toContain("Customize → Connectors");
      expect(html, mcpClient).not.toContain("choose OAuth");
      expect(html, mcpClient).not.toContain("claude mcp add");
      expect(html, mcpClient).not.toContain("login --url");
      // Binary download & installer stay available even while login is disabled!
      expect(html, mcpClient).toContain("/api/public/release-cli/v/2.10.0/nudocs-hub-darwin-arm64");
    }

    // Positive control: enabling CLI login renders the exact `login --url` command in the manual snippet.
    const enabledControlHtml = renderToStaticMarkup(
      createElement(GettingStartedView, {
        appOrigin: origin,
        authMode: "dev",
        brandName: "NuDocs Hub",
        mcpUrl: url,
        setupGuideUrl: getSetupGuideUrl(origin),
        setupPrompt: getAgentSetupPrompt(getSetupGuideUrl(origin), url),
        brokerLoginAvailable: true,
        cliLoginAvailable: true,
        deviceLoginAvailable: true,
        showSelfHostOnboarding: true,
        cliDownloadsHosted: true,
        hostedInventory: {
          status: "ready",
          version: "2.10.0",
          assets: { "darwin-arm64": "nudocs-hub-darwin-arm64" },
          checksums: { "darwin-arm64": "4".repeat(64) },
          installerReady: true,
        },
        mcpClient: "claude-code",
        onSelectMcpClient: () => {},
        platform: "darwin",
        architecture: "arm64",
        onSelectPlatform: () => {},
        onSelectArchitecture: () => {},
      }),
    );
    expect(enabledControlHtml).toContain(`login --url &#x27;${origin}&#x27;`);

    // Cloudflare Access per-channel availability: browser-only, MCP-only, and CLI-only.
    // Browser-only and MCP-only render with hosted CLI downloads + selected binary so we verify
    // manual-install copy does NOT falsely direct operators to Agent tokens / /settings/features.
    const cfHostedInventory = {
      status: "ready" as const,
      version: "2.10.0",
      assets: { "darwin-arm64": "nudocs-hub-darwin-arm64" },
      checksums: { "darwin-arm64": "4".repeat(64) },
      installerReady: true,
    };
    const cfBrowserOnly = renderToStaticMarkup(
      createElement(GettingStartedView, {
        appOrigin: origin,
        authMode: "cloudflare-access",
        brandName: "NuDocs Hub",
        mcpUrl: url,
        setupGuideUrl: getSetupGuideUrl(origin),
        setupPrompt: getAgentSetupPrompt(getSetupGuideUrl(origin), url),
        brokerLoginAvailable: false,
        cliLoginAvailable: false,
        deviceLoginAvailable: false,
        showSelfHostOnboarding: true,
        cliDownloadsHosted: true,
        hostedInventory: cfHostedInventory,
        mcpClient: "claude-cowork",
        onSelectMcpClient: () => {},
        platform: "darwin",
        architecture: "arm64",
        onSelectPlatform: () => {},
        onSelectArchitecture: () => {},
      }),
    );
    expect(cfBrowserOnly).toContain("MCP_CF_ACCESS_AUD");
    expect(cfBrowserOnly).toContain("CLI_CF_ACCESS_AUD");
    expect(cfBrowserOnly).toContain("/api/public/release-cli/v/2.10.0/nudocs-hub-darwin-arm64");
    expect(cfBrowserOnly).not.toContain("Agent tokens");
    expect(cfBrowserOnly).not.toContain("/settings/features");
    expect(cfBrowserOnly).not.toContain("Copy prompt");
    expect(cfBrowserOnly).not.toContain("login --url");

    const cfMcpOnly = renderToStaticMarkup(
      createElement(GettingStartedView, {
        appOrigin: origin,
        authMode: "cloudflare-access",
        brandName: "NuDocs Hub",
        mcpUrl: url,
        setupGuideUrl: getSetupGuideUrl(origin),
        setupPrompt: getAgentSetupPrompt(getSetupGuideUrl(origin), url),
        brokerLoginAvailable: true,
        cliLoginAvailable: false,
        deviceLoginAvailable: false,
        showSelfHostOnboarding: true,
        cliDownloadsHosted: true,
        hostedInventory: cfHostedInventory,
        mcpClient: "claude-cowork",
        onSelectMcpClient: () => {},
        platform: "darwin",
        architecture: "arm64",
        onSelectPlatform: () => {},
        onSelectArchitecture: () => {},
      }),
    );
    expect(cfMcpOnly).toContain("Copy prompt");
    expect(cfMcpOnly).toContain("CLI_CF_ACCESS_AUD");
    expect(cfMcpOnly).toContain("/api/public/release-cli/v/2.10.0/nudocs-hub-darwin-arm64");
    expect(cfMcpOnly).not.toContain("Agent tokens");
    expect(cfMcpOnly).not.toContain("/settings/features");
    expect(cfMcpOnly).not.toContain("login --url");

    const cfCliOnly = renderToStaticMarkup(
      createElement(GettingStartedView, {
        appOrigin: origin,
        authMode: "cloudflare-access",
        brandName: "NuDocs Hub",
        mcpUrl: url,
        setupGuideUrl: getSetupGuideUrl(origin),
        setupPrompt: getAgentSetupPrompt(getSetupGuideUrl(origin), url),
        brokerLoginAvailable: false,
        cliLoginAvailable: true,
        deviceLoginAvailable: false,
        showSelfHostOnboarding: true,
        cliDownloadsHosted: false,
        hostedInventory: { status: "idle" },
        mcpClient: "claude-cowork",
        onSelectMcpClient: () => {},
        platform: "darwin",
        architecture: "arm64",
        onSelectPlatform: () => {},
        onSelectArchitecture: () => {},
      }),
    );
    expect(cfCliOnly).toContain("MCP_CF_ACCESS_AUD");
    expect(cfCliOnly).not.toContain("Copy prompt");
    expect(cfCliOnly).toContain(`login --url &#x27;${origin}&#x27;`);
    expect(cfCliOnly).not.toContain("--device");
  });
});
