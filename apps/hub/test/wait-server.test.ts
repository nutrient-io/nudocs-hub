// `wait` through the real entry point (src/server.ts, as `pnpm start` runs it):
// - on SIGTERM an in-flight wait answers at once as a timeout, so it does not hold the server
//   open, and the process exits cleanly well before server.ts's 10 s force timer (Fly kills
//   after 5 s);
// - a real client that goes away (its socket destroyed) ends its waits, on the HTTP route and
//   on the MCP `wait` tool. Observed from outside through the per-caller bound: ten waits
//   fill one caller's slots (an eleventh is refused with 429), the ten sockets are destroyed,
//   and within a few seconds the same caller's waits are accepted again, all ten of them.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { APP_ORIGIN, CONTENT_ORIGIN_TEMPLATE, devAgent, useTestDatabase, WEB_FIXTURE } from "./helpers.js";

import { nativeMcpHeaders, nativeMcpRequest } from "./mcp-client.js";

const t = useTestDatabase();
const hubDir = fileURLToPath(new URL("..", import.meta.url));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function within(ms: number, check: () => boolean | Promise<boolean>): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

type Exit = { code: number | null; signal: NodeJS.Signals | null };

/**
 * Starts src/server.ts with node directly (the recorded PID is the server), on a free port,
 * listening on `host` (HOST).
 */
async function startHub(blobRoot: string, host = "127.0.0.1") {
  const port = await freePort();
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    NODE_ENV: "test",
    DATABASE_URL: t.handle.url,
    BLOB_DRIVER: "fs",
    BLOB_ROOT: blobRoot,
    APP_ORIGIN,
    CONTENT_ORIGIN_TEMPLATE,
    WEB_DIST: WEB_FIXTURE,
    AUTH_MODE: "dev",
    ALLOWED_EMAIL_DOMAINS: "nutrient.io",
    ORG_NAME: `org-${randomBytes(4).toString("hex")}`,
    PORT: String(port),
    HOST: host,
    PURGE_INTERVAL_SECONDS: "0",
  };
  let out = "";
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    cwd: hubDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const pid = child.pid;
  if (!pid) throw new Error("the hub did not start");
  child.stdout?.on("data", (d: Buffer) => {
    out += d.toString();
  });
  child.stderr?.on("data", (d: Buffer) => {
    out += d.toString();
  });
  const exited = new Promise<Exit>((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  );
  const running = () => child.exitCode === null && child.signalCode === null;
  return {
    port,
    base: `http://127.0.0.1:${port}`,
    out: () => out,
    running,
    kill: (signal: NodeJS.Signals) => process.kill(pid, signal),
    exit: (ms: number) =>
      Promise.race([exited, new Promise<"no exit">((resolve) => setTimeout(() => resolve("no exit"), ms))]),
    async cleanup() {
      // Only the PID this test started; never by name.
      if (running()) {
        process.kill(pid, "SIGKILL");
        await exited;
      }
    },
  };
}

describe("listening address (real server)", () => {
  // The image and fly.toml set HOST=:: so Fly's private IPv6 network (`fly proxy`) reaches the
  // hub; Fly's public proxy and the health check may still come over IPv4. Node listens on ::
  // with ipv6Only false, so both families are accepted (unless the OS forces v6-only sockets).
  it("HOST=:: answers on IPv4 and IPv6 loopback, and the log line brackets the address", async () => {
    const blobRoot = await mkdtemp(join(tmpdir(), "ah-hub-listen-"));
    const hub = await startHub(blobRoot, "::");
    try {
      const health = (base: string) => async () => {
        try {
          return (await fetch(`${base}/healthz`)).ok;
        } catch {
          return false;
        }
      };
      expect(
        await within(20_000, health(`http://127.0.0.1:${hub.port}`)),
        `IPv4 loopback answers /healthz; output:\n${hub.out()}`,
      ).toBe(true);
      expect(
        await within(2_000, health(`http://[::1]:${hub.port}`)),
        `IPv6 loopback answers /healthz; output:\n${hub.out()}`,
      ).toBe(true);
      expect(hub.out()).toContain(`hub: listening on http://[::]:${hub.port} `);
    } finally {
      await hub.cleanup();
      await rm(blobRoot, { recursive: true, force: true });
    }
  });
});

