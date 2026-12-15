// PDF markup on working copies (see docs/ARCHITECTURE.md).
//
// A working copy is one document at the viewer provider (DWS) that editors of one item write
// to, through edit sessions. Unlike the cached copies of versions (viewer-documents.ts), it
// holds markup the hub does not have until someone saves it, so it is never evicted, and every
// path that ends one says why in an audit row. Each row of pdf_working_copies stands for one
// provider document: a re-key or a stale replacement ends the row and starts a new one.
//
// Rules shared with viewer-documents.ts: no transaction and no connection is
// held across a provider call or a blob upload, nothing depends on session state, and a claim
// that spans a provider call is a lease on the row (create, save, rekey, delete). Only the
// provider's complete listing concludes that a document is gone; a 404 on a
// read of one document is reported as unavailable, never acted on alone.

import { createHash, randomUUID } from "node:crypto";
import { and, inArray, sql } from "drizzle-orm";
import {
  type Actor,
  type EffectiveRole,
  type Principal,
  RANK,
  resolveActor,
  roleFromRank,
  roleRankSql,
  visibleItemWhere,
} from "../access.js";
import { actorFields, deny, runAudited, writeAudit } from "../audit.js";
import type { Executor } from "../db/client.js";
import { items } from "../db/schema.js";
import {
  CoreError,
  ForbiddenError,
  InvalidError,
  NotFoundError,
  ViewerNotAllowedError,
  WorkingCopyConflictError,
} from "../errors.js";
import { legacyId, newId, normalizeId } from "../ids.js";
import { type ProviderListing, ViewerProviderError, type WorkingCopyStore } from "../viewerstore/types.js";
import { parseAnnotationState, recordAnnotationStateTx } from "./annotation-states.js";
import { type CoreDeps, type ItemView, requireItem, toItemView } from "./common.js";
import {
  addVersionWith,
  type DataClass,
  ITEM_MEDIA_TYPE,
  requireVersionView,
  type VersionView,
} from "./items.js";
import { type ShareActorVerification, verifyActorCredentialTx } from "./sharing.js";
import {
  admissionState,
  confirmWorkingCopiesMissing,
  deletesInFlight,
  documentCapQuotaError,
  documentsOverCap,
  FOUND_BY_DIRECT_READ,
  FOUND_BY_SECOND_LISTING,
  knownNow,
  lockCap,
  makeRoom,
  purgeViewerDocuments,
  VIEWER_SESSION_PROTECT_MARGIN_MS,
} from "./viewer-documents.js";

/** How long a create, a re-key or a delete may hold its row before another process may take it over. */
export const WORKING_COPY_LEASE_MS = 3 * 60 * 1000;
/**
 * A save stops before it records once this has passed (or once its caller went away): checked
 * before each export attempt, by the export requests themselves, and in the recording
 * transaction. Below the 100 s a proxy in front of the hub may wait for an answer [Likely,
 * Cloudflare's default], so a person who is still waiting is told the outcome.
 */
export const WORKING_COPY_SAVE_DEADLINE_MS = 90 * 1000;
/**
 * A save holds its row this long at most: the deadline, and room for the record. A save that
 * ends in any way gives the lease back at once, also one stopped while a blob upload still runs
 * (that upload's bytes are left to the reservation and purge path); only a hub process that dies
 * mid-save leaves it to run out.
 */
export const WORKING_COPY_SAVE_LEASE_MS = 3 * 60 * 1000;
/** How long an opener waits for another process's create or re-key of the same item's copy. */
export const WORKING_COPY_WAIT_MS = 90 * 1000;
/** Default DWS_MAX_WORKING_COPIES. */
export const DEFAULT_MAX_WORKING_COPIES = 2;
/** A save exports twice around the Instant JSON read; this many tries before `unstable`. */
export const WORKING_COPY_EXPORT_ATTEMPTS = 3;

export interface WorkingCopyOptions {
  store: WorkingCopyStore;
  /** DWS_MAX_DOCUMENTS: cached copies and working copies together. */
  maxDocuments: number;
  /** DWS_MAX_WORKING_COPIES. Default DEFAULT_MAX_WORKING_COPIES. */
  maxWorkingCopies?: number;
  /**
   * The edit session lifetime in ms. A copy with a session issued within this (plus
   * VIEWER_SESSION_PROTECT_MARGIN_MS) is in use: it is not ended as idle or replaced as stale,
   * and the cached copies' eviction protection uses the same window.
   */
  sessionTtlMs: number;
  leaseMs?: number;
  saveLeaseMs?: number;
  waitMs?: number;
  /** Poll interval while waiting for another process. Default 250 ms. */
  pollMs?: number;
  /** One line per upload, re-key and end. Default console.log. */
  log?: (line: string) => void;
  /** For lost markup. Default console.error. */
  error?: (line: string) => void;
}

/** What the browser and the person are told about a working copy. */
export interface WorkingCopyView {
  id: string;
  itemId: string;
  baseVersionId: string;
  baseVersionNumber: number;
  currentVersionId: string;
  currentVersionNumber: number;
  /** The item's current version is not the copy's base. */
  stale: boolean;
  createdAt: Date;
  createdByUserId: string | null;
  lastSavedAt: Date | null;
  saves: number;
}

export interface OpenWorkingCopyOptions<T> extends WorkingCopyOptions {
  /** The data classes whose bytes may go to the provider. Required, as for the viewer. */
  dataClasses: readonly DataClass[];
  /** Runs after the access check, before anything else. Throw to refuse (nothing is audited). */
  accept?: (item: ItemView) => void;
  /**
   * Creates what the browser receives for the copy (an edit session). `role` is the person's
   * role read just before this call: the session's permissions come from it.
   */
  session: (externalId: string, role: EffectiveRole) => Promise<T>;
  /** Extra audit detail describing what was delivered. Must not contain a token. */
  auditDetail?: (result: T) => Record<string, unknown>;
  /**
   * The browser could not load the copy last time: ask the provider whether it still has it
   * before the session. Only when two complete listings lack it and a direct read answers
   * `missing` does the copy end `missing_at_provider` (its unsaved markup is gone, said loudly; the
   * purge deletes the document) and a fresh one is made from the current version. Anything else
   * keeps the copy and issues the session (amended).
   */
  recheck?: boolean;
  /**
   * The browser says this asks for a new session because its session expired (the SDK's
   * onAuthFailed), naming the session it replaces by the `sessionRef` the hub gave it. A claim
   * only: the allowed `item.edit` row says `renewal: true` when that reference is one of this
   * person's own sessions on this same working copy, issued within the session lifetime (plus the
   * protection margin), and no other session was recorded as its renewal. Otherwise it is an
   * open. The access checks are the same either way.
   */
  renewal?: {
    sessionRef: string;
    /**
     * The working copy the renewing editor holds. When it is no longer the item's live copy (it
     * was discarded, the item deleted, the copy replaced), the renewal is refused (409
     * working_copy_gone) before anything is created: a renewal never opens a new copy behind an
     * editor's back; the person opens the markup again (fix-editor-state).
     */
    workingCopyId?: string | null;
  } | null;
  /** Optional live browser session / OIDC verification enforced before issuing or recording edit sessions. */
  actorVerification?: ShareActorVerification;
}

/** A session reference as the hub hands it out (and accepts it back). */
export const SESSION_REF = /^[A-Za-z0-9-]{8,64}$/;

export interface OpenedWorkingCopy<T> {
  item: ItemView;
  workingCopy: WorkingCopyView;
  /** This call uploaded the copy. */
  created: boolean;
  /** The id of a stale, clean copy this call ended and replaced, or null. */
  replaced: string | null;
  /** `held`: the listing lacked it but the rest of the evidence did not agree, so it was kept. */
  recheck: "present" | "missing" | "held" | null;
  /** This session's reference: the browser sends it back when it asks to renew this session. */
  sessionRef: string;
  /** Recorded as the renewal of the session the request named. */
  renewal: boolean;
  result: T;
}

