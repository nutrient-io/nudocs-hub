// The `state` capability (Milestone 6, docs/ARCHITECTURE.md "The registry and the methods" and "`state`
// "): a small key-value store per item, shared by everyone who can open it,
// a viewer included. Five methods: state.get, state.list, state.set, state.incr, state.delete.
//
// What holds it together:
// - A method is handed a transaction and a scope of exactly {orgId, itemId, limits}, and reads
//   and writes `artifact_state` and `artifact_state_revisions` and no other table. No row and no
//   answer names a person, a role, a writer or a time: who wrote is the dispatcher's audit
//   row, which this module asks for with the row's `bytes` only, never a key or a value.
// - A writing method runs under the item row lock the dispatcher already holds (runBridgeMethod,
//   step 11, Read Committed) and takes no second lock: each statement here sees every write that
//   committed before the lock was given, so two `state.incr` at the same moment both count.
// - Every write that is applied takes one revision of the item's state, a set of the value
//   already stored included; a refused write takes none. A revision is never given out twice,
//   so a version a page read earlier matches only while the key has not been written since.
// - When a write breaks more than one rule, the first in this order answers and nothing
//   changes: `invalid_params`, `too_large` (both in parse); then under the lock `conflict`,
//   `not_an_integer`, `limit_reached` with `number`, then `keys`, then `bytes`. The item's
//   limits are checked only against what a write adds, so a write that creates no key and leaves
//   the sum no larger is never refused, and neither is a delete.
// - A value is stored as the text JSON.stringify makes of the parsed value, and read back with
//   JSON.parse of that text, so a page reads the value it wrote. Versions on the wire are whole
//   numbers from 1 to Number.MAX_SAFE_INTEGER (0: not set).

import { type SQL, sql } from "drizzle-orm";
import { type Principal, RANK, resolveActor } from "../access.js";
import { actorFields, runAudited, writeAudit } from "../audit.js";
import type { Executor } from "../db/client.js";
import { STATE_KEY_PATTERN } from "../db/schema.js";
import { InvalidError, StateConflictError, TooLargeError } from "../errors.js";
import {
  BridgeError,
  type BridgeMethod,
  type BridgeModule,
  type BridgeScope,
  type StateLimits,
} from "./bridge.js";
import { type CoreDeps, requireItem } from "./common.js";

const KEY = new RegExp(STATE_KEY_PATTERN);
/** A prefix of `state.list`: 0 to 128 key characters. */
const PREFIX = /^[A-Za-z0-9._:-]{0,128}$/;
/** The deepest a value may nest: arrays and objects count one level each. */
export const STATE_MAX_DEPTH = 32;
/** The most entries one `state.list` answer holds, and its default. */
export const STATE_LIST_MAX = 100;
/** A `state.incr` step: a whole number from -STATE_INCR_MAX to STATE_INCR_MAX, not 0. */
export const STATE_INCR_MAX = 1_000_000_000;
/** The highest number state holds: a key's value after `state.incr`, and the item's revision. */
const TOP = Number.MAX_SAFE_INTEGER;
// U+0000 and an unpaired surrogate, which a page cannot store (the database's JSON types refuse
// or rewrite them, and a reader would not get back what was written).
const UNSTORABLE = new RegExp(
  `${String.fromCharCode(0)}|[\\ud800-\\udbff](?![\\udc00-\\udfff])|(?<![\\ud800-\\udbff])[\\udc00-\\udfff]`,
);

const invalid = () => new BridgeError("invalid_params");

// ---- Parameters -------------------------------------------------------------------------------

/** `params` has no member but those named, and every required one. */
function members(
  params: Record<string, unknown>,
  allowed: readonly string[],
  required: readonly string[],
): void {
  for (const k of Object.keys(params)) if (!allowed.includes(k)) throw invalid();
  for (const k of required) if (!Object.hasOwn(params, k)) throw invalid();
}

function keyOf(v: unknown): string {
  if (typeof v !== "string" || !KEY.test(v)) throw invalid();
  return v;
}

function wholeOf(v: unknown, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) throw invalid();
  return v;
}

