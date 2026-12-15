// Isolation-suite configuration: origins, ports, users and the negative-control switches.
// This is the ONLY place that reads the environment. It turns switches into the package's
// UnsafeTestOverrides objects and the stub hub's own flags; the package never reads env.
//
// Three registrable domains on loopback, as in the spike (different ports, so both suites
// can exist side by side): app.hub.test / <label>.content.hubcontent.test / *.attacker.test.

import type { BrokerCheck } from "../src/client.js";
import type { ShimBridgeCheck, UnsafeTestOverrides } from "../src/index.js";

export const APP_PORT = 4410;
export const CONTENT_PORT = 4420;
export const EVIL_PORT = 4430;
export const STUN_PORT = 4431; // UDP sink: STUN binding requests
export const PRECONNECT_PORT = 4432; // TCP sink: raw connections (preconnect)
export const PROXY_PORT = 4440; // forward proxy (chromium-proxy, firefox, webkit)

export const LOCAL_HOST_SUFFIXES = [".hub.test", ".hubcontent.test", ".attacker.test"];
export const APP_HOST = "app.hub.test";
export const APP_ORIGIN = `http://${APP_HOST}:${APP_PORT}`;
export const CONTENT_TEMPLATE = `http://{label}.content.hubcontent.test:${CONTENT_PORT}`;
export const EVIL_HOST = "evil.attacker.test";
export const EVIL_ORIGIN = `http://${EVIL_HOST}:${EVIL_PORT}`;
export const CTL = `http://127.0.0.1:${APP_PORT}`;

const flag = (name: string) => process.env[name] === "1";

// ---- interactive-mode switches (names kept from the spike) --------------------------------
export const INSECURE = flag("SANDBOX_INSECURE");
const NO_INHERIT = flag("SANDBOX_NO_INHERIT"); // G2 layer (a): header frame-src *
const L2_NONE = process.env.SANDBOX_L2 === "none"; // G2 layer (b): no shim meta frame-src
const NO_RTC_STUB = flag("SANDBOX_NO_RTC_STUB");
const NO_SOURCE_CHECK = flag("SANDBOX_NO_SOURCE_CHECK");

// ---- static-mode switches (new) -----------------------------------------------------------
const STATIC_NO_SANITISER = flag("STATIC_NO_SANITISER");
const STATIC_NO_CSP = flag("STATIC_NO_CSP"); // shim header + artifact meta allow everything
const STATIC_INNER_ALLOW_SCRIPTS = flag("STATIC_INNER_ALLOW_SCRIPTS");
const STATIC_NO_LINK_NEUTRALISATION = flag("STATIC_NO_LINK_NEUTRALISATION");
const STATIC_NO_FRAME_SRC = flag("STATIC_NO_FRAME_SRC"); // both frame-src layers off

// ---- the bridge relay's switches (e2e/bridge.spec.ts B1-B8) ---------------------
// Each takes one check of the relay out: the app page's broker (SANDBOX_APP_*) or the shim's
// SHIM_INTERACTIVE_SCRIPT (SANDBOX_SHIM_*, SANDBOX_KEEP_FRAGMENT).
const APP_NO_SOURCE_CHECK = flag("SANDBOX_APP_NO_SOURCE_CHECK"); // B1
const APP_NO_NONCE_CHECK = flag("SANDBOX_APP_NO_NONCE_CHECK"); // B2
const SHIM_NO_DOWN_SOURCE_CHECK = flag("SANDBOX_SHIM_NO_DOWN_SOURCE_CHECK"); // B3
const SHIM_NO_NONCE_CHECK = flag("SANDBOX_SHIM_NO_NONCE_CHECK"); // B4
const SHIM_NO_UP_SOURCE_CHECK = flag("SANDBOX_SHIM_NO_UP_SOURCE_CHECK"); // B5
const APP_NO_VERSION_CHECK = flag("SANDBOX_APP_NO_VERSION_CHECK"); // B6
const KEEP_FRAGMENT = flag("SANDBOX_KEEP_FRAGMENT"); // B7
const SHIM_NO_TYPE_CHECK = flag("SANDBOX_SHIM_NO_TYPE_CHECK"); // B8, upward
const SHIM_NO_LENGTH_CHECK = flag("SANDBOX_SHIM_NO_LENGTH_CHECK"); // B8, upward

