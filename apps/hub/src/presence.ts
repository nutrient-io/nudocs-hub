// Hub-native live multi-user presence tracker.
//
// Tracks which authenticated human users currently have an item open (viewing or editing).
// - Strictly hub-side (outside the sandbox iframe): preserves D30 viewer anonymity inside HTML artifacts.
// - Bounded in-memory per-instance store with TTL expiry (default 45 s), max viewers per item, and max items.
// - Zero external dependencies; clean upgrade seam for upstream Nutrient Web SDK presence.

import type { EffectiveRole } from "@artifact-hub/core";

export type PresenceMode = "viewing" | "editing";

export interface PresenceViewer {
  userId: string;
  name: string;
  email: string;
  role: EffectiveRole;
  mode: PresenceMode;
  lastSeenAt: string;
}

interface StoredPresence {
  userId: string;
  name: string;
  email: string;
  role: EffectiveRole;
  mode: PresenceMode;
  lastSeenMs: number;
}

export const DEFAULT_PRESENCE_TTL_MS = 45_000;
export const MAX_VIEWERS_PER_ITEM = 200;
export const MAX_PRESENCE_ITEMS = 10_000;

export interface PresenceStoreOptions {
  ttlMs?: number;
  now?: () => number;
}

export class PresenceStore {
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #items = new Map<string, Map<string, StoredPresence>>();

  constructor(opts: PresenceStoreOptions = {}) {
    this.#ttlMs = opts.ttlMs ?? DEFAULT_PRESENCE_TTL_MS;
    this.#now = opts.now ?? Date.now;
  }

  #key(orgId: string, itemId: string): string {
    return `${orgId}\0${itemId}`;
  }

  #pruneItem(key: string, nowMs: number): Map<string, StoredPresence> | undefined {
    const map = this.#items.get(key);
    if (!map) return undefined;
    for (const [uid, entry] of map) {
      if (nowMs - entry.lastSeenMs >= this.#ttlMs) {
        map.delete(uid);
      }
    }
    if (map.size === 0) {
      this.#items.delete(key);
      return undefined;
    }
    return map;
  }

  #evictIfFull(nowMs: number): void {
    if (this.#items.size < MAX_PRESENCE_ITEMS) return;
    for (const k of this.#items.keys()) {
      this.#pruneItem(k, nowMs);
      if (this.#items.size < MAX_PRESENCE_ITEMS) return;
    }
    // Still full: drop oldest-inserted bucket to keep memory strictly bounded.
    const oldest = this.#items.keys().next().value;
    if (oldest !== undefined) this.#items.delete(oldest);
  }

  heartbeat(
    orgId: string,
    itemId: string,
    viewer: { userId: string; name: string; email: string; role: EffectiveRole; mode: PresenceMode },
  ): PresenceViewer[] {
    const nowMs = this.#now();
    const key = this.#key(orgId, itemId);
    let map = this.#pruneItem(key, nowMs);
    if (!map) {
      this.#evictIfFull(nowMs);
      map = new Map();
      this.#items.set(key, map);
    }
    if (!map.has(viewer.userId) && map.size >= MAX_VIEWERS_PER_ITEM) {
      // Evict the stalest viewer in this item bucket.
      let stalestId: string | null = null;
      let stalestMs = Infinity;
      for (const [uid, e] of map) {
        if (e.lastSeenMs < stalestMs) {
          stalestMs = e.lastSeenMs;
          stalestId = uid;
        }
      }
      if (stalestId !== null) map.delete(stalestId);
    }
    map.set(viewer.userId, {
      userId: viewer.userId,
      name: viewer.name,
      email: viewer.email,
      role: viewer.role,
      mode: viewer.mode,
      lastSeenMs: nowMs,
    });
    return this.#format(map);
  }

  leave(orgId: string, itemId: string, userId: string): void {
    const key = this.#key(orgId, itemId);
    const map = this.#items.get(key);
    if (!map) return;
    map.delete(userId);
    if (map.size === 0) this.#items.delete(key);
  }

  list(orgId: string, itemId: string): PresenceViewer[] {
    const map = this.#pruneItem(this.#key(orgId, itemId), this.#now());
    return map ? this.#format(map) : [];
  }

  #format(map: Map<string, StoredPresence>): PresenceViewer[] {
    return [...map.values()]
      .sort((a, b) => {
        if (a.mode !== b.mode) return a.mode === "editing" ? -1 : 1;
        return b.lastSeenMs - a.lastSeenMs || a.userId.localeCompare(b.userId);
      })
      .map((e) => ({
        userId: e.userId,
        name: e.name,
        email: e.email,
        role: e.role,
        mode: e.mode,
        lastSeenAt: new Date(e.lastSeenMs).toISOString(),
      }));
  }
}
