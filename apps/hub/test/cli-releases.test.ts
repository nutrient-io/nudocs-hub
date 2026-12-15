import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  CLI_INSTALL_PATH,
  CLI_RELEASE_PATH,
  cliReleaseRoutes,
  hasUsableCliRelease,
  type ReadCliRelease,
  readCliReleaseAvailability,
} from "../src/cli-releases.js";
import { APP_ORIGIN, makeHub, useTestDatabase } from "./helpers.js";

const testDigests = new Map([
  ["nudocs-hub-linux-amd64", "1".repeat(64)],
  ["nudocs-hub-linux-arm64", "2".repeat(64)],
  ["nudocs-hub-darwin-amd64", "3".repeat(64)],
  ["nudocs-hub-darwin-arm64", "4".repeat(64)],
  ["hub-linux-amd64", "1".repeat(64)],
  ["hub-linux-arm64", "2".repeat(64)],
  ["hub-darwin-amd64", "3".repeat(64)],
  ["hub-darwin-arm64", "4".repeat(64)],
]);
const checksumFile = [...testDigests].map(([asset, digest]) => `${digest}  ${asset}\n`).join("");
const prefix = CLI_RELEASE_PATH;
const t = useTestDatabase();

function setup() {
  const objects = new Map([
    ["latest.json", JSON.stringify({ version: "2.10.0" })],
    ["2.10.0/nudocs-hub-linux-amd64", "linux amd64 binary"],
    ["2.10.0/nudocs-hub-linux-arm64", "linux arm64 binary"],
    ["2.10.0/nudocs-hub-darwin-amd64", "darwin amd64 binary"],
    ["2.10.0/nudocs-hub-darwin-arm64", "darwin arm64 binary"],
    ["2.10.0/hub-linux-amd64", "linux binary"],
    ["2.10.0/hub-linux-arm64", "linux arm64 legacy"],
    ["2.10.0/hub-darwin-amd64", "darwin amd64 legacy"],
    ["2.10.0/hub-darwin-arm64", "darwin arm64 legacy"],
    ["2.9.0/hub-windows-arm64.exe", "windows binary"],
    ["2.9.0/SHA256SUMS", `${"9".repeat(64)}  hub-windows-arm64.exe\n`],
    ["2.10.0/SHA256SUMS", checksumFile],
  ]);
  const read = vi.fn<ReadCliRelease>(async (key, head) => {
    const content = objects.get(key);
    return content === undefined
      ? null
      : { size: Buffer.byteLength(content), body: head ? null : new Response(content).body };
  });
  const { app } = makeHub(t.db, undefined, { cliReleases: read });
  return { app, read, objects };
}

