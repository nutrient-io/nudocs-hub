// The registry of bridge methods (docs/ARCHITECTURE.md "The registry and the methods").
// A capability is a module that carries all of its methods, and the set of capabilities a build
// serves is read from its list of modules and from nothing else: no setting or test option
// opens a name. Step 2 of the build order makes the types; the build's own list is
// BRIDGE_MODULES in bridge-modules.ts (the `state` step put its module there). The bridge step adds the codes the hub answers (BridgeError),
// the read of the render a call names (readBridgeRender) and the dispatcher (runBridgeMethod).
//
// A method is never handed the person, the role, the render or the request: it gets a
// transaction and a BridgeScope. Its methods read and write the module's own tables and no
// other. Neither rule holds by construction; the registry's check of the proof tests both.

import { and, eq, isNull, sql } from "drizzle-orm";
import { type Actor, RANK } from "../access.js";
import { type AuditAction, actorFields, Denial, deny, writeAudit } from "../audit.js";
import type { Executor } from "../db/client.js";
import { auditEvents, users, versions } from "../db/schema.js";
import { NotFoundError } from "../errors.js";
import { listCapabilityApprovals, normalizeCapabilities } from "./capabilities.js";
import { type CoreDeps, type ItemView, requireItem, toItemView } from "./common.js";

/** The limits of `state`, from configuration; `maxAnswerBytes` is filled by the hub with BRIDGE_ANSWER_MAX_BYTES. */
export interface StateLimits {
  maxValueBytes: number;
  maxKeys: number;
  maxTotalBytes: number;
  maxAnswerBytes: number;
}

/** The signed-in person's display name and email, handed ONLY to the `viewer` capability. */
export interface ViewerIdentity {
  readonly name: string;
  readonly email: string;
}

/**
 * All a method is told about its call: the item, the limits, and — ONLY for the `viewer`
 * capability — the signed-in person's display name and email. Non-viewer modules never receive
 * `viewerIdentity` (not even as an undefined own property).
 */
export interface BridgeScope {
  readonly orgId: string;
  readonly itemId: string;
  readonly limits: StateLimits;
  readonly viewerIdentity?: ViewerIdentity;
}

export interface BridgeMethod<P = unknown> {
  /** For example "state.get". */
  name: string;
  /** Transactional methods run inside a DB transaction; external methods set `external: true`. */
  readonly external?: false;
  /** Locks the item row; counted by the write rate. */
  writes: boolean;
  /** Throws a BridgeError (the bridge step) for parameters it refuses. */
  parse(params: Record<string, unknown>, limits: StateLimits): P;
  run(
    tx: Executor,
    scope: BridgeScope,
    params: P,
  ): Promise<{ result: unknown; audit?: { action: AuditAction; detail: Record<string, unknown> } }>;
}

export interface BridgeExternalResult {
  result: unknown;
  /** Optional token count spent by the upstream call, passed to `recordUsage` before Phase 3. */
  tokensUsed?: number;
  audit?: { action: AuditAction; detail: Record<string, unknown> };
}

/**
 * A read-only bridge method backed by an external network call (e.g. `ai.ask`, `linear.issue`).
 * Runs transaction-free across three phases via `runExternalBridgeMethod` so no PostgreSQL
 * transaction or pooled connection is ever held across external network I/O: it
 * receives NO `tx` and NO caller identity, only a frozen BridgeScope, its parsed parameters,
 * and a deadline-bounded AbortSignal.
 */
export interface BridgeExternalMethod<P = unknown> {
  /** For example "ai.ask" or "linear.issue". */
  name: string;
  readonly external: true;
  readonly writes: false;
  /** Throws a BridgeError for parameters it refuses. */
  parse(params: Record<string, unknown>, limits: StateLimits): P;
  runExternal(scope: BridgeScope, params: P, signal: AbortSignal): Promise<BridgeExternalResult>;
}

export type AnyBridgeMethod<P = unknown> = BridgeMethod<P> | BridgeExternalMethod<P>;

export function isExternalBridgeMethod(method: AnyBridgeMethod): method is BridgeExternalMethod {
  return method.external === true;
}

export interface BridgeModule<M extends AnyBridgeMethod = AnyBridgeMethod> {
  capability: string;
  methods: readonly M[];
}

