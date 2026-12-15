// Where a bridge capability is effective (docs/ARCHITECTURE.md, Milestone 6, "Where a capability is
// effective "). Pure, beside renderModeFor: the hub passes the version's declared set, the
// item's grants, its data class and render mode, and the set of capabilities this build serves
// (the names in its registry of bridge methods). Nothing here reads configuration, and no
// argument opens a name: `served` has no default.

import type { DataClass, RenderMode } from "./modes.js";

export type CapabilityStatus = "effective" | "not_declared" | "not_approved" | "not_effective";

export interface CapabilityFacts {
  /** The version's declared set. */
  declared: readonly string[];
  /** The item's grants (`capability_grants`). */
  approved: readonly string[];
  dataClass: DataClass;
  /** renderModeFor(item). */
  mode: RenderMode;
  /** The capabilities whose methods this build registers. No default. */
  served: ReadonlySet<string>;
}

export interface CapabilityRule {
  dataClasses: readonly DataClass[];
  modes: readonly RenderMode[];
}

/**
 * Valid `connector:<system>` capability name (matches core's CAPABILITY_NAME_PATTERN suffix).
 * The literal `"connector:*"` key in CAPABILITY_RULES is a wildcard rule, never a capability name.
 */
const CONNECTOR_CAPABILITY = /^connector:[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Where each capability may be effective. A name without an entry is effective nowhere, so
 * unrecognised names can be declared and stored and are `not_effective`; so is every name on a
 * confidential or customer item, also with scripts turned on. M6a/M6b/M6c/M7/M8 (D8 Option
 * (a)): `state`, `viewer`, `files`, `ai`, and `connector:<system>` (via the frozen `"connector:*"`
 * wildcard rule) on working items in interactive mode only, still gated by `facts.served` so any
 * unconfigured or unregistered capability stays `not_effective`.
 */
export const CAPABILITY_RULES: Readonly<Record<string, CapabilityRule>> = Object.freeze({
  state: Object.freeze({
    dataClasses: Object.freeze(["working"] as const),
    modes: Object.freeze(["interactive"] as const),
  }),
  viewer: Object.freeze({
    dataClasses: Object.freeze(["working"] as const),
    modes: Object.freeze(["interactive"] as const),
  }),
  files: Object.freeze({
    dataClasses: Object.freeze(["working"] as const),
    modes: Object.freeze(["interactive"] as const),
  }),
  ai: Object.freeze({
    dataClasses: Object.freeze(["working"] as const),
    modes: Object.freeze(["interactive"] as const),
  }),
  "connector:*": Object.freeze({
    dataClasses: Object.freeze(["working"] as const),
    modes: Object.freeze(["interactive"] as const),
  }),
});

/**
 * The rule for `name`, only when it is the constant's own entry (never an inherited member) or a
 * valid `connector:<system>` capability matching the frozen `connector:*` rule.
 */
function ruleFor(name: string): CapabilityRule | null {
  if (CONNECTOR_CAPABILITY.test(name)) {
    return Object.hasOwn(CAPABILITY_RULES, "connector:*") ? (CAPABILITY_RULES["connector:*"] ?? null) : null;
  }
  if (name === "connector:*") return null;
  return Object.hasOwn(CAPABILITY_RULES, name) ? (CAPABILITY_RULES[name] ?? null) : null;
}

/**
 * The status of one capability. The first row that matches decides: not declared by the version
 * (`not_declared`); not served by this build, or not allowed by CAPABILITY_RULES for the data
 * class and mode (`not_effective`); not approved for the item (`not_approved`); otherwise
 * `effective`. "Not available" comes before "not approved", so nobody is told an approval is
 * missing where none would help.
 */
export function capabilityStatus(name: string, facts: CapabilityFacts): CapabilityStatus {
  if (!facts.declared.includes(name)) return "not_declared";
  const rule = ruleFor(name);
  const allowed = rule?.dataClasses.includes(facts.dataClass) && rule.modes.includes(facts.mode);
  if (!facts.served.has(name) || !allowed) return "not_effective";
  if (!facts.approved.includes(name)) return "not_approved";
  return "effective";
}

/** The declared names whose status is `effective`, sorted, each once. */
export function effectiveCapabilities(facts: CapabilityFacts): string[] {
  return [...new Set(facts.declared)].filter((n) => capabilityStatus(n, facts) === "effective").sort();
}