type Row = {
  id: string;
  org_id: string;
  item_id: string;
  provider: string;
  external_id: string | null;
  state: "creating" | "ready" | "ended";
  base_version_id: string;
  clean_state_sha256: string | null;
  lease_purpose: string | null;
  leased: boolean;
  idle: boolean;
  created_by_user_id: string | null;
  created_at: Date | string;
  last_saved_at: Date | string | null;
  saves: number;
  rekey_requested_at: Date | string | null;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const msInterval = (ms: number) => sql`${ms}::double precision * interval '1 millisecond'`;
const asDate = (v: Date | string | null): Date | null =>
  v === null ? null : v instanceof Date ? v : new Date(v);

/** JSON with object keys sorted at every level: two equal states give equal text. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .filter((k) => o[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** sha256 of the canonical form of an Instant JSON document: the copy's state. */
export function instantStateSha256(instantJson: Uint8Array): string {
  const parsed = JSON.parse(Buffer.from(instantJson).toString("utf8")) as unknown;
  return createHash("sha256").update(canonicalJson(parsed)).digest("hex");
}

/**
 * The document's Instant JSON, only if it is Instant JSON: the validation a save applies
 * (exportConsistently). An HTTP 200 that is not an Instant JSON document says nothing about the
 * copy's state, so it is an unavailable read: a create records no clean state, a cleanliness
 * check answers false, and a re-key takes the path a failed read takes.
 */
async function readInstantJsonStrict(store: WorkingCopyStore, externalId: string): Promise<Uint8Array> {
  const json = await store.instantJson(externalId);
  try {
    parseAnnotationState(json, true);
  } catch {
    throw new ViewerProviderError(
      store.provider,
      "instant_json",
      "unavailable",
      200,
      "the answer is not Instant JSON",
    );
  }
  return json;
}

function idleSql(protectMs: number) {
  return sql`COALESCE(last_session_at, ready_at, created_at) <= now() - ${msInterval(protectMs)}`;
}

async function liveRow(
  db: Executor,
  itemId: string,
  provider: string,
  protectMs: number,
): Promise<Row | null> {
  const [row] = (await db.execute(sql`
    SELECT id, org_id, item_id, provider, external_id, state, base_version_id, clean_state_sha256,
           lease_purpose, lease_until IS NOT NULL AND lease_until > now() AS leased,
           ${idleSql(protectMs)} AS idle, created_by_user_id, created_at, last_saved_at, saves,
           rekey_requested_at
    FROM pdf_working_copies
    WHERE item_id = ${itemId} AND provider = ${provider} AND end_requested_at IS NULL`)) as unknown as Row[];
  return row ?? null;
}

async function currentVersion(db: Executor, itemId: string): Promise<{ id: string; number: number }> {
  const [r] = (await db.execute(sql`
    SELECT v.id, v.number FROM items i JOIN versions v ON v.id = i.current_version_id
    WHERE i.id = ${itemId} AND i.deleted_at IS NULL`)) as unknown as { id: string; number: number }[];
  if (!r) throw new NotFoundError("item");
  return r;
}

async function versionNumber(db: Executor, versionId: string): Promise<number> {
  const [r] = (await db.execute(sql`SELECT number FROM versions WHERE id = ${versionId}`)) as unknown as {
    number: number;
  }[];
  return r?.number ?? 0;
}

async function toView(db: Executor, row: Row): Promise<WorkingCopyView> {
  const head = await currentVersion(db, row.item_id);
  return {
    id: row.id,
    itemId: row.item_id,
    baseVersionId: row.base_version_id,
    baseVersionNumber: await versionNumber(db, row.base_version_id),
    currentVersionId: head.id,
    currentVersionNumber: head.number,
    stale: head.id !== row.base_version_id,
    createdAt: asDate(row.created_at) as Date,
    createdByUserId: row.created_by_user_id,
    lastSavedAt: asDate(row.last_saved_at),
    saves: row.saves,
  };
}

/** Writes a `working_copy.end` row (no actor: the hub ended it). */
async function auditEnd(
  db: Executor,
  row: Pick<Row, "id" | "org_id" | "item_id" | "base_version_id" | "provider">,
  reason: string,
  extra: Record<string, unknown> = {},
) {
  await writeAudit(db, {
    orgId: row.org_id,
    action: "working_copy.end",
    outcome: "allowed",
    itemId: row.item_id,
    versionId: row.base_version_id,
    detail: { workingCopyId: row.id, reason, provider: row.provider, ...extra },
  });
}

/**
 * Asks for a live working copy to end, in one statement: nobody may hold a lease on it, so a
 * save, a create or a re-key in flight is never cut short (`force` is for item deletion, whose
 * transaction must not wait; a save then fails its own final check). `unchanged`: only if the
 * row still has this document and has not been saved since (evidence read before then is about
 * an older state). Returns whether it ended.
 */
async function requestEnd(
  db: Executor,
  id: string,
  reason: string,
  opts: {
    force?: boolean;
    requireIdle?: number;
    unchanged?: { externalId: string | null; saves: number };
  } = {},
): Promise<boolean> {
  const rows = (await db.execute(sql`
    UPDATE pdf_working_copies SET end_requested_at = now(), end_reason = ${reason}
    WHERE id = ${id} AND end_requested_at IS NULL
      ${opts.force ? sql`` : sql`AND (lease_until IS NULL OR lease_until <= now())`}
      ${opts.requireIdle !== undefined ? sql`AND ${idleSql(opts.requireIdle)}` : sql``}
      ${
        opts.unchanged
          ? sql`AND external_id = ${opts.unchanged.externalId} AND saves = ${opts.unchanged.saves}`
          : sql``
      }
    RETURNING id`)) as unknown as unknown[];
  return rows.length > 0;
}

/**
 * Opens the item's working copy for one person, creating it from the current version if there
 * is none. Requires editor or owner, a person (never an agent), a kind `accept`
 * admits and a data class in `dataClasses`; refusals are audited as `item.edit` with the
 * standard 404 for no access. A stale copy that is clean and idle is replaced by a fresh one.
 * Access is checked again just before the session, and the session gets the role of that
 * second read. The allowed `item.edit` row is written once the session exists, under the copy's
 * row lock and only while it is still the live copy with that document and no move asked for;
 * otherwise the session is dropped and the current copy is opened.
 */
export async function openWorkingCopy<T>(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  opts: OpenWorkingCopyOptions<T>,
): Promise<OpenedWorkingCopy<T>> {
  const { db } = deps;
  const provider = opts.store.provider;
  const log = opts.log ?? console.log;
  const protectMs = opts.sessionTtlMs + VIEWER_SESSION_PROTECT_MARGIN_MS;
  const actor = await resolveActor(db, principal);
  const item = await runAudited(db, async (tx) => {
    await verifyActorCredentialTx(tx, actor, "item.edit", [], opts.actorVerification, { itemId });
    const {
      item: row,
      rank,
      meta,
    } = await requireItem(tx, actor, "item.edit", itemId, RANK.editor, {
      lock: false,
    });
    if (actor.agentId || !actor.userId) {
      throw deny(
        actor,
        "item.edit",
        new ForbiddenError("PDF markup is for people signed in to the web app"),
        "agent_cannot_edit",
        { itemId },
      );
    }
    const view = toItemView(row, rank, meta);
    opts.accept?.(view);
    if (!opts.dataClasses.includes(view.dataClass)) {
      throw deny(
        actor,
        "item.edit",
        new ViewerNotAllowedError(provider, view.dataClass),
        "viewer_data_class",
        {
          itemId,
          detail: { viewer: provider, dataClass: view.dataClass },
        },
      );
    }
    if (!view.currentVersionId) throw new NotFoundError("version");
    return view;
  });

  let replaced: string | null = null;
  let recheck: "present" | "missing" | "held" | null = null;
  const deadline = Date.now() + (opts.waitMs ?? WORKING_COPY_WAIT_MS);
  const bound = opts.renewal?.workingCopyId ?? null;
  // Whether this open has waited already, for the whole open: a session dropped below is a wait
  // too, so no move is started once the deadline has passed (round 2).
  const wait = { waited: false };
  for (;;) {
    const ensured = await ensureWorkingCopy(deps, opts, actor, item, protectMs, deadline, wait, bound);
    if (ensured.replaced) replaced = ensured.replaced;
    const row = ensured.row;
    if (opts.recheck && recheck === null && !ensured.created) {
      const why = await recheckWorkingCopy(opts.store, row.external_id as string);
      // The recheck's provider calls are a wait, as a dropped session is below: whichever way
      // this pass loops (the copy ended as missing, or moved or asked to move meanwhile), no move
      // is started once the deadline has passed (review round 1).
      wait.waited = true;
      recheck = why === "present" || why === "missing" ? why : "held";
      let held = recheck === "held" ? `the listing did not settle it (${why})` : "";
      // Ended by request, so the purge deletes the document if it exists after all. Not while a
      // save or a re-key holds the copy, and not if it was saved or moved since the evidence was
      // read: that evidence is about an older state (amended).
      if (recheck === "missing") {
        const unchanged = { externalId: row.external_id, saves: row.saves };
        // The end and its `working_copy.end` row commit together: an
        // end that loses unsaved markup is never left without the record that it did. If the
        // audit insert fails, the end rolls back and the next open or sweep tries again.
        const ended = await db.transaction(async (tx) => {
          if (!(await requestEnd(tx, row.id, "missing_at_provider", { unchanged }))) return false;
          await auditEnd(tx, row, "missing_at_provider", { unsavedMarkupLost: true });
          return true;
        });
        if (ended) {
          log(`hub: working copy recheck: provider=${provider} item=${item.id} document missing`);
          (opts.error ?? console.error)(
            `hub: pdf working copy lost: provider=${provider} item=${item.id} working copy ${row.id} is no longer stored at the provider; its unsaved markup is gone`,
          );
          await purgeEndedWorkingCopies(deps, opts.store, { ids: [row.id] }).catch(() => {});
          continue;
        }
        recheck = "held";
        held =
          "the evidence says missing, but a save or a re-key holds the copy, or it was saved or moved since";
      }
      log(
        `hub: working copy recheck: provider=${provider} item=${item.id} document ${recheck}${
          recheck === "held" ? `: ${held}; the copy is kept` : ""
        }`,
      );
      // The provider calls take time, and a re-key may have moved the copy meanwhile (and
      // deleted its document): touch it again only if it is still the live, ready copy with the
      // same document and no re-key holds it; otherwise open whichever copy is current now. Nor
      // once a re-key is asked for, as the first touch: the loop moves it first, so no session is
      // asked for on the document whose tokens must stop working (review of the integrated branch).
      const still = (await db.execute(sql`
        UPDATE pdf_working_copies SET last_session_at = now()
        WHERE id = ${row.id} AND state = 'ready' AND end_requested_at IS NULL
          AND external_id = ${row.external_id} AND rekey_requested_at IS NULL
          AND (lease_purpose IS DISTINCT FROM 'rekey' OR lease_until IS NULL OR lease_until <= now())
        RETURNING id`)) as unknown as unknown[];
      if (still.length === 0) {
        log(
          `hub: working copy recheck: provider=${provider} item=${item.id} working copy ${row.id} was moved or ended during the recheck; opening the current one`,
        );
        continue;
      }
    }
    const claimed =
      opts.renewal && !ensured.created && SESSION_REF.test(opts.renewal.sessionRef)
        ? opts.renewal.sessionRef
        : null;
    // The role read and live session check are the last things before minting the session.
    const role = await recheckEditor(deps, actor, item.id, opts.actorVerification);
    const result = await opts.session(row.external_id as string, role);
    // The open is finished in one short transaction under canonical lock order (`oidc-signin` ->
    // `users` -> `pdf_working_copies FOR UPDATE`). Re-verifying the live browser session
    // generation here prevents returning a fresh DWS token if OIDC revocation committed during
    // working-copy setup or token minting. A sharing change asks for a move under the item's lock
    // and then this row's, so the lock waits for one still in flight. If the copy ended, moved to
    // another document, or has a move asked for, the session just made is dropped: no
    // reference, no audit row, and the loop opens the copy that is current now.
    const finished = await runAudited(db, async (tx) => {
      await verifyActorCredentialTx(tx, actor, "item.edit", [], opts.actorVerification, {
        itemId: item.id,
      });
      const [live] = (await tx.execute(sql`
        SELECT id, org_id, item_id, provider, external_id, state, base_version_id, clean_state_sha256,
               lease_purpose, lease_until IS NOT NULL AND lease_until > now() AS leased, false AS idle,
               created_by_user_id, created_at, last_saved_at, saves, rekey_requested_at
        FROM pdf_working_copies
        WHERE id = ${row.id} AND state = 'ready' AND end_requested_at IS NULL
          AND external_id = ${row.external_id} AND rekey_requested_at IS NULL
        FOR UPDATE`)) as unknown as Row[];
      if (!live) return null;
      const renewal =
        claimed !== null && (await renewsOwnSession(tx, actor, item.id, live.id, claimed, protectMs));
      const sessionRef = newId("workingCopySession");
      const view = await toView(tx, live);
      await writeAudit(tx, {
        ...actorFields(actor),
        action: "item.edit",
        outcome: "allowed",
        itemId: item.id,
        versionId: live.base_version_id,
        detail: {
          workingCopyId: live.id,
          viewer: provider,
          created: ensured.created,
          stale: view.stale,
          sessionRef,
          ...(renewal ? { renewal: true, renewedFrom: claimed } : {}),
          ...(replaced ? { replacedWorkingCopyId: replaced } : {}),
          ...(recheck ? { recheck } : {}),
          ...(opts.auditDetail?.(result) ?? {}),
        },
      });
      return { view, sessionRef, renewal };
    });
    if (!finished) {
      log(
        `hub: pdf working copy: provider=${provider} item=${item.id} working copy ${row.id} was moved or ended while the session was made; opening the current one`,
      );
      wait.waited = true;
      continue;
    }
    return {
      item,
      workingCopy: finished.view,
      created: ensured.created,
      replaced,
      recheck,
      sessionRef: finished.sessionRef,
      renewal: finished.renewal,
      result,
    };
  }
}

/**
 * Whether `sessionRef` names one of this person's own edit sessions on this working copy, issued
 * within `withinMs` (the allowed `item.edit` row every session writes), that no other
 * session was recorded as renewing. Read under the copy's row lock, in the transaction that writes
 * this session's row.
 */
async function renewsOwnSession(
  db: Executor,
  actor: Actor,
  itemId: string,
  workingCopyId: string,
  sessionRef: string,
  withinMs: number,
): Promise<boolean> {
  if (!actor.userId) return false;
  const rows = (await db.execute(sql`
    SELECT 1 FROM audit_events
    WHERE item_id = ${itemId} AND action = 'item.edit' AND outcome = 'allowed'
      AND actor_user_id = ${actor.userId} AND actor_agent_id IS NULL
      AND detail->>'workingCopyId' IN (${workingCopyId}, ${legacyId("workingCopy", workingCopyId)})
      AND detail->>'sessionRef' = ${sessionRef}
      AND at > now() - ${msInterval(withinMs)}
      AND NOT EXISTS (
        SELECT 1 FROM audit_events r
        WHERE r.item_id = ${itemId} AND r.action = 'item.edit' AND r.outcome = 'allowed'
          AND r.detail->>'renewedFrom' = ${sessionRef})
    LIMIT 1`)) as unknown as unknown[];
  return rows.length > 0;
}

/**
 * A recheck's answer for one working copy (amended): `present` when the listing lists it,
 * `missing` only when two complete listings lack it and a direct Instant JSON read answers
 * `missing`, otherwise why it is kept (a listing that fails or is partial, a second listing that
 * lists it, a read that succeeds or fails another way). Losing unsaved markup costs more than an
 * editor left on a copy it cannot load, which can try again.
 */
async function recheckWorkingCopy(store: WorkingCopyStore, externalId: string): Promise<string> {
  let listing: ProviderListing;
  try {
    listing = await store.list();
  } catch (err) {
    return `the listing failed (${err instanceof ViewerProviderError ? err.kind : "error"})`;
  }
  if (!listing.complete) return `the listing was partial (${listing.reason})`;
  if (listing.documents.some((d) => d.id === externalId)) return "present";
  const evidence = await confirmWorkingCopiesMissing(store, [externalId], [listing]);
  return evidence.missing.includes(externalId) ? "missing" : (evidence.held[0]?.why ?? "not confirmed");
}

/**
 * The second access check right before issuing a DWS edit session: run
 * just before the session, with the same rule and refusal as the first (editor or owner; no
 * access is the standard 404). Returns the role read now, which the session's permissions use.
 */
async function recheckEditor(
  deps: CoreDeps,
  actor: Actor,
  itemId: string,
  actorVerification?: ShareActorVerification,
): Promise<EffectiveRole> {
  return runAudited(deps.db, async (tx) => {
    await verifyActorCredentialTx(tx, actor, "item.edit", [], actorVerification, { itemId });
    const { rank } = await requireItem(tx, actor, "item.edit", itemId, RANK.editor, { lock: false });
    return roleFromRank(rank);
  });
}

/** The item's live, ready copy, touched as in use; created (or replaced) as needed. */
async function ensureWorkingCopy(
  deps: CoreDeps,
  opts: WorkingCopyOptions,
  actor: Actor,
  item: ItemView,
  protectMs: number,
  deadline: number,
  wait: { waited: boolean },
  /**
   * A renewal's copy (fix-editor-state): only that copy may be returned. It never reserves, takes
   * over or replaces one; when that copy is not the live one at any point of the loop, the
   * renewal is refused as gone, so a renewal never makes a copy.
   */
  bound: string | null = null,
): Promise<{ row: Row; created: boolean; replaced: string | null }> {
  const { db } = deps;
  const provider = opts.store.provider;
  const leaseMs = opts.leaseMs ?? WORKING_COPY_LEASE_MS;
  let replaced: string | null = null;
  let created = false;
  // Waited for another process already (in this open, `wait`): no move is started once the wait
  // is over, since a move takes as long as its provider calls (review of the integrated branch).
  // Each sleep ends at the deadline at the latest.
  const pollMs = () => Math.max(1, Math.min(opts.pollMs ?? 250, deadline - Date.now()));
  for (;;) {
    const row = await liveRow(db, item.id, provider, protectMs);
    if (bound !== null && row?.id !== bound) {
      throw new WorkingCopyConflictError(
        "gone",
        "this markup has ended (discarded, replaced or its item deleted); open the markup again to start new markup",
      );
    }
    if (row?.state === "ready" && !(row.leased && row.lease_purpose === "rekey")) {
      if (row.rekey_requested_at !== null && bound !== null) {
        // A renewal does not move the copy: the move makes a new document and row, which is the
        // sharing change's work, the sweep's or an explicit open's (fix-editor-state).
        throw new WorkingCopyConflictError(
          "busy",
          "this working copy is being moved; open the markup again shortly",
        );
      }
      if (row.rekey_requested_at !== null) {
        if (wait.waited && Date.now() >= deadline) {
          throw new WorkingCopyConflictError(
            "busy",
            "another PDF working copy is being moved just now; try again shortly",
          );
        }
        // Editing was taken from someone and the copy has not moved yet: the sharing
        // request stopped waiting, or its process died. Move it first, so no new session is
        // issued on the document whose tokens must stop working; then look again.
        const moved = await rekeyWorkingCopies(deps, {
          store: opts.store,
          maxDocuments: opts.maxDocuments,
          sessionTtlMs: opts.sessionTtlMs,
          ids: [row.id],
          ...(opts.leaseMs !== undefined ? { leaseMs: opts.leaseMs } : {}),
          ...(opts.log ? { log: opts.log } : {}),
          ...(opts.error ? { error: opts.error } : {}),
        });
        if (moved.skipped > 0 && moved.rekeyed + moved.lost + moved.kept === 0) {
          // Another move on this provider has its turn (or holds this row): wait, then look again.
          if (Date.now() > deadline) {
            throw new WorkingCopyConflictError(
              "busy",
              "another PDF working copy is being moved just now; try again shortly",
            );
          }
          wait.waited = true;
          await sleep(pollMs());
          continue;
        }
        if (moved.kept > 0) {
          // The copy read as missing without agreeing evidence: it is kept, still to be moved,
          // and no session may be issued on its document. The editor tries again.
          throw new ViewerProviderError(
            provider,
            "instant_json",
            "unavailable",
            null,
            "the working copy could not be read just now; try again",
          );
        }
        continue;
      }
      const head = await currentVersion(db, item.id);
      if (head.id !== row.base_version_id && row.idle && !row.leased && !created && bound === null) {
        // Stale: replace it only if nothing would be lost.
        if (await isClean(opts.store, row)) {
          if (await requestEnd(db, row.id, "stale_clean", { requireIdle: protectMs })) {
            await auditEnd(db, row, "stale_clean", { currentVersionId: head.id });
            (opts.log ?? console.log)(
              `hub: pdf working copy replaced: provider=${provider} item=${item.id} working copy ${row.id} was stale and had no unsaved markup`,
            );
            await purgeEndedWorkingCopies(deps, opts.store, { ids: [row.id] }).catch(() => {});
            replaced = row.id;
          }
          continue;
        }
      }
      // In use from now: neither idle nor replaceable while a session issued now may live. Not
      // when a re-key was asked for since the read above: the loop moves it first.
      const touched = (await db.execute(sql`
        UPDATE pdf_working_copies SET last_session_at = now()
        WHERE id = ${row.id} AND state = 'ready' AND end_requested_at IS NULL
          AND rekey_requested_at IS NULL
        RETURNING id`)) as unknown as unknown[];
      if (touched.length > 0) return { row, created, replaced };
      continue;
    }

    const leaseId = randomUUID();
    let claimed: string | null = null;
    if (bound !== null) {
      // The renewal's copy exists but is not ready (being moved): wait for it, never claim.
    } else if (!row) {
      claimed = await reserve(deps, opts, actor, item, leaseId, leaseMs);
    } else if (row.state === "creating" && !row.leased) {
      claimed = await takeOverCreate(deps, opts, actor, row, leaseId, leaseMs);
    }
    if (claimed) {
      if (await createInto(deps, opts, actor, claimed, leaseId)) created = true;
      continue;
    }
    if (Date.now() > deadline) {
      throw new WorkingCopyConflictError(
        "busy",
        "another hub process is still preparing this item's working copy; try again shortly",
      );
    }
    wait.waited = true;
    await sleep(pollMs());
  }
}

/**
 * Reserves a new working copy row for the item, based on its current version, under the cap.
 * The count and the insert run in one short transaction under a transaction-scoped
 * advisory lock, so two items cannot both take the last place. The insert reads the item FOR
 * SHARE, so it waits for a concurrent delete and then sees the item gone. Returns the row id, or
 * null when another opener's insert won.
 */
async function reserve(
  deps: CoreDeps,
  opts: WorkingCopyOptions,
  actor: Actor,
  item: ItemView,
  leaseId: string,
  leaseMs: number,
): Promise<string | null> {
  const provider = opts.store.provider;
  const max = opts.maxWorkingCopies ?? DEFAULT_MAX_WORKING_COPIES;
  const id = newId("workingCopy");
  return deps.db.transaction(async (tx) => {
    const live = await lockLiveCopies(tx, provider);
    if (live.some((r) => r.item_id === item.id)) return null;
    if (live.length >= max) throw await limitReached(tx, actor, live, max);
    const inserted = (await tx.execute(sql`
      INSERT INTO pdf_working_copies (id, org_id, item_id, provider, state, base_version_id,
                                      lease_id, lease_until, lease_purpose, created_by_user_id)
      SELECT ${id}::uuid, items.org_id, items.id, ${provider}, 'creating', items.current_version_id,
             ${leaseId}, clock_timestamp() + ${msInterval(leaseMs)}, 'create', ${actor.userId}::uuid
      FROM items WHERE items.id = ${item.id} AND items.deleted_at IS NULL AND items.current_version_id IS NOT NULL
      FOR SHARE
      ON CONFLICT (item_id, provider) WHERE end_requested_at IS NULL DO NOTHING
      RETURNING id`)) as unknown as { id: string }[];
    if (inserted.length > 0) return id;
    const [liveItem] = (await tx.execute(
      sql`SELECT 1 FROM items WHERE id = ${item.id} AND deleted_at IS NULL`,
    )) as unknown as unknown[];
    if (!liveItem) throw new NotFoundError("item");
    return null;
  });
}

/**
 * Takes the provider's working-copy cap lock for the rest of the transaction (first, in every
 * transaction that takes it, so two of them cannot deadlock) and returns the items holding a
 * place under the cap (liveCopies). reserve() and takeOverCreate() count right after the lock;
 * createInto()'s final step takes the lock with lockCap() and counts after its row locks.
 */
async function lockLiveCopies(tx: Executor, provider: string): Promise<{ item_id: string }[]> {
  await lockCap(tx, provider);
  return liveCopies(tx, provider);
}

/**
 * The items holding a place under the cap: a ready copy, or a create whose lease still runs.
 * Read under the cap lock, so no place can be taken meanwhile; places can still be freed
 * (a discard, an item deletion, an end request and a lease running out take no cap lock), so a
 * caller that waits for another lock after this reads it again. Leases are read against
 * clock_timestamp(), not now(): now() is the transaction's start, before the wait for the lock,
 * and would count a create whose lease ran out during that wait.
 */
async function liveCopies(tx: Executor, provider: string): Promise<{ item_id: string }[]> {
  return (await tx.execute(sql`
    SELECT item_id FROM pdf_working_copies
    WHERE provider = ${provider} AND end_requested_at IS NULL
      AND (state = 'ready' OR (state = 'creating' AND lease_until > clock_timestamp()))`)) as unknown as {
    item_id: string;
  }[];
}

/**
 * The refusal of a full cap. It names the items holding the places, for this person only those
 * they own or were given (the items in their library, rank without the organisation link: knowing
 * a link-only item's id is what lets someone open it, C6), and counts the rest.
 */
async function limitReached(
  tx: Executor,
  actor: Actor,
  live: { item_id: string }[],
  max: number,
): Promise<WorkingCopyConflictError> {
  const ids = live.map((r) => r.item_id);
  const named =
    ids.length === 0
      ? []
      : ((await tx
          .select({ id: items.id, title: items.title, rank: roleRankSql(actor, { includeLink: false }) })
          .from(items)
          .where(and(inArray(items.id, ids), visibleItemWhere(actor)))) as {
          id: string;
          title: string;
          rank: number;
        }[]);
  const shown = named.filter((r) => r.rank > RANK.none).map((r) => ({ id: r.id, title: r.title }));
  return new WorkingCopyConflictError(
    "limit",
    `${live.length} items already have PDF markup in progress, the most this hub keeps (${max}); save or discard markup on one of them first`,
    null,
    { items: shown, others: live.length - shown.length },
  );
}

/**
 * Takes over a create whose lease ran out (its uploader died or gave up), under the cap as
 * reserve() does: such a row holds no place, so other items may have taken the last one since.
 * Then the row ends `create_abandoned` (it has no document yet) and the open is refused
 * (`limit`). Returns the row id, or null when another opener took the row or it ended meanwhile.
 */
async function takeOverCreate(
  deps: CoreDeps,
  opts: WorkingCopyOptions,
  actor: Actor,
  row: Row,
  leaseId: string,
  leaseMs: number,
): Promise<string | null> {
  const provider = opts.store.provider;
  const max = opts.maxWorkingCopies ?? DEFAULT_MAX_WORKING_COPIES;
  // The end is committed before the refusal is thrown, so the transaction returns what happened.
  const outcome = await deps.db.transaction(
    async (tx): Promise<{ limit: WorkingCopyConflictError } | { claimed: string | null }> => {
      const holding = (await lockLiveCopies(tx, provider)).filter((r) => r.item_id !== row.item_id);
      const others = holding.length;
      const takeable = sql`id = ${row.id} AND state = 'creating' AND end_requested_at IS NULL
        AND (lease_until IS NULL OR lease_until <= clock_timestamp())`;
      if (others >= max) {
        const ended = (await tx.execute(sql`
          UPDATE pdf_working_copies
          SET state = 'ended', ended_at = now(), end_requested_at = now(), end_reason = 'create_abandoned',
              lease_id = NULL, lease_until = NULL, lease_purpose = NULL
          WHERE ${takeable}
          RETURNING id`)) as unknown as unknown[];
        return ended.length > 0 ? { limit: await limitReached(tx, actor, holding, max) } : { claimed: null };
      }
      const taken = (await tx.execute(sql`
        UPDATE pdf_working_copies
        SET lease_id = ${leaseId}, lease_until = clock_timestamp() + ${msInterval(leaseMs)}, lease_purpose = 'create'
        WHERE ${takeable}
        RETURNING id`)) as unknown as unknown[];
      return { claimed: taken.length > 0 ? row.id : null };
    },
  );
  if ("limit" in outcome) {
    (opts.log ?? console.log)(
      `hub: pdf working copy create abandoned: provider=${provider} item=${row.item_id} working copy ${row.id} was not taken over, the cap of ${max} is full`,
    );
    throw outcome.limit;
  }
  return outcome.claimed;
}

/**
 * Uploads the reserved row's base version and records it, with its clean state (the hash of
 * its own Instant JSON, read right after the upload). Returns false when the row was lost
 * meanwhile (the item was deleted, or the lease taken over): the uploaded document is then
 * queued for deletion. Throws when the upload fails (the row is given up).
 */
async function createInto(
  deps: CoreDeps,
  opts: WorkingCopyOptions,
  actor: Actor,
  rowId: string,
  leaseId: string,
): Promise<boolean> {
  const { db } = deps;
  const { store } = opts;
  const log = opts.log ?? console.log;
  const max = opts.maxWorkingCopies ?? DEFAULT_MAX_WORKING_COPIES;
  const leaseMs = opts.leaseMs ?? WORKING_COPY_LEASE_MS;
  let externalId: string;
  let base: { org_id: string; item_id: string; base_version_id: string };
  let rowEnded = false;
  // The create keeps its place while its uploader is alive (O3): its lease is
  // renewed every third of its length until the final transaction, so a live create always
  // counts against DWS_MAX_WORKING_COPIES and DWS_MAX_DOCUMENTS, and a lease that ran out means
  // an uploader that died or stalled. The final transaction checks the lease anyway.
  const lease = keepCreateLease(db, rowId, leaseId, leaseMs);
  try {
    await purgeEndedWorkingCopies(deps, store, { limit: 10 }).catch(() => {});
    await makeRoom(deps, {
      store,
      maxDocuments: opts.maxDocuments,
      protectOpenedWithinMs: opts.sessionTtlMs,
      log,
    });
    const [b] = (await db.execute(sql`
      SELECT w.org_id, w.item_id, w.base_version_id, vb.blob_sha256 AS sha256, bl.size
      FROM pdf_working_copies w
      JOIN version_blobs vb ON vb.version_id = w.base_version_id AND vb.role = 'original'
      JOIN blobs bl ON bl.org_id = vb.org_id AND bl.sha256 = vb.blob_sha256
      WHERE w.id = ${rowId}`)) as unknown as {
      org_id: string;
      item_id: string;
      base_version_id: string;
      sha256: string;
      size: number | string;
    }[];
    if (!b) throw new NotFoundError("version blob");
    base = b;
    const bytes = await deps.blobs.get({ namespace: b.org_id, sha256: b.sha256, size: Number(b.size) });
    // Final pre-send admission under lockCap before calling store.upload:
    // lock order is strictly lockCap -> items (FOR SHARE) -> pdf_working_copies (FOR UPDATE).
    // Never holds a DB transaction across store.upload.
    type PreSendOutcome =
      | { kind: "admitted" }
      | { kind: "lost" }
      | { kind: "expired" }
      | { kind: "limit"; error: WorkingCopyConflictError }
      | { kind: "quota"; liveRekey: number; over: number };
    const preSend = await db.transaction(async (tx): Promise<PreSendOutcome> => {
      await lockCap(tx, store.provider);
      const [liveItem] = (await tx.execute(sql`
        SELECT 1 FROM items WHERE id = ${b.item_id} AND deleted_at IS NULL FOR SHARE`)) as unknown as unknown[];
      if (!liveItem) {
        await tx.execute(sql`
          UPDATE pdf_working_copies
          SET state = 'ended', ended_at = now(), end_requested_at = COALESCE(end_requested_at, now()),
              end_reason = COALESCE(end_reason, 'item_deleted'),
              lease_id = NULL, lease_until = NULL, lease_purpose = NULL
          WHERE id = ${rowId} AND lease_id = ${leaseId} AND state = 'creating'`);
        return { kind: "lost" };
      }
      const [mine] = (await tx.execute(sql`
        SELECT item_id, lease_until > clock_timestamp() AS current FROM pdf_working_copies
        WHERE id = ${rowId} AND lease_id = ${leaseId} AND state = 'creating' AND end_requested_at IS NULL
        FOR UPDATE`)) as unknown as { item_id: string; current: boolean }[];
      if (!mine) {
        await tx.execute(sql`
          UPDATE pdf_working_copies
          SET state = 'ended', ended_at = now(), lease_id = NULL, lease_until = NULL, lease_purpose = NULL
          WHERE id = ${rowId} AND lease_id = ${leaseId} AND state = 'creating' AND end_requested_at IS NOT NULL`);
        return { kind: "lost" };
      }
      if (!mine.current) {
        const abandon = () =>
          tx.execute(sql`
            UPDATE pdf_working_copies
            SET state = 'ended', ended_at = now(), end_requested_at = now(), end_reason = 'create_abandoned',
                lease_id = NULL, lease_until = NULL, lease_purpose = NULL
            WHERE id = ${rowId}`);
        const holding = (await liveCopies(tx, store.provider)).filter((r) => r.item_id !== mine.item_id);
        if (holding.length >= max) {
          await abandon();
          return { kind: "limit", error: await limitReached(tx, actor, holding, max) };
        }
        // Our expired 'creating' row is not counted in admissionState: extra = 1 stands for it.
        const state = await admissionState(tx, store.provider, opts.maxDocuments, 1);
        if (state.over > 0) {
          await abandon();
          return { kind: "quota", liveRekey: state.liveRekey, over: state.over };
        }
        return { kind: "expired" };
      }
      // Renew our live lease BEFORE calling admissionState(extra = 0), so lease_until cannot
      // expire in the round-trip between SELECT and admissionState (which would cause
      // admissionState to omit this row and undercount working_copies by 1). If admissionState
      // then sees over > 0, the UPDATE below clears lease_until and ends the row before COMMIT
      // (mirroring uploadInto).
      await tx.execute(sql`
        UPDATE pdf_working_copies
        SET lease_until = clock_timestamp() + ${msInterval(leaseMs)}
        WHERE id = ${rowId}`);
      // Our live 'creating' row is guaranteed live and counted in admissionState (extra = 0).
      const state = await admissionState(tx, store.provider, opts.maxDocuments, 0);
      if (state.over > 0) {
        await tx.execute(sql`
          UPDATE pdf_working_copies
          SET state = 'ended', ended_at = now(), end_requested_at = COALESCE(end_requested_at, now()),
              end_reason = COALESCE(end_reason, 'create_failed'),
              lease_id = NULL, lease_until = NULL, lease_purpose = NULL
          WHERE id = ${rowId} AND lease_id = ${leaseId} AND state = 'creating'`);
        return { kind: "quota", liveRekey: state.liveRekey, over: state.over };
      }
      return { kind: "admitted" };
    });
    if (preSend.kind === "lost" || preSend.kind === "expired") {
      await lease.stop();
      return false;
    }
    if (preSend.kind === "limit") {
      rowEnded = true;
      throw preSend.error;
    }
    if (preSend.kind === "quota") {
      rowEnded = true;
      throw documentCapQuotaError(store.provider, opts.maxDocuments, preSend);
    }
    log(
      `hub: pdf working copy upload: provider=${store.provider} item=${b.item_id} version=${b.base_version_id} bytes=${bytes.byteLength}`,
    );
    // Always as a PDF (O5): a blob row keeps its first writer's media type,
    // and identical bytes may have been published first as something else. A working copy is
    // only ever a PDF item's, as the re-key's upload already says.
    externalId = await store.upload(bytes, ITEM_MEDIA_TYPE.pdf);
  } catch (err) {
    await lease.stop();
    if (!rowEnded) {
      await db.execute(sql`
        UPDATE pdf_working_copies
        SET state = 'ended', ended_at = now(), end_requested_at = COALESCE(end_requested_at, now()),
            end_reason = COALESCE(end_reason, 'create_failed'), lease_id = NULL, lease_until = NULL, lease_purpose = NULL
        WHERE id = ${rowId} AND lease_id = ${leaseId} AND state = 'creating'`);
    }
    throw err;
  }
  // The clean state: if it cannot be read, the copy simply never counts as clean.
  let clean: string | null = null;
  let cleanJson: Uint8Array | null = null;
  try {
    try {
      cleanJson = await readInstantJsonStrict(store, externalId);
      clean = instantStateSha256(cleanJson);
    } catch (err) {
      cleanJson = null;
      log(
        `hub: pdf working copy: could not read the new copy's Instant JSON (${err instanceof ViewerProviderError ? err.kind : "error"}); it will not be ended as clean`,
      );
    }
  } catch (err) {
    // A log callback that throws: the renewals still end (Codex round 2), and the upload already
    // at DWS is recorded on the row, ended, so the purge deletes it; a row lost meanwhile gives
    // it a row of its own, as the lost path below does. Best effort: the error is rethrown.
    await lease.stop();
    await giveUpCreateUpload(deps, store, rowId, leaseId, externalId, base).catch(() => {});
    throw err;
  }
  // The same read is the base version's annotation state, as this document identifies its marks,
  // for a version with no saved state (an agent's upload): a save from this copy exports the same
  // document, so its marks carry the same names and, for marks with no name, the same ids, and
  // comparing the two matches every mark (annotation-states.ts). Recorded in the
  // transaction that makes the copy ready, only if that transition still holds the lease: a
  // create that lost its row (taken over, or the item deleted) records nothing, and no save
  // from the copy can come first. After the cap lock, the item row is read FOR SHARE, then
  // the working copy (the order the reservation and deleteItem take), so a deleteItem either ran
  // first (and the recording skips the deleted item) or waits, and its tombstone's trigger removes
  // the row. A create abandoned over the cap records nothing.
  // Best effort: a failed recording is rolled back to its savepoint and the copy opens anyway.
  // Recorded under the cap lock: a create whose lease ran out held no place meanwhile, so
  // another item may have taken the last one. Then the upload is not published as a live copy:
  // the row ends `create_abandoned` with its document, which the purge deletes. The other items'
  // places are counted after the item and row locks, not right after the cap lock: a place freed
  // while this waited for them (a discard, a deletion, a lease running out take no cap lock) is
  // free, and none can be taken while the cap lock is held. The order is unchanged.
  // The renewals end here: from now on the final transaction decides, by the lease as it is.
  await lease.stop();
  const outcome = await db.transaction(async (tx): Promise<"recorded" | "over_cap" | "lost"> => {
    await lockCap(tx, store.provider);
    await tx.execute(sql`SELECT 1 FROM items WHERE id = ${base.item_id} FOR SHARE`);
    const [mine] = (await tx.execute(sql`
      SELECT item_id, lease_until > clock_timestamp() AS current FROM pdf_working_copies
      WHERE id = ${rowId} AND lease_id = ${leaseId} AND state = 'creating' AND end_requested_at IS NULL
      FOR UPDATE`)) as unknown as { item_id: string; current: boolean }[];
    if (!mine) return "lost";
    // Recorded first, in this transaction: from here the row is 'ready' with its external id, so
    // the document counter counts this upload exactly once, by the row, and the unknown-document
    // count in the same statement leaves out any entry a reconciliation made for it before the
    // row knew it. Both are this transaction's own writes, so no reconciliation in between
    // changes them.
    await tx.execute(sql`
      UPDATE pdf_working_copies
      SET state = 'ready', external_id = ${externalId}, ready_at = now(), clean_state_sha256 = ${clean},
          lease_id = NULL, lease_until = NULL, lease_purpose = NULL
      WHERE id = ${rowId}`);
    // A create whose lease ran out held no place meanwhile, in either cap: it stays recorded only
    // if both still have room for it (O3). Every other document counts,
    // cached copies included. Otherwise it is abandoned: still 'ready' with its document, asked
    // to end, so it keeps counting until the purge has deleted it.
    let overCap = false;
    if (!mine.current) {
      const others = (await liveCopies(tx, store.provider)).filter((r) => r.item_id !== mine.item_id);
      overCap =
        others.length >= max || (await documentsOverCap(tx, store.provider, opts.maxDocuments, 0)) > 0;
    }
    if (overCap) {
      await tx.execute(sql`
        UPDATE pdf_working_copies
        SET clean_state_sha256 = NULL, end_requested_at = now(), end_reason = 'create_abandoned'
        WHERE id = ${rowId}`);
      await knownNow(tx, store.provider, externalId);
      return "over_cap";
    }
    if (cleanJson) {
      const json = cleanJson;
      // Best effort, its log lines too: a log callback that throws here would roll back the only
      // update that names the upload (review round 1 of fix3, R38's sibling).
      const logQuietly = (line: string) => {
        try {
          log(line);
        } catch {
          // the recording goes on
        }
      };
      try {
        const r = await tx.transaction((sp) =>
          recordAnnotationStateTx(sp, {
            itemId: base.item_id,
            versionId: base.base_version_id,
            source: "working_copy",
            bytes: json,
            workingCopyId: rowId,
          }),
        );
        if (r === "not_instant_json" || r === "too_large") {
          logQuietly(
            `hub: pdf working copy: version ${base.base_version_id}'s annotation state not recorded (${r})`,
          );
        }
      } catch (err) {
        logQuietly(
          `hub: pdf working copy: could not record version ${base.base_version_id}'s annotation state (${err instanceof Error ? err.name : "error"})`,
        );
      }
    }
    await knownNow(tx, store.provider, externalId);
    return "recorded";
  });
  if (outcome === "recorded") return true;
  if (outcome === "over_cap") {
    log(
      `hub: pdf working copy create abandoned: provider=${store.provider} item=${base.item_id} working copy ${rowId} finished after its lease ran out and the cap of ${max} working copies or ${opts.maxDocuments} documents is full; its upload is deleted`,
    );
    await purgeEndedWorkingCopies(deps, store, { ids: [rowId] }).catch(() => {});
    return false;
  }
  // Lost the row. If it is still ours but ended (the item was deleted), it records the document
  // so the purge deletes it; otherwise the document gets a row of its own, already ended.
  // Done in one transaction with knownNow (items FOR KEY SHARE -> pdf_working_copies -> viewer_unknown_documents).
  const orphan = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT 1 FROM items WHERE id = ${base.item_id} FOR KEY SHARE`);
    const ours = (await tx.execute(sql`
      UPDATE pdf_working_copies
      SET state = 'ready', external_id = ${externalId}, ready_at = now(),
          lease_id = NULL, lease_until = NULL, lease_purpose = NULL
      WHERE id = ${rowId} AND lease_id = ${leaseId} AND state = 'creating'
      RETURNING id`)) as unknown as unknown[];
    let id = rowId;
    if (ours.length === 0) {
      id = newId("workingCopy");
      await tx.execute(sql`
        INSERT INTO pdf_working_copies (id, org_id, item_id, provider, external_id, state, base_version_id,
                                        ready_at, end_requested_at, end_reason)
        VALUES (${id}, ${base.org_id}, ${base.item_id}, ${store.provider}, ${externalId}, 'ready',
                ${base.base_version_id}, now(), now(), 'orphaned_upload')`);
    }
    await knownNow(tx, store.provider, externalId);
    return id;
  });
  await purgeEndedWorkingCopies(deps, store, { ids: [orphan] }).catch(() => {});
  return false;
}

/**
 * A create that fails after its upload: the row it still holds records the upload and is
 * asked to end (`create_failed`), or, when the row was lost meanwhile, the upload gets a row of
 * its own, already ended (`orphaned_upload`), as createInto's lost path does. Then the purge
 * deletes it, so no stored document is left that no row names.
 */
async function giveUpCreateUpload(
  deps: CoreDeps,
  store: WorkingCopyStore,
  rowId: string,
  leaseId: string,
  externalId: string,
  base: { org_id: string; item_id: string; base_version_id: string },
): Promise<void> {
  const { db } = deps;
  const orphan = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT 1 FROM items WHERE id = ${base.item_id} FOR KEY SHARE`);
    const ours = (await tx.execute(sql`
      UPDATE pdf_working_copies
      SET state = 'ready', external_id = ${externalId}, ready_at = now(),
          end_requested_at = COALESCE(end_requested_at, now()), end_reason = COALESCE(end_reason, 'create_failed'),
          lease_id = NULL, lease_until = NULL, lease_purpose = NULL
      WHERE id = ${rowId} AND lease_id = ${leaseId} AND state = 'creating'
      RETURNING id`)) as unknown as unknown[];
    let id = rowId;
    if (ours.length === 0) {
      id = newId("workingCopy");
      await tx.execute(sql`
        INSERT INTO pdf_working_copies (id, org_id, item_id, provider, external_id, state, base_version_id,
                                        ready_at, end_requested_at, end_reason)
        VALUES (${id}, ${base.org_id}, ${base.item_id}, ${store.provider}, ${externalId}, 'ready',
                ${base.base_version_id}, now(), now(), 'orphaned_upload')`);
    }
    await knownNow(tx, store.provider, externalId);
    return id;
  });
  await purgeEndedWorkingCopies(deps, store, { ids: [orphan] }).catch(() => {});
}

