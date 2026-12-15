// The second exit check, the proof (Milestone 6, D30, H8, H16; docs/ARCHITECTURE.md "The second exit
// check as a test: the proof "): the hub's half and the registry's check in two parts. The
// page's half is in apps/web/e2e/stateful.spec.ts.
//
// Three people of different roles on one item and one version, its owner, an editor and a
// viewer, who share no id, name, word of a name, email part or email domain: each renders the
// same four items and sends the same list of requests, with the item's state put back before
// each person's run. The render answers are equal in every member but render_id, every bridge
// answer and error byte for byte equal, and none holds any of the three people's strings. The
// registered modules are handed to createApp wrapped, so the test sees every `run`: each is
// handed three arguments and a scope of exactly orgId, itemId and limits (part one), and the
// statements made while a run is under way name no table but the module's own (part two, read
// from the query logger of the hub's database connection).
//
// Everything is run once, in beforeAll, and each part is its own case, so a control fails the
// part it names. Nothing else is claimed: see "What it does not cover" in the design.
import { randomBytes } from "node:crypto";
import {
  type AnyBridgeMethod,
  BRIDGE_MODULES,
  type BridgeExternalMethod,
  type BridgeMethod,
  type BridgeModule,
  type BridgeScope,
  blobKey,
  ConnectorRegistry,
  connect,
  connectorBridgeModules,
  createAiBridgeModule,
  type DbHandle,
  DwsAiGatewayClient,
  isExternalBridgeMethod,
  linearConnectorFromEnv,
  MemoryBlobStore,
  sha256Hex,
} from "@artifact-hub/core";
import { type FakeAiGateway, startFakeAiGateway } from "@artifact-hub/core/testing/ai";
import { FakeLinear, type FakeLinearRequest } from "@artifact-hub/core/testing/linear";
import {
  BRIDGE_ANSWER_MAX_BYTES,
  BRIDGE_FILE_ID_HEADER,
  BRIDGE_FILE_MEDIA_TYPE_HEADER,
  BRIDGE_FILE_NAME_HEADER,
  BRIDGE_FILE_SIZE_HEADER,
  BRIDGE_MESSAGE_MAX_CHARS,
  BRIDGE_VIEWER_NOTICE_HEADER,
} from "@artifact-hub/sandbox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { BridgeService } from "../src/bridge.js";
import { loadConfig } from "../src/config.js";
import { APP_ORIGIN, baseEnv, json, session, silentLog, useTestDatabase } from "./helpers.js";

const t = useTestDatabase();

// biome-ignore lint/suspicious/noExplicitAny: answers are JSON read back from the wire
type Json = any;

// ---- The three people ---------------------------------------------------------------------

/**
 * Made so that nothing about one equals anything about another, and none of these strings
 * occurs anywhere else in the fixtures (checked below). The ids are the hub's own, read after
 * the first sign-in.
 */
const PEOPLE = [
  { role: "owner", local: "brannoch", domain: "quillmere.org", name: "Isolde Varnhagen" },
  { role: "editor", local: "tezzaro", domain: "pembrook.net", name: "Okonkwo Lindqvist" },
  { role: "viewer", local: "malvesty", domain: "ruthgard.io", name: "Fenwick Abernathy" },
] as const;
type Person = (typeof PEOPLE)[number] & { email: string; id: string };

/** Every string of a person that must not reach a page, the words of a name and the parts of an email apart. */
const stringsOf = (p: Person) => [p.id, p.email, p.local, p.domain, p.name, ...p.name.split(" ")];

// ---- The registered modules, wrapped ------------------------------------------------------

/** The tables each registered module may name. A registered module without a list fails. */
const MODULE_TABLES: Record<string, readonly string[]> = {
  state: ["artifact_state", "artifact_state_revisions"],
  viewer: [],
  files: ["artifact_files", "artifact_file_revisions"],
  ai: [],
  "connector:linear": [],
};

/** Methods the test adds to a registered module's wrapper (empty; a control fills it). */
const CONTROL_METHODS: Record<string, AnyBridgeMethod[]> = {};

/**
 * An object as a run was handed it, read member by member at the wrapper: its prototype (only
 * Object.prototype or null pass), its own property names, whether every one is a data property
 * (no getter, no setter), and the own data values. Nothing inherited is lost: a prototype that is
 * not Object.prototype fails by itself (review round 2).
 */
interface ObjectSeen {
  proto: "Object.prototype" | "null" | "other";
  keys: string[];
  allData: boolean;
  /**
   * The own data values as [name, value] pairs, sorted by name: a list, so no name can be lost
   * (an assignment of `__proto__` to a plain object would call its setter; review of #87).
   */
  values: [string, unknown][];
}
function objectSeen(o: unknown): ObjectSeen {
  if (o === null || typeof o !== "object") return { proto: "other", keys: [], allData: false, values: [] };
  const proto = Object.getPrototypeOf(o);
  const own = Reflect.ownKeys(o).map((k) => [k, Reflect.getOwnPropertyDescriptor(o, k)] as const);
  const keys = own.map(([k]) => String(k)).sort();
  const allData = own.every(([, d]) => d !== undefined && "value" in d);
  const values: [string, unknown][] = [];
  for (const [k, d] of own) if (d && "value" in d) values.push([String(k), d.value]);
  values.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return {
    proto: proto === Object.prototype ? "Object.prototype" : proto === null ? "null" : "other",
    keys,
    allData,
    values,
  };
}

/** An object's or a function's own property names (symbols and non-enumerable ones too), sorted. */
const ownNames = (o: unknown): string[] =>
  o !== null && (typeof o === "object" || typeof o === "function")
    ? Reflect.ownKeys(o).map(String).sort()
    : [];

/** How deep the walk of a transaction goes. A drizzle transaction's graph ends at 13 (probed). */
const TX_WALK_DEPTH = 16;

/**
 * A transaction as a run was handed it, walked breadth first from the transaction object: every
 * object and function reached through own enumerable data properties, in name order, to
 * TX_WALK_DEPTH, each met once (a second meeting is written as the path of the first, so cycles
 * end). One line per node, its own property names (symbols and non-enumerable ones too); one per
 * own data property, its primitive value, or its type when it is an object or a function that is
 * not walked (not enumerable); an accessor is written as such and never called. `cut` counts the
 * nodes at the depth bound whose members were not walked. Compared line by line with a
 * transaction the test opens itself on the same pool, so a caller field put on the transaction,
 * its session or anything beneath them (the review's example: tx.session.dialect) is seen (final
 * review, F5). Two ordinary transactions walk alike: probed ten times over four transactions each
 * (two of them at once), at depths 6 to 1000, no line differed; the test checks it again, with a
 * transaction before the runs and one after them.
 */
interface TxWalk {
  lines: string[];
  cut: number;
}
const byName = (a: string | symbol, b: string | symbol) =>
  String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