describe("wait and shutdown (real server)", () => {
  it("SIGTERM answers an in-flight wait at once as a timeout, and the server exits 0 well within 5 s", async () => {
    const blobRoot = await mkdtemp(join(tmpdir(), "ah-hub-wait-"));
    const hub = await startHub(blobRoot);
    const who = `waiter.${randomBytes(3).toString("hex")}@nutrient.io`;
    const headers = { "X-Dev-User": who, Origin: APP_ORIGIN, "X-Hub-Request": "1" };
    try {
      const up = await within(20_000, async () => {
        try {
          return (await fetch(`${hub.base}/healthz`)).ok;
        } catch {
          return false;
        }
      });
      expect(up, `the server answers /healthz; output:\n${hub.out()}`).toBe(true);
      const published = await fetch(`${hub.base}/api/items`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "html", title: "Waited on", html: "<p>hi</p>" }),
      });
      expect(published.status).toBe(201);
      const itemId = ((await published.json()) as { item: { id: string } }).item.id;

      // A 30 s wait: longer than server.ts's 10 s force timer, so only the drain can end it in time.
      const waitStarted = Date.now();
      const pending = fetch(`${hub.base}/api/items/${itemId}/comments/wait?timeout_seconds=30`, {
        headers,
      }).then(async (r) => ({ status: r.status, body: (await r.json()) as unknown, at: Date.now() }));
      await new Promise((resolve) => setTimeout(resolve, 1500));

      const killedAt = Date.now();
      hub.kill("SIGTERM");
      const answered = await Promise.race([
        pending,
        new Promise<"no answer">((resolve) => setTimeout(() => resolve("no answer"), 4000)),
      ]);
      expect(answered, `the wait is answered within 4 s of SIGTERM; output:\n${hub.out()}`).not.toBe(
        "no answer",
      );
      if (answered === "no answer") return;
      expect(answered.status).toBe(200);
      expect(answered.body).toEqual({
        feedback: [],
        omitted_threads: 0,
        timed_out: true,
        wait_cursor: expect.any(String),
      });
      expect(answered.at - killedAt, "answered promptly").toBeLessThan(2000);
      expect(answered.at - waitStarted).toBeLessThan(10_000);

      const exit = await hub.exit(5000);
      expect(exit, `the server exits 0 within 5 s of SIGTERM; output:\n${hub.out()}`).toEqual({
        code: 0,
        signal: null,
      });
      expect(hub.out()).toContain("hub: stopped");
      expect(hub.out()).not.toContain("shutdown timed out");
    } finally {
      await hub.cleanup();
      await rm(blobRoot, { recursive: true, force: true });
    }
  });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A request the test holds open on a socket of its own (no keep-alive agent) and can drop. */
interface Held {
  /** Resolves once the whole request has been written to the socket. */
  sent: Promise<void>;
  /** The status of the response, once one arrived (a held wait should get none). */
  answered(): number | null;
  /** Destroys the socket: the client goes away. */
  drop(): void;
}

function hold(
  base: string,
  path: string,
  method: "GET" | "POST",
  headers: Record<string, string>,
  body?: string,
): Held {
  const url = new URL(path, base);
  let answered: number | null = null;
  const req = httpRequest({
    host: url.hostname,
    port: url.port,
    path: `${url.pathname}${url.search}`,
    method,
    headers: {
      ...headers,
      ...(body !== undefined ? { "Content-Length": String(Buffer.byteLength(body)) } : {}),
    },
    agent: false,
  });
  const sent = new Promise<void>((resolve) => req.once("finish", () => resolve()));
  req.on("response", (res) => {
    answered = res.statusCode ?? 0;
    res.resume();
  });
  req.on("error", () => {}); // the drop itself ("socket hang up")
  if (body !== undefined) req.write(body);
  req.end();
  return { sent, answered: () => answered, drop: () => req.destroy() };
}