/** `if_version`: left out, or a whole number from 0 (not set) to the top. */
function ifVersionOf(params: Record<string, unknown>): number | null {
  return Object.hasOwn(params, "if_version") ? wholeOf(params.if_version, 0, TOP) : null;
}

/**
 * A value as JSON.parse made it, checked: nested at most STATE_MAX_DEPTH levels, every number
 * finite, no string and no member name with U+0000 or an unpaired surrogate. Anything that is
 * not a JSON value at all is refused too (parse is also handed values the test makes itself).
 */
function assertStorable(value: unknown): void {
  const walk = (v: unknown, depth: number): void => {
    if (v === null || typeof v === "boolean") return;
    if (typeof v === "number") {
      if (!Number.isFinite(v)) throw invalid();
      return;
    }
    if (typeof v === "string") {
      if (UNSTORABLE.test(v)) throw invalid();
      return;
    }
    if (typeof v !== "object") throw invalid();
    if (depth >= STATE_MAX_DEPTH) throw invalid();
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
      return;
    }
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) throw invalid();
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (UNSTORABLE.test(k)) throw invalid();
      walk(x, depth + 1);
    }
  };
  walk(value, 0);
}

const utf8 = (s: string) => Buffer.byteLength(s, "utf8");

interface KeyParams {
  key: string;
}
interface ListParams {
  prefix: string;
  cursor: string | null;
  limit: number;
}
interface SetParams {
  key: string;
  /** JSON.stringify of the value: what is stored. */
  text: string;
  ifVersion: number | null;
}
interface IncrParams {
  key: string;
  by: number;
}
interface DeleteParams {
  key: string;
  ifVersion: number | null;
}

// ---- Rows ---------------------------------------------------------------------------------------

interface StoredKey {
  text: string;
  version: number;
  bytes: number;
}

async function rows(tx: Executor, query: SQL): Promise<Record<string, unknown>[]> {
  return (await tx.execute(query)) as unknown as Record<string, unknown>[];
}

/** A bigint the driver hands over as a string; state never stores one above the top. */
const num = (v: unknown) => Number(v);

async function readKey(tx: Executor, scope: BridgeScope, key: string): Promise<StoredKey | null> {
  const [r] = await rows(
    tx,
    sql`SELECT value::text AS text, version, bytes FROM artifact_state WHERE item_id = ${scope.itemId} AND key = ${key}`,
  );
  return r ? { text: String(r.text), version: num(r.version), bytes: num(r.bytes) } : null;
}

/** The item's revision now (0 before its first write). */
async function readRevision(tx: Executor, scope: BridgeScope): Promise<number> {
  const [r] = await rows(
    tx,
    sql`SELECT revision FROM artifact_state_revisions WHERE item_id = ${scope.itemId}`,
  );
  return r ? num(r.revision) : 0;
}

/** The item's keys and the sum of their `bytes`. */
async function readTotals(tx: Executor, scope: BridgeScope): Promise<{ keys: number; bytes: number }> {
  const [r] = await rows(
    tx,
    sql`SELECT count(*)::int AS keys, coalesce(sum(bytes), 0)::bigint AS bytes FROM artifact_state WHERE item_id = ${scope.itemId}`,
  );
  return { keys: num(r?.keys ?? 0), bytes: num(r?.bytes ?? 0) };
}

/**
 * The checks of a write after `conflict` and `not_an_integer`, in the design's order: the
 * revision past the top (`number`), then a new key over the key limit (`keys`), then a sum
 * that grows over the byte limit (`bytes`). `before` is the key's row, `after` the row's bytes
 * after the write (null for a delete). Each limit is checked only against what the write adds.
 */
async function checkLimits(
  tx: Executor,
  scope: BridgeScope,
  before: StoredKey | null,
  after: number | null,
): Promise<void> {
  if ((await readRevision(tx, scope)) >= TOP) throw new BridgeError("limit_reached", "number");
  if (after === null) return;
  const creates = before === null;
  const grows = after > (before?.bytes ?? 0);
  if (!creates && !grows) return;
  const totals = await readTotals(tx, scope);
  if (creates && totals.keys + 1 > scope.limits.maxKeys) throw new BridgeError("limit_reached", "keys");
  if (grows && totals.bytes - (before?.bytes ?? 0) + after > scope.limits.maxTotalBytes) {
    throw new BridgeError("limit_reached", "bytes");
  }
}