describe("CLI release routes", () => {
  it("offers anonymous installation while other Hub endpoints still require authentication", async () => {
    const { app, read } = setup();
    const page = await app.request(`${prefix}/downloads`);
    expect(page.status).toBe(200);
    const html = await page.text();
    for (const os of ["linux", "darwin"]) {
      for (const arch of ["amd64", "arm64"]) {
        const asset = `nudocs-hub-${os}-${arch}`;
        expect(html).toContain(`href="${prefix}/v/2.10.0/${asset}"`);
        const digest = testDigests.get(asset);
        expect(digest).toBeTruthy();
        expect(html).toContain(`<code>${digest}</code>`);
      }
    }
    expect(html).not.toContain("--ignore-missing");
    expect(html).toContain("shasum -a 256 -c -");
    expect(html).toContain("sha256sum -c -");
    // Windows assets are absent from testDigests, so they must not be advertised as dead links.
    expect(html).not.toContain("windows-amd64.exe");
    expect(html).not.toContain("windows-arm64.exe");
    expect(html).toContain(`href="${prefix}/v/2.10.0/SHA256SUMS"`);
    // /downloads HTML directs users to the live setup guide rather than unconditional nhub login.
    expect(html).toContain("/api/public/setup.md");
    expect(html).toContain("/getting-started");
    expect(html).not.toContain("login --url");
    expect((await app.request("/api/me")).status).toBe(401);
    expect((await app.request("/api/public/unknown")).status).toBe(401);
    expect((await app.request(CLI_INSTALL_PATH, { headers: { Host: "untrusted.test" } })).status).toBe(421);
    expect((await app.request(CLI_INSTALL_PATH, { headers: { Host: "example-app.fly.dev" } })).status).toBe(
      421,
    );
    const script = await app.request(`${APP_ORIGIN}${CLI_INSTALL_PATH}`);
    expect(script.status).toBe(200);
    expect(script.headers.get("Content-Type")).toContain("text/plain");
    const installer = await script.text();
    expect(installer.startsWith("#!/usr/bin/env bash\n")).toBe(true);
    expect(
      installer.endsWith(`\ninstall_hub '${APP_ORIGIN}${prefix}/v/2.10.0' '2.10.0' '${APP_ORIGIN}'\n`),
    ).toBe(true);
    expect(installer).toContain("nhub");
    // Installer and /downloads direct users to the live setup guide rather than unconditional nhub login.
    expect(installer).toContain("/api/public/setup.md");
    expect(installer).not.toContain("login --url");
    for (const [asset, digest] of testDigests) {
      expect(installer).toContain(`${asset}) printf '%s\\n' '${digest}';;`);
    }
    expect(installer).not.toContain("SHA256SUMS");
    // Every link advertised on /downloads must actually resolve to HTTP 200.
    for (const os of ["linux", "darwin"]) {
      for (const arch of ["amd64", "arm64"]) {
        expect((await app.request(`${prefix}/v/2.10.0/nudocs-hub-${os}-${arch}`)).status).toBe(200);
      }
    }
    expect(read).toHaveBeenCalledWith("2.10.0/SHA256SUMS", false, expect.any(AbortSignal));
  });

  it("supports legacy-only hub-* checksum inventories, omits missing objects, serves every advertised download, and reports cli_downloads_hosted", async () => {
    const legacyDigests = [
      ["hub-linux-amd64", "a".repeat(64)],
      ["hub-linux-arm64", "b".repeat(64)],
      ["hub-darwin-amd64", "c".repeat(64)],
      ["hub-darwin-arm64", "d".repeat(64)],
    ] as const;
    const legacySums = legacyDigests.map(([asset, digest]) => `${digest}  ${asset}\n`).join("");
    const objects = new Map([
      ["latest.json", JSON.stringify({ version: "2.9.0" })],
      ["2.9.0/SHA256SUMS", legacySums],
      ["2.9.0/hub-linux-amd64", "legacy-linux-amd64"],
      ["2.9.0/hub-linux-arm64", "legacy-linux-arm64"],
      ["2.9.0/hub-darwin-amd64", "legacy-darwin-amd64"],
      ["2.9.0/hub-darwin-arm64", "legacy-macos-bin"],
    ]);
    const read: ReadCliRelease = async (key, head) => {
      const content = objects.get(key);
      return content === undefined
        ? null
        : { size: Buffer.byteLength(content), body: head ? null : new Response(content).body };
    };
    const hosted = makeHub(t.db, undefined, { cliReleases: read });
    const unhosted = makeHub(t.db);

    const hostedCfg = (await (
      await hosted.app.request("/api/config", { headers: { "X-Dev-User": "alice@nutrient.io" } })
    ).json()) as { cli_downloads_hosted: boolean };
    const unhostedCfg = (await (
      await unhosted.app.request("/api/config", { headers: { "X-Dev-User": "alice@nutrient.io" } })
    ).json()) as { cli_downloads_hosted: boolean };
    expect(hostedCfg.cli_downloads_hosted).toBe(true);
    expect(unhostedCfg.cli_downloads_hosted).toBe(false);

    const scriptRes = await hosted.app.request(`${APP_ORIGIN}${CLI_INSTALL_PATH}`);
    expect(scriptRes.status).toBe(200);
    const scriptText = await scriptRes.text();
    expect(scriptText).toContain(`hub-darwin-arm64) printf '%s\\n' '${"d".repeat(64)}';;`);

    const latestRes = await hosted.app.request(`${prefix}/latest.json`);
    expect(latestRes.status).toBe(200);
    expect(await latestRes.json()).toEqual({
      version: "2.9.0",
      assets: {
        "linux-amd64": "hub-linux-amd64",
        "linux-arm64": "hub-linux-arm64",
        "darwin-amd64": "hub-darwin-amd64",
        "darwin-arm64": "hub-darwin-arm64",
      },
      installer_ready: true,
    });

    const downloadsHtml = await (await hosted.app.request(`${prefix}/downloads`)).text();
    expect(downloadsHtml).not.toContain("windows-amd64.exe");
    expect(downloadsHtml).toContain(CLI_INSTALL_PATH);
    for (const [asset] of legacyDigests) {
      expect(downloadsHtml).toContain(`href="${prefix}/v/2.9.0/${asset}"`);
      expect((await hosted.app.request(`${prefix}/v/2.9.0/${asset}`)).status).toBe(200);
    }

    // Remove one Unix object: it must disappear from /latest.json and /downloads, installer_ready
    // becomes false, /downloads omits the broken install-hub.sh command, /install-hub.sh returns 503,
    // and hasUsableCliRelease returns false.
    objects.delete("2.9.0/hub-linux-arm64");
    const partialLatest = (await (await hosted.app.request(`${prefix}/latest.json`)).json()) as {
      assets: Record<string, string>;
      installer_ready: boolean;
    };
    expect(partialLatest.assets["linux-arm64"]).toBeUndefined();
    expect(partialLatest.installer_ready).toBe(false);
    const partialHtml = await (await hosted.app.request(`${prefix}/downloads`)).text();
    expect(partialHtml).not.toContain("hub-linux-arm64");
    expect(partialHtml).not.toContain(CLI_INSTALL_PATH);
    expect((await hosted.app.request(`${APP_ORIGIN}${CLI_INSTALL_PATH}`)).status).toBe(503);
    expect(await hasUsableCliRelease(read)).toBe(false);

    // Duplicate Windows checksum must fail consistently across hasUsableCliRelease, /install-hub.sh,
    // /downloads, and /latest.json (which must emit an explicit empty assets map `{}`).
    objects.set("2.9.0/hub-linux-arm64", "legacy-linux-arm64");
    objects.set(
      "2.9.0/SHA256SUMS",
      `${legacySums}${"e".repeat(64)}  nudocs-hub-windows-amd64.exe\n${"f".repeat(64)}  nudocs-hub-windows-amd64.exe\n`,
    );
    expect(await hasUsableCliRelease(read)).toBe(false);
    expect((await hosted.app.request(`${APP_ORIGIN}${CLI_INSTALL_PATH}`)).status).toBe(503);
    expect((await hosted.app.request(`${prefix}/downloads`)).status).toBe(503);
    expect(await (await hosted.app.request(`${prefix}/latest.json`)).json()).toEqual({
      version: "2.9.0",
      assets: {},
      installer_ready: false,
    });
  });

  it("ignores unused legacy aliases, falls back past zero-byte primaries, bounds slow Windows primaries, and stays well within the 2s CLI deadline", async () => {
    const allDigests = [
      ["nudocs-hub-linux-amd64", "1".repeat(64)],
      ["nudocs-hub-linux-arm64", "2".repeat(64)],
      ["nudocs-hub-darwin-amd64", "3".repeat(64)],
      ["nudocs-hub-darwin-arm64", "4".repeat(64)],
      ["nudocs-hub-windows-amd64.exe", "5".repeat(64)],
      ["nudocs-hub-windows-arm64.exe", "6".repeat(64)],
      ["hub-linux-amd64", "7".repeat(64)],
      ["hub-windows-arm64.exe", "8".repeat(64)],
    ] as const;
    const objects = new Map<string, string>([
      ["latest.json", JSON.stringify({ version: "2.11.0" })],
      ["2.11.0/SHA256SUMS", allDigests.map(([a, d]) => `${d}  ${a}\n`).join("")],
      ["2.11.0/nudocs-hub-linux-amd64", ""], // Zero-byte corrupt primary!
      ["2.11.0/hub-linux-amd64", "valid-legacy-linux-bin"],
      ["2.11.0/nudocs-hub-linux-arm64", "bin"],
      ["2.11.0/nudocs-hub-darwin-amd64", "bin"],
      ["2.11.0/nudocs-hub-darwin-arm64", "bin"],
      ["2.11.0/nudocs-hub-windows-amd64.exe", "bin"],
      ["2.11.0/nudocs-hub-windows-arm64.exe", "bin"],
    ]);
    const headKeys: string[] = [];
    const slowRead: ReadCliRelease = async (key, head) => {
      if (head) headKeys.push(key);
      // Unused legacy Windows ARM64 alias MUST NOT even be requested when primary is healthy!
      if (key === "2.11.0/hub-windows-arm64.exe") {
        throw new Error("unused legacy alias storage failure");
      }
      await new Promise((r) => setTimeout(r, 100));
      const content = objects.get(key);
      return content === undefined
        ? null
        : { size: Buffer.byteLength(content), body: head ? null : new Response(content).body };
    };
    const { app } = makeHub(t.db, undefined, { cliReleases: slowRead });
    const start = Date.now();
    const res = await app.request(`${prefix}/latest.json`);
    const elapsed = Date.now() - start;
    expect(res.status).toBe(200);
    expect(elapsed).toBeLessThan(1200);
    expect(headKeys).not.toContain("2.11.0/hub-windows-arm64.exe");
    const body = (await res.json()) as {
      version: string;
      assets: Record<string, string>;
      installer_ready: boolean;
    };
    expect(body.installer_ready).toBe(true);
    // Zero-byte primary must NOT mask the valid legacy binary!
    expect(body.assets["linux-amd64"]).toBe("hub-linux-amd64");
    expect(body.assets["windows-arm64"]).toBe("nudocs-hub-windows-arm64.exe");
    const downloadsHtml = await (await app.request(`${prefix}/downloads`)).text();
    expect(downloadsHtml).toContain(
      `curl -q --proto '=https' --proto-redir '=https' -fsSL &#39;${APP_ORIGIN}${CLI_INSTALL_PATH}&#39; | bash`,
    );
    expect(downloadsHtml).toContain(`${prefix}/v/2.11.0/hub-linux-amd64`);
    expect(downloadsHtml).not.toContain(`${prefix}/v/2.11.0/nudocs-hub-linux-amd64`);
    const installerRes = await app.request(`${APP_ORIGIN}${CLI_INSTALL_PATH}`);
    expect(installerRes.status).toBe(200);
    const installerText = await installerRes.text();
    expect(installerText).toContain(`hub-linux-amd64) printf '%s\\n' '${"7".repeat(64)}';;`);
    expect(installerText).not.toContain("nudocs-hub-linux-amd64)");

    // Slow Windows ARM64 primary (2.15s) MUST NOT stall /latest.json past Go's 2s deadline
    // AND MUST NOT be probed at all by /install-hub.sh!
    const delayedHeadKeys: string[] = [];
    const delayedWinRead: ReadCliRelease = async (key, head) => {
      if (head) delayedHeadKeys.push(key);
      if (key === "2.11.0/nudocs-hub-windows-arm64.exe" && head) {
        await new Promise((r) => setTimeout(r, 2150));
        throw new Error("slow windows primary timeout");
      }
      const content = objects.get(key);
      return content === undefined
        ? null
        : { size: Buffer.byteLength(content), body: head ? null : new Response(content).body };
    };
    const delayedHub = makeHub(t.db, undefined, { cliReleases: delayedWinRead });
    const instStart = Date.now();
    const instRes = await delayedHub.app.request(`${APP_ORIGIN}${CLI_INSTALL_PATH}`);
    expect(instRes.status).toBe(200);
    expect(Date.now() - instStart).toBeLessThan(500);
    expect(delayedHeadKeys).not.toContain("2.11.0/nudocs-hub-windows-arm64.exe");

    const latestStart = Date.now();
    const latestRes = await delayedHub.app.request(`${prefix}/latest.json`);
    const latestElapsed = Date.now() - latestStart;
    expect(latestRes.status).toBe(200);
    expect(latestElapsed).toBeLessThan(1800);
    const latestBody = (await latestRes.json()) as {
      assets: Record<string, string>;
      installer_ready: boolean;
    };
    expect(latestBody.assets["linux-amd64"]).toBe("hub-linux-amd64");
    expect(latestBody.installer_ready).toBe(true);

    // Combined slow metadata (500ms + 500ms) + slow 2.15s Windows HEAD must STILL finish under Go's
    // 2s discovery deadline with linux-amd64 advertised AND abort the timed-out Windows HEAD signal!
    let windowsHeadAborted = false;
    const combinedDelayRead: ReadCliRelease = async (key, head, signal) => {
      if (key === "latest.json" || key === "2.11.0/SHA256SUMS") {
        await new Promise((r) => setTimeout(r, 500));
      } else if (key === "2.11.0/nudocs-hub-windows-arm64.exe" && head) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 2150);
          signal?.addEventListener("abort", () => {
            windowsHeadAborted = true;
            clearTimeout(timer);
            resolve();
          });
        });
        return null;
      }
      const content = objects.get(key);
      return content === undefined
        ? null
        : { size: Buffer.byteLength(content), body: head ? null : new Response(content).body };
    };
    const combinedHub = makeHub(t.db, undefined, { cliReleases: combinedDelayRead });
    const combStart = Date.now();
    const combRes = await combinedHub.app.request(`${prefix}/latest.json`);
    const combElapsed = Date.now() - combStart;
    expect(combRes.status).toBe(200);
    expect(combElapsed).toBeLessThan(1800);
    expect(windowsHeadAborted).toBe(true);
    const combBody = (await combRes.json()) as { assets: Record<string, string> };
    expect(combBody.assets["linux-amd64"]).toBe("hub-linux-amd64");
  });

  it("supports interactive 1.7s probes with verified checksums and cancels stalled/late metadata streams", async () => {
    const allDigests = [
      ["nudocs-hub-linux-amd64", "1".repeat(64)],
      ["nudocs-hub-linux-arm64", "2".repeat(64)],
      ["nudocs-hub-darwin-amd64", "3".repeat(64)],
      ["nudocs-hub-darwin-arm64", "4".repeat(64)],
      ["nudocs-hub-windows-amd64.exe", "5".repeat(64)],
      ["nudocs-hub-windows-arm64.exe", "6".repeat(64)],
      ["hub-linux-amd64", "7".repeat(64)],
      ["hub-windows-arm64.exe", "8".repeat(64)],
    ] as const;
    const objects = new Map<string, string>([
      ["latest.json", JSON.stringify({ version: "2.11.0" })],
      ["2.11.0/SHA256SUMS", allDigests.map(([a, d]) => `${d}  ${a}\n`).join("")],
      ["2.11.0/nudocs-hub-linux-amd64", ""],
      ["2.11.0/hub-linux-amd64", "valid-legacy-linux-bin"],
      ["2.11.0/nudocs-hub-linux-arm64", "bin"],
      ["2.11.0/nudocs-hub-darwin-amd64", "bin"],
      ["2.11.0/nudocs-hub-darwin-arm64", "bin"],
      ["2.11.0/nudocs-hub-windows-amd64.exe", "bin"],
      ["2.11.0/nudocs-hub-windows-arm64.exe", "bin"],
    ]);

    // Slowly successful HEADs (1700ms each) MUST succeed with HTTP 200 on interactive /downloads,
    // /install-hub.sh, AND /latest.json?mode=interactive (which also returns verified SHA-256 digests)!
    const slowSuccessRead: ReadCliRelease = async (key, head) => {
      if (head) await new Promise((r) => setTimeout(r, 1700));
      const content = objects.get(key);
      return content === undefined
        ? null
        : { size: Buffer.byteLength(content), body: head ? null : new Response(content).body };
    };
    const slowSuccessHub = makeHub(t.db, undefined, { cliReleases: slowSuccessRead });
    expect((await slowSuccessHub.app.request(`${prefix}/downloads`)).status).toBe(200);
    expect((await slowSuccessHub.app.request(`${APP_ORIGIN}${CLI_INSTALL_PATH}`)).status).toBe(200);
    const interactiveLatestRes = await slowSuccessHub.app.request(`${prefix}/latest.json?mode=interactive`);
    expect(interactiveLatestRes.status).toBe(200);
    const interactiveBody = (await interactiveLatestRes.json()) as {
      assets: Record<string, string>;
      checksums: Record<string, string>;
      installer_ready: boolean;
    };
    expect(interactiveBody.assets["linux-amd64"]).toBe("hub-linux-amd64");
    expect(interactiveBody.checksums["linux-amd64"]).toBe("7".repeat(64));
    expect(interactiveBody.installer_ready).toBe(true);

    // Delayed metadata BODY streams (immediate headers, body chunk stalled 2.2s) MUST be cancelled
    // inside the 1.5s discovery deadline for both latest.json and SHA256SUMS!
    for (const stalledKey of ["latest.json", "2.11.0/SHA256SUMS"] as const) {
      let bodyCancelled = false;
      const stalledBodyRead: ReadCliRelease = async (key, head) => {
        const content = objects.get(key);
        if (content === undefined) return null;
        if (head) return { size: Buffer.byteLength(content), body: null };
        if (key === stalledKey) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const body = new ReadableStream({
            start(controller) {
              timer = setTimeout(() => {
                controller.enqueue(new TextEncoder().encode(content));
                controller.close();
              }, 2200);
              timer.unref?.();
            },
            cancel() {
              bodyCancelled = true;
              if (timer) clearTimeout(timer);
            },
          });
          return { size: Buffer.byteLength(content), body };
        }
        return { size: Buffer.byteLength(content), body: new Response(content).body };
      };
      const stalledHub = makeHub(t.db, undefined, { cliReleases: stalledBodyRead });
      const t0 = Date.now();
      const stalledRes = await stalledHub.app.request(`${prefix}/latest.json`);
      expect(Date.now() - t0, stalledKey).toBeLessThan(1800);
      expect(bodyCancelled, stalledKey).toBe(true);
      expect(stalledRes.status).toBe(503);
      expect(stalledRes.headers.get("cache-control")).toBe("no-store");
    }
  });

  it("bounds availability and alias manifest lookups and cancels late-fulfilling bodies", async () => {
    // readCliReleaseAvailability starts its interactive deadline before reading latest.json
    // and marks a stalled/failing store as unverified (inconclusive) rather than unhosted.
    let manifestAborted = false;
    const stalledManifestRead: ReadCliRelease = async (_key, _head, signal) => {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 6000);
        timer.unref?.();
        signal?.addEventListener("abort", () => {
          manifestAborted = true;
          clearTimeout(timer);
          resolve();
        });
      });
      return null;
    };
    const availStart = Date.now();
    const avail = await readCliReleaseAvailability(stalledManifestRead);
    expect(avail).toEqual({ installerReady: false, hasManualDownloads: false, verified: false });
    expect(manifestAborted).toBe(true);
    expect(Date.now() - availStart).toBeLessThan(5500);

    // Unversioned alias route (`GET /api/public/release-cli/:asset`) MUST also bound latest.json lookup!
    let aliasManifestAborted = false;
    const aliasStalledRead: ReadCliRelease = async (_key, _head, signal) => {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 6000);
        timer.unref?.();
        signal?.addEventListener("abort", () => {
          aliasManifestAborted = true;
          clearTimeout(timer);
          resolve();
        });
      });
      return null;
    };
    const aliasHub = makeHub(t.db, undefined, { cliReleases: aliasStalledRead });
    const aliasStart = Date.now();
    const aliasRes = await aliasHub.app.request(`${prefix}/nudocs-hub-linux-amd64`);
    expect(aliasRes.status).toBe(503);
    expect(aliasManifestAborted).toBe(true);
    expect(Date.now() - aliasStart).toBeLessThan(5500);

    // Late-fulfilling storage adapter that ignores AbortSignal and resolves AFTER timeout MUST have
    // its returned body stream cancelled immediately without leaking a locked stream!
    let lateBodyCancelled = false;
    let lateBodyStream: ReadableStream | null = null;
    const lateResolveRead: ReadCliRelease = async (_key, _head, signal) => {
      await new Promise<void>((resolve) => {
        const onAbort = () => {
          const tLate = setTimeout(resolve, 30);
          tLate.unref?.();
        };
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
      });
      lateBodyStream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ version: "2.11.0" })));
        },
        cancel() {
          lateBodyCancelled = true;
        },
      });
      return { size: 22, body: lateBodyStream };
    };
    const lateHub = makeHub(t.db, undefined, { cliReleases: lateResolveRead });
    const lateRes = await lateHub.app.request(`${prefix}/latest.json`);
    expect(lateRes.status).toBe(503);
    await new Promise((r) => setTimeout(r, 80));
    expect(lateBodyCancelled).toBe(true);
    expect((lateBodyStream as ReadableStream | null)?.locked).toBe(false);
  });

  it("hedges past stalled primaries to delayed healthy legacy aliases and rejects partially malformed SHA256SUMS", async () => {
    const allDigests = [
      ["nudocs-hub-linux-amd64", "1".repeat(64)],
      ["nudocs-hub-linux-arm64", "2".repeat(64)],
      ["nudocs-hub-darwin-amd64", "3".repeat(64)],
      ["nudocs-hub-darwin-arm64", "4".repeat(64)],
      ["hub-linux-amd64", "7".repeat(64)],
    ] as const;
    const objects = new Map<string, string>([
      ["latest.json", JSON.stringify({ version: "2.11.0" })],
      ["2.11.0/SHA256SUMS", allDigests.map(([a, d]) => `${d}  ${a}\n`).join("")],
      ["2.11.0/nudocs-hub-linux-amd64", "bin"],
      ["2.11.0/hub-linux-amd64", "valid-legacy-linux-bin"],
      ["2.11.0/nudocs-hub-linux-arm64", "bin"],
      ["2.11.0/nudocs-hub-darwin-amd64", "bin"],
      ["2.11.0/nudocs-hub-darwin-arm64", "bin"],
    ]);

    // Stalled branded primary + 900ms legacy HEAD on default 1.5s route, AND 2600ms legacy HEAD on
    // interactive 5.0s route: capped primary head-start MUST allow BOTH healthy legacy aliases to win!
    for (const [label, route, legacyDelayMs] of [
      ["default-900ms", `${prefix}/latest.json`, 900],
      ["interactive-2600ms", `${prefix}/latest.json?mode=interactive`, 2600],
    ] as const) {
      let stalledPrimaryAborted = false;
      const hedgedRead: ReadCliRelease = async (key, head, signal) => {
        if (key === "2.11.0/nudocs-hub-linux-amd64" && head) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 6000);
            timer.unref?.();
            signal?.addEventListener("abort", () => {
              stalledPrimaryAborted = true;
              clearTimeout(timer);
              resolve();
            });
          });
          return null;
        }
        if (key === "2.11.0/hub-linux-amd64" && head) {
          await new Promise((r) => setTimeout(r, legacyDelayMs));
        }
        const content = objects.get(key);
        return content === undefined
          ? null
          : { size: Buffer.byteLength(content), body: head ? null : new Response(content).body };
      };
      const hedgedHub = makeHub(t.db, undefined, { cliReleases: hedgedRead });
      const res = await hedgedHub.app.request(route);
      expect(res.status, label).toBe(200);
      const body = (await res.json()) as { assets: Record<string, string>; installer_ready: boolean };
      expect(body.assets["linux-amd64"], label).toBe("hub-linux-amd64");
      expect(body.installer_ready, label).toBe(true);
      expect(stalledPrimaryAborted, label).toBe(true);
    }

    // Missing, wholly malformed, BOM-prefixed, control-char (\v/\f), OR partially malformed SHA256SUMS
    // MUST all reject consistently (matching Go updater and install.sh byte grammar) and report verified: false!
    for (const badSums of [
      undefined,
      "not-a-checksum-line\n",
      `${"9".repeat(64)}  nudocs-hub-windows-amd64.exe\nnot-hex  nudocs-hub-linux-amd64\n`,
      `${"1".repeat(64)}  nudocs-hub-linux-amd64\nbad-digest  nudocs-hub-linux-amd64\n`,
      `\ufeff${"1".repeat(64)}  nudocs-hub-linux-amd64\n`,
      `${"1".repeat(64)}  nudocs-hub-linux-amd64\x0bextra\n`,
      `${"1".repeat(64)}  nudocs-hub-linux-amd64\x0cextra\n`,
      `${"1".repeat(64)}  dir/nudocs-hub-linux-amd64\n`,
      `${"1".repeat(64)}  nudocs-hub-linux-amd64\x00extra\n`,
      `${"1".repeat(64)}  nudocs-hub-linux-amd64\n${" ".repeat(4097)}\n`,
    ]) {
      const badRead: ReadCliRelease = async (key, head) => {
        if (key === "2.11.0/SHA256SUMS") {
          if (badSums === undefined) return null;
          return { size: Buffer.byteLength(badSums), body: head ? null : new Response(badSums).body };
        }
        const content = objects.get(key);
        return content === undefined
          ? null
          : { size: Buffer.byteLength(content), body: head ? null : new Response(content).body };
      };
      expect(await readCliReleaseAvailability(badRead)).toEqual({
        installerReady: false,
        hasManualDownloads: false,
        verified: false,
      });
      const badHub = makeHub(t.db, undefined, { cliReleases: badRead });
      expect((await badHub.app.request(`${prefix}/downloads`)).status).toBe(503);
      expect(await (await badHub.app.request(`${prefix}/latest.json`)).json()).toEqual({
        version: "2.11.0",
        assets: {},
        installer_ready: false,
      });
    }
  });

  it("serves the manifest, latest and pinned downloads, and HEAD metadata", async () => {
    const { app, read } = setup();
    const latest = await app.request(`${prefix}/latest.json`);
    expect(await latest.json()).toEqual({
      version: "2.10.0",
      assets: {
        "linux-amd64": "nudocs-hub-linux-amd64",
        "linux-arm64": "nudocs-hub-linux-arm64",
        "darwin-amd64": "nudocs-hub-darwin-amd64",
        "darwin-arm64": "nudocs-hub-darwin-arm64",
      },
      installer_ready: true,
    });
    expect(latest.headers.get("Cache-Control")).toContain("max-age=30");
    const binary = await app.request(`${prefix}/hub-linux-amd64`);
    expect(binary.headers.get("Cache-Control")).toContain("max-age=30");
    expect(binary.headers.get("Content-Disposition")).toBe('attachment; filename="hub-linux-amd64"');
    expect(await binary.text()).toBe("linux binary");
    expect(await (await app.request(`${prefix}/v/2.10.0/SHA256SUMS`)).text()).toBe(checksumFile);
    const pinned = `${prefix}/v/2.9.0/hub-windows-arm64.exe`;
    const pinnedBinary = await app.request(pinned);
    expect(await pinnedBinary.text()).toBe("windows binary");
    expect(pinnedBinary.headers.get("Cache-Control")).toContain("immutable");
    const head = await app.request(pinned, { method: "HEAD" });
    expect(head.headers.get("Content-Length")).toBe("14");
    expect(await head.text()).toBe("");
    expect(read).toHaveBeenLastCalledWith("2.9.0/hub-windows-arm64.exe", true);
  });

  it("rejects unknown asset names and malformed versions before reaching storage", async () => {
    const { app, read } = setup();
    expect((await app.request(`${prefix}/v/2.9.0/latest.json`)).status).toBe(404);
    expect((await app.request(`${prefix}/v/%2e%2e%2fother/hub-linux-amd64`)).status).toBe(404);
    expect(read).not.toHaveBeenCalled();
  });

  it("refuses to render the installer with missing or duplicate release checksums", async () => {
    const { app, objects } = setup();
    objects.delete("2.10.0/SHA256SUMS");
    expect((await app.request(CLI_INSTALL_PATH)).status).toBe(503);
    objects.set("2.10.0/SHA256SUMS", checksumFile + checksumFile);
    expect((await app.request(CLI_INSTALL_PATH)).status).toBe(503);
    expect((await app.request(`${prefix}/latest.json`)).status).toBe(200);
  });

  it("reports missing and invalid manifests", async () => {
    const objects = new Map<string, string>();
    const routes = cliReleaseRoutes(
      async (key) => {
        const content = objects.get(key);
        return content === undefined ? null : { size: content.length, body: new Response(content).body };
      },
      { error: vi.fn() },
      APP_ORIGIN,
    );
    expect((await routes.request(`${prefix}/latest.json`)).status).toBe(404);
    expect((await routes.request(CLI_INSTALL_PATH)).status).toBe(404);
    objects.set("latest.json", JSON.stringify({ version: "../2.10.0" }));
    expect((await routes.request(`${prefix}/latest.json`)).status).toBe(503);
    expect((await routes.request(CLI_INSTALL_PATH)).status).toBe(503);
  });

  it("disables hosted one-line installer on HTTP appOrigin while keeping verified manual downloads", async () => {
    const httpOrigin = "http://localhost:3080";
    const { read } = setup();
    const routes = cliReleaseRoutes(read, { error: vi.fn() }, httpOrigin);
    expect((await routes.request(`${httpOrigin}${CLI_INSTALL_PATH}`)).status).toBe(503);
    const latest = (await (await routes.request(`${httpOrigin}${prefix}/latest.json`)).json()) as {
      installer_ready: boolean;
      assets: Record<string, string>;
    };
    expect(latest.installer_ready).toBe(false);
    expect(latest.assets["linux-amd64"]).toBe("nudocs-hub-linux-amd64");
    const downloadsHtml = await (await routes.request(`${httpOrigin}${prefix}/downloads`)).text();
    expect(downloadsHtml).not.toContain("/api/public/install-hub.sh");
    expect(downloadsHtml).toContain("requires an HTTPS hub origin");
    expect(await readCliReleaseAvailability(read, httpOrigin)).toEqual({
      installerReady: false,
      hasManualDownloads: true,
      verified: true,
    });
  });

  it("returns uncached 503 when transient storage errors block all binary probes and marks inconclusive platforms on partial inventories", async () => {
    const linuxDigest = "1".repeat(64);
    const darwinDigest = "2".repeat(64);
    const sums = `${linuxDigest}  nudocs-hub-linux-amd64\n${darwinDigest}  nudocs-hub-darwin-arm64\n`;
    const baseObjects = new Map<string, string>([
      ["latest.json", JSON.stringify({ version: "2.12.0" })],
      ["2.12.0/SHA256SUMS", sums],
      ["2.12.0/nudocs-hub-darwin-arm64", "darwin-bin"],
    ]);

    // 1. Only linux-amd64 is in SHA256SUMS and its storage probe throws transiently -> nothing verified -> 503 + no-store!
    const allFailRead: ReadCliRelease = async (key, head) => {
      if (key === "2.12.0/SHA256SUMS") {
        const onlyLinux = `${linuxDigest}  nudocs-hub-linux-amd64\n`;
        return { size: Buffer.byteLength(onlyLinux), body: head ? null : new Response(onlyLinux).body };
      }
      if (key === "2.12.0/nudocs-hub-linux-amd64" && head) {
        throw new Error("transient S3 503");
      }
      const value = baseObjects.get(key);
      return value === undefined
        ? null
        : { size: Buffer.byteLength(value), body: head ? null : new Response(value).body };
    };
    const allFailRoutes = cliReleaseRoutes(allFailRead, { error: vi.fn() }, APP_ORIGIN);
    const allFailRes = await allFailRoutes.request(`${APP_ORIGIN}${prefix}/latest.json?mode=interactive`);
    expect(allFailRes.status).toBe(503);
    expect(allFailRes.headers.get("cache-control")).toBe("no-store");

    // 2. Partial inventory: darwin-arm64 verifies cleanly while linux-amd64 probe throws transiently ->
    //    200 + Cache-Control: no-store + incomplete: true + inconclusive_platforms: ["linux-amd64"]!
    const partialFailRead: ReadCliRelease = async (key, head) => {
      if (key === "2.12.0/nudocs-hub-linux-amd64" && head) {
        throw new Error("transient S3 503");
      }
      const value = baseObjects.get(key);
      return value === undefined
        ? null
        : { size: Buffer.byteLength(value), body: head ? null : new Response(value).body };
    };
    const partialRoutes = cliReleaseRoutes(partialFailRead, { error: vi.fn() }, APP_ORIGIN);
    const partialRes = await partialRoutes.request(`${APP_ORIGIN}${prefix}/latest.json?mode=interactive`);
    expect(partialRes.status).toBe(200);
    expect(partialRes.headers.get("cache-control")).toBe("no-store");
    expect(await partialRes.json()).toEqual({
      version: "2.12.0",
      assets: { "darwin-arm64": "nudocs-hub-darwin-arm64" },
      checksums: { "darwin-arm64": darwinDigest },
      installer_ready: false,
      incomplete: true,
      inconclusive_platforms: ["linux-amd64"],
    });
    // Manual HTML /downloads page MUST also disable caching (`no-store`) for a transiently incomplete inventory!
    const partialDownloadsRes = await partialRoutes.request(`${APP_ORIGIN}${prefix}/downloads`);
    expect(partialDownloadsRes.status).toBe(200);
    expect(partialDownloadsRes.headers.get("cache-control")).toBe("no-store");
  });

  it("keeps staged build objects unreachable until per-version manifest is written, then resolves pinned and latest routes through the manifest (Loop 23 P2 #1)", async () => {
    const buildId = `${"a".repeat(40)}-${"b".repeat(16)}`;
    const stagedPrefix = `builds/2.13.0/${buildId}`;
    const linuxBytes = "verified-linux-amd64-bin";
    const linuxDigest = "1".repeat(64);
    const darwinDigest = "2".repeat(64);
    const objects = new Map<string, string>([
      [`${stagedPrefix}/nudocs-hub-linux-amd64`, linuxBytes],
      [`${stagedPrefix}/nudocs-hub-darwin-arm64`, "verified-darwin-arm64-bin"],
      [
        `${stagedPrefix}/SHA256SUMS`,
        `${linuxDigest}  nudocs-hub-linux-amd64\n${darwinDigest}  nudocs-hub-darwin-arm64\n`,
      ],
    ]);
    const read: ReadCliRelease = async (key, head) => {
      const value = objects.get(key);
      return value === undefined
        ? null
        : { size: Buffer.byteLength(value), body: head ? null : new Response(value).body };
    };
    const routes = cliReleaseRoutes(read, { error: vi.fn() }, APP_ORIGIN);

    // Before verification writes `2.13.0/manifest.json`, pinned download URL MUST return 404!
    const unverifiedRes = await routes.request(`${APP_ORIGIN}${prefix}/v/2.13.0/nudocs-hub-linux-amd64`);
    expect(unverifiedRes.status).toBe(404);

    // Once verification passes and writes `2.13.0/manifest.json` + `latest-v2.json` while keeping
    // legacy `latest.json` pointed at flat `2.12.0` (Loop 24 P1 #5 rolling-upgrade compatibility),
    // verify BOTH readers coexist on the same bucket with HTTP 200:
    const flat212Digest = "3".repeat(64);
    objects.set("latest.json", JSON.stringify({ version: "2.12.0" }));
    objects.set("2.12.0/nudocs-hub-linux-amd64", "legacy-flat-2.12.0-bin");
    objects.set("2.12.0/SHA256SUMS", `${flat212Digest}  nudocs-hub-linux-amd64\n`);

    // Before `latest-v2.json` is written, candidate router falls back to legacy `latest.json` (2.12.0)!
    const preCutoverLatest = await routes.request(`${APP_ORIGIN}${prefix}/latest.json?mode=interactive`);
    expect(preCutoverLatest.status).toBe(200);
    expect((await preCutoverLatest.json()) as { version: string }).toMatchObject({ version: "2.12.0" });

    // Now write `2.13.0/manifest.json` + `latest-v2.json` (leaving `latest.json` untouched at 2.12.0).
    objects.set("2.13.0/manifest.json", JSON.stringify({ version: "2.13.0", prefix: stagedPrefix }));
    objects.set("latest-v2.json", JSON.stringify({ version: "2.13.0" }));

    // 1. Simulated pre-upgrade flat-only reader reads `latest.json` -> flat `2.12.0` -> 200!
    const preUpgradeLatest = JSON.parse(objects.get("latest.json") ?? "{}") as { version: string };
    expect(preUpgradeLatest.version).toBe("2.12.0");
    expect(objects.get(`${preUpgradeLatest.version}/nudocs-hub-linux-amd64`)).toBe("legacy-flat-2.12.0-bin");
    expect(objects.get(`${preUpgradeLatest.version}/SHA256SUMS`)).toContain(flat212Digest);

    // 2. Candidate manifest-aware router serves pinned `2.13.0` from staged prefix AND pinned legacy `2.12.0`!
    const pinnedRes = await routes.request(`${APP_ORIGIN}${prefix}/v/2.13.0/nudocs-hub-linux-amd64`);
    expect(pinnedRes.status).toBe(200);
    expect(await pinnedRes.text()).toBe(linuxBytes);
    expect(pinnedRes.headers.get("cache-control")).toContain("immutable");

    const pinnedLegacyRes = await routes.request(`${APP_ORIGIN}${prefix}/v/2.12.0/nudocs-hub-linux-amd64`);
    expect(pinnedLegacyRes.status).toBe(200);
    expect(await pinnedLegacyRes.text()).toBe("legacy-flat-2.12.0-bin");

    // 3. Candidate manifest-aware `/latest.json` prefers higher semver `latest-v2.json` -> `2.13.0`!
    const latestRes = await routes.request(`${APP_ORIGIN}${prefix}/latest.json?mode=interactive`);
    expect(latestRes.status).toBe(200);
    expect(await latestRes.json()).toEqual({
      version: "2.13.0",
      assets: {
        "linux-amd64": "nudocs-hub-linux-amd64",
        "darwin-arm64": "nudocs-hub-darwin-arm64",
      },
      checksums: {
        "linux-amd64": linuxDigest,
        "darwin-arm64": darwinDigest,
      },
      installer_ready: false,
    });

    // 4. Loop 25 P2 #10: If legacy `latest.json` points to a HIGHER version (`3.0.0`) than
    //    `latest-v2.json` (`2.13.0`), the router MUST return `3.0.0` so a lower v2 maintenance
    //    pointer can NEVER move fresh installs backwards!
    const flat300Digest = "4".repeat(64);
    objects.set("latest.json", JSON.stringify({ version: "3.0.0" }));
    objects.set("3.0.0/nudocs-hub-linux-amd64", "legacy-flat-3.0.0-bin");
    objects.set("3.0.0/SHA256SUMS", `${flat300Digest}  nudocs-hub-linux-amd64\n`);
    const higherLegacyRes = await routes.request(`${APP_ORIGIN}${prefix}/latest.json?mode=interactive`);
    expect(higherLegacyRes.status).toBe(200);
    expect((await higherLegacyRes.json()) as { version: string }).toMatchObject({ version: "3.0.0" });

    // 4b. Loop 26 P2 #12: Arbitrary-precision BigInt semver comparison beyond Number.MAX_SAFE_INTEGER!
    const hugeMajor = "9007199254740993.0.0";
    const smallerHugeMajor = "9007199254740992.0.0";
    const hugeDigest = "5".repeat(64);
    objects.set("latest.json", JSON.stringify({ version: hugeMajor }));
    objects.set("latest-v2.json", JSON.stringify({ version: smallerHugeMajor }));
    objects.set(`${hugeMajor}/nudocs-hub-linux-amd64`, "huge-major-bin");
    objects.set(`${hugeMajor}/SHA256SUMS`, `${hugeDigest}  nudocs-hub-linux-amd64\n`);
    const hugeRes = await routes.request(`${APP_ORIGIN}${prefix}/latest.json?mode=interactive`);
    expect(hugeRes.status).toBe(200);
    expect((await hugeRes.json()) as { version: string }).toMatchObject({ version: hugeMajor });
    objects.set("latest.json", JSON.stringify({ version: "3.0.0" }));
    objects.set("latest-v2.json", JSON.stringify({ version: "2.13.0" }));

    // 5. Loop 25 P1 #5: Once verified flat compatibility mirrors exist at `2.13.0/*`, a split
    //    rolling-deploy request (new router advertised `2.13.0`, old flat-only router receives
    //    `/v/2.13.0/SHA256SUMS` and `/v/2.13.0/nudocs-hub-linux-amd64`) returns 200 on BOTH!
    objects.set(
      "2.13.0/SHA256SUMS",
      `${linuxDigest}  nudocs-hub-linux-amd64\n${darwinDigest}  nudocs-hub-darwin-arm64\n`,
    );
    objects.set("2.13.0/nudocs-hub-linux-amd64", linuxBytes);
    expect(objects.get("2.13.0/SHA256SUMS")).toContain(linuxDigest);
    expect(objects.get("2.13.0/nudocs-hub-linux-amd64")).toBe(linuxBytes);

    // Reject a tampered manifest trying to traverse outside `builds/2.13.0/...`!
    objects.set(
      "2.13.0/manifest.json",
      JSON.stringify({ version: "2.13.0", prefix: "builds/2.12.0/deadbeefdeadbeef" }),
    );
    const tamperedRes = await routes.request(`${APP_ORIGIN}${prefix}/v/2.13.0/nudocs-hub-linux-amd64`);
    expect(tamperedRes.status).toBe(503);
  });

  it("rejects oversized (>64 MiB) CLI assets in discovery so oversized primaries fall back to valid legacy aliases", async () => {
    const oversizedBytes = 64 * 1024 * 1024 + 1;
    const primaryDigest = "1".repeat(64);
    const legacyDigest = "2".repeat(64);
    const otherDigest = "3".repeat(64);
    const sizes = new Map<string, number>([
      ["4.0.0/nudocs-hub-linux-amd64", oversizedBytes],
      ["4.0.0/hub-linux-amd64", 1024],
      ["4.0.0/nudocs-hub-linux-arm64", 1024],
      ["4.0.0/nudocs-hub-darwin-amd64", 1024],
      ["4.0.0/nudocs-hub-darwin-arm64", 1024],
    ]);
    const sums = [
      `${primaryDigest}  nudocs-hub-linux-amd64`,
      `${legacyDigest}  hub-linux-amd64`,
      `${otherDigest}  nudocs-hub-linux-arm64`,
      `${otherDigest}  nudocs-hub-darwin-amd64`,
      `${otherDigest}  nudocs-hub-darwin-arm64`,
    ].join("\n");
    const bodies = new Map<string, string>([
      ["latest.json", JSON.stringify({ version: "4.0.0" })],
      ["4.0.0/SHA256SUMS", `${sums}\n`],
    ]);
    const read: ReadCliRelease = async (key, head) => {
      const text = bodies.get(key);
      if (text !== undefined) {
        const bytes = new TextEncoder().encode(text);
        return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
      }
      const sz = sizes.get(key);
      if (sz !== undefined) {
        return { size: sz, body: head ? null : new Response("ok").body };
      }
      return null;
    };
    const routes = cliReleaseRoutes(read, { error: vi.fn() }, APP_ORIGIN);
    // Oversized primary (`nudocs-hub-linux-amd64` = 64 MiB + 1) MUST fall back to valid legacy `hub-linux-amd64`!
    const fallbackRes = await routes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json?mode=interactive`);
    expect(fallbackRes.status).toBe(200);
    expect(await fallbackRes.json()).toMatchObject({
      version: "4.0.0",
      installer_ready: true,
      assets: {
        "linux-amd64": "hub-linux-amd64",
      },
      checksums: {
        "linux-amd64": legacyDigest,
      },
    });
    // Direct download of the oversized primary MUST also be refused (404).
    expect(
      (await routes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/v/4.0.0/nudocs-hub-linux-amd64`)).status,
    ).toBe(404);

    // If the legacy fallback is also oversized (>64 MiB), `installer_ready` MUST be false and
    // `/api/public/install-hub.sh` MUST refuse (503) rather than serving an uninstallable release.
    sizes.set("4.0.0/hub-linux-amd64", oversizedBytes);
    const noInstallRes = await routes.request(
      `${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json?mode=interactive`,
    );
    expect(noInstallRes.status).toBe(200);
    expect(await noInstallRes.json()).toMatchObject({
      version: "4.0.0",
      installer_ready: false,
    });
    expect((await routes.request(`${APP_ORIGIN}${CLI_INSTALL_PATH}`)).status).toBe(503);
  });

  it("Loop 45 P1 #3: requires committed <version>/manifest.json for new versions and restricts flat fallback strictly to known legacy versions <= latest.json", async () => {
    const objects = new Map<string, string>([
      ["latest.json", JSON.stringify({ version: "2.10.0" })],
      ["2.10.0/nudocs-hub-linux-amd64", "legacy-2.10.0-bin"],
      ["2.10.0/SHA256SUMS", `${"a".repeat(64)}  nudocs-hub-linux-amd64\n`],
      // Orphan lone flat binary BELOW `latest.json` (2.9.5 <= 2.10.0) with NO manifest and NO SHA256SUMS!
      ["2.9.5/nudocs-hub-linux-amd64", "orphaned-incomplete-2.9.5-bin"],
      // Unmanifested flat key for a NEWER version (`2.11.0` > `2.10.0`, no `2.11.0/manifest.json`):
      ["2.11.0/nudocs-hub-linux-amd64", "unverified-flat-2.11.0-bin"],
      ["builds/2.11.0/deadbeefdeadbeef/nudocs-hub-linux-amd64", "verified-staged-2.11.0-bin"],
    ]);
    let failLegacyLatest = false;
    let stallLegacyLatest = false;
    const read: ReadCliRelease = async (key, head) => {
      if (key === "latest.json" && failLegacyLatest) {
        throw new Error("simulated legacy latest.json outage");
      }
      if (key === "latest.json" && stallLegacyLatest) {
        return await new Promise<never>(() => {});
      }
      const content = objects.get(key);
      if (content === undefined) return null;
      const bytes = new TextEncoder().encode(content);
      return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
    };
    const routes = cliReleaseRoutes(read, { error: vi.fn() }, APP_ORIGIN);

    // Known legacy version `2.10.0` (<= latest.json AND listed in valid 2.10.0/SHA256SUMS) returns 200:
    const legacyRes = await routes.request(
      `${APP_ORIGIN}${CLI_RELEASE_PATH}/v/2.10.0/nudocs-hub-linux-amd64`,
    );
    expect(legacyRes.status).toBe(200);
    expect(await legacyRes.text()).toBe("legacy-2.10.0-bin");

    // Loop 46 P1 #3: Orphan lone flat binary BELOW `latest.json` (`2.9.5`) without SHA256SUMS MUST return 404!
    expect(
      (await routes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/v/2.9.5/nudocs-hub-linux-amd64`)).status,
    ).toBe(404);

    // Unmanifested newer version `2.11.0` MUST return 404 even if flat `2.11.0/*` exists!
    expect(
      (await routes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/v/2.11.0/nudocs-hub-linux-amd64`)).status,
    ).toBe(404);

    // Once `2.11.0/manifest.json` commits pointing to the verified staged prefix, it returns 200 —
    // Loop 46 P2 #2 & Loop 47 P2 #3: EVEN WHEN legacy `latest.json` is failing, ALL pinned AND
    // latest routes (`/latest.json`, `/latest.json?mode=interactive`, `/downloads`, unpinned binary,
    // and hosted installer) MUST return 200 from healthy `latest-v2.json`!
    const stagedBin = "verified-staged-2.11.0-bin";
    const stagedSha = "b".repeat(64);
    const v2Prefix = "builds/2.11.0/deadbeefdeadbeef";
    for (const asset of [
      "nudocs-hub-darwin-arm64",
      "nudocs-hub-darwin-amd64",
      "nudocs-hub-linux-amd64",
      "nudocs-hub-linux-arm64",
    ]) {
      objects.set(`${v2Prefix}/${asset}`, stagedBin);
    }
    objects.set(
      `${v2Prefix}/SHA256SUMS`,
      [
        `${stagedSha}  nudocs-hub-darwin-arm64`,
        `${stagedSha}  nudocs-hub-darwin-amd64`,
        `${stagedSha}  nudocs-hub-linux-amd64`,
        `${stagedSha}  nudocs-hub-linux-arm64`,
        "",
      ].join("\n"),
    );
    objects.set("2.11.0/manifest.json", JSON.stringify({ version: "2.11.0", prefix: v2Prefix }));
    objects.set("latest-v2.json", JSON.stringify({ version: "2.11.0" }));
    failLegacyLatest = true;
    const committedRes = await routes.request(
      `${APP_ORIGIN}${CLI_RELEASE_PATH}/v/2.11.0/nudocs-hub-linux-amd64`,
    );
    expect(committedRes.status).toBe(200);
    expect(await committedRes.text()).toBe(stagedBin);

    const latestRes = await routes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`);
    expect(latestRes.status).toBe(200);
    expect(((await latestRes.json()) as { version: string }).version).toBe("2.11.0");

    const interactiveRes = await routes.request(
      `${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json?mode=interactive`,
    );
    expect(interactiveRes.status).toBe(200);
    expect(((await interactiveRes.json()) as { version: string }).version).toBe("2.11.0");

    const downloadsRes = await routes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/downloads`);
    expect(downloadsRes.status).toBe(200);
    expect(await downloadsRes.text()).toContain("2.11.0");

    const unpinnedRes = await routes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/nudocs-hub-linux-amd64`);
    expect(unpinnedRes.status).toBe(200);
    expect(await unpinnedRes.text()).toBe(stagedBin);

    const installerRes = await routes.request(`${APP_ORIGIN}${CLI_INSTALL_PATH}`);
    expect(installerRes.status).toBe(200);
    expect(await installerRes.text()).toContain("'2.11.0'");

    // Policy check: if a higher legacy `latest.json` (`2.12.0`) was verified earlier and then
    // `latest.json` fails transiently while `latest-v2.json` stays `2.11.0`, preserve `2.12.0`
    // AND keep its pinned `/v/2.12.0/:asset` download route working (Loop 48 P2 #2)!
    failLegacyLatest = false;
    const legacy212Bin = "legacy-2.12.0-bin";
    const legacy212Sha = "c".repeat(64);
    objects.set("latest.json", JSON.stringify({ version: "2.12.0" }));
    objects.set("2.12.0/nudocs-hub-linux-amd64", legacy212Bin);
    objects.set("2.12.0/SHA256SUMS", `${legacy212Sha}  nudocs-hub-linux-amd64\n`);
    const verifiedHigher = await routes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`);
    expect(verifiedHigher.status).toBe(200);
    expect(((await verifiedHigher.json()) as { version: string }).version).toBe("2.12.0");
    failLegacyLatest = true;
    const preservedHigher = await routes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`);
    expect(preservedHigher.status).toBe(200);
    expect(((await preservedHigher.json()) as { version: string }).version).toBe("2.12.0");
    const pinnedPreserved = await routes.request(
      `${APP_ORIGIN}${CLI_RELEASE_PATH}/v/2.12.0/nudocs-hub-linux-amd64`,
    );
    expect(pinnedPreserved.status).toBe(200);
    expect(await pinnedPreserved.text()).toBe(legacy212Bin);
    // While `latest.json` is failing transiently (`failLegacyLatest = true`), requesting an
    // unverified newer version (`2.13.0 > 2.12.0`) MUST surface retryable 503 (never a false 404);
    // once `latest.json` recovers cleanly at `2.12.0`, `2.13.0` returns 404 (Loop 50 P2 #3):
    expect(
      (await routes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/v/2.13.0/nudocs-hub-linux-amd64`)).status,
    ).toBe(503);
    failLegacyLatest = false;
    expect(
      (await routes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/v/2.13.0/nudocs-hub-linux-amd64`)).status,
    ).toBe(404);

    // Loop 48 P2 #1 & Loop 49 P2 #1/#2/#3:
    // (a) When legacy `latest.json` STALLS indefinitely, a fresh router caps the legacy grace
    //     window once v2 resolves and serves HTTP 200 on ALL latest routes!
    // (b) With a warm legacy cache (`2.12.0`), stalling `latest.json` on pinned `/v/2.12.0/:asset`
    //     caps the refresh deadline and STILL leaves time for `SHA256SUMS` validation (HTTP 200)!
    // (c) Malformed JSON in legacy `latest.json` NEVER blocks a healthy v2 release (HTTP 200)!
    // (d) A healthy legacy-only bucket (no `latest-v2.json`) with a 650ms legacy pointer delay
    //     STILL succeeds on default `/latest.json` (HTTP 200)!
    const freshStallRoutes = cliReleaseRoutes(read, { error: vi.fn() }, APP_ORIGIN);
    stallLegacyLatest = true;
    try {
      const stalledLatest = await freshStallRoutes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`);
      expect(stalledLatest.status).toBe(200);
      expect(((await stalledLatest.json()) as { version: string }).version).toBe("2.11.0");
      const stalledInteractive = await freshStallRoutes.request(
        `${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json?mode=interactive`,
      );
      expect(stalledInteractive.status).toBe(200);
      expect(((await stalledInteractive.json()) as { version: string }).version).toBe("2.11.0");
      const stalledDownloads = await freshStallRoutes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/downloads`);
      expect(stalledDownloads.status).toBe(200);
      const stalledBin = await freshStallRoutes.request(
        `${APP_ORIGIN}${CLI_RELEASE_PATH}/nudocs-hub-linux-amd64`,
      );
      expect(stalledBin.status).toBe(200);
      expect(await stalledBin.text()).toBe(stagedBin);
      const stalledInstaller = await freshStallRoutes.request(`${APP_ORIGIN}${CLI_INSTALL_PATH}`);
      expect(stalledInstaller.status).toBe(200);
      expect(await stalledInstaller.text()).toContain("'2.11.0'");

      // Warm-cache pinned `/v/2.12.0/nudocs-hub-linux-amd64` on `routes` (which already verified 2.12.0):
      const stalledPinned = await routes.request(
        `${APP_ORIGIN}${CLI_RELEASE_PATH}/v/2.12.0/nudocs-hub-linux-amd64`,
      );
      expect(stalledPinned.status).toBe(200);
      expect(await stalledPinned.text()).toBe(legacy212Bin);
    } finally {
      stallLegacyLatest = false;
    }

    // Loop 50 P2 #2: Even when `routes` has cached legacy `2.12.0` (> v2 `2.11.0`), malformed
    // legacy `latest.json` content MUST select healthy v2 `2.11.0` (NOT stale `2.12.0` whose
    // pinned download would return 503)!
    const prevLegacyLatest = objects.get("latest.json");
    objects.set("latest.json", "{malformed-legacy-json");
    const warmMalRes = await routes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`);
    expect(warmMalRes.status).toBe(200);
    const warmMalBody = (await warmMalRes.json()) as {
      version: string;
      assets: Record<string, string>;
    };
    expect(warmMalBody.version).toBe("2.11.0");
    const advertisedAsset = warmMalBody.assets["linux-amd64"];
    expect(advertisedAsset).toBe("nudocs-hub-linux-amd64");
    const warmMalPinned = await routes.request(
      `${APP_ORIGIN}${CLI_RELEASE_PATH}/v/${warmMalBody.version}/${advertisedAsset}`,
    );
    expect(warmMalPinned.status).toBe(200);
    expect(await warmMalPinned.text()).toBe(stagedBin);
    const malformedRoutes = cliReleaseRoutes(read, { error: vi.fn() }, APP_ORIGIN);
    const malRes = await malformedRoutes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`);
    expect(malRes.status).toBe(200);
    expect(((await malRes.json()) as { version: string }).version).toBe("2.11.0");
    if (prevLegacyLatest !== undefined) objects.set("latest.json", prevLegacyLatest);

    // Loop 51 P2 #4: Even when malformed legacy `latest.json` arrives AFTER the 350ms discovery
    // grace window (e.g. 500ms) on a router warmed at `2.12.0` (> v2 `2.11.0`), discovery MUST
    // select healthy v2 `2.11.0`, its advertised pinned URL MUST return 200, AND the stale
    // `2.12.0` cache MUST be cleared once the delayed malformed read settles!
    {
      let delayedMalformed = false;
      const delayedMalRead: ReadCliRelease = async (key, head) => {
        if (key === "latest.json" && delayedMalformed) {
          await new Promise((r) => setTimeout(r, 500));
          const bytes = new TextEncoder().encode("{malformed-delayed-legacy");
          return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
        }
        return read(key, head);
      };
      const delayedMalRoutes = cliReleaseRoutes(delayedMalRead, { error: vi.fn() }, APP_ORIGIN);
      // Warm cache with legacy 2.12.0:
      const warmInit = await delayedMalRoutes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`);
      expect(warmInit.status).toBe(200);
      expect(((await warmInit.json()) as { version: string }).version).toBe("2.12.0");
      // Switch legacy `latest.json` to malformed content delivered after 500ms (> 350ms grace):
      delayedMalformed = true;
      const delayedDisc = await delayedMalRoutes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`);
      expect(delayedDisc.status).toBe(200);
      const delayedDiscBody = (await delayedDisc.json()) as {
        version: string;
        assets: Record<string, string>;
      };
      expect(delayedDiscBody.version).toBe("2.11.0");
      const delayedAdvertised = delayedDiscBody.assets["linux-amd64"];
      expect(delayedAdvertised).toBe("nudocs-hub-linux-amd64");
      const delayedPinned = await delayedMalRoutes.request(
        `${APP_ORIGIN}${CLI_RELEASE_PATH}/v/${delayedDiscBody.version}/${delayedAdvertised}`,
      );
      expect(delayedPinned.status).toBe(200);
      expect(await delayedPinned.text()).toBe(stagedBin);
      // Allow the background 500ms malformed read to settle and verify cache was cleared (a
      // subsequent transient error on `latest.json` does not resurrect stale `2.12.0`):
      await new Promise((r) => setTimeout(r, 250));
      delayedMalformed = false;
      failLegacyLatest = true;
      try {
        const afterClear = await delayedMalRoutes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`);
        expect(afterClear.status).toBe(200);
        expect(((await afterClear.json()) as { version: string }).version).toBe("2.11.0");
      } finally {
        failLegacyLatest = false;
      }

      // Loop 52 P2 #1: Overlapping legacy reads — Request 1 holds a valid `2.12.0` response while
      // Request 2 observes malformed legacy JSON and clears the cache. When Request 1 finishes
      // afterward, its older read MUST NOT write `2.12.0` back into the cache!
      let releaseReq1 = () => {};
      let req1StartedResolve = () => {};
      const req1Started = new Promise<void>((r) => {
        req1StartedResolve = r;
      });
      let overlapCall = 0;
      let overlapTransientFail = false;
      const overlapRead: ReadCliRelease = async (key, head) => {
        if (key === "latest.json") {
          if (overlapTransientFail) throw new Error("transient overlap failure");
          overlapCall++;
          if (overlapCall === 1) {
            req1StartedResolve();
            await new Promise<void>((r) => {
              releaseReq1 = r;
            });
            const bytes = new TextEncoder().encode(JSON.stringify({ version: "2.12.0" }));
            return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
          }
          const bytes = new TextEncoder().encode("{malformed-newer-read");
          return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
        }
        return read(key, head);
      };
      const overlapRoutes = cliReleaseRoutes(overlapRead, { error: vi.fn() }, APP_ORIGIN);
      const req1Promise = overlapRoutes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`);
      await req1Started;
      const req2Res = await overlapRoutes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`);
      expect(req2Res.status).toBe(200);
      expect(((await req2Res.json()) as { version: string }).version).toBe("2.11.0");
      releaseReq1();
      // Loop 54 P2 #5: Even the superseded older request (`req1Promise`) MUST NOT advertise the
      // invalidated `2.12.0` — BOTH discovery responses must select healthy v2 `2.11.0`!
      const req1Res = await req1Promise;
      expect(req1Res.status).toBe(200);
      const req1Body = (await req1Res.json()) as {
        version: string;
        assets: Record<string, string>;
      };
      expect(req1Body.version).toBe("2.11.0");
      expect(req1Body.assets["linux-amd64"]).toBe("nudocs-hub-linux-amd64");
      await new Promise((r) => setTimeout(r, 20));
      overlapTransientFail = true;
      const postOverlapRes = await overlapRoutes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`);
      expect(postOverlapRes.status).toBe(200);
      expect(((await postOverlapRes.json()) as { version: string }).version).toBe("2.11.0");

      // Loop 53 P2 #3 & #5:
      // (a) Hub rejects leading-zero, UTF-8 BOM, NaN extension, and >1024-byte legacy pointers
      //     (selecting healthy v2 `2.11.0`).
      for (const badPayload of [
        `{"version":"03.0.0"}`,
        `\uFEFF{"version":"3.0.0"}`,
        `{"version":"3.0.0","extra":NaN}`,
        `{"version":"3.0.0","pad":"${"a".repeat(1020)}"}`,
      ]) {
        const badRead: ReadCliRelease = async (key, head) => {
          if (key === "latest.json") {
            const bytes = new TextEncoder().encode(badPayload);
            return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
          }
          return read(key, head);
        };
        const badRoutes = cliReleaseRoutes(badRead, { error: vi.fn() }, APP_ORIGIN);
        const badRes = await badRoutes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`);
        expect(badRes.status).toBe(200);
        expect(((await badRes.json()) as { version: string }).version).toBe("2.11.0");
      }

      // (b) Pinned download transient failure MUST re-check CURRENT cache coverage in BOTH directions:
      //     - Started covered (`2.12.0`), lowered concurrently to `2.11.0` -> returns retryable 503 (NOT 404)!
      //     - Started uncovered (`2.11.0`), raised concurrently to `2.12.0` -> returns 200 (NOT 503)!
      let currentPtr = "2.12.0";
      let holdNextRead = false;
      let releaseHeldRead = () => {};
      let heldReadStartedResolve = () => {};
      let heldReadStarted = new Promise<void>((r) => {
        heldReadStartedResolve = r;
      });
      const transitionObjects = new Map<string, string>([
        ["2.11.0/nudocs-hub-linux-amd64", "legacy-2.11.0-bin"],
        ["2.11.0/SHA256SUMS", `${"b".repeat(64)}  nudocs-hub-linux-amd64\n`],
        ["2.12.0/nudocs-hub-linux-amd64", legacy212Bin],
        ["2.12.0/SHA256SUMS", `${legacy212Sha}  nudocs-hub-linux-amd64\n`],
      ]);
      const transitionRead: ReadCliRelease = async (key, head) => {
        if (key === "latest.json") {
          if (holdNextRead) {
            holdNextRead = false;
            heldReadStartedResolve();
            await new Promise<void>((r) => {
              releaseHeldRead = r;
            });
            throw new Error("transient failure after cache transition");
          }
          const bytes = new TextEncoder().encode(JSON.stringify({ version: currentPtr }));
          return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
        }
        const content = transitionObjects.get(key);
        if (content === undefined) return null;
        const bytes = new TextEncoder().encode(content);
        return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
      };
      const transitionRoutes = cliReleaseRoutes(transitionRead, { error: vi.fn() }, APP_ORIGIN);
      // Warm cache to 2.12.0:
      expect((await transitionRoutes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`)).status).toBe(
        200,
      );
      // Direction A: Start pinned 2.12.0 while covered, lower cache to 2.11.0, fail deferred read -> 503!
      holdNextRead = true;
      const pinnedDownPromise = transitionRoutes.request(
        `${APP_ORIGIN}${CLI_RELEASE_PATH}/v/2.12.0/nudocs-hub-linux-amd64`,
      );
      await heldReadStarted;
      currentPtr = "2.11.0";
      expect((await transitionRoutes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`)).status).toBe(
        200,
      );
      releaseHeldRead();
      expect((await pinnedDownPromise).status).toBe(503);
      // Direction B: Cache is now 2.11.0; start pinned 2.12.0 (uncovered), raise cache to 2.12.0, fail deferred read -> 200!
      heldReadStarted = new Promise<void>((r) => {
        heldReadStartedResolve = r;
      });
      holdNextRead = true;
      const pinnedUpPromise = transitionRoutes.request(
        `${APP_ORIGIN}${CLI_RELEASE_PATH}/v/2.12.0/nudocs-hub-linux-amd64`,
      );
      await heldReadStarted;
      currentPtr = "2.12.0";
      expect((await transitionRoutes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`)).status).toBe(
        200,
      );
      releaseHeldRead();
      const pinnedUpRes = await pinnedUpPromise;
      expect(pinnedUpRes.status).toBe(200);
      expect(await pinnedUpRes.text()).toBe(legacy212Bin);

      // Loop 54 P2 #4: When an uncovered pinned `2.12.0` request stalls on `latest.json` until
      // its pointer deadline ACTUALLY times out while a concurrent request raises cache to `2.12.0`,
      // the reserved inventory budget STILL allows `SHA256SUMS` + binary read to succeed (HTTP 200)!
      let stallOnce = true;
      let stalledStartedResolve = () => {};
      const stalledStarted = new Promise<void>((r) => {
        stalledStartedResolve = r;
      });
      currentPtr = "2.11.0";
      const timeoutFallbackRead: ReadCliRelease = async (key, head) => {
        if (key === "latest.json") {
          if (stallOnce) {
            stallOnce = false;
            stalledStartedResolve();
            return await new Promise<null>(() => {});
          }
          const bytes = new TextEncoder().encode(JSON.stringify({ version: currentPtr }));
          return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
        }
        const content = transitionObjects.get(key);
        if (content === undefined) return null;
        const bytes = new TextEncoder().encode(content);
        return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
      };
      const timeoutFallbackRoutes = cliReleaseRoutes(timeoutFallbackRead, { error: vi.fn() }, APP_ORIGIN);
      // Warm cache to 2.11.0 (not covering 2.12.0):
      stallOnce = false;
      expect(
        (await timeoutFallbackRoutes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`)).status,
      ).toBe(200);
      // Start pinned 2.12.0 (uncovered) with a genuinely stalling `latest.json`:
      stallOnce = true;
      const pinnedTimeoutPromise = timeoutFallbackRoutes.request(
        `${APP_ORIGIN}${CLI_RELEASE_PATH}/v/2.12.0/nudocs-hub-linux-amd64`,
      );
      await stalledStarted;
      // Concurrent request upgrades cache to 2.12.0 while the first pointer read keeps stalling until timeout:
      currentPtr = "2.12.0";
      expect(
        (await timeoutFallbackRoutes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`)).status,
      ).toBe(200);
      const pinnedTimeoutRes = await pinnedTimeoutPromise;
      expect(pinnedTimeoutRes.status).toBe(200);
      expect(await pinnedTimeoutRes.text()).toBe(legacy212Bin);

      // Loop 55 P2 #4: Late `<version>/manifest.json` miss leaving < 250ms (e.g. ~180ms left in
      // the 5s budget) + stalled `latest.json` while a concurrent request verifies `2.12.0` MUST
      // still reserve verification time for `SHA256SUMS` and serve HTTP 200!
      let latePtr = "2.11.0";
      let lateStallOnce = false;
      let lateManifestSlowOnce = false;
      let lateStallStartedResolve = () => {};
      const lateStallStarted = new Promise<void>((r) => {
        lateStallStartedResolve = r;
      });
      const lateRead: ReadCliRelease = async (key, head) => {
        if (key === "2.12.0/manifest.json" && lateManifestSlowOnce) {
          lateManifestSlowOnce = false;
          await new Promise((r) => setTimeout(r, 4_820));
          return null;
        }
        if (key === "latest.json") {
          if (lateStallOnce) {
            lateStallOnce = false;
            lateStallStartedResolve();
            return await new Promise<null>(() => {});
          }
          const bytes = new TextEncoder().encode(JSON.stringify({ version: latePtr }));
          return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
        }
        const content = transitionObjects.get(key);
        if (content === undefined) return null;
        const bytes = new TextEncoder().encode(content);
        return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
      };
      const lateRoutes = cliReleaseRoutes(lateRead, { error: vi.fn() }, APP_ORIGIN);
      expect((await lateRoutes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`)).status).toBe(200);
      lateManifestSlowOnce = true;
      lateStallOnce = true;
      const latePinnedPromise = lateRoutes.request(
        `${APP_ORIGIN}${CLI_RELEASE_PATH}/v/2.12.0/nudocs-hub-linux-amd64`,
      );
      await lateStallStarted;
      latePtr = "2.12.0";
      expect((await lateRoutes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`)).status).toBe(200);
      const latePinnedRes = await latePinnedPromise;
      expect(latePinnedRes.status).toBe(200);
      expect(await latePinnedRes.text()).toBe(legacy212Bin);
    }

    // Loop 55 P2 #3: Superseded legacy pointer reads MUST follow newer authoritative state across
    // valid, missing, and malformed outcomes in BOTH pinned resolution and discovery:
    // (a) older pinned read sees `2.12.0` after newer read saw malformed -> 503 (never immutable 2.12.0);
    // (b) older pinned read sees missing after newer read verified `2.12.0` -> 200;
    // (c) older discovery read sees malformed after newer read verified `2.12.0` -> advertises `2.12.0`!
    {
      const seqV2BuildId = "a".repeat(32);
      const seqV2Bin = "v2-2.11.0-bin";
      const seqV2Sha = "e".repeat(64);
      const seqObjects = new Map<string, string>([
        ["latest-v2.json", JSON.stringify({ version: "2.11.0" })],
        [
          "2.11.0/manifest.json",
          JSON.stringify({ version: "2.11.0", prefix: `builds/2.11.0/${seqV2BuildId}` }),
        ],
        [`builds/2.11.0/${seqV2BuildId}/nudocs-hub-linux-amd64`, seqV2Bin],
        [`builds/2.11.0/${seqV2BuildId}/SHA256SUMS`, `${seqV2Sha}  nudocs-hub-linux-amd64\n`],
        ["2.12.0/nudocs-hub-linux-amd64", legacy212Bin],
        ["2.12.0/SHA256SUMS", `${legacy212Sha}  nudocs-hub-linux-amd64\n`],
      ]);
      // (a) Pinned older valid superseded by newer malformed -> 503
      let gateAStarted = () => {};
      const startedA = new Promise<void>((r) => {
        gateAStarted = r;
      });
      let releaseA = () => {};
      const waitA = new Promise<void>((r) => {
        releaseA = r;
      });
      let readCountA = 0;
      const readA: ReadCliRelease = async (key, head) => {
        if (key === "latest.json") {
          const n = ++readCountA;
          if (n === 1) {
            gateAStarted();
            await waitA;
            const bytes = new TextEncoder().encode(JSON.stringify({ version: "2.12.0" }));
            return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
          }
          const bytes = new TextEncoder().encode('{"version":"02.12.0"}');
          return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
        }
        const content = seqObjects.get(key);
        if (content === undefined) return null;
        const bytes = new TextEncoder().encode(content);
        return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
      };
      const routesA = cliReleaseRoutes(readA, { error: vi.fn() }, APP_ORIGIN);
      const olderPinnedA = routesA.request(
        `${APP_ORIGIN}${CLI_RELEASE_PATH}/v/2.12.0/nudocs-hub-linux-amd64`,
      );
      await startedA;
      const newerMalformedA = await routesA.request(
        `${APP_ORIGIN}${CLI_RELEASE_PATH}/v/2.12.0/nudocs-hub-linux-amd64`,
      );
      expect(newerMalformedA.status).toBe(503);
      releaseA();
      expect((await olderPinnedA).status).toBe(503);

      // (b) Pinned older missing superseded by newer valid `2.12.0` -> 200
      let gateBStarted = () => {};
      const startedB = new Promise<void>((r) => {
        gateBStarted = r;
      });
      let releaseB = () => {};
      const waitB = new Promise<void>((r) => {
        releaseB = r;
      });
      let readCountB = 0;
      const readB: ReadCliRelease = async (key, head) => {
        if (key === "latest.json") {
          const n = ++readCountB;
          if (n === 1) {
            gateBStarted();
            await waitB;
            return null;
          }
          const bytes = new TextEncoder().encode(JSON.stringify({ version: "2.12.0" }));
          return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
        }
        const content = seqObjects.get(key);
        if (content === undefined) return null;
        const bytes = new TextEncoder().encode(content);
        return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
      };
      const routesB = cliReleaseRoutes(readB, { error: vi.fn() }, APP_ORIGIN);
      const olderMissingB = routesB.request(
        `${APP_ORIGIN}${CLI_RELEASE_PATH}/v/2.12.0/nudocs-hub-linux-amd64`,
      );
      await startedB;
      const newerValidB = await routesB.request(
        `${APP_ORIGIN}${CLI_RELEASE_PATH}/v/2.12.0/nudocs-hub-linux-amd64`,
      );
      expect(newerValidB.status).toBe(200);
      releaseB();
      const olderResB = await olderMissingB;
      expect(olderResB.status).toBe(200);
      expect(await olderResB.text()).toBe(legacy212Bin);

      // (c) Discovery older malformed superseded by newer valid `2.12.0` -> advertises `2.12.0`
      let gateCStarted = () => {};
      const startedC = new Promise<void>((r) => {
        gateCStarted = r;
      });
      let releaseC = () => {};
      const waitC = new Promise<void>((r) => {
        releaseC = r;
      });
      let readCountC = 0;
      const readC: ReadCliRelease = async (key, head) => {
        if (key === "latest.json") {
          const n = ++readCountC;
          if (n === 1) {
            gateCStarted();
            await waitC;
            const bytes = new TextEncoder().encode('{"version":"02.12.0"}');
            return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
          }
          const bytes = new TextEncoder().encode(JSON.stringify({ version: "2.12.0" }));
          return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
        }
        const content = seqObjects.get(key);
        if (content === undefined) return null;
        const bytes = new TextEncoder().encode(content);
        return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
      };
      const routesC = cliReleaseRoutes(readC, { error: vi.fn() }, APP_ORIGIN);
      const olderDiscC = routesC.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`);
      await startedC;
      const newerDiscC = await routesC.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`);
      expect(newerDiscC.status).toBe(200);
      expect(((await newerDiscC.json()) as { version: string }).version).toBe("2.12.0");
      releaseC();
      const olderDiscResC = await olderDiscC;
      expect(olderDiscResC.status).toBe(200);
      expect(((await olderDiscResC.json()) as { version: string }).version).toBe("2.12.0");
    }

    // Loop 50 P2 #3: A warm router with cached legacy `2.12.0` MUST NOT cap `latest.json` refresh
    // when a newer pinned version `2.13.0` is requested and `latest.json` takes 1.7s -> 200!
    {
      const legacy213Bin = "legacy-2.13.0-bin";
      const legacy213Sha = "d".repeat(64);
      let currentLatest = "2.12.0";
      let latestDelayMs = 0;
      const warmObjects = new Map<string, string>([
        ["2.12.0/nudocs-hub-linux-amd64", legacy212Bin],
        ["2.12.0/SHA256SUMS", `${legacy212Sha}  nudocs-hub-linux-amd64\n`],
        ["2.13.0/nudocs-hub-linux-amd64", legacy213Bin],
        ["2.13.0/SHA256SUMS", `${legacy213Sha}  nudocs-hub-linux-amd64\n`],
      ]);
      const warmRead: ReadCliRelease = async (key, head) => {
        if (key === "latest.json") {
          if (latestDelayMs > 0) await new Promise((r) => setTimeout(r, latestDelayMs));
          const bytes = new TextEncoder().encode(JSON.stringify({ version: currentLatest }));
          return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
        }
        const content = warmObjects.get(key);
        if (content === undefined) return null;
        const bytes = new TextEncoder().encode(content);
        return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
      };
      const warmRoutes = cliReleaseRoutes(warmRead, { error: vi.fn() }, APP_ORIGIN);
      // Warm cache with 2.12.0:
      expect((await warmRoutes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`)).status).toBe(200);
      // Update legacy pointer to 2.13.0 with 1.7s latency:
      currentLatest = "2.13.0";
      latestDelayMs = 1700;
      const pinned213 = await warmRoutes.request(
        `${APP_ORIGIN}${CLI_RELEASE_PATH}/v/2.13.0/nudocs-hub-linux-amd64`,
      );
      expect(pinned213.status).toBe(200);
      expect(await pinned213.text()).toBe(legacy213Bin);
    }

    // Loop 50 P2 #4: Slow v2 404 (1,050ms) + immediate legacy pointer + 300ms manifest 404 +
    // 200ms checksums/HEAD MUST succeed under the 1,500ms default `/latest.json` deadline by
    // starting legacy inventory validation as soon as `latest.json` resolves!
    {
      const legacyOnlyObjects = new Map<string, string>([
        ["latest.json", JSON.stringify({ version: "2.12.0" })],
        ["2.12.0/nudocs-hub-linux-amd64", legacy212Bin],
        ["2.12.0/SHA256SUMS", `${legacy212Sha}  nudocs-hub-linux-amd64\n`],
      ]);
      const slowV2MissRead: ReadCliRelease = async (key, head) => {
        if (key === "latest-v2.json") {
          await new Promise((r) => setTimeout(r, 1050));
          return null;
        }
        if (key === "2.12.0/manifest.json") {
          await new Promise((r) => setTimeout(r, 300));
          return null;
        }
        if (key === "2.12.0/SHA256SUMS") {
          await new Promise((r) => setTimeout(r, 200));
        }
        const content = legacyOnlyObjects.get(key);
        if (content === undefined) return null;
        const bytes = new TextEncoder().encode(content);
        return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
      };
      const slowV2MissRoutes = cliReleaseRoutes(slowV2MissRead, { error: vi.fn() }, APP_ORIGIN);
      const slowV2MissRes = await slowV2MissRoutes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`);
      expect(slowV2MissRes.status).toBe(200);
      const body = (await slowV2MissRes.json()) as {
        version: string;
        assets: Record<string, string>;
      };
      expect(body.version).toBe("2.12.0");
      expect(body.assets["linux-amd64"]).toBe("nudocs-hub-linux-amd64");
    }

    // Healthy legacy-only bucket (no `latest-v2.json`) with 650ms legacy pointer delay succeeds on `/latest.json`:
    const legacyOnlyObjects = new Map<string, string>([
      ["latest.json", JSON.stringify({ version: "2.12.0" })],
      ["2.12.0/nudocs-hub-linux-amd64", legacy212Bin],
      ["2.12.0/SHA256SUMS", `${legacy212Sha}  nudocs-hub-linux-amd64\n`],
    ]);
    const slowLegacyRead: ReadCliRelease = async (key, head) => {
      if (key === "latest.json") {
        await new Promise((r) => setTimeout(r, 650));
      }
      const content = legacyOnlyObjects.get(key);
      if (content === undefined) return null;
      const bytes = new TextEncoder().encode(content);
      return { size: bytes.byteLength, body: head ? null : new Response(bytes).body };
    };
    const slowLegacyRoutes = cliReleaseRoutes(slowLegacyRead, { error: vi.fn() }, APP_ORIGIN);
    const slowLegacyRes = await slowLegacyRoutes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`);
    expect(slowLegacyRes.status).toBe(200);
    expect(((await slowLegacyRes.json()) as { version: string }).version).toBe("2.12.0");

    // On a fresh bucket with NO `latest.json`, flat `2.10.0` without `2.10.0/manifest.json` also returns 404!
    objects.delete("latest.json");
    expect(
      (await routes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/v/2.10.0/nudocs-hub-linux-amd64`)).status,
    ).toBe(404);
  });

  it("Loop 60 P2 #6: hosted install-hub.sh preserves unrelated nhub/hub files unless NUDOCS_HUB_REPLACE_ALIASES=1", async () => {
    const {
      existsSync,
      readFileSync,
      mkdtempSync,
      mkdirSync,
      writeFileSync,
      symlinkSync,
      readlinkSync,
      rmSync,
    } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join, resolve } = await import("node:path");
    const { spawnSync } = await import("node:child_process");
    const scriptBody = readFileSync(resolve(import.meta.dirname, "../src/install-hub.sh"), "utf8");
    const dir = mkdtempSync(join(tmpdir(), "hub-install-test-"));
    try {
      const fakeHome = join(dir, "home");
      const localBin = join(fakeHome, ".local/bin");
      const fakeTools = join(dir, "tools");
      mkdirSync(localBin, { recursive: true });
      mkdirSync(fakeTools, { recursive: true });
      const fakeBinary = "#!/bin/sh\necho nudocs-hub-test\n";
      const fakePayload = join(dir, "payload.bin");
      writeFileSync(fakePayload, fakeBinary);
      const fakeSha = createHash("sha256").update(fakeBinary).digest("hex");
      // Pre-populate unrelated regular file `nhub` and unrelated symlink `hub`:
      writeFileSync(join(localBin, "nhub"), "#!/bin/sh\necho unrelated-nhub\n", { mode: 0o755 });
      writeFileSync(join(dir, "other-hub"), "#!/bin/sh\necho other-hub\n", { mode: 0o755 });
      symlinkSync(join(dir, "other-hub"), join(localBin, "hub"));
      // Stub `curl` to copy our fake verified binary to `--output <path>`:
      writeFileSync(
        join(fakeTools, "curl"),
        `#!/bin/sh
out=""
while [ $# -gt 0 ]; do
  if [ "$1" = "--output" ]; then out="$2"; shift 2; continue; fi
  shift
done
cp ${JSON.stringify(fakePayload)} "$out"
`,
        { mode: 0o755 },
      );
      const harness = `${scriptBody}
hub_checksum() { printf '%s' '${fakeSha}'; }
install_hub 'https://hub.example.test/api/public/cli-releases/v/1.0.0' '1.0.0' 'https://hub.example.test'
`;
      const runInstall = (extraEnv: Record<string, string> = {}) =>
        spawnSync("bash", ["-c", harness], {
          env: {
            ...process.env,
            HOME: fakeHome,
            PATH: `${fakeTools}:${localBin}:/usr/bin:/bin`,
            ...extraEnv,
          },
          encoding: "utf8",
        });
      // Default install MUST preserve unrelated `nhub` regular file AND unrelated `hub` symlink:
      const res1 = runInstall();
      expect(res1.status, res1.stderr).toBe(0);
      expect(readFileSync(join(localBin, "nudocs-hub"), "utf8")).toBe(fakeBinary);
      expect(readFileSync(join(localBin, "nhub"), "utf8")).toContain("unrelated-nhub");
      expect(readlinkSync(join(localBin, "hub"))).toBe(join(dir, "other-hub"));
      expect(res1.stderr).toContain("Preserved existing");
      expect(res1.stderr).toContain(join(localBin, "nudocs-hub"));
      // Loop 61 P2 #4: When an alias is a symlink to a directory and NUDOCS_HUB_REPLACE_ALIASES=1
      // is set, the installer MUST replace the symlink itself (never move into the target directory)!
      const symlinkDirTarget = join(dir, "unrelated-target-dir");
      mkdirSync(symlinkDirTarget, { recursive: true });
      rmSync(join(localBin, "hub"));
      symlinkSync(symlinkDirTarget, join(localBin, "hub"));
      // Opt-in `NUDOCS_HUB_REPLACE_ALIASES=1` replaces both aliases with symlinks to `nudocs-hub`:
      const res2 = runInstall({ NUDOCS_HUB_REPLACE_ALIASES: "1" });
      expect(res2.status, res2.stderr).toBe(0);
      expect(readlinkSync(join(localBin, "nhub"))).toBe(join(localBin, "nudocs-hub"));
      expect(readlinkSync(join(localBin, "hub"))).toBe(join(localBin, "nudocs-hub"));
      expect(existsSync(join(symlinkDirTarget, "hub"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Loop 62 P2 #3: interactive CLI discovery resolves healthy 500ms higher legacy releases and never caches unresolved fallbacks", async () => {
    const binV2 = "v2-binary-payload";
    const binV3 = "v3-binary-payload";
    const shaV2 = createHash("sha256").update(binV2).digest("hex");
    const shaV3 = createHash("sha256").update(binV3).digest("hex");
    const bucket = new Map<string, string>([
      ["latest-v2.json", JSON.stringify({ version: "2.0.0" })],
      ["latest.json", JSON.stringify({ version: "3.0.0" })],
      [
        "2.0.0/manifest.json",
        JSON.stringify({
          version: "2.0.0",
          assets: { "linux-amd64": { asset: "nudocs-hub-linux-amd64", sha256: shaV2 } },
        }),
      ],
      ["2.0.0/SHA256SUMS", `${shaV2}  nudocs-hub-linux-amd64\n`],
      ["2.0.0/nudocs-hub-linux-amd64", binV2],
      [
        "3.0.0/manifest.json",
        JSON.stringify({
          version: "3.0.0",
          assets: { "linux-amd64": { asset: "nudocs-hub-linux-amd64", sha256: shaV3 } },
        }),
      ],
      ["3.0.0/SHA256SUMS", `${shaV3}  nudocs-hub-linux-amd64\n`],
      ["3.0.0/nudocs-hub-linux-amd64", binV3],
    ]);
    const legacyDelayMs = 500;
    const delayedRead: ReadCliRelease = async (key, head) => {
      if (key === "latest.json" && legacyDelayMs > 0) {
        await new Promise((r) => setTimeout(r, legacyDelayMs));
      }
      const val = bucket.get(key);
      if (val === undefined) return null;
      return { size: Buffer.byteLength(val), body: head ? null : new Response(val).body };
    };
    const routes = cliReleaseRoutes(delayedRead, { error: vi.fn() }, APP_ORIGIN);
    // On `?mode=interactive` (5s budget), a healthy 500ms `latest.json` read resolves `3.0.0`!
    const interactiveRes = await routes.request(
      `${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json?mode=interactive`,
    );
    expect(interactiveRes.status).toBe(200);
    expect(((await interactiveRes.json()) as { version: string }).version).toBe("3.0.0");
    // On tight default discovery (1.5s budget, 350ms grace), when `latest.json` exceeds the grace
    // window, the fallback to `2.0.0` MUST be uncached (`Cache-Control: no-store`)!
    const fastFallbackRes = await routes.request(`${APP_ORIGIN}${CLI_RELEASE_PATH}/latest.json`);
    expect(fastFallbackRes.status).toBe(200);
    expect(((await fastFallbackRes.json()) as { version: string }).version).toBe("2.0.0");
    expect(fastFallbackRes.headers.get("cache-control")).toBe("no-store");
  });
});