/** What one short probe wait (timeout_seconds=1) by the same caller came back with. */
type Probe =
  | { kind: "accepted"; status: number }
  | { kind: "refused"; status: number; code: string; message: string; retryAfter: string | null }
  | { kind: "other"; status: number; detail: string };

/** One surface of `wait` (the HTTP route or the MCP tool) for one caller on one item. */
interface Surface {
  hold(): Held;
  probe(): Promise<Probe>;
}

function httpSurface(base: string, itemId: string, headers: Record<string, string>): Surface {
  const path = (timeout: number) => `/api/items/${itemId}/comments/wait?timeout_seconds=${timeout}`;
  return {
    hold: () => hold(base, path(50), "GET", headers),
    async probe() {
      const r = await fetch(`${base}${path(1)}`, { headers });
      // biome-ignore lint/suspicious/noExplicitAny: JSON read back from the wire
      const body = (await r.json()) as any;
      if (r.status === 200 && body?.timed_out === true) return { kind: "accepted", status: r.status };
      if (body?.error?.code) {
        return {
          kind: "refused",
          status: r.status,
          code: body.error.code,
          message: body.error.message,
          retryAfter: r.headers.get("retry-after"),
        };
      }
      return { kind: "other", status: r.status, detail: JSON.stringify(body) };
    },
  };
}

function mcpSurface(base: string, itemId: string, agentHeaders: Record<string, string>): Surface {
  const headers = {
    ...agentHeaders,
    ...nativeMcpHeaders("tools/call", "wait"),
  };
  const call = (timeout: number) =>
    JSON.stringify(
      nativeMcpRequest("tools/call", {
        name: "wait",
        arguments: { item_id: itemId, timeout_seconds: timeout },
      }),
    );
  return {
    hold: () => hold(base, "/mcp", "POST", headers, call(50)),
    async probe() {
      const r = await fetch(`${base}/mcp`, { method: "POST", headers, body: call(1) });
      const text = await r.text();
      let result: { resultType?: string; isError?: boolean; content?: { text: string }[] } | undefined;
      try {
        result = (JSON.parse(text) as { result?: typeof result }).result;
      } catch {
        return { kind: "other", status: r.status, detail: text };
      }
      if (result?.resultType !== "complete") return { kind: "other", status: r.status, detail: text };
      // biome-ignore lint/suspicious/noExplicitAny: tool results are JSON read back from the wire
      let out: any;
      try {
        out = JSON.parse(result?.content?.[0]?.text ?? "null");
      } catch {
        return { kind: "other", status: r.status, detail: text };
      }
      if (r.status === 200 && !result?.isError && out?.timed_out === true)
        return { kind: "accepted", status: r.status };
      if (result?.isError && out?.error?.code) {
        return {
          kind: "refused",
          status: r.status,
          code: out.error.code,
          message: out.error.message,
          retryAfter: null,
        };
      }
      return { kind: "other", status: r.status, detail: text };
    },
  };
}

/**
 * Ten waits (50 s) by one caller fill its slots; an eleventh is refused with
 * too_many_waits_for_caller; the ten clients go away (sockets destroyed); within a few
 * seconds the same caller is accepted again, and then ten at once are accepted.
 */