/** Takes the item's next revision (the first write inserts the row with 1). */
async function takeRevision(tx: Executor, scope: BridgeScope): Promise<number> {
  const [r] = await rows(
    tx,
    sql`INSERT INTO artifact_state_revisions (org_id, item_id, revision) VALUES (${scope.orgId}, ${scope.itemId}, 1)
        ON CONFLICT (item_id) DO UPDATE SET revision = artifact_state_revisions.revision + 1
        RETURNING revision`,
  );
  return num(r?.revision);
}

async function writeKey(
  tx: Executor,
  scope: BridgeScope,
  key: string,
  text: string,
  version: number,
  bytes: number,
) {
  await tx.execute(
    sql`INSERT INTO artifact_state (org_id, item_id, key, value, version, bytes, updated_at)
        VALUES (${scope.orgId}, ${scope.itemId}, ${key}, ${text}::json, ${version}, ${bytes}, now())
        ON CONFLICT (item_id, key) DO UPDATE
        SET value = excluded.value, version = excluded.version, bytes = excluded.bytes, updated_at = excluded.updated_at`,
  );
}

const written = (bytes: number) => ({ action: "artifact_state.write" as const, detail: { bytes } });

// ---- The methods ------------------------------------------------------------------------------

const get: BridgeMethod<KeyParams> = {
  name: "state.get",
  writes: false,
  parse(params) {
    members(params, ["key"], ["key"]);
    return { key: keyOf(params.key) };
  },
  async run(tx, scope, { key }) {
    const row = await readKey(tx, scope, key);
    return {
      result: row ? { value: JSON.parse(row.text), version: row.version } : { value: null, version: 0 },
    };
  },
};

const list: BridgeMethod<ListParams> = {
  name: "state.list",
  writes: false,
  parse(params) {
    members(params, ["prefix", "cursor", "limit"], []);
    let prefix = "";
    if (Object.hasOwn(params, "prefix")) {
      if (typeof params.prefix !== "string" || !PREFIX.test(params.prefix)) throw invalid();
      prefix = params.prefix;
    }
    let cursor: string | null = null;
    if (Object.hasOwn(params, "cursor")) {
      cursor = keyOf(params.cursor);
      if (!cursor.startsWith(prefix)) throw invalid();
    }
    const limit = Object.hasOwn(params, "limit") ? wholeOf(params.limit, 1, STATE_LIST_MAX) : STATE_LIST_MAX;
    return { prefix, cursor, limit };
  },
  async run(tx, scope, { prefix, cursor, limit }) {
    // Byte order, the prefix by starts_with (never an unescaped LIKE: `_` is a key character),
    // and one row more than the limit, to know whether the answer holds the last matching key.
    const found = await rows(
      tx,
      sql`SELECT key, value::text AS text, version FROM artifact_state
          WHERE item_id = ${scope.itemId} AND starts_with(key, ${prefix})
          ${cursor === null ? sql`` : sql`AND key COLLATE "C" > ${cursor}`}
          ORDER BY key COLLATE "C" LIMIT ${limit + 1}`,
    );
    // The body is measured as it fills: {"ok":true,"result":{"entries":[…],"next_cursor":…}}.
    // Each entry is measured as the answer would be if it ended there (with that entry's key as
    // the cursor, or null when it is the last matching key); there is no look-ahead for a later
    // entry whose null cursor would let more fit, so a page can end one entry early. The answer
    // is still within the limit, in key order, and every key is reached on a later page.
    const head = utf8('{"ok":true,"result":{"entries":[');
    const tail = (next: string | null) => utf8(`],"next_cursor":${JSON.stringify(next)}}}`);
    const entries: { key: string; value: unknown; version: number }[] = [];
    let size = head;
    let complete = true;
    for (let i = 0; i < found.length; i++) {
      const r = found[i] as Record<string, unknown>;
      if (i === limit) {
        complete = false;
        break;
      }
      const entry = { key: String(r.key), value: JSON.parse(String(r.text)), version: num(r.version) };
      const last = i === found.length - 1;
      const grown = size + (entries.length > 0 ? 1 : 0) + utf8(JSON.stringify(entry));
      // At least one entry when a key matches: a stored value always fits an answer.
      if (entries.length > 0 && grown + tail(last ? null : entry.key) > scope.limits.maxAnswerBytes) {
        complete = false;
        break;
      }
      entries.push(entry);
      size = grown;
    }
    const lastEntry = entries[entries.length - 1];
    return { result: { entries, next_cursor: complete || !lastEntry ? null : lastEntry.key } };
  },
};