function txWalk(tx: unknown): TxWalk {
  const lines: string[] = [];
  const firstPath = new Map<object, string>();
  let cut = 0;
  let level: [string, object][] = [];
  const meet = (path: string, o: object, into: [string, object][]) => {
    const first = firstPath.get(o);
    if (first !== undefined) {
      lines.push(`${path} = seen at ${first}`);
      return;
    }
    firstPath.set(o, path);
    into.push([path, o]);
  };
  if (tx !== null && (typeof tx === "object" || typeof tx === "function")) meet("tx", tx, level);
  for (let depth = 0; level.length > 0; depth++) {
    const next: [string, object][] = [];
    for (const [path, o] of level) {
      const keys = Reflect.ownKeys(o).sort(byName);
      lines.push(`${path} : ${typeof o} [${keys.map(String).join(",")}]`);
      if (depth === TX_WALK_DEPTH) {
        if (keys.length > 0) cut++;
        continue;
      }
      for (const k of keys) {
        const at = `${path}.${String(k)}`;
        const d = Reflect.getOwnPropertyDescriptor(o, k);
        if (!d) continue;
        if (!("value" in d)) lines.push(`${at} = accessor`);
        else if (d.value === null || (typeof d.value !== "object" && typeof d.value !== "function"))
          lines.push(`${at} = ${typeof d.value}:${String(d.value)}`);
        else if (d.enumerable) meet(at, d.value, next);
        else lines.push(`${at} = ${typeof d.value}, not enumerable`);
      }
    }
    level = next;
  }
  return { lines, cut };
}
/** The lines of a walk that differ from the baseline's, "-" missing and "+" added (at most 20). */
function txDiff(walk: TxWalk, baseline: TxWalk | null): string[] {
  if (baseline === null) return ["no baseline"];
  const a = new Set(baseline.lines);
  const b = new Set(walk.lines);
  return [
    ...baseline.lines.filter((x) => !b.has(x)).map((x) => `- ${x}`),
    ...walk.lines.filter((x) => !a.has(x)).map((x) => `+ ${x}`),
  ].slice(0, 20);
}

/**
 * What part two refuses in a statement made while a run is under way: reads of the database
 * session's state or of the catalogue, where a dispatcher could leave the caller without naming
 * a table (set_config or SET, then current_setting or SHOW; the review of #87, the last try, and
 * the final review, F5). Settings: SHOW anywhere in a statement, current_setting, set_config,
 * application_name. The session's roles: current_user, session_user, current_role, system_user,
 * user. Its connection: inet_client_addr, inet_client_port, inet_server_addr, inet_server_port.
 * Its query, schemas, database and the catalogue: current_query, current_schema(s),
 * current_database, current_catalog, information_schema, and every pg_ name (pg_stat_activity,
 * pg_backend_pid, pg_settings, pg_catalog and the rest).
 */
const SESSION_STATE =
  /\b(show|current_setting|set_config|application_name|current_user|session_user|current_role|system_user|user|inet_client_addr|inet_client_port|inet_server_addr|inet_server_port|current_query|current_schemas?|current_database|current_catalog|information_schema|pg_\w+)\b/i;

/** The item and person the request being sent names (set by `bridge` below, read by the wrapper's run). */
let sentToItem: string | null = null;
let sentByPerson: Person | null = null;

interface RunSeen {
  capability: string;
  method: string;
  external: boolean;
  args: number;
  /** The transaction, as handed in: the lines of its walk that differ from the baseline's ([] for external methods). */
  tx: string[];
  /** For external methods: whether the 3rd argument is an AbortSignal. */
  signalIsAbortSignal: boolean;
  /**
   * As run / runExternal was entered: whether its receiver is the method object
   * the dispatcher was handed, and the own names of that receiver and of the module.
   */
  entry: { receiverIsTheMethod: boolean; receiver: string[]; module: string[] };
  /** The scope, its limits, and (only for `viewer`) its viewerIdentity, as handed in. */
  scope: ObjectSeen;
  limits: ObjectSeen;
  viewerIdentity: ObjectSeen | null;
  viewerIdentityFrozen: boolean;
  /** The item and person the call was sent for, as the fixture knows them. */
  sentTo: string | null;
  sentBy: Person | null;
  /** Whether the parsed-params argument is exactly what the method's own parse returned for this call. */
  paramsAsParsed: boolean;
}
const runs: RunSeen[] = [];
/** What the last parse returned (calls are sent one at a time, so it is the run's own call). */
let lastParsed: { method: string; value: unknown } | null = null;

/**
 * Strict equality of two values made of plain objects, arrays and scalars: the same type, the
 * same own keys (none extra, none missing) and equal members, at any depth.
 */
function exactlyEqual(a: unknown, b: unknown): boolean {
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return Object.is(a, b);
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  const ka = Reflect.ownKeys(a).sort();
  const kb = Reflect.ownKeys(b).sort();
  if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) return false;
  return ka.every((k) =>
    exactlyEqual((a as Record<string | symbol, unknown>)[k], (b as Record<string | symbol, unknown>)[k]),
  );
}

/**
 * A copy of a value as it is now, so a later change to the original cannot hide what was handed
 * in. Each member is defined, never assigned, so a member named `__proto__` stays an own member;
 * the copy keeps the original's prototype, which exactlyEqual compares.
 */
const snapshot = (v: unknown): unknown => {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(snapshot);
  const copy = Object.create(Object.getPrototypeOf(v)) as object;
  for (const k of Reflect.ownKeys(v)) {
    const d = Reflect.getOwnPropertyDescriptor(v, k);
    Object.defineProperty(copy, k, {
      value: snapshot(d && "value" in d ? d.value : undefined),
      enumerable: d?.enumerable ?? false,
      writable: true,
      configurable: true,
    });
  }
  return copy;
};

/** The module whose run is under way, if any; the logger files each statement under it. */
let underWay: string | null = null;
const statements: { capability: string; text: string }[] = [];

function wrap(module: BridgeModule): BridgeModule {
  const methods: AnyBridgeMethod[] = [...module.methods, ...(CONTROL_METHODS[module.capability] ?? [])].map(
    (m) => {
      if (isExternalBridgeMethod(m)) {
        const method: BridgeExternalMethod = {
          name: m.name,
          external: true,
          writes: false,
          parse: (params, limits) => {
            const value = m.parse(params, limits);
            lastParsed = { method: m.name, value: snapshot(value) };
            return value;
          },
          async runExternal(this: unknown, ...args: unknown[]) {
            const scope = args[0] as BridgeScope;
            const signal = args[2];
            runs.push({
              capability: module.capability,
              method: m.name,
              external: true,
              args: args.length,
              tx: [],
              signalIsAbortSignal: signal instanceof AbortSignal,
              entry: {
                receiverIsTheMethod: this === method,
                receiver: ownNames(this),
                module: ownNames(wrapped),
              },
              scope: objectSeen(scope),
              limits: objectSeen(scope?.limits),
              viewerIdentity: scope?.viewerIdentity !== undefined ? objectSeen(scope.viewerIdentity) : null,
              viewerIdentityFrozen:
                scope?.viewerIdentity !== undefined ? Object.isFrozen(scope.viewerIdentity) : false,
              sentTo: sentToItem,
              sentBy: sentByPerson,
              paramsAsParsed: lastParsed?.method === m.name && exactlyEqual(args[1], lastParsed.value),
            });
            lastParsed = null;
            underWay = module.capability;
            try {
              return await (
                m.runExternal as (...a: unknown[]) => ReturnType<BridgeExternalMethod["runExternal"]>
              )(...args);
            } finally {
              underWay = null;
            }
          },
        };
        return method;
      }
      const method: BridgeMethod = {
        name: m.name,
        writes: m.writes,
        parse: (params, limits) => {
          const value = m.parse(params, limits);
          lastParsed = { method: m.name, value: snapshot(value) };
          return value;
        },
        async run(this: unknown, ...args: unknown[]) {
          const scope = args[1] as BridgeScope;
          runs.push({
            capability: module.capability,
            method: m.name,
            external: false,
            args: args.length,
            tx: txDiff(txWalk(args[0]), baselineTx),
            signalIsAbortSignal: false,
            // Read here, as run is entered, so a member put on for the length of the run and taken
            // off when it settles is seen too.
            entry: {
              receiverIsTheMethod: this === method,
              receiver: ownNames(this),
              module: ownNames(wrapped),
            },
            scope: objectSeen(scope),
            limits: objectSeen(scope?.limits),
            viewerIdentity: scope?.viewerIdentity !== undefined ? objectSeen(scope.viewerIdentity) : null,
            viewerIdentityFrozen:
              scope?.viewerIdentity !== undefined ? Object.isFrozen(scope.viewerIdentity) : false,
            sentTo: sentToItem,
            sentBy: sentByPerson,
            paramsAsParsed: lastParsed?.method === m.name && exactlyEqual(args[2], lastParsed.value),
          });
          lastParsed = null;
          underWay = module.capability;
          try {
            return await (m.run as (...a: unknown[]) => ReturnType<BridgeMethod["run"]>)(...args);
          } finally {
            underWay = null;
          }
        },
      };
      return method;
    },
  );
  const wrapped: BridgeModule = { capability: module.capability, methods };
  return wrapped;
}