/** Whether the copy's Instant JSON still hashes to its clean state. An error answers false. */
async function isClean(store: WorkingCopyStore, row: Pick<Row, "external_id" | "clean_state_sha256">) {
  if (!row.external_id || !row.clean_state_sha256) return false;
  try {
    return instantStateSha256(await readInstantJsonStrict(store, row.external_id)) === row.clean_state_sha256;
  } catch {
    return false;
  }
}

export interface SaveWorkingCopyInput {
  workingCopyId: string;
  /**
   * For a stale copy: the item's current version the person chose to save over. Refused
   * again when the current version is not this one.
   */
  overVersionId?: string | null;
  message?: string | null;
  /**
   * The browser's id for this save attempt (one per press of Save). A request with the id of a
   * save that already recorded answers with that version and saves nothing again, so a browser
   * that lost the answer can ask again and learn exactly what happened to its own save.
   */
  saveId?: string | null;
}

export interface SaveWorkingCopyOptions {
  store: WorkingCopyStore;
  saveLeaseMs?: number;
  /** Default WORKING_COPY_SAVE_DEADLINE_MS. */
  deadlineMs?: number;
  /** The request's signal: when the caller goes away, a save not yet recorded stops. */
  signal?: AbortSignal;
  exportAttempts?: number;
  log?: (line: string) => void;
  /** Optional live session/OIDC verification enforced during the phase-3 version commit. */
  actorVerification?: ShareActorVerification;
}

/** The message of a version saved over a newer one: it names what it leaves out. */
export function savedOverMessage(message: string | null | undefined, overNumber: number): string {
  const note = `version ${overNumber}'s changes are not in it`;
  return message
    ? `${message} (saved over version ${overNumber}; ${note})`
    : `Saved from PDF markup over version ${overNumber}; ${note}`;
}

export interface SavedWorkingCopy {
  version: VersionView;
  workingCopy: WorkingCopyView;
  /** True when `saveId` named a save that had already recorded: this request saved nothing. */
  alreadySaved: boolean;
}

const SAVE_ID = /^[A-Za-z0-9-]{8,64}$/;

/** The save this person made of this copy with this save id, if it recorded. */
async function recordedSave(
  tx: Executor,
  userId: string,
  itemId: string,
  workingCopyId: string,
  saveId: string,
): Promise<SavedWorkingCopy | null> {
  const id = normalizeId(workingCopyId, "workingCopy");
  if (!id) return null;
  const [done] = (await tx.execute(sql`
    SELECT version_id FROM audit_events
    WHERE item_id = ${itemId} AND action = 'version.create' AND outcome = 'allowed'
      AND actor_user_id = ${userId} AND detail->>'saveId' = ${saveId}
      AND detail->>'workingCopyId' IN (${id}, ${legacyId("workingCopy", id)})
    LIMIT 1`)) as unknown as { version_id: string }[];
  if (!done) return null;
  const [row] = (await tx.execute(sql`
    SELECT id, org_id, item_id, provider, external_id, state, base_version_id, clean_state_sha256,
           lease_purpose, false AS leased, false AS idle, created_by_user_id, created_at,
           last_saved_at, saves, rekey_requested_at
    FROM pdf_working_copies WHERE id = ${workingCopyId} AND item_id = ${itemId}`)) as unknown as Row[];
  if (!row) return null;
  return {
    version: await requireVersionView(tx, itemId, done.version_id),
    workingCopy: await toView(tx, row),
    alreadySaved: true,
  };
}

/**
 * Only the save-id half of saveWorkingCopy, for a hub that cannot save PDF markup now (the
 * viewer is not configured there): a repeat of a save that recorded is still told its version
 * (`alreadySaved`), instead of a refusal that says nothing about it. Null when that save id
 * recorded nothing for this person and copy. Same access as a save: editor or owner, in person.
 */
