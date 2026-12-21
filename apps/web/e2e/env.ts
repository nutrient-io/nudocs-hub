// The e2e hubs' addresses. The app and every artifact are on different sites:
// hub.localhost vs <label>.hubcontent.localhost (browsers resolve *.localhost to loopback).
//
// The suite shares one hub on E2E_PORT_BASE. Each Playwright worker slot has a separate block
// of ports for the hubs with custom configuration. A replacement worker reuses the slot only
// after the previous worker exits. The ports stay below the default OS ephemeral range used
// by the fake providers.
const DEFAULT_BASE = 4500;
const MAX_BASE = 32757;
const WORKER_PORT_STRIDE = 10;

// Ports at or above 1024 that fetch refuses to connect to (https://fetch.spec.whatwg.org/#port-blocking).
// Browsers refuse them too, and so does the Node fetch that waits for a hub to become healthy.
const BLOCKED_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697,
  10080,
]);

/** The port base for E2E_PORT_BASE's value `raw`: 4500 when it is unset, else a checked whole number. */
export function portBaseFrom(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_BASE;
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isInteger(n) || n < 1024 || n > MAX_BASE) {
    throw new Error(`E2E_PORT_BASE must be a whole number from 1024 to ${MAX_BASE}, not "${raw}"`);
  }
  if (BLOCKED_PORTS.has(n)) {
    throw new Error(
      `E2E_PORT_BASE=${raw} puts the suite's hub on port ${n}, which browsers and fetch refuse to connect to`,
    );
  }
  workerHubBase(n, 0);
  return n;
}

/** Base of the dedicated hub ports for a Playwright parallel slot. */
export function workerHubBase(base: number, parallelIndex: number): number {
  const n = base + parallelIndex * WORKER_PORT_STRIDE;
  if (n > MAX_BASE) {
    throw new Error(
      `E2E_PORT_BASE=${base} leaves no hub ports for worker slot ${parallelIndex}; choose a lower base`,
    );
  }
  const hubs: [string, number][] = [
    ["mobile-links.spec.ts's OIDC hub", n + 8],
    ["bridge-ai.spec.ts's hub", n + 9],
    ["bridge-connector.spec.ts's hub", n + 10],
  ];
  for (const [hub, port] of hubs) {
    if (BLOCKED_PORTS.has(port)) {
      throw new Error(
        `E2E_PORT_BASE=${base} puts ${hub} on port ${port} in worker slot ${parallelIndex}, which browsers and fetch refuse to connect to; choose another base`,
      );
    }
  }
  return n;
}

export const PORT = portBaseFrom(process.env.E2E_PORT_BASE);
// Playwright sets TEST_PARALLEL_INDEX before it loads any tests in the worker.
const parallelIndex = Number(process.env.TEST_PARALLEL_INDEX ?? 0);
const dedicatedHubBase = parallelIndex === 0 ? PORT : workerHubBase(PORT, parallelIndex);
export const APP_HOST = `hub.localhost:${PORT}`;
export const APP_ORIGIN = `http://${APP_HOST}`;
export const CONTENT_SUFFIX = `.hubcontent.localhost:${PORT}`;
export const CONTENT_ORIGIN_TEMPLATE = `http://{label}.hubcontent.localhost:${PORT}`;

export const OIDC_HUB_PORT = dedicatedHubBase + 8;
/** bridge-ai.spec.ts's hub, wired to the local FakeAiGateway. */
export const AI_HUB_PORT = dedicatedHubBase + 9;
/** bridge-connector.spec.ts's hub, wired to FakeLinear for connector:linear E2E tests. */
export const CONNECTOR_HUB_PORT = dedicatedHubBase + 10;

/**
 * Email domains the suite's hub allows besides nutrient.io (globalSetup.ts). stateful.spec.ts's
 * proof signs its three people in on one each, so that they share no email domain; no
 * other spec uses them.
 */
export const STATEFUL_EMAIL_DOMAINS = ["quillmere.org", "pembrook.net", "ruthgard.io"] as const;

/** True for URLs the browser may load: the app and the per-item content origins (and no-network schemes). */
export function allowedHost(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol === "data:" || u.protocol === "about:" || u.protocol === "blob:") return true;
  if (u.protocol !== "http:") return false;
  return u.host === APP_HOST || (u.host.endsWith(CONTENT_SUFFIX) && u.host.length > CONTENT_SUFFIX.length);
}