/**
 * The capabilities `modules` serve. Throws on a capability or a method name given twice, so a
 * build cannot register two meanings for one name, and on a module with no methods, so a build
 * cannot advertise a capability it cannot run.
 */
export function servedCapabilities(modules: readonly BridgeModule[]): ReadonlySet<string> {
  const capabilities = new Set<string>();
  const methods = new Set<string>();
  for (const m of modules) {
    if (capabilities.has(m.capability)) throw new Error(`bridge capability ${m.capability} registered twice`);
    // A capability is a module that carries its methods: one with none would be "served" and
    // approvable while every call to it is unknown_method.
    if (m.methods.length === 0) throw new Error(`bridge capability ${m.capability} has no methods`);
    capabilities.add(m.capability);
    for (const method of m.methods) {
      if (methods.has(method.name)) throw new Error(`bridge method ${method.name} registered twice`);
      methods.add(method.name);
    }
  }
  return capabilities;
}

// ---- The codes the hub answers ---------------------------------------------------------

/**
 * The ten codes the hub answers, a closed set of core's own (core does not import the sandbox
 * package; its protocol file holds the same ten and `unavailable`, which only a browser makes).
 */
export const BRIDGE_HUB_ERROR_CODES = [
  "invalid_params",
  "unknown_method",
  "not_declared",
  "not_effective",
  "not_approved",
  "not_found",
  "conflict",
  "not_an_integer",
  "limit_reached",
  "too_large",
  "rate_limited",
] as const;
export type BridgeHubCode = (typeof BRIDGE_HUB_ERROR_CODES)[number];

/** Each code's status and the kind of its one extra value (none, a capability, a whole number, a limit). */
const CODES: Record<BridgeHubCode, { status: number; extra: "capability" | "whole" | "limit" | null }> = {
  invalid_params: { status: 400, extra: null },
  unknown_method: { status: 400, extra: null },
  not_declared: { status: 403, extra: "capability" },
  not_effective: { status: 403, extra: "capability" },
  not_approved: { status: 403, extra: "capability" },
  not_found: { status: 404, extra: null },
  conflict: { status: 409, extra: "whole" },
  not_an_integer: { status: 409, extra: null },
  limit_reached: { status: 409, extra: "limit" },
  too_large: { status: 413, extra: null },
  rate_limited: { status: 429, extra: "whole" },
};

/**
 * A refusal a page can see. `extra` is the value of the code's one extra field (`capability`,
 * `current_version`, `limit` or `retry_after_ms`), undefined for a code without one. The hub
 * writes the wire body from `code` and `extra` alone (bridgeErrorBody), so the message of this
 * error never reaches a page. Throws a TypeError for a code outside the set and for an extra
 * value that is missing, given to a code without one, or not of its code's kind.
 */
export class BridgeError extends Error {
  readonly code: BridgeHubCode;
  readonly status: number;
  readonly extra: string | number | undefined;
  constructor(code: BridgeHubCode, extra?: string | number) {
    const rule = Object.hasOwn(CODES, code) ? CODES[code] : undefined;
    if (!rule) throw new TypeError(`not a bridge code the hub answers: ${String(code)}`);
    const fits =
      rule.extra === null
        ? extra === undefined
        : rule.extra === "whole"
          ? typeof extra === "number" && Number.isSafeInteger(extra) && extra >= 0
          : rule.extra === "limit"
            ? extra === "keys" ||
              extra === "bytes" ||
              extra === "number" ||
              extra === "files" ||
              extra === "file_bytes" ||
              extra === "ai_budget"
            : typeof extra === "string" && /^[a-z0-9:-]{1,80}$/.test(extra);
    if (!fits) throw new TypeError(`the extra value does not fit the bridge code ${code}`);
    super(`bridge: ${code}`);
    this.name = "BridgeError";
    this.code = code;
    this.status = rule.status;
    this.extra = extra;
  }
}

/**
 * A call's deadline passed, or its client went away: seen at one of the dispatcher's looks at the
 * signal, or as a statement that the transaction's statement or lock timeout cancelled. The hub
 * answers it as the deadline (503 `deadline_exceeded`, its general body), never as a 500.
 */
