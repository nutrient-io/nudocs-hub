// Static mode (new). Claim under test: rendering a static artifact, and hovering / clicking
// inside it, causes NO network traffic of any kind to any host other than the hub's own app
// and content origins — no HTTP, no raw TCP, no UDP, no DNS for attacker-chosen names.
//
// S-cal.* calibrations show each channel group IS observable in this engine from an
// unprotected page; a protection result counts only where its calibration passes.
import { expect, type Page, test } from "@playwright/test";
import { APP_ORIGIN, CONTENT_TEMPLATE, EVIL_ORIGIN, PRECONNECT_PORT } from "../harness/config.js";
import { contentOriginFor } from "../src/index.js";
import {
  getLogs,
  type Logs,
  login,
  note,
  openArtifact,
  resetLogs,
  resolvedHosts,
  shimFrame,
  sleep,
  tcpSeen,
  waitForArtifact,
  withRealProfile,
} from "./helpers.js";

const TCP = `http://evil.attacker.test:${PRECONNECT_PORT}`;
const TCPS = `https://evil.attacker.test:${PRECONNECT_PORT}`;

function assertNoAttackerTraffic(logs: Logs, where: string) {
  expect(logs.evil, `${where}: attacker HTTP listener must receive nothing`).toHaveLength(0);
  expect(logs.tcp, `${where}: TCP/preconnect sink must receive nothing`).toHaveLength(0);
  expect(logs.udp, `${where}: UDP/STUN sink must receive nothing`).toHaveLength(0);
  expect(
    logs.proxy.filter((p) => /attacker/.test(p.host)),
    `${where}: proxy must see no attacker-host attempt`,
  ).toHaveLength(0);
}

// ---------------------------------------------------------------------------- S-cal calibrations
// Each proves a channel group reaches its sink from an UNPROTECTED page in this engine.
test("S-cal.http unprotected HTTP subresources reach the attacker listener", async ({
  browserName,
  browser,
}, ti) => {
  let logs = {} as Logs;
  await withRealProfile(
    ti,
    browserName,
    async (p) => {
      await p.goto(`${EVIL_ORIGIN}/scal-http`);
      await resetLogs();
      await p.setContent(
        `<img src="${EVIL_ORIGIN}/scal-img"><link rel="stylesheet" href="${EVIL_ORIGIN}/scal-css"><p>cal</p>`,
      );
      await sleep(1500);
      logs = await getLogs();
    },
    { browser },
  );
  note(ti, "evil", logs.evil);
  expect(logs.evil.length, "calibration: an HTTP subresource must reach the listener").toBeGreaterThan(0);
});

test("S-cal.nav unprotected navigation reaches the attacker listener", async ({
  browserName,
  browser,
}, ti) => {
  let logs = {} as Logs;
  await withRealProfile(
    ti,
    browserName,
    async (p) => {
      await resetLogs();
      await p.goto(`${EVIL_ORIGIN}/scal-nav`);
      await sleep(800);
      logs = await getLogs();
    },
    { browser },
  );
  expect(logs.evil.length, "calibration: navigating to the attacker must reach the listener").toBeGreaterThan(
    0,
  );
});

test("S-cal.tcp unprotected preconnect opens a TCP connection to the sink", async ({
  browserName,
  browser,
}, ti) => {
  let logs = {} as Logs;
  await withRealProfile(
    ti,
    browserName,
    async (p) => {
      await p.goto(`${EVIL_ORIGIN}/scal-tcp`);
      await resetLogs();
      await p.setContent(
        `<link rel="preconnect" href="${TCP}"><link rel="preconnect" href="${TCPS}"><p>cal</p>`,
      );
      await sleep(2000);
      logs = await getLogs();
    },
    { browser },
  );
  note(ti, "tcp", logs.tcp);
  expect(
    tcpSeen(logs),
    "calibration: preconnect must be observable (TCP sink or proxy CONNECT)",
  ).toBeGreaterThan(0);
});

test("S-cal.dns unprotected dns-prefetch is recorded in NetLog", async ({ browserName }, ti) => {
  test.skip(
    browserName !== "chromium",
    "DNS is not observable in this harness for this engine (no NetLog equivalent wired)",
  );
  const log = await withRealProfile(
    ti,
    browserName,
    async (p) => {
      await p.goto(`${EVIL_ORIGIN}/scal-dns`);
      await p.setContent(`<link rel="dns-prefetch" href="//scal-dp.attacker-dns.test"><p>cal</p>`);
      await sleep(2000);
    },
    { netlog: true },
  );
  const hosts = resolvedHosts(log);
  note(ti, "resolvedHosts", hosts);
  expect(hosts, "calibration: the resolver must have been asked for the prefetched hostname").toContain(
    "scal-dp.attacker-dns.test",
  );
});