export async function findRecordedWorkingCopySave(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  input: { workingCopyId: string; saveId: string },
): Promise<SavedWorkingCopy | null> {
  if (typeof input?.workingCopyId !== "string" || input.workingCopyId === "") {
    throw new InvalidError("working_copy_id is required");
  }
  if (typeof input.saveId !== "string" || !SAVE_ID.test(input.saveId)) {
    throw new InvalidError("save_id must be 8 to 64 letters, digits or dashes");
  }
  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    // Under the item's lock, as in a save: a record of that save in progress is waited for.
    await requireItem(tx, actor, "version.create", itemId, RANK.editor, { lock: true });
    if (actor.agentId || !actor.userId) {
      throw deny(
        actor,
        "version.create",
        new ForbiddenError("PDF markup is saved by people signed in to the web app"),
        "agent_cannot_edit",
        { itemId },
      );
    }
    return recordedSave(tx, actor.userId, itemId, input.workingCopyId, input.saveId);
  });
}

/**
 * Saves the working copy as a new version: blob `original` is the PDF exported from the
 * provider, blob `instant_json` its annotation state, the parent is the copy's base. Requires
 * editor or owner, in person. Runs under a save lease on the copy (a second save is refused,
 * `save_in_progress`), refuses a stale copy unless `overVersionId` names the current version,
 * holds no transaction across the export or the blob upload, and in the transaction that
 * records the version checks everything again and moves the copy's base to it. Audited as
 * `version.create` with `source: "working_copy"`.
 */
export async function saveWorkingCopy(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  input: SaveWorkingCopyInput,
  opts: SaveWorkingCopyOptions,
): Promise<SavedWorkingCopy> {
  const { db } = deps;
  const { store } = opts;
  if (typeof input?.workingCopyId !== "string" || input.workingCopyId === "") {
    throw new InvalidError("working_copy_id is required");
  }
  const saveId = input.saveId ?? null;
  if (saveId !== null && (typeof saveId !== "string" || !SAVE_ID.test(saveId))) {
    throw new InvalidError("save_id must be 8 to 64 letters, digits or dashes");
  }
  const actor = await resolveActor(db, principal);
  const leaseId = randomUUID();
  const saveLeaseMs = opts.saveLeaseMs ?? WORKING_COPY_SAVE_LEASE_MS;
  const deadlineMs = opts.deadlineMs ?? WORKING_COPY_SAVE_DEADLINE_MS;
  const outOfTime = AbortSignal.timeout(deadlineMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, outOfTime]) : outOfTime;
  // Only before the record: once the version is committed, the save has happened and says so.
  const seconds = `${Math.ceil(deadlineMs / 1000)} second${deadlineMs > 1000 ? "s" : ""}`;
  const stopIfAsked = () => {
    if (!signal.aborted) return;
    throw new WorkingCopyConflictError(
      "save_stopped",
      opts.signal?.aborted
        ? "the save was stopped because the request ended before it was recorded; nothing was saved"
        : `the save did not finish within ${seconds} and was stopped; nothing was saved; save again`,
    );
  };

  // Every precondition is checked here and again by `check` in the recording transaction.
  const precondition = async (
    tx: Executor,
    currentVersionId: string | null,
    phase: "claim" | "record",
  ): Promise<Row> => {
    const [w] = (await tx.execute(sql`
      SELECT id, org_id, item_id, provider, external_id, state, base_version_id, clean_state_sha256,
             lease_id, lease_purpose, lease_until IS NOT NULL AND lease_until > now() AS leased,
             false AS idle, created_by_user_id, created_at, last_saved_at, saves, rekey_requested_at,
             end_requested_at
      FROM pdf_working_copies WHERE id = ${input.workingCopyId} AND item_id = ${itemId}
      FOR UPDATE`)) as unknown as (Row & { lease_id: string | null; end_requested_at: unknown })[];
    if (!w || w.end_requested_at !== null || w.state !== "ready" || w.provider !== store.provider) {
      throw new WorkingCopyConflictError(
        "gone",
        "this working copy has ended (it was saved over by a re-key, discarded or lost); open the editor again",
      );
    }
    if (phase === "claim") {
      if (w.leased && w.lease_purpose === "save") {
        throw new WorkingCopyConflictError(
          "save_in_progress",
          `a save of this markup is already running (it records or stops within ${seconds} of starting); check the versions, then try again`,
        );
      }
      if (w.leased)
        throw new WorkingCopyConflictError("busy", "this working copy is being moved; try again shortly");
    } else if (w.lease_id !== leaseId) {
      throw new WorkingCopyConflictError(
        "gone",
        "this working copy changed while it was being saved (it was moved to a new document); open the editor again",
      );
    }
    const overVersionId = input.overVersionId
      ? (normalizeId(input.overVersionId, "version") ?? input.overVersionId)
      : (input.overVersionId ?? null);
    if (currentVersionId !== w.base_version_id && overVersionId !== currentVersionId) {
      const current = currentVersionId
        ? { id: currentVersionId, number: await versionNumber(tx, currentVersionId) }
        : null;
      throw new WorkingCopyConflictError(
        "stale",
        `version ${current?.number ?? "?"} was published after this markup started from version ${await versionNumber(tx, w.base_version_id)}; save over it explicitly, or discard the markup and start again from version ${current?.number ?? "?"}`,
        current,
      );
    }
    return w;
  };

  // Released by this save's own lease id, which no other save or move holds, so it is safe
  // whatever happened before: also when the claim's COMMIT was applied but its answer was lost,
  // and the hub cannot tell whether it holds the lease.
  const releaseLease = () =>
    db.execute(sql`
      UPDATE pdf_working_copies SET lease_id = NULL, lease_until = NULL, lease_purpose = NULL
      WHERE id = ${input.workingCopyId} AND item_id = ${itemId} AND lease_id = ${leaseId}`);
  /** False once this save cannot hold the lease: it recorded (which cleared it) or claimed nothing. */
  let mayHoldLease = true;

  try {
    const claimedOrDone = await runAudited(db, async (tx) => {
      const { item } = await requireItem(tx, actor, "version.create", itemId, RANK.editor, { lock: true });
      if (actor.agentId || !actor.userId) {
        throw deny(
          actor,
          "version.create",
          new ForbiddenError("PDF markup is saved by people signed in to the web app"),
          "agent_cannot_edit",
          { itemId },
        );
      }
      // The same save asked again (its answer was lost): the version it recorded, if it did.
      // Under the item's lock, so it cannot race the record of the save it names.
      if (saveId !== null) {
        const done = await recordedSave(tx, actor.userId, itemId, input.workingCopyId, saveId);
        if (done) return { done };
      }
      const w = await precondition(tx, item.currentVersionId, "claim");
      // A `rekey` lease that ran out with nothing recorded is the only evidence that a dead move
      // may have left an upload DWS counts and the hub does not know. This claim overwrites
      // that lease, so it keeps the evidence on the row in the same statement, as the re-key's own
      // claim does. The precondition refused a live lease, so a `rekey` lease here ran out.
      await tx.execute(sql`
        UPDATE pdf_working_copies
        SET lease_id = ${leaseId}, lease_until = now() + ${msInterval(saveLeaseMs)}, lease_purpose = 'save',
            rekey_upload_unknown = rekey_upload_unknown
              OR (lease_purpose = 'rekey' AND lease_until IS NOT NULL
                  AND rekey_upload_external_id IS NULL AND rekey_successor_external_id IS NULL)
        WHERE id = ${w.id}`);
      return { claimed: w };
    });
    if ("done" in claimedOrDone && claimedOrDone.done) {
      mayHoldLease = false; // answered from the record: this request claimed nothing
      return claimedOrDone.done;
    }
    const claimed = (claimedOrDone as { claimed: Row }).claimed;
    stopIfAsked();
    const exported = await exportConsistently(
      store,
      claimed.external_id as string,
      opts.exportAttempts,
      signal,
    ).catch(async (err) => {
      stopIfAsked();
      // A re-key may have taken the copy (and deleted its document) mid-export: say so.
      const [still] = (await db.execute(sql`
          SELECT 1 FROM pdf_working_copies WHERE id = ${claimed.id} AND lease_id = ${leaseId}`)) as unknown as unknown[];
      // A stop while that was read is the answer, as it is before it.
      stopIfAsked();
      if (!still) {
        throw new WorkingCopyConflictError(
          "gone",
          "this working copy was moved to a new document while it was being saved; open the editor again",
        );
      }
      throw err;
    });
    const stateSha = instantStateSha256(exported.json);
    let savedView: WorkingCopyView | null = null;
    // Set once the last check before COMMIT has passed: from then on a failure may come after
    // Postgres committed (a lost acknowledgement), so it is not reported as a stopped save.
    let committing = false;
    const version = await addVersionWith(
      deps,
      actor,
      itemId,
      {
        bytes: exported.pdf,
        mediaType: ITEM_MEDIA_TYPE.pdf,
        message: input.message ?? "Saved from PDF markup",
        parentVersionId: claimed.base_version_id,
        extraBlobs: [{ role: "instant_json", bytes: exported.json, mediaType: "application/json" }],
        ...(opts.actorVerification ? { actorVerification: opts.actorVerification } : {}),
      },
      {
        check: async (tx, item) => {
          stopIfAsked();
          const w = await precondition(tx, item.currentVersionId, "record");
          // Saving over a newer version: the version and the audit row say which one, and
          // that its changes are not in this one. Decided here, under the item's lock.
          if (item.currentVersionId === null || item.currentVersionId === w.base_version_id) return;
          const overNumber = await versionNumber(tx, item.currentVersionId);
          return {
            message: savedOverMessage(input.message, overNumber),
            auditDetail: { savedOverVersionId: item.currentVersionId, savedOverVersionNumber: overNumber },
          };
        },
        commit: async (tx, v) => {
          const rows = (await tx.execute(sql`
            UPDATE pdf_working_copies
            SET base_version_id = ${v.id}, clean_state_sha256 = ${stateSha}, last_saved_at = now(),
                saves = saves + 1, lease_id = NULL, lease_until = NULL, lease_purpose = NULL
            WHERE id = ${claimed.id} AND lease_id = ${leaseId} AND end_requested_at IS NULL
            RETURNING id, org_id, item_id, provider, external_id, state, base_version_id, clean_state_sha256,
                      lease_purpose, false AS leased, false AS idle, created_by_user_id, created_at,
                      last_saved_at, saves, rekey_requested_at`)) as unknown as Row[];
          if (!rows[0]) {
            throw new WorkingCopyConflictError(
              "gone",
              "this working copy changed while it was being saved; open the editor again",
            );
          }
          // The answer is read here, in the recording transaction: once it commits, nothing
          // else can fail and turn a recorded save into an error.
          savedView = await toView(tx, rows[0]);
        },
        auditDetail: {
          source: "working_copy",
          workingCopyId: claimed.id,
          ...(saveId !== null ? { saveId } : {}),
        },
        // Before each blob upload, and as the very last step before COMMIT (after the writes).
        stop: () => {
          stopIfAsked();
          if (savedView !== null) committing = true;
        },
        // Not recorded: the lease goes back before the uploaded bytes are cleaned up, and at
        // once when the save stops during a blob upload, without waiting for the store.
        abandoned: async () => {
          await releaseLease();
        },
        signal,
      },
    ).catch((err) => {
      // A storage or network error after the caller went away or the time ran out, before the
      // last check passed: the save stopped and recorded nothing, and says so. After it, the
      // outcome is not known here: the error goes out as it is, and the browser asks again with
      // its save id, which finds the version if it was committed.
      if (signal.aborted && !committing && !(err instanceof CoreError)) stopIfAsked();
      throw err;
    });
    mayHoldLease = false;
    try {
      (opts.log ?? console.log)(
        `hub: pdf working copy saved: item=${itemId} working copy ${claimed.id} as version ${version.number}`,
      );
    } catch {
      // the save is recorded; a log that fails does not change that
    }
    return { version, workingCopy: savedView as unknown as WorkingCopyView, alreadySaved: false };
  } finally {
    // A save that did not record gives its lease back, from the claim on; a recorded one already
    // cleared it, and has nothing left to do that could fail.
    if (mayHoldLease) await releaseLease().catch(() => {});
  }
}

/**
 * Export, Instant JSON, export again: when the two exports are identical, nobody changed the
 * copy in between, so the Instant JSON describes exactly these bytes (C68; exports of an
 * unchanged document were identical on live DWS). A 404 is reported as unavailable: only a
 * listing concludes that a copy is gone.
 */
async function exportConsistently(
  store: WorkingCopyStore,
  externalId: string,
  attempts = WORKING_COPY_EXPORT_ATTEMPTS,
  signal?: AbortSignal,
): Promise<{ pdf: Uint8Array; json: Uint8Array }> {
  const asUnavailable = (err: unknown) =>
    err instanceof ViewerProviderError && err.kind === "missing"
      ? new ViewerProviderError(err.provider, err.operation, "unavailable", err.status, err.message)
      : err;
  const opts = signal ? { signal } : {};
  for (let i = 0; i < Math.max(1, attempts); i++) {
    // The caller (saveWorkingCopy) turns an abort into its own answer.
    if (signal?.aborted) throw signal.reason;
    try {
      const first = await store.exportPdf(externalId, opts);
      const json = await store.instantJson(externalId, opts);
      try {
        // An HTTP 200 that is not an Instant JSON document is not a state to save (it would
        // compare as an empty one): the provider is treated as unavailable, and nothing is saved.
        parseAnnotationState(json, true);
      } catch {
        throw new ViewerProviderError(
          store.provider,
          "instant_json",
          "unavailable",
          200,
          "the answer is not Instant JSON",
        );
      }
      const second = await store.exportPdf(externalId, opts);
      if (Buffer.compare(Buffer.from(first), Buffer.from(second)) === 0) return { pdf: first, json };
    } catch (err) {
      throw asUnavailable(err);
    }
  }
  throw new WorkingCopyConflictError(
    "unstable",
    "the markup kept changing while it was being saved; save again when nobody is drawing",
  );
}

export interface WorkingCopyStatus {
  /** The item's live, ready working copy, or null when there is none. */
  workingCopy: WorkingCopyView | null;
  /** Who started it, and when someone last got an edit session on it. */
  startedBy: { name: string; email: string } | null;
  lastOpenedAt: Date | null;
  /**
   * When the request named a copy: whether it is still the live one, and if not why it ended;
   * with a save id too, whether this person's save of that copy with that id recorded, and as
   * which version (the save's own record, read before anything about the copy is: it answers
   * for an ended copy as well).
   */
  asked: {
    id: string;
    live: boolean;
    endReason: string | null;
    save?: { saveId: string; recorded: { id: string; number: number } | null };
  } | null;
}

/**
 * The item's working copy as the hub records it, for an open editor's poll and the item page:
 * no call to the provider. Editor or owner, people only, as for an edit session; refusals
 * are audited as `working_copy.status`, allowed reads are not (an editor asks every 20 s, and
 * the answer shows nothing an edit session does not).
 */
export async function getWorkingCopyStatus(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  opts: { provider: string; workingCopyId?: string | null; saveId?: string | null },
): Promise<WorkingCopyStatus> {
  const askedSave = opts.saveId ?? null;
  if (askedSave !== null && (!SAVE_ID.test(askedSave) || !opts.workingCopyId)) {
    throw new InvalidError("save_id must be 8 to 64 letters, digits or dashes, with working_copy_id");
  }
  const actor = await resolveActor(deps.db, principal);
  // One snapshot for the access check and everything read after it: the answer never pairs an
  // old role with a newer copy, or a copy's base with a current version from another moment.
  return runAudited(
    deps.db,
    async (tx) => {
      await requireItem(tx, actor, "working_copy.status", itemId, RANK.editor, { lock: false });
      if (actor.agentId || !actor.userId) {
        throw deny(
          actor,
          "working_copy.status",
          new ForbiddenError("PDF markup is for people signed in to the web app"),
          "agent_cannot_edit",
          { itemId },
        );
      }
      const [live] = (await tx.execute(sql`
      SELECT w.id, w.org_id, w.item_id, w.provider, w.external_id, w.state, w.base_version_id,
             w.clean_state_sha256, w.lease_purpose, false AS leased, false AS idle, w.created_by_user_id,
             w.created_at, w.last_saved_at, w.saves, w.rekey_requested_at, w.last_session_at,
             u.display_name AS creator_name, u.email AS creator_email
      FROM pdf_working_copies w LEFT JOIN users u ON u.id = w.created_by_user_id
      WHERE w.item_id = ${itemId} AND w.provider = ${opts.provider}
        AND w.end_requested_at IS NULL AND w.state = 'ready'
      LIMIT 1`)) as unknown as (Row & {
        last_session_at: unknown;
        creator_name: string | null;
        creator_email: string | null;
      })[];
      let asked: WorkingCopyStatus["asked"] = null;
      const wanted = opts.workingCopyId ?? null;
      if (wanted !== null) {
        if (live && live.id === wanted) asked = { id: wanted, live: true, endReason: null };
        else {
          const [row] = (await tx.execute(sql`
          SELECT end_reason FROM pdf_working_copies WHERE id = ${wanted} AND item_id = ${itemId}`)) as unknown as {
            end_reason: string | null;
          }[];
          asked = { id: wanted, live: false, endReason: row?.end_reason ?? null };
        }
        if (askedSave !== null && actor.userId) {
          const done = await recordedSave(tx, actor.userId, itemId, wanted, askedSave);
          asked.save = {
            saveId: askedSave,
            recorded: done ? { id: done.version.id, number: done.version.number } : null,
          };
        }
      }
      return {
        workingCopy: live ? await toView(tx, live) : null,
        startedBy:
          live?.creator_email != null ? { name: live.creator_name ?? "", email: live.creator_email } : null,
        lastOpenedAt: live ? asDate(live.last_session_at as string | Date | null) : null,
        asked,
      };
    },
    { isolationLevel: "repeatable read" },
  );
}

/**
 * Ends the item's working copy at a person's request (C66; who may: question 4, built as any
 * editor or owner). Its unsaved markup is lost; the browser confirms first. Refused while a save
 * or a re-key holds it. Audited as `working_copy.discard`. The provider's document is deleted
 * after commit.
 */