async function disconnectFreesTheCallersSlots(s: Surface, refusedStatus: number) {
  const held = Array.from({ length: 10 }, () => s.hold());
  const settle = async () => {
    await Promise.all(held.map((h) => h.sent));
    await sleep(300);
  };
  await settle();
  // Sequential probes: an accepted probe (the server had not registered all ten yet) ends after
  // 1 s, before the next is sent; a held wait refused because a probe got in first is replaced.
  // So at a refusal exactly the ten held waits are in flight.
  let refused = await s.probe();
  const refusalDeadline = Date.now() + 10_000;
  while (refused.kind === "accepted" && Date.now() < refusalDeadline) {
    for (const [i, h] of held.entries()) if (h.answered() !== null) held[i] = s.hold();
    await settle();
    refused = await s.probe();
  }
  expect(
    refused,
    `an 11th wait by the same caller is refused while ten are held; last probe: ${JSON.stringify(refused)}`,
  ).toMatchObject({
    kind: "refused",
    status: refusedStatus,
    code: "too_many_waits_for_caller",
  });
  if (refused.kind !== "refused") return;
  expect(refused.message).toContain("already has 10 waits in progress");
  expect(
    held.map((h) => h.answered()),
    "the ten held waits are still waiting (no response)",
  ).toEqual(Array(10).fill(null));

  const droppedAt = Date.now();
  for (const h of held) h.drop();
  let again = await s.probe();
  while (again.kind === "refused" && Date.now() - droppedAt < 5000) {
    await sleep(100);
    again = await s.probe();
  }
  expect(
    again,
    `after the ten clients went away, the same caller's wait is accepted again; last probe: ${JSON.stringify(again)}`,
  ).toMatchObject({
    kind: "accepted",
  });
  expect(Date.now() - droppedAt, "well under the 50 s the dropped waits asked for").toBeLessThan(10_000);
  // Every one of the ten was ended, not just one.
  const ten = await Promise.all(Array.from({ length: 10 }, () => s.probe()));
  expect(
    ten.map((p) => p.kind),
    "ten waits at once are accepted: all ten slots were freed",
  ).toEqual(Array(10).fill("accepted"));
}

describe("a client that goes away ends its wait (real server, real sockets)", () => {
  const scenario = async (surface: "http" | "mcp") => {
    const blobRoot = await mkdtemp(join(tmpdir(), "ah-hub-wait-drop-"));
    const hub = await startHub(blobRoot);
    const who = `dropper.${randomBytes(3).toString("hex")}@nutrient.io`;
    const person = { "X-Dev-User": who, Origin: APP_ORIGIN, "X-Hub-Request": "1" };
    try {
      const up = await within(20_000, async () => {
        try {
          return (await fetch(`${hub.base}/healthz`)).ok;
        } catch {
          return false;
        }
      });
      expect(up, `the server answers /healthz; output:\n${hub.out()}`).toBe(true);
      const published = await fetch(`${hub.base}/api/items`, {
        method: "POST",
        headers: { ...person, "Content-Type": "application/json" },
        body: JSON.stringify({ kind: "html", title: "Waited on", html: "<p>hi</p>" }),
      });
      expect(published.status).toBe(201);
      const itemId = ((await published.json()) as { item: { id: string } }).item.id;
      if (surface === "http") {
        // The person, signed in (dev header): the caller is the user.
        await disconnectFreesTheCallersSlots(httpSurface(hub.base, itemId, { "X-Dev-User": who }), 429);
      } else {
        // A dev-mode delegated MCP agent: the caller is the agent.
        await disconnectFreesTheCallersSlots(mcpSurface(hub.base, itemId, devAgent(who, ["read"])), 200);
      }
      expect(hub.out(), "load shedding is not logged as a failure").not.toContain("unhandled");
      expect(hub.out()).not.toContain("mcp tool failed");
    } finally {
      await hub.cleanup();
      await rm(blobRoot, { recursive: true, force: true });
    }
  };

  it("GET /api/items/:id/comments/wait: destroying the sockets of ten held waits frees the caller's ten slots", async () => {
    await scenario("http");
  }, 60_000);

  it("MCP wait (delegated agent): destroying the sockets of ten held tool calls frees the agent's ten slots", async () => {
    await scenario("mcp");
  }, 60_000);
});
