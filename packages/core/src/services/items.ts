import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import {
  type Actor,
  type Principal,
  RANK,
  resolveActor,
  roleRankSql,
  scopeCap,
  shareDenialReason,
  visibleItemWhere,
} from "../access.js";
import { type AuditAction, actorFields, deny, runAudited, writeAudit } from "../audit.js";
import { blobKey } from "../blobstore/index.js";
import type { Executor } from "../db/client.js";
import {
  agents,
  artifactFileRevisions,
  artifactFiles,
  artifactState,
  artifactStateRevisions,
  blobPurges,
  blobs,
  capabilityGrants,
  collections,
  comments,
  commentThreads,
  grants,
  guestInvites,
  itemCollections,
  items,
  renditions,
  slackInboundQueue,
  users,
  versionAlertMutes,
  versionAlerts,
  versionApprovals,
  versionBlobs,
  versions,
} from "../db/schema.js";
import {
  ConflictError,
  DataClassNotEnabledError,
  DocxEditConflictError,
  ForbiddenError,
  InvalidError,
  NotFoundError,
  TooLargeError,
} from "../errors.js";
import { newId, normalizeId } from "../ids.js";
import {
  CAPABILITIES_ROLE,
  capabilitiesBlob,
  listCapabilityApprovals,
  normalizeCapabilities,
} from "./capabilities.js";
import { listCollectionsForItems } from "./collections.js";
import { countThreads } from "./comments.js";
import {
  assertBytes,
  assertMediaType,
  BLOB_ROLE_PATTERN,
  type CoreDeps,
  type ItemMeta,
  type ItemRow,
  type ItemView,
  itemCurrentVersionJoin,
  itemMetaColumns,
  itemOwnerJoin,
  lockStorageKey,
  requireCurrentAccess,
  requireItem,
  requireTokenUnexpiredNow,
  toItemView,
} from "./common.js";
import {
  decodeCursor,
  decodeSortCursor,
  encodeCursor,
  encodeSortCursor,
  ITEM_SORT_KEYS,
  type ItemSortKey,
  pageSize,
  SORT_DIRS,
  type SortDir,
} from "./cursor.js";
import {
  applyGrantForEmail,
  applyGrantForUserId,
  applyLinkMode,
  assertGrantableRole,
  ensureInvitedUsersCanonicalOrderTx,
  type GrantableRole,
} from "./grants-tx.js";
import {
  assertPublishUploadUnexpiredTx,
  InvalidPublishUploadToken,
  type PublishUploadPolicy,
  recordPublishUpload,
  recordUpdateUpload,
  requirePublishUpload,
  requireUpdateUpload,
} from "./publish-uploads.js";
import { purgePendingBlobs } from "./purge.js";
import {
  assertAgentTokenUnexpiredTx,
  assertNoCanonicalRecipientConflicts,
  normalizeSharePeople,
  type ShareActorVerification,
  type SharePersonInput,
  type SharingUpdateResult,
  verifyActorCredentialTx,
} from "./sharing.js";
import { type BlobBinding, digestsOf, MAX_BLOBS_PER_OPERATION, withUploads } from "./uploads.js";
import { insertVersion } from "./versions-internal.js";
import { purgeViewerDocuments, requestItemViewerDocumentDeletes } from "./viewer-documents.js";
import { purgeEndedWorkingCopies, requestItemWorkingCopyEnds } from "./working-copies.js";

