// Starts a hub for the browser tests: a throwaway Postgres database on the running container, a
// temporary blob root, and the hub started with node directly (so the recorded PID is the server
// itself, not a wrapper). `stop` stops exactly that PID, drops the database and removes the blob
// root. Used by globalSetup (the suite's hub, on E2E_PORT_BASE, no viewer keys) and by specs that need a
// differently configured hub of their own.
//
// It never takes a hub it did not start for its own: the port must be free before anything is
// created, the hub counts as ready only after the spawned child itself says it listens on that
// port (and then answers /healthz), and a child that exits is a failed start at once. Ports are
// configurable (E2E_PORT_BASE), so another checkout's hub may be on the same one.

import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";

const here = dirname(fileURLToPath(import.meta.url));
const hubDir = join(here, "..", "..", "hub");
const DEFAULT_DB = "postgres://artifact_hub:artifact_hub@127.0.0.1:54329/artifact_hub";

export interface HubProcess {
  pid: number | undefined;
  /** Everything the hub wrote to stdout and stderr. */
  log: string[];
  stop(): Promise<void>;
}

/** Rejects when something already accepts connections on 127.0.0.1:<port>. */
async function assertPortFree(port: number): Promise<void> {
  const inUse = await new Promise<boolean>((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
  if (inUse)
    throw new Error(
      `port ${port} on 127.0.0.1 is already in use (another checkout's hub, or another process); ` +
        "stop it, or run this checkout's browser tests on other ports with E2E_PORT_BASE",
    );
}

/** What waitForOwnHub needs from the spawned child (a ChildProcess, or a stand-in in tests). */
export interface ChildLike {
  exitCode: number | null;
  stdout: NodeJS.ReadableStream | null;
  once(event: "exit", listener: (code: number | null, signal: string | null) => void): unknown;
  once(event: "error", listener: (err: Error) => void): unknown;
}

/**
 * Resolves when the spawned child has printed its own "hub: listening on http://…:<port>" line
 * (server.ts prints it once the socket is bound) and /healthz then answers. Rejects at once
 * when the child exits, and when either has not happened within `timeoutMs`.
 */
export async function waitForOwnHub(
  child: ChildLike,
  port: number,
  log: string[],
  timeoutMs = 30_000,
): Promise<void> {
  const listening = new RegExp(`^hub: listening on http://\\S+:${port} `, "m");
  // server.ts prints this when it starts to shut down, just before it closes its listener; after
  // it, whatever answers on the port may be another process.
  const draining = /^hub: \S+ received, draining/m;
  let failed: Error | undefined;
  let bound = false;
  let seen = "";
  const onData = (d: Buffer | string) => {
    seen += d.toString();
    if (listening.test(seen)) bound = true;
    if (draining.test(seen) && !failed)
      failed = new Error(`hub began shutting down before it was ready:\n${log.join("")}`);
  };
  child.stdout?.on("data", onData);
  const exited = () => new Error(`hub exited with ${child.exitCode}:\n${log.join("")}`);
  child.once("exit", () => {
    failed ??= exited();
  });
  child.once("error", (err) => {
    failed ??= new Error(`hub could not be started: ${err.message}`);
  });
  if (child.exitCode !== null) failed = exited();
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      if (failed) throw failed;
      if (bound) {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/healthz`, {
            headers: { Host: `hub.localhost:${port}` },
            signal: AbortSignal.timeout(Math.max(1, Math.min(2_000, deadline - Date.now()))),
          });
          // The child may have exited while the answer was on the way: then it was not its own.
          if (failed) throw failed;
          if (res.ok) return;
        } catch (e) {
          if (e === failed) throw e;
          // bound but not answering yet
        }
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (failed) throw failed;
    throw new Error(
      bound
        ? `hub did not become healthy on port ${port} in ${timeoutMs} ms:\n${log.join("")}`
        : `hub did not report listening on port ${port} in ${timeoutMs} ms:\n${log.join("")}`,
    );
  } finally {
    child.stdout?.removeListener("data", onData);
  }
}

/**
 * Stops a spawned child and waits for it to exit: SIGTERM, then SIGKILL after 12 s. A child
 * that has already exited is left alone; it never throws (process.kill on a dead PID would).
 */
export async function stopChild(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  try {
    child.kill("SIGTERM");
  } catch {
    // already gone
  }
  const timer = setTimeout(() => {
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }, 12_000);
  await exited;
  clearTimeout(timer);
}

/**
 * `env` is added to the base environment (dev auth, hub.localhost:<port>, migrations on start).
 * Only what is listed is passed: no ambient variables, in particular no viewer keys.
 */
export async function startHubProcess(opts: {
  port: number;
  env?: Record<string, string>;
}): Promise<HubProcess> {
  const { port } = opts;
  await assertPortFree(port);
  const base = new URL(process.env.TEST_DATABASE_URL ?? DEFAULT_DB);
  const dbName = `ah_web_e2e_${randomBytes(6).toString("hex")}`;
  const admin = postgres(base.toString(), { max: 1, onnotice: () => {} });
  await admin.unsafe(`CREATE DATABASE "${dbName}"`);
  const dbUrl = new URL(base.toString());
  dbUrl.pathname = `/${dbName}`;
  const blobRoot = mkdtempSync(join(tmpdir(), "ah-web-e2e-blobs-"));

  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    NODE_ENV: "test",
    DATABASE_URL: dbUrl.toString(),
    BLOB_ROOT: blobRoot,
    APP_ORIGIN: `http://hub.localhost:${port}`,
    CONTENT_ORIGIN_TEMPLATE: `http://{label}.hubcontent.localhost:${port}`,
    AUTH_MODE: "dev",
    ALLOWED_EMAIL_DOMAINS: "nutrient.io",
    ORG_NAME: "Nutrient",
    MIGRATE_ON_START: "1",
    PORT: String(port),
    HOST: "127.0.0.1",
    ...opts.env,
  };
  const log: string[] = [];
  const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    cwd: hubDir,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  // A failed spawn emits "error" and no "exit"; without a listener it would be thrown past the
  // cleanup below. waitForOwnHub turns it into a failed start.
  child.on("error", (err) => log.push(`spawn error: ${err.message}\n`));
  child.stdout?.on("data", (d: Buffer) => log.push(d.toString()));
  child.stderr?.on("data", (d: Buffer) => log.push(d.toString()));
  const pid = child.pid;

  // Each step runs whatever the others did; the first failure is reported after all have run.
  const cleanupDb = async () => {
    const errors: unknown[] = [];
    await admin
      .unsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
      .catch((e: unknown) => errors.push(e));
    await admin.end({ timeout: 5 }).catch((e: unknown) => errors.push(e));
    try {
      rmSync(blobRoot, { recursive: true, force: true });
    } catch (e) {
      errors.push(e);
    }
    if (errors.length) throw errors[0];
  };

  try {
    await waitForOwnHub(child, port, log);
  } catch (err) {
    // The start failed: stop the child if it is still running, always clean up, and report the
    // start's own error, not one from the cleanup.
    await stopChild(child).catch(() => {});
    await cleanupDb().catch(() => {});
    throw err;
  }

  return {
    pid,
    log,
    async stop() {
      try {
        await stopChild(child);
      } finally {
        await cleanupDb();
      }
    },
  };
}