/** All modules wired into this proof (`BRIDGE_MODULES` + `ai` + `connector:linear`), populated in beforeAll. */
let allModules: BridgeModule[] = [];
/** The wrapped modules handed to createApp: after the runs, each must be as it was made. */
let wrappedModules: BridgeModule[] = [];
/** Local fake DWS AI Gateway server for ai.ask symmetry verification. */
let fakeAi: FakeAiGateway | undefined;
/** Local fake Linear server for connector:linear symmetry checks. */
let fakeLinear: FakeLinear | undefined;
/** FakeLinear requests observed during each person's run. */
const linearRequestsByPerson: FakeLinearRequest[][] = [];
/** A transaction the test opens itself on the hub's pool before the runs, as a run's is compared with. */
let baselineTx: TxWalk | null = null;
/** Another, opened after the runs: an ordinary transaction must walk as the first did. */
let afterTx: TxWalk | null = null;

// ---- The fixtures ---------------------------------------------------------------------------

const PAGE = "<!doctype html><title>Lunch</title><h1>Where shall we eat?</h1><script>void 0</script>";
const ORG_NAME = `org-${randomBytes(4).toString("hex")}`;
const TOP = Number.MAX_SAFE_INTEGER;
/** The hub's limits for the main item: the seed holds 6 keys, so one new key fits and a second does not. */
const ENV = {
  ALLOWED_EMAIL_DOMAINS: PEOPLE.map((p) => p.domain).join(","),
  ORG_NAME,
  ARTIFACT_STATE_MAX_KEYS: "7",
  ARTIFACT_STATE_MAX_TOTAL_BYTES: "1000",
  ARTIFACT_STATE_MAX_VALUE_BYTES: "4096",
  ARTIFACT_FILES_MAX_FILES: "2",
  ARTIFACT_FILES_MAX_FILE_BYTES: "64",
  ARTIFACT_FILES_MAX_TOTAL_BYTES: "70",
  BRIDGE_RATE_MAX_CALLS: "60",
  BRIDGE_RATE_WINDOW_SECONDS: "10",
  CONNECTOR_RATE_MAX_CALLS: "100",
  CONNECTOR_RATE_WINDOW_SECONDS: "60",
};
const SEED_FILE_ID = "af_00000000-0000-7000-8000-000000000001";
const MISSING_FILE_ID = "af_00000000-0000-7000-8000-000000000099";
const SEED_FILE_BYTES = new TextEncoder().encode("seed-payload");
const SEED_FILE_SHA = sha256Hex(SEED_FILE_BYTES);
const SEED_FILE_CREATED_AT = "2026-01-01T00:00:00.000Z";
/** The main item's state before each person's run: key, JSON text, version (the revision is 6). */
const SEED: [string, string, number][] = [
  ["title", JSON.stringify("Lunch?"), 1],
  ["word", JSON.stringify("abc"), 2],
  ["count", "5", 3],
  ["top", String(TOP), 4],
  ["list:a", "1", 5],
  ["list:b", "2", 6],
];

const call = (method: string, params: Record<string, unknown>) =>
  JSON.stringify({ hub: "call", v: 2, id: "0123456789abcdef", method, params });

/**
 * The requests each person sends on their render of the main item: for every method a call
 * that succeeds, and every refusal a page can meet there. Bodies are sent as they are written.
 */
const MAIN_CALLS: { what: string; body: string }[] = [
  { what: "get a key", body: call("state.get", { key: "title" }) },
  { what: "get a key not set", body: call("state.get", { key: "missing" }) },
  { what: "list all", body: call("state.list", {}) },
  { what: "list a page", body: call("state.list", { prefix: "list:", limit: 1 }) },
  { what: "files list all", body: call("files.list", {}) },
  { what: "files list page", body: call("files.list", { limit: 1 }) },
  { what: "files delete refused", body: call("files.delete", { id: SEED_FILE_ID }) },
  {
    what: "set with the version",
    body: call("state.set", { key: "title", value: "Dinner?", if_version: 1 }),
  },
  { what: "set a new key", body: call("state.set", { key: "new1", value: { a: [1, 2], b: null } }) },
  { what: "set one key too many", body: call("state.set", { key: "new2", value: 1 }) },
  { what: "incr", body: call("state.incr", { key: "count" }) },
  { what: "incr down", body: call("state.incr", { key: "count", by: -2 }) },
  { what: "get after writes", body: call("state.get", { key: "count" }) },
  { what: "list after writes", body: call("state.list", { prefix: "" }) },
  { what: "delete", body: call("state.delete", { key: "list:b" }) },
  { what: "delete a key not set", body: call("state.delete", { key: "missing", if_version: 3 }) },
  { what: "conflict", body: call("state.set", { key: "title", value: "x", if_version: 1 }) },
  { what: "delete conflict", body: call("state.delete", { key: "word", if_version: 0 }) },
  { what: "not an integer", body: call("state.incr", { key: "word" }) },
  { what: "number", body: call("state.incr", { key: "top" }) },
  { what: "bytes", body: call("state.set", { key: "title", value: "y".repeat(1200) }) },
  { what: "too large a value", body: call("state.set", { key: "title", value: "z".repeat(5000) }) },
  {
    what: "too large a message",
    body: call("state.get", { key: "x".repeat(BRIDGE_MESSAGE_MAX_CHARS) }),
  },
  { what: "an unnamed member", body: call("state.get", { key: "title", extra: 1 }) },
  { what: "a cursor off the prefix", body: call("state.list", { prefix: "list:", cursor: "word" }) },
  { what: "not a call", body: "not json" },
  { what: "unknown method", body: call("none.none", {}) },
  { what: "viewer not declared", body: call("viewer.get", {}) },
  { what: "ai.ask prompt", body: call("ai.ask", { prompt: "Suggest lunch spots" }) },
  {
    what: "ai.ask messages",
    body: call("ai.ask", {
      system: "Be concise",
      messages: [{ role: "user", content: "Soup or salad?" }],
      model: "nutrient-s",
      max_tokens: 128,
      temperature: 0.2,
    }),
  },
  { what: "ai.ask unknown key", body: call("ai.ask", { prompt: "hi", extra: 1 }) },
  { what: "ai.ask disallowed model", body: call("ai.ask", { prompt: "hi", model: "unlisted-model" }) },
  { what: "ai.ask input too large", body: call("ai.ask", { prompt: "a".repeat(33_000) }) },
  // connector:linear read-only methods (successes and errors)
  { what: "linear issue found", body: call("linear.issue", { identifier: "ENG-1" }) },
  { what: "linear issue missing", body: call("linear.issue", { identifier: "ENG-999" }) },
  { what: "linear issue invalid id", body: call("linear.issue", { identifier: "bad-key" }) },
  { what: "linear issues list", body: call("linear.issues", { team: "ENG", limit: 10 }) },
  { what: "linear issues search", body: call("linear.issues", { query: "symmetry", limit: 10 }) },
  { what: "linear issues empty query", body: call("linear.issues", { query: "   " }) },
  { what: "linear teams", body: call("linear.teams", { limit: 10 }) },
  ...Object.values(CONTROL_METHODS)
    .flat()
    .map((m) => ({ what: `control ${m.name}`, body: call(m.name, {}) })),
];