export const ITEM_KINDS = ["html", "pdf", "docx", "xlsx"] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];
export const ITEM_TITLE_MAX = 200;

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else return true;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/** Titles are 1–200 characters (code points) after trimming, valid Unicode with no NUL bytes. */
export function normalizeItemTitle(title: unknown): string {
  const t = typeof title === "string" ? title.trim() : "";
  const n = [...t].length;
  if (n < 1 || n > ITEM_TITLE_MAX) {
    throw new InvalidError(`title must be 1 to ${ITEM_TITLE_MAX} characters`);
  }
  if (t.includes("\0")) {
    throw new InvalidError("title cannot contain NUL bytes");
  }
  if (hasLoneSurrogate(t)) {
    throw new InvalidError("title must be valid Unicode");
  }
  return t;
}
/** Canonical media type for each item kind's `original` blob. Never taken from the shared `blobs` row. */
export const ITEM_MEDIA_TYPE: Record<ItemKind, string> = {
  html: "text/html",
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

/**
 * Canonical media type for one blob of a version, derived from `(itemKind, role)` so version reads
 * never trust the shared `blobs.media_type` row (which keeps only the first writer's upload hint
 * for a given `(org_id, sha256)`). Falls back to `storedMediaType` only for non-canonical roles.
 */
export function versionBlobMediaType(itemKind: ItemKind, role: string, storedMediaType: string): string {
  switch (role) {
    case "original":
      return ITEM_MEDIA_TYPE[itemKind];
    case CAPABILITIES_ROLE:
    case "instant_json":
      return "application/json";
    default:
      return storedMediaType;
  }
}

export const DATA_CLASSES = ["working", "confidential", "customer"] as const;
export type DataClass = (typeof DATA_CLASSES)[number];
/** `customer` stays off by default until enabled via `ALLOW_CUSTOMER_DATA_CLASS=1` (see docs/SECURITY-SIGNOFF.md). */
export const ENABLED_DATA_CLASSES: readonly DataClass[] = ["working", "confidential"];

export interface ExtraBlobInput {
  role: string;
  bytes: Uint8Array;
  mediaType: string;
}

/** Sharing applied in the same transaction as a publish. */
export interface PublishShareInput {
  /** People to grant by immutable Hub `userId` or by email. Which email domains are allowed is the caller's policy. */
  people?: SharePersonInput[];
  /** Sets link mode `organisation` with this role. */
  organisation?: GrantableRole;
  /** Optional caller domain policy enforced on resolved user emails inside the grant transaction. */
  assertShareableEmail?: (email: string) => void;
}

export interface PublishInput {
  kind: ItemKind;
  title: string;
  bytes: Uint8Array;
  mediaType: string;
  dataClass?: DataClass;
  message?: string;
  extraBlobs?: ExtraBlobInput[];
  /**
   * The bridge capabilities the version declares (html only). Left out declares
   * nothing, as does `[]`. Core normalises the names and stores the `capabilities` blob itself.
   */
  capabilities?: string[];
  /**
   * Optional sharing. Without it the item is private. With it, the actor must be allowed
   * to share (a person, or a delegated agent with the `share` scope); otherwise the publish is
   * refused before anything is created and audited as `item.publish` / `missing_scope:share`.
   */
  share?: PublishShareInput;
  /** Optional live session/token/flag policy re-verified in phase 3 before committing item & grants. */
  actorVerification?: ShareActorVerification;
}

export interface AddVersionInput {
  bytes: Uint8Array;
  mediaType: string;
  message?: string;
  parentVersionId?: string;
  /**
   * Optimistic concurrency precondition (W7, Section 9.8): when supplied, must equal the item's
   * `currentVersionId` (otherwise `409 stale_base`). Must be a non-empty trimmed string.
   */
  baseVersionId?: string;
  extraBlobs?: ExtraBlobInput[];
  /**
   * The bridge capabilities the new version declares (html only). Left out
   * means "inherit": the transaction that records the version, which holds the item row lock,
   * binds the current version's `capabilities` blob to it by digest (never a set read before
   * that lock). A list is what the version declares; `[]` clears.
   */
  capabilities?: string[] | "inherit";
  /** Optional live session/token/flag policy re-verified in phase 3 before locking the item & committing. */
  actorVerification?: ShareActorVerification;
}

export interface VersionBlobView {
  role: string;
  sha256: string;
  size: number;
  mediaType: string;
}

export interface VersionView {
  id: string;
  itemId: string;
  number: number;
  parentVersionId: string | null;
  authorUserId: string;
  /** The person who authored the version. */
  author: { email: string; name: string };
  actorAgentId: string | null;
  /** The agent that acted for the author, if any. */
  agent: { id: string; name: string } | null;
  message: string | null;
  createdAt: Date;
  blobs: VersionBlobView[];
}

/**
 * The caller's extra blobs, checked, followed by the declaration's blob that core makes from
 * `capabilities` (already normalised). The role `capabilities` is core's own: a caller's blob
 * under it is refused, so the declared set always comes from normalizeCapabilities.
 */
function validateExtraBlobs(
  extra: ExtraBlobInput[] | undefined,
  capabilities: readonly string[] = [],
): ExtraBlobInput[] {
  const declaration = capabilitiesBlob(capabilities);
  const list = [...(extra ?? []), ...(declaration ? [declaration] : [])];
  // The upload deadline is sized for this many puts (services/uploads.ts).
  if (list.length > MAX_BLOBS_PER_OPERATION - 1) {
    throw new InvalidError(`at most ${MAX_BLOBS_PER_OPERATION - 1} extra blob`);
  }
  const seen = new Set<string>(["original"]);
  for (const b of extra ?? []) {
    if (typeof b.role !== "string" || !BLOB_ROLE_PATTERN.test(b.role)) {
      throw new InvalidError("extra blob role must match ^[a-z][a-z0-9_]{0,63}$");
    }
    if (b.role === CAPABILITIES_ROLE) {
      throw new InvalidError("the capabilities blob is made by core: pass capabilities, not a blob");
    }
    if (seen.has(b.role)) throw new InvalidError(`duplicate blob role '${b.role}'`);
    seen.add(b.role);
    assertBytes(b.bytes, `extraBlobs.${b.role}.bytes`);
    assertMediaType(b.mediaType);
  }
  return list;
}

function validateMessage(message: unknown): string | null {
  if (message === undefined || message === null) return null;
  if (typeof message !== "string") throw new InvalidError("message must be a string");
  return message;
}

function currentVersionOf(item: ItemRow, meta: ItemMeta): { id: string; number: number } | null {
  return item.currentVersionId && meta.currentVersionNumber !== null
    ? { id: item.currentVersionId, number: meta.currentVersionNumber }
    : null;
}

function validateBaseVersionId(baseVersionId: unknown): string | undefined {
  if (baseVersionId === undefined) return undefined;
  if (typeof baseVersionId !== "string" || baseVersionId.trim().length === 0) {
    throw new InvalidError("baseVersionId must be a non-empty string");
  }
  return normalizeId(baseVersionId.trim(), "version") ?? baseVersionId.trim();
}

/** An item's versions (or one of them), oldest first, with their blobs. No access check: the caller's. */
export async function loadVersionViews(
  tx: Executor,
  itemId: string,
  versionId?: string,
): Promise<VersionView[]> {
  const rows = await tx
    .select({
      version: versions,
      itemKind: items.kind,
      authorEmail: users.email,
      authorName: users.displayName,
      agentName: agents.name,
    })
    .from(versions)
    .innerJoin(items, and(eq(items.orgId, versions.orgId), eq(items.id, versions.itemId)))
    .leftJoin(users, and(eq(users.orgId, versions.orgId), eq(users.id, versions.authorUserId)))
    .leftJoin(agents, and(eq(agents.orgId, versions.orgId), eq(agents.id, versions.actorAgentId)))
    .where(
      versionId ? and(eq(versions.itemId, itemId), eq(versions.id, versionId)) : eq(versions.itemId, itemId),
    )
    .orderBy(asc(versions.number));
  if (rows.length === 0) return [];
  const blobRows = await tx
    .select({
      versionId: versionBlobs.versionId,
      role: versionBlobs.role,
      sha256: versionBlobs.blobSha256,
      size: blobs.size,
      mediaType: blobs.mediaType,
    })
    .from(versionBlobs)
    .innerJoin(blobs, and(eq(blobs.orgId, versionBlobs.orgId), eq(blobs.sha256, versionBlobs.blobSha256)))
    .where(
      inArray(
        versionBlobs.versionId,
        rows.map((r) => r.version.id),
      ),
    )
    .orderBy(asc(versionBlobs.role));
  return rows.map(({ version: r, itemKind, authorEmail, authorName, agentName }) => ({
    id: r.id,
    itemId: r.itemId,
    number: r.number,
    parentVersionId: r.parentVersionId,
    authorUserId: r.authorUserId,
    author: { email: authorEmail ?? "", name: authorName ?? "" },
    actorAgentId: r.actorAgentId,
    agent: r.actorAgentId ? { id: r.actorAgentId, name: agentName ?? "" } : null,
    message: r.message,
    createdAt: r.createdAt,
    blobs: blobRows
      .filter((b) => b.versionId === r.id)
      .map((b) => ({
        role: b.role,
        sha256: b.sha256,
        size: b.size,
        mediaType: versionBlobMediaType(itemKind, b.role, b.mediaType),
      })),
  }));
}

export async function requireVersionView(
  tx: Executor,
  itemId: string,
  versionId: string,
): Promise<VersionView> {
  const [view] = await loadVersionViews(tx, itemId, versionId);
  if (!view) throw new NotFoundError("version");
  return view;
}

/**
 * Publishes a new item with version 1. Without `share` the item is private: no grants,
 * link_mode restricted. The owner is the person (for a delegated agent, the person it acts
 * for; the agent is recorded as actor on the version). `customer` data is refused.
 * With `share`, the grants and link mode are written in the same transaction through the
 * same helpers as updateSharing (audited `grant.set`, `user.invite`, `item.link_mode`), so
 * item, version and sharing commit or roll back together.
 *
 * Bytes are stored with upload reservations (services/uploads.ts): every check runs before
 * anything is uploaded (a refused publish uploads nothing), no transaction is open during the
 * upload, and the checks run again in the transaction that creates the item.
 */
export async function publishItem(
  deps: CoreDeps,
  principal: Principal,
  input: PublishInput,
  uploadTokenHash?: string,
  uploadPolicy?: PublishUploadPolicy,
): Promise<{ item: ItemView; version: VersionView; sharing: SharingUpdateResult | null }> {
  const actor = await resolveActor(deps.db, principal);
  const digests = digestsOf([input.bytes, ...extraBlobBytes(input.extraBlobs)]);
  return withUploads(deps, {
    operation: "item.publish",
    digests,
    async check(tx, phase) {
      if (uploadTokenHash) {
        const ticket = await requirePublishUpload(tx, uploadTokenHash, phase === 3, uploadPolicy);
        if (ticket.agentId !== actor.agentId || ticket.userId !== actor.userId) {
          throw new InvalidPublishUploadToken();
        }
        if (ticket.fileSize !== input.bytes.byteLength || ticket.fileSha256 !== digests.get(input.bytes)) {
          throw new InvalidError("uploaded file does not match the authorized size and SHA-256");
        }
        if (ticket.itemId && ticket.versionId) {
          throw new PublishUploadCompleted(ticket.itemId, ticket.versionId);
        }
      } else if (phase === 3) {
        // Inline publish (REST `POST /api/items` and MCP `publish_inline`) has no upload ticket:
        // re-verify live user session, `agent_tokens` flag, and bearer token under canonical lock
        // order BEFORE acquiring storage locks or writing the item and initial grants.
        const hasShare =
          input.share !== undefined &&
          ((input.share.people?.length ?? 0) > 0 || input.share.organisation !== undefined);
        await verifyActorCredentialTx(
          tx,
          actor,
          "item.publish",
          hasShare ? ["publish", "share"] : ["publish"],
          input.actorVerification,
        );
      }
      const ctx = await checkPublish(tx, actor, input, deps.allowCustomerDataClass === true);
      return {
        ctx,
        orgId: actor.orgId,
        blobs: [{ role: "original", bytes: input.bytes, mediaType: input.mediaType }, ...ctx.extra],
      };
    },
    async commit(tx, { share, title, dataClass, message, ownerUserId }, bindings) {
      const itemId = newId("item");
      await tx.insert(items).values({
        id: itemId,
        orgId: actor.orgId,
        kind: input.kind,
        title,
        ownerUserId,
        dataClass,
        linkMode: "restricted",
        linkRole: null,
      });
      const [itemRow] = await tx.select().from(items).where(eq(items.id, itemId));
      if (!itemRow) throw new Error("inserted item vanished");
      const v = await insertVersion(tx, itemRow, {
        authorUserId: ownerUserId,
        actorAgentId: actor.agentId,
        parentVersionId: null,
        message,
        bindings,
      });
      if (uploadTokenHash) await recordPublishUpload(tx, uploadTokenHash, itemId, v.id);
      await writeAudit(tx, {
        ...actorFields(actor),
        action: "item.publish",
        outcome: "allowed",
        itemId,
        versionId: v.id,
        detail: {
          kind: input.kind,
          dataClass,
          number: v.number,
          sha256: bindings[0]?.sha256,
          blobCount: bindings.length,
        },
      });
      let sharing: SharingUpdateResult | null = null;
      if (share) {
        const [row] = await tx.select().from(items).where(eq(items.id, itemId));
        const invitedEmails = await ensureInvitedUsersCanonicalOrderTx(
          tx,
          actor,
          row as ItemRow,
          share.people
            .filter((p): p is { email: string; role: GrantableRole } => "email" in p && p.email !== undefined)
            .map((p) => p.email),
          share.assertShareableEmail,
        );
        const granted: SharingUpdateResult["granted"] = [];
        for (const p of share.people) {
          if ("userId" in p && p.userId !== undefined) {
            granted.push(
              await applyGrantForUserId(tx, actor, row as ItemRow, {
                userId: p.userId,
                role: p.role,
                ...(share.assertShareableEmail ? { assertShareableEmail: share.assertShareableEmail } : {}),
              }),
            );
          } else {
            const r = await applyGrantForEmail(tx, actor, row as ItemRow, { email: p.email, role: p.role });
            granted.push({
              email: p.email,
              ...r,
              invited: r.invited || invitedEmails.has(p.email),
            });
          }
        }
        const link =
          share.organisation === undefined
            ? null
            : await applyLinkMode(tx, actor, row as ItemRow, {
                mode: "organisation",
                role: share.organisation,
              });
        sharing = { granted, removed: [], removedUserIds: [], link };
      }
      const [finalRow] = await tx
        .select({ item: items, ...itemMetaColumns })
        .from(items)
        .leftJoin(users, itemOwnerJoin)
        .leftJoin(versions, itemCurrentVersionJoin)
        .where(eq(items.id, itemId));
      if (!finalRow) throw new Error("published item vanished");
      // Final live-clock expiry check AFTER acquiring storage locks and writing item/grants so a
      // bearer or prepared upload ticket that expired while waiting on blocking locks rolls back atomically.
      if (uploadTokenHash) {
        await assertPublishUploadUnexpiredTx(tx, uploadTokenHash);
      } else {
        await assertAgentTokenUnexpiredTx(tx, actor, "item.publish", { itemId });
      }
      const { item: finalItem, ...finalMeta } = finalRow;
      // The caller's own role on the new item: owner for a person; for an agent, the cap from
      // its token scopes, the same value every later read reports.
      const rank = actor.agentKind === null ? RANK.owner : Math.min(RANK.owner, scopeCap(actor.scopes ?? []));
      return {
        item: toItemView(finalItem, rank, finalMeta),
        version: await requireVersionView(tx, itemId, v.id),
        sharing,
      };
    },
  }).catch(async (err: unknown) => {
    if (!(err instanceof PublishUploadCompleted)) throw err;
    const item = await getItem(deps, principal, err.itemId);
    const version = await requireVersionView(deps.db, err.itemId, err.versionId);
    return { item, version, sharing: null };
  });
}

class PublishUploadCompleted extends Error {
  constructor(
    readonly itemId: string,
    readonly versionId: string,
  ) {
    super("upload already published");
  }
}

/** The byte arrays of `extraBlobs`, if it is a list (for hashing before the checks run). */
function extraBlobBytes(extra: unknown): unknown[] {
  return Array.isArray(extra) ? extra.map((b) => (b as ExtraBlobInput | null)?.bytes) : [];
}

/**
 * Every check publishItem makes, in its original order. Writes nothing; a refusal is thrown
 * as a Denial (audited by the caller's runAudited) or a CoreError. Run before the upload
 * and again in the transaction that creates the item.
 */
async function checkPublish(tx: Executor, actor: Actor, input: PublishInput, allowCustomerDataClass = false) {
  if (actor.agentKind === "service") {
    throw deny(
      actor,
      "item.publish",
      new ForbiddenError("a service agent cannot own items"),
      "service_agent_cannot_own",
    );
  }
  if (actor.agentKind === "delegated" && !actor.scopes?.includes("publish")) {
    throw deny(
      actor,
      "item.publish",
      new ForbiddenError("token lacks the publish scope"),
      "missing_scope:publish",
    );
  }
  // Sharing on publish needs the same right as sharing afterwards. The owner of the new
  // item is the actor's person, so the only possible refusal is a token without `share`.
  const shareReason = input.share === undefined ? null : shareDenialReason(actor, actor.userId as string);
  if (shareReason) {
    throw deny(actor, "item.publish", new ForbiddenError("token lacks the share scope"), shareReason, {
      detail: { kind: input.kind },
    });
  }
  const share = validatePublishShare(input.share);
  if (!(ITEM_KINDS as readonly string[]).includes(input.kind)) throw new InvalidError("invalid kind");
  const title = normalizeItemTitle(input.title);
  assertBytes(input.bytes);
  assertMediaType(input.mediaType);
  const dataClass = input.dataClass ?? "working";
  if (!(DATA_CLASSES as readonly string[]).includes(dataClass)) throw new InvalidError("invalid data class");
  const message = validateMessage(input.message);
  const capabilities = input.capabilities === undefined ? [] : declaredFor(input.kind, input.capabilities);
  const extra = validateExtraBlobs(input.extraBlobs, capabilities);
  const dataClassEnabled =
    ENABLED_DATA_CLASSES.includes(dataClass) || (dataClass === "customer" && allowCustomerDataClass);
  if (!dataClassEnabled) {
    throw deny(actor, "item.publish", new DataClassNotEnabledError(dataClass), "data_class_not_enabled", {
      detail: { dataClass, kind: input.kind },
    });
  }
  if (dataClass === "customer" && capabilities.length > 0) {
    throw deny(
      actor,
      "item.publish",
      new InvalidError("customer items are static-only and cannot declare bridge capabilities"),
      "customer_static_only",
      { detail: { dataClass, kind: input.kind } },
    );
  }
  const ownerUserId = actor.userId as string;
  if (share && share.people.length > 0) {
    // Serialize against concurrent OIDC email updates while validating canonical recipients and
    // applying initial grants in the recording transaction.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`oidc-signin:${actor.orgId}`}::text, 0))`,
    );
    await assertNoCanonicalRecipientConflicts(tx, actor.orgId, share.people, [], []);
    const [owner] = await tx.select({ email: users.email }).from(users).where(eq(users.id, ownerUserId));
    if (
      share.people.some(
        (p) =>
          ("userId" in p && p.userId === ownerUserId) ||
          (owner !== undefined && "email" in p && p.email === owner.email),
      )
    ) {
      throw new InvalidError("the owner cannot be shared with (they already own the item)");
    }
    // Validate BOTH normalized email recipients and ID-based recipients against caller email-domain
    // policy in preflight BEFORE uploading any bytes to object storage; the recording transaction
    // re-checks under the lock.
    for (const p of share.people) {
      if ("email" in p && p.email !== undefined) {
        share.assertShareableEmail?.(p.email);
      }
    }
    const idRecipients = share.people
      .filter((p): p is { userId: string; role: GrantableRole } => "userId" in p && p.userId !== undefined)
      .map((p) => p.userId);
    if (idRecipients.length > 0) {
      const foundUsers = await tx
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(and(eq(users.orgId, actor.orgId), inArray(users.id, idRecipients)));
      const byId = new Map(foundUsers.map((u) => [u.id, u]));
      for (const uid of idRecipients) {
        const target = byId.get(uid);
        if (!target) throw new NotFoundError("user not found");
        share.assertShareableEmail?.(target.email);
      }
    }
  }
  return { share, title, dataClass, message, extra, ownerUserId };
}

