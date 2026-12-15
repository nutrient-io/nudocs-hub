// The bridge relay's negative controls (e2e/bridge.spec.ts), in a module of their
// own so that a unit test can judge them without starting the runner (controls.ts spreads both
// into its BREACHES and ROWS). The rules are those of controls-lib.ts: a switched test is
// credited only when it failed on its own named assertion, never on a "fixture:" one.
import type { Breaches, Row } from "./controls-lib.js";

const ALL = ["chromium", "chromium-proxy", "firefox", "webkit"];
const CHR = ["chromium"];

export const BRIDGE_BREACHES: Breaches = {
  B1: /the app page must not pass on a call from a window that is not its shim/,
  B2: /the app page must not pass on a call behind a wrong nonce/,
  B3: /the shim must not pass on a result from a window that is not the app page/,
  B4: /the shim must not pass on a result behind a wrong nonce/,
  B5: /the shim must not pass on a message from a frame inside the artifact/,
  B6: /a mount whose shim .* must have no bridge/,
  B7: /the artifact's (address|base address|referrer) must not hold the nonce/,
  B8a: /the shim must not pass on a message that is not a string/,
  B8b: /the shim must not pass on a message over its cap/,
  B9: /the hub must store nothing for a page whose item has no approval/,
  B10: /the hub must refuse a body over its limit/,
  B11: /the fourth call must be rate_limited/,
};

export const BRIDGE_ROWS: Row[] = [
  {
    name: "SANDBOX_APP_NO_SOURCE_CHECK",
    env: { SANDBOX_APP_NO_SOURCE_CHECK: "1" },
    projects: ALL,
    grep: "B1 ",
    expect: ["B1"],
    note: "broker: event.source check off",
  },
  {
    name: "SANDBOX_APP_NO_NONCE_CHECK",
    env: { SANDBOX_APP_NO_NONCE_CHECK: "1" },
    projects: ALL,
    grep: "B2 ",
    expect: ["B2"],
    note: "broker: nonce check off",
  },
  {
    name: "SANDBOX_SHIM_NO_DOWN_SOURCE_CHECK",
    env: { SANDBOX_SHIM_NO_DOWN_SOURCE_CHECK: "1" },
    projects: ALL,
    grep: "B3 ",
    expect: ["B3"],
    note: "shim, downward: event.source check off",
  },
  {
    name: "SANDBOX_SHIM_NO_NONCE_CHECK",
    env: { SANDBOX_SHIM_NO_NONCE_CHECK: "1" },
    projects: ALL,
    grep: "B4 ",
    expect: ["B4"],
    note: "shim, downward: nonce check off",
  },
  {
    name: "SANDBOX_SHIM_NO_UP_SOURCE_CHECK",
    env: { SANDBOX_SHIM_NO_UP_SOURCE_CHECK: "1" },
    projects: ALL,
    grep: "B5 ",
    expect: ["B5"],
    note: "shim, upward: event.source check off",
  },
  {
    name: "SANDBOX_APP_NO_VERSION_CHECK",
    env: { SANDBOX_APP_NO_VERSION_CHECK: "1" },
    projects: ALL,
    grep: "B6 ",
    expect: ["B6"],
    note: "broker for any protocol number",
  },
  {
    name: "SANDBOX_KEEP_FRAGMENT",
    env: { SANDBOX_KEEP_FRAGMENT: "1" },
    projects: ALL,
    grep: "B7 ",
    expect: ["B7"],
    note: "the shim leaves the nonce in its address",
  },
  {
    name: "SANDBOX_SHIM_NO_TYPE_CHECK",
    env: { SANDBOX_SHIM_NO_TYPE_CHECK: "1" },
    projects: ALL,
    grep: "B8a |B8b ",
    expect: ["B8a"],
    note: "shim, upward: string check off",
  },
  {
    name: "SANDBOX_SHIM_NO_LENGTH_CHECK",
    env: { SANDBOX_SHIM_NO_LENGTH_CHECK: "1" },
    projects: ALL,
    grep: "B8a |B8b ",
    expect: ["B8b"],
    note: "shim, upward: cap check off",
  },
  {
    name: "HUB_NO_CAP_CHECK",
    env: { HUB_NO_CAP_CHECK: "1" },
    projects: CHR,
    grep: "B9 |B10 |B11 ",
    expect: ["B9"],
    note: "stub hub: approval check off (declaration and effectiveness stay on)",
  },
  {
    name: "HUB_NO_SIZE_LIMIT",
    env: { HUB_NO_SIZE_LIMIT: "1" },
    projects: CHR,
    grep: "B9 |B10 |B11 ",
    expect: ["B10"],
    note: "stub hub: body limit off",
  },
  {
    name: "HUB_NO_RATE_LIMIT",
    env: { HUB_NO_RATE_LIMIT: "1" },
    projects: CHR,
    grep: "B9 |B10 |B11 ",
    expect: ["B11"],
    note: "stub hub: rate limit off",
  },
];
