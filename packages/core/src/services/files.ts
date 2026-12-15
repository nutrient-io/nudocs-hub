// The `files` capability and Hub Files tab service (Milestone 6c, docs/ARCHITECTURE.md M6c, D30, H8,
// H11, H14): per-item files backed by org-scoped content-addressed blobs.
//
// Invariants:
// - Never hold a database transaction or connection across BlobStore calls:
//   `addArtifactFile` uses the three-phase `withUploads` pattern (check+reserve -> put ->
//   re-check+commit), and `getArtifactFile` fetches bytes between two short transactions
//   (locate -> get -> re-verify+audit).
// - Role symmetry: bridge operations (`files.add`, `files.list`, `files.get`) are
//   available from viewer up, never return uploader identity (`created_by_user_id`), and never
//   expose delete over the bridge. `files.list` touches only `artifact_files`.
// - Shared-blob media-type isolation: `artifact_files.media_type` is stored directly on each
//   file row; reads never trust `blobs.media_type`.
// - Deleting (`deleteArtifactFile`): Hub Files tab only (people in person, editor+). Acquires
//   the item row lock FIRST and checks rank AFTER the lock, then locks the storage key,
//   deletes the file row, removes the `blobs` row only when no `version_blobs`, `renditions`,
//   or other `artifact_files` row references it, and purges bytes after commit.
// - Lowering limits later never deletes existing files and never blocks lists, reads, or deletes.

import { and, asc, eq, gt, sql } from "drizzle-orm";
import { type Actor, type Principal, RANK, resolveActor } from "../access.js";
import { actorFields, Denial, deny, runAudited, writeAudit } from "../audit.js";
import { BlobNotFoundError, blobKey } from "../blobstore/index.js";
import type { Executor } from "../db/client.js";
import { artifactFiles, blobPurges, blobs, renditions, versionBlobs, versions } from "../db/schema.js";
import { ForbiddenError, InvalidError, NotFoundError } from "../errors.js";
import { newId } from "../ids.js";
import {
  BridgeAccessDenied,
  BridgeDeadlineError,
  BridgeError,
  type BridgeMethod,
  type BridgeModule,
  type BridgeScope,
} from "./bridge.js";
import { listCapabilityApprovals } from "./capabilities.js";
import {
  assertBytes,
  assertMediaType,
  type CoreDeps,
  currentActor,
  type ItemView,
  lockStorageKey,
  requireItem,
  toItemView,
} from "./common.js";
import { purgePendingBlobs } from "./purge.js";
import { digestsOf, withUploads } from "./uploads.js";

/** Limits for an item's files. */
export interface ArtifactFileLimits {
  /** Maximum size in bytes of a single stored file (default 10 MiB). */
  maxFileBytes: number;
  /** Maximum number of files stored on a single item (default 200). */
  maxFiles: number;
  /** Maximum sum of stored file bytes on a single item (default 100 MiB). */
  maxTotalBytes: number;
}

export const DEFAULT_FILES_LIMITS: Readonly<ArtifactFileLimits> = Object.freeze({
  maxFileBytes: 10 * 1024 * 1024,
  maxFiles: 200,
  maxTotalBytes: 100 * 1024 * 1024,
});

/** Default page size for `files.list` and `listArtifactFiles`. */
export const FILES_LIST_DEFAULT = 50;
/** Maximum page size for `files.list` and `listArtifactFiles`. */
export const FILES_LIST_MAX = 100;

const TOP_SEQ = Number.MAX_SAFE_INTEGER;
const FILE_NAME_MAX = 255;
const MEDIA_TYPE_MAX = 255;