const set: BridgeMethod<SetParams> = {
  name: "state.set",
  writes: true,
  parse(params, limits) {
    members(params, ["key", "value", "if_version"], ["key", "value"]);
    const key = keyOf(params.key);
    const ifVersion = ifVersionOf(params);
    assertStorable(params.value);
    const text = JSON.stringify(params.value);
    if (utf8(text) > limits.maxValueBytes) throw new BridgeError("too_large");
    return { key, text, ifVersion };
  },
  async run(tx, scope, { key, text, ifVersion }) {
    const before = await readKey(tx, scope, key);
    const current = before?.version ?? 0;
    if (ifVersion !== null && ifVersion !== current) throw new BridgeError("conflict", current);
    const bytes = key.length + utf8(text);
    await checkLimits(tx, scope, before, bytes);
    const version = await takeRevision(tx, scope);
    await writeKey(tx, scope, key, text, version, bytes);
    return { result: { version }, audit: written(bytes) };
  },
};

const incr: BridgeMethod<IncrParams> = {
  name: "state.incr",
  writes: true,
  parse(params) {
    members(params, ["key", "by"], ["key"]);
    const key = keyOf(params.key);
    const by = Object.hasOwn(params, "by") ? wholeOf(params.by, -STATE_INCR_MAX, STATE_INCR_MAX) : 1;
    if (by === 0) throw invalid();
    return { key, by };
  },
  async run(tx, scope, { key, by }) {
    const before = await readKey(tx, scope, key);
    let stored = 0;
    if (before) {
      const v: unknown = JSON.parse(before.text);
      if (typeof v !== "number" || !Number.isInteger(v)) throw new BridgeError("not_an_integer");
      stored = v;
    }
    const value = stored + by;
    if (!Number.isSafeInteger(stored) || !Number.isSafeInteger(value)) {
      throw new BridgeError("limit_reached", "number");
    }
    const text = JSON.stringify(value);
    const bytes = key.length + utf8(text);
    await checkLimits(tx, scope, before, bytes);
    const version = await takeRevision(tx, scope);
    await writeKey(tx, scope, key, text, version, bytes);
    return { result: { value, version }, audit: written(bytes) };
  },
};

const del: BridgeMethod<DeleteParams> = {
  name: "state.delete",
  writes: true,
  parse(params) {
    members(params, ["key", "if_version"], ["key"]);
    return { key: keyOf(params.key), ifVersion: ifVersionOf(params) };
  },
  async run(tx, scope, { key, ifVersion }) {
    const before = await readKey(tx, scope, key);
    // A key that is not set: nothing changes, whatever if_version says.
    if (!before) return { result: { deleted: false } };
    if (ifVersion !== null && ifVersion !== before.version) throw new BridgeError("conflict", before.version);
    await checkLimits(tx, scope, before, null);
    await takeRevision(tx, scope);
    await tx.execute(sql`DELETE FROM artifact_state WHERE item_id = ${scope.itemId} AND key = ${key}`);
    return { result: { deleted: true }, audit: written(before.bytes) };
  },
};

/** The `state` capability: its five methods. */
export const stateBridgeModule: BridgeModule<BridgeMethod> = Object.freeze({
  capability: "state",
  methods: Object.freeze([get, list, set, incr, del]) as readonly BridgeMethod[],
});

