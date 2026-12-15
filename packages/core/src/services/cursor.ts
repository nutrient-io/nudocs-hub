// Opaque keyset cursors: base64url of [timestamp text with microseconds, id]. A cursor is
// decoded without touching the database, so a cursor naming someone else's row reveals
// nothing; it only positions the page.

import { InvalidError } from "../errors.js";
import { normalizeId } from "../ids.js";

const TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;

export const MAX_PAGE_SIZE = 100;

/**
 * `extra` is two numbers only the comments list uses (services/comments.ts): a position inside
 * the row the cursor names (0 for none), and the walk's starting high-water mark.
 */
export function encodeCursor(ts: string, id: string, extra?: { within: number; mark: number }): string {
  const parts = extra === undefined ? [ts, id] : [ts, id, extra.within, extra.mark];
  return Buffer.from(JSON.stringify(parts), "utf8").toString("base64url");
}

/** A real instant, not only the shape of one (2026-02-30 has the shape and no day). */
const realInstant = (ts: string) => {
  const d = new Date(ts);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 19) === ts.slice(0, 19);
};

const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/** A cursor with `extra` parts is refused unless `opts.extra` allows them. */
export function decodeCursor(
  cursor: string,
  opts: { extra?: boolean } = {},
): { ts: string; id: string; extra?: { within: number; mark: number } } {
  try {
    if (!/^[A-Za-z0-9_-]{1,512}$/.test(cursor)) throw new Error("format");
    const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      Array.isArray(parsed) &&
      (parsed.length === 2 || (opts.extra === true && parsed.length === 4)) &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string" &&
      TS.test(parsed[0]) &&
      realInstant(parsed[0])
    ) {
      const id = normalizeId(parsed[1]);
      if (!id) throw new Error("id");
      if (parsed.length === 2) return { ts: parsed[0], id };
      if (count(parsed[2]) && count(parsed[3])) {
        return { ts: parsed[0], id, extra: { within: parsed[2], mark: parsed[3] } };
      }
    }
  } catch {}
  throw new InvalidError("invalid cursor");
}

export const ITEM_SORT_KEYS = ["updated_at", "title", "kind"] as const;
export type ItemSortKey = (typeof ITEM_SORT_KEYS)[number];
export const SORT_DIRS = ["asc", "desc"] as const;
export type SortDir = (typeof SORT_DIRS)[number];

const SORT_KEY_MAX_CODEPOINTS = 300;
const SORT_CURSOR_MAX_ENCODED = 2560;

/** Keyset cursor for explicitly sorted item lists: opaque, verified without touching the DB. */
export function encodeSortCursor(sort: ItemSortKey, dir: SortDir, key: string, id: string): string {
  return Buffer.from(JSON.stringify({ v: 2, s: sort, d: dir, k: key, id }), "utf8").toString("base64url");
}

export function decodeSortCursor(
  cursor: string,
  expectedSort: ItemSortKey,
  expectedDir: SortDir,
): { key: string; id: string } {
  try {
    if (!/^[A-Za-z0-9_-]{1,2560}$/.test(cursor) || cursor.length > SORT_CURSOR_MAX_ENCODED) {
      throw new Error("format");
    }
    const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).v === 2 &&
      (parsed as Record<string, unknown>).s === expectedSort &&
      (parsed as Record<string, unknown>).d === expectedDir &&
      typeof (parsed as Record<string, unknown>).k === "string" &&
      typeof (parsed as Record<string, unknown>).id === "string"
    ) {
      const k = (parsed as { k: string }).k;
      const id = normalizeId((parsed as { id: string }).id);
      if (!id || [...k].length > SORT_KEY_MAX_CODEPOINTS) throw new Error("bounds");
      if (expectedSort === "updated_at" && (!TS.test(k) || !realInstant(k))) throw new Error("ts");
      return { key: k, id };
    }
  } catch {}
  throw new InvalidError("invalid cursor");
}

export function pageSize(limit: number | undefined, fallback = 50): number {
  const n = limit ?? fallback;
  if (!Number.isInteger(n) || n < 1 || n > MAX_PAGE_SIZE) {
    throw new InvalidError(`limit must be an integer from 1 to ${MAX_PAGE_SIZE}`);
  }
  return n;
}
