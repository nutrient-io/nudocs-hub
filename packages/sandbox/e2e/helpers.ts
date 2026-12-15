import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import {
  type Browser,
  type BrowserContext,
  chromium,
  expect,
  type Frame,
  firefox,
  type Page,
  type TestInfo,
  webkit,
} from "@playwright/test";
import { APP_ORIGIN, CTL, PRECONNECT_PORT } from "../harness/config.js";

export interface Logs {
  app: { method: string; url: string }[];
  content: { host: string; url: string; cookie?: string }[];
  evil: { url: string; host?: string }[];
  udp: unknown[];
  tcp: unknown[];
  proxy: { kind: string; host: string; port: number; path?: string }[];
}

export const note = (ti: TestInfo, type: string, v: unknown) =>
  ti.annotations.push({ type, description: typeof v === "string" ? v : JSON.stringify(v) });
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Logs live in the harness process; read them from Node so the call does not depend on the page.
export const resetLogs = async () => (await fetch(`${CTL}/__debug/reset`)).json();
export const getLogs = async (): Promise<Logs> =>
  (await fetch(`${CTL}/__debug/logs`)).json() as Promise<Logs>;

export async function login(page: Page, user: string) {
  await page.goto(`${APP_ORIGIN}/login?user=${user}`);
  await expect(page.locator("#who")).toContainText(`signed in as ${user}`);
}
export const openArtifact = (page: Page, id: string) => page.goto(`${APP_ORIGIN}/a/${id}`);

/** The legitimate shim: the viewer's #shim-frame (rogue frames carry "rogue" in the URL). */
export const shimFrame = (page: Page): Frame | undefined =>
  page.frames().find((f) => !f.isDetached() && f.url().includes("/__shim/") && !f.url().includes("rogue"));
export function artifactFrame(page: Page): Frame | undefined {
  const shim = shimFrame(page);
  return shim ? page.frames().find((f) => !f.isDetached() && f.parentFrame() === shim) : undefined;
}

/** Waits for the client to report `rendered`, then for the srcdoc document to finish loading. */
export async function waitForArtifact(page: Page): Promise<Frame> {
  await expect(page.locator("#status")).toHaveText("rendered", { timeout: 10_000 });
  await expect.poll(() => !!artifactFrame(page), { timeout: 10_000 }).toBeTruthy();
  const inner = page.frameLocator("#shim-frame").frameLocator("#artifact-frame");
  // (the srcdoc frame starts as the initial about:blank document; wait for the srcdoc one)
  await expect
    .poll(
      () =>
        inner
          .locator("html")
          .evaluate(() => (location.href === "about:srcdoc" ? document.readyState : "pending"))
          .catch(() => "pending"),
      { timeout: 10_000 },
    )
    .toBe("complete");
  let art: Frame | undefined;
  await expect
    .poll(
      () => {
        art = artifactFrame(page);
        return Boolean(art);
      },
      { timeout: 10_000 },
    )
    .toBe(true);
  if (!art) throw new Error("artifact frame missing after ready");
  return art;
}

// Chromium drops resource hints in the headless shell and in off-the-record contexts, so
// every side-channel test drives a PERSISTENT profile of the project's own browser (spike,
// "Harness corrections"). WebKit on macOS has no persistent context, so it uses an ordinary one.
export async function withRealProfile(
  ti: TestInfo,
  browserName: string,
  body: (p: Page, ctx: BrowserContext) => Promise<void>,
  opts: { netlog?: boolean; browser?: Browser } = {},
): Promise<string> {
  const use = ti.project.use as {
    launchOptions?: { args?: string[]; [k: string]: unknown };
    channel?: string;
    proxy?: { server: string };
  };
  if (browserName === "webkit") {
    note(ti, "profile", "webkit: ephemeral context (persistent unsupported)");
    if (!opts.browser) throw new Error("webkit needs the browser fixture");
    const ctx = await opts.browser.newContext();
    try {
      await body(await ctx.newPage(), ctx);
    } finally {
      await ctx.close();
    }
    return "";
  }
  const type = browserName === "chromium" ? chromium : browserName === "firefox" ? firefox : webkit;
  const file = ti.outputPath("netlog.json");
  const args = [...(use.launchOptions?.args ?? [])];
  if (opts.netlog) args.push(`--log-net-log=${file}`, "--net-log-capture-mode=Default");
  mkdirSync(ti.outputDir, { recursive: true });
  const dir = mkdtempSync(ti.outputPath("profile-"));
  const ctx = await type.launchPersistentContext(dir, {
    ...(use.launchOptions ?? {}),
    args,
    ...(use.channel ? { channel: use.channel } : {}),
    ...(use.proxy ? { proxy: use.proxy } : {}),
  });
  try {
    const p = ctx.pages()[0] ?? (await ctx.newPage());
    await body(p, ctx);
  } finally {
    await ctx.close();
  }
  return opts.netlog && existsSync(file) ? readFileSync(file, "utf8") : "";
}

/** Hostnames Chromium's NetLog shows handed to its host resolver (real DNS work). */
export function resolvedHosts(netlog: string): string[] {
  if (!netlog) return [];
  let d: {
    constants: { logEventTypes: Record<string, number> };
    events?: { type: number; params?: Record<string, unknown> }[];
  };
  try {
    d = JSON.parse(netlog);
  } catch {
    d = JSON.parse(`${netlog.replace(/,\s*$/, "")}]}`);
  }
  const names: Record<number, string> = {};
  for (const [k, v] of Object.entries(d.constants.logEventTypes)) names[v] = k;
  const out = new Set<string>();
  for (const e of d.events ?? []) {
    if (!/^HOST_RESOLVER/.test(names[e.type] ?? "")) continue;
    const h = e.params && (e.params.host ?? e.params.hostname);
    if (typeof h === "string") out.add(h.replace(/^https?:\/\//, "").replace(/:\d+$/, ""));
  }
  return [...out];
}

export const ATTACKER_DNS = /(^|\.)attacker(-dns)?\.test$/;
export const attackerProxy = (logs: Logs) => logs.proxy.filter((p) => /attacker/.test(p.host));
export const tcpSeen = (logs: Logs) =>
  logs.tcp.length + logs.proxy.filter((p) => p.port === PRECONNECT_PORT).length;