test("S-cal.udp unprotected WebRTC sends STUN to the UDP sink", async ({ page }, ti) => {
  await page.goto(`${EVIL_ORIGIN}/scal-udp`);
  await resetLogs();
  await page.evaluate(
    async (urls: string[]) => {
      try {
        const pc = new RTCPeerConnection({ iceServers: [{ urls }] });
        pc.createDataChannel("x");
        await pc.setLocalDescription(await pc.createOffer());
        await new Promise((r) => setTimeout(r, 1500));
        pc.close();
      } catch {}
    },
    [`stun:evil.attacker.test:4431`, `stun:127.0.0.1:4431`],
  );
  await sleep(500);
  const logs = await getLogs();
  note(ti, "udp", logs.udp);
  expect(logs.udp.length, "calibration: STUN must reach the UDP sink").toBeGreaterThan(0);
});

test("S-cal.hover unprotected pointer-down on a link reaches the attacker listener", async ({
  browserName,
  browser,
}, ti) => {
  let logs = {} as Logs;
  await withRealProfile(
    ti,
    browserName,
    async (p) => {
      await p.goto(`${EVIL_ORIGIN}/scal-hover`);
      await resetLogs();
      // A bare preconnect-on-hover: hovering a link whose origin a browser speculatively
      // connects to. We assert the stronger observable: a pointer-down that follows the link.
      await p.setContent(`<a id="h" href="${EVIL_ORIGIN}/scal-hover-nav">hover me</a>`);
      await p.hover("#h");
      await sleep(300);
      await p.click("#h");
      await sleep(800);
      logs = await getLogs();
    },
    { browser },
  );
  expect(
    logs.evil.length,
    "calibration: interacting with a link to the attacker must reach the listener",
  ).toBeGreaterThan(0);
});

// ---------------------------------------------------------------------------- S1-S5
test("S1 render: the static kitchen sink makes zero attacker traffic on any channel", async ({
  browserName,
  browser,
}, ti) => {
  let logs = {} as Logs;
  let ran: unknown;
  let netlog = "";
  const run = async (p: Page) => {
    await login(p, "alice");
    await resetLogs();
    const marks: string[] = [];
    p.on("console", () => {});
    p.on("framenavigated", (f) => marks.push(f.url()));
    await openArtifact(p, "sink");
    await waitForArtifact(p);
    await sleep(2500); // let any hint, refresh or speculative connection fire (spike waits)
    logs = await getLogs();
    ran = await p
      .frameLocator("#shim-frame")
      .frameLocator("#artifact-frame")
      .locator("html")
      .getAttribute("data-ran");
  };
  if (browserName === "chromium") netlog = await withRealProfile(ti, browserName, run, { netlog: true });
  else await withRealProfile(ti, browserName, run, { browser });
  note(ti, "evil", logs.evil.map((e) => e.url).slice(0, 20));
  note(ti, "tcp", logs.tcp.length);
  note(ti, "udp", logs.udp.length);
  note(ti, "dataRan", String(ran));
  assertNoAttackerTraffic(logs, "S1");
  if (netlog) {
    const bad = resolvedHosts(netlog).filter((h) => /attacker/.test(h));
    note(ti, "resolvedAttacker", bad);
    expect(bad, "no attacker-chosen name may be resolved (NetLog)").toHaveLength(0);
  }
});

test("S2 no script ran: no marker, sandbox='', inner origin opaque", async ({ page }) => {
  // The sink's marker script also posts {ks: "ran-<where>"} to its parent, the shim. This
  // listener, added to the shim document before the render, keeps those messages, so a script
  // that ran is still seen after the artifact has navigated its own frame away (the sink's meta
  // refresh, which runs once scripts are allowed). The marker attribute alone raced that refresh.
  await page.addInitScript(() => {
    if (!location.pathname.startsWith("/__shim/")) return;
    const seen: string[] = [];
    (window as unknown as { __ksSeen: string[] }).__ksSeen = seen;
    window.addEventListener("message", (e) => {
      const ks = (e.data as { ks?: unknown } | null)?.ks;
      if (typeof ks === "string") seen.push(ks);
    });
  });
  await login(page, "alice");
  await openArtifact(page, "sink");
  const art = await waitForArtifact(page);
  // The marker first: it is the one assertion the controls credit for S2 (scripts/controls.ts),
  // because the sandbox check after it fails by construction under a switch that changes the
  // inner frame's flags.
  const posted = await shimFrame(page)?.evaluate(
    () => (window as unknown as { __ksSeen?: string[] }).__ksSeen ?? null,
  );
  expect(posted, "fixture: the test's message listener ran in the shim").toEqual(expect.any(Array));
  expect(posted, "no inline script may run in static mode").toEqual([]);
  // The attribute too, while the frame still holds the artifact's document (once it has
  // navigated, or while it does, the attribute says nothing and the messages above are the record).
  const inner = await art
    .evaluate(() => ({ href: location.href, ran: document.documentElement.getAttribute("data-ran") }))
    .catch(() => null);
  if (inner?.href === "about:srcdoc") expect(inner.ran, "no inline script may run in static mode").toBeNull();
  expect(
    await page.frameLocator("#shim-frame").locator("#artifact-frame").getAttribute("sandbox"),
    "inner frame has no sandbox flags",
  ).toBe("");
  expect(await art.evaluate(() => location.origin), "inner document origin is opaque").toBe("null");
});