function validatePublishShare(share: PublishShareInput | undefined): {
  people: SharePersonInput[];
  organisation: GrantableRole | undefined;
  assertShareableEmail?: (email: string) => void;
} | null {
  if (share === undefined) return null;
  if (share === null || typeof share !== "object") throw new InvalidError("share must be an object");
  if (share.people !== undefined && !Array.isArray(share.people)) {
    throw new InvalidError("share.people must be an array");
  }
  const { people } = normalizeSharePeople(share.people);
  if (share.organisation !== undefined) assertGrantableRole(share.organisation);
  if (people.length === 0 && share.organisation === undefined) {
    throw new InvalidError("share must name people or an organisation link role");
  }
  return {
    people,
    organisation: share.organisation,
    ...(share.assertShareableEmail ? { assertShareableEmail: share.assertShareableEmail } : {}),
  };
}

/**
 * Adds the next version. Requires editor or higher; the parent defaults to the current
 * version (as of the transaction that creates the version). Bytes are stored as publishItem
 * stores them: checks, reservation, upload with no transaction open, checks again.
 */
export async function addVersion(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  input: AddVersionInput,
  uploadTokenHashOrOpts?: string | { uploadTokenHash?: string; uploadPolicy?: PublishUploadPolicy },
): Promise<VersionView> {
  const actor = await resolveActor(deps.db, principal);
  const hooks =
    typeof uploadTokenHashOrOpts === "string"
      ? { uploadTokenHash: uploadTokenHashOrOpts }
      : (uploadTokenHashOrOpts ?? {});
  return addVersionWith(deps, actor, itemId, input, hooks);
}

class UpdateUploadCompleted extends Error {
  constructor(
    readonly itemId: string,
    readonly versionId: string,
  ) {
    super("upload already added as version");
  }
}

/**
 * For core services: addVersion with hooks for a caller that must
 * check and change its own rows in the same transactions (a working copy's save). `check`
 * runs after addVersion's own checks, both before the upload and in the recording transaction,
 * with the item row locked; `commit` runs in the recording transaction after the version and its
 * audit row are written. Either may throw to refuse; the upload's bytes are then queued for
 * deletion as for any failed publish.
 */