export class BridgeDeadlineError extends Error {
  /** `cause`: the database's error when a timeout cancelled a statement. */
  constructor(cause?: unknown) {
    super(
      "the bridge call's deadline passed or its client went away",
      cause === undefined ? undefined : { cause },
    );
    this.name = "BridgeDeadlineError";
  }
}

/**
 * Step 11's refusal for access: the standard not-found, with the reason core's access check gave
 * (`no_access`, `not_found`). Core writes no row for it; the hub writes the denied `bridge.call`
 * row, once per render and code in a process, with writeBridgeDenial.
 */
export class BridgeAccessDenied extends NotFoundError {
  constructor(readonly reason: string) {
    super("item");
    this.name = "BridgeAccessDenied";
  }
}

// ---- The render a call names ----------------------------------------------------------

/** A render's allowed `item.open` row, as a call uses it: its declared set and its time. */
export interface BridgeRender {
  id: string;
  declared: string[];
  at: Date;
}

/**
 * The render `renderId` names, for this person, item and version, or null: one read of the
 * audit row by its id. It must be an allowed `item.open` row of this organisation, written for
 * this person in person (`actor_user_id` the person, `actor_agent_id` null: a render made with
 * the person's agent token is not theirs), for this item and this version, whose detail has the
 * mode `interactive` and a `declared` list (a raw read's row has neither; a static render's has
 * the mode `static`). An agent is never a render's caller. The age is not judged here: the
 * caller compares `at` with its clock on every call, also for a row it remembered.
 */
export async function readBridgeRender(
  db: Executor,
  actor: Actor,
  itemId: string,
  versionId: string,
  renderId: string,
): Promise<BridgeRender | null> {
  if (actor.agentKind !== null || !actor.userId) return null;
  const [row] = await db
    .select({ id: auditEvents.id, at: auditEvents.at, detail: auditEvents.detail })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.id, renderId),
        eq(auditEvents.orgId, actor.orgId),
        eq(auditEvents.actorUserId, actor.userId),
        isNull(auditEvents.actorAgentId),
        eq(auditEvents.action, "item.open"),
        eq(auditEvents.outcome, "allowed"),
        eq(auditEvents.itemId, itemId),
        eq(auditEvents.versionId, versionId),
      ),
    );
  if (!row) return null;
  const detail = row.detail as Record<string, unknown>;
  if (detail.mode !== "interactive" || !Array.isArray(detail.declared)) return null;
  let declared: string[];
  try {
    declared = normalizeCapabilities(detail.declared);
  } catch {
    return null;
  }
  return { id: row.id, declared, at: row.at };
}

/**
 * The denied `bridge.call` row for a call refused in step 11 (access) or step 12 (a capability):
 * detail `{method, code, renderId}`, the reason the access check gave or the capability code.
 * The hub decides when to write it (once per render and code in a process).
 */
export async function writeBridgeDenial(
  db: Executor,
  actor: Actor,
  denial: {
    itemId: string;
    versionId: string;
    method: string;
    code: string;
    reason: string;
    renderId: string;
  },
): Promise<void> {
  await writeAudit(db, {
    ...actorFields(actor),
    action: "bridge.call",
    outcome: "denied",
    reason: denial.reason,
    itemId: denial.itemId,
    versionId: denial.versionId,
    detail: { method: denial.method, code: denial.code, renderId: denial.renderId },
  });
}

// ---- The dispatcher -------------------------------------------------------------------------

export interface BridgeCallInput {
  /** The caller, a person (the hub refuses agent tokens before this). Never handed to a method. */
  actor: Actor;
  itemId: string;
  versionId: string;
  /** The render the call names (already checked by the hub); added to the method's audit row. */
  renderId: string;
  /** The capability of `method`'s module. Only `"viewer"` receives `scope.viewerIdentity`. */
  capability?: string;
  /**
   * For a reading method (`method.writes === false`), whether to persist `out.audit` in this
   * transaction. When true, the transaction opens at repeatable read without `read only` (and
   * without locking the item row or charging writeRate). When false or omitted, a reading method
   * stays `read only` and `out.audit` is not written.
   */
  auditRead?: boolean;
  method: BridgeMethod;
  /** What the method's `parse` made. */
  params: unknown;
  /** Step 12, built by the hub from capabilityStatus; throws a BridgeError. */
  gate(facts: { item: ItemView; approved: string[] }): void;
  /** The answer's body, built by the hub from encodeBridgeAnswer; what it throws rolls the transaction back. */
  encode(result: unknown): string;
  limits: StateLimits;
  /** The call's deadline, fixed by the hub when the call took its place in the process. */
  deadline: Date;
  /** Aborts at the deadline and when the client goes away. */
  signal: AbortSignal;
}