// Lone UTF-16 surrogates, NUL/C0/DEL/C1 controls, Unicode line/paragraph separators, bidi controls, BOM.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const BIDI_OR_SEP = /[\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF/\\]/;
const MEDIA_SEP_OR_BOM = /[\u2028\u2029\uFEFF]/;
const STRICT_MEDIA_TYPE =
  /^[A-Za-z0-9][A-Za-z0-9.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9.+-]{0,126}(?: *; *[A-Za-z0-9.+-]+=(?:[A-Za-z0-9.!#$%&'*+^_`{|}~-]+|"[\x20-\x21\x23-\x5b\x5d-\x7e]*"))*$/;

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

const utf8 = (s: string) => Buffer.byteLength(s, "utf8");
const num = (v: unknown) => Number(v);

/** Metadata returned for a stored artifact file. Never carries uploader identity or blob digest. */
export interface ArtifactFileView {
  id: string;
  name: string;
  mediaType: string;
  size: number;
  createdAt: Date;
}

/** Stored file metadata together with its verified bytes. */
export interface ArtifactFileBytes extends ArtifactFileView {
  bytes: Uint8Array;
}

/** Paginated list of files for the Hub Files tab. */
export interface ArtifactFileListResult {
  files: ArtifactFileView[];
  nextCursor: string | null;
}

/** Facts passed to the capability gate (step 12) for bridge file calls. */
export interface ArtifactFileGateFacts {
  item: ItemView;
  approved: string[];
}

export interface AddArtifactFileAdmissionOptions {
  /** Capability gate built by the hub from capabilityStatus; throws BridgeError. */
  gate?: (facts: ArtifactFileGateFacts) => void;
  /** Declared byte length if known before buffering HTTP request body. */
  declaredSize?: number;
  /** Item file limits (defaults to DEFAULT_FILES_LIMITS). */
  limits?: Partial<ArtifactFileLimits>;
  /** Abort signal and deadline for bounded DB wait. */
  signal?: AbortSignal;
  deadline?: Date;
}

export interface AddArtifactFileAdmissionResult {
  item: ItemView;
  fileCount: number;
  totalBytes: number;
}

export interface AddArtifactFileInput {
  itemId: string;
  versionId: string;
  name: string;
  mediaType?: string;
  bytes: Uint8Array;
  /** Capability gate built by the hub from capabilityStatus; throws BridgeError. */
  gate?: (facts: ArtifactFileGateFacts) => void;
  /** Item file limits (defaults to DEFAULT_FILES_LIMITS). */
  limits?: Partial<ArtifactFileLimits>;
  /** Optional bridge metadata recorded on the allowed `artifact_file.add` audit row. */
  method?: string;
  renderId?: string;
  /** Abort signal and deadline enforced across DB and BlobStore.put. */
  signal?: AbortSignal;
  deadline?: Date;
}

export interface ListArtifactFilesOptions {
  cursor?: string;
  limit?: number;
}

export interface GetArtifactFileOptions {
  /**
   * "bridge": viewer+, requires `versionId`, html item, `gate`, maps missing file to
   * `BridgeError("not_found")` and access failure to `BridgeAccessDenied`.
   * "hub" (default): editor+, no capability gate (files outlive revocations), maps missing file
   * to `NotFoundError("file")` and audits denials as `artifact_file.read`.
   */
  mode?: "bridge" | "hub";
  /** Required in bridge mode: the version the render mounted. */
  versionId?: string;
  /** Capability gate for bridge mode (step 12). */
  gate?: (facts: ArtifactFileGateFacts) => void;
  /** Audit detail source label for hub downloads (e.g. "files_tab"). */
  source?: string;
  /** Audit detail method name for bridge calls (e.g. "files.get"). */
  method?: string;
  /** Audit detail render id for bridge calls. */
  renderId?: string;
  /** Abort signal and deadline enforced across DB and BlobStore.get. */
  signal?: AbortSignal;
  deadline?: Date;
}

export interface DeleteArtifactFileResult {
  deleted: true;
  fileId: string;
  blobPurged: boolean;
  bytesDeleted: number;
  purgesPending: number;
}

// ---- Validation & cursors --------------------------------------------------------------------

/**
 * Validates a stored file's name: 1–255 characters, valid UTF-16, no control/bidi/separator
 * characters or BOM, no `/` or `\`, not `.` or `..`, and no `..` traversal sequence.
 */
export function validateArtifactFileName(name: unknown): string {
  if (typeof name !== "string") throw new InvalidError("file name must be a string");
  if (name.length < 1 || name.length > FILE_NAME_MAX) {
    throw new InvalidError(`file name must be between 1 and ${FILE_NAME_MAX} characters`);
  }
  if (name.trim().length === 0) throw new InvalidError("file name must not be blank");
  if (LONE_SURROGATE.test(name)) throw new InvalidError("file name must be valid UTF-16");
  if (hasControlChar(name) || BIDI_OR_SEP.test(name)) {
    throw new InvalidError("file name contains forbidden characters");
  }
  if (name === "." || name === ".." || name.includes("..")) {
    throw new InvalidError("file name must not contain path traversal segments");
  }
  return name;
}

/**
 * Validates an optional file media type. Omitting it defaults to `application/octet-stream`;
 * otherwise requires a strict `type/subtype` (with optional safe parameters) free of control
 * characters and CR/LF.
 */
export function validateArtifactFileMediaType(mediaType: unknown): string {
  if (mediaType === undefined) return "application/octet-stream";
  if (typeof mediaType !== "string") throw new InvalidError("mediaType must be a string");
  if (mediaType.length < 3 || mediaType.length > MEDIA_TYPE_MAX) {
    throw new InvalidError(`mediaType must be between 3 and ${MEDIA_TYPE_MAX} characters`);
  }
  if (LONE_SURROGATE.test(mediaType) || hasControlChar(mediaType) || MEDIA_SEP_OR_BOM.test(mediaType)) {
    throw new InvalidError("mediaType contains forbidden characters");
  }
  if (!STRICT_MEDIA_TYPE.test(mediaType)) {
    throw new InvalidError("mediaType must look like type/subtype");
  }
  assertMediaType(mediaType);
  return mediaType;
}

function resolveLimits(partial?: Partial<ArtifactFileLimits>): ArtifactFileLimits {
  const maxFileBytes = partial?.maxFileBytes ?? DEFAULT_FILES_LIMITS.maxFileBytes;
  const maxFiles = partial?.maxFiles ?? DEFAULT_FILES_LIMITS.maxFiles;
  const maxTotalBytes = partial?.maxTotalBytes ?? DEFAULT_FILES_LIMITS.maxTotalBytes;
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 0) {
    throw new RangeError("maxFileBytes must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(maxFiles) || maxFiles < 0) {
    throw new RangeError("maxFiles must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(maxTotalBytes) || maxTotalBytes < 0) {
    throw new RangeError("maxTotalBytes must be a non-negative safe integer");
  }
  return { maxFileBytes, maxFiles, maxTotalBytes };
}

/** Encodes a monotonic file commit sequence number as an opaque base64url cursor. */
export function encodeArtifactFileCursor(seq: number): string {
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw new RangeError("file cursor seq must be a positive safe integer");
  }
  return Buffer.from(JSON.stringify(["af", seq]), "utf8").toString("base64url");
}

/** Decodes an opaque file list cursor into its positive commit sequence number. */
export function decodeArtifactFileCursor(cursor: string): number {
  try {
    if (typeof cursor !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(cursor)) {
      throw new Error("format");
    }
    const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      parsed[0] === "af" &&
      typeof parsed[1] === "number" &&
      Number.isSafeInteger(parsed[1]) &&
      parsed[1] >= 1
    ) {
      return parsed[1];
    }
  } catch {}
  throw new InvalidError("invalid cursor");
}

// ---- Deadline & Postgres timeout helpers -----------------------------------------------------

function pgCode(err: unknown): string | undefined {
  for (let e = err as { code?: unknown; cause?: unknown } | undefined, i = 0; e && i < 5; i++) {
    if (typeof e.code === "string" && /^[0-9A-Z]{5}$/.test(e.code)) return e.code;
    e = e.cause as typeof e;
  }
  return undefined;
}

function assertNotTimedOut(signal: AbortSignal | undefined, deadline: Date | undefined): number | undefined {
  if (signal?.aborted) throw new BridgeDeadlineError();
  if (!deadline) return undefined;
  const left = deadline.getTime() - Date.now();
  if (left <= 0) throw new BridgeDeadlineError();
  return left;
}

async function applyTxTimeouts(
  tx: Executor,
  deps: CoreDeps,
  signal: AbortSignal | undefined,
  deadline: Date | undefined,
): Promise<void> {
  const left = assertNotTimedOut(signal, deadline);
  if (left === undefined) return;
  const ms = String(Math.max(1, Math.ceil(left)));
  const statementMs = String(deps.hooks?.bridgeStatementTimeoutMs ?? ms);
  const lockMs = String(deps.hooks?.bridgeLockTimeoutMs ?? ms);
  await tx.execute(
    sql`SELECT set_config('statement_timeout', ${statementMs}, true), set_config('lock_timeout', ${lockMs}, true)`,
  );
}

/** Combines an optional AbortSignal and optional deadline into one signal that aborts when either fires. */
function linkSignalAndDeadline(
  signal: AbortSignal | undefined,
  deadline: Date | undefined,
): { signal: AbortSignal | undefined; cleanup: () => void } {
  if (!signal && !deadline) return { signal: undefined, cleanup: () => {} };
  const ac = new AbortController();
  const onAbort = () => {
    if (!ac.signal.aborted) ac.abort(new BridgeDeadlineError());
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (signal?.aborted) {
    onAbort();
  } else if (signal) {
    signal.addEventListener("abort", onAbort, { once: true });
  }
  if (!ac.signal.aborted && deadline) {
    const left = deadline.getTime() - Date.now();
    if (left <= 0) {
      onAbort();
    } else {
      timer = setTimeout(onAbort, left);
      timer.unref?.();
    }
  }
  return {
    signal: ac.signal,
    cleanup: () => {
      if (timer !== undefined) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    },
  };
}

/** Races a BlobStore.get promise against an AbortSignal without leaving unhandled rejections. */
function getOrStop(get: Promise<Uint8Array>, signal: AbortSignal | undefined): Promise<Uint8Array> {
  if (!signal) return get;
  get.catch(() => {});
  return new Promise<Uint8Array>((resolve, reject) => {
    const onAbort = () => reject(new BridgeDeadlineError());
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    get.then(
      (bytes) => {
        signal.removeEventListener("abort", onAbort);
        resolve(bytes);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

// ---- Shared DB queries -----------------------------------------------------------------------

async function readItemFileStats(
  tx: Executor,
  itemId: string,
): Promise<{ count: number; totalBytes: number; currentSeq: number }> {
  const [counts] = (await tx.execute(sql`
    SELECT count(*)::int AS count, coalesce(sum(size), 0)::bigint AS bytes
    FROM artifact_files
    WHERE item_id = ${itemId}
  `)) as unknown as { count: number; bytes: string | number }[];
  const [rev] = (await tx.execute(sql`
    SELECT seq FROM artifact_file_revisions WHERE item_id = ${itemId}
  `)) as unknown as { seq: string | number }[];
  return {
    count: num(counts?.count ?? 0),
    totalBytes: num(counts?.bytes ?? 0),
    currentSeq: rev ? num(rev.seq) : 0,
  };
}

async function assertVersionOfItem(
  tx: Executor,
  actor: Actor,
  action: "artifact_file.add" | "artifact_file.read",
  orgId: string,
  itemId: string,
  versionId: string,
): Promise<void> {
  const [version] = await tx
    .select({ id: versions.id })
    .from(versions)
    .where(and(eq(versions.id, versionId), eq(versions.itemId, itemId), eq(versions.orgId, orgId)));
  if (!version) {
    throw deny(actor, action, new NotFoundError("item"), "not_found", { itemId });
  }
}

// ---- Admission precheck (before buffering HTTP upload bodies) --------------------------------

/**
 * Read-only admission precheck before buffering an upload body. Checks item access (`RANK.viewer`),
 * version ownership, `item.kind === "html"`, capability gate, and per-file / per-item limits
 * (when `declaredSize` is provided, rejects oversized files or total-bytes overflow before reading
 * the body). Never writes and never takes a lock.
 */
export async function checkAddArtifactFileAdmission(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  versionId: string,
  opts: AddArtifactFileAdmissionOptions = {},
): Promise<AddArtifactFileAdmissionResult> {
  if (
    opts.declaredSize !== undefined &&
    (typeof opts.declaredSize !== "number" ||
      !Number.isSafeInteger(opts.declaredSize) ||
      opts.declaredSize < 0)
  ) {
    throw new BridgeError("invalid_params");
  }
  const limits = resolveLimits(opts.limits);
  assertNotTimedOut(opts.signal, opts.deadline);
  const actor = await resolveActor(deps.db, principal);

  try {
    return await deps.db.transaction(
      async (tx) => {
        await applyTxTimeouts(tx, deps, opts.signal, opts.deadline);
        const { item, rank, meta } = await requireItem(tx, actor, "artifact_file.add", itemId, RANK.viewer, {
          lock: false,
        });
        await assertVersionOfItem(tx, actor, "artifact_file.add", item.orgId, item.id, versionId);
        if (item.kind !== "html") throw new BridgeError("invalid_params");
        const view = toItemView(item, rank, meta);
        const approved = await listCapabilityApprovals(tx, item.id);
        opts.gate?.({ item: view, approved });
        if (opts.declaredSize !== undefined && opts.declaredSize > limits.maxFileBytes) {
          throw new BridgeError("too_large");
        }
        const stats = await readItemFileStats(tx, item.id);
        if (stats.currentSeq >= TOP_SEQ) throw new BridgeError("limit_reached", "number");
        if (stats.count + 1 > limits.maxFiles) throw new BridgeError("limit_reached", "files");
        if (opts.declaredSize !== undefined && stats.totalBytes + opts.declaredSize > limits.maxTotalBytes) {
          throw new BridgeError("limit_reached", "file_bytes");
        }
        assertNotTimedOut(opts.signal, opts.deadline);
        return { item: view, fileCount: stats.count, totalBytes: stats.totalBytes };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  } catch (err) {
    if (err instanceof Denial) throw new BridgeAccessDenied(err.audit.reason ?? "not_found");
    const code = pgCode(err);
    if (code === "57014" || code === "55P03") throw new BridgeDeadlineError(err);
    throw err;
  }
}

// ---- addArtifactFile -------------------------------------------------------------------------

/**
 * Stores a file on an HTML item using the three-phase `withUploads` pattern (no DB transaction is
 * ever held across `BlobStore.put`). Checks access, version, capability gate, and limits under the
 * item row lock BEFORE upload and re-checks them under the item row lock AFTER upload. Returns
 * file metadata with ZERO uploader identity and ZERO digest.
 */
export async function addArtifactFile(
  deps: CoreDeps,
  principal: Principal,
  input: AddArtifactFileInput,
): Promise<ArtifactFileView> {
  assertBytes(input.bytes);
  const name = validateArtifactFileName(input.name);
  const mediaType = validateArtifactFileMediaType(input.mediaType);
  const limits = resolveLimits(input.limits);

  assertNotTimedOut(input.signal, input.deadline);
  const actor = await resolveActor(deps.db, principal);

  const { signal: combinedSignal, cleanup } = linkSignalAndDeadline(input.signal, input.deadline);
  const stop = () => {
    assertNotTimedOut(combinedSignal, input.deadline);
  };

  try {
    return await withUploads(deps, {
      operation: "artifact_file.add",
      digests: input.bytes.byteLength <= limits.maxFileBytes ? digestsOf([input.bytes]) : new Map(),
      ...(combinedSignal ? { signal: combinedSignal, stop } : {}),
      async check(tx) {
        await applyTxTimeouts(tx, deps, combinedSignal, input.deadline);
        let loaded: Awaited<ReturnType<typeof requireItem>>;
        try {
          loaded = await requireItem(tx, actor, "artifact_file.add", input.itemId, RANK.viewer, {
            lock: true,
          });
          await assertVersionOfItem(
            tx,
            actor,
            "artifact_file.add",
            loaded.item.orgId,
            loaded.item.id,
            input.versionId,
          );
        } catch (err) {
          // Convert Denial before it reaches withUploads' runAudited so bridge denials are never
          // written as unbounded `artifact_file.add` rows and instead flow to the hub's
          // deduplicated `bridge.call` denial handler.
          if (err instanceof Denial) throw new BridgeAccessDenied(err.audit.reason ?? "not_found");
          throw err;
        }
        const { item, rank, meta } = loaded;
        if (item.kind !== "html") throw new BridgeError("invalid_params");
        const view = toItemView(item, rank, meta);
        const approved = await listCapabilityApprovals(tx, item.id);
        input.gate?.({ item: view, approved });
        if (input.bytes.byteLength > limits.maxFileBytes) throw new BridgeError("too_large");
        const stats = await readItemFileStats(tx, item.id);
        if (stats.currentSeq >= TOP_SEQ) throw new BridgeError("limit_reached", "number");
        if (stats.count + 1 > limits.maxFiles) throw new BridgeError("limit_reached", "files");
        if (stats.totalBytes + input.bytes.byteLength > limits.maxTotalBytes) {
          throw new BridgeError("limit_reached", "file_bytes");
        }
        return {
          ctx: { item },
          orgId: item.orgId,
          blobs: [{ role: "file", bytes: input.bytes, mediaType }],
        };
      },
      async commit(tx, { item }, bindings) {
        const sha256 = bindings[0]?.sha256;
        if (!sha256) throw new Error("missing uploaded blob binding");
        const [rev] = (await tx.execute(sql`
          INSERT INTO artifact_file_revisions (org_id, item_id, seq)
          VALUES (${item.orgId}, ${item.id}, 1)
          ON CONFLICT (item_id) DO UPDATE SET seq = artifact_file_revisions.seq + 1
          RETURNING seq
        `)) as unknown as { seq: string | number }[];
        const seq = num(rev?.seq);
        if (!Number.isSafeInteger(seq) || seq < 1) throw new Error("failed to allocate file seq");
        const id = newId("artifactFile");
        const [inserted] = await tx
          .insert(artifactFiles)
          .values({
            id,
            orgId: item.orgId,
            itemId: item.id,
            seq,
            name,
            mediaType,
            blobSha256: sha256,
            size: input.bytes.byteLength,
            createdByUserId: actor.userId,
          })
          .returning({
            id: artifactFiles.id,
            name: artifactFiles.name,
            mediaType: artifactFiles.mediaType,
            size: artifactFiles.size,
            createdAt: artifactFiles.createdAt,
          });
        if (!inserted) throw new Error("inserted artifact file vanished");
        await writeAudit(tx, {
          ...actorFields(actor),
          action: "artifact_file.add",
          outcome: "allowed",
          itemId: item.id,
          versionId: input.versionId,
          detail: {
            fileId: id,
            name,
            mediaType,
            size: input.bytes.byteLength,
            sha256,
            ...(input.method ? { method: input.method } : {}),
            ...(input.renderId ? { renderId: input.renderId } : {}),
          },
        });
        return {
          id: inserted.id,
          name: inserted.name,
          mediaType: inserted.mediaType,
          size: inserted.size,
          createdAt: inserted.createdAt,
        };
      },
    });
  } catch (err) {
    const code = pgCode(err);
    if (code === "57014" || code === "55P03") throw new BridgeDeadlineError(err);
    throw err;
  } finally {
    cleanup();
  }
}

// ---- listArtifactFiles (Hub Files tab) -------------------------------------------------------

/**
 * Lists an item's stored files in commit order (`seq ASC`) with keyset pagination for the Hub
 * Files tab. Requires editor or owner. Independent of whether `files` is currently declared or
 * approved (stored files outlive revocations). Never exposes uploader identity or blob digests.
 * Denials are audited under `artifact_file.list`; allowed lists write no audit row.
 */
export async function listArtifactFiles(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  opts: ListArtifactFilesOptions = {},
): Promise<ArtifactFileListResult> {
  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    const { item } = await requireItem(tx, actor, "artifact_file.list", itemId, RANK.editor, {
      lock: false,
    });
    const limit = opts.limit ?? FILES_LIST_DEFAULT;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > FILES_LIST_MAX) {
      throw new InvalidError(`limit must be an integer from 1 to ${FILES_LIST_MAX}`);
    }
    const afterSeq = opts.cursor !== undefined ? decodeArtifactFileCursor(opts.cursor) : null;
    const rows = await tx
      .select({
        id: artifactFiles.id,
        seq: artifactFiles.seq,
        name: artifactFiles.name,
        mediaType: artifactFiles.mediaType,
        size: artifactFiles.size,
        createdAt: artifactFiles.createdAt,
      })
      .from(artifactFiles)
      .where(
        and(
          eq(artifactFiles.orgId, item.orgId),
          eq(artifactFiles.itemId, item.id),
          afterSeq !== null ? gt(artifactFiles.seq, afterSeq) : undefined,
        ),
      )
      .orderBy(asc(artifactFiles.seq))
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    return {
      files: page.map((r) => ({
        id: r.id,
        name: r.name,
        mediaType: r.mediaType,
        size: r.size,
        createdAt: r.createdAt,
      })),
      nextCursor: hasMore && last ? encodeArtifactFileCursor(last.seq) : null,
    };
  });
}

// ---- getArtifactFile (bridge + Hub Files tab) ------------------------------------------------

interface LocatedFile {
  orgId: string;
  itemId: string;
  id: string;
  name: string;
  mediaType: string;
  size: number;
  createdAt: Date;
  sha256: string;
  blobSize: number;
}

/**
 * Reads a stored file's metadata and bytes without holding a DB transaction across `BlobStore.get`.
 *
 * Three steps:
 * 1. Short read-only Repeatable Read tx: verifies access, optional bridge version/html/gate, and
 *    looks up the `artifact_files` row (taking `media_type` from `artifact_files`, never `blobs`).
 * 2. Outside any DB tx: fetches bytes from `BlobStore.get`, raced against `signal` / `deadline`.
 *    If `BlobNotFoundError` occurs (concurrent delete + purge), re-checks DB in a short tx to
 *    distinguish deleted item/lost access (item 404) vs revoked capability vs deleted file
 *    (`not_found`) vs genuine missing bytes (rethrows `BlobNotFoundError`).
 * 3. Short Repeatable Read tx after bytes are in hand: re-verifies access, capability, and that
 *    the `artifact_files` row still exists (concurrent delete -> `not_found`, writing NO allowed
 *    audit row!), then writes the allowed `artifact_file.read` audit row.
 *
 * Never rejects existing files if `ARTIFACT_FILES_MAX_FILE_BYTES` was lowered after storage.
 */
export async function getArtifactFile(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  fileId: string,
  opts: GetArtifactFileOptions = {},
): Promise<ArtifactFileBytes> {
  const mode = opts.mode ?? "hub";
  const minRank = mode === "bridge" ? RANK.viewer : RANK.editor;
  const missingFileError = () =>
    mode === "bridge" ? new BridgeError("not_found") : new NotFoundError("file");

  assertNotTimedOut(opts.signal, opts.deadline);
  const actor = await resolveActor(deps.db, principal);

  const { signal: combinedSignal, cleanup } = linkSignalAndDeadline(opts.signal, opts.deadline);

  const verifyInTx = async (tx: Executor, who: Actor): Promise<LocatedFile> => {
    await applyTxTimeouts(tx, deps, combinedSignal, opts.deadline);
    const { item, rank, meta } = await requireItem(tx, who, "artifact_file.read", itemId, minRank, {
      lock: false,
    });
    if (mode === "bridge") {
      if (!opts.versionId) throw new BridgeError("invalid_params");
      await assertVersionOfItem(tx, who, "artifact_file.read", item.orgId, item.id, opts.versionId);
      if (item.kind !== "html") throw new BridgeError("invalid_params");
      const approved = await listCapabilityApprovals(tx, item.id);
      opts.gate?.({ item: toItemView(item, rank, meta), approved });
    }
    const [row] = await tx
      .select({
        id: artifactFiles.id,
        name: artifactFiles.name,
        mediaType: artifactFiles.mediaType,
        size: artifactFiles.size,
        createdAt: artifactFiles.createdAt,
        sha256: artifactFiles.blobSha256,
        blobSize: blobs.size,
      })
      .from(artifactFiles)
      .innerJoin(blobs, and(eq(blobs.orgId, artifactFiles.orgId), eq(blobs.sha256, artifactFiles.blobSha256)))
      .where(
        and(
          eq(artifactFiles.id, fileId),
          eq(artifactFiles.orgId, item.orgId),
          eq(artifactFiles.itemId, item.id),
        ),
      );
    if (!row) throw missingFileError();
    return {
      orgId: item.orgId,
      itemId: item.id,
      id: row.id,
      name: row.name,
      mediaType: row.mediaType,
      size: row.size,
      createdAt: row.createdAt,
      sha256: row.sha256,
      blobSize: row.blobSize,
    };
  };

  const runReadTx = async <T>(
    fn: (tx: Executor) => Promise<T>,
    accessMode: "read only" | "read write",
  ): Promise<T> => {
    try {
      if (mode === "bridge") {
        return await deps.db.transaction(
          fn,
          accessMode === "read only"
            ? { isolationLevel: "repeatable read", accessMode: "read only" }
            : { isolationLevel: "repeatable read" },
        );
      }
      return await runAudited(deps.db, fn, { isolationLevel: "repeatable read" });
    } catch (err) {
      if (err instanceof Denial) {
        if (mode === "bridge") throw new BridgeAccessDenied(err.audit.reason ?? "not_found");
        throw err.publicError;
      }
      const code = pgCode(err);
      if (code === "57014" || code === "55P03") throw new BridgeDeadlineError(err);
      throw err;
    }
  };

  try {
    // Step 1: verify access + capability and locate file row (short read-only tx).
    const located = await runReadTx((tx) => verifyInTx(tx, actor), "read only");

    // Step 2: read bytes from BlobStore outside any DB tx.
    assertNotTimedOut(combinedSignal, opts.deadline);
    let bytes: Uint8Array;
    try {
      bytes = await getOrStop(
        deps.blobs.get({ namespace: located.orgId, sha256: located.sha256, size: located.blobSize }),
        combinedSignal,
      );
    } catch (err) {
      if (err instanceof BlobNotFoundError) {
        // Distinguish concurrent item delete / lost access / revoked capability / deleted file
        // from genuine missing bytes in object storage.
        const nowActor = actor.tokenId
          ? await currentActor(deps, actor, "artifact_file.read", itemId).catch(async (e) => {
              if (e instanceof Denial) {
                if (mode === "bridge") throw new BridgeAccessDenied(e.audit.reason ?? "not_found");
                await writeAudit(deps.db, e.audit);
                throw e.publicError;
              }
              throw e;
            })
          : actor;
        await runReadTx((tx) => verifyInTx(tx, nowActor), "read only");
      }
      throw err;
    }

    // Step 3: re-verify access, capability, and file row existence AFTER bytes are in hand,
    // then commit the allowed `artifact_file.read` audit row.
    assertNotTimedOut(combinedSignal, opts.deadline);
    const nowActor = actor.tokenId
      ? await currentActor(deps, actor, "artifact_file.read", itemId).catch(async (e) => {
          if (e instanceof Denial) {
            if (mode === "bridge") throw new BridgeAccessDenied(e.audit.reason ?? "not_found");
            await writeAudit(deps.db, e.audit);
            throw e.publicError;
          }
          throw e;
        })
      : actor;
    await runReadTx(async (tx) => {
      const confirmed = await verifyInTx(tx, nowActor);
      await writeAudit(tx, {
        ...actorFields(nowActor),
        action: "artifact_file.read",
        outcome: "allowed",
        itemId: confirmed.itemId,
        versionId: opts.versionId ?? null,
        detail: {
          fileId: confirmed.id,
          name: confirmed.name,
          size: confirmed.size,
          ...(opts.method ? { method: opts.method } : { source: opts.source ?? "hub" }),
          ...(opts.renderId ? { renderId: opts.renderId } : {}),
        },
      });
      assertNotTimedOut(combinedSignal, opts.deadline);
    }, "read write");

    return {
      id: located.id,
      name: located.name,
      mediaType: located.mediaType,
      size: located.size,
      createdAt: located.createdAt,
      bytes,
    };
  } finally {
    cleanup();
  }
}

// ---- deleteArtifactFile (Hub Files tab ONLY — never over the bridge) -------------------------

/**
 * Deletes one stored file from an item (Hub Files tab ONLY — never exposed over the bridge per
 * D30 role symmetry). Refuses agent tokens in person, locks the item row FIRST and checks editor+
 * rank AFTER the lock, takes the storage-key advisory lock, deletes the `artifact_files`
 * row, deletes the `blobs` row only if no `version_blobs`, `renditions`, or other `artifact_files`
 * row references it, queues `blob_purges`, and purges bytes outside the DB transaction.
 */
export async function deleteArtifactFile(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  fileId: string,
): Promise<DeleteArtifactFileResult> {
  const actor = await resolveActor(deps.db, principal);
  if (actor.agentKind !== null) {
    return runAudited(deps.db, async () => {
      throw deny(
        actor,
        "artifact_file.delete",
        new ForbiddenError("only a person, signed in in person, can delete an item's files"),
        "person_only",
        { itemId },
      );
    });
  }

  const deleted = await runAudited(deps.db, async (tx) => {
    // Lock item row FIRST, then verify editor/owner rank AFTER the lock.
    const { item } = await requireItem(tx, actor, "artifact_file.delete", itemId, RANK.editor, {
      lock: true,
    });
    const [file] = await tx
      .select({
        id: artifactFiles.id,
        name: artifactFiles.name,
        size: artifactFiles.size,
        blobSha256: artifactFiles.blobSha256,
      })
      .from(artifactFiles)
      .where(
        and(
          eq(artifactFiles.id, fileId),
          eq(artifactFiles.orgId, item.orgId),
          eq(artifactFiles.itemId, item.id),
        ),
      );
    if (!file) throw new NotFoundError("file");

    // Global lock order: item row first, then storage key(s) in sorted order.
    const storageKey = blobKey({ namespace: item.orgId, sha256: file.blobSha256 });
    await lockStorageKey(tx, storageKey);

    await tx
      .delete(artifactFiles)
      .where(and(eq(artifactFiles.id, file.id), eq(artifactFiles.orgId, item.orgId)));

    const purged = await tx
      .delete(blobs)
      .where(
        and(
          eq(blobs.orgId, item.orgId),
          eq(blobs.sha256, file.blobSha256),
          sql`NOT EXISTS (SELECT 1 FROM ${versionBlobs} WHERE ${versionBlobs.orgId} = ${blobs.orgId} AND ${versionBlobs.blobSha256} = ${blobs.sha256})`,
          sql`NOT EXISTS (SELECT 1 FROM ${renditions} WHERE ${renditions.orgId} = ${blobs.orgId} AND ${renditions.blobSha256} = ${blobs.sha256})`,
          sql`NOT EXISTS (SELECT 1 FROM ${artifactFiles} WHERE ${artifactFiles.orgId} = ${blobs.orgId} AND ${artifactFiles.blobSha256} = ${blobs.sha256})`,
        ),
      )
      .returning({ sha256: blobs.sha256, storageKey: blobs.storageKey });

    const purgeIds = purged.map(() => newId("blobPurge"));
    if (purged.length > 0) {
      await tx.insert(blobPurges).values(
        purged.map((p, i) => ({
          id: purgeIds[i] as string,
          orgId: item.orgId,
          sha256: p.sha256,
          storageKey: p.storageKey,
        })),
      );
    }

    await writeAudit(tx, {
      ...actorFields(actor),
      action: "artifact_file.delete",
      outcome: "allowed",
      itemId: item.id,
      detail: {
        fileId: file.id,
        name: file.name,
        size: file.size,
        sha256: file.blobSha256,
        blobPurged: purged.length > 0,
      },
    });
    await deps.hooks?.beforeCommit?.("artifact_file.delete");
    return { fileId: file.id, blobPurged: purged.length > 0, purgeIds };
  });

  // After commit: best-effort byte purge outside any DB transaction.
  let bytesDeleted = 0;
  let completed = 0;
  if (deleted.purgeIds.length > 0) {
    try {
      const r = await purgePendingBlobs(deps, {
        ids: deleted.purgeIds,
        limit: deleted.purgeIds.length,
      });
      bytesDeleted = r.bytesDeleted;
      completed = r.completed;
    } catch {
      // Left pending; a later scheduled purgePendingBlobs run completes it.
    }
  }

  return {
    deleted: true,
    fileId: deleted.fileId,
    blobPurged: deleted.blobPurged,
    bytesDeleted,
    purgesPending: deleted.purgeIds.length - completed,
  };
}

// ---- Bridge module (`files.list`) ------------------------------------------------------------

interface FilesListBridgeParams {
  afterSeq: number | null;
  limit: number;
}

const invalidBridgeParams = () => new BridgeError("invalid_params");

const filesListMethod: BridgeMethod<FilesListBridgeParams> = {
  name: "files.list",
  writes: false,
  parse(params) {
    for (const k of Object.keys(params)) {
      if (k !== "cursor" && k !== "limit") throw invalidBridgeParams();
    }
    let afterSeq: number | null = null;
    if (Object.hasOwn(params, "cursor")) {
      if (typeof params.cursor !== "string") throw invalidBridgeParams();
      try {
        afterSeq = decodeArtifactFileCursor(params.cursor);
      } catch {
        throw invalidBridgeParams();
      }
    }
    let limit = FILES_LIST_DEFAULT;
    if (Object.hasOwn(params, "limit")) {
      if (
        typeof params.limit !== "number" ||
        !Number.isSafeInteger(params.limit) ||
        params.limit < 1 ||
        params.limit > FILES_LIST_MAX
      ) {
        throw invalidBridgeParams();
      }
      limit = params.limit;
    }
    return { afterSeq, limit };
  },
  async run(tx, scope: BridgeScope, { afterSeq, limit }) {
    // Touches ONLY `artifact_files`, using strictly `{ orgId, itemId, limits }` from BridgeScope.
    // Never selects or returns `created_by_user_id` or `blob_sha256`.
    const found = (await tx.execute(sql`
      SELECT id, seq, name, media_type, size, created_at
      FROM artifact_files
      WHERE org_id = ${scope.orgId}
        AND item_id = ${scope.itemId}
        ${afterSeq === null ? sql`` : sql`AND seq > ${afterSeq}`}
      ORDER BY seq ASC
      LIMIT ${limit + 1}
    `)) as unknown as {
      id: string;
      seq: string | number;
      name: string;
      media_type: string;
      size: number;
      created_at: Date | string;
    }[];

    const head = utf8('{"ok":true,"result":{"files":[');
    const tail = (next: string | null) => utf8(`],"next_cursor":${JSON.stringify(next)}}}`);
    const files: {
      id: string;
      name: string;
      media_type: string;
      size: number;
      created_at: string;
    }[] = [];
    let size = head;
    let complete = true;
    let lastSeq: number | null = null;

    for (let i = 0; i < found.length; i++) {
      const r = found[i];
      if (!r) break;
      if (i === limit) {
        complete = false;
        break;
      }
      const seq = num(r.seq);
      const createdAt =
        r.created_at instanceof Date
          ? r.created_at.toISOString()
          : new Date(String(r.created_at)).toISOString();
      const entry = {
        id: String(r.id),
        name: String(r.name),
        media_type: String(r.media_type),
        size: num(r.size),
        created_at: createdAt,
      };
      const last = i === found.length - 1;
      const nextCursorIfStopped = last ? null : encodeArtifactFileCursor(seq);
      const grown = size + (files.length > 0 ? 1 : 0) + utf8(JSON.stringify(entry));
      // Always include at least one entry when a file matches, staying within maxAnswerBytes.
      if (files.length > 0 && grown + tail(nextCursorIfStopped) > scope.limits.maxAnswerBytes) {
        complete = false;
        break;
      }
      files.push(entry);
      lastSeq = seq;
      size = grown;
    }

    return {
      result: {
        files,
        next_cursor: complete || lastSeq === null ? null : encodeArtifactFileCursor(lastSeq),
      },
    };
  },
};

/**
 * The `files` capability bridge module (exports `files.list` for `runBridgeMethod`).
 * `files.add` and `files.get` run outside DB transactions via `addArtifactFile` / `getArtifactFile`
 * so `BlobStore` calls never hold a DB connection.
 */
export const filesBridgeModule: BridgeModule = Object.freeze({
  capability: "files",
  methods: Object.freeze([filesListMethod]) as readonly BridgeMethod[],
});