export async function addVersionWith(
  deps: CoreDeps,
  actor: Actor,
  itemId: string,
  input: AddVersionInput,
  hooks: {
    /**
     * Runs after the item's own checks, before the upload and again in the recording
     * transaction. It may return what the version records instead of `input.message` and extra
     * audit detail, decided from what it read under the item's lock: the recording
     * transaction's answer is the one recorded.
     */
    check?: (
      tx: Executor,
      item: ItemRow,
    ) => Promise<void | { message?: string; auditDetail?: Record<string, unknown> }>;
    commit?: (tx: Executor, version: { id: string; number: number }) => Promise<void>;
    auditDetail?: Record<string, unknown>;
    /** Single-use upload ticket hash for MCP prepare_file_update uploads. */
    uploadTokenHash?: string;
    uploadPolicy?: PublishUploadPolicy;
    /** See UploadingOperation.stop, .abandoned and .signal. */
    stop?: () => void;
    abandoned?: () => Promise<void>;
    signal?: AbortSignal;
  } = {},
): Promise<VersionView> {
  const canonicalItemId = normalizeId(itemId.trim(), "item") ?? itemId.trim();
  const digests = digestsOf([input.bytes, ...extraBlobBytes(input.extraBlobs)]);
  try {
    return await withUploads(deps, {
      operation: "version.create",
      ...(hooks.stop ? { stop: hooks.stop } : {}),
      ...(hooks.abandoned ? { abandoned: hooks.abandoned } : {}),
      ...(hooks.signal ? { signal: hooks.signal } : {}),
      digests,
      async check(tx, phase) {
        let effectiveInput = input;
        if (hooks.uploadTokenHash) {
          // Lock the ticket row in both phases so a concurrent retry blocks until an in-flight
          // phase-3 commit finishes and returns the committed receipt instead of failing stale_base.
          const ticket = await requireUpdateUpload(tx, hooks.uploadTokenHash, true, hooks.uploadPolicy);
          if (
            ticket.agentId !== actor.agentId ||
            ticket.userId !== actor.userId ||
            ticket.itemId !== canonicalItemId
          ) {
            throw new InvalidPublishUploadToken();
          }
          if (ticket.fileSize !== input.bytes.byteLength || ticket.fileSha256 !== digests.get(input.bytes)) {
            throw new InvalidError("uploaded file does not match the authorized size and SHA-256");
          }
          if (input.extraBlobs !== undefined && input.extraBlobs.length > 0) {
            throw new InvalidError("upload tickets do not permit extra blobs");
          }
          if (input.parentVersionId !== undefined) {
            throw new InvalidError("upload tickets do not permit parentVersionId overrides");
          }
          const nextInput: AddVersionInput = { ...input };
          if (ticket.baseVersionId !== null) {
            if (input.baseVersionId !== undefined) {
              const normalizedInputBase = validateBaseVersionId(input.baseVersionId);
              if (normalizedInputBase !== ticket.baseVersionId) {
                throw new InvalidError("baseVersionId does not match the authorized upload ticket");
              }
            }
            nextInput.baseVersionId = ticket.baseVersionId;
          }
          if (ticket.message !== null) {
            if (input.message !== undefined && validateMessage(input.message) !== ticket.message) {
              throw new InvalidError("message does not match the authorized upload ticket");
            }
            nextInput.message = ticket.message;
          } else if (input.message !== undefined && validateMessage(input.message) !== undefined) {
            throw new InvalidError("message does not match the authorized upload ticket");
          }
          const ticketCaps: string[] | "inherit" =
            ticket.capabilities === null ? "inherit" : ticket.capabilities;
          if (input.capabilities !== undefined) {
            const inputCaps =
              input.capabilities === "inherit" ? "inherit" : normalizeCapabilities(input.capabilities);
            const capsMatch =
              ticketCaps === "inherit"
                ? inputCaps === "inherit"
                : inputCaps !== "inherit" &&
                  inputCaps.length === ticketCaps.length &&
                  inputCaps.every((cap, idx) => cap === ticketCaps[idx]);
            if (!capsMatch) {
              throw new InvalidError("capabilities do not match the authorized upload ticket");
            }
          }
          nextInput.capabilities = ticketCaps;
          effectiveInput = nextInput;
          if (ticket.versionId) {
            throw new UpdateUploadCompleted(canonicalItemId, ticket.versionId);
          }
        }
        const checked = await checkAddVersion(
          tx,
          actor,
          canonicalItemId,
          effectiveInput,
          phase,
          hooks.uploadTokenHash,
          hooks.uploadPolicy,
        );
        const more = (await hooks.check?.(tx, checked.item)) ?? {};
        const ctx = {
          ...checked,
          ...(more.message !== undefined ? { message: validateMessage(more.message) } : {}),
          auditDetail: { ...(hooks.auditDetail ?? {}), ...(more.auditDetail ?? {}) },
        };
        return {
          ctx,
          orgId: ctx.item.orgId,
          blobs: [{ role: "original", bytes: input.bytes, mediaType: input.mediaType }, ...ctx.extra],
        };
      },
      ...(hooks.uploadTokenHash
        ? {
            async afterReserve(tx: Executor) {
              // Recheck ticket and source-token expiry after waiting on storage-key locks in phase 1
              // so an expired ticket rolls back its reservation before Phase 2 uploads bytes.
              await requireUpdateUpload(tx, hooks.uploadTokenHash as string, false, hooks.uploadPolicy);
            },
          }
        : {}),
      async commit(tx, { item, authorUserId, message, parentVersionId, auditDetail, inherit }, uploaded) {
        // `item` was read in this transaction under the item row lock (checkAddVersion).
        const bindings = inherit ? [...uploaded, ...(await inheritedCapabilities(tx, item))] : uploaded;
        const v = await insertVersion(tx, item, {
          authorUserId,
          actorAgentId: actor.agentId,
          parentVersionId,
          message,
          bindings,
        });
        if (hooks.uploadTokenHash) await recordUpdateUpload(tx, hooks.uploadTokenHash, v.id);
        await writeAudit(tx, {
          ...actorFields(actor),
          action: "version.create",
          outcome: "allowed",
          itemId: canonicalItemId,
          versionId: v.id,
          detail: {
            number: v.number,
            parentVersionId,
            sha256: bindings[0]?.sha256,
            blobCount: bindings.length,
            ...auditDetail,
          },
        });
        await hooks.commit?.(tx, { id: v.id, number: v.number });
        // Final live-clock expiry check AFTER acquiring storage locks & writing the version.
        await requireTokenUnexpiredNow(tx, actor, "version.create", canonicalItemId);
        const view = await requireVersionView(tx, canonicalItemId, v.id);
        if (hooks.uploadTokenHash) {
          // Final-statement expiry recheck: if the ticket or source token expired while
          // waiting on audit/hook/view queries, roll back the version and its receipt.
          await requireUpdateUpload(tx, hooks.uploadTokenHash, false, hooks.uploadPolicy);
        }
        return view;
      },
    });
  } catch (err) {
    if (err instanceof UpdateUploadCompleted) {
      return runAudited(deps.db, async (tx) => {
        if (hooks.uploadTokenHash) {
          const ticket = await requireUpdateUpload(tx, hooks.uploadTokenHash, true, hooks.uploadPolicy);
          if (
            ticket.agentId !== actor.agentId ||
            ticket.userId !== actor.userId ||
            ticket.itemId !== err.itemId ||
            ticket.versionId !== err.versionId
          ) {
            throw new InvalidPublishUploadToken();
          }
        }
        await requireCurrentAccess(tx, actor, "version.create", err.itemId, RANK.viewer, {
          ...(hooks.uploadTokenHash
            ? {
                afterItemLock: async (lockTx) => {
                  await requireUpdateUpload(
                    lockTx,
                    hooks.uploadTokenHash as string,
                    false,
                    hooks.uploadPolicy,
                  );
                },
              }
            : {}),
        });
        const view = await requireVersionView(tx, err.itemId, err.versionId);
        if (hooks.uploadTokenHash) {
          // Final-statement expiry recheck after loading the replay receipt.
          await requireUpdateUpload(tx, hooks.uploadTokenHash, false, hooks.uploadPolicy);
        }
        return view;
      });
    }
    throw err;
  }
}

/**
 * Every check addVersion makes, in its original order, with the item row locked. Writes
 * nothing. Run before the upload (`phase === 1`) and again in the transaction that creates
 * the version (`phase === 3`).
 */
async function checkAddVersion(
  tx: Executor,
  actor: Actor,
  itemId: string,
  input: AddVersionInput,
  phase: 1 | 3,
  uploadTokenHash?: string,
  uploadPolicy?: PublishUploadPolicy,
) {
  if (phase === 3 && !uploadTokenHash) {
    // Re-verify live user session, `agent_tokens` flag, and bearer token under canonical lock
    // order BEFORE taking the item lock or committing the new version.
    await verifyActorCredentialTx(tx, actor, "version.create", ["publish"], input.actorVerification, {
      itemId,
    });
  }
  const { item, meta } = await requireCurrentAccess(tx, actor, "version.create", itemId, RANK.editor, {
    ...(uploadTokenHash
      ? {
          afterItemLock: async (lockTx) => {
            // Recheck ticket and source-token expiry right after waiting on the item lock and
            // BEFORE interpreting any role denial so an expired ticket answers 401, not 403.
            await requireUpdateUpload(lockTx, uploadTokenHash, false, uploadPolicy);
          },
        }
      : {}),
  });
  if (!actor.userId) {
    throw deny(
      actor,
      "version.create",
      new ForbiddenError("a service agent cannot author versions"),
      "service_agent_has_no_author",
      { itemId },
    );
  }
  assertBytes(input.bytes);
  assertMediaType(input.mediaType);
  const message = validateMessage(input.message);
  const inherit = input.capabilities === undefined || input.capabilities === "inherit";
  const capabilities = inherit ? [] : declaredFor(item.kind, input.capabilities);
  const extra = validateExtraBlobs(input.extraBlobs, capabilities);
  const baseVersionId = validateBaseVersionId(input.baseVersionId);
  const parentVersionId = input.parentVersionId ?? item.currentVersionId;
  if (input.parentVersionId !== undefined) {
    const [parent] = await tx
      .select({ id: versions.id })
      .from(versions)
      .where(and(eq(versions.id, input.parentVersionId), eq(versions.itemId, item.id)));
    if (!parent) throw new InvalidError("parentVersionId is not a version of this item");
  }

  if (baseVersionId !== undefined && baseVersionId !== item.currentVersionId) {
    const currentVersion = currentVersionOf(item, meta);
    throw new DocxEditConflictError(
      "stale_base",
      `base version is not the item's current version${currentVersion ? ` (current version: v${currentVersion.number}, ${currentVersion.id})` : ""}`,
      { currentVersion },
    );
  }

  return { item, authorUserId: actor.userId, message, extra, parentVersionId, inherit };
}

/** A declared list, normalised; a list that is not empty on an item that is not html is refused. */
function declaredFor(kind: string, capabilities: unknown): string[] {
  const names = normalizeCapabilities(capabilities);
  if (kind !== "html" && names.length > 0) throw new InvalidError("only html declares capabilities");
  return names;
}

/**
 * The `capabilities` binding of the item's current version, for a new version that inherits
 * it. Called in the transaction that records the version, after the item row lock is held
 * (checkAddVersion), so a clear committed by another update before that lock is what is kept.
 */
async function inheritedCapabilities(tx: Executor, item: ItemRow): Promise<BlobBinding[]> {
  if (!item.currentVersionId) return [];
  const [row] = await tx
    .select({ sha256: versionBlobs.blobSha256 })
    .from(versionBlobs)
    .where(and(eq(versionBlobs.versionId, item.currentVersionId), eq(versionBlobs.role, CAPABILITIES_ROLE)));
  return row ? [{ role: CAPABILITIES_ROLE, sha256: row.sha256 }] : [];
}

/** Creates a NEW version whose blobs are exactly those of `versionId`. Requires editor. */
export async function restoreVersion(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  versionId: string,
  opts: { message?: string; actorVerification?: ShareActorVerification } = {},
): Promise<VersionView> {
  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    await verifyActorCredentialTx(tx, actor, "version.restore", ["publish"], opts.actorVerification, {
      itemId,
    });
    const { item } = await requireCurrentAccess(tx, actor, "version.restore", itemId, RANK.editor);
    if (!actor.userId) {
      throw deny(
        actor,
        "version.restore",
        new ForbiddenError("a service agent cannot author versions"),
        "service_agent_has_no_author",
        { itemId },
      );
    }
    const validatedMessage = validateMessage(opts.message);
    const source = await requireVersionView(tx, item.id, versionId);
    const message = validatedMessage ?? `Restored version ${source.number}`;
    const v = await insertVersion(tx, item, {
      authorUserId: actor.userId,
      actorAgentId: actor.agentId,
      parentVersionId: item.currentVersionId,
      message,
      bindings: source.blobs.map((b) => ({ role: b.role, sha256: b.sha256 })),
    });
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "version.restore",
      outcome: "allowed",
      itemId,
      versionId: v.id,
      detail: { number: v.number, restoredFromVersionId: source.id, restoredFromNumber: source.number },
    });
    await requireTokenUnexpiredNow(tx, actor, "version.restore", itemId);
    return requireVersionView(tx, itemId, v.id);
  });
}