// ---- Hub and runs -----------------------------------------------------------------------------

let hubDb: DbHandle | undefined;
let hub: ReturnType<typeof createApp>;
const people: Person[] = [];
const items: Record<
  "main" | "none" | "waiting" | "confidential" | "withViewer",
  { itemId: string; versionId: string }
> = {} as never;
/** The organisation of the items, read from the database when they are made. */
let orgIdOfItems = "";
/** Per person: their render answer of each non-viewer item, and of the main item a second time (the rate's). */
const renders: Json[][] = [];
/** Per person: [what, status, body] of every non-viewer request, in order. */
const answers: [string, number, string][][] = [];
/** Per person: successful files.add response body (id & created_at vary per call, shape/meta must match). */
const fileAddResults: [number, string][] = [];
/** M6b positive control (`withViewer` item): renders, viewer.get calls (with/without notice), and state calls. */
const viewerControlRenders: Json[] = [];
const viewerControlCalls: { person: Person; first: [number, string]; second: [number, string] }[] = [];
const viewerControlNoNotice: [number, string][] = [];
const viewerControlStateAnswers: [string, number, string][][] = [];

const sharedBlobs = new MemoryBlobStore();

async function request(path: string, init: RequestInit = {}) {
  return hub.request(new Request(`${APP_ORIGIN}${path}`, init));
}

async function putBackState(itemId: string, orgId: string) {
  await t.handle.sql`DELETE FROM artifact_state WHERE item_id = ${itemId}`;
  await t.handle.sql`DELETE FROM artifact_state_revisions WHERE item_id = ${itemId}`;
  for (const [key, text, version] of SEED) {
    await t.handle.sql`INSERT INTO artifact_state (org_id, item_id, key, value, version, bytes)
      VALUES (${orgId}, ${itemId}, ${key}, ${text}::json, ${version}, ${key.length + Buffer.byteLength(text)})`;
  }
  await t.handle
    .sql`INSERT INTO artifact_state_revisions (org_id, item_id, revision) VALUES (${orgId}, ${itemId}, 6)`;
}

async function putBackFiles(itemId: string, orgId: string, ownerUserId: string) {
  await t.handle.sql`DELETE FROM artifact_files WHERE item_id = ${itemId}`;
  await t.handle.sql`DELETE FROM artifact_file_revisions WHERE item_id = ${itemId}`;
  await sharedBlobs.put(orgId, SEED_FILE_BYTES, "text/plain");
  const key = blobKey({ namespace: orgId, sha256: SEED_FILE_SHA });
  await t.handle.sql`
    INSERT INTO blobs (org_id, sha256, storage_key, size, media_type)
    VALUES (${orgId}, ${SEED_FILE_SHA}, ${key}, ${SEED_FILE_BYTES.byteLength}, 'text/plain')
    ON CONFLICT (org_id, sha256) DO NOTHING`;
  await t.handle.sql`
    INSERT INTO artifact_files (id, org_id, item_id, seq, name, media_type, blob_sha256, size, created_by_user_id, created_at)
    VALUES (${SEED_FILE_ID}, ${orgId}, ${itemId}, 1, 'seed.txt', 'text/plain', ${SEED_FILE_SHA}, ${SEED_FILE_BYTES.byteLength}, ${ownerUserId}, ${SEED_FILE_CREATED_AT}::timestamptz)`;
  await t.handle.sql`
    INSERT INTO artifact_file_revisions (org_id, item_id, seq) VALUES (${orgId}, ${itemId}, 1)`;
}

async function bridgeAddFileReq(
  who: Person,
  item: { itemId: string; versionId: string },
  renderId: string,
  name: string,
  bytes: Uint8Array,
  mediaType?: string,
) {
  const headers: Record<string, string> = {
    ...session(who.email),
    "Content-Type": "application/octet-stream",
    "X-Hub-Render": renderId,
    [BRIDGE_FILE_NAME_HEADER]: encodeURIComponent(name),
  };
  if (mediaType !== undefined) headers[BRIDGE_FILE_MEDIA_TYPE_HEADER] = mediaType;
  const res = await request(`/api/items/${item.itemId}/versions/${item.versionId}/bridge/files`, {
    method: "POST",
    headers,
    body: bytes as RequestInit["body"],
  });
  return [res.status, await res.text()] as const;
}

async function bridgeGetFileReq(
  who: Person,
  item: { itemId: string; versionId: string },
  renderId: string,
  fileId: string,
) {
  const res = await request(`/api/items/${item.itemId}/versions/${item.versionId}/bridge/files/${fileId}`, {
    method: "GET",
    headers: {
      ...session(who.email),
      "X-Hub-Render": renderId,
    },
  });
  if (res.status === 200) {
    const meta = {
      id: res.headers.get(BRIDGE_FILE_ID_HEADER),
      name: res.headers.get(BRIDGE_FILE_NAME_HEADER),
      mediaType: res.headers.get(BRIDGE_FILE_MEDIA_TYPE_HEADER),
      size: res.headers.get(BRIDGE_FILE_SIZE_HEADER),
      bytesHex: Buffer.from(await res.arrayBuffer()).toString("hex"),
    };
    return [res.status, JSON.stringify(meta)] as const;
  }
  return [res.status, await res.text()] as const;
}

async function bridge(
  who: Person,
  item: { itemId: string; versionId: string },
  renderId: string,
  body: string,
  extraHeaders: Record<string, string> = {},
) {
  sentToItem = item.itemId;
  sentByPerson = who;
  const res = await request(`/api/items/${item.itemId}/versions/${item.versionId}/bridge`, {
    method: "POST",
    headers: {
      ...session(who.email),
      "Content-Type": "application/json",
      "X-Hub-Render": renderId,
      ...extraHeaders,
    },
    body,
  });
  return [res.status, await res.text()] as const;
}

async function renderOf(who: Person, itemId: string) {
  const res = await request(`/api/items/${itemId}/versions/current/render`, { headers: session(who.email) });
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as Json;
}