/** The limits of `state` the design gives as defaults (the hub reads ARTIFACT_STATE_* over them). */
export const DEFAULT_STATE_LIMITS: Omit<StateLimits, "maxAnswerBytes"> = Object.freeze({
  maxValueBytes: 16_384,
  maxKeys: 500,
  maxTotalBytes: 262_144,
});

// ---- Direct Hub / Agent / CLI APIs for artifact state ----------------------------------

export interface ArtifactStateEntry {
  key: string;
  value: unknown;
  version: number;
}

export interface ArtifactStateListOptions {
  prefix?: string;
  cursor?: string;
  limit?: number;
}

export interface ArtifactStateListResult {
  entries: ArtifactStateEntry[];
  nextCursor: string | null;
}

export interface SetArtifactStateInput {
  key: string;
  value: unknown;
  ifVersion?: number;
}

export interface DeleteArtifactStateInput {
  key: string;
  ifVersion?: number;
}

function assertApiKey(key: string): string {
  if (typeof key !== "string" || !KEY.test(key)) {
    throw new InvalidError("state key must be 1 to 128 characters of A-Za-z0-9._:-");
  }
  return key;
}

function assertApiIfVersion(ifVersion: number | undefined): number | null {
  if (ifVersion === undefined) return null;
  if (typeof ifVersion !== "number" || !Number.isSafeInteger(ifVersion) || ifVersion < 0 || ifVersion > TOP) {
    throw new InvalidError("if_version must be a non-negative safe integer");
  }
  return ifVersion;
}

function resolveApiStateLimits(limits?: Partial<Omit<StateLimits, "maxAnswerBytes">>): StateLimits {
  return {
    maxValueBytes: limits?.maxValueBytes ?? DEFAULT_STATE_LIMITS.maxValueBytes,
    maxKeys: limits?.maxKeys ?? DEFAULT_STATE_LIMITS.maxKeys,
    maxTotalBytes: limits?.maxTotalBytes ?? DEFAULT_STATE_LIMITS.maxTotalBytes,
    maxAnswerBytes: Number.MAX_SAFE_INTEGER,
  };
}

function mapLimitBridgeError(err: unknown): never {
  if (err instanceof BridgeError && err.code === "limit_reached") {
    throw new InvalidError(`artifact state limit reached (${String(err.extra ?? "limit")})`);
  }
  throw err;
}

/**
 * Reads a single artifact state key (`viewer+`). Works even if the `state` capability is not
 * currently approved on the item (stored state outlives revocations, matching stored files).
 */
export async function getArtifactState(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  rawKey: string,
): Promise<ArtifactStateEntry> {
  const key = assertApiKey(rawKey);
  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    const { item } = await requireItem(tx, actor, "item.get", itemId, RANK.viewer, { lock: false });
    const scope: BridgeScope = { orgId: item.orgId, itemId: item.id, limits: resolveApiStateLimits() };
    const row = await readKey(tx, scope, key);
    return row
      ? { key, value: JSON.parse(row.text), version: row.version }
      : { key, value: null, version: 0 };
  });
}

/**
 * Lists artifact state entries in byte-collated key order (`viewer+`), with optional prefix and
 * keyset cursor pagination.
 */
export async function listArtifactState(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  opts: ArtifactStateListOptions = {},
): Promise<ArtifactStateListResult> {
  const prefix = opts.prefix ?? "";
  if (typeof prefix !== "string" || !PREFIX.test(prefix)) {
    throw new InvalidError("prefix must be 0 to 128 characters of A-Za-z0-9._:-");
  }
  let cursor: string | null = null;
  if (opts.cursor !== undefined && opts.cursor !== "") {
    cursor = assertApiKey(opts.cursor);
    if (!cursor.startsWith(prefix)) {
      throw new InvalidError("cursor must start with prefix");
    }
  }
  const limit = opts.limit ?? STATE_LIST_MAX;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > STATE_LIST_MAX) {
    throw new InvalidError(`limit must be an integer from 1 to ${STATE_LIST_MAX}`);
  }
  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    const { item } = await requireItem(tx, actor, "item.get", itemId, RANK.viewer, { lock: false });
    const found = await rows(
      tx,
      sql`SELECT key, value::text AS text, version FROM artifact_state
          WHERE item_id = ${item.id} AND starts_with(key, ${prefix})
          ${cursor === null ? sql`` : sql`AND key COLLATE "C" > ${cursor}`}
          ORDER BY key COLLATE "C" LIMIT ${limit + 1}`,
    );
    const hasMore = found.length > limit;
    const page = hasMore ? found.slice(0, limit) : found;
    const entries: ArtifactStateEntry[] = page.map((r) => ({
      key: String(r.key),
      value: JSON.parse(String(r.text)),
      version: num(r.version),
    }));
    const last = entries[entries.length - 1];
    return { entries, nextCursor: hasMore && last ? last.key : null };
  });
}