const SHIM_BRIDGE_CHECKS_OFF: ShimBridgeCheck[] = [
  ...(SHIM_NO_DOWN_SOURCE_CHECK ? (["down-source"] as const) : []),
  ...(SHIM_NO_NONCE_CHECK ? (["down-nonce"] as const) : []),
  ...(SHIM_NO_UP_SOURCE_CHECK ? (["up-source"] as const) : []),
  ...(SHIM_NO_TYPE_CHECK ? (["up-type"] as const) : []),
  ...(SHIM_NO_LENGTH_CHECK ? (["up-length"] as const) : []),
];

/** The broker's checks the harness viewer takes out (mountArtifact's unsafeTestOverrides). */
export const CLIENT_BRIDGE_CHECKS_OFF: BrokerCheck[] = [
  ...(APP_NO_SOURCE_CHECK ? (["source"] as const) : []),
  ...(APP_NO_NONCE_CHECK ? (["nonce"] as const) : []),
  ...(APP_NO_VERSION_CHECK ? (["version"] as const) : []),
];

// ---- stub-hub switches --------------------------------------------------------------------
export const HUB = {
  NO_ACCESS_CHECK: flag("HUB_NO_ACCESS_CHECK"),
  NO_NO_STORE: flag("HUB_NO_NO_STORE"),
  CONTENT_SERVES_BYTES: flag("HUB_CONTENT_SERVES_BYTES"),
  NO_COOP: flag("HUB_NO_COOP"),
  // the stub hub's bridge endpoint. NO_CAP_CHECK takes out the approval check only;
  // the stub's declaration and effectiveness checks stay on.
  NO_CAP_CHECK: flag("HUB_NO_CAP_CHECK"),
  NO_SIZE_LIMIT: flag("HUB_NO_SIZE_LIMIT"),
  NO_RATE_LIMIT: flag("HUB_NO_RATE_LIMIT"),
};

/** The stub hub's limit on a bridge call's body, set small so that B10 can cross it. */
export const STUB_BRIDGE_MAX_BYTES = 4096;
/** The cap of the shim the harness serves for B8's artifact, set small. */
export const STUB_SHIM_SMALL_CAP = 512;

const INSECURE_SANDBOX =
  "allow-scripts allow-same-origin allow-top-navigation allow-popups allow-forms allow-modals";

export const INTERACTIVE_OVERRIDES: UnsafeTestOverrides = {
  ...(INSECURE
    ? {
        innerSandbox: INSECURE_SANDBOX,
        permissiveArtifactCsp: true,
        permissiveShimCsp: true,
        anyFrameAncestors: true,
        noRtcSpeedBump: true,
        noMetaFrameSrc: true,
      }
    : {}),
  ...(NO_INHERIT ? { noHeaderFrameSrc: true } : {}),
  ...(L2_NONE ? { noMetaFrameSrc: true } : {}),
  ...(NO_RTC_STUB ? { noRtcSpeedBump: true } : {}),
  ...(NO_SOURCE_CHECK ? { noSourceCheck: true } : {}),
  ...(SHIM_BRIDGE_CHECKS_OFF.length ? { shimBridgeChecksOff: SHIM_BRIDGE_CHECKS_OFF } : {}),
  ...(KEEP_FRAGMENT ? { shimKeepFragment: true } : {}),
};

export const STATIC_OVERRIDES: UnsafeTestOverrides = {
  ...(STATIC_NO_SANITISER ? { staticSanitiserOff: true } : {}),
  ...(STATIC_NO_CSP ? { permissiveArtifactCsp: true, permissiveShimCsp: true } : {}),
  ...(STATIC_INNER_ALLOW_SCRIPTS ? { innerSandbox: "allow-scripts" } : {}),
  ...(STATIC_NO_LINK_NEUTRALISATION ? { noLinkNeutralisation: true } : {}),
  ...(STATIC_NO_FRAME_SRC ? { noHeaderFrameSrc: true, noMetaFrameSrc: true } : {}),
  ...(NO_SOURCE_CHECK ? { noSourceCheck: true } : {}),
};

export const CLIENT_NO_SOURCE_CHECK = NO_SOURCE_CHECK;

export function activeSwitches(): string[] {
  return Object.keys(process.env)
    .filter((k) => /^(SANDBOX_|HUB_|STATIC_)/.test(k))
    .map((k) => `${k}=${process.env[k]}`);
}

// ---- users --------------------------------------------------------------------------------
export const USERS: Record<string, { name: string; email: string }> = {
  alice: { name: "Alice Admin", email: "alice@example.test" },
  bob: { name: "Bob Builder", email: "bob@example.test" },
};