export async function discardWorkingCopy(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  workingCopyId: string,
  opts: { store: WorkingCopyStore; actorVerification?: ShareActorVerification },
): Promise<{ discarded: true; workingCopyId: string }> {
  const actor = await resolveActor(deps.db, principal);
  const id = await runAudited(deps.db, async (tx) => {
    await verifyActorCredentialTx(tx, actor, "working_copy.discard", [], opts.actorVerification, {
      itemId,
    });
    await requireItem(tx, actor, "working_copy.discard", itemId, RANK.editor, { lock: true });
    if (actor.agentId || !actor.userId) {
      throw deny(
        actor,
        "working_copy.discard",
        new ForbiddenError("PDF markup is discarded by people signed in to the web app"),
        "agent_cannot_edit",
        { itemId },
      );
    }
    const [w] = (await tx.execute(sql`
      SELECT id, base_version_id, saves, lease_purpose, lease_until IS NOT NULL AND lease_until > now() AS leased
      FROM pdf_working_copies
      WHERE id = ${workingCopyId} AND item_id = ${itemId} AND end_requested_at IS NULL
      FOR UPDATE`)) as unknown as {
      id: string;
      base_version_id: string;
      saves: number;
      lease_purpose: string;
      leased: boolean;
    }[];
    if (!w) throw new WorkingCopyConflictError("gone", "this working copy has already ended");
    if (w.leased && w.lease_purpose === "save") {
      throw new WorkingCopyConflictError(
        "save_in_progress",
        "someone is saving this markup right now; try again in a moment",
      );
    }
    if (w.leased)
      throw new WorkingCopyConflictError("busy", "this working copy is being moved; try again shortly");
    await tx.execute(sql`
      UPDATE pdf_working_copies SET end_requested_at = now(), end_reason = 'discarded'
      WHERE id = ${w.id}`);
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "working_copy.discard",
      outcome: "allowed",
      itemId,
      versionId: w.base_version_id,
      detail: { workingCopyId: w.id, saves: w.saves },
    });
    return w.id;
  });
  await purgeEndedWorkingCopies(deps, opts.store, { ids: [id] }).catch(() => {});
  return { discarded: true, workingCopyId: id };
}

/**
 * Ends every live working copy of the item, inside the caller's transaction and under the
 * item's row lock (deleteItem: `item_deleted`). A save in flight then fails its own final check.
 * The caller deletes the returned rows' documents after commit (purgeEndedWorkingCopies).
 */
export async function requestItemWorkingCopyEnds(
  tx: Executor,
  itemId: string,
  reason: "item_deleted",
): Promise<string[]> {
  const rows = (await tx.execute(sql`
    UPDATE pdf_working_copies SET end_requested_at = now(), end_reason = ${reason}
    WHERE item_id = ${itemId} AND end_requested_at IS NULL
    RETURNING id`)) as unknown as { id: string }[];
  return rows.map((r) => r.id);
}

/**
 * Asks for the item's ready working copy to be re-keyed, inside a sharing change's
 * transaction and under the item's row lock. The time of the first request still unanswered
 * stands (O2): a later sharing change asks again without restarting a kept move's deadline
 * (WORKING_COPY_REKEY_KEEP_MAX_MS). A cutover answers every request (the new row has none). The caller re-keys after commit
 * (rekeyWorkingCopiesAfterCommit); the next open and sweepWorkingCopyRekeys retry what is left.
 */
export async function requestWorkingCopyRekey(tx: Executor, itemId: string): Promise<string[]> {
  const rows = (await tx.execute(sql`
    UPDATE pdf_working_copies SET rekey_requested_at = COALESCE(rekey_requested_at, now())
    WHERE item_id = ${itemId} AND end_requested_at IS NULL AND state = 'ready'
    RETURNING id`)) as unknown as { id: string }[];
  return rows.map((r) => r.id);
}

/**
 * A re-key tries this many times to move a working copy that is not changing (review finding 2 on
 * #25); each try is one export and one upload. Then removing access comes first: the move goes
 * ahead and the loss of recent markup is recorded.
 */
export const WORKING_COPY_REKEY_ATTEMPTS = 3;

/**
 * At the provider's cap, a re-key waits at most this long for deletes other workers have in
 * flight to free the place its upload needs (review round 2): a refused upload loses the markup.
 */
export const WORKING_COPY_REKEY_ROOM_WAIT_MS = 10_000;

/**
 * How long a move refused for room may be kept while documents the hub knows of are still to be
 * deleted, counted from the first sharing change still unanswered (O2). After it, the next refusal
 * ends the copy for access, so a delete that keeps failing somewhere else does not let a removed
 * person's token work for the rest of its hour.
 */
export const WORKING_COPY_REKEY_KEEP_MAX_MS = 5 * 60 * 1000;

export interface RekeyOptions {
  store: WorkingCopyStore;
  maxDocuments: number;
  sessionTtlMs: number;
  /** Only these rows. Default: every live row with a re-key requested. */
  ids?: readonly string[];
  leaseMs?: number;
  /** Default WORKING_COPY_REKEY_ATTEMPTS. */
  attempts?: number;
  /** Default WORKING_COPY_REKEY_ROOM_WAIT_MS. */
  roomWaitMs?: number;
  /** Default WORKING_COPY_REKEY_KEEP_MAX_MS. */
  keepMaxMs?: number;
  signal?: AbortSignal;
  log?: (line: string) => void;
  error?: (line: string) => void;
}

export interface RekeyResult {
  /** Moved to a new document; the old one was queued for deletion. */
  rekeyed: number;
  /** The move failed: the old document was queued for deletion anyway, and the markup is lost. */
  lost: number;
  /** Left alone: another re-key holds the row. */
  skipped: number;
  /**
   * Kept, its re-key still requested: the old document read as missing, but the evidence C88
   * requires (two complete listings without it and a direct read answering missing) did not
   * agree, so it may still be stored. The next open or sweep tries again.
   */
  kept: number;
}

/**
 * Moves each working copy with a re-key requested to a new document, so that every session
 * token on the old one stops working: export it, upload the export, then in one
 * transaction end the old row (`rekeyed`) and insert the new one, and delete the old document.
 * Takes the row from a save in flight (that save then fails its final check and is refused).
 * If the export or the upload fails, the old row ends `access_revoked` and its document is
 * deleted anyway: the removed person losing access comes first.
 */