export interface BridgeExternalCallInput {
  /** The caller, a person (the hub refuses agent tokens before this). Never handed to a method. */
  actor: Actor;
  itemId: string;
  versionId: string;
  /** The render the call names (already checked by the hub); added to the method's audit row. */
  renderId: string;
  method: BridgeExternalMethod;
  /** What the method's `parse` made. */
  params: unknown;
  /** Step 12, built by the hub from capabilityStatus; throws a BridgeError. */
  gate(facts: { item: ItemView; approved: string[] }): void;
  /** The answer's body, built by the hub from encodeBridgeAnswer. */
  encode(result: unknown): string;
  limits: StateLimits;
  /** The call's deadline, fixed by the hub when the call took its place in the process. */
  deadline: Date;
  /** Aborts at the deadline and when the client goes away. */
  signal: AbortSignal;
  /**
   * Pre-Phase-2 admission hook, called AFTER Phase 1 releases its DB connection and BEFORE Phase 2
   * calls the external provider. May return a release callback invoked in a finally block once
   * Phase 2 finishes or fails.
   */
  admit?(scope: BridgeScope): Promise<(() => void) | undefined> | (() => void) | undefined;
  /**
   * Metering hook called immediately after Phase 2 returns (before Phase 3's revocation check and
   * before delivery), so spent tokens are accounted for even if access or capability was revoked
   * mid-call.
   */
  recordUsage?(scope: BridgeScope, tokensUsed: number): void;
}

function lookAt(signal: AbortSignal, deadline: Date): number {
  const left = deadline.getTime() - Date.now();
  if (signal.aborted || left <= 0) throw new BridgeDeadlineError();
  return left;
}

/** The Postgres error code of a statement's failure (drizzle wraps the driver's error in `cause`). */
function pgCode(err: unknown): string | undefined {
  for (let e = err as { code?: unknown; cause?: unknown } | undefined, i = 0; e && i < 5; i++) {
    if (typeof e.code === "string" && /^[0-9A-Z]{5}$/.test(e.code)) return e.code;
    e = e.cause as typeof e;
  }
  return undefined;
}

/** Maps a transaction's Denial or timeout error to BridgeAccessDenied / BridgeDeadlineError. */
function mapTxError(err: unknown): never {
  if (err instanceof Denial) throw new BridgeAccessDenied(err.audit.reason ?? "not_found");
  // statement_timeout (57014) and lock_timeout (55P03) cancel a statement at the time left.
  const code = pgCode(err);
  if (code === "57014" || code === "55P03") throw new BridgeDeadlineError(err);
  throw err;
}

/**
 * Steps 11 and 12 inside an open transaction: sets transaction-local statement/lock timeouts,
 * verifies viewer+ access (with optional row lock), verifies version ownership and html kind,
 * reads current capability grants, and runs `gate`.
 */
async function verifyAccessAndGate(
  tx: Executor,
  deps: CoreDeps,
  call: Pick<BridgeCallInput, "actor" | "itemId" | "versionId" | "gate" | "deadline" | "signal">,
  lock: boolean,
): Promise<{ orgId: string; itemId: string }> {
  const left = lookAt(call.signal, call.deadline);
  const ms = String(Math.max(1, Math.ceil(left)));
  const statementMs = String(deps.hooks?.bridgeStatementTimeoutMs ?? ms);
  const lockMs = String(deps.hooks?.bridgeLockTimeoutMs ?? ms);
  await tx.execute(
    sql`SELECT set_config('statement_timeout', ${statementMs}, true), set_config('lock_timeout', ${lockMs}, true)`,
  );
  // Step 11.
  const { item, rank, meta } = await requireItem(tx, call.actor, "bridge.call", call.itemId, RANK.viewer, {
    lock,
  });
  const [version] = await tx
    .select({ id: versions.id })
    .from(versions)
    .where(
      and(eq(versions.id, call.versionId), eq(versions.itemId, item.id), eq(versions.orgId, item.orgId)),
    );
  if (!version) {
    throw deny(call.actor, "bridge.call", new NotFoundError("item"), "not_found", { itemId: call.itemId });
  }
  if (item.kind !== "html") throw new BridgeError("invalid_params");
  // Step 12: the grants as this transaction sees them (after the lock for a write).
  const approved = await listCapabilityApprovals(tx, item.id);
  call.gate({ item: toItemView(item, rank, meta), approved });
  return { orgId: item.orgId, itemId: item.id };
}

