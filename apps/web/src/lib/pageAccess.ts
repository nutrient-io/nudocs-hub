// The item page's "Page access" tab in words ("Screens"): one line per capability
// the item's current version declares, then one per grant that version does not declare. Every
// state and button comes from what `get` reported (`capabilities`): nothing here works out a
// status of its own. Names are plain text and are rendered as text.

import type { ItemCapabilities } from "../api/types";

// The design's words, exactly.
export const APPROVED = "Approved";
export const WAITING = "Waiting for the owner's approval";
export const NOT_AVAILABLE = "Not available for this item";
export const NOT_AVAILABLE_APPROVED_EARLIER = "Not available for this item. Approved earlier.";
export const APPROVED_EARLIER_NOT_ASKED = "Approved earlier. This version does not ask for it.";
export const ASKS_FOR_NOTHING = "This page asks for nothing.";
export const REVOKE_NOTE =
  "Revoking stops the page getting new data. It does not remove what the page already stored.";

/** The risk an approval accepts, for the confirmation (the owner accepts it in person). */
export const APPROVE_RISK =
  "A page that runs scripts can send out anything it is given, and the hub cannot stop that. Only approve if you trust whatever produced this page.";

/** Plain-English display names for capabilities; the technical key stays visible alongside them. */
const LABELS: Record<string, string> = {
  state: "Shared data",
  files: "File storage",
  viewer: "Viewer identity",
  ai: "AI assistant",
  "connector:linear": "Linear read access",
  "connector:github": "GitHub read access",
};

export function capabilityLabel(name: string): string {
  const own = Object.hasOwn(LABELS, name) ? LABELS[name] : undefined;
  if (own !== undefined) return own;
  if (name.startsWith("connector:")) {
    const system = name.slice("connector:".length);
    if (system.length > 0) {
      return `${system[0]?.toUpperCase() ?? ""}${system.slice(1)} read access`;
    }
  }
  return name;
}

/** What a capability lets the page do. `state`'s is the design's; the others are this app's. */
const SENTENCES: Record<string, string> = {
  state: "Save shared data. Everyone who can open this item can read and change it through the page.",
  files: "Store files. Everyone who can open this item can add and read them through the page.",
  viewer: "See who is viewing. The page can see the name and email of each person who opens this item.",
  ai: "Ask an AI model. The page can send what it is given to a model and show the answer.",
  "connector:linear": "Read Linear. The page can read Linear issues and teams through the hub.",
  "connector:github":
    "Read GitHub. The page can read GitHub pull requests, issues, and workflow runs through the hub.",
};

export function capabilitySentence(name: string): string {
  const own = Object.hasOwn(SENTENCES, name) ? SENTENCES[name] : undefined;
  if (own !== undefined) return own;
  if (name.startsWith("connector:")) {
    const system = name.slice("connector:".length);
    if (system.length > 0) {
      return `Reach ${system}. The page can read data from ${system} through the hub.`;
    }
  }
  return "This app does not know what this lets the page do.";
}

export interface PageAccessLine {
  name: string;
  /** Plain-English heading shown above or beside the technical capability key. */
  label: string;
  /** What the capability lets the page do. */
  sentence: string;
  /** The state in the design's words. */
  state: string;
  /** The hub's status for a declared name, as it came; null for a grant the version does not declare. */
  status: string | null;
  /** The current version declares it. */
  declared: boolean;
  /** The item has a grant for it (from `approved`, apart from the state). */
  granted: boolean;
  /** The owner may approve it here: a waiting line, and `can_approve`. */
  approve: boolean;
  /** The owner may revoke it here: a grant, whatever the state, and `can_approve`. */
  revoke: boolean;
}

export interface PageAccess {
  /**
   * The object describes another version than the item's current one (`get` read them apart,
   * and a version was published in between): nothing in it may be shown as current.
   */
  stale: boolean;
  lines: PageAccessLine[];
  /** "This page asks for nothing." when there is no line at all; else null. */
  empty: string | null;
  /** What revoking does and does not do, when some line offers Revoke; else null. */
  revokeNote: string | null;
}

/** The state of a declared name in words. A status this app does not know offers nothing. */
function declaredState(status: string | null, granted: boolean): string {
  if (status === "effective") return APPROVED;
  if (status === "not_approved") return WAITING;
  return granted ? NOT_AVAILABLE_APPROVED_EARLIER : NOT_AVAILABLE;
}

/**
 * `currentVersionId`: the item's `current_version_id` from the same answer. When the object
 * names another version, the answer is stale and carries no line (review round 1).
 */
export function pageAccessLines(c: ItemCapabilities, currentVersionId: string): PageAccess {
  if (c.version_id !== currentVersionId) return { stale: true, lines: [], empty: null, revokeNote: null };
  const granted = new Set(c.approved);
  const declared = new Set(c.declared);
  const lines: PageAccessLine[] = [
    ...c.declared.map((name) => {
      const status = Object.hasOwn(c.status, name) ? (c.status[name] ?? null) : null;
      const has = granted.has(name);
      return {
        name,
        label: capabilityLabel(name),
        sentence: capabilitySentence(name),
        state: declaredState(status, has),
        status,
        declared: true,
        granted: has,
        approve: c.can_approve && status === "not_approved",
        revoke: c.can_approve && has,
      };
    }),
    ...c.approved
      .filter((name) => !declared.has(name))
      .map((name) => ({
        name,
        label: capabilityLabel(name),
        sentence: capabilitySentence(name),
        state: APPROVED_EARLIER_NOT_ASKED,
        status: null,
        declared: false,
        granted: true,
        approve: false,
        revoke: c.can_approve,
      })),
  ];
  return {
    stale: false,
    lines,
    empty: lines.length === 0 ? ASKS_FOR_NOTHING : null,
    revokeNote: lines.some((l) => l.revoke) ? REVOKE_NOTE : null,
  };
}
