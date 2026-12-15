import { useEffect, useRef, useState } from "react";
import { useSignedIn } from "../../app/session";
import styles from "./GettingStartedPage.module.css";

const releasePath = "/api/public/release-cli";
const setupGuidePath = "/api/public/setup.md";
export const GITHUB_RELEASES_URL = "https://github.com/nutrient-io/nudocs-hub/releases";

const platforms = {
  darwin: { name: "macOS", amd64: "Intel", arm64: "Apple silicon" },
  linux: { name: "Linux", amd64: "x86-64", arm64: "ARM64" },
  windows: { name: "Windows", amd64: "x64", arm64: "ARM64" },
};

type Platform = keyof typeof platforms;
type Architecture = "amd64" | "arm64";
type Device = { platform?: Platform; architecture?: Architecture };
export type McpClient = "claude-cowork" | "chatgpt-work" | "claude-code" | "cursor-json";

const MCP_CLIENTS: readonly { id: McpClient; label: string }[] = [
  { id: "claude-cowork", label: "Claude Cowork" },
  { id: "chatgpt-work", label: "ChatGPT Work" },
  { id: "claude-code", label: "Claude Code" },
  { id: "cursor-json", label: "Cursor / JSON" },
];

const WORKFLOW_STEPS: readonly { num: string; label: string }[] = [
  { num: "1", label: "Paste the setup prompt into Claude, ChatGPT, or your AI" },
  { num: "2", label: "Sign in once with your organization account" },
  { num: "3", label: "Ask for a report, page, or doc and get a private link" },
];

export function getDefaultPreferenceSnippet(
  allowCustomerDataClass = false,
  brandName = "NuDocs Hub",
): string {
  const customerClause = allowCustomerDataClass
    ? 'and only upload customer data when I explicitly authorize it (marked with data_class="customer", rendered statically without HTML capabilities or external connectors).'
    : "and never upload customer data.";
  return `Use ${brandName} as my default place to publish and share internal deliverables—including HTML pages, interactive reports, dashboards, slide decks, PDFs, Word documents (DOCX), and Excel spreadsheets (XLSX). Publish items privately by default (only share with colleagues or post to Slack when I explicitly ask), return the clickable ${brandName} link, and update the same item when revising so the link stays stable. Skip ${brandName} for quick answers that belong in chat, ${customerClause}`;
}

export const DEFAULT_PREFERENCE_SNIPPET = getDefaultPreferenceSnippet(false);

export function getSetupGuideUrl(appOrigin: string): string {
  return `${appOrigin.replace(/\/+$/, "")}${setupGuidePath}`;
}

export function getAgentSetupPrompt(setupGuideUrl: string, mcpUrl: string, brandName = "NuDocs Hub"): string {
  return `Set up ${brandName} for me and make it my default place to publish and share internal reports, web pages, PDFs, Word docs, and spreadsheets. Follow the setup guide at ${setupGuideUrl} (MCP URL: ${mcpUrl}).`;
}

type Browser = Navigator & {
  userAgentData?: {
    platform: string;
    mobile: boolean;
    getHighEntropyValues: (keys: string[]) => Promise<{ architecture?: string; bitness?: string }>;
  };
};

async function detectDevice(browser: Browser): Promise<Device> {
  const agent = browser.userAgent;
  const hints = browser.userAgentData;
  if (hints?.mobile || /Android|iPhone|iPad|CrOS/i.test(agent)) return {};
  const name = hints?.platform || agent;
  let platform: Platform | undefined;
  if (/Windows/i.test(name)) platform = "windows";
  else if (/Mac/i.test(name) && browser.maxTouchPoints < 2) platform = "darwin";
  else if (/Linux/i.test(name)) platform = "linux";
  if (!platform) return {};
  const cpu = await hints?.getHighEntropyValues?.(["architecture", "bitness"]).catch(() => undefined);
  if (cpu?.bitness === "64") {
    if (cpu.architecture === "arm") return { platform, architecture: "arm64" };
    if (cpu.architecture === "x86") return { platform, architecture: "amd64" };
  }
  // Chromium reduces the UA's reported CPU on Windows and Linux when hints are unavailable.
  if (/Chrom(?:e|ium)\/\d+\.0\.0\.0/i.test(agent)) return { platform };
  if (/\b(?:aarch64|arm64)\b/i.test(agent)) return { platform, architecture: "arm64" };
  if (/\b(?:x86_64|amd64|x64)\b/i.test(agent)) return { platform, architecture: "amd64" };
  return { platform };
}