/**
 * Steps 11 to 13 of a bridge call, in the method's own transaction, and its answer's body. A
 * method that writes runs at Read Committed and takes the item row lock in step 11
 * (loadItemWithRank with `lock: true`, which reads the rank in a statement after the lock);
 * one that only reads runs at Repeatable Read with no lock — read-only unless `auditRead` is set
 * (for a read method that must record its audit row in the same transaction) — so the rank, the
 * grants and what it reads come from one snapshot. In order: a look at the signal; the
 * transaction's statement and lock timeouts set to the time left; step 11 (the person can open
 * the item at viewer or above and the version is the item's, else BridgeAccessDenied; the item is
 * html, else `invalid_params`); the grants, read in this transaction (after the lock for a
 * write); `gate` (step 12); a look at the signal; the method, handed the transaction, a frozen
 * scope and its params — strictly `{orgId, itemId, limits}` with nothing of the caller for every
 * capability except `viewer`, which alone receives frozen `viewerIdentity: {name, email}` fetched
 * only after `gate` passes; `encode`; the audit row the method asked for (when the method
 * writes or `auditRead` is set), with the method's name and the render id added to its detail; a
 * look at the signal; commit. A look that finds the signal aborted, and a statement a timeout
 * cancelled, are BridgeDeadlineError, and the transaction rolls back. Writes no denied row (the
 * hub's, writeBridgeDenial).
 */