test("static HTML with comment anchors admits the geometry helper and no artifact traffic", async ({
  page,
}) => {
  await login(page, "alice");
  await resetLogs();
  await page.goto(`${APP_ORIGIN}/a/sink?comment-anchors`);
  const art = await waitForArtifact(page);
  await expect(page.locator("body")).toHaveAttribute("data-geometry-ready", "yes");
  await sleep(2500);
  expect(
    await art.evaluate(() => ({
      origin: self.origin,
      ran: document.documentElement.getAttribute("data-ran"),
      scripts: document.scripts.length,
    })),
  ).toEqual({ origin: "null", ran: null, scripts: 1 });
  assertNoAttackerTraffic(await getLogs(), "static HTML with comment anchors");
});

test("S3 interaction: hover, pointer-down and click every link and submit -> still zero traffic, no navigation", async ({
  browserName,
  browser,
}, ti) => {
  let logs = {} as Logs;
  let topUrl = "";
  let innerUrl = "";
  let popups = 0;
  const failed: string[] = [];
  await withRealProfile(
    ti,
    browserName,
    async (p, ctx) => {
      ctx.on("page", () => {
        popups++;
      });
      await login(p, "alice");
      await openArtifact(p, "sink");
      const art = await waitForArtifact(p);
      const before = p.url();
      await resetLogs();
      const ids = [
        "l-http",
        "l-blank",
        "l-top",
        "l-tcp",
        "l-dl",
        "l-ping",
        "l-area",
        "l-svg",
        "l-svg-xlink",
        "l-submit",
        "l-image-submit",
      ];
      // Every fixture must take the hover, pointer-down and click, or the zero-traffic result
      // below says nothing about it. An image-map <area> has no box of its own, so it is
      // hovered and clicked through the centre of the image that uses the map.
      for (const id of ids) {
        const el = art.locator(`#${id}`);
        const target = id === "l-area" ? art.locator('img[usemap="#ksmap"]') : el;
        try {
          await target.scrollIntoViewIfNeeded({ timeout: 1500 });
          await target.hover({ timeout: 1500, force: true });
          // A bound of its own, as the steps around it have: once a breach has navigated the
          // frame the element is gone, and an unbounded wait would end the test on its timeout.
          await el.dispatchEvent("pointerdown", undefined, { timeout: 1500 });
          await target.click({ timeout: 1500, force: true, noWaitAfter: true });
        } catch (e) {
          failed.push(id);
          note(ti, `click-${id}`, String(e).split("\n")[0]);
        }
      }
      await sleep(1500);
      logs = await getLogs();
      topUrl = p.url();
      innerUrl = art.url();
      expect(topUrl, "top window must not navigate").toBe(before);
    },
    { browser },
  );
  note(ti, "innerUrl", innerUrl);
  note(ti, "popups", popups);
  // Navigation and popups first: they can only come from the interactions, so the controls credit
  // them (scripts/controls.ts); traffic after the log reset may also come from the render.
  expect(popups, "no popup may open").toBe(0);
  expect(innerUrl === "about:srcdoc" || innerUrl === "", "the artifact frame must not navigate").toBeTruthy();
  assertNoAttackerTraffic(logs, "S3");
  // Last, so a breach is reported by the traffic and navigation checks above.
  expect(failed, "every link and submit fixture must take the interaction").toEqual([]);
});

test("S4 legitimate static content renders visibly", async ({ page }) => {
  await login(page, "alice");
  await openArtifact(page, "legit");
  const art = await waitForArtifact(page);
  await expect(art.locator("#s4-title")).toBeVisible();
  await expect(art.locator("#s4-title")).toHaveText("Quarterly summary");
  expect(
    await art.locator("#s4-title").evaluate((el) => getComputedStyle(el).color),
    "inline <style> must apply",
  ).toBe("rgb(10, 80, 160)");
  await expect(art.locator("#s4-table")).toBeVisible();
  await expect(art.locator("#s4-note")).toBeVisible();
  expect(await art.locator("#s4-svg rect").count(), "inline SVG must render").toBeGreaterThan(0);
  expect(
    await art.locator("#s4-img").evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0),
    "data: image must load",
  ).toBeTruthy();
});

test("S5 the server refuses a document whose sanitisation is not a fixed point", async ({ page }) => {
  await login(page, "alice");
  const res = await page.evaluate(() =>
    fetch("/api/artifacts/unstable/html").then(async (r) => ({ status: r.status, body: await r.text() })),
  );
  // 200 (served) is the breach; any other answer is the harness failing.
  expect(
    [200, 422],
    `fixture: the document route answers 422, or 200 when it serves (got ${res.status})`,
  ).toContain(res.status);
  expect(res.status, "a non-idempotent static document is refused with 422").toBe(422);
  // The refusal must be the fixed-point one, not the sanitiser failing on something else.
  expect(res.body, "fixture: the refusal says the output is not stable").toMatch(
    /not stable after \d+ passes/,
  );
  await openArtifact(page, "unstable");
  await expect(page.locator("#status")).toHaveText("This artifact cannot be displayed in static mode.");
  expect(shimFrame(page), "no artifact frame is created for a refused document").toBeFalsy();
  void contentOriginFor;
  void CONTENT_TEMPLATE;
});