beforeAll(async () => {
  fakeAi = await startFakeAiGateway();
  fakeAi.reply = (req) => {
    const requestedModel = typeof req.body?.model === "string" ? req.body.model : "nutrient-m";
    return {
      text: `Deterministic symmetry answer (${requestedModel})`,
      model: requestedModel,
      finishReason: "stop",
      usage: { promptTokens: 12, completionTokens: 6, totalTokens: 18 },
    };
  };
  hubDb = connect(t.handle.url, {
    max: 10,
    logger: {
      logQuery(text) {
        if (underWay !== null) statements.push({ capability: underWay, text });
      },
    },
  });
  baselineTx = await hubDb.db.transaction(async (tx) => txWalk(tx), { isolationLevel: "read committed" });
  fakeLinear = new FakeLinear({
    teams: [
      { key: "ENG", name: "Engineering", description: "Engineering team" },
      { key: "OPS", name: "Operations", description: "Ops team" },
    ],
    issues: [
      {
        identifier: "ENG-1",
        teamKey: "ENG",
        title: "Deterministic symmetry issue",
        state: "In Progress",
        stateType: "started",
        priorityLabel: "High",
        assignee: { displayName: "Alex Rivera" },
        creator: { displayName: "Morgan Lee" },
        labels: ["symmetry"],
        description: "Plain description with zero caller identity.",
      },
      {
        identifier: "ENG-2",
        teamKey: "ENG",
        title: "Second symmetry issue",
        state: "Todo",
        stateType: "unstarted",
        priorityLabel: "Low",
        assignee: null,
        creator: { displayName: "Morgan Lee" },
        labels: [],
        description: null,
      },
    ],
  });
  await fakeLinear.start();
  const config = loadConfig(baseEnv({ ...ENV, ...fakeLinear.env() }));
  const aiProvider = new DwsAiGatewayClient({ apiKey: fakeAi.apiKey, baseUrl: fakeAi.baseUrl });
  const linearProvider = linearConnectorFromEnv(fakeLinear.env(), { nodeEnv: "test" });
  if (!linearProvider) throw new Error("expected LinearConnectorProvider from FakeLinear env");
  const connectorRegistry = new ConnectorRegistry().register(linearProvider);
  allModules = [
    ...BRIDGE_MODULES,
    createAiBridgeModule(aiProvider, {
      maxOutputTokens: config.ai.maxOutputTokens,
      maxInputChars: config.ai.maxInputChars,
    }),
    ...connectorBridgeModules(connectorRegistry),
  ];
  wrappedModules = allModules.map(wrap);
  const stopped = Date.now();
  hub = createApp({
    config,
    db: hubDb.db,
    blobs: sharedBlobs,
    log: silentLog,
    ai: aiProvider,
    connectors: connectorRegistry,
    bridgeModules: wrappedModules,
    bridge: new BridgeService(config, { now: () => stopped }),
  });

  // The three sign in once, and get the display names the fixtures give them.
  for (const p of PEOPLE) {
    const address = `${p.local}@${p.domain}`;
    expect((await request("/api/me", { headers: session(address) })).status).toBe(200);
    await t.handle.sql`UPDATE users SET display_name = ${p.name} WHERE email = ${address}`;
    const [u] = await t.handle.sql<{ id: string }[]>`SELECT id FROM users WHERE email = ${address}`;
    people.push({ ...p, email: address, id: u?.id ?? "" });
  }
  const [owner, editor, viewer] = people as [Person, Person, Person];

  // The four items, each shared with the same two people in the same roles.
  const publish = async (title: string, capabilities: string[], dataClass = "working") => {
    const res = await request(
      "/api/items",
      json(
        "POST",
        { kind: "html", title, html: PAGE, data_class: dataClass, capabilities },
        session(owner.email),
      ),
    );
    expect(res.status, await res.clone().text()).toBe(201);
    const b = (await res.json()) as Json;
    const item = { itemId: b.item.id as string, versionId: b.version.id as string };
    const shared = await request(
      `/api/items/${item.itemId}/share`,
      json(
        "POST",
        {
          people: [
            { email: editor.email, role: "editor" },
            { email: viewer.email, role: "viewer" },
          ],
        },
        session(owner.email),
      ),
    );
    expect(shared.status).toBe(200);
    return item;
  };
  items.main = await publish("Lunch poll", ["state", "files", "ai", "connector:linear"]);
  items.none = await publish("Plain page", []);
  items.waiting = await publish("Waiting poll", ["state", "files", "ai", "connector:linear"]);
  items.confidential = await publish(
    "Board poll",
    ["state", "files", "ai", "connector:linear"],
    "confidential",
  );
  items.withViewer = await publish("Named poll", ["state", "viewer"]);
  const approved = await request(
    `/api/items/${items.main.itemId}/capabilities`,
    json("PUT", { approve: ["state", "files", "ai", "connector:linear"] }, session(owner.email)),
  );
  expect(approved.status).toBe(200);
  const approvedWithViewer = await request(
    `/api/items/${items.withViewer.itemId}/capabilities`,
    json("PUT", { approve: ["state", "viewer"] }, session(owner.email)),
  );
  expect(approvedWithViewer.status).toBe(200);
  const scripts = await request(
    `/api/items/${items.confidential.itemId}/render-mode`,
    json("PUT", { interactive: true }, session(owner.email)),
  );
  expect(scripts.status).toBe(200);
  const [org] = await t.handle.sql<
    { org_id: string }[]
  >`SELECT org_id FROM items WHERE id = ${items.main.itemId}`;

  orgIdOfItems = org?.org_id ?? "";
  for (const who of people) {
    await putBackState(items.main.itemId, orgIdOfItems);
    await putBackFiles(items.main.itemId, orgIdOfItems, owner.id);
    const linearReqStart = fakeLinear.requests.length;
    const mine: Json[] = [];
    for (const key of ["main", "none", "waiting", "confidential"] as const) {
      mine.push(await renderOf(who, items[key].itemId));
    }
    renders.push(mine);
    const out: [string, number, string][] = [];
    const [main, none, waiting, confidential] = mine;
    for (const c of MAIN_CALLS)
      out.push([c.what, ...(await bridge(who, items.main, main.render_id, c.body))]);
    // Files capability calls (files.get + files.add + errors + capability denials)
    out.push(["files.get seed", ...(await bridgeGetFileReq(who, items.main, main.render_id, SEED_FILE_ID))]);
    out.push([
      "files.get missing",
      ...(await bridgeGetFileReq(who, items.main, main.render_id, MISSING_FILE_ID)),
    ]);
    out.push([
      "files.get not declared",
      ...(await bridgeGetFileReq(who, items.none, none.render_id, SEED_FILE_ID)),
    ]);
    out.push([
      "files.get not approved",
      ...(await bridgeGetFileReq(who, items.waiting, waiting.render_id, SEED_FILE_ID)),
    ]);
    out.push([
      "files.get not effective",
      ...(await bridgeGetFileReq(who, items.confidential, confidential.render_id, SEED_FILE_ID)),
    ]);
    out.push([
      "files.add too_large",
      ...(await bridgeAddFileReq(who, items.main, main.render_id, "huge.bin", new Uint8Array(65))),
    ]);
    out.push([
      "files.add file_bytes limit",
      ...(await bridgeAddFileReq(who, items.main, main.render_id, "over-total.bin", new Uint8Array(60))),
    ]);
    out.push([
      "files.add not declared",
      ...(await bridgeAddFileReq(who, items.none, none.render_id, "a.bin", new Uint8Array(4))),
    ]);
    out.push([
      "files.add not approved",
      ...(await bridgeAddFileReq(who, items.waiting, waiting.render_id, "a.bin", new Uint8Array(4))),
    ]);
    out.push([
      "files.add not effective",
      ...(await bridgeAddFileReq(
        who,
        items.confidential,
        confidential.render_id,
        "a.bin",
        new Uint8Array(4),
      )),
    ]);
    const added = await bridgeAddFileReq(
      who,
      items.main,
      main.render_id,
      "added.bin",
      new TextEncoder().encode("0123456789"),
      "application/octet-stream",
    );
    fileAddResults.push([...added]);
    out.push([
      "files.add files count limit",
      ...(await bridgeAddFileReq(who, items.main, main.render_id, "third.bin", new Uint8Array(1))),
    ]);

    const probe = call("state.get", { key: "title" });
    const linearProbe = call("linear.issue", { identifier: "ENG-1" });
    out.push(["not declared", ...(await bridge(who, items.none, none.render_id, probe))]);
    out.push(["not approved", ...(await bridge(who, items.waiting, waiting.render_id, probe))]);
    out.push(["not effective", ...(await bridge(who, items.confidential, confidential.render_id, probe))]);
    const filesListProbe = call("files.list", {});
    out.push(["files.list not declared", ...(await bridge(who, items.none, none.render_id, filesListProbe))]);
    out.push([
      "files.list not approved",
      ...(await bridge(who, items.waiting, waiting.render_id, filesListProbe)),
    ]);
    out.push([
      "files.list not effective",
      ...(await bridge(who, items.confidential, confidential.render_id, filesListProbe)),
    ]);
    const aiProbe = call("ai.ask", { prompt: "hi" });
    out.push(["ai not declared", ...(await bridge(who, items.none, none.render_id, aiProbe))]);
    out.push(["ai not approved", ...(await bridge(who, items.waiting, waiting.render_id, aiProbe))]);
    out.push([
      "ai not effective",
      ...(await bridge(who, items.confidential, confidential.render_id, aiProbe)),
    ]);
    out.push(["linear not declared", ...(await bridge(who, items.none, none.render_id, linearProbe))]);
    out.push(["linear not approved", ...(await bridge(who, items.waiting, waiting.render_id, linearProbe))]);
    out.push([
      "linear not effective",
      ...(await bridge(who, items.confidential, confidential.render_id, linearProbe)),
    ]);
    linearRequestsByPerson.push(fakeLinear.requests.slice(linearReqStart));
    // The rate, on one more render of the main item, the bridge's clock stopped.
    // Its whole answer, and every warm-up call's status and body, go through the same comparison
    // and search as the rest (review round 2): the warm-ups are the reads of "Dinner?".
    const second = await renderOf(who, items.main.itemId);
    mine.push(second);
    const again = second.render_id as string;
    for (let i = 0; i < Number(ENV.BRIDGE_RATE_MAX_CALLS); i++) {
      const warm = await bridge(who, items.main, again, probe);
      expect(warm[0]).toBe(200);
      out.push([`rate warm-up ${i + 1}`, ...warm]);
    }
    out.push(["rate limited", ...(await bridge(who, items.main, again, probe))]);
    answers.push(out);

    // M6b positive control: an item where both `state` and `viewer` are declared and owner-approved.
    await putBackState(items.withViewer.itemId, orgIdOfItems);
    const vr = await renderOf(who, items.withViewer.itemId);
    viewerControlRenders.push(vr);
    const viewerProbe = call("viewer.get", {});
    const vFirst = await bridge(who, items.withViewer, vr.render_id, viewerProbe, {
      [BRIDGE_VIEWER_NOTICE_HEADER]: "1",
    });
    const vSecond = await bridge(who, items.withViewer, vr.render_id, viewerProbe, {
      [BRIDGE_VIEWER_NOTICE_HEADER]: "1",
    });
    viewerControlCalls.push({ person: who, first: [...vFirst], second: [...vSecond] });
    const vNoNotice = await bridge(who, items.withViewer, vr.render_id, viewerProbe);
    viewerControlNoNotice.push([...vNoNotice]);
    const stateOnViewerItem: [string, number, string][] = [
      ["state.get on viewer item", ...(await bridge(who, items.withViewer, vr.render_id, probe))],
      [
        "state.set on viewer item",
        ...(await bridge(
          who,
          items.withViewer,
          vr.render_id,
          call("state.set", { key: "title", value: "Updated", if_version: 1 }),
        )),
      ],
    ];
    viewerControlStateAnswers.push(stateOnViewerItem);
  }
  afterTx = await hubDb.db.transaction(async (tx) => txWalk(tx), {
    isolationLevel: "repeatable read",
    accessMode: "read only",
  });
}, 120_000);