/**
 * Renames an item without creating a version or altering access, grants, or data class.
 * Requires editor or owner (`RANK.editor`; agents require the `publish` scope). Outsiders and
 * missing/deleted items get the standard uniform NotFound; viewers/commenters and agents without
 * `publish` get Forbidden; every denial is audited as `item.rename`.
 */
export async function renameItem(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  title: string,
  opts: { actorVerification?: ShareActorVerification } = {},
): Promise<ItemView> {
  const canonicalItemId = normalizeId(itemId.trim(), "item") ?? itemId.trim();
  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    await verifyActorCredentialTx(tx, actor, "item.rename", [], opts.actorVerification, {
      itemId: canonicalItemId,
    });
    const { item, rank, meta } = await requireCurrentAccess(
      tx,
      actor,
      "item.rename",
      canonicalItemId,
      RANK.editor,
    );
    const nextTitle = normalizeItemTitle(title);
    const previousTitle = item.title;
    if (nextTitle !== previousTitle) {
      await tx.update(items).set({ title: nextTitle }).where(eq(items.id, item.id));
    }
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "item.rename",
      outcome: "allowed",
      itemId: item.id,
      versionId: item.currentVersionId,
      detail: { from: previousTitle, to: nextTitle },
    });
    await requireTokenUnexpiredNow(tx, actor, "item.rename", canonicalItemId);
    return toItemView({ ...item, title: nextTitle }, rank, meta);
  });
}

/**
 * Item metadata. Requires viewer. Denials are always audited (`item.get`). An allowed read
 * is audited only with `opts.audit` — set by callers serving an explicit metadata request
 * (the HTTP item route, the MCP `get` tool), not by internal lookups inside other operations.
 * With `opts.commentCounts` the view carries `commentCounts` (threads, open threads), read in
 * the same transaction after the access check: metadata, like the version count, so no
 * audit action of its own.
 */
export async function getItem(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  opts: {
    audit?: boolean;
    commentCounts?: boolean;
    collections?: boolean;
    singleReadIfNoCapabilityBlob?: boolean;
  } = {},
): Promise<ItemView> {
  const actor = await resolveActor(deps.db, principal);
  return runAudited(
    deps.db,
    async (tx) => {
      const { item, rank, meta, hasCapabilityBlob } = await requireItem(
        tx,
        actor,
        "item.get",
        itemId,
        RANK.viewer,
        { lock: false, checkCapabilityBlob: opts.singleReadIfNoCapabilityBlob === true },
      );
      const view = toItemView(item, rank, meta);
      if (opts.singleReadIfNoCapabilityBlob) {
        if (item.kind === "html" && hasCapabilityBlob) {
          view.needsCapabilitiesRead = true;
          return view;
        }
        view.needsCapabilitiesRead = false;
        if (item.kind === "html") {
          view.capabilityApprovals = await listCapabilityApprovals(tx, item.id);
        }
      }
      if (opts.commentCounts) view.commentCounts = await countThreads(tx, item.id);
      if (opts.collections) {
        const colMap = await listCollectionsForItems(tx, actor.orgId, [item.id]);
        view.collections = colMap.get(item.id) ?? [];
      }
      if (opts.audit) {
        await writeAudit(tx, {
          ...actorFields(actor),
          action: "item.get",
          outcome: "allowed",
          itemId: item.id,
          versionId: item.currentVersionId,
          detail: { role: view.role },
        });
      }
      return view;
    },
    opts.singleReadIfNoCapabilityBlob ? { isolationLevel: "repeatable read" } : undefined,
  );
}

/** All versions, oldest first, with their blobs. Requires viewer. */
export async function listVersions(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
): Promise<VersionView[]> {
  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    await requireItem(tx, actor, "version.list", itemId, RANK.viewer, { lock: false });
    return loadVersionViews(tx, itemId);
  });
}

export type ReadPurpose = "open" | "download";

export interface VersionBytes {
  itemId: string;
  versionId: string;
  role: string;
  sha256: string;
  size: number;
  mediaType: string;
  bytes: Uint8Array;
}

/** Where one blob of a version lives, after the access check. */
interface LocatedBlob {
  item: ItemView;
  versionId: string;
  sha256: string;
  size: number;
  mediaType: string;
}

/**
 * The access check and blob lookup shared by the byte reads (and openViewerDocument). Requires
 * viewer; a refusal is thrown as a Denial under `action` (the caller's runAudited records it).
 * Writes nothing. Internal to the package.
 */
export async function locateVersionBlob(
  tx: Executor,
  actor: Actor,
  action: AuditAction,
  itemId: string,
  versionId: string | null,
  role: string,
  ownerOnly = false,
): Promise<LocatedBlob> {
  const { item, rank, meta } = await requireItem(
    tx,
    actor,
    action,
    itemId,
    ownerOnly ? RANK.owner : RANK.viewer,
    { lock: false },
  );
  const resolvedVersionId = versionId === null ? item.currentVersionId : normalizeId(versionId, "version");
  if (!resolvedVersionId) throw new NotFoundError("version");
  const [row] = await tx
    .select({ sha256: versionBlobs.blobSha256, size: blobs.size, mediaType: blobs.mediaType })
    .from(versionBlobs)
    .innerJoin(versions, eq(versions.id, versionBlobs.versionId))
    .innerJoin(blobs, and(eq(blobs.orgId, versionBlobs.orgId), eq(blobs.sha256, versionBlobs.blobSha256)))
    .where(and(eq(versions.itemId, itemId), eq(versions.id, resolvedVersionId), eq(versionBlobs.role, role)));
  if (!row) throw new NotFoundError("version blob");
  return {
    item: toItemView(item, rank, meta),
    versionId: resolvedVersionId,
    sha256: row.sha256,
    size: row.size,
    mediaType: versionBlobMediaType(item.kind, role, row.mediaType),
  };
}

/**
 * Reads one blob of a version (`versionId` null means the item's current version). Requires
 * viewer. Audited as `item.open` or `item.download` according to `purpose`; the audit row is
 * committed before the bytes are read. With `opts.maxBytes`, a blob larger than that is
 * refused with TooLargeError before anything is audited or read (nothing was delivered).
 */
export async function readVersionBytes(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  versionId: string | null,
  role = "original",
  purpose: ReadPurpose = "open",
  opts: { maxBytes?: number } = {},
): Promise<VersionBytes> {
  if (purpose !== "open" && purpose !== "download")
    throw new InvalidError("purpose must be open or download");
  const action = purpose === "open" ? "item.open" : "item.download";
  const actor = await resolveActor(deps.db, principal);
  const ref = await runAudited(deps.db, async (tx) => {
    const located = await locateVersionBlob(tx, actor, action, itemId, versionId, role);
    if (opts.maxBytes !== undefined && located.size > opts.maxBytes) {
      throw new TooLargeError(located.size, opts.maxBytes);
    }
    await writeAudit(tx, {
      ...actorFields(actor),
      action,
      outcome: "allowed",
      itemId,
      versionId: located.versionId,
      detail: { role, sha256: located.sha256 },
    });
    return located;
  });
  const bytes = await deps.blobs.get({ namespace: actor.orgId, sha256: ref.sha256, size: ref.size });
  return {
    itemId,
    versionId: ref.versionId,
    role,
    sha256: ref.sha256,
    size: ref.size,
    mediaType: ref.mediaType,
    bytes,
  };
}

export interface PreparedReadOptions<T> {
  /** Require owner access both before reading and immediately before delivery. */
  ownerOnly?: boolean;
  /** Reserve capacity after authorization, before blob I/O. Released even if preparation fails. */
  reserveInput?: (size: number) => Promise<() => void>;
  /** Revalidate the live credential before handing over queued output. */
  actorVerification?: ShareActorVerification;
  /** Optional list of approvals embedded in this render that must still be granted. */
  requiredApprovals?: (result: T) => readonly string[];
  /** Audited as `item.open` or `item.download`. */
  purpose: ReadPurpose;
  /** The blob role to read (default `original`). */
  role?: string;
  /**
   * Runs after the access check, before anything is read. Throw to refuse the request (for
   * example a kind the caller cannot handle); nothing is audited as a read, nothing is read.
   */
  accept?: (item: ItemView) => void;
  /**
   * Turns the bytes into what the caller will deliver. Runs before the read is audited, outside
   * any transaction; `version` is the version the read resolved (`versionId` null: the current).
   */
  prepare: (bytes: Uint8Array, item: ItemView, version: { id: string }) => T | Promise<T>;
  /** Extra audit detail describing what is delivered (for example the render mode). */
  auditDetail?: (result: T) => Record<string, unknown>;
  /**
   * For an error thrown by `prepare`: the reason to record as a denied read (nothing was
   * delivered), or null to record nothing. The error is rethrown either way.
   */
  refusalReason?: (err: unknown) => string | null;
}

/**
 * Reads a version and transforms it before delivery; the read is audited only once there is
 * something to deliver. Requires viewer; refusals are audited exactly as `readVersionBytes`
 * audits them. Order: access check (denials audited) → `accept` → read bytes → `prepare` →
 * the allowed `item.open`/`item.download` row, written before the result is returned, so
 * nothing reaches the caller unaudited and a failed preparation leaves no allowed row. A
 * preparation error is recorded as a denied read when `refusalReason` names a reason. The result
 * carries the allowed row's id (`auditId`): a render's id.
 */
