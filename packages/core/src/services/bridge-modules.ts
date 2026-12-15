// The build's own list of bridge modules (Milestone 6, docs/ARCHITECTURE.md "The registry and the
// methods"): what createApp serves when it is handed no list. The capabilities a build serves
// are read from this list and from nothing else. A file of its own, because a module
// imports bridge.ts (BridgeError) and bridge.ts would otherwise import the module back.

import type { BridgeModule } from "./bridge.js";
import { filesBridgeModule } from "./files.js";
import { stateBridgeModule } from "./state.js";
import { viewerBridgeModule } from "./viewer-capability.js";

/** The build's own modules: `state`, `viewer`, and `files`. */
export const BRIDGE_MODULES: readonly BridgeModule[] = Object.freeze([
  stateBridgeModule,
  viewerBridgeModule,
  filesBridgeModule,
]);