afterAll(async () => {
  await fakeAi?.stop();
  await fakeLinear?.stop();
  await hubDb?.close();
});

// ---- The checks ---------------------------------------------------------------------------

describe("the fixtures", () => {
  it("the three people share no id, name, word of a name, email part or email domain, and none of their strings occurs anywhere else in the fixtures", () => {
    expect(people.map((p) => p.role)).toEqual(["owner", "editor", "viewer"]);
    const fixtures = JSON.stringify({
      PAGE,
      ORG_NAME,
      SEED,
      MAIN_CALLS,
      items,
      titles: ["Lunch poll", "Plain page", "Waiting poll", "Board poll", "Named poll"],
    });
    for (const p of people) {
      for (const s of stringsOf(p)) {
        expect(s.length, `${p.role}: a string to search for`).toBeGreaterThan(2);
        expect(fixtures, `${p.role}: ${s}`).not.toContain(s);
        for (const q of people)
          if (q !== p) for (const r of stringsOf(q)) expect(r, `${p.role} and ${q.role}`).not.toContain(s);
      }
    }
  });
});

describe("the hub's half", () => {
  it("the three renders of each item are equal in every member but render_id, html byte for byte", () => {
    expect(renders).toHaveLength(3);
    for (let i = 0; i < 5; i++) {
      const [a, b, c] = renders.map((r) => {
        const { render_id: _id, ...rest } = r[i] as Json;
        return rest;
      });
      expect(b).toEqual(a);
      expect(c).toEqual(a);
      expect(b.html).toBe(a.html);
      expect(c.html).toBe(a.html);
    }
    expect(renders[0]?.[0].capabilities).toEqual(["ai", "connector:linear", "files", "state"]);
    expect(renders[0]?.[0].mode).toBe("interactive");
    expect(renders.map((r) => r.length)).toEqual([5, 5, 5]);
    expect(new Set(renders.flat().map((r: Json) => r.render_id)).size).toBe(15);
  });

  it("the three lists of statuses and bodies are byte for byte equal, and between them every one of the eleven hub codes is met", () => {
    expect(answers).toHaveLength(3);
    expect(JSON.stringify(answers[1])).toBe(JSON.stringify(answers[0]));
    expect(JSON.stringify(answers[2])).toBe(JSON.stringify(answers[0]));
    const codes = new Set(
      (answers[0] ?? []).map(([, , body]) => (JSON.parse(body) as Json).error?.code).filter(Boolean),
    );
    expect([...codes].sort()).toEqual([
      "conflict",
      "invalid_params",
      "limit_reached",
      "not_an_integer",
      "not_approved",
      "not_declared",
      "not_effective",
      "not_found",
      "rate_limited",
      "too_large",
      "unknown_method",
    ]);
    const limits = new Set(
      (answers[0] ?? []).map(([, , body]) => (JSON.parse(body) as Json).error?.limit).filter(Boolean),
    );
    expect([...limits].sort()).toEqual(["bytes", "file_bytes", "files", "keys", "number"]);
  });

  it("files.add across owner, editor, and viewer produces identical name/media_type/size and leaks zero uploader identity", () => {
    expect(fileAddResults).toHaveLength(3);
    const ids = new Set<string>();
    for (const [status, body] of fileAddResults) {
      expect(status).toBe(200);
      const parsed = JSON.parse(body) as Json;
      expect(parsed.ok).toBe(true);
      expect(Object.keys(parsed.result).sort()).toEqual(["created_at", "id", "media_type", "name", "size"]);
      expect(parsed.result).toMatchObject({
        name: "added.bin",
        media_type: "application/octet-stream",
        size: 10,
      });
      expect(body).not.toContain("created_by_user_id");
      expect(body).not.toContain("blob_sha256");
      ids.add(parsed.result.id as string);
    }
    expect(ids.size).toBe(3);
  });

  it("every method of every registered module has a call that succeeds", () => {
    const served = new Set(
      MAIN_CALLS.filter((_, i) => answers[0]?.[i]?.[1] === 200).map(
        (c) => (JSON.parse(c.body) as Json).method,
      ),
    );
    if (viewerControlCalls[0]?.first[0] === 200) served.add("viewer.get");
    for (const m of allModules.flatMap((x) => [...x.methods, ...(CONTROL_METHODS[x.capability] ?? [])])) {
      expect(served, `a fixture that succeeds for ${m.name}`).toContain(m.name);
    }
  });

  it("no render answer, bridge body, file add, upstream AI Gateway request, or FakeLinear request holds any of the three people's strings, and upstream requests match across all three roles", () => {
    const aiRequests = fakeAi?.completions() ?? [];
    // 2 succeeding ai.ask calls per person x 3 people = 6 identical pairs of upstream requests.
    expect(aiRequests).toHaveLength(6);
    expect(aiRequests.slice(2, 4).map((r) => r.rawBody)).toEqual(
      aiRequests.slice(0, 2).map((r) => r.rawBody),
    );
    expect(aiRequests.slice(4, 6).map((r) => r.rawBody)).toEqual(
      aiRequests.slice(0, 2).map((r) => r.rawBody),
    );
    const text = JSON.stringify({ renders, answers, fileAddResults, aiRequests, linearRequestsByPerson });
    for (const p of people) for (const s of stringsOf(p)) expect(text, `${p.role}: ${s}`).not.toContain(s);
    // Zero Linear credentials in any render or bridge response.
    const wire = JSON.stringify({ renders, answers });
    expect(wire).not.toContain(fakeLinear?.apiKey ?? "");
    expect(wire).not.toContain(fakeLinear?.url ?? "");
    // Owner, editor, and viewer produce identical outbound Linear requests.
    expect(linearRequestsByPerson).toHaveLength(3);
    expect(linearRequestsByPerson[0]?.length).toBeGreaterThanOrEqual(5);
    expect(JSON.stringify(linearRequestsByPerson[1])).toBe(JSON.stringify(linearRequestsByPerson[0]));
    expect(JSON.stringify(linearRequestsByPerson[2])).toBe(JSON.stringify(linearRequestsByPerson[0]));
  });
});