export async function runBridgeMethod(deps: CoreDeps, call: BridgeCallInput): Promise<string> {
  const { actor, method, signal, deadline } = call;
  lookAt(signal, deadline);
  const writes = method.writes === true;
  const auditRead = !writes && call.auditRead === true;
  try {
    return await deps.db.transaction(
      async (tx) => {
        const checked = await verifyAccessAndGate(tx, deps, call, writes);
        lookAt(signal, deadline);
        // Step 13: the method, then the answer's body before the commit.
        // only the `viewer` capability receives caller identity (strictly `{name, email}`),
        // fetched only after `gate` passes; every other capability receives strictly `{orgId, itemId, limits}`.
        let scope: BridgeScope;
        if (call.capability === "viewer") {
          if (actor.agentKind !== null || !actor.userId) {
            throw deny(actor, "bridge.call", new NotFoundError("item"), "no_access", { itemId: call.itemId });
          }
          const [user] = await tx
            .select({ displayName: users.displayName, email: users.email })
            .from(users)
            .where(and(eq(users.orgId, actor.orgId), eq(users.id, actor.userId)));
          if (!user) {
            throw deny(actor, "bridge.call", new NotFoundError("item"), "no_access", { itemId: call.itemId });
          }
          const viewerIdentity: ViewerIdentity = Object.freeze({
            name: user.displayName,
            email: user.email,
          });
          scope = Object.freeze({
            orgId: checked.orgId,
            itemId: checked.itemId,
            limits: call.limits,
            viewerIdentity,
          });
        } else {
          scope = Object.freeze({ orgId: checked.orgId, itemId: checked.itemId, limits: call.limits });
        }
        const out = await method.run(tx, scope, call.params);
        const body = call.encode(out.result);
        if (out.audit && (writes || auditRead)) {
          await writeAudit(tx, {
            ...actorFields(actor),
            action: out.audit.action,
            outcome: "allowed",
            itemId: checked.itemId,
            versionId: call.versionId,
            detail: { ...out.audit.detail, method: method.name, renderId: call.renderId },
          });
        }
        lookAt(signal, deadline);
        return body;
      },
      writes
        ? { isolationLevel: "read committed" }
        : auditRead
          ? { isolationLevel: "repeatable read" }
          : { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  } catch (err) {
    mapTxError(err);
  }
}

/**
 * Transaction-free three-phase dispatcher for external bridge methods (e.g. `ai.ask`, `linear.issue`;
 * C36, C38, PgBouncer transaction-mode safety):
 *
 * - Phase 1 (short read-only repeatable-read DB transaction): verifies viewer+ access, version
 *   ownership, html kind, capability grants and `gate`. Commits and releases the DB connection.
 * - Pre-Phase-2 admission (no DB connection held): invokes `admit(scope)` for concurrency,
 *   per-artifact rate limiting, and per-artifact token budget enforcement.
 * - Phase 2 (NO DB transaction or connection held): invokes `method.runExternal(scope, params, signal)`
 *   with a deadline-bounded `AbortSignal`, records spent tokens immediately via `recordUsage` when
 *   upstream returns, and encodes/checks `scope.limits.maxAnswerBytes` (`BRIDGE_ANSWER_MAX_BYTES`).
 * - Phase 3 (short repeatable-read DB transaction): re-verifies viewer+ access, version ownership,
 *   html kind, capability grants and `gate` BEFORE delivery (refusing delivery if access or the
 *   capability was revoked mid-call), and writes the allowed audit row.
 */
export async function runExternalBridgeMethod(
  deps: CoreDeps,
  call: BridgeExternalCallInput,
): Promise<string> {
  const { actor, method, signal, deadline } = call;
  lookAt(signal, deadline);

  // Phase 1: short read-only DB transaction -> release DB connection immediately after.
  let checked: { orgId: string; itemId: string };
  try {
    checked = await deps.db.transaction((tx) => verifyAccessAndGate(tx, deps, call, false), {
      isolationLevel: "repeatable read",
      accessMode: "read only",
    });
  } catch (err) {
    mapTxError(err);
  }

  lookAt(signal, deadline);
  const scope: BridgeScope = Object.freeze({
    orgId: checked.orgId,
    itemId: checked.itemId,
    limits: call.limits,
  });

  // Pre-Phase-2 admission (NO DB connection held).
  const releaseAdmission = await call.admit?.(scope);

  // Phase 2: external HTTP call (NO DB connection held) with a deadline-bounded AbortSignal.
  let out: BridgeExternalResult;
  try {
    const leftBeforeExternal = lookAt(signal, deadline);
    const externalController = new AbortController();
    const onCallerAbort = () => externalController.abort(signal.reason);
    signal.addEventListener("abort", onCallerAbort, { once: true });
    const timer = setTimeout(
      () => externalController.abort(new BridgeDeadlineError()),
      Math.max(1, Math.ceil(leftBeforeExternal)),
    );
    try {
      out = await method.runExternal(scope, call.params, externalController.signal);
    } catch (err) {
      if (err instanceof BridgeDeadlineError) throw err;
      if (signal.aborted || externalController.signal.aborted || Date.now() >= deadline.getTime()) {
        throw new BridgeDeadlineError(err);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onCallerAbort);
    }
    if (typeof out.tokensUsed === "number" && Number.isSafeInteger(out.tokensUsed) && out.tokensUsed > 0) {
      call.recordUsage?.(scope, out.tokensUsed);
    }
  } finally {
    releaseAdmission?.();
  }

  lookAt(signal, deadline);

  // Phase 3: short post-call DB transaction to re-verify access & capability before encoding, delivery, and audit.
  try {
    return await deps.db.transaction(
      async (tx) => {
        const rechecked = await verifyAccessAndGate(tx, deps, call, false);
        lookAt(signal, deadline);
        const body = call.encode(out.result);
        if (Buffer.byteLength(body, "utf8") > scope.limits.maxAnswerBytes) {
          throw new BridgeError("too_large");
        }
        if (out.audit) {
          await writeAudit(tx, {
            ...actorFields(actor),
            action: out.audit.action,
            outcome: "allowed",
            itemId: rechecked.itemId,
            versionId: call.versionId,
            detail: { ...out.audit.detail, method: method.name, renderId: call.renderId },
          });
        }
        lookAt(signal, deadline);
        return body;
      },
      { isolationLevel: "repeatable read" },
    );
  } catch (err) {
    mapTxError(err);
  }
}