function quotePosixArg(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function quotePowerShellArg(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function installCommands(
  platform: Platform,
  asset: string,
  appOrigin: string,
  expectedSha256: string,
  brokerLoginAvailable = true,
): string {
  const safeOrigin = appOrigin.replace(/['"`$\\]/g, "");
  const posixOrigin = quotePosixArg(safeOrigin);
  const psOrigin = quotePowerShellArg(safeOrigin);
  const safeSha = expectedSha256.toLowerCase();
  if (platform === "windows") {
    // Wrap verification, installation, and login in a single `& { ... }` block with
    // `$ErrorActionPreference = 'Stop'` so pasting line-by-line into PowerShell aborts the
    // entire sequence on checksum mismatch or file error without executing subsequent lines.
    return [
      "& {",
      "  $ErrorActionPreference = 'Stop'",
      `  $dl = "$HOME\\Downloads\\${asset}"`,
      `  if ((Get-FileHash -LiteralPath $dl -Algorithm SHA256).Hash -ne '${safeSha.toUpperCase()}') { throw 'SHA-256 checksum mismatch for ${asset}' }`,
      '  $bin = "$env:LOCALAPPDATA\\Programs\\nudocs-hub"',
      "  New-Item -ItemType Directory -Force $bin | Out-Null",
      '  foreach ($t in @("$bin\\nudocs-hub.exe", "$bin\\nhub.cmd", "$bin\\nhub.exe")) { if (Test-Path -LiteralPath $t -PathType Container) { throw "$t already exists as a directory" } }',
      '  Copy-Item -LiteralPath $dl -Destination "$bin\\nudocs-hub.exe" -Force',
      '  Set-Content -LiteralPath "$bin\\nhub.cmd" -Value \'@"%~dp0nudocs-hub.exe" %*\' -Encoding Ascii',
      '  if (Test-Path -LiteralPath "$bin\\nhub.exe") { try { Remove-Item -LiteralPath "$bin\\nhub.exe" -Force -ErrorAction Stop } catch { throw "Could not remove legacy $bin\\nhub.exe (close any running nhub process and retry): $_" } }',
      '  $env:Path = "$bin;$env:Path"',
      ...(brokerLoginAvailable ? [`  & "$bin\\nhub.cmd" login --url ${psOrigin}`] : []),
      "}",
    ].join("\n");
  }
  const verifyStep =
    platform === "darwin"
      ? `printf '%s  %s\\n' '${safeSha}' "$HOME/Downloads/${asset}" | shasum -a 256 -c -`
      : `printf '%s  %s\\n' '${safeSha}' "$HOME/Downloads/${asset}" | sha256sum -c -`;
  const steps = [
    verifyStep,
    '  mkdir -p "$HOME/.local/bin"',
    '  (for t in "$HOME/.local/bin/nudocs-hub" "$HOME/.local/bin/nhub"; do [ ! -d "$t" ] || { echo "Error: $t already exists as a directory" >&2; exit 1; }; done)',
    `  install -m 755 "$HOME/Downloads/${asset}" "$HOME/.local/bin/nudocs-hub"`,
    '  ln -sf "$HOME/.local/bin/nudocs-hub" "$HOME/.local/bin/nhub"',
    ...(platform === "darwin" ? ['  xattr -c "$HOME/.local/bin/nudocs-hub"'] : []),
    '  export PATH="$HOME/.local/bin:$PATH"',
    ...(brokerLoginAvailable ? [`  "$HOME/.local/bin/nhub" login --url ${posixOrigin}`] : []),
  ];
  return steps.join(" &&\n");
}

export interface McpSnippet {
  commands: string;
  description: string;
  steps?: readonly string[];
  preferenceLocation?: string;
  wrap: boolean;
}

export function getMcpSnippet(client: McpClient, mcpUrl: string, brandName = "NuDocs Hub"): McpSnippet {
  switch (client) {
    case "claude-cowork":
      return {
        commands: mcpUrl,
        description: "Copy this connector URL into Claude Cowork (or Claude Web / Desktop):",
        steps: [
          "Open Customize → Connectors (or Settings → Connectors).",
          `Click Add → Custom → Web, name it ${brandName}, and paste the URL below.`,
          `Click Connect, sign in with your organization account, and turn ${brandName} on in your chat.`,
        ],
        preferenceLocation: "Settings → General → Personal preferences (or Cowork instructions)",
        wrap: true,
      };
    case "chatgpt-work":
      return {
        commands: mcpUrl,
        description: "Copy this connector URL into ChatGPT Work:",
        steps: [
          "Open Settings → Apps & Connectors (or Connectors).",
          `Click Create / Add custom connector, name it ${brandName}, paste the URL below, and choose OAuth.`,
          `Click Connect, sign in with your organization account, and turn ${brandName} on in your chat.`,
        ],
        preferenceLocation: "Settings → Personalization → Custom Instructions (or Memory)",
        wrap: true,
      };
    case "claude-code":
      return {
        commands: `claude mcp add --transport http nudocs-hub ${quotePosixArg(mcpUrl)}`,
        description: `Run in your terminal to add ${brandName} to Claude Code, then run /mcp and complete OAuth sign-in.`,
        wrap: false,
      };
    case "cursor-json":
      return {
        commands: JSON.stringify(
          {
            mcpServers: {
              "nudocs-hub": {
                url: mcpUrl,
              },
            },
          },
          null,
          2,
        ),
        description: "Add this entry to your MCP client JSON configuration, then sign in through OAuth.",
        wrap: false,
      };
  }
}

function CommandBlock({
  commands,
  description,
  wrap = false,
  prose = false,
  copyLabel = "Copy",
  emphasis = false,
}: {
  commands: string;
  description?: string;
  wrap?: boolean;
  prose?: boolean;
  copyLabel?: string;
  emphasis?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState("");
  const [liveStatus, setLiveStatus] = useState("");
  const resetTimerRef = useRef<number | null>(null);
  const isMultiline = commands.includes("\n") || prose;

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
    };
  }, []);

  async function copyCommands() {
    try {
      await navigator.clipboard.writeText(commands);
      setCopied(true);
      setCopyError("");
      setLiveStatus("Copied to clipboard");
      if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        resetTimerRef.current = null;
      }, 2000);
    } catch {
      setCopyError("Select and copy the text below.");
      setLiveStatus("Select and copy the text below.");
    }
  }

  const codeClass = prose ? styles.proseBlock : wrap ? `${styles.code} ${styles.address}` : styles.code;

  return (
    <div className={styles.commandBlock}>
      {description ? <p className={styles.commandDescription}>{description}</p> : null}
      <div className={`${styles.codeBox} ${isMultiline ? styles.codeBoxMultiline : ""}`}>
        {prose ? (
          <p className={codeClass}>{commands}</p>
        ) : (
          <pre className={codeClass}>
            <code>{commands}</code>
          </pre>
        )}
        <button
          type="button"
          className={`${styles.copyButton} ${emphasis ? styles.copyButtonPrimary : ""} ${copied ? styles.copyButtonCopied : ""}`}
          onClick={() => void copyCommands()}
        >
          {copied ? (
            <svg width="13" height="13" viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <path
                d="M2.5 6.25 4.75 8.5 9.5 3.75"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          ) : (
            <svg width="13" height="13" viewBox="0 0 14 14" fill="none" aria-hidden="true">
              <rect
                x="4.75"
                y="4.75"
                width="7"
                height="7"
                rx="1.25"
                stroke="currentColor"
                strokeWidth="1.25"
              />
              <path
                d="M9.25 4.75V3.5A1.25 1.25 0 0 0 8 2.25H3.5A1.25 1.25 0 0 0 2.25 3.5V8A1.25 1.25 0 0 0 3.5 9.25h1.25"
                stroke="currentColor"
                strokeWidth="1.25"
                strokeLinecap="round"
              />
            </svg>
          )}
          {copied ? "Copied" : copyLabel}
        </button>
      </div>
      {copyError ? (
        <p role="alert" className={styles.copyError}>
          {copyError}
        </p>
      ) : null}
      {liveStatus ? (
        <p role="status" className={styles.visuallyHidden}>
          {liveStatus}
        </p>
      ) : null}
    </div>
  );
}