export async function readVersionPrepared<T>(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  versionId: string | null,
  opts: PreparedReadOptions<T>,
): Promise<{
  item: ItemView;
  versionId: string;
  sha256: string;
  size: number;
  mediaType: string;
  result: T;
  auditId: string;
}> {
  if (opts.purpose !== "open" && opts.purpose !== "download") {
    throw new InvalidError("purpose must be open or download");
  }
  const action = opts.purpose === "open" ? "item.open" : "item.download";
  const role = opts.role ?? "original";
  const actor = await resolveActor(deps.db, principal);
  const located = await runAudited(deps.db, async (tx) => {
    const found = await locateVersionBlob(tx, actor, action, itemId, versionId, role, opts.ownerOnly);
    opts.accept?.(found.item);
    return found;
  });
  let result: T;
  let release: (() => void) | undefined;
  try {
    release = await opts.reserveInput?.(located.size);
    const bytes = await deps.blobs.get({
      namespace: actor.orgId,
      sha256: located.sha256,
      size: located.size,
    });
    result = await opts.prepare(bytes, located.item, { id: located.versionId });
  } catch (err) {
    const reason = opts.refusalReason?.(err) ?? null;
    if (reason) {
      await writeAudit(deps.db, {
        ...actorFields(actor),
        action,
        outcome: "denied",
        reason,
        itemId,
        versionId: located.versionId,
        detail: { role, sha256: located.sha256 },
      });
    }
    throw err;
  } finally {
    release?.();
  }
  // Nothing is locked during blob I/O or worker execution. Commit the audit only
  // after rechecking the credential, current grants and rendering policy together.
  const auditId = await runAudited(deps.db, async (tx) => {
    const ref = { itemId, versionId: located.versionId };
    await verifyActorCredentialTx(tx, actor, action, actor.scopes ?? [], opts.actorVerification, ref);
    const { item } = await requireItem(tx, actor, action, itemId, opts.ownerOnly ? RANK.owner : RANK.viewer, {
      lock: true,
    });
    const required = opts.requiredApprovals?.(result) ?? [];
    const approved = required.length ? await listCapabilityApprovals(tx, itemId) : [];
    if (
      item.dataClass !== located.item.dataClass ||
      item.htmlInteractive !== located.item.htmlInteractive ||
      (versionId === null && item.currentVersionId !== located.versionId) ||
      required.some((name) => !approved.includes(name))
    ) {
      throw deny(
        actor,
        action,
        new ConflictError("document changed during preparation"),
        "render_changed",
        ref,
      );
    }
    await requireTokenUnexpiredNow(tx, actor, action, itemId);
    return writeAudit(tx, {
      ...actorFields(actor),
      action,
      outcome: "allowed",
      ...ref,
      detail: { role, sha256: located.sha256, ...(opts.auditDetail?.(result) ?? {}) },
    });
  });
  return {
    item: located.item,
    versionId: located.versionId,
    sha256: located.sha256,
    size: located.size,
    mediaType: located.mediaType,
    result,
    auditId,
  };
}

/**
 * Items the principal can see, newest first. The access rule is applied inside the query.
 * Items reachable only through the organisation link are not listed (they are "anyone
 * with the link"), but are reported with their link role when an item is listed for
 * another reason.
 */
export async function listItems(deps: CoreDeps, principal: Principal): Promise<ItemView[]> {
  const actor = await resolveActor(deps.db, principal);
  const rows = await deps.db
    .select({ item: items, rank: roleRankSql(actor, { includeLink: true }), ...itemMetaColumns })
    .from(items)
    .leftJoin(users, itemOwnerJoin)
    .leftJoin(versions, itemCurrentVersionJoin)
    .where(and(visibleItemWhere(actor), sql`${roleRankSql(actor, { includeLink: false })} > 0`))
    .orderBy(desc(items.createdAt), desc(items.id));
  return rows.map(({ item, rank, ...meta }) => toItemView(item, rank, meta));
}

/**
 * Deletes an item (owner only). In one transaction: tombstones the row, removes its
 * grants, its capability approvals, comment threads and comments, renditions and version-blob links, deletes every blob row no other live item in
 * the organisation references, and queues a blob_purges row for each. Version rows stay
 * (they hold no bytes) so the audit trail keeps resolving. Every viewer copy of its versions
 * (viewer_documents, e.g. DWS documents) is marked for deletion in the same transaction.
 *
 * Bytes are NEVER deleted inside the transaction. After commit, purgePendingBlobs runs
 * best-effort for the queued purges, and purgeViewerDocuments for the viewer copies (when
 * `deps.viewerStore` is set); if either fails, the item is still deleted and the work stays
 * pending for the scheduled purge (bytes leaked, never live bytes lost).
 */
export async function deleteItem(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  opts: { actorVerification?: ShareActorVerification } = {},
): Promise<{
  blobsPurged: number;
  blobsKept: number;
  grantsRemoved: number;
  threadsDeleted: number;
  commentsDeleted: number;
  filesDeleted: number;
  bytesDeleted: number;
  purgesPending: number;
  viewerDocumentsQueued: number;
  viewerDocumentsPending: number;
}> {
  const actor = await resolveActor(deps.db, principal);
  const deleted = await runAudited(deps.db, async (tx) => {
    await verifyActorCredentialTx(tx, actor, "item.delete", [], opts.actorVerification, { itemId });
    const { item } = await requireItem(tx, actor, "item.delete", itemId, RANK.owner, { lock: true });
    // Under the item's row lock: an opener's reservation reads the item FOR SHARE, so it either
    // committed before this (and is marked here) or waits and then sees the item deleted.
    const viewerDocumentIds = await requestItemViewerDocumentDeletes(tx, item.id, "item_deleted");
    // Its working copy goes too, unsaved markup and all: the item is gone.
    const workingCopyIds = await requestItemWorkingCopyEnds(tx, item.id, "item_deleted");
    const versionIds = (
      await tx.select({ id: versions.id }).from(versions).where(eq(versions.itemId, item.id))
    ).map((r) => r.id);

    const candidates = new Set<string>();
    if (versionIds.length > 0) {
      for (const r of await tx
        .select({ sha: versionBlobs.blobSha256 })
        .from(versionBlobs)
        .where(inArray(versionBlobs.versionId, versionIds))) {
        candidates.add(r.sha);
      }
      for (const r of await tx
        .select({ sha: renditions.blobSha256 })
        .from(renditions)
        .where(and(inArray(renditions.versionId, versionIds), isNotNull(renditions.blobSha256)))) {
        if (r.sha) candidates.add(r.sha);
      }
    }
    for (const r of await tx
      .select({ sha: artifactFiles.blobSha256 })
      .from(artifactFiles)
      .where(eq(artifactFiles.itemId, item.id))) {
      candidates.add(r.sha);
    }
    const digests = [...candidates].sort();
    // Same lock order everywhere (sorted keys) to avoid deadlocks between deletes.
    const keys = digests.map((sha) => blobKey({ namespace: item.orgId, sha256: sha })).sort();
    for (const key of keys) await lockStorageKey(tx, key);

    if (versionIds.length > 0) {
      await tx.delete(renditions).where(inArray(renditions.versionId, versionIds));
      await tx.delete(versionBlobs).where(inArray(versionBlobs.versionId, versionIds));
    }
    const removedGrants = await tx
      .delete(grants)
      .where(eq(grants.itemId, item.id))
      .returning({ id: grants.id });
    // The owner's approvals of the page's capabilities go with the item.
    const removedApprovals = await tx
      .delete(capabilityGrants)
      .where(eq(capabilityGrants.itemId, item.id))
      .returning({ capability: capabilityGrants.capability });
    // The page's shared state (`state`) and its revision go with the item.
    const removedState = await tx
      .delete(artifactState)
      .where(eq(artifactState.itemId, item.id))
      .returning({ key: artifactState.key });
    await tx.delete(artifactStateRevisions).where(eq(artifactStateRevisions.itemId, item.id));
    // The page's stored files (`files`) and file sequence go with the item.
    const removedFiles = await tx
      .delete(artifactFiles)
      .where(eq(artifactFiles.itemId, item.id))
      .returning({ id: artifactFiles.id });
    await tx.delete(artifactFileRevisions).where(eq(artifactFileRevisions.itemId, item.id));
    // Comment bodies and quotes are content: they go with the item. The audit rows keep the ids.
    const removedComments = await tx
      .delete(comments)
      .where(eq(comments.itemId, item.id))
      .returning({ id: comments.id });
    const removedThreads = await tx
      .delete(commentThreads)
      .where(eq(commentThreads.itemId, item.id))
      .returning({ id: commentThreads.id });
    await tx
      .delete(slackInboundQueue)
      .where(and(eq(slackInboundQueue.orgId, item.orgId), eq(slackInboundQueue.itemId, item.id)));
    await tx.delete(versionAlertMutes).where(eq(versionAlertMutes.itemId, item.id));
    // Deleting the underlying approvals also clears this item's version alerts.
    await tx.delete(versionApprovals).where(eq(versionApprovals.itemId, item.id));
    await tx.delete(guestInvites).where(eq(guestInvites.itemId, item.id));
    const removedCollections = await tx
      .delete(itemCollections)
      .where(and(eq(itemCollections.orgId, item.orgId), eq(itemCollections.itemId, item.id)))
      .returning({ collectionId: itemCollections.collectionId });
    await tx.update(items).set({ deletedAt: sql`now()` }).where(eq(items.id, item.id));

    // Any remaining reference to a candidate digest in this org belongs to a live item,
    // because a deleted item's links were removed above (and at its own deletion).
    let purged: { sha256: string; storageKey: string }[] = [];
    if (digests.length > 0) {
      purged = await tx
        .delete(blobs)
        .where(
          and(
            eq(blobs.orgId, item.orgId),
            inArray(blobs.sha256, digests),
            sql`NOT EXISTS (SELECT 1 FROM ${versionBlobs} WHERE ${versionBlobs.orgId} = ${blobs.orgId} AND ${versionBlobs.blobSha256} = ${blobs.sha256})`,
            sql`NOT EXISTS (SELECT 1 FROM ${renditions} WHERE ${renditions.orgId} = ${blobs.orgId} AND ${renditions.blobSha256} = ${blobs.sha256})`,
            sql`NOT EXISTS (SELECT 1 FROM ${artifactFiles} WHERE ${artifactFiles.orgId} = ${blobs.orgId} AND ${artifactFiles.blobSha256} = ${blobs.sha256})`,
          ),
        )
        .returning({ sha256: blobs.sha256, storageKey: blobs.storageKey });
    }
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

    const counts = {
      blobsPurged: purged.length,
      blobsKept: digests.length - purged.length,
      grantsRemoved: removedGrants.length,
      threadsDeleted: removedThreads.length,
      commentsDeleted: removedComments.length,
      filesDeleted: removedFiles.length,
    };
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "item.delete",
      outcome: "allowed",
      itemId: item.id,
      detail: {
        ...counts,
        purgesQueued: purgeIds.length,
        versions: versionIds.length,
        viewerDocumentsQueued: viewerDocumentIds.length,
        ...(workingCopyIds.length > 0 ? { workingCopiesEnded: workingCopyIds.length } : {}),
        ...(removedApprovals.length > 0 ? { capabilityGrantsRemoved: removedApprovals.length } : {}),
        ...(removedState.length > 0 ? { stateKeysRemoved: removedState.length } : {}),
        ...(removedCollections.length > 0 ? { collectionsRemoved: removedCollections.length } : {}),
      },
    });
    await deps.hooks?.beforeCommit?.("item.delete");
    return { counts, purgeIds, viewerDocumentIds, workingCopyIds };
  });

  // After commit: best effort. A failure here must not fail the delete.
  let bytesDeleted = 0;
  let completed = 0;
  try {
    const r = await purgePendingBlobs(deps, { ids: deleted.purgeIds, limit: deleted.purgeIds.length || 1 });
    bytesDeleted = r.bytesDeleted;
    completed = r.completed;
  } catch {
    // Left pending; a later purgePendingBlobs run completes it.
  }
  let viewerDone = 0;
  if (deps.viewerStore && deleted.viewerDocumentIds.length > 0) {
    try {
      const r = await purgeViewerDocuments(deps, deps.viewerStore, { ids: deleted.viewerDocumentIds });
      viewerDone = r.deleted + r.alreadyGone;
    } catch {
      // Left pending; the scheduled purge completes it.
    }
  }
  if (deps.viewerStore && deleted.workingCopyIds.length > 0) {
    // Best effort, as for the cached copies: the scheduled maintenance completes what is left.
    await purgeEndedWorkingCopies(deps, deps.viewerStore, { ids: deleted.workingCopyIds }).catch(() => {});
  }
  return {
    ...deleted.counts,
    bytesDeleted,
    purgesPending: deleted.purgeIds.length - completed,
    viewerDocumentsQueued: deleted.viewerDocumentIds.length,
    viewerDocumentsPending: deleted.viewerDocumentIds.length - viewerDone,
  };
}