export async function rekeyWorkingCopies(deps: CoreDeps, opts: RekeyOptions): Promise<RekeyResult> {
  const { db } = deps;
  const { store } = opts;
  const log = opts.log ?? console.log;
  const result: RekeyResult = { rekeyed: 0, lost: 0, skipped: 0, kept: 0 };
  if (opts.ids && opts.ids.length === 0) return result;
  const idFilter = opts.ids
    ? sql`AND id IN (${sql.join(
        opts.ids.map((i) => sql`${i}`),
        sql`, `,
      )})`
    : sql``;
  const rows = (await db.execute(sql`
    SELECT id FROM pdf_working_copies
    WHERE provider = ${store.provider} AND rekey_requested_at IS NOT NULL AND end_requested_at IS NULL
      AND state = 'ready' ${idFilter}
    ORDER BY rekey_requested_at, id`)) as unknown as { id: string }[];
  const leaseMs = opts.leaseMs ?? WORKING_COPY_LEASE_MS;
  for (const { id } of rows) {
    if (opts.signal?.aborted) break;
    const leaseId = randomUUID();
    // One move at a time per provider, across processes (wave-1 review, position 6): each move
    // needs one spare document at the provider until its old document is gone, so two at once
    // can compete for the last spare place and the loser would lose its markup. The claim runs
    // under a provider-wide advisory lock (its own key, taken before any row: no other lock is
    // held) and succeeds only while no other row of the provider is being moved (a live re-key
    // lease) or has its old document being deleted after a move (a live delete lease on a
    // `rekeyed` row). Otherwise this row is skipped, still requested, for the next try.
    const claimed = await db.transaction(async (tx) => {
      // Total lock order: moveLock -> lockCap -> pdf_working_copies. Taking lockCap here
      // serializes re-key claims cleanly against uploadInto and createInto pre-send admission
      // without deadlocking.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`pdf_working_copies_move:${store.provider}`}, 0))`,
      );
      await lockCap(tx, store.provider);
      // The row first, then the lease written on the clock: an UPDATE computes its new row before
      // it waits for a row another transaction holds, so a clock read in it would date from before
      // the wait. Same order as before (the advisory locks, then the row).
      // What the previous re-key on this row left: a lease still marked `rekey` that ran out
      // (a released lease has no purpose) means that move's process died; its replacement, if it
      // was recorded, is here.
      const [prior] = (await tx.execute(sql`
        SELECT lease_purpose = 'rekey' AND lease_until IS NOT NULL AS died,
               rekey_upload_external_id AS recorded,
               rekey_successor_external_id AS successor
        FROM pdf_working_copies WHERE id = ${id} FOR UPDATE`)) as unknown as {
        died: boolean | null;
        recorded: string | null;
        successor: string | null;
      }[];
      // A move that died with nothing recorded may have left an upload the hub does not know of:
      // remembered on the row (not only in the lease, which the next release clears) until the
      // copy is moved or ended, so every later claim within the deadline knows it (round 1).
      const diedUnrecordedNow = prior?.died === true && !prior?.recorded && !prior?.successor;
      const claimedRows = (await tx.execute(sql`
      UPDATE pdf_working_copies
      SET lease_id = ${leaseId}, lease_until = clock_timestamp() + ${msInterval(leaseMs)},
          lease_purpose = 'rekey', rekey_upload_unknown = rekey_upload_unknown OR ${diedUnrecordedNow}
      WHERE id = ${id} AND end_requested_at IS NULL AND state = 'ready' AND rekey_requested_at IS NOT NULL
        AND (lease_purpose IS DISTINCT FROM 'rekey' OR lease_until IS NULL OR lease_until <= clock_timestamp())
        AND NOT EXISTS (
          SELECT 1 FROM pdf_working_copies o
          WHERE o.provider = ${store.provider} AND o.id <> ${id} AND o.lease_until > clock_timestamp()
            AND (o.lease_purpose = 'rekey' OR (o.lease_purpose = 'delete' AND o.end_reason = 'rekeyed')))
        -- Nor while a move just made has its old document still to delete: between its cutover
        -- and the delete's claim no lease is live, but both documents are stored (bounded, so a
        -- delete that keeps failing does not stop every move).
        AND NOT EXISTS (
          SELECT 1 FROM pdf_working_copies o
          WHERE o.provider = ${store.provider} AND o.id <> ${id} AND o.end_reason = 'rekeyed'
            AND o.ended_at IS NULL AND o.end_requested_at > statement_timestamp() - interval '2 minutes')
        AND EXISTS (SELECT 1 FROM items i WHERE i.id = pdf_working_copies.item_id AND i.deleted_at IS NULL)
      RETURNING id, org_id, item_id, provider, external_id, state, base_version_id, clean_state_sha256,
                lease_purpose, true AS leased, false AS idle, created_by_user_id, created_at,
                last_saved_at, saves, rekey_requested_at, rekey_requested_at::text AS requested,
                last_session_at, rekey_upload_unknown AS upload_unknown`)) as unknown as (Row & {
        requested: string;
        last_session_at: unknown;
        upload_unknown: boolean;
      })[];
      return { w: claimedRows[0], prior };
    });
    const w = claimed.w;
    if (!w) {
      result.skipped++;
      continue;
    }
    let newExternal: string | null = null;
    let newClean: string | null = null;
    // The replacement's Instant JSON when the move is verified and clean: the base version's
    // compare baseline at cutover.
    let newCleanJson: Uint8Array | null = null;
    // The old document's state was the same just before its export and just before the row is
    // ended, so the new document has every mark (review finding 2 on #25). False: it kept changing
    // for every attempt, and access removal went ahead anyway.
    let settled = false;
    let attempts = 0;
    const maxAttempts = Math.max(1, opts.attempts ?? WORKING_COPY_REKEY_ATTEMPTS);
    const old = w.external_id as string;
    // A move may take longer than one lease (each provider call may take up to a minute): renew
    // it while the move runs, so the sweep or an open does not take the row from a healthy move.
    const lease = keepLease(db, w.id, leaseId, leaseMs);
    // The claim measured its lease on the clock when it wrote it (clock_timestamp: its transaction
    // may have waited for the row or the advisory lock), and the lease is confirmed and renewed
    // here, before the first provider call: a claim never starts work on a lease that ran out.
    const release = () =>
      db.execute(sql`
        UPDATE pdf_working_copies SET lease_id = NULL, lease_until = NULL, lease_purpose = NULL
        WHERE id = ${w.id} AND lease_id = ${leaseId}`);
    // The end and its audit row commit together or not at all (endLost). If the database refuses
    // them, nothing ended: the lease is given back for the next try, as when a move's record is
    // refused, so the provider's turn is not held until it runs out. If they committed and only
    // the answer was lost, the old document goes now, its tokens with it; the purge takes only a
    // row with its end requested, so a rolled-back end is left alone (round 2).
    const end = (reason: string, extra: Record<string, unknown>) =>
      endLost(db, w, leaseId, reason, extra).catch(async (err: unknown) => {
        await release().catch(() => {});
        await purgeEndedWorkingCopies(deps, store, { ids: [w.id] }).catch(() => {});
        throw err;
      });
    // The previous move on this row died without a recorded replacement (between the provider's
    // answer and the record): its upload may fill the provider's last place, unknown to the hub,
    // so a refusal for room keeps the copy (within the deadline) rather than ending it.
    const diedUnrecorded = w.upload_unknown === true;
    // The hub's own bookkeeping before the first provider call: a database error keeps the copy,
    // its re-key still requested; it is no reason to end it (round 1).
    const bookkeeping = async <T>(what: string, f: () => Promise<T>): Promise<T> => {
      try {
        return await f();
      } catch (err) {
        if (err instanceof LeaseLostError || err instanceof RekeyKept) throw err;
        throw new RekeyKept(`${what} failed on the database (${err instanceof Error ? err.name : "error"})`);
      }
    };
    try {
      if (!(await bookkeeping("renewing the lease", () => lease.renewNow())))
        throw new LeaseLostError("the re-key's lease ran out before the move began");
      // A dead move's recorded replacement and/or successor go first, before room is counted or
      // anything is uploaded: deleted at the provider (a failed delete is queued for the sweep,
      // as an orphan), then the record cleared.
      const priorUploads = [claimed.prior?.recorded, claimed.prior?.successor].filter(
        (u, i, arr): u is string => Boolean(u) && arr.indexOf(u) === i,
      );
      for (const priorUpload of priorUploads) {
        let deleted = false;
        try {
          await store.delete(priorUpload);
          deleted = true;
        } catch {
          // Queued for the sweep and the record cleared together, or neither (round 2): a failed
          // handoff keeps the record, so the next claim tries again.
        }
        await bookkeeping("handing the dead move's replacement over", async () => {
          if (deleted) await forgetUpload(db, w.id, priorUpload);
          else await giveUpUpload(db, w, priorUpload, newId("workingCopy"));
        });
        log(
          deleted
            ? `hub: pdf working copy re-key: item=${w.item_id} working copy ${w.id} deleted the replacement a dead move left (${priorUpload})`
            : `hub: pdf working copy re-key: item=${w.item_id} working copy ${w.id} handed off the replacement a dead move left (${priorUpload}) as an orphan for the sweep`,
        );
      }
      let lastState: string | null = null;
      // A replacement already uploaded is an export of the copy: once one exists, no later read
      // failure throws it away (wave-1 review, round 1). The move keeps it, not settled.
      const adopt = (why: string) =>
        log(
          `hub: pdf working copy re-key: item=${w.item_id} working copy ${w.id} keeps attempt ${attempts}'s upload, not settled: ${why}`,
        );
      while (attempts < maxAttempts) {
        lease.check();
        attempts++;
        // The state before the export. A copy read as missing that the listing still has (C88's
        // evidence disagrees) is moved unverified, once, rather than left with the removed
        // person's token working (wave-1 review, round 1).
        let before: string | null;
        try {
          before = instantStateSha256(await readInstantJsonStrict(store, old));
        } catch (err) {
          if (newExternal) {
            adopt(
              `reading the copy again failed (${err instanceof ViewerProviderError ? err.kind : "error"})`,
            );
            break;
          }
          if (!(err instanceof ViewerProviderError && err.kind === "missing")) throw err;
          const evidence = await recheckWorkingCopy(store, old).catch(() => "the evidence check failed");
          if (evidence === "missing") throw new MissingConfirmed();
          // Found stored (a listing has it, or a direct read succeeded): moved, unverified. Not
          // known either way: kept for the next try.
          if (
            evidence !== "present" &&
            evidence !== FOUND_BY_SECOND_LISTING &&
            evidence !== FOUND_BY_DIRECT_READ
          ) {
            throw new RekeyKept(evidence, { readAsMissing: true });
          }
          before = null;
        }
        let pdf: Uint8Array;
        try {
          pdf = await store.exportPdf(old);
        } catch (err) {
          if (newExternal) {
            adopt(
              `exporting the copy again failed (${err instanceof ViewerProviderError ? err.kind : "error"})`,
            );
            break;
          }
          // The copy was found stored but its state could not be read: an export failing too is
          // no reason to delete it (wave-1 review, round 2). Kept for the next try.
          if (before === null) {
            throw new RekeyKept(
              `its export failed (${err instanceof ViewerProviderError ? err.kind : "error"})`,
              { readAsMissing: true },
            );
          }
          throw err;
        }
        // Ended copies whose delete is pending still fill the provider's cap: when the upload
        // needs a place, free theirs first (old documents ended for access before the rest), as a
        // create does, within the room wait. Not otherwise: other deletes are the sweep's.
        const roomWaitMs = opts.roomWaitMs ?? WORKING_COPY_REKEY_ROOM_WAIT_MS;
        // Kept for room only within the deadline, counted from the first unanswered request, on the
        // database's clock when the refusal arrives (round 1). A database error keeps the copy.
        const keepMaxMs = opts.keepMaxMs ?? WORKING_COPY_REKEY_KEEP_MAX_MS;
        const mayKeep = async () => {
          try {
            const [r] = (await db.execute(sql`
              SELECT extract(epoch FROM clock_timestamp() - rekey_requested_at) * 1000 <= ${keepMaxMs} AS ok
              FROM pdf_working_copies WHERE id = ${w.id}`)) as unknown as { ok: boolean | null }[];
            return r?.ok !== false;
          } catch {
            return true;
          }
        };
        if (newExternal) {
          // Tried again (the copy changed during the last attempt): the earlier upload is an export
          // of the copy and stays until its successor is stored and recorded. The successor is
          // uploaded only if the hub then holds at most one document over its cap (C122: the
          // earlier upload is already that one); not otherwise, and whenever the upload or a step
          // before it fails, the earlier upload is adopted, not settled. The optional second
          // attempt may cost the newest marks, never the copy.
          const first = newExternal;
          let successor: string | null = null;
          let why = "";
          try {
            // The live re-key lease counts the earlier upload; the successor would be one more.
            // Checked in a short transaction under lockCap (released before store.upload).
            const over = await db.transaction(async (tx) => {
              await lockCap(tx, store.provider);
              return documentsOverCap(tx, store.provider, opts.maxDocuments, 1);
            });
            if (over <= 1) successor = await store.upload(pdf, "application/pdf");
            else why = `no room for attempt ${attempts}'s upload beside attempt ${attempts - 1}'s`;
          } catch (err) {
            why = `attempt ${attempts}'s upload failed (${err instanceof ViewerProviderError ? err.kind : "error"})`;
          }
          // First durably record the successor on the row in its own commit BEFORE swapping it
          // into rekey_upload_external_id (0021): even if the swap COMMIT's outcome is
          // unknown and the database stays out through cleanup, the successor remains durably
          // recorded on the row. Then swap rekey_upload_external_id = successor, clear
          // rekey_successor_external_id, and queue the earlier upload in one transaction.
          const orphan = newId("workingCopy");
          if (successor) {
            const s2 = successor;
            const handleUnknownSuccessorCommit = async (durablyRecorded: boolean): Promise<never> => {
              await db
                .execute(sql`UPDATE pdf_working_copies SET rekey_upload_unknown = true WHERE id = ${w.id}`)
                .catch(() => {});
              const orphanIds: string[] = [];
              if (durablyRecorded) {
                // If replaceUpload committed before its answer was lost, it queued `first` under `orphan`.
                orphanIds.push(orphan);
              }
              const successorOrphanId = newId("workingCopy");
              try {
                if (await giveUpUpload(db, w, s2, successorOrphanId)) {
                  orphanIds.push(successorOrphanId);
                }
              } catch (err: unknown) {
                const durabilityNote = durablyRecorded
                  ? "it remains recorded on the row for cleanup"
                  : "its commit outcome is unknown, so it may or may not be recorded on the row for cleanup";
                (opts.error ?? console.error)(
                  `hub: pdf working copy re-key: provider=${store.provider} item=${w.item_id} working copy ${w.id}: attempt ${attempts}'s upload ${s2} could not be queued for deletion (${err instanceof Error ? err.name : "error"}); ${durabilityNote}`,
                );
              }
              newExternal = null;
              throw new RekeyKept(`recording attempt ${attempts}'s upload could not be confirmed`, {
                orphanIds,
              });
            };
            const recordedSuccessor = await recordSuccessorUpload(db, w, leaseId, first, s2);
            if (recordedSuccessor !== "recorded") {
              successor = null;
              if (recordedSuccessor === "unknown") {
                await handleUnknownSuccessorCommit(false);
              }
              if (recordedSuccessor === "claimed_by_reconciliation") {
                why = `reconciliation already claimed or deleted attempt ${attempts}'s upload`;
              } else {
                // Definitely rolled back (rekey_successor_external_id was never committed): delete
                // at the provider now (falling back to recordOrphan if delete fails).
                await store.delete(s2).catch(() => recordOrphan(db, w, s2).catch(() => {}));
                if (recordedSuccessor === "lease_lost") {
                  throw new LeaseLostError("the re-key's lease was taken over");
                }
                why = `recording attempt ${attempts}'s upload failed`;
              }
            } else {
              const outcome = await replaceUpload(db, w, leaseId, first, s2, orphan);
              if (outcome !== "replaced") {
                successor = null;
                if (outcome === "unknown") {
                  // The swap COMMIT's outcome is unknown: either the swap applied (row has
                  // rekey_upload_external_id = s2, first queued) or it rolled back (row still has
                  // rekey_upload_external_id = first and rekey_successor_external_id = s2).
                  // giveUpUpload locks the item and row, queues s2 once, and clears s2 from
                  // whichever column holds it; if the DB stays out, s2 remains durably recorded on
                  // the row for cap accounting, reconciliation, next-claim cleanup, and purge.
                  await handleUnknownSuccessorCommit(true);
                }
                if (outcome === "claimed_by_reconciliation") {
                  // replaceUpload already cleared rekey_successor_external_id; reconciliation owns s2.
                  why = `reconciliation already claimed or deleted attempt ${attempts}'s upload`;
                } else {
                  // Swap rolled back before bodyDone: s2 is still recorded in
                  // rekey_successor_external_id. Delete at the provider and clear the column, or
                  // hand off via giveUpUpload if delete fails.
                  let deleted = false;
                  try {
                    await store.delete(s2);
                    deleted = true;
                  } catch {
                    // handed off below
                  }
                  if (deleted) {
                    await forgetUpload(db, w.id, s2).catch(() => {});
                  } else {
                    await giveUpUpload(db, w, s2, newId("workingCopy")).catch(() => {});
                  }
                  if (outcome === "lease_lost") throw new LeaseLostError("the re-key's lease was taken over");
                  why = `recording attempt ${attempts}'s upload failed`;
                }
              }
            }
          }
          if (!successor) {
            adopt(why);
            break;
          }
          newExternal = successor;
          // The earlier upload goes now; a delete that fails stays queued for the sweep, as orphans do.
          await purgeEndedWorkingCopies(deps, store, { ids: [orphan] }).catch(() => {});
        } else {
          // The hub's own bookkeeping: a database error here is no reason to delete the copy
          // (wave-1 review): it is kept, its re-key still requested.
          try {
            // This move's own upload is counted by its live re-key lease (documentsOverCap).
            if ((await documentsOverCap(db, store.provider, opts.maxDocuments, 0)) > 0) {
              await freePendingPlaces(deps, store, roomWaitMs, opts.signal);
            }
            await waitForDeletesInFlight(deps, store, opts.maxDocuments, roomWaitMs, opts.signal);
            // The old document stays stored (and counted) until the move is recorded: the upload is
            // one more document than the rows count. makeRoom evicts what it may to keep under the
            // cap, but the hub's own count never fails a move (wave-1 review, the blocker): a move
            // replaces one document with another, so the hub may hold one document over its cap for
            // the length of the move, and only a refusal by the provider itself loses the markup.
            await makeRoom(deps, {
              store,
              maxDocuments: opts.maxDocuments,
              protectOpenedWithinMs: opts.sessionTtlMs,
              ignoreRekeyHold: true,
              log,
            }).catch((err: unknown) => {
              // makeRoom's own refusals carry no HTTP status; anything else is not about room.
              if (!(err instanceof ViewerProviderError && err.kind === "quota" && err.status === null))
                throw err;
              log(
                `hub: pdf working copy re-key: item=${w.item_id} working copy ${w.id} uploads over the hub's cap (${opts.maxDocuments}) for the length of the move: ${err.message}`,
              );
            });
          } catch (err) {
            if (err instanceof ViewerProviderError) throw err;
            throw new RekeyKept(
              `the hub's capacity check failed (${err instanceof Error ? err.name : "error"})`,
            );
          }
          const uploaded = await uploadForMove(
            deps,
            store,
            pdf,
            roomWaitMs,
            opts.signal,
            log,
            mayKeep,
            diedUnrecorded,
          );
          // Recorded at once, in its own commit, where the next claim, the cap count and
          // reconciliation see it, should this process die before the cutover. If
          // reconciliation already claimed or deleted it (R49's other order), refuse without
          // setting newExternal or calling giveUpUpload and keep the copy on its original document.
          let recordOutcome: "recorded" | "claimed_by_reconciliation";
          try {
            recordOutcome = await recordUpload(db, w, leaseId, uploaded);
          } catch (err) {
            newExternal = uploaded;
            throw err;
          }
          if (recordOutcome === "claimed_by_reconciliation") {
            throw new RekeyKept("reconciliation already claimed or deleted the replacement upload");
          }
          newExternal = uploaded;
        }
        lease.check();
        // Read again just before the row is ended: a mark drawn since the export is not in `pdf`.
        try {
          lastState = instantStateSha256(await readInstantJsonStrict(store, old));
        } catch (err) {
          adopt(
            `the read after the upload failed (${err instanceof ViewerProviderError ? err.kind : "error"})`,
          );
          break;
        }
        if (before === null) {
          adopt("the copy's state could not be read before the export");
          break;
        }
        if (lastState === before) {
          settled = true;
          break;
        }
        log(
          `hub: pdf working copy re-key: item=${w.item_id} working copy ${w.id} changed during the move (attempt ${attempts} of ${maxAttempts})`,
        );
      }
      // Clean (nothing unsaved) only if the old document was clean when it was last read and the
      // move settled; otherwise no clean state, so the new copy is never ended or replaced as clean.
      if (settled && lastState !== null && lastState === w.clean_state_sha256) {
        try {
          const json = await readInstantJsonStrict(store, newExternal as string);
          newClean = instantStateSha256(json);
          newCleanJson = json;
        } catch {
          newClean = null;
          newCleanJson = null;
        }
      } else newClean = null;
    } catch (err) {
      await lease.stop();
      const kind = err instanceof ViewerProviderError ? err.kind : "error";
      if (
        err instanceof RekeyKept ||
        err instanceof MissingConfirmed ||
        (err instanceof ViewerProviderError && err.kind === "missing")
      ) {
        // One answer that the document is missing is not enough to end the copy and lose its
        // markup: only agreeing evidence is. A copy whose document is really gone has no
        // token that works, so nothing is lost by waiting for it.
        const evidence =
          err instanceof RekeyKept
            ? err.why
            : err instanceof MissingConfirmed
              ? "missing"
              : await recheckWorkingCopy(store, old).catch(() => "the evidence check failed");
        const readAsMissing =
          err instanceof RekeyKept
            ? err.readAsMissing
            : err instanceof ViewerProviderError && err.kind === "missing";
        const orphan = newId("workingCopy");
        if (newExternal) await giveUpUpload(db, w, newExternal, orphan);
        if (evidence !== "missing") {
          await release().catch(() => {});
          (opts.error ?? console.error)(
            readAsMissing
              ? `hub: pdf working copy re-key: item=${w.item_id} working copy ${w.id} read as missing, but it is kept (${evidence}); the move is tried again`
              : `hub: pdf working copy re-key: item=${w.item_id} working copy ${w.id} is kept (${evidence}); the move is tried again`,
          );
          result.kept++;
        } else if (await end("missing_at_provider", { unsavedMarkupLost: true })) {
          (opts.error ?? console.error)(
            `hub: pdf working copy re-key: item=${w.item_id} working copy ${w.id} is missing at the provider (two listings and a direct read agree); its unsaved markup is gone`,
          );
          result.lost++;
        } else {
          await release().catch(() => {});
          result.skipped++;
        }
        const purgeIds = err instanceof RekeyKept ? [w.id, orphan, ...err.orphanIds] : [w.id, orphan];
        await purgeEndedWorkingCopies(deps, store, { ids: purgeIds }).catch(() => {});
        continue;
      }
      // Not ours any more (the lease could not be renewed in time): the new holder moves it.
      const ended =
        !(err instanceof LeaseLostError) &&
        (await end("access_revoked", { unsavedMarkupLost: true, rekeyFailed: kind }));
      if (ended) {
        (opts.error ?? console.error)(
          `hub: pdf working copy re-key failed (${kind}): item=${w.item_id} working copy ${w.id} is deleted anyway, so the removed access ends; its unsaved markup is lost`,
        );
        result.lost++;
      } else {
        // Ended meanwhile (discarded, item deleted): its delete skipped the row while we held it.
        // Give the lease back and delete the old document now, not when the lease runs out.
        if (!(err instanceof LeaseLostError)) await release().catch(() => {});
        result.skipped++;
      }
      const orphan = newId("workingCopy");
      if (newExternal) await giveUpUpload(db, w, newExternal, orphan);
      await purgeEndedWorkingCopies(deps, store, { ids: [w.id, orphan] }).catch(() => {});
      continue;
    }
    // Renewals go on through the cutover transaction (it may wait for the item's lock); stopped
    // once it has committed or failed.
    const newId_ = newId("workingCopy");
    let moved: boolean;
    try {
      moved = await db.transaction(async (tx) => {
        // The provider's move lock first (round 1): until this commits, no other move of the
        // provider can be claimed, though this lease's last committed expiry may pass while the
        // cutover waits (its renewals wait for the row this transaction holds). Same order as the
        // claim's (the advisory lock before any row), so it cannot deadlock with one.
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`pdf_working_copies_move:${store.provider}`}, 0))`,
        );
        // The item first, as a sharing change or an item deletion locks it (FOR UPDATE) before
        // the copy: the insert below takes a key-share lock on the item through its foreign key,
        // and taking it after the copy's row could deadlock with them.
        const [live] = (await tx.execute(
          sql`SELECT deleted_at IS NULL AS live FROM items WHERE id = ${w.item_id} FOR KEY SHARE`,
        )) as unknown as { live: boolean }[];
        // Deleted meanwhile (by any code): the new document belongs to nobody.
        if (!live?.live) return false;
        const ended = (await tx.execute(sql`
          UPDATE pdf_working_copies
          SET end_requested_at = now(), end_reason = 'rekeyed', replaced_by_id = ${newId_},
              lease_id = NULL, lease_until = NULL, lease_purpose = NULL, rekey_upload_external_id = NULL
          WHERE id = ${w.id} AND lease_id = ${leaseId} AND end_requested_at IS NULL
            AND lease_until > clock_timestamp() AND rekey_upload_external_id = ${newExternal}
          RETURNING id`)) as unknown as unknown[];
        if (ended.length === 0) return false;
        // Every re-key asked for on the old row until now is answered by this move: the removed
        // person's tokens are on the old document, which goes at cutover, and no session can be
        // issued on the new one before this commits (wave-1 review, round 1). A sharing change
        // after this commits (it locks the item, as this does) asks again on the new row.
        await tx.execute(sql`
          INSERT INTO pdf_working_copies (id, org_id, item_id, provider, external_id, state, base_version_id,
                                          clean_state_sha256, created_by_user_id, created_at, ready_at,
                                          last_session_at, last_saved_at, saves, rekey_requested_at)
          SELECT ${newId_}::uuid, org_id, item_id, provider, ${newExternal}, 'ready', base_version_id,
                 ${newClean}, created_by_user_id, created_at, now(), last_session_at, last_saved_at, saves, NULL
          FROM pdf_working_copies WHERE id = ${w.id}`);
        await knownNow(tx, store.provider, newExternal as string);
        // A verified clean move: the replacement's state becomes the base version's working-copy
        // baseline, so compare matches unnamed marks by the ids the new document gives them.
        // Best effort, in a savepoint, as createInto records it; never for an unverified move or a
        // copy with unsaved edits, whose state must not become the base version's.
        if (newCleanJson !== null) {
          const json = newCleanJson;
          try {
            const r = await tx.transaction(async (sp) => {
              await sp.execute(sql`SELECT 1 FROM items WHERE id = ${w.item_id} FOR SHARE`);
              return recordAnnotationStateTx(sp, {
                itemId: w.item_id,
                versionId: w.base_version_id,
                source: "working_copy",
                bytes: json,
                workingCopyId: newId_,
              });
            });
            if (r === "not_instant_json" || r === "too_large") {
              log(
                `hub: pdf working copy re-key: version ${w.base_version_id}'s annotation state not recorded (${r})`,
              );
            }
          } catch (err) {
            log(
              `hub: pdf working copy re-key: could not record version ${w.base_version_id}'s annotation state (${err instanceof Error ? err.name : "error"})`,
            );
          }
        }
        // In the same transaction: a committed move always has its audit row, even when the
        // COMMIT's answer is lost on the way back.
        await auditEnd(tx, w, "rekeyed", {
          replacedById: newId_,
          attempts,
          ...(settled ? {} : { recentMarkupMayBeLost: true }),
        });
        await deps.hooks?.beforeCommit?.("working_copy.rekey");
        return true;
      });
    } catch (err) {
      await lease.stop();
      // The move was probably not recorded (the database refused it): the upload is known, so it
      // is queued for deletion, and the row is left requested, its lease given back, for the next
      // open or the sweep. The caller sees the error, as before. The orphan takes the new row's id:
      // if the COMMIT did apply and only its answer was lost, the live row already holds that id
      // and the orphan is not written, so the live copy's document is not deleted (review round 2).
      await giveUpUpload(db, w, newExternal as string, newId_).catch(() => {});
      await release().catch(() => {});
      // That orphan, and the old row: if the COMMIT applied and only its answer was lost, the old
      // row is ended and its document (with the removed person's token) goes now; if it did not,
      // neither row is ended and nothing is chosen (a live row of the orphan's id is not ended).
      await purgeEndedWorkingCopies(deps, store, { ids: [newId_, w.id] }).catch(() => {});
      throw err;
    }
    await lease.stop();
    if (!moved) {
      // The row ended meanwhile (discarded, item deleted): the new document belongs to nobody.
      // The lease is given back, so the old document's delete need not wait for it to run out.
      const orphan = newId("workingCopy");
      await giveUpUpload(db, w, newExternal as string, orphan);
      await release();
      await purgeEndedWorkingCopies(deps, store, { ids: [orphan] }).catch(() => {});
    } else {
      if (settled) {
        log(`hub: pdf working copy re-keyed: item=${w.item_id} working copy ${w.id} moved to ${newId_}`);
      } else {
        (opts.error ?? console.error)(
          `hub: pdf working copy re-keyed while still changing: item=${w.item_id} working copy ${w.id} moved to ${newId_} after ${attempts} attempts; markup drawn during the last attempt may be lost`,
        );
      }
      result.rekeyed++;
    }
    // The old document goes at once (its tokens must stop working); other deletes are the sweep's.
    await purgeEndedWorkingCopies(deps, store, { ids: [w.id] }).catch(() => {});
  }
  return result;
}

class LeaseLostError extends Error {}
/** The move cannot be decided now: the copy is kept, still to be moved, for the next try. */
class RekeyKept extends Error {
  readonly readAsMissing: boolean;
  readonly orphanIds: readonly string[];
  constructor(
    readonly why: string,
    opts?: { readAsMissing?: boolean; orphanIds?: readonly string[] },
  ) {
    super(why);
    this.readAsMissing = opts?.readAsMissing ?? false;
    this.orphanIds = opts?.orphanIds ?? [];
  }
}
/** Two listings and a direct read agree that the copy's document is gone. */
class MissingConfirmed extends Error {}

/**
 * Documents the hub knows of that are still to be deleted at the provider: pending deletes of
 * cached copies and working copies, and live working copies of deleted items (whatever lease they
 * hold). Each will free a place.
 */
export async function documentsStillToGo(db: Executor, provider: string): Promise<number> {
  const [r] = (await db.execute(sql`
    SELECT (SELECT count(*) FROM viewer_documents
            WHERE provider = ${provider} AND state = 'ready' AND delete_requested_at IS NOT NULL
              AND deleted_at IS NULL)::int
         + (SELECT count(*) FROM pdf_working_copies
            WHERE provider = ${provider} AND end_requested_at IS NOT NULL AND ended_at IS NULL
              AND external_id IS NOT NULL)::int
         + (SELECT count(*) FROM pdf_working_copies w JOIN items i ON i.id = w.item_id
            WHERE w.provider = ${provider} AND w.end_requested_at IS NULL AND w.state = 'ready'
              AND i.deleted_at IS NOT NULL)::int
         -- A live re-key lease on a copy asked to end or whose item is deleted (R48, R36): its
         -- replacement upload is also still to go (live moves on live items stay excluded).
         + (SELECT count(*) FROM pdf_working_copies w
            WHERE w.provider = ${provider} AND w.state = 'ready'
              AND w.lease_purpose = 'rekey' AND w.lease_until > statement_timestamp()
              AND (w.end_requested_at IS NOT NULL
                   OR EXISTS (SELECT 1 FROM items i WHERE i.id = w.item_id AND i.deleted_at IS NOT NULL)))::int
         -- A replacement recorded on a row without a live re-key lease: the next claim or purge
         -- deletes it (0016, R36, R48).
         + (SELECT count(*) FROM pdf_working_copies
            WHERE provider = ${provider} AND rekey_upload_external_id IS NOT NULL
              AND NOT COALESCE(state = 'ready' AND lease_purpose = 'rekey' AND lease_until > statement_timestamp(), false))::int
         -- A re-key retry's durable successor left on a row: the next claim or purge deletes it (0021, R46).
         + (SELECT count(*) FROM pdf_working_copies
            WHERE provider = ${provider} AND rekey_successor_external_id IS NOT NULL
              AND rekey_successor_external_id IS DISTINCT FROM rekey_upload_external_id)::int AS n`)) as unknown as {
    n: number;
  }[];
  return r?.n ?? 0;
}

