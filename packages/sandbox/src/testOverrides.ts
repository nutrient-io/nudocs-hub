// UNSAFE: negative-control switches for the isolation suite only. Each one turns off exactly
// one protection so a test can be shown to fail without it. Production code paths never
// read configuration or the environment to fill this in: the hub passes nothing, which is
// the secure default. The test harness alone builds these objects (from its own env).

import type { SanitisePassFn } from "./sanitise.js";

export interface UnsafeTestOverrides {
  // ---- static mode ----
  /** Hand the raw HTML to the static shim (only the meta CSP is prepended). */
  staticSanitiserOff?: boolean;
  /** Leave link hrefs in place. */
  noLinkNeutralisation?: boolean;
  /** Replace the sanitiser pass (a non-idempotent pass must be refused). */
  sanitisePass?: SanitisePassFn;

  // ---- both modes ----
  /** Artifact <meta> CSP and shim header CSP become allow-everything. */
  permissiveArtifactCsp?: boolean;
  permissiveShimCsp?: boolean;
  /** Inner frame sandbox flags instead of the mode's own ("" / "allow-scripts"). */
  innerSandbox?: string;
  /** Shim header uses `frame-src *` (G2 layer a off). */
  noHeaderFrameSrc?: boolean;
  /** No <meta> frame-src in the shim document (G2 layer b off). */
  noMetaFrameSrc?: boolean;
  /** Shim ignores event.source (origin + nonce still checked). */
  noSourceCheck?: boolean;
  /** frame-ancestors * instead of the app origin. */
  anyFrameAncestors?: boolean;

  // ---- interactive mode ----
  noRtcSpeedBump?: boolean;

  // ---- interactive mode, the bridge relay in the shim (SHIM_INTERACTIVE_SCRIPT) ----
  /** Checks of the relay the shim leaves out, each by name (`data-bridge-off`). */
  shimBridgeChecksOff?: readonly ShimBridgeCheck[];
  /** The shim's message cap instead of BRIDGE_MESSAGE_MAX_CHARS (`data-bridge-max`). */
  shimBridgeMaxChars?: number;
  /** The shim's `ready` without a `bridge` field ("none"), or with this number. */
  shimBridgeReady?: "none" | number;
  /** The shim sends upward behind a nonce that is not the mount's. */
  shimBridgeWrongNonce?: boolean;
  /** The shim leaves the nonce in its address (B7's control). */
  shimKeepFragment?: boolean;
}

/** The interactive shim's checks of a bridge message, upward and downward, in hop-table order. */
export type ShimBridgeCheck =
  | "up-type"
  | "up-length"
  | "up-source"
  | "up-origin"
  | "down-type"
  | "down-length"
  | "down-origin"
  | "down-source"
  | "down-nonce";