function CliInstall({
  platform,
  architecture,
  appOrigin,
  version,
  asset,
  sha256,
  brokerLoginAvailable,
}: {
  platform: Platform;
  architecture: Architecture;
  appOrigin: string;
  version: string | null;
  asset: string | null;
  sha256?: string | undefined;
  brokerLoginAvailable: boolean;
}) {
  const label = platforms[platform];
  if (!asset || !version) {
    return (
      <p>
        A prebuilt binary for {label.name} ({label[architecture]}) could not be verified right now. Check the{" "}
        <a href={`${releasePath}/downloads`}>CLI downloads page</a> to retry or view available builds.
      </p>
    );
  }
  const validSha256 = sha256 && /^[0-9a-f]{64}$/i.test(sha256) ? sha256.toLowerCase() : null;
  return (
    <>
      <a className={styles.download} href={`${releasePath}/v/${version}/${asset}`}>
        Download for {label.name} ({label[architecture]})
      </a>
      {validSha256 ? (
        <CommandBlock
          commands={installCommands(platform, asset, appOrigin, validSha256, brokerLoginAvailable)}
          description={
            brokerLoginAvailable
              ? `Run these commands in ${platform === "windows" ? "PowerShell" : "Terminal"} to verify SHA-256, install, and sign in.`
              : `Run these commands in ${platform === "windows" ? "PowerShell" : "Terminal"} to verify SHA-256 and install the CLI binary.`
          }
        />
      ) : (
        <p>
          Verify the downloaded file against <a href={`${releasePath}/v/${version}/SHA256SUMS`}>SHA256SUMS</a>{" "}
          before installing or running it.
        </p>
      )}
      {platform === "darwin" ? (
        <p>
          To use <code>nhub</code> in new Terminal windows, add the <code>export PATH</code> line to{" "}
          <code>~/.zshrc</code>.
        </p>
      ) : null}
    </>
  );
}