/**
 * Frees the places of pending deletes, old documents ended for access first, then the other ended
 * copies, then cached copies, within `waitMs` (the purges stop between provider calls once it
 * passes).
 */
async function freePendingPlaces(
  deps: CoreDeps,
  store: WorkingCopyStore,
  waitMs: number,
  signal?: AbortSignal,
) {
  const budget = deadlineSignal(waitMs, signal);
  try {
    await purgeEndedWorkingCopies(deps, store, {
      limit: 10,
      signal: budget.signal,
      reasons: ACCESS_ENDS,
    }).catch(() => {});
    await purgeEndedWorkingCopies(deps, store, {
      limit: 10,
      signal: budget.signal,
      exceptReasons: ACCESS_ENDS,
    }).catch(() => {});
    // Cached copies whose delete is pending fill the provider too, and a move refused for room
    // while one is still to go keeps the copy (documentsStillToGo): with the scheduled purge off,
    // nothing else retried a failed one, so the move was kept on every try and the removed
    // person's token kept working (review of the integrated branch). Pending deletes only, as
    // makeRoom's: abandoned uploads are the scheduled purge's. After the working copies, as before
    // this pass was added: a slow cached-copy delete must not use up the wait before them (round 2).
    await purgeViewerDocuments(deps, store, { limit: 10, signal: budget.signal, retire: false }).catch(
      () => {},
    );
  } finally {
    budget.clear();
  }
}

/**
 * The move's upload. Refused by the provider for room (a quota answer with a status: not the
 * hub's own count), it frees the places of pending deletes once, within the room wait, and tries
 * once more (wave-1 review, round 1): the hub's count may miss documents the provider counts.
 */
async function uploadForMove(
  deps: CoreDeps,
  store: WorkingCopyStore,
  pdf: Uint8Array,
  waitMs: number,
  signal: AbortSignal | undefined,
  log: (line: string) => void,
  /** False once the move has waited past WORKING_COPY_REKEY_KEEP_MAX_MS: a refusal is not kept. */
  mayKeep: () => Promise<boolean> = async () => true,
  /** A dead move may have left an upload the hub does not know of: a refusal is kept. */
  keepWhenFull = false,
): Promise<string> {
  try {
    return await store.upload(pdf, "application/pdf");
  } catch (err) {
    if (!(err instanceof ViewerProviderError && err.kind === "quota" && err.status !== null)) throw err;
    log(
      `hub: pdf working copy re-key: the provider refused the upload for room; freeing pending deletes and trying once more`,
    );
    // The hub's own bookkeeping in this recovery: a database error keeps the copy (wave-1 review).
    try {
      const deadline = Date.now() + waitMs;
      await freePendingPlaces(deps, store, waitMs, signal);
      // Deletes other workers hold may free a place within the same wait, whatever the hub counts
      // (wave-1 review, round 2).
      while (
        Date.now() < deadline &&
        !signal?.aborted &&
        (await deletesInFlight(deps.db, store.provider)) > 0
      ) {
        await new Promise((r) => setTimeout(r, Math.min(200, Math.max(1, deadline - Date.now()))));
      }
    } catch (dbErr) {
      if (dbErr instanceof ViewerProviderError) throw dbErr;
      throw new RekeyKept(
        `the hub's room recovery failed (${dbErr instanceof Error ? dbErr.name : "error"})`,
      );
    }
    try {
      return await store.upload(pdf, "application/pdf");
    } catch (again) {
      // Refused again while some document the hub knows of is still to go (a delete pending or in
      // flight, a copy of a deleted item): its place will free, so the copy is kept, still to be
      // moved, rather than deleted for a place that is about to open (wave-1 review).
      if (
        again instanceof ViewerProviderError &&
        again.kind === "quota" &&
        again.status !== null &&
        (await mayKeep())
      ) {
        if (keepWhenFull) {
          throw new RekeyKept("the provider is full, and a move that died may have left an upload there");
        }
        if ((await documentsStillToGo(deps.db, store.provider).catch(() => 1)) > 0) {
          throw new RekeyKept(
            "the provider is full while documents the hub knows of are still to be deleted",
          );
        }
      }
      throw again;
    }
  }
}

/**
 * Renews a create's lease every third of its length while its uploader is alive (fix2-create-audit,
 * O3), only while that lease is still live: a lease that ran out (an uploader that stalled) is
 * never brought back outside the cap lock, so the final transaction re-admits it under both caps.
 * stop() ends the renewals and waits for one in flight. Not keepLease, which renews whatever the
 * deadline (the re-key's).
 */
function keepCreateLease(db: Executor, id: string, leaseId: string, leaseMs: number) {
  let pending: Promise<void> = Promise.resolve();
  const timer = setInterval(
    () => {
      pending = pending.then(async () => {
        try {
          // The row lock first, then the decision by a fresh clock: an UPDATE that waits on a row
          // lock whose holder then rolls back goes ahead with the deadline it evaluated before
          // waiting, so a lease that ran out while it waited would come back (Codex round 2).
          await db.transaction(async (tx) => {
            await tx.execute(sql`SELECT 1 FROM pdf_working_copies WHERE id = ${id} FOR UPDATE`);
            await tx.execute(sql`
              UPDATE pdf_working_copies SET lease_until = clock_timestamp() + ${msInterval(leaseMs)}
              WHERE id = ${id} AND lease_id = ${leaseId} AND state = 'creating'
                AND lease_until > clock_timestamp()`);
          });
        } catch {
          // Tried again at the next tick; the final transaction checks the lease anyway.
        }
      });
    },
    Math.max(1, Math.floor(leaseMs / 3)),
  );
  timer.unref();
  return {
    async stop() {
      clearInterval(timer);
      await pending;
    },
  };
}

/**
 * Renews a re-key's lease every third of its length while the move runs. check() throws
 * LeaseLostError once a renewal found the lease no longer ours; a renewal that fails on the
 * database is tried again at the next tick (the move's final statement checks the lease anyway).
 * stop() ends the renewals and waits for one in flight; it may be called more than once.
 */
function keepLease(db: Executor, id: string, leaseId: string, leaseMs: number) {
  let lost = false;
  let pending: Promise<void> = Promise.resolve();
  // The row locked first, then the lease checked and written on the clock, in a statement of its
  // own (round 2): a statement computes its condition and its values before it waits for a row
  // another transaction only locked, so a lease that ran out during that wait would be revived.
  const renew = async (): Promise<boolean> =>
    db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM pdf_working_copies WHERE id = ${id} FOR UPDATE`);
      const renewed = (await tx.execute(sql`
        UPDATE pdf_working_copies SET lease_until = clock_timestamp() + ${msInterval(leaseMs)}
        WHERE id = ${id} AND lease_id = ${leaseId} AND lease_until > clock_timestamp()
        RETURNING id`)) as unknown as unknown[];
      return renewed.length > 0;
    });
  const timer = setInterval(
    () => {
      pending = pending.then(async () => {
        try {
          // A lease that ran out is never revived: another claim may already have relied on it.
          if (!(await renew())) lost = true;
        } catch {
          // Tried again at the next tick.
        }
      });
    },
    Math.max(1, Math.floor(leaseMs / 3)),
  );
  timer.unref();
  return {
    check() {
      if (lost) throw new LeaseLostError("the re-key's lease was taken over");
    },
    /** One renewal now, on the clock (only while the lease is ours and live). False: lost. */
    async renewNow(): Promise<boolean> {
      if (!(await renew())) lost = true;
      return !lost;
    },
    async stop() {
      clearInterval(timer);
      await pending;
    },
  };
}

/**
 * Ends a copy this move still holds (its lease) whose move failed or whose document is gone, with
 * its `working_copy.end` row in the same short transaction, the row only if the end won: an end is
 * never committed without its audit row, as at cutover and for copies of deleted items
 *  (review of the integrated branch). Returns whether it ended.
 */
async function endLost(
  db: Executor,
  w: Row,
  leaseId: string,
  reason: string,
  extra: Record<string, unknown>,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const rows = (await tx.execute(sql`
      UPDATE pdf_working_copies
      SET end_requested_at = now(), end_reason = ${reason}, lease_id = NULL, lease_until = NULL, lease_purpose = NULL
      WHERE id = ${w.id} AND lease_id = ${leaseId} AND end_requested_at IS NULL
      RETURNING id`)) as unknown as unknown[];
    if (rows.length === 0) return false;
    await auditEnd(tx, w, reason, extra);
    return true;
  });
}

/**
 * Checks whether reconciliation has already claimed `externalId` for deletion or deleted it,
 * locking its `viewer_unknown_documents` row if one exists (R49's other order). Returns false
 * when reconciliation owns or deleted it (the caller must refuse to record/adopt it); otherwise
 * stamps `gone_at = clock_timestamp()` in the same transaction when still open and returns
 * true.
 */
async function claimUnknownDocumentForRow(
  tx: Executor,
  provider: string,
  externalId: string,
): Promise<boolean> {
  const [u] = (await tx.execute(sql`
    SELECT gone_at, deleted_by_hub_at, lease_until > clock_timestamp() AS delete_claimed
    FROM viewer_unknown_documents
    WHERE provider = ${provider} AND external_id = ${externalId}
    FOR UPDATE`)) as unknown as {
    gone_at: Date | string | null;
    deleted_by_hub_at: Date | string | null;
    delete_claimed: boolean | null;
  }[];
  if (u && ((u.delete_claimed === true && u.gone_at === null) || u.deleted_by_hub_at !== null)) {
    return false;
  }
  if (u && u.gone_at === null) {
    await knownNow(tx, provider, externalId);
  }
  return true;
}

/**
 * Queues an upload no live row holds for deletion. With `id` (the row the upload was meant for),
 * nothing is written when that row exists: it was recorded after all. Nor when any row of the
 * provider already names the upload as its document: a live copy, one queued already, or one
 * ended, which the purge ends only once the provider's delete succeeded or found it gone. A move
 * whose lease ran out, resuming after its successor queued its replacement (or after the purge
 * deleted it), would otherwise queue it again, and one document would count twice, or a deleted
 * one count while a redundant delete fails (review round 1).
 */
async function recordOrphan(db: Executor, w: Row, externalId: string, id: string = newId("workingCopy")) {
  await db.execute(sql`
    INSERT INTO pdf_working_copies (id, org_id, item_id, provider, external_id, state, base_version_id,
                                    ready_at, end_requested_at, end_reason)
    SELECT ${id}::uuid, ${w.org_id}::uuid, ${w.item_id}::uuid, ${w.provider}, ${externalId}, 'ready',
           ${w.base_version_id}::uuid, now(), now(), 'orphaned_upload'
    WHERE NOT EXISTS (
      SELECT 1 FROM pdf_working_copies o
      WHERE o.provider = ${w.provider} AND o.external_id = ${externalId})
    ON CONFLICT (id) DO NOTHING`);
  await knownNow(db, w.provider, externalId);
}

/**
 * Records a re-key's replacement document on the row it is moving, in its own commit, while the
 * move still holds the row's lease; also on a row ended meanwhile (its item deleted), which
 * the cutover then finds and gives the upload up. Under the copy's row lock, checks
 * `viewer_unknown_documents` so a document reconciliation already claimed for deletion or deleted
 * is never adopted (R49's other order), and otherwise stamps it known in the same transaction.
 * A database error keeps the copy (the caller then gives the upload up as an orphan); a
 * lease lost meanwhile is a lost lease.
 */
async function recordUpload(
  db: Executor,
  w: Pick<Row, "id" | "provider">,
  leaseId: string,
  externalId: string,
): Promise<"recorded" | "claimed_by_reconciliation"> {
  let outcome: "recorded" | "lease_lost" | "claimed_by_reconciliation";
  try {
    outcome = await db.transaction(async (tx) => {
      const [row] = (await tx.execute(sql`
        SELECT id FROM pdf_working_copies
        WHERE id = ${w.id} AND lease_id = ${leaseId}
        FOR UPDATE`)) as unknown as { id: string }[];
      if (!row) return "lease_lost";
      if (!(await claimUnknownDocumentForRow(tx, w.provider, externalId))) {
        return "claimed_by_reconciliation";
      }
      await tx.execute(sql`
        UPDATE pdf_working_copies SET rekey_upload_external_id = ${externalId}
        WHERE id = ${w.id}`);
      return "recorded";
    });
  } catch (err) {
    throw new RekeyKept(`recording the replacement failed (${err instanceof Error ? err.name : "error"})`);
  }
  if (outcome === "lease_lost") throw new LeaseLostError("the re-key's lease was taken over");
  return outcome;
}

/**
 * Durably records a re-key retry's successor upload on `rekey_successor_external_id` in its own
 * commit BEFORE `replaceUpload` swaps it into `rekey_upload_external_id` (0021). Under the
 * copy's row lock, verifies the lease and `rekey_upload_external_id = first`, and runs the
 * R49/R35 unknown-document check and stamp. A failure before `bodyDone` definitely rolled back
 * ("not_recorded"); a failure after `bodyDone` leaves the commit outcome unknown ("unknown").
 */
async function recordSuccessorUpload(
  db: Executor,
  w: Pick<Row, "id" | "provider">,
  leaseId: string,
  first: string,
  successor: string,
): Promise<"recorded" | "not_recorded" | "lease_lost" | "claimed_by_reconciliation" | "unknown"> {
  let bodyDone = false;
  try {
    const outcome = await db.transaction(
      async (tx): Promise<"recorded" | "lease_lost" | "claimed_by_reconciliation"> => {
        const [row] = (await tx.execute(sql`
          SELECT id FROM pdf_working_copies
          WHERE id = ${w.id} AND lease_id = ${leaseId} AND rekey_upload_external_id = ${first}
          FOR UPDATE`)) as unknown as { id: string }[];
        if (!row) return "lease_lost";
        if (!(await claimUnknownDocumentForRow(tx, w.provider, successor))) {
          return "claimed_by_reconciliation";
        }
        await tx.execute(sql`
          UPDATE pdf_working_copies SET rekey_successor_external_id = ${successor}
          WHERE id = ${w.id}`);
        bodyDone = true;
        return "recorded";
      },
    );
    return outcome;
  } catch {
    return bodyDone ? "unknown" : "not_recorded";
  }
}

/**
 * Atomically swaps a re-key's successor into `rekey_upload_external_id`, clears
 * `rekey_successor_external_id`, and queues the earlier upload for deletion, in one transaction
 * under the move's lease (round 1), locking the item first (`FOR KEY SHARE`), then the copy row
 * (`FOR UPDATE`), then checking/stamping `viewer_unknown_documents`. A statement that
 * fails rolls the transaction back for certain ("not_recorded"); a failure once the body has run
 * (the COMMIT, or its answer) leaves the outcome unknown, and nothing is read back to guess it.
 */
async function replaceUpload(
  db: Executor,
  w: Row,
  leaseId: string,
  first: string,
  successor: string,
  orphanId: string,
): Promise<"replaced" | "not_recorded" | "lease_lost" | "claimed_by_reconciliation" | "unknown"> {
  let bodyDone = false;
  try {
    const done = await db.transaction(
      async (tx): Promise<true | "lease_lost" | "claimed_by_reconciliation"> => {
        await tx.execute(sql`SELECT 1 FROM items WHERE id = ${w.item_id} FOR KEY SHARE`);
        const [row] = (await tx.execute(sql`
          SELECT id FROM pdf_working_copies
          WHERE id = ${w.id} AND lease_id = ${leaseId} AND rekey_upload_external_id = ${first}
          FOR UPDATE`)) as unknown as { id: string }[];
        if (!row) return "lease_lost";
        if (!(await claimUnknownDocumentForRow(tx, w.provider, successor))) {
          await tx.execute(sql`
            UPDATE pdf_working_copies SET rekey_successor_external_id = NULL
            WHERE id = ${w.id} AND rekey_successor_external_id = ${successor}`);
          bodyDone = true;
          return "claimed_by_reconciliation";
        }
        await tx.execute(sql`
          UPDATE pdf_working_copies
          SET rekey_upload_external_id = ${successor}, rekey_successor_external_id = NULL
          WHERE id = ${w.id}`);
        await recordOrphan(tx, w, first, orphanId);
        bodyDone = true;
        return true;
      },
    );
    return done === true ? "replaced" : done;
  } catch {
    return bodyDone ? "unknown" : "not_recorded";
  }
}

/** Clears a replacement or successor record on the row once the move has dealt with that document. */
async function forgetUpload(db: Executor, id: string, externalId: string): Promise<void> {
  await db.execute(sql`
    UPDATE pdf_working_copies
    SET rekey_upload_external_id = CASE WHEN rekey_upload_external_id = ${externalId} THEN NULL ELSE rekey_upload_external_id END,
        rekey_successor_external_id = CASE WHEN rekey_successor_external_id = ${externalId} THEN NULL ELSE rekey_successor_external_id END
    WHERE id = ${id}
      AND (rekey_upload_external_id = ${externalId} OR rekey_successor_external_id = ${externalId})`);
}

/**
 * A move gives its upload up: queued for deletion as an orphan (unless reconciliation already
 * claimed or deleted it, R49), then its record cleared. Returns whether an orphan row was queued.
 */
async function giveUpUpload(db: Executor, w: Row, externalId: string, orphanId: string): Promise<boolean> {
  // Together or not at all (round 2), the item first (an orphan's insert takes a key-share lock on it).
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT 1 FROM items WHERE id = ${w.item_id} FOR KEY SHARE`);
    // The copy's row next (the order the cutover takes), so two workers giving up the same upload
    // of this row take turns, and the second sees the first's orphan row.
    await tx.execute(sql`SELECT 1 FROM pdf_working_copies WHERE id = ${w.id} FOR UPDATE`);
    const queued = await claimUnknownDocumentForRow(tx, w.provider, externalId);
    if (queued) {
      await recordOrphan(tx, w, externalId, orphanId);
    }
    await forgetUpload(tx, w.id, externalId);
    return queued;
  });
}

/**
 * While the provider has no room for one more document and other workers hold pending deletes
 * that would free one, waits for them (at most `waitMs`), retrying the pending deletes nobody
 * holds. Returns as soon as there is room, nothing is in flight, the time is up or `signal` is
 * aborted; makeRoom then decides as before.
 */
async function waitForDeletesInFlight(
  deps: CoreDeps,
  store: WorkingCopyStore,
  maxDocuments: number,
  waitMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (signal?.aborted) return;
    // The move's own upload is counted by its live re-key lease (documentsOverCap).
    if ((await documentsOverCap(deps.db, store.provider, maxDocuments, 0)) <= 0) return;
    if ((await deletesInFlight(deps.db, store.provider)) === 0) return;
    if (Date.now() >= deadline) return;
    await new Promise((r) => setTimeout(r, Math.min(200, Math.max(1, deadline - Date.now()))));
    if (Date.now() >= deadline) return;
    // The deadline covers this work too: the purge stops between provider calls once it passes.
    const remaining = deadlineSignal(deadline - Date.now(), signal);
    await purgeEndedWorkingCopies(deps, store, { limit: 10, signal: remaining.signal }).catch(() => {});
    remaining.clear();
  }
}