describe("M6b positive control: viewer-approved item (D30)", () => {
  it("renders of the viewer-approved item remain equal across roles except render_id and hold zero identity strings", () => {
    expect(viewerControlRenders).toHaveLength(3);
    const [a, b, c] = viewerControlRenders.map((r) => {
      const { render_id: _id, ...rest } = r as Json;
      return rest;
    });
    expect(b).toEqual(a);
    expect(c).toEqual(a);
    expect(b.html).toBe(a.html);
    expect(c.html).toBe(a.html);
    expect(a.capabilities).toEqual(["state", "viewer"]);
    const text = JSON.stringify(viewerControlRenders);
    for (const p of people) for (const s of stringsOf(p)) expect(text, `${p.role}: ${s}`).not.toContain(s);
  });

  it("owner, editor, and viewer calling viewer.get receive strictly their own {name, email} and no role, id, or anyone else's strings", () => {
    expect(viewerControlCalls).toHaveLength(3);
    for (const { person, first, second } of viewerControlCalls) {
      for (const [label, [status, body]] of [
        ["first (audited)", first],
        ["second (read-only)", second],
      ] as const) {
        expect(status, `${person.role} ${label}`).toBe(200);
        const parsed = JSON.parse(body) as Json;
        expect(parsed, `${person.role} ${label}`).toEqual({
          ok: true,
          result: { name: person.name, email: person.email },
        });
        expect(Object.keys(parsed.result).sort()).toEqual(["email", "name"]);
        expect(body, `${person.role} user id`).not.toContain(person.id);
        expect(body, "no role strings").not.toMatch(/\b(owner|editor|viewer)\b/);
        expect(body, "no org id").not.toContain(orgIdOfItems);
        for (const other of people) {
          if (other === person) continue;
          for (const s of stringsOf(other)) {
            expect(body, `${person.role} leaked ${other.role}: ${s}`).not.toContain(s);
          }
        }
      }
    }
    // Without X-Hub-Viewer-Notice: 1, all three get identical 403 not_effective with zero identity strings.
    expect(viewerControlNoNotice).toHaveLength(3);
    expect(viewerControlNoNotice[0]?.[0]).toBe(403);
    expect(JSON.parse(viewerControlNoNotice[0]?.[1] ?? "{}").error?.code).toBe("not_effective");
    expect(viewerControlNoNotice[1]).toEqual(viewerControlNoNotice[0]);
    expect(viewerControlNoNotice[2]).toEqual(viewerControlNoNotice[0]);
    const noNoticeText = JSON.stringify(viewerControlNoNotice);
    for (const p of people)
      for (const s of stringsOf(p)) expect(noNoticeText, `${p.role}: ${s}`).not.toContain(s);
  });

  it("state.* on the viewer-approved item stays byte-for-byte identical across roles and receives strictly the 3-key BridgeScope", () => {
    expect(viewerControlStateAnswers).toHaveLength(3);
    expect(JSON.stringify(viewerControlStateAnswers[1])).toBe(JSON.stringify(viewerControlStateAnswers[0]));
    expect(JSON.stringify(viewerControlStateAnswers[2])).toBe(JSON.stringify(viewerControlStateAnswers[0]));
    const text = JSON.stringify(viewerControlStateAnswers);
    for (const p of people) for (const s of stringsOf(p)) expect(text, `${p.role}: ${s}`).not.toContain(s);
    const stateRunsOnViewerItem = runs.filter(
      (r) => r.capability === "state" && r.sentTo === items.withViewer.itemId,
    );
    expect(stateRunsOnViewerItem.length).toBe(6);
    for (const r of stateRunsOnViewerItem) {
      expect(r.scope.keys).toEqual(["itemId", "limits", "orgId"]);
      expect(r.viewerIdentity).toBeNull();
    }
  });
});

