// The people picker's search (piece 3). It reads the process's in-memory copy of
// the Slack directory and nothing else: no item, no grant, no database row. A search is not
// audited (directory data, which every Nutrient person already sees in Slack) and is
// rate-limited per person.

import type { SlackUser } from "@artifact-hub/core";

/** A query shorter than this lists nobody (one letter would match most of the directory). */
export const PEOPLE_QUERY_MIN = 2;
/** A longer query is refused as invalid. */
export const PEOPLE_QUERY_MAX = 64;
/** Most people one search returns. */
export const PEOPLE_RESULTS_MAX = 8;
/** Searches one person may make per window. Typing sends one per pause, so this is generous. */
export const PEOPLE_SEARCHES_PER_WINDOW = 30;
export const PEOPLE_SEARCH_WINDOW_MS = 10_000;
/** Longest a search waits for a directory sweep that is under way before answering from what is cached. */
export const PEOPLE_SWEEP_WAIT_MS = 1500;
/** Characters of a name sent to the page; Slack allows longer ones. */
const NAME_MAX = 80;

export interface PersonSuggestion {
  email: string;
  /** The member's real name, else their display name, else "". Untrusted: shown as plain text. */
  name: string;
  /** Immutable Hub user ID when resolved to a verified/bound Hub account. */
  user_id?: string;
}

export interface SearchPeopleOptions {
  /** Verified Slack-user-ID -> Hub user bindings for this org & Slack workspace. */
  boundUsers?: ReadonlyMap<string, { id: string; email: string }>;
  /** Hub emails already bound to an OIDC subject or a Slack binding (never hijack via unbound Slack email). */
  protectedEmails?: ReadonlySet<string>;
  /** Slack member IDs previously bound and then unbound/replaced (never fall back to email). */
  revokedSlackUserIds?: ReadonlySet<string>;
  /** Optional domain policy enforced against a bound Hub user's current email. */
  isEmailAllowed?: (email: string) => boolean;
  /** When true (AUTH_MODE=oidc), omit unbound Slack users so recycled emails cannot target predecessors. */
  requireBinding?: boolean;
}

const fold = (s: string) => s.normalize("NFKC").toLowerCase();

/**
 * The Nutrient people (`emailOf` returns null for anyone else) whose real name, display name
 * or email contains `query`, case-insensitively. Names and emails that start with the query come
 * first, then by name. At most `limit`, never the same person twice.
 */
export function searchPeople(
  members: readonly SlackUser[],
  emailOf: (user: SlackUser) => string | null,
  query: string,
  limit = PEOPLE_RESULTS_MAX,
  opts?: SearchPeopleOptions,
): PersonSuggestion[] {
  const q = fold(query.trim());
  if (q.length < PEOPLE_QUERY_MIN) return [];
  const boundUsers = opts?.boundUsers;
  const protectedEmails = opts?.protectedEmails;
  const revokedSlackUserIds = opts?.revokedSlackUserIds;
  const isEmailAllowed = opts?.isEmailAllowed;
  const requireBinding = opts?.requireBinding === true;
  const found = new Map<string, { person: PersonSuggestion; rank: number }>();
  for (const user of members) {
    const email = emailOf(user);
    if (!email) continue;
    const bound = boundUsers?.get(user.id);
    if (!bound) {
      if (requireBinding) continue;
      if (revokedSlackUserIds?.has(user.id)) continue;
      if (protectedEmails?.has(email.toLowerCase())) continue;
    } else if (isEmailAllowed && !isEmailAllowed(bound.email)) {
      continue;
    }
    const fields = [fold(user.realName), fold(user.displayName), fold(email)];
    if (bound && bound.email.toLowerCase() !== email.toLowerCase()) {
      fields.push(fold(bound.email));
    }
    if (!fields.some((f) => f.includes(q))) continue;
    const starts = fields.some((f) => f.startsWith(q) || f.split(/[\s.\-_@]+/).some((w) => w.startsWith(q)));
    const name = (user.realName.trim() || user.displayName.trim()).slice(0, NAME_MAX);
    const rank = starts ? 0 : 1;
    const dedupeKey = bound ? `user:${bound.id}` : `email:${email.toLowerCase()}`;
    // Always return the bound Hub user's own email as the actionable address while retaining the
    // Slack address in `fields` as a search alias, so both ID-based and email-based consumers
    // resolve to the bound Hub account (never a predecessor holding a recycled Slack email).
    const person: PersonSuggestion = bound
      ? { email: bound.email, name, user_id: bound.id }
      : { email, name };
    const earlier = found.get(dedupeKey);
    if (!earlier || rank < earlier.rank) found.set(dedupeKey, { person, rank });
  }
  return [...found.values()]
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        fold(a.person.name || a.person.email).localeCompare(fold(b.person.name || b.person.email)) ||
        a.person.email.localeCompare(b.person.email) ||
        (a.person.user_id ?? "").localeCompare(b.person.user_id ?? ""),
    )
    .slice(0, limit)
    .map((f) => f.person);
}

/**
 * A fixed-window count per caller, in memory in this process (so with two machines a person can
 * make twice as many searches; the bound is on load, not a security control).
 */
export class PerCallerRate {
  readonly #windows = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Counts one call. Returns 0 when it is allowed, else the seconds until the window ends. */
  take(caller: string): number {
    const now = this.now();
    const w = this.#windows.get(caller);
    if (!w || now - w.start >= this.windowMs) {
      // Forget callers whose window ended, so the map holds only people searching right now.
      if (this.#windows.size >= 1000)
        for (const [k, v] of this.#windows) if (now - v.start >= this.windowMs) this.#windows.delete(k);
      this.#windows.set(caller, { start: now, count: 1 });
      return 0;
    }
    if (w.count < this.max) {
      w.count++;
      return 0;
    }
    return Math.max(1, Math.ceil((w.start + this.windowMs - now) / 1000));
  }
}