export type HostedCliInventory =
  | { status: "idle" }
  | { status: "loading" }
  | {
      status: "ready";
      version: string;
      assets: Record<string, string>;
      checksums?: Record<string, string>;
      installerReady: boolean;
    }
  | { status: "unavailable" };

export function CliOnboardingContent({
  appOrigin,
  authMode = "oidc",
  cliDownloadsHosted,
  hostedInventory,
  brokerLoginAvailable = true,
  deviceLoginAvailable,
  platform,
  architecture,
  onSelectPlatform,
  onSelectArchitecture,
}: {
  appOrigin: string;
  authMode?: "dev" | "oidc" | "cloudflare-access";
  cliDownloadsHosted: boolean;
  hostedInventory: HostedCliInventory;
  brokerLoginAvailable?: boolean;
  deviceLoginAvailable: boolean;
  platform: Platform | undefined;
  architecture: Architecture | undefined;
  onSelectPlatform: (platform: Platform) => void;
  onSelectArchitecture: (architecture: Architecture | undefined) => void;
}) {
  const safeOrigin = appOrigin.replace(/['"`$\\]/g, "");
  const posixOrigin = quotePosixArg(safeOrigin);
  const psOrigin = quotePowerShellArg(safeOrigin);
  const posixInstallUrl = quotePosixArg(`${safeOrigin}/api/public/install-hub.sh`);
  const isWindows = platform === "windows";
  const httpsOrigin = appOrigin.startsWith("https://");
  const buildFromSourceCommands = isWindows
    ? [
        "& {",
        "  $ErrorActionPreference = 'Stop'",
        "  $dir = Join-Path $env:LOCALAPPDATA 'Programs\\nudocs-hub'",
        "  New-Item -ItemType Directory -Force -Path $dir | Out-Null",
        "  foreach ($t in @((Join-Path $dir 'nudocs-hub.exe'), (Join-Path $dir 'nhub.cmd'), (Join-Path $dir 'nhub.exe'))) { if (Test-Path -LiteralPath $t -PathType Container) { throw \"$t already exists as a directory\" } }",
        "  Push-Location packages\\cli",
        "  try {",
        "    go build -o (Join-Path $dir 'nudocs-hub.exe') .",
        "    if ($LASTEXITCODE -ne 0) { throw 'go build failed' }",
        "  } finally { Pop-Location }",
        "  Set-Content -LiteralPath (Join-Path $dir 'nhub.cmd') -Value '@\"%~dp0nudocs-hub.exe\" %*' -Encoding Ascii",
        "  $legacy = Join-Path $dir 'nhub.exe'; if (Test-Path -LiteralPath $legacy) { try { Remove-Item -LiteralPath $legacy -Force -ErrorAction Stop } catch { throw \"Could not remove legacy $legacy (close any running nhub process and retry): $_\" } }",
        ...(brokerLoginAvailable ? [`  & (Join-Path $dir 'nhub.cmd') login --url ${psOrigin}`] : []),
        "}",
      ].join("\n")
    : [
        '(cd packages/cli && mkdir -p "$HOME/.local/bin" && for t in "$HOME/.local/bin/nudocs-hub" "$HOME/.local/bin/nhub"; do [ ! -d "$t" ] || { echo "Error: $t already exists as a directory" >&2; exit 1; }; done && go build -o "$HOME/.local/bin/nudocs-hub" . && ln -sf "$HOME/.local/bin/nudocs-hub" "$HOME/.local/bin/nhub")',
        '  export PATH="$HOME/.local/bin:$PATH"',
        ...(brokerLoginAvailable ? [`  "$HOME/.local/bin/nhub" login --url ${posixOrigin}`] : []),
      ].join(" &&\n");
  const deviceLoginSourceCmd = isWindows
    ? `& "$env:LOCALAPPDATA\\Programs\\nudocs-hub\\nhub.cmd" login --device --url ${psOrigin}`
    : `"$HOME/.local/bin/nhub" login --device --url ${posixOrigin}`;

  const disabledCliNote = !brokerLoginAvailable ? (
    authMode === "cloudflare-access" ? (
      <p>
        CLI authentication is not configured on this Cloudflare Access deployment (
        <code>CLI_CF_ACCESS_AUD</code> is unset).
      </p>
    ) : (
      <p>
        CLI login is currently disabled for this organization. Ask an administrator to enable{" "}
        <strong>Agent tokens</strong> in <a href="/settings/features">/settings/features</a> before running{" "}
        <code>nhub login</code>.
      </p>
    )
  ) : null;

  const sourcePlatformSelect = (
    <label className={styles.deviceChoice}>
      Operating system
      <select
        value={platform ?? ""}
        onChange={(event) => {
          const value = event.currentTarget.value;
          if (value === "darwin" || value === "linux" || value === "windows") {
            onSelectPlatform(value);
            onSelectArchitecture(undefined);
          }
        }}
      >
        <option value="" disabled>
          Choose an operating system
        </option>
        {Object.entries(platforms).map(([p, { name }]) => (
          <option key={p} value={p}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );

  if (!cliDownloadsHosted) {
    return (
      <>
        {sourcePlatformSelect}
        <CommandBlock
          commands={buildFromSourceCommands}
          description={
            brokerLoginAvailable
              ? `This self-hosted hub does not serve prebuilt CLI binaries. Build the Go CLI from your checkout in ${isWindows ? "PowerShell" : "Terminal"} and sign in to this hub:`
              : `This self-hosted hub does not serve prebuilt CLI binaries. You can still build the Go CLI from your checkout in ${isWindows ? "PowerShell" : "Terminal"}:`
          }
        />
        {disabledCliNote}
        {brokerLoginAvailable && deviceLoginAvailable ? (
          <p>
            In headless or container environments, use <code>{deviceLoginSourceCmd}</code>.
          </p>
        ) : null}
      </>
    );
  }
  return (
    <>
      {hostedInventory.status === "loading" ? (
        <p>Checking available CLI downloads…</p>
      ) : hostedInventory.status === "ready" && httpsOrigin && hostedInventory.installerReady ? (
        <>
          <CommandBlock
            commands={`curl -q --proto '=https' --proto-redir '=https' -fsSL ${posixInstallUrl} | bash`}
            description={
              brokerLoginAvailable
                ? "On macOS or Linux, paste this into Terminal. Then follow the sign-in instructions it prints."
                : "On macOS or Linux, paste this into Terminal to install the CLI binary."
            }
          />
          {disabledCliNote}
        </>
      ) : hostedInventory.status === "ready" ? (
        <>
          <p>
            {!httpsOrigin
              ? "The one-line macOS/Linux installer requires an HTTPS hub origin; use a verified manual download below."
              : "The one-line macOS/Linux installer is currently unavailable for this release; use a verified manual download below."}
          </p>
          {disabledCliNote}
        </>
      ) : hostedInventory.status === "unavailable" ? (
        <>
          <p>
            Prebuilt CLI downloads could not be loaded right now. Check the{" "}
            <a href={`${releasePath}/downloads`}>CLI downloads page</a> or build from source below.
          </p>
          {sourcePlatformSelect}
          <CommandBlock
            commands={buildFromSourceCommands}
            description={
              brokerLoginAvailable
                ? `Build the Go CLI from your checkout in ${isWindows ? "PowerShell" : "Terminal"} and sign in to this hub:`
                : `Build the Go CLI from your checkout in ${isWindows ? "PowerShell" : "Terminal"}:`
            }
          />
          {disabledCliNote}
          {brokerLoginAvailable && deviceLoginAvailable ? (
            <p>
              In headless or container environments, use <code>{deviceLoginSourceCmd}</code>.
            </p>
          ) : null}
        </>
      ) : null}
      {hostedInventory.status === "ready" ? (
        <details className={styles.manualDownload}>
          <summary id="cli-manual-heading">Manual download</summary>
          <section aria-labelledby="cli-manual-heading" className={styles.manualContent}>
            <label className={styles.deviceChoice}>
              Operating system
              <select
                value={platform ?? ""}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  if (value === "darwin" || value === "linux" || value === "windows") {
                    onSelectPlatform(value);
                    onSelectArchitecture(undefined);
                  }
                }}
              >
                <option value="" disabled>
                  Choose an operating system
                </option>
                {Object.entries(platforms).map(([p, { name }]) => (
                  <option key={p} value={p}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
            {platform ? (
              <label className={styles.deviceChoice}>
                {platforms[platform].name} processor
                <select
                  value={architecture ?? ""}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    onSelectArchitecture(value === "amd64" || value === "arm64" ? value : undefined);
                  }}
                >
                  <option value="" disabled>
                    Choose your processor
                  </option>
                  <option value="arm64">{platforms[platform].arm64}</option>
                  <option value="amd64">{platforms[platform].amd64}</option>
                </select>
              </label>
            ) : null}
            {platform && architecture ? (
              <CliInstall
                key={`${platform}-${architecture}`}
                platform={platform}
                architecture={architecture}
                appOrigin={appOrigin}
                version={hostedInventory.version}
                asset={hostedInventory.assets[`${platform}-${architecture}`] ?? null}
                sha256={hostedInventory.checksums?.[`${platform}-${architecture}`]}
                brokerLoginAvailable={brokerLoginAvailable}
              />
            ) : null}
            {platform === "darwin" && !architecture ? (
              <p>Find your processor under Apple menu → About This Mac.</p>
            ) : null}
          </section>
        </details>
      ) : null}
    </>
  );
}

export function GettingStartedView({
  appOrigin,
  authMode = "oidc",
  brandName,
  mcpUrl,
  setupGuideUrl,
  setupPrompt,
  brokerLoginAvailable,
  cliLoginAvailable = brokerLoginAvailable,
  deviceLoginAvailable,
  showSelfHostOnboarding,
  cliDownloadsHosted,
  allowCustomerDataClass = false,
  hostedInventory,
  mcpClient,
  onSelectMcpClient,
  platform,
  architecture,
  onSelectPlatform,
  onSelectArchitecture,
}: {
  appOrigin: string;
  authMode?: "dev" | "oidc" | "cloudflare-access";
  brandName: string;
  mcpUrl: string;
  setupGuideUrl: string;
  setupPrompt: string;
  brokerLoginAvailable: boolean;
  cliLoginAvailable?: boolean;
  deviceLoginAvailable: boolean;
  showSelfHostOnboarding: boolean;
  cliDownloadsHosted: boolean;
  allowCustomerDataClass?: boolean;
  hostedInventory: HostedCliInventory;
  mcpClient: McpClient;
  onSelectMcpClient: (client: McpClient) => void;
  platform: Platform | undefined;
  architecture: Architecture | undefined;
  onSelectPlatform: (platform: Platform) => void;
  onSelectArchitecture: (architecture: Architecture | undefined) => void;
}) {
  const mcpSnippet = getMcpSnippet(mcpClient, mcpUrl, brandName);
  const selectedClientLabel = MCP_CLIENTS.find((c) => c.id === mcpClient)?.label ?? "this app";

  return (
    <article className={styles.page}>
      <header className={styles.intro}>
        <h1 className={styles.title}>Getting started</h1>
        <p className={styles.subtitle}>
          Connect Claude, ChatGPT, or another AI assistant once so it publishes shareable reports, web pages,
          docs, and spreadsheets straight to {brandName}.
        </p>
      </header>

      <section
        className={`${styles.section} ${styles.heroSection}`}
        aria-labelledby="quick-setup-heading"
        data-testid="quick-setup-section"
      >
        <div className={styles.sectionHeader}>
          <h2 id="quick-setup-heading">Set up with your AI</h2>
          <span className={styles.badge}>Recommended</span>
        </div>
        {brokerLoginAvailable ? (
          <>
            <p>
              Copy this message and paste it into <strong>Claude Cowork</strong>,{" "}
              <strong>ChatGPT Work</strong>, <strong>Claude Code</strong>, or <strong>Cursor</strong>. Your AI
              will guide you through connecting and set {brandName} as your default.
            </p>
            <CommandBlock commands={setupPrompt} prose copyLabel="Copy prompt" emphasis />
            <div className={styles.linkRow}>
              <span className={styles.linkRowLabel}>Or share just the setup link:</span>
              <a
                href={setupGuidePath}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.inlineGuideLink}
              >
                Open guide
              </a>
            </div>
            <CommandBlock commands={setupGuideUrl} wrap copyLabel="Copy link" />

            <div className={styles.workflowStrip} data-testid="getting-started-steps">
              <ol className={styles.workflowList} aria-label={`How ${brandName} works`}>
                {WORKFLOW_STEPS.map((step) => (
                  <li key={step.num} className={styles.workflowStep}>
                    <span className={styles.stepNum} aria-hidden="true">
                      {step.num}
                    </span>
                    <span className={styles.stepLabel}>{step.label}</span>
                  </li>
                ))}
              </ol>
            </div>
          </>
        ) : (
          <>
            {authMode === "cloudflare-access" ? (
              <p data-testid="agent-tokens-disabled-notice">
                Remote MCP access is not configured on this Cloudflare Access deployment (
                <code>MCP_CF_ACCESS_AUD</code> is unset). Ask an administrator to configure{" "}
                <code>MCP_CF_ACCESS_AUD</code> before connecting AI assistants.
              </p>
            ) : (
              <p data-testid="agent-tokens-disabled-notice">
                Built-in MCP OAuth and CLI agent tokens are currently disabled for this organization. Ask an
                organization administrator to enable <strong>Agent tokens</strong> in{" "}
                <a href="/settings/features">Feature flags (/settings/features)</a> before connecting AI
                assistants.
              </p>
            )}
            <div className={styles.linkRow}>
              <span className={styles.linkRowLabel}>Public setup guide:</span>
              <a
                href={setupGuidePath}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.inlineGuideLink}
              >
                Open guide
              </a>
            </div>
          </>
        )}
      </section>

      <section className={styles.section} aria-labelledby="mcp-heading">
        <div className={styles.sectionHeader}>
          <h2 id="mcp-heading">Connect by app</h2>
          <fieldset className={styles.mcpTabs} aria-label="AI app setup" data-testid="mcp-client-tabs">
            {MCP_CLIENTS.map((client) => (
              <button
                key={client.id}
                type="button"
                className={`${styles.mcpTab} ${mcpClient === client.id ? styles.mcpTabActive : ""}`}
                aria-pressed={mcpClient === client.id}
                onClick={() => onSelectMcpClient(client.id)}
              >
                {client.label}
              </button>
            ))}
          </fieldset>
        </div>

        {brokerLoginAvailable ? (
          <>
            {mcpSnippet.steps ? (
              <ol className={styles.stepList}>
                {mcpSnippet.steps.map((step) => (
                  <li key={step}>{step}</li>
                ))}
              </ol>
            ) : null}

            <CommandBlock
              key={mcpClient}
              commands={mcpSnippet.commands}
              description={mcpSnippet.description}
              wrap={mcpSnippet.wrap}
              copyLabel={mcpSnippet.steps ? "Copy URL" : "Copy"}
            />

            {mcpSnippet.preferenceLocation ? (
              <details className={styles.manualDownload}>
                <summary>Optional: set {brandName} as your default manually</summary>
                <div className={styles.manualContent}>
                  <CommandBlock
                    commands={getDefaultPreferenceSnippet(allowCustomerDataClass, brandName)}
                    description={`Paste into ${mcpSnippet.preferenceLocation}:`}
                    prose
                    copyLabel="Copy rule"
                  />
                </div>
              </details>
            ) : null}
          </>
        ) : authMode === "cloudflare-access" ? (
          <p>
            Connecting <strong>{selectedClientLabel}</strong> requires configuring{" "}
            <code>MCP_CF_ACCESS_AUD</code> on this Cloudflare Access deployment (MCP server URL for reference:{" "}
            <code>{mcpUrl}</code>).
          </p>
        ) : (
          <p>
            Connecting <strong>{selectedClientLabel}</strong> requires <strong>Agent tokens</strong> to be
            enabled first. Ask an organization administrator to enable it in{" "}
            <a href="/settings/features">/settings/features</a> (MCP server URL for reference:{" "}
            <code>{mcpUrl}</code>).
          </p>
        )}
      </section>

      {showSelfHostOnboarding ? (
        <section className={styles.section} aria-labelledby="cli-heading">
          <details className={styles.developerDetails}>
            <summary className={styles.developerSummary}>
              <span id="cli-heading">Command-line tool (for developers)</span>
              <span className={styles.developerHint}>Optional — for terminal scripts &amp; local files</span>
            </summary>
            <div className={styles.developerContent}>
              <CliOnboardingContent
                appOrigin={appOrigin}
                authMode={authMode}
                cliDownloadsHosted={cliDownloadsHosted}
                hostedInventory={hostedInventory}
                brokerLoginAvailable={cliLoginAvailable}
                deviceLoginAvailable={deviceLoginAvailable}
                platform={platform}
                architecture={architecture}
                onSelectPlatform={onSelectPlatform}
                onSelectArchitecture={onSelectArchitecture}
              />
            </div>
          </details>
        </section>
      ) : null}
    </article>
  );
}

export function GettingStartedPage() {
  const { config } = useSignedIn();
  const mcpUrl = config.mcp_oauth_url ?? `${config.app_origin}/mcp`;
  const setupGuideUrl = getSetupGuideUrl(config.app_origin);
  const setupPrompt = getAgentSetupPrompt(setupGuideUrl, mcpUrl);
  const [device, setDevice] = useState<Device>();
  const [selectedPlatform, setSelectedPlatform] = useState<Platform>();
  const [selectedArchitecture, setSelectedArchitecture] = useState<Architecture>();
  const [mcpClient, setMcpClient] = useState<McpClient>("claude-cowork");
  const [hostedInventory, setHostedInventory] = useState<HostedCliInventory>({ status: "idle" });

  useEffect(() => {
    let active = true;
    void detectDevice(navigator).then((detected) => {
      if (active) setDevice(detected);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!config.cli_downloads_hosted) {
      setHostedInventory({ status: "idle" });
      return;
    }
    let active = true;
    setHostedInventory({ status: "loading" });
    // Request interactive inventory budget so healthy 1.5s–5s HEAD checks don't hide downloads.
    void fetch(`${releasePath}/latest.json?mode=interactive`, { headers: { Accept: "application/json" } })
      .then((res) =>
        res.ok
          ? (res.json() as Promise<{
              version?: unknown;
              assets?: Record<string, string>;
              checksums?: Record<string, string>;
              installer_ready?: unknown;
            }>)
          : null,
      )
      .then((data) => {
        if (!active) return;
        if (
          data &&
          typeof data.version === "string" &&
          data.version.length > 0 &&
          data.assets &&
          typeof data.assets === "object" &&
          Object.keys(data.assets).length > 0
        ) {
          setHostedInventory({
            status: "ready",
            version: data.version,
            assets: data.assets,
            ...(data.checksums && typeof data.checksums === "object" ? { checksums: data.checksums } : {}),
            installerReady: data.installer_ready === true,
          });
        } else {
          setHostedInventory({ status: "unavailable" });
        }
      })
      .catch(() => {
        if (active) setHostedInventory({ status: "unavailable" });
      });
    return () => {
      active = false;
    };
  }, [config.cli_downloads_hosted]);

  const platform = selectedPlatform ?? device?.platform;
  const architecture =
    selectedArchitecture ?? (platform === device?.platform ? device?.architecture : undefined);
  const brandName = config.brand_name ?? "NuDocs Hub";
  const showSelfHostOnboarding = config.features?.self_host_onboarding !== false;
  const mcpLoginAvailable =
    config.mcp_available ??
    (config.auth_mode === "cloudflare-access"
      ? Boolean(config.mcp_oauth_url)
      : config.features?.agent_tokens === true);
  const cliLoginAvailable =
    config.cli_available ??
    (config.auth_mode === "cloudflare-access" ? false : config.features?.agent_tokens === true);
  const deviceLoginAvailable =
    config.auth_mode !== "cloudflare-access" && config.features?.agent_tokens === true;

  return (
    <GettingStartedView
      appOrigin={config.app_origin}
      authMode={config.auth_mode}
      brandName={brandName}
      mcpUrl={mcpUrl}
      setupGuideUrl={setupGuideUrl}
      setupPrompt={setupPrompt}
      brokerLoginAvailable={mcpLoginAvailable}
      cliLoginAvailable={cliLoginAvailable}
      deviceLoginAvailable={deviceLoginAvailable}
      showSelfHostOnboarding={showSelfHostOnboarding}
      cliDownloadsHosted={Boolean(config.cli_downloads_hosted)}
      allowCustomerDataClass={Boolean(config.allow_customer_data_class)}
      hostedInventory={hostedInventory}
      mcpClient={mcpClient}
      onSelectMcpClient={setMcpClient}
      platform={platform}
      architecture={architecture}
      onSelectPlatform={setSelectedPlatform}
      onSelectArchitecture={setSelectedArchitecture}
    />
  );
}
