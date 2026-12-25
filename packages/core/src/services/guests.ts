// Scoped per-item external guest invitations.
//
// Invariants:
// - Zero raw guest tokens stored in Postgres: only SHA-256 hex (`token_hash`) is persisted.
// - Owner in person creates and revokes guest links (agents refused 403).
// - Customer-class items are refused (400) until dedicated customer-sharing rules exist.
// - Uniform 404 on unknown, expired, revoked, or deleted-item guest links.
// - Strictly scoped to ONE item's current version or its pinned HTML version; zero org directory, zero owner details,
//   zero comments, zero internal connectors, and static-only HTML rendering.

import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { type Principal, RANK, resolveActor, shareDenialReason } from "../access.js";
import { actorFields, deny, runAudited, writeAudit } from "../audit.js";
import { verifyBlob } from "../blobstore/index.js";
import type { Executor } from "../db/client.js";
import {
  blobs,
  guestInvites,
  guestStaleApprovals,
  items,
  versionApprovals,
  versionBlobs,
  versions,
} from "../db/schema.js";
import { ConflictError, ForbiddenError, InvalidError, NotFoundError } from "../errors.js";
import { newId } from "../ids.js";
import { type CoreDeps, type ItemRow, requireItem } from "./common.js";
import type { DataClass, ItemKind } from "./items.js";
import { type ShareActorVerification, verifyActorCredentialTx } from "./sharing.js";

export const GUEST_TOKEN_PREFIX = "ahg_";
export const MAX_ACTIVE_GUEST_INVITES_PER_ITEM = 50;
export const DEFAULT_GUEST_EXPIRY_DAYS = 7;
export const MAX_GUEST_EXPIRY_DAYS = 90;
export const MAX_WATERMARK_LENGTH = 120;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Pre-pin servers accept only ahg_. A pinned link must never serve the current
// version if a request reaches an older process during an upgrade or rollback.
const PINNED_TOKEN_PREFIX = "ahgp_";
const GUEST_TOKEN_RE = /^ahgp?_[A-Za-z0-9_-]{32,128}$/;

export type GuestInviteStatus = "active" | "expired" | "revoked" | "paused";

export interface GuestInviteView {
  id: string;
  itemId: string;
  pinnedVersionId: string | null;
  pinnedVersionNumber?: number;
  canResume?: boolean;
  email: string;
  displayName: string;
  allowDownload: boolean;
  watermarkText: string | null;
  status: GuestInviteStatus;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
  lastAccessedAt: Date | null;
}

export interface CreateGuestInviteInput {
  pinnedVersionId?: string;
  email: string;
  displayName?: string | undefined;
  expiresInDays?: number | undefined;
  allowDownload?: boolean | undefined;
  watermarkText?: string | null | undefined;
  actorVerification?: ShareActorVerification;
}

export interface GuestItemAccess {
  inviteId: string;
  pinned?: boolean;
  orgId: string;
  email: string;
  displayName: string;
  allowDownload: boolean;
  watermarkText: string | null;
  expiresAt: Date;
  item: {
    id: string;
    title: string;
    kind: ItemKind;
    dataClass: DataClass;
    versionId: string;
    versionNumber: number;
    updatedAt: Date;
  };
}

export interface CreateGuestInviteOptions {
  /** Whether the hub can render an inline preview for this item without requiring download. */
  canPreview?: (item: { kind: ItemKind; dataClass: DataClass }) => boolean;
}

export function hashGuestToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