export interface Page<T> {
  entries: T[];
  /** Pass back as `cursor` for the next page; null on the last page. */
  nextCursor: string | null;
}

export const SEARCH_QUERY_MAX = 200;

export const ITEM_SCOPES = ["all", "owned", "shared", "review"] as const;
export type ItemScope = (typeof ITEM_SCOPES)[number];

export interface SearchItemsInput {
  /** Free-text query matched against title (FTS + substring), owner, collection names, and latest version note. */
  query?: string;
  /** Filter by artifact kind. */
  kind?: ItemKind;
  /** Filter by data class. */
  dataClass?: DataClass;
  /** Filter to items belonging to this collection ULID. */
  collectionId?: string;
  /** Filter to items owned by this email (exact, case-insensitive). */
  ownerEmail?: string;
  /** Server-side ownership / review scope (all, owned, shared, review). */
  scope?: ItemScope;
  /** Explicit server-side sort column (when omitted, keeps default created_at desc order). */
  sort?: ItemSortKey;
  /** Sort direction (`asc` | `desc`). Defaults to `desc` for updated_at and `asc` for title/kind. */
  dir?: SortDir;
  /** Opt-in: attach batched comment thread counts & review/approval summaries to each row. */
  includeSummary?: boolean;
  limit?: number;
  cursor?: string;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control characters in search queries
const SEARCH_CONTROL_CHARS = /[\x00-\x1f\x7f]/;

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

/**
 * SQL predicate over `comment_threads ct`: true when an open thread's latest activity
 * (non-deleted comment or unanswered explicit reopen) was NOT written by `userId` in person.
 * Mirrors the level-triggered `wait` feedback rule in `services/comments.ts`.
 */
export function waitingThreadConditionSql(userId: string) {
  return sql`(
    ct.resolved_at IS NULL
    AND (
      (
        ct.reopened_number IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM comments c2
          WHERE c2.thread_id = ct.id
            AND c2.deleted_at IS NULL
            AND c2.number >= ct.reopened_number
        )
        AND (ct.reopened_by_user_id IS DISTINCT FROM ${userId} OR ct.reopened_by_agent_id IS NOT NULL)
      )
      OR EXISTS (
        SELECT 1 FROM comments c
        WHERE c.thread_id = ct.id
          AND c.deleted_at IS NULL
          AND c.number = (
            SELECT MAX(c3.number) FROM comments c3
            WHERE c3.thread_id = ct.id AND c3.deleted_at IS NULL
          )
          AND (c.author_user_id IS DISTINCT FROM ${userId} OR c.actor_agent_id IS NOT NULL)
      )
    )
  )`;
}

/**
 * SQL predicate over `items`: true when the item currently needs `actor`'s attention:
 *  1. Pending formal approval assigned to `actor.userId` on the item's current version (viewer+);
 *  2. Caller holds commenter+ rank and at least one open thread is waiting on `actor.userId`;
 *  3. Caller owns an HTML item whose current version declares capabilities with zero grants yet.
 *  4. The signed-in person has an outstanding new-version alert.
 */
export function itemNeedsReviewSql(actor: Actor) {
  if (!actor.userId) return sql`FALSE`;
  const uid = actor.userId;
  const commenterRank = roleRankSql(actor, { includeLink: false });
  const hasAlert =
    actor.agentKind === null
      ? sql`EXISTS (
    SELECT 1 FROM ${versionAlerts} alert
    WHERE alert.org_id = ${items.orgId} AND alert.item_id = ${items.id}
      AND alert.reviewer_user_id = ${uid}
  )`
      : sql`FALSE`;
  return sql`(
    ${hasAlert} OR EXISTS (
      SELECT 1 FROM ${versionApprovals} va
      WHERE va.org_id = ${items.orgId}
        AND va.item_id = ${items.id}
        AND va.version_id = ${items.currentVersionId}
        AND va.reviewer_user_id = ${uid}
        AND va.status = 'pending'
    )
    OR (
      ${commenterRank} >= ${RANK.commenter}
      AND EXISTS (
        SELECT 1 FROM ${commentThreads} ct
        WHERE ct.org_id = ${items.orgId}
          AND ct.item_id = ${items.id}
          AND ${waitingThreadConditionSql(uid)}
      )
    )
    OR (
      ${items.ownerUserId} = ${uid}
      AND ${items.kind} = 'html'
      AND ${items.currentVersionId} IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM ${versionBlobs} vb
        WHERE vb.org_id = ${items.orgId}
          AND vb.version_id = ${items.currentVersionId}
          AND vb.role = ${CAPABILITIES_ROLE}
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${capabilityGrants} cg
        WHERE cg.org_id = ${items.orgId}
          AND cg.item_id = ${items.id}
      )
    )
  )`;
}

/**
 * Returns the subset of `versionIds` in `orgId` that already have a `status = 'ready'` cover
 * PNG rendition stored in Postgres (single batched query for Library/Dashboard lists; zero N+1).
 */
export async function listReadyCoverVersions(
  tx: Executor,
  orgId: string,
  versionIds: readonly (string | null | undefined)[],
): Promise<Set<string>> {
  const uniqueIds = [
    ...new Set(versionIds.filter((id): id is string => typeof id === "string" && id.length > 0)),
  ];
  if (uniqueIds.length === 0) return new Set();
  const rows = await tx
    .selectDistinct({ versionId: renditions.versionId })
    .from(renditions)
    .where(
      and(
        eq(renditions.orgId, orgId),
        inArray(renditions.versionId, uniqueIds),
        eq(renditions.kind, "cover"),
        eq(renditions.status, "ready"),
        isNotNull(renditions.blobSha256),
        isNotNull(renditions.mediaType),
      ),
    );
  return new Set(rows.map((r) => r.versionId));
}

/**
 * Attaches batched `commentCounts` and `reviewSummary` to a page of visible `ItemView`s
 * in two lightweight aggregate queries (zero N+1, PgBouncer transaction-mode safe).
 */
export async function attachItemSummaries(db: Executor, actor: Actor, views: ItemView[]): Promise<void> {
  if (views.length === 0) return;
  const ids = views.map((v) => v.id);
  const idList = sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );
  const uid = actor.userId;

  const threadRows = (await db.execute(sql`
    SELECT
      ct.item_id AS item_id,
      COUNT(*)::int AS threads,
      COUNT(*) FILTER (WHERE ct.resolved_at IS NULL)::int AS open_threads,
      ${
        uid ? sql`COUNT(*) FILTER (WHERE ${waitingThreadConditionSql(uid)})::int` : sql`0::int`
      } AS waiting_threads
    FROM comment_threads ct
    WHERE ct.org_id = ${actor.orgId}
      AND ct.item_id IN (${idList})
    GROUP BY ct.item_id
  `)) as unknown as { item_id: string; threads: number; open_threads: number; waiting_threads: number }[];