/**
 * Writes one artifact state key (`editor+`, i.e. `publish` scope for agents), with optional
 * optimistic concurrency via `ifVersion`. Audits `artifact_state.write` with bytes only — never
 * a key or value.
 */
export async function setArtifactState(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  input: SetArtifactStateInput,
  limits?: Partial<Omit<StateLimits, "maxAnswerBytes">>,
): Promise<ArtifactStateEntry> {
  const key = assertApiKey(input.key);
  const ifVersion = assertApiIfVersion(input.ifVersion);
  try {
    assertStorable(input.value);
  } catch {
    throw new InvalidError("state value must be valid JSON without NUL bytes or lone surrogates");
  }
  const resolvedLimits = resolveApiStateLimits(limits);
  const text = JSON.stringify(input.value);
  const valueBytes = utf8(text);
  if (valueBytes > resolvedLimits.maxValueBytes) {
    throw new TooLargeError(valueBytes, resolvedLimits.maxValueBytes);
  }

  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    const { item } = await requireItem(tx, actor, "artifact_state.write", itemId, RANK.editor, {
      lock: true,
    });
    const scope: BridgeScope = { orgId: item.orgId, itemId: item.id, limits: resolvedLimits };
    const before = await readKey(tx, scope, key);
    const current = before?.version ?? 0;
    if (ifVersion !== null && ifVersion !== current) {
      throw new StateConflictError(current);
    }
    const bytes = key.length + valueBytes;
    try {
      await checkLimits(tx, scope, before, bytes);
    } catch (err) {
      mapLimitBridgeError(err);
    }
    const version = await takeRevision(tx, scope);
    await writeKey(tx, scope, key, text, version, bytes);
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "artifact_state.write",
      outcome: "allowed",
      itemId: item.id,
      detail: { method: "api.set", bytes },
    });
    return { key, value: JSON.parse(text), version };
  });
}

/**
 * Deletes one artifact state key (`editor+`, i.e. `publish` scope for agents), with optional
 * optimistic concurrency via `ifVersion`. Audits `artifact_state.write` when a key is removed.
 */
export async function deleteArtifactState(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  input: DeleteArtifactStateInput,
): Promise<{ key: string; deleted: boolean }> {
  const key = assertApiKey(input.key);
  const ifVersion = assertApiIfVersion(input.ifVersion);
  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    const { item } = await requireItem(tx, actor, "artifact_state.write", itemId, RANK.editor, {
      lock: true,
    });
    const scope: BridgeScope = { orgId: item.orgId, itemId: item.id, limits: resolveApiStateLimits() };
    const before = await readKey(tx, scope, key);
    if (!before) return { key, deleted: false };
    if (ifVersion !== null && ifVersion !== before.version) {
      throw new StateConflictError(before.version);
    }
    try {
      await checkLimits(tx, scope, before, null);
    } catch (err) {
      mapLimitBridgeError(err);
    }
    await takeRevision(tx, scope);
    await tx.execute(sql`DELETE FROM artifact_state WHERE item_id = ${item.id} AND key = ${key}`);
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "artifact_state.write",
      outcome: "allowed",
      itemId: item.id,
      detail: { method: "api.delete", bytes: before.bytes },
    });
    return { key, deleted: true };
  });
}
