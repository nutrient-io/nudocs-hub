// The `viewer` capability (Milestone 6b, Option (a); docs/ARCHITECTURE.md, D30): returns the signed-in
// person's display name and email — and nothing else (no user id, role, org id, or token) — after
// owner approval and while the hub's visible viewer banner is active.
//
// This module runs zero SQL queries of its own: `runBridgeMethod` reads `users` (`display_name`,
// `email`) ONLY when `call.capability === "viewer"` after the capability gate passes and passes
// the frozen `{name, email}` on `scope.viewerIdentity`. Non-viewer modules never see it.

import { BridgeError, type BridgeMethod, type BridgeModule, type BridgeScope } from "./bridge.js";

function isPlainEmptyObject(v: unknown): boolean {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return false;
  return Reflect.ownKeys(v).length === 0;
}

const viewerGet: BridgeMethod<Record<string, never>> = {
  name: "viewer.get",
  writes: false,
  parse(params) {
    if (!isPlainEmptyObject(params)) throw new BridgeError("invalid_params");
    return {};
  },
  async run(_tx, scope: BridgeScope) {
    const id = scope.viewerIdentity;
    if (!id || typeof id.name !== "string" || typeof id.email !== "string") {
      throw new BridgeError("not_effective", "viewer");
    }
    return {
      result: { name: id.name, email: id.email },
      audit: { action: "bridge.viewer_read", detail: {} },
    };
  },
};

export const viewerBridgeModule: BridgeModule = Object.freeze({
  capability: "viewer",
  methods: Object.freeze([viewerGet as BridgeMethod]),
});