  const approvalRows = (await db.execute(sql`
    SELECT
      va.item_id AS item_id,
      COUNT(*) FILTER (WHERE va.status = 'pending')::int AS pending,
      COUNT(*) FILTER (WHERE va.status = 'approved')::int AS approved,
      COUNT(*) FILTER (WHERE va.status = 'changes_requested')::int AS changes_requested,
      ${
        uid ? sql`BOOL_OR(va.status = 'pending' AND va.reviewer_user_id = ${uid})` : sql`FALSE`
      } AS pending_for_me
    FROM version_approvals va
    INNER JOIN items i
      ON i.org_id = va.org_id
      AND i.id = va.item_id
      AND i.current_version_id = va.version_id
    WHERE va.org_id = ${actor.orgId}
      AND va.item_id IN (${idList})
    GROUP BY va.item_id
  `)) as unknown as {
    item_id: string;
    pending: number;
    approved: number;
    changes_requested: number;
    pending_for_me: boolean | null;
  }[];

  const threadsByItem = new Map(threadRows.map((r) => [r.item_id, r]));
  const approvalsByItem = new Map(approvalRows.map((r) => [r.item_id, r]));

  for (const view of views) {
    const tr = threadsByItem.get(view.id);
    const ap = approvalsByItem.get(view.id);
    const canComment = view.role === "owner" || view.role === "editor" || view.role === "commenter";
    view.commentCounts = {
      threads: Number(tr?.threads ?? 0),
      openThreads: Number(tr?.open_threads ?? 0),
    };
    view.reviewSummary = {
      pendingApprovalForMe: Boolean(ap?.pending_for_me),
      pendingApprovals: Number(ap?.pending ?? 0),
      approvedApprovals: Number(ap?.approved ?? 0),
      changesRequestedApprovals: Number(ap?.changes_requested ?? 0),
      waitingThreadsForMe: canComment ? Number(tr?.waiting_threads ?? 0) : 0,
    };
  }
}

/**
 * Searches and filters items visible to the principal (same C6 rule as `listItemsPage`:
 * organisation-link-only items are never enumerated). Supports server-side `scope`, `sort`/`dir`
 * with keyset pagination, and opt-in `includeSummary` for Library/Dashboard badges.
 */
export async function searchItemsPage(
  deps: CoreDeps,
  principal: Principal,
  opts: SearchItemsInput = {},
): Promise<Page<ItemView>> {
  const limit = pageSize(opts.limit);
  const query = opts.query !== undefined ? opts.query.trim() : "";
  if (query.length > SEARCH_QUERY_MAX) {
    throw new InvalidError(`search query must be at most ${SEARCH_QUERY_MAX} characters`);
  }
  if (query.length > 0 && SEARCH_CONTROL_CHARS.test(query)) {
    throw new InvalidError("search query cannot contain control characters");
  }
  if (opts.kind !== undefined && !(ITEM_KINDS as readonly string[]).includes(opts.kind)) {
    throw new InvalidError(`unknown item kind: ${opts.kind}`);
  }
  if (opts.dataClass !== undefined && !(DATA_CLASSES as readonly string[]).includes(opts.dataClass)) {
    throw new InvalidError(`unknown data class: ${opts.dataClass}`);
  }
  const scope: ItemScope = opts.scope ?? "all";
  if (!(ITEM_SCOPES as readonly string[]).includes(scope)) {
    throw new InvalidError(`unknown scope: ${scope}`);
  }
  if (opts.sort !== undefined && !(ITEM_SORT_KEYS as readonly string[]).includes(opts.sort)) {
    throw new InvalidError(`unknown sort: ${opts.sort}`);
  }
  if (opts.dir !== undefined && !(SORT_DIRS as readonly string[]).includes(opts.dir)) {
    throw new InvalidError(`unknown sort direction: ${opts.dir}`);
  }
  const sort = opts.sort;
  const dir: SortDir = sort ? (opts.dir ?? (sort === "updated_at" ? "desc" : "asc")) : "desc";
  const legacyAfter = !sort && opts.cursor ? decodeCursor(opts.cursor) : null;
  const sortAfter = sort && opts.cursor ? decodeSortCursor(opts.cursor, sort, dir) : null;

  const collectionId = opts.collectionId?.trim() || undefined;
  const ownerEmail = opts.ownerEmail?.trim().toLowerCase() || undefined;

  const actor = await resolveActor(deps.db, principal);

  const queryPredicate =
    query.length > 0
      ? (() => {
          const pattern = `%${escapeLike(query)}%`;
          return sql`(
            to_tsvector('english', ${items.title}) @@ websearch_to_tsquery('english', ${query})
            OR ${items.title} ILIKE ${pattern} ESCAPE '\\'
            OR ${items.kind}::text ILIKE ${pattern} ESCAPE '\\'
            OR ${users.displayName} ILIKE ${pattern} ESCAPE '\\'
            OR ${users.email} ILIKE ${pattern} ESCAPE '\\'
            OR ${versions.message} ILIKE ${pattern} ESCAPE '\\'
            OR EXISTS (
              SELECT 1 FROM ${itemCollections} ic
              INNER JOIN ${collections} c
                ON c.org_id = ic.org_id AND c.id = ic.collection_id
              WHERE ic.org_id = ${items.orgId}
                AND ic.item_id = ${items.id}
                AND c.name ILIKE ${pattern} ESCAPE '\\'
            )
          )`;
        })()
      : undefined;

  const collectionPredicate = collectionId
    ? sql`EXISTS (
        SELECT 1 FROM ${itemCollections} ic
        WHERE ic.org_id = ${items.orgId}
          AND ic.item_id = ${items.id}
          AND ic.collection_id = ${collectionId}
      )`
    : undefined;

  const scopePredicate =
    scope === "owned"
      ? actor.userId
        ? eq(items.ownerUserId, actor.userId)
        : sql`FALSE`
      : scope === "shared"
        ? actor.userId
          ? sql`${items.ownerUserId} <> ${actor.userId}`
          : undefined
        : scope === "review"
          ? itemNeedsReviewSql(actor)
          : undefined;

  const updatedExpr = sql`COALESCE(${versions.createdAt}, ${items.createdAt})`;
  const kindLabelExpr = sql`(CASE ${items.kind} WHEN 'docx' THEN 'word' WHEN 'xlsx' THEN 'excel' ELSE ${items.kind}::text END)`;
  const sortExpr =
    sort === "updated_at"
      ? updatedExpr
      : sort === "title"
        ? sql`lower(${items.title})`
        : sort === "kind"
          ? kindLabelExpr
          : items.createdAt;
  const sortKeySelect =
    !sort || sort === "updated_at"
      ? sql<string>`to_char(${sortExpr} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
      : sql<string>`${sortExpr}`;

  const cursorPredicate = legacyAfter
    ? sql`(${items.createdAt}, ${items.id}) < (${legacyAfter.ts}::timestamptz, ${legacyAfter.id})`
    : sortAfter
      ? sort === "updated_at"
        ? dir === "asc"
          ? sql`(${updatedExpr}, ${items.id}) > (${sortAfter.key}::timestamptz, ${sortAfter.id})`
          : sql`(${updatedExpr}, ${items.id}) < (${sortAfter.key}::timestamptz, ${sortAfter.id})`
        : dir === "asc"
          ? sql`(${sortExpr}, ${items.id}) > (${sortAfter.key}, ${sortAfter.id})`
          : sql`(${sortExpr}, ${items.id}) < (${sortAfter.key}, ${sortAfter.id})`
      : undefined;

  const orderByClauses = sort
    ? dir === "asc"
      ? [asc(sortExpr), asc(items.id)]
      : [desc(sortExpr), desc(items.id)]
    : [desc(items.createdAt), desc(items.id)];

  const rows = await deps.db
    .select({
      item: items,
      rank: roleRankSql(actor, { includeLink: true }),
      sortKey: sortKeySelect,
      ...itemMetaColumns,
    })
    .from(items)
    .leftJoin(users, itemOwnerJoin)
    .leftJoin(versions, itemCurrentVersionJoin)
    .where(
      and(
        visibleItemWhere(actor),
        sql`${roleRankSql(actor, { includeLink: false })} > 0`,
        opts.kind ? eq(items.kind, opts.kind) : undefined,
        opts.dataClass ? eq(items.dataClass, opts.dataClass) : undefined,
        ownerEmail ? eq(users.email, ownerEmail) : undefined,
        scopePredicate,
        collectionPredicate,
        queryPredicate,
        cursorPredicate,
      ),
    )
    .orderBy(...orderByClauses)
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const colMap = await listCollectionsForItems(
    deps.db,
    actor.orgId,
    page.map((r) => r.item.id),
  );
  const readyCoverVersions = await listReadyCoverVersions(
    deps.db,
    actor.orgId,
    page.map((r) => r.item.currentVersionId),
  );
  const entries = page.map(({ item, rank, sortKey: _sortKey, ...meta }) => {
    const view = toItemView(item, rank, meta);
    view.collections = colMap.get(item.id) ?? [];
    view.hasCover = item.currentVersionId !== null && readyCoverVersions.has(item.currentVersionId);
    return view;
  });
  if (opts.includeSummary) {
    await attachItemSummaries(deps.db, actor, entries);
  }
  const nextCursor =
    rows.length > limit && last
      ? sort
        ? encodeSortCursor(sort, dir, last.sortKey, last.item.id)
        : encodeCursor(last.sortKey, last.item.id)
      : null;
  return { entries, nextCursor };
}

/**
 * One page of `listItems` (same rule, same order: newest first, organisation-link-only
 * items not listed). `limit` is 1–100 (default 50). The cursor is opaque.
 */
export async function listItemsPage(
  deps: CoreDeps,
  principal: Principal,
  opts: { limit?: number; cursor?: string } = {},
): Promise<Page<ItemView>> {
  return searchItemsPage(deps, principal, opts);
}