export interface WorkingCopyPurgeResult {
  attempted: number;
  deleted: number;
  alreadyGone: number;
  failed: number;
  skipped: number;
}

/**
 * Deletes the provider documents of ended working copies (end requested, not yet ended, or with
 * a recorded re-key replacement/successor still to delete), claiming each with a lease first; a
 * row whose lease a save still holds is left for the next run. Deletes the row's original
 * document FIRST and immediately marks the row ended before deleting any recorded replacement or
 * successor, so a failing replacement delete never keeps issued tokens alive or leaves a
 * ready working copy double-counted. A provider failure leaves the unfinished part pending
 * (attempts and last_error updated).
 */
export async function purgeEndedWorkingCopies(
  deps: CoreDeps,
  store: { provider: string; delete(externalId: string): Promise<boolean> },
  opts: {
    ids?: readonly string[];
    limit?: number;
    signal?: AbortSignal;
    leaseMs?: number;
    /** Only rows ended for one of these reasons (end_reason). */
    reasons?: readonly string[];
    /**
     * Not rows ended for one of these reasons: a second pass after one with `reasons`, so the two
     * passes are disjoint and a row that just failed in the first is not tried again in the same
     * run (review of the integrated branch).
     */
    exceptReasons?: readonly string[];
  } = {},
): Promise<WorkingCopyPurgeResult> {
  const { db } = deps;
  const result: WorkingCopyPurgeResult = { attempted: 0, deleted: 0, alreadyGone: 0, failed: 0, skipped: 0 };
  if (opts.ids && opts.ids.length === 0) return result;
  const idFilter = opts.ids
    ? sql`AND id IN (${sql.join(
        opts.ids.map((i) => sql`${i}`),
        sql`, `,
      )})`
    : sql``;
  const reasonFilter = opts.reasons
    ? sql`AND end_reason IN (${sql.join(
        opts.reasons.map((r) => sql`${r}`),
        sql`, `,
      )})`
    : sql``;
  const exceptFilter = opts.exceptReasons?.length
    ? sql`AND (end_reason IS NULL OR end_reason NOT IN (${sql.join(
        opts.exceptReasons.map((r) => sql`${r}`),
        sql`, `,
      )}))`
    : sql``;
  const rows = (await db.execute(sql`
    SELECT id FROM pdf_working_copies
    WHERE provider = ${store.provider} AND end_requested_at IS NOT NULL
      AND (ended_at IS NULL OR rekey_upload_external_id IS NOT NULL OR rekey_successor_external_id IS NOT NULL)
      ${idFilter} ${reasonFilter} ${exceptFilter}
    ORDER BY delete_attempts, end_requested_at, id
    LIMIT ${Math.max(1, Math.min(opts.limit ?? 100, 10_000))}`)) as unknown as { id: string }[];
  for (const { id } of rows) {
    if (opts.signal?.aborted) break;
    result.attempted++;
    const leaseId = randomUUID();
    const [claimed] = (await db.execute(sql`
      UPDATE pdf_working_copies
      SET lease_id = ${leaseId}, lease_until = clock_timestamp() + ${msInterval(opts.leaseMs ?? WORKING_COPY_LEASE_MS)},
          lease_purpose = 'delete'
      WHERE id = ${id} AND end_requested_at IS NOT NULL
        AND (ended_at IS NULL OR rekey_upload_external_id IS NOT NULL OR rekey_successor_external_id IS NOT NULL)
        AND (lease_until IS NULL OR lease_until <= clock_timestamp())
      RETURNING external_id, rekey_upload_external_id AS recorded,
                rekey_successor_external_id AS successor, ended_at IS NOT NULL AS done`)) as unknown as {
      external_id: string | null;
      recorded: string | null;
      successor: string | null;
      done: boolean;
    }[];
    if (!claimed) {
      result.skipped++;
      continue;
    }
    const failed = async (err: unknown) => {
      const message = String((err as Error)?.message ?? err).slice(0, 500);
      await db.execute(sql`
        UPDATE pdf_working_copies
        SET delete_attempts = delete_attempts + 1, last_error = ${message},
            lease_id = NULL, lease_until = NULL, lease_purpose = NULL
        WHERE id = ${id} AND lease_id = ${leaseId}`);
      result.failed++;
    };
    const hasExtras = claimed.recorded !== null || claimed.successor !== null;
    let originalExisted = false;
    // R47: delete the row's original document FIRST (whose tokens must stop working) and mark the
    // row ended as soon as it is deleted (or null/alreadyGone), BEFORE deleting any recorded
    // replacement or successor. If a replacement delete fails below, the row stays ended
    // (`ended_at IS NOT NULL`) with the failed replacement column(s) still populated so the next
    // purge run deletes them via `claimed.done` without keeping tokens alive or double-counting.
    if (!claimed.done) {
      if (claimed.external_id !== null) {
        try {
          originalExisted = await store.delete(claimed.external_id);
        } catch (err) {
          await failed(err);
          continue;
        }
      }
      if (!hasExtras) {
        await db.execute(sql`
          UPDATE pdf_working_copies
          SET state = 'ended', ended_at = now(), lease_id = NULL, lease_until = NULL, lease_purpose = NULL,
              delete_attempts = delete_attempts + 1, last_error = NULL
          WHERE id = ${id} AND lease_id = ${leaseId}`);
        if (claimed.external_id !== null && originalExisted) result.deleted++;
        else result.alreadyGone++;
        continue;
      }
      // Mark ended immediately while keeping the delete lease to finish deleting replacements below.
      // delete_attempts is incremented once at the end of this pass (on success or in failed()).
      await db.execute(sql`
        UPDATE pdf_working_copies
        SET state = 'ended', ended_at = now(), last_error = NULL
        WHERE id = ${id} AND lease_id = ${leaseId}`);
    }
    let extraFailure: unknown = null;
    let extraDeleted = false;
    if (claimed.recorded !== null) {
      try {
        if (await store.delete(claimed.recorded)) extraDeleted = true;
        await db.execute(sql`
          UPDATE pdf_working_copies SET rekey_upload_external_id = NULL
          WHERE id = ${id} AND lease_id = ${leaseId}`);
      } catch (err) {
        extraFailure ??= err;
      }
    }
    if (claimed.successor !== null && claimed.successor !== claimed.recorded) {
      try {
        if (await store.delete(claimed.successor)) extraDeleted = true;
        await db.execute(sql`
          UPDATE pdf_working_copies SET rekey_successor_external_id = NULL
          WHERE id = ${id} AND lease_id = ${leaseId}`);
      } catch (err) {
        extraFailure ??= err;
      }
    } else if (claimed.successor !== null && extraFailure === null) {
      await db.execute(sql`
        UPDATE pdf_working_copies SET rekey_successor_external_id = NULL
        WHERE id = ${id} AND lease_id = ${leaseId}`);
    }
    if (extraFailure !== null) {
      await failed(extraFailure);
    } else {
      await db.execute(sql`
        UPDATE pdf_working_copies
        SET lease_id = NULL, lease_until = NULL, lease_purpose = NULL,
            delete_attempts = delete_attempts + 1, last_error = NULL
        WHERE id = ${id} AND lease_id = ${leaseId}`);
      if (originalExisted || extraDeleted) result.deleted++;
      else result.alreadyGone++;
    }
  }
  return result;
}

export interface WorkingCopyMaintenanceResult {
  /** Creates whose lease ran out, ended (`create_abandoned`). */
  retired: number;
  rekey: RekeyResult;
  /** Clean copies nobody had open, ended (`idle_clean`). */
  idleEnded: number;
  purge: WorkingCopyPurgeResult;
}

/**
 * The scheduled part, run by each purge run: retires abandoned creates, re-keys what is
 * still waiting, ends clean idle copies (one Instant JSON read each), and deletes ended copies
 * at the provider. Copies with unsaved markup are kept (question 1).
 */
export async function maintainWorkingCopies(
  deps: CoreDeps,
  opts: {
    store: WorkingCopyStore;
    maxDocuments: number;
    sessionTtlMs: number;
    signal?: AbortSignal;
    log?: (line: string) => void;
    error?: (line: string) => void;
  },
): Promise<WorkingCopyMaintenanceResult> {
  const { db } = deps;
  const { store } = opts;
  const protectMs = opts.sessionTtlMs + VIEWER_SESSION_PROTECT_MARGIN_MS;
  const retired = (await db.execute(sql`
    UPDATE pdf_working_copies
    SET state = 'ended', ended_at = now(), end_requested_at = now(), end_reason = 'create_abandoned',
        lease_id = NULL, lease_until = NULL, lease_purpose = NULL
    WHERE provider = ${store.provider} AND state = 'creating' AND end_requested_at IS NULL
      AND (lease_until IS NULL OR lease_until <= now())
    RETURNING id`)) as unknown as unknown[];
  // Copies of deleted items first, as the minute sweep does.
  await endCopiesOfDeletedItems(db, store.provider);
  const rekey = await rekeyWorkingCopies(deps, {
    store,
    maxDocuments: opts.maxDocuments,
    sessionTtlMs: opts.sessionTtlMs,
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.log ? { log: opts.log } : {}),
    ...(opts.error ? { error: opts.error } : {}),
  });
  let idleEnded = 0;
  const idle = (await db.execute(sql`
    SELECT id, org_id, item_id, provider, external_id, base_version_id, clean_state_sha256
    FROM pdf_working_copies
    WHERE provider = ${store.provider} AND state = 'ready' AND end_requested_at IS NULL
      AND rekey_requested_at IS NULL AND clean_state_sha256 IS NOT NULL
      AND (lease_until IS NULL OR lease_until <= now()) AND ${idleSql(protectMs)}
    ORDER BY id`)) as unknown as Row[];
  for (const w of idle) {
    if (opts.signal?.aborted) break;
    if (!(await isClean(store, w))) continue;
    if (await requestEnd(db, w.id, "idle_clean", { requireIdle: protectMs })) {
      await auditEnd(db, w, "idle_clean");
      idleEnded++;
    }
  }
  const purge = await purgeEndedWorkingCopies(deps, store, opts.signal ? { signal: opts.signal } : {});
  return { retired: retired.length, rekey, idleEnded, purge };
}

/** One line for a scheduled run. */
export function formatWorkingCopyMaintenance(r: WorkingCopyMaintenanceResult, elapsedMs: number): string {
  return `hub: pdf working copy maintenance: retired=${r.retired} rekeyed=${r.rekey.rekeyed} lost=${r.rekey.lost} idleEnded=${r.idleEnded} deleted=${r.purge.deleted} alreadyGone=${r.purge.alreadyGone} failed=${r.purge.failed} skipped=${r.purge.skipped} (${elapsedMs} ms)`;
}

/** Whether a store can export (a WorkingCopyStore), as the DWS client can. */
export function isWorkingCopyStore(store: unknown): store is WorkingCopyStore {
  return (
    !!store &&
    typeof (store as WorkingCopyStore).exportPdf === "function" &&
    typeof (store as WorkingCopyStore).instantJson === "function"
  );
}

/** How long a sharing change waits for its re-key before it answers (the move goes on). */
export const WORKING_COPY_REKEY_REQUEST_WAIT_MS = 15_000;

/** Re-keys a sharing change stopped waiting for, until they settle. */
const backgroundRekeys = new Set<Promise<void>>();

/**
 * After a sharing change commits: re-keys the working copies it queued, when the deps
 * carry a store that can export and the viewer's limits. Waits at most `rekeyWaitMs` (default
 * WORKING_COPY_REKEY_REQUEST_WAIT_MS); a move still running then is not cut short, so no upload
 * is left unrecorded and the old document goes as soon as the provider answers. Never fails the
 * sharing change. A re-key still requested afterwards (the process died, or the move lost its
 * row) is done by the next open of the editor and by sweepWorkingCopyRekeys.
 */
export async function rekeyWorkingCopiesAfterCommit(deps: CoreDeps, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const store = deps.viewerStore;
  if (!isWorkingCopyStore(store) || !deps.viewerLimits) return;
  const { rekeyWaitMs = WORKING_COPY_REKEY_REQUEST_WAIT_MS, ...limits } = deps.viewerLimits;
  const work = rekeyWorkingCopies(deps, { store, ids, ...limits }).then(
    () => {},
    () => {}, // left requested: the next open or the sweep re-keys it
  );
  backgroundRekeys.add(work);
  void work.finally(() => backgroundRekeys.delete(work));
  let timer: NodeJS.Timeout | undefined;
  const finished = await Promise.race([
    work.then(() => true),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), rekeyWaitMs);
      timer.unref();
    }),
  ]);
  clearTimeout(timer);
  if (!finished) {
    console.log(
      `hub: pdf working copy re-key still running after ${rekeyWaitMs} ms: the sharing change answers now and the move goes on`,
    );
  }
}

/** Resolves once every re-key a sharing change stopped waiting for has settled (shutdown, tests). */
export async function waitForBackgroundRekeys(): Promise<void> {
  while (backgroundRekeys.size > 0) await Promise.all([...backgroundRekeys]);
}

export interface WorkingCopyRekeySweepResult {
  rekey: RekeyResult;
  purge: WorkingCopyPurgeResult;
}

/**
 * How long one re-key sweep may spend on deletes after its moves: the sweep runs every minute,
 * and the next one should start on time. A delete in flight when the budget runs out is not cut
 * short (a provider call is bounded by the client's own timeout); the rest wait for the next sweep.
 */
export const WORKING_COPY_SWEEP_DELETE_BUDGET_MS = 40_000;

/** Why an old document's delete retires a removed person's token: these come before other deletes. */
const ACCESS_ENDS = ["rekeyed", "access_revoked", "item_deleted"] as const;

/**
 * Ends every live working copy whose item is deleted (wave-1 review, position 7): code from
 * before 0012 (release v7, after a rollback or during a mixed rollout) tombstones an item without
 * knowing its working copy, whose document and tokens would otherwise live on. Not while a lease
 * on it is live (a save or a move fails its own final check against the deleted item); audited
 * `item_deleted` per copy. The caller's purge then deletes the documents. Returns how many.
 */
async function endCopiesOfDeletedItems(db: Executor, provider: string): Promise<number> {
  // One transaction: an end is never committed without its audit row (wave-1 review).
  return db.transaction(async (tx) => {
    const ended = (await tx.execute(sql`
    UPDATE pdf_working_copies w SET end_requested_at = now(), end_reason = 'item_deleted'
    FROM items i
    WHERE w.provider = ${provider} AND w.end_requested_at IS NULL AND w.state <> 'ended'
      AND i.id = w.item_id AND i.deleted_at IS NOT NULL
      AND (w.lease_until IS NULL OR w.lease_until <= now())
    RETURNING w.id, w.org_id, w.item_id, w.base_version_id, w.provider`)) as unknown as Pick<
      Row,
      "id" | "org_id" | "item_id" | "base_version_id" | "provider"
    >[];
    for (const w of ended) await auditEnd(tx, w, "item_deleted", { tombstonedWithoutEnd: true });
    return ended.length;
  });
}

/** An AbortSignal that aborts after `ms` (at once when `ms` <= 0) or with `outer`. */
function deadlineSignal(ms: number, outer?: AbortSignal): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (ms <= 0 || outer?.aborted) abort();
  const timer = ms > 0 ? setTimeout(abort, ms) : undefined;
  timer?.unref();
  outer?.addEventListener("abort", abort, { once: true });
  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timer);
      outer?.removeEventListener("abort", abort);
    },
  };
}

const addPurge = (a: WorkingCopyPurgeResult, b: WorkingCopyPurgeResult): WorkingCopyPurgeResult => ({
  attempted: a.attempted + b.attempted,
  deleted: a.deleted + b.deleted,
  alreadyGone: a.alreadyGone + b.alreadyGone,
  failed: a.failed + b.failed,
  skipped: a.skipped + b.skipped,
});

/**
 * The retry of access removal, run every minute by each hub process whatever
 * PURGE_INTERVAL_SECONDS says, the time-critical work first (wave-1 review): re-keys the copies
 * still waiting for one; then deletes at the provider the old documents of copies ended for access
 * (`rekeyed`, `access_revoked`: such a document keeps the removed person's token working); then
 * the other pending deletes. The deletes stop starting once `deleteBudgetMs` has passed. Two
 * queries and no provider call when nothing waits. maintainWorkingCopies stays the scheduled path
 * for the rest.
 */
export async function sweepWorkingCopyRekeys(
  deps: CoreDeps,
  opts: {
    store: WorkingCopyStore;
    maxDocuments: number;
    sessionTtlMs: number;
    signal?: AbortSignal;
    /** Default WORKING_COPY_SWEEP_DELETE_BUDGET_MS. */
    deleteBudgetMs?: number;
    log?: (line: string) => void;
    error?: (line: string) => void;
  },
): Promise<WorkingCopyRekeySweepResult> {
  const { deleteBudgetMs, ...rekeyOpts } = opts;
  // A move that fails (the database refused to record it) does not keep the deletes below from
  // running: they retire tokens too (wave-1 review, round 1). Its error is thrown after them.
  let rekey: RekeyResult = { rekeyed: 0, lost: 0, skipped: 0, kept: 0 };
  let failure: unknown = null;
  // Copies of deleted items first: ending them makes their places reclaimable by a move's room
  // recovery, and no move starts on one (wave-1 review).
  await endCopiesOfDeletedItems(deps.db, opts.store.provider).catch((err: unknown) => {
    failure = err;
  });
  try {
    rekey = await rekeyWorkingCopies(deps, rekeyOpts);
  } catch (err) {
    failure ??= err ?? new Error("re-key failed");
  }
  const budget = deadlineSignal(deleteBudgetMs ?? WORKING_COPY_SWEEP_DELETE_BUDGET_MS, opts.signal);
  let purge: WorkingCopyPurgeResult;
  try {
    const access = await purgeEndedWorkingCopies(deps, opts.store, {
      signal: budget.signal,
      reasons: ACCESS_ENDS,
    });
    const rest = await purgeEndedWorkingCopies(deps, opts.store, {
      signal: budget.signal,
      exceptReasons: ACCESS_ENDS,
    });
    purge = addPurge(access, rest);
  } finally {
    budget.clear();
  }
  if (failure !== null) throw failure;
  return { rekey, purge };
}

/** One line for a sweep that did something. */
export function formatWorkingCopyRekeySweep(r: WorkingCopyRekeySweepResult, elapsedMs: number): string {
  return `hub: pdf working copy re-key sweep: rekeyed=${r.rekey.rekeyed} lost=${r.rekey.lost} skipped=${r.rekey.skipped} kept=${r.rekey.kept} deleted=${r.purge.deleted} alreadyGone=${r.purge.alreadyGone} failed=${r.purge.failed} (${elapsedMs} ms)`;
}
