// Unit test (vitest) for the browser suite's hub harness: it must never take a hub it did not
// start for its own (fix-infra, finding 7). Playwright runs only e2e/*.spec.ts.

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { type HubProcess, startHubProcess, stopChild, waitForOwnHub } from "./hubProcess";

let other: Server | undefined;
let started: HubProcess | undefined;
afterEach(async () => {
  await started?.stop();
  started = undefined;
  await new Promise<void>((r) => (other ? other.close(() => r()) : r()));
  other = undefined;
});

/** Something else answering 200 on /healthz, as another checkout's hub would. */
async function otherHub(): Promise<number> {
  other = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
  await new Promise<void>((r) => other?.listen(0, "127.0.0.1", () => r()));
  return (other.address() as AddressInfo).port;
}

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  stdout = new PassThrough();
  stderr = new PassThrough();
}

describe("startHubProcess: never another process's hub", () => {
  it("fails fast, naming the port, when something already answers on it", async () => {
    const port = await otherHub();
    const t0 = Date.now();
    let error: unknown;
    try {
      started = await startHubProcess({ port });
    } catch (e) {
      error = e;
    }
    expect(String(error)).toMatch(new RegExp(`port ${port} on 127\\.0\\.0\\.1 is already in use`));
    expect(Date.now() - t0).toBeLessThan(5_000);
  });
});

describe("waitForOwnHub: readiness comes from the spawned child", () => {
  it("does not take a healthy answer on the port for readiness without the child's own listening line", async () => {
    const port = await otherHub();
    const child = new FakeChild();
    await expect(waitForOwnHub(child, port, [], 600)).rejects.toThrow(/did not report listening on port/);
  });

  it("is ready once the child says it listens on that port and health answers", async () => {
    const port = await otherHub(); // stands in for the child's own server here
    const child = new FakeChild();
    const ready = waitForOwnHub(child, port, [], 5_000);
    child.stdout.write(`hub: listening on http://127.0.0.1:${port} (auth dev, test)\n`);
    await expect(ready).resolves.toBeUndefined();
  });

  it("fails at once when the child exits", async () => {
    const child = new FakeChild();
    const log: string[] = ["hub: migrations applied\n", "Error: listen EADDRINUSE\n"];
    const t0 = Date.now();
    const waiting = waitForOwnHub(child, 1, log, 30_000);
    child.exitCode = 1;
    child.emit("exit", 1, null);
    await expect(waiting).rejects.toThrow(/hub exited with 1[\s\S]*EADDRINUSE/);
    expect(Date.now() - t0).toBeLessThan(2_000);
  });
});

describe("review round 1: a dead child is never ready, and stopping one never throws", () => {
  it("rejects when the child exits while its health answer is on the way", async () => {
    // A health server that answers slowly, so the exit lands between request and answer.
    other = createServer((_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
      }, 400);
    });
    await new Promise<void>((r) => other?.listen(0, "127.0.0.1", () => r()));
    const port = (other.address() as AddressInfo).port;
    const child = new FakeChild();
    const waiting = waitForOwnHub(child, port, [], 5_000);
    child.stdout.write(`hub: listening on http://127.0.0.1:${port} (auth dev, test)\n`);
    setTimeout(() => {
      child.exitCode = 1;
      child.emit("exit", 1, null);
    }, 200);
    await expect(waiting).rejects.toThrow(/hub exited with 1/);
  });

  it("stopChild does not throw for a child that has already exited", async () => {
    const child = spawn(process.execPath, ["-e", "process.exit(3)"], { stdio: "ignore" });
    await new Promise<void>((r) => child.once("exit", () => r()));
    await expect(stopChild(child)).resolves.toBeUndefined();
  });
});

describe("review round 2: spawn errors and a draining child", () => {
  it("rejects at once when the spawn itself fails (an error event, no exit)", async () => {
    const child = new FakeChild();
    const t0 = Date.now();
    const waiting = waitForOwnHub(child, 1, [], 30_000);
    child.emit("error", new Error("spawn ENOENT"));
    await expect(waiting).rejects.toThrow(/hub could not be started: spawn ENOENT/);
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it("is not ready when the child has begun draining, though something answers on the port", async () => {
    const port = await otherHub();
    const child = new FakeChild();
    const waiting = waitForOwnHub(child, port, [], 2_000);
    child.stdout.write(
      `hub: listening on http://127.0.0.1:${port} (auth dev, test)\nhub: SIGTERM received, draining\n`,
    );
    await expect(waiting).rejects.toThrow(/hub began shutting down before it was ready/);
  });

  it("stopChild leaves alone a child that never got a pid", async () => {
    const child = new FakeChild() as unknown as Parameters<typeof stopChild>[0];
    Object.assign(child, { pid: undefined, signalCode: null });
    await expect(stopChild(child)).resolves.toBeUndefined();
  });
});