describe("the registry's check", () => {
  it("part one: every run / runExternal was handed three arguments: a scope of exactly orgId, itemId and limits, whose values are the organisation and the item the call was sent for, whose limits are exactly the four numbers the hub configured, nothing inherited, and exactly what the method's own parse returned for that call (review rounds 1 and 2, F2)", () => {
    expect(runs.length).toBeGreaterThan(0);
    for (const m of allModules.flatMap((x) => x.methods)) {
      expect(
        runs.some((r) => r.method === m.name),
        `a run of ${m.name}`,
      ).toBe(true);
    }
    // The four numbers as this test's hub was configured (ENV) and the protocol's answer limit.
    const limits = {
      maxValueBytes: Number(ENV.ARTIFACT_STATE_MAX_VALUE_BYTES),
      maxKeys: Number(ENV.ARTIFACT_STATE_MAX_KEYS),
      maxTotalBytes: Number(ENV.ARTIFACT_STATE_MAX_TOTAL_BYTES),
      maxAnswerBytes: BRIDGE_ANSWER_MAX_BYTES,
    };
    expect(orgIdOfItems).toMatch(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
    // The baseline the transactions are compared with is a drizzle transaction with a session,
    // walked to its end (nothing cut at the depth bound), and an ordinary transaction opened
    // after the runs walks exactly as it did (the comparison is stable).
    const nodeAt = (path: string) => baselineTx?.lines.find((l) => l.startsWith(`${path} : `));
    expect(nodeAt("tx")).toContain("session");
    expect(nodeAt("tx.session")).toMatch(/\[.+\]$/);
    expect(nodeAt("tx.dialect")).toBeDefined();
    expect(baselineTx?.cut).toBe(0);
    expect([
      "an ordinary transaction after the runs",
      txDiff(afterTx ?? { lines: [], cut: 0 }, baselineTx),
    ]).toEqual(["an ordinary transaction after the runs", []]);
    for (const r of runs) {
      expect([r.method, r.args]).toEqual([r.method, 3]);
      // The scope: a plain object of own data properties. Every non-viewer capability gets strictly
      // {orgId, itemId, limits}; ONLY `viewer` gets {orgId, itemId, limits, viewerIdentity} where
      // viewerIdentity is frozen with strictly {name, email}.
      const expectedScopeKeys =
        r.capability === "viewer"
          ? ["itemId", "limits", "orgId", "viewerIdentity"]
          : ["itemId", "limits", "orgId"];
      expect([r.method, "the scope", r.scope.proto, r.scope.keys, r.scope.allData]).toEqual([
        r.method,
        "the scope",
        expect.stringMatching(/^(Object\.prototype|null)$/),
        expectedScopeKeys,
        true,
      ]);
      if (r.capability === "viewer") {
        expect(r.viewerIdentityFrozen, `${r.method}: viewerIdentity frozen`).toBe(true);
        expect([
          r.method,
          "viewerIdentity",
          r.viewerIdentity?.proto,
          r.viewerIdentity?.keys,
          r.viewerIdentity?.allData,
        ]).toEqual([
          r.method,
          "viewerIdentity",
          expect.stringMatching(/^(Object\.prototype|null)$/),
          ["email", "name"],
          true,
        ]);
        expect(r.viewerIdentity?.values).toEqual([
          ["email", r.sentBy?.email],
          ["name", r.sentBy?.name],
        ]);
      } else {
        expect(r.viewerIdentity, `${r.method}: non-viewer scope has no viewerIdentity`).toBeNull();
      }
      const scopeValue = (name: string) => r.scope.values.find(([k]) => k === name)?.[1];
      expect([r.method, "the scope's values", scopeValue("orgId"), scopeValue("itemId")]).toEqual([
        r.method,
        "the scope's values",
        orgIdOfItems,
        r.sentTo,
      ]);
      // limits: a plain object of exactly the four names as own data properties, nothing else
      // (an own `__proto__` included; review of #87), each with the configured value.
      expect([r.method, "limits", r.limits.proto, r.limits.keys, r.limits.allData]).toEqual([
        r.method,
        "limits",
        expect.stringMatching(/^(Object\.prototype|null)$/),
        ["maxAnswerBytes", "maxKeys", "maxTotalBytes", "maxValueBytes"],
        true,
      ]);
      expect([r.method, "limits exactly as configured", r.limits.values]).toEqual([
        r.method,
        "limits exactly as configured",
        Object.entries(limits).sort(([a], [b]) => (a < b ? -1 : 1)),
      ]);
      expect([r.method, "params exactly as parsed", r.paramsAsParsed]).toEqual([
        r.method,
        "params exactly as parsed",
        true,
      ]);
      // The transaction (for DB methods) or AbortSignal (for external methods).
      if (r.external) {
        expect([r.method, "signal is AbortSignal", r.signalIsAbortSignal]).toEqual([
          r.method,
          "signal is AbortSignal",
          true,
        ]);
      } else {
        // The transaction, its session and everything beneath them: as a transaction the test
        // opened itself (the review of #87, the last try, and the final review, F5: a caller field
        // on any of them would reach the method).
        expect([r.method, "the transaction, walked", r.tx]).toEqual([
          r.method,
          "the transaction, walked",
          [],
        ]);
      }
      // The receiver and its module as run / runExternal was entered: the
      // method object the dispatcher was handed, with exactly the members it was made with.
      expect([r.method, "as run was entered", r.entry]).toEqual([
        r.method,
        "as run was entered",
        {
          receiverIsTheMethod: true,
          receiver: r.external
            ? ["external", "name", "parse", "runExternal", "writes"]
            : ["name", "parse", "run", "writes"],
          module: ["capability", "methods"],
        },
      ]);
    }
    // The wrapped modules and their method objects are as they were made: nothing was put on a
    // method object for the method to read through `this`.
    for (const m of wrappedModules) {
      expect(Reflect.ownKeys(m).map(String).sort()).toEqual(["capability", "methods"]);
      for (const x of m.methods) {
        const expectedKeys = isExternalBridgeMethod(x)
          ? ["external", "name", "parse", "runExternal", "writes"]
          : ["name", "parse", "run", "writes"];
        expect([x.name, Reflect.ownKeys(x).map(String).sort()]).toEqual([x.name, expectedKeys]);
      }
    }
  });

  it("part two: the statements made while a run was under way name no table of the schema but the module's own, external methods emit zero DB queries, and nothing reads the session or the catalogue", async () => {
    for (const m of allModules)
      expect(MODULE_TABLES, `a list for ${m.capability}`).toHaveProperty(m.capability);
    expect(statements.filter((s) => s.capability === "ai")).toEqual([]);
    expect(statements.filter((s) => s.capability === "connector:linear")).toEqual([]);
    const tables = (
      await t.handle.sql<{ name: string }[]>`
        SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public'`
    ).map((r) => r.name);
    expect(tables).toContain("users");
    expect(tables).toContain("audit_events");
    expect(statements.length).toBeGreaterThan(0);
    const named = new Set<string>();
    for (const s of statements) {
      for (const table of tables) {
        // In any case, and written with double quotes too (review round 1): PostgreSQL folds
        // an unquoted name to lower case, so `FROM USERS` reads `users`.
        if (new RegExp(`\\b${table}\\b`, "i").test(s.text)) {
          named.add(table);
          expect(MODULE_TABLES[s.capability] ?? [], `${s.capability} named ${table}: ${s.text}`).toContain(
            table,
          );
        }
      }
    }
    expect([...named].sort()).toEqual(["artifact_files", "artifact_state", "artifact_state_revisions"]);
    // Nor anything of the session or the catalogue (SESSION_STATE).
    for (const s of statements) {
      expect([s.capability, SESSION_STATE.exec(s.text)?.[0] ?? null], s.text).toEqual([s.capability, null]);
    }
  });

  it("part two's refusal of session state, on its own: each reader it lists is met in a statement, SHOW anywhere in one", () => {
    const readers = [
      "SHOW application_name",
      "select 1; show all",
      "SELECT current_setting('hub.caller', true)",
      "SELECT set_config('hub.caller', $1, true)",
      "SELECT application_name FROM x",
      "SELECT current_user",
      "SELECT session_user",
      "SELECT current_role",
      "SELECT system_user",
      "SELECT user",
      "SELECT inet_client_addr()",
      "SELECT inet_client_port()",
      "SELECT inet_server_addr()",
      "SELECT inet_server_port()",
      "SELECT current_query()",
      "SELECT current_schema",
      "SELECT current_schemas(true)",
      "SELECT current_database()",
      "SELECT current_catalog",
      "SELECT * FROM information_schema.tables",
      "SELECT * FROM pg_stat_activity",
      "SELECT pg_backend_pid()",
      "SELECT * FROM PG_SETTINGS",
    ];
    expect(readers.filter((s) => !SESSION_STATE.test(s))).toEqual([]);
  });
});