function generateGuestToken(pinned: boolean): string {
  return `${pinned ? PINNED_TOKEN_PREFIX : GUEST_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
}

function toView(row: typeof guestInvites.$inferSelect, nowMs = Date.now()): GuestInviteView {
  const status: GuestInviteStatus = row.revokedAt
    ? "revoked"
    : row.expiresAt.getTime() <= nowMs
      ? "expired"
      : row.pausedAt
        ? "paused"
        : "active";
  return {
    id: row.id,
    itemId: row.itemId,
    pinnedVersionId: row.pinnedVersionId,
    email: row.email,
    displayName: row.displayName,
    allowDownload: row.allowDownload,
    watermarkText: row.watermarkText,
    status,
    expiresAt: row.expiresAt,
    revokedAt: row.revokedAt,
    createdAt: row.createdAt,
    lastAccessedAt: row.lastAccessedAt,
  };
}

export async function createGuestInvite(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  input: CreateGuestInviteInput,
  opts?: CreateGuestInviteOptions,
): Promise<{ invite: GuestInviteView; token: string }> {
  const normalizedEmail = input.email.trim().toLowerCase();
  if (!normalizedEmail || normalizedEmail.length > 254 || !EMAIL_RE.test(normalizedEmail)) {
    throw new InvalidError("invalid guest email address");
  }
  const displayName = (input.displayName ?? "").trim();
  if (displayName.length > 120) {
    throw new InvalidError("guest display name must be at most 120 characters");
  }
  const expiresInDays = input.expiresInDays ?? DEFAULT_GUEST_EXPIRY_DAYS;
  if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > MAX_GUEST_EXPIRY_DAYS) {
    throw new InvalidError(`expires_in_days must be an integer from 1 to ${MAX_GUEST_EXPIRY_DAYS}`);
  }
  const rawWatermark = input.watermarkText?.trim() ?? "";
  if (rawWatermark.length > MAX_WATERMARK_LENGTH) {
    throw new InvalidError(`watermark_text must be at most ${MAX_WATERMARK_LENGTH} characters`);
  }
  const watermarkText = rawWatermark.length > 0 ? rawWatermark : null;
  const allowDownload = input.allowDownload === true;

  const actor = await resolveActor(deps.db, principal);
  const pinned = input.pinnedVersionId !== undefined;
  const rawToken = generateGuestToken(pinned);
  const tokenHash = hashGuestToken(rawToken);
  const inviteId = newId("guestInvite");

  const row = await runAudited(deps.db, async (tx) => {
    await verifyActorCredentialTx(tx, actor, "guest.invite", [], input.actorVerification, { itemId });
    const { item } = await requireItem(tx, actor, "guest.invite", itemId, RANK.viewer, { lock: true });
    if (actor.agentId !== null) {
      throw deny(
        actor,
        "guest.invite",
        new ForbiddenError("external guest links can only be created by the owner in person"),
        "agent_forbidden",
        { itemId: item.id },
      );
    }
    if (item.ownerUserId !== actor.userId) {
      throw deny(
        actor,
        "guest.invite",
        new ForbiddenError("only the owner can create external guest links"),
        "not_owner",
        { itemId: item.id },
      );
    }
    if (item.dataClass === "customer") {
      throw deny(
        actor,
        "guest.invite",
        new InvalidError("external guest links are not allowed on customer items"),
        "customer_data_class",
        { itemId: item.id },
      );
    }
    if (
      !allowDownload &&
      (item.kind === "docx" || item.kind === "xlsx") &&
      opts?.canPreview &&
      !opts.canPreview({ kind: item.kind as ItemKind, dataClass: item.dataClass as DataClass })
    ) {
      throw deny(
        actor,
        "guest.invite",
        new InvalidError(
          "downloads must be enabled for external guest links on this document because server preview is not configured",
        ),
        "preview_not_configured",
        { itemId: item.id },
      );
    }

    // Approval changes and version writes take this same item lock. Require
    // a specific current version, never silently substitute a later revision.
    if (pinned) {
      if (item.kind !== "html") {
        throw deny(
          actor,
          "guest.invite",
          new InvalidError("only HTML guest links can be pinned"),
          "unsupported_kind",
          { itemId },
        );
      }
      if (!item.currentVersionId || item.currentVersionId !== input.pinnedVersionId) {
        throw deny(
          actor,
          "guest.invite",
          new ConflictError("the current version has changed"),
          "stale_version",
          { itemId },
        );
      }
      if (!(await pinnableVersion(tx, item))) {
        throw deny(
          actor,
          "guest.invite",
          new ConflictError(
            "another person must approve after the last objection and all reviews must be complete",
          ),
          "approval_required",
          { itemId },
        );
      }
    }

    const [countRow] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(guestInvites)
      .where(
        and(
          eq(guestInvites.orgId, item.orgId),
          eq(guestInvites.itemId, item.id),
          isNull(guestInvites.revokedAt),
          sql`${guestInvites.expiresAt} > now()`,
        ),
      );
    if ((countRow?.n ?? 0) >= MAX_ACTIVE_GUEST_INVITES_PER_ITEM) {
      throw new ConflictError(
        `at most ${MAX_ACTIVE_GUEST_INVITES_PER_ITEM} active external guest links are allowed per item`,
      );
    }

    const expiresAt = new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000);
    const [inserted] = await tx
      .insert(guestInvites)
      .values({
        id: inviteId,
        orgId: item.orgId,
        itemId: item.id,
        pinnedVersionId: input.pinnedVersionId ?? null,
        pinnedTitle: pinned ? item.title : null,
        email: normalizedEmail,
        displayName,
        tokenHash,
        allowDownload,
        watermarkText,
        expiresAt,
        createdByUserId: actor.userId,
      })
      .returning();

    if (!inserted) throw new Error("failed to create guest invite");

    await writeAudit(tx, {
      ...actorFields(actor),
      action: "guest.invite",
      outcome: "allowed",
      itemId: item.id,
      ...(pinned ? { versionId: input.pinnedVersionId } : {}),
      detail: {
        inviteId: inserted.id,
        allowDownload,
        hasWatermark: watermarkText !== null,
        expiresInDays,
      },
    });
    return inserted;
  });

  return { invite: toView(row), token: rawToken };
}

// Use the same predicate for the owner's view and the locked writes. A new
// invitation also needs all pending reviews to finish. Resuming an existing
// one excludes both the present owner and the original invitation creator.
function hasGuestApproval(ownerId: string, action: "issue" | "resume") {
  const resume = action === "resume";
  const versionId = resume ? guestInvites.pinnedVersionId : versions.id;
  return sql<boolean>`coalesce((
    select bool_or(a.status = 'approved' and stale.version_id is null
                   and a.reviewer_user_id <> ${ownerId}
                   ${resume ? sql`and a.reviewer_user_id <> ${guestInvites.createdByUserId}` : sql``})
           and not bool_or(a.status = 'changes_requested')
           ${resume ? sql`` : sql`and not bool_or(a.status = 'pending')`}
    from ${versionApprovals} a
    left join ${guestStaleApprovals} stale using (version_id, reviewer_user_id)
    where a.version_id = ${versionId}
  ), false)`;
}

async function pinnableVersion(tx: Executor, item: ItemRow): Promise<string | null> {
  if (item.kind !== "html" || item.dataClass === "customer" || !item.currentVersionId) return null;
  const [row] = await tx
    .select({ id: versions.id })
    .from(versions)
    .where(
      and(
        eq(versions.id, item.currentVersionId),
        eq(versions.itemId, item.id),
        hasGuestApproval(item.ownerUserId, "issue"),
      ),
    );
  return row?.id ?? null;
}

function canResumePin(ownerId: string) {
  return sql<boolean>`case when ${guestInvites.pausedAt} is null then false else ${hasGuestApproval(ownerId, "resume")} end`;
}

export async function listGuestInvites(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
): Promise<GuestInviteView[]> {
  return (await getGuestInviteState(deps, principal, itemId)).invites;
}

export async function getGuestInviteState(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
): Promise<{ invites: GuestInviteView[]; pinnableVersionId: string | null }> {
  const actor = await resolveActor(deps.db, principal);
  return runAudited(
    deps.db,
    async (tx) => {
      const { item } = await requireItem(tx, actor, "guest.invite", itemId, RANK.viewer, { lock: false });
      const reason = shareDenialReason(actor, item.ownerUserId);
      if (reason) {
        throw deny(
          actor,
          "guest.invite",
          new ForbiddenError("only the owner can view external guest links"),
          reason,
          { itemId: item.id },
        );
      }
      const rows = await tx
        .select({
          invite: guestInvites,
          pinnedVersionNumber: versions.number,
          canResume: canResumePin(item.ownerUserId),
        })
        .from(guestInvites)
        .leftJoin(versions, eq(guestInvites.pinnedVersionId, versions.id))
        .where(and(eq(guestInvites.orgId, item.orgId), eq(guestInvites.itemId, item.id)))
        .orderBy(desc(guestInvites.createdAt), desc(guestInvites.id));
      const nowMs = Date.now();
      const invites = rows.map(({ invite, pinnedVersionNumber, canResume }) => {
        const view = toView(invite, nowMs);
        return {
          ...view,
          ...(pinnedVersionNumber !== null ? { pinnedVersionNumber } : {}),
          ...(view.status === "paused" ? { canResume } : {}),
        };
      });
      return { invites, pinnableVersionId: await pinnableVersion(tx, item) };
    },
    { isolationLevel: "repeatable read" },
  );
}

export async function resumeGuestInvite(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  inviteId: string,
  actorVerification?: ShareActorVerification,
): Promise<GuestInviteView> {
  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    await verifyActorCredentialTx(tx, actor, "guest.resume", [], actorVerification, { itemId });
    const { item } = await requireItem(tx, actor, "guest.resume", itemId, RANK.viewer, { lock: true });
    if (actor.agentId !== null || item.ownerUserId !== actor.userId) {
      throw deny(
        actor,
        "guest.resume",
        new ForbiddenError("only the owner can resume a link in person"),
        "not_owner",
        { itemId },
      );
    }
    if (item.kind !== "html" || item.dataClass === "customer") throw new NotFoundError("guest invite");
    const [row] = await tx
      .select({ invite: guestInvites, canResume: canResumePin(item.ownerUserId) })
      .from(guestInvites)
      .where(
        and(
          eq(guestInvites.id, inviteId),
          eq(guestInvites.itemId, itemId),
          eq(guestInvites.orgId, item.orgId),
        ),
      )
      .for("update");
    if (!row?.invite.pinnedVersionId) throw new NotFoundError("guest invite");
    const { invite, canResume } = row;
    if (toView(invite).status !== "paused") throw new ConflictError("only a paused link can resume");
    if (!canResume) {
      throw new ConflictError(
        "this version needs another person's approval after the latest objection and no outstanding change requests",
      );
    }
    const [updated] = await tx
      .update(guestInvites)
      .set({ pausedAt: null })
      .where(
        and(
          eq(guestInvites.id, inviteId),
          isNull(guestInvites.revokedAt),
          sql`${guestInvites.expiresAt} > clock_timestamp()`,
        ),
      )
      .returning();
    if (!updated) throw new NotFoundError("guest invite");
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "guest.resume",
      outcome: "allowed",
      itemId,
      versionId: invite.pinnedVersionId,
      detail: { inviteId },
    });
    return toView(updated);
  });
}

export async function revokeGuestInvite(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  inviteId: string,
  opts: { actorVerification?: ShareActorVerification } = {},
): Promise<GuestInviteView> {
  const actor = await resolveActor(deps.db, principal);
  const row = await runAudited(deps.db, async (tx) => {
    await verifyActorCredentialTx(tx, actor, "guest.revoke", [], opts.actorVerification, { itemId });
    const { item } = await requireItem(tx, actor, "guest.revoke", itemId, RANK.viewer, { lock: true });
    if (actor.agentId !== null) {
      throw deny(
        actor,
        "guest.revoke",
        new ForbiddenError("external guest links can only be revoked by the owner in person"),
        "agent_forbidden",
        { itemId: item.id },
      );
    }
    if (item.ownerUserId !== actor.userId) {
      throw deny(
        actor,
        "guest.revoke",
        new ForbiddenError("only the owner can revoke external guest links"),
        "not_owner",
        { itemId: item.id },
      );
    }
    const [existing] = await tx
      .select()
      .from(guestInvites)
      .where(
        and(
          eq(guestInvites.id, inviteId),
          eq(guestInvites.orgId, item.orgId),
          eq(guestInvites.itemId, item.id),
        ),
      );
    if (!existing) throw new NotFoundError("guest invite");
    const updated = existing.revokedAt
      ? existing
      : ((
          await tx
            .update(guestInvites)
            .set({ revokedAt: sql`now()` })
            .where(eq(guestInvites.id, existing.id))
            .returning()
        )[0] ?? existing);

    await writeAudit(tx, {
      ...actorFields(actor),
      action: "guest.revoke",
      outcome: "allowed",
      itemId: item.id,
      detail: { inviteId: updated.id },
    });
    return updated;
  });
  return toView(row);
}

/**
 * Verifies a raw guest token and returns strictly scoped read access to ONE live item's selected
 * version. Uniformly throws NotFoundError for malformed, unknown, expired, revoked, customer, or
 * deleted-item links so nothing about internal items is leaked.
 */
export async function resolveGuestAccess(
  deps: CoreDeps,
  rawToken: string,
  opts: { auditOpen?: boolean } = {},
): Promise<GuestItemAccess> {
  if (!GUEST_TOKEN_RE.test(rawToken)) {
    throw new NotFoundError("guest link");
  }
  const tokenHash = hashGuestToken(rawToken);
  const pinned = rawToken.startsWith(PINNED_TOKEN_PREFIX);
  return deps.db.transaction(async (tx) => {
    const [row] = await tx
      .select({
        invite: guestInvites,
        item: items,
        version: versions,
      })
      .from(guestInvites)
      .innerJoin(items, and(eq(items.orgId, guestInvites.orgId), eq(items.id, guestInvites.itemId)))
      .innerJoin(
        versions,
        and(
          eq(versions.itemId, items.id),
          eq(versions.id, pinned ? guestInvites.pinnedVersionId : items.currentVersionId),
        ),
      )
      .where(
        and(
          eq(guestInvites.tokenHash, tokenHash),
          pinned ? eq(items.kind, "html") : isNull(guestInvites.pinnedVersionId),
          isNull(guestInvites.pausedAt),
          isNull(guestInvites.revokedAt),
          sql`${guestInvites.expiresAt} > now()`,
          isNull(items.deletedAt),
        ),
      )
      .limit(1);

    if (!row || row.item.dataClass === "customer") {
      throw new NotFoundError("guest link");
    }

    // A pause or revocation may commit while this request waits to update
    // the row. Recheck on the write before returning access.
    const [stillLive] = await tx
      .update(guestInvites)
      .set({ lastAccessedAt: sql`now()` })
      .where(
        and(
          eq(guestInvites.id, row.invite.id),
          isNull(guestInvites.pausedAt),
          isNull(guestInvites.revokedAt),
          sql`${guestInvites.expiresAt} > clock_timestamp()`,
        ),
      )
      .returning({ id: guestInvites.id });
    if (!stillLive) throw new NotFoundError("guest link");

    if (opts.auditOpen !== false) {
      await writeAudit(tx, {
        orgId: row.item.orgId,
        action: "guest.open",
        outcome: "allowed",
        itemId: row.item.id,
        versionId: row.version.id,
        detail: { inviteId: row.invite.id },
      });
    }

    return {
      inviteId: row.invite.id,
      pinned,
      orgId: row.item.orgId,
      email: row.invite.email,
      displayName: row.invite.displayName,
      allowDownload: row.invite.allowDownload,
      watermarkText: row.invite.watermarkText,
      expiresAt: row.invite.expiresAt,
      item: {
        id: row.item.id,
        title: row.invite.pinnedTitle ?? row.item.title,
        kind: row.item.kind as ItemKind,
        dataClass: row.item.dataClass as DataClass,
        versionId: row.version.id,
        versionNumber: row.version.number,
        updatedAt: row.version.createdAt,
      },
    };
  });
}

/**
 * Reads the original bytes of a guest-invited item's selected version outside any DB transaction.
 * Enforces `allowDownload` when `forDownload` is true.
 */
export async function readGuestVersionBytes(
  deps: CoreDeps,
  rawToken: string,
  opts: { forDownload: boolean; beforeRead?: (access: GuestItemAccess, size: number) => Promise<void> },
): Promise<{
  access: GuestItemAccess;
  bytes: Uint8Array;
  mediaType: string;
  sha256: string;
  size: number;
}> {
  const access = await resolveGuestAccess(deps, rawToken, { auditOpen: true });
  if (opts.forDownload && !access.allowDownload) {
    throw new ForbiddenError("downloading is disabled for this guest link");
  }
  const [blobRow] = await deps.db
    .select({
      sha256: blobs.sha256,
      mediaType: blobs.mediaType,
      size: blobs.size,
    })
    .from(versionBlobs)
    .innerJoin(blobs, and(eq(blobs.orgId, versionBlobs.orgId), eq(blobs.sha256, versionBlobs.blobSha256)))
    .where(and(eq(versionBlobs.versionId, access.item.versionId), eq(versionBlobs.role, "original")))
    .limit(1);

  if (!blobRow) throw new NotFoundError("version content");
  await opts.beforeRead?.(access, blobRow.size);
  const ref = { namespace: access.orgId, sha256: blobRow.sha256, size: blobRow.size };
  const bytes = verifyBlob(ref, await deps.blobs.get(ref));
  // A guest can lose access during a slow download. HTML preview endpoints also
  // recheck access after preparation, before handing back their rendered result.
  if (opts.forDownload) {
    const current = await resolveGuestAccess(deps, rawToken, { auditOpen: false });
    if (!current.allowDownload || current.item.versionId !== access.item.versionId) {
      throw new NotFoundError("guest link");
    }
  }
  return {
    access,
    bytes,
    mediaType: blobRow.mediaType,
    sha256: blobRow.sha256,
    size: blobRow.size,
  };
}

/**
 * Resolves a guest link and locates its current version's original blob metadata without reading
 * bytes or auditing `guest.open`. Used by guest PDF preview rendition builds.
 */
export async function locateGuestOriginalBlob(
  deps: CoreDeps,
  rawToken: string,
): Promise<{
  access: GuestItemAccess;
  sha256: string;
  mediaType: string;
  size: number;
}> {
  const access = await resolveGuestAccess(deps, rawToken, { auditOpen: false });
  const [blobRow] = await deps.db
    .select({
      sha256: blobs.sha256,
      mediaType: blobs.mediaType,
      size: blobs.size,
    })
    .from(versionBlobs)
    .innerJoin(blobs, and(eq(blobs.orgId, versionBlobs.orgId), eq(blobs.sha256, versionBlobs.blobSha256)))
    .where(and(eq(versionBlobs.versionId, access.item.versionId), eq(versionBlobs.role, "original")))
    .limit(1);
  if (!blobRow) throw new NotFoundError("version content");
  return {
    access,
    sha256: blobRow.sha256,
    mediaType: blobRow.mediaType,
    size: blobRow.size,
  };
}

/**
 * Re-verifies that a guest link is still active and still points at the rendition's version, then
 * writes an allowed `guest.open` audit row atomically when a rendered PDF preview is delivered.
 * Returns null (without auditing) if a newer version became current before delivery.
 */
export async function recordGuestRenditionRead(
  deps: CoreDeps,
  rawToken: string,
  rendition: {
    itemId: string;
    versionId: string;
    kind: string;
    producer: string;
    producerVersion: string;
    sha256: string;
    size: number;
  },
  signal?: AbortSignal,
): Promise<GuestItemAccess | null> {
  if (!GUEST_TOKEN_RE.test(rawToken)) {
    throw new NotFoundError("guest link");
  }
  const tokenHash = hashGuestToken(rawToken);
  return deps.db.transaction(async (tx) => {
    // Lock `items` before `guest_invites` (the same lock order used by revokeGuestInvite and
    // addVersion) so a concurrent revocation, deletion, or new version cannot race with delivery.
    const [lockedItem] = await tx
      .select()
      .from(items)
      .where(and(eq(items.id, rendition.itemId), isNull(items.deletedAt)))
      .for("update");

    if (!lockedItem || lockedItem.dataClass === "customer") {
      throw new NotFoundError("guest link");
    }

    const [invite] = await tx
      .select()
      .from(guestInvites)
      .where(
        and(
          eq(guestInvites.orgId, lockedItem.orgId),
          eq(guestInvites.itemId, lockedItem.id),
          eq(guestInvites.tokenHash, tokenHash),
          isNull(guestInvites.revokedAt),
        ),
      )
      .for("update")
      .limit(1);

    if (!invite) {
      throw new NotFoundError("guest link");
    }
    // Evaluate wall-clock expiry in a separate statement AFTER both row locks are held so
    // PostgreSQL cannot evaluate clock_timestamp() before waiting on a lock.
    const [clockCheck] = await tx
      .select({ expired: sql<boolean>`${guestInvites.expiresAt} <= clock_timestamp()` })
      .from(guestInvites)
      .where(eq(guestInvites.id, invite.id))
      .limit(1);
    if (!clockCheck || clockCheck.expired) {
      throw new NotFoundError("guest link");
    }
    if (!lockedItem.currentVersionId || lockedItem.currentVersionId !== rendition.versionId) {
      return null;
    }
    const [version] = await tx
      .select()
      .from(versions)
      .where(eq(versions.id, lockedItem.currentVersionId))
      .limit(1);
    if (!version) {
      return null;
    }
    if (signal?.aborted) {
      throw new InvalidError("the request was closed before the answer");
    }
    await tx.update(guestInvites).set({ lastAccessedAt: sql`now()` }).where(eq(guestInvites.id, invite.id));
    await writeAudit(tx, {
      orgId: lockedItem.orgId,
      action: "guest.open",
      outcome: "allowed",
      itemId: lockedItem.id,
      versionId: rendition.versionId,
      detail: {
        inviteId: invite.id,
        rendition: rendition.kind,
        producer: rendition.producer,
        producerVersion: rendition.producerVersion,
        sha256: rendition.sha256,
        size: rendition.size,
      },
    });
    return {
      inviteId: invite.id,
      orgId: lockedItem.orgId,
      email: invite.email,
      displayName: invite.displayName,
      allowDownload: invite.allowDownload,
      watermarkText: invite.watermarkText,
      expiresAt: invite.expiresAt,
      item: {
        id: lockedItem.id,
        title: lockedItem.title,
        kind: lockedItem.kind as ItemKind,
        dataClass: lockedItem.dataClass as DataClass,
        versionId: version.id,
        versionNumber: version.number,
        updatedAt: version.createdAt,
      },
    };
  });
}
