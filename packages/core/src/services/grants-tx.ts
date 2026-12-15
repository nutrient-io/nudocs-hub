// Grant and link-mode writes that run inside a caller's transaction. INTERNAL: not exported
// from the package index. Every caller must already have authorised the actor as a sharer
// of `item` (sharing.ts `requireSharer`, or publishItem's own share-scope check), because
// these helpers do not check it again. Each helper writes its own audit row.

import { and, eq } from "drizzle-orm";
import type { Actor } from "../access.js";
import { actorFields, writeAudit } from "../audit.js";
import type { Executor } from "../db/client.js";
import { agents, grants, items, users } from "../db/schema.js";
import { InvalidError } from "../errors.js";
import { newId } from "../ids.js";
import type { ItemRow } from "./common.js";
import { normalizeEmail } from "./identity.js";
import { requestItemViewerDocumentDeletes } from "./viewer-documents.js";
import { requestWorkingCopyRekey } from "./working-copies.js";

/**
 * What a sharing change leaves for its caller to do after commit: the viewer copies it queued
 * for deletion (`access_revoked`), to delete at the provider with purgeViewerDocuments. A caller
 * that passes none leaves them to the scheduled purge.
 */
export interface SharingEffects {
  viewerDocumentIds: string[];
  /** Working copies to re-key after commit: rekeyWorkingCopies. */
  workingCopyIds: string[];
  /** Draft blobs released by `access_lost` DOCX edit finalisation: purgePendingBlobs. */
  blobPurgeIds: string[];
}

/**
 * A viewer session token (a DWS JWT) cannot be revoked and works until it expires, from any
 * origin; deleting the provider's copy it is bound to is the only way to stop it ("revoke on
 * removal"). So when a change may have taken away someone's ability to open the item, every copy
 * of the item's versions is queued for deletion here, in the change's transaction and under the
 * item row lock requireSharer holds (an opener's reservation reads the item FOR SHARE, so it
 * waits for this and is marked, or comes after it), and deleted after commit, never inside the
 * transaction. The next open uploads again. Whether the person still has access another way is
 * not worked out: revoking too much costs an upload, not access.
 */
async function revokeViewerCopies(tx: Executor, item: ItemRow, effects?: SharingEffects): Promise<number> {
  const ids = await requestItemViewerDocumentDeletes(tx, item.id, "access_revoked");
  effects?.viewerDocumentIds.push(...ids);
  return ids.length;
}

/**
 * Only editors and owners hold tokens that write, on the item's working copy. When a change
 * takes that away from someone, decided from the role before the change (an editor grant removed
 * or lowered, an editor organisation link turned off or lowered: `lowersEditor`), the working
 * copy is queued for a re-key in the change's transaction, under the item row lock, and
 * moved to a new document after commit, which ends every token on the old one.
 */
async function revokeEditing(tx: Executor, item: ItemRow, effects?: SharingEffects): Promise<number> {
  const ids = await requestWorkingCopyRekey(tx, item.id);
  effects?.workingCopyIds.push(...ids);
  return ids.length;
}

const lowersEditor = (before: GrantableRole | null, after: GrantableRole | null) =>
  before === "editor" && after !== "editor";

/** Roles that can be granted. Ownership lives on items.owner_user_id and is not a grant. */
export const GRANTABLE_ROLES = ["viewer", "commenter", "editor"] as const;
export type GrantableRole = (typeof GRANTABLE_ROLES)[number];

export type GrantPrincipal =
  | { principalType: "user"; principalId: string }
  | { principalType: "agent"; principalId: string }
  | { principalType: "org"; principalId: string };

export type LinkModeInput = { mode: "restricted" } | { mode: "organisation"; role?: GrantableRole };

export function assertGrantableRole(role: unknown): asserts role is GrantableRole {
  if (!(GRANTABLE_ROLES as readonly unknown[]).includes(role)) {
    throw new InvalidError("role must be viewer, commenter or editor (ownership is not a grant)");
  }
}

async function validateGrantee(tx: Executor, item: ItemRow, p: GrantPrincipal): Promise<void> {
  switch (p.principalType) {
    case "user": {
      if (p.principalId === item.ownerUserId) throw new InvalidError("cannot change the owner's role");
      const [u] = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.id, p.principalId), eq(users.orgId, item.orgId)));
      if (!u) throw new InvalidError("no such user in this organisation");
      return;
    }
    case "agent": {
      const [a] = await tx
        .select({ kind: agents.kind })
        .from(agents)
        .where(and(eq(agents.id, p.principalId), eq(agents.orgId, item.orgId)));
      if (!a) throw new InvalidError("no such agent in this organisation");
      if (a.kind !== "service") {
        throw new InvalidError(
          "a delegated agent acts with its person's access; share with the person instead",
        );
      }
      return;
    }
    case "org":
      if (p.principalId !== item.orgId)
        throw new InvalidError("can only grant to the item's own organisation");
      return;
    default:
      throw new InvalidError("invalid principal type");
  }
}

/**
 * Creates or changes a grant. Audits `grant.set` with the role before and after. Lowering a
 * person's or the organisation's role from editor re-keys the item's working copy (revokeEditing).
 */
export async function applyGrant(
  tx: Executor,
  actor: Actor,
  item: ItemRow,
  input: GrantPrincipal & { role: GrantableRole },
  effects?: SharingEffects,
): Promise<{ before: GrantableRole | null; after: GrantableRole }> {
  assertGrantableRole(input.role);
  await validateGrantee(tx, item, input);
  const [existing] = await tx
    .select({ id: grants.id, role: grants.role })
    .from(grants)
    .where(
      and(
        eq(grants.itemId, item.id),
        eq(grants.principalType, input.principalType),
        eq(grants.principalId, input.principalId),
      ),
    );
  const before = (existing?.role ?? null) as GrantableRole | null;
  if (existing) {
    await tx
      .update(grants)
      .set({ role: input.role, grantedByUserId: actor.userId as string, grantedByAgentId: actor.agentId })
      .where(eq(grants.id, existing.id));
  } else {
    await tx.insert(grants).values({
      id: newId("grant"),
      orgId: item.orgId,
      itemId: item.id,
      principalType: input.principalType,
      principalId: input.principalId,
      role: input.role,
      grantedByUserId: actor.userId as string,
      grantedByAgentId: actor.agentId,
    });
  }
  const rekeyed =
    input.principalType !== "agent" && lowersEditor(before, input.role)
      ? await revokeEditing(tx, item, effects)
      : null;
  await writeAudit(tx, {
    ...actorFields(actor),
    action: "grant.set",
    outcome: "allowed",
    itemId: item.id,
    detail: {
      principalType: input.principalType,
      principalId: input.principalId,
      before,
      after: input.role,
      ...(rekeyed === null ? {} : { workingCopiesRekeyed: rekeyed }),
    },
  });
  return { before, after: input.role };
}

/**
 * Removes a grant. The owner cannot be removed. Returns false (and audits nothing) if there was
 * no grant. Removing a person's or the organisation's grant revokes the item's viewer copies
 * (revokeViewerCopies) and records how many in the audit row; an agent's does not, since agents
 * never get viewer sessions. Removing an editor grant also re-keys the item's working copy
 * (revokeEditing); removing a viewer or commenter grant does not.
 */
export async function applyRemoveGrant(
  tx: Executor,
  actor: Actor,
  item: ItemRow,
  input: GrantPrincipal,
  effects?: SharingEffects,
): Promise<boolean> {
  if (input.principalType === "user" && input.principalId === item.ownerUserId) {
    throw new InvalidError("cannot remove the owner");
  }
  const removed = await tx
    .delete(grants)
    .where(
      and(
        eq(grants.itemId, item.id),
        eq(grants.principalType, input.principalType),
        eq(grants.principalId, input.principalId),
      ),
    )
    .returning({ role: grants.role });
  const [row] = removed;
  if (!row) return false;
  const revoked = input.principalType === "agent" ? null : await revokeViewerCopies(tx, item, effects);
  // Only the removal of an editor grant takes away a token that writes; a viewer's or commenter's
  // never held one, so the working copy is left alone (review finding 1 on #25).
  const rekeyed =
    input.principalType !== "agent" && lowersEditor(row.role as GrantableRole, null)
      ? await revokeEditing(tx, item, effects)
      : null;
  await writeAudit(tx, {
    ...actorFields(actor),
    action: "grant.remove",
    outcome: "allowed",
    itemId: item.id,
    detail: {
      principalType: input.principalType,
      principalId: input.principalId,
      before: row.role,
      after: null,
      ...(revoked === null ? {} : { viewerDocumentsRevoked: revoked }),
      ...(rekeyed === null ? {} : { workingCopiesRekeyed: rekeyed }),
    },
  });
  return true;
}

/**
 * Grants a role to an existing person by immutable Hub `userId` (never resolving by email).
 * Runs `assertShareableEmail` (when provided) on the resolved user's current email inside the
 * grant transaction so narrowed domain policies apply identically to ID-based and email-based grants.
 */
export async function applyGrantForUserId(
  tx: Executor,
  actor: Actor,
  item: ItemRow,
  input: { userId: string; role: GrantableRole; assertShareableEmail?: (email: string) => void },
  effects?: SharingEffects,
): Promise<{
  before: GrantableRole | null;
  after: GrantableRole;
  userId: string;
  email: string;
  invited: boolean;
}> {
  assertGrantableRole(input.role);
  const [user] = await tx
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(and(eq(users.orgId, item.orgId), eq(users.id, input.userId)));
  if (!user) throw new InvalidError("no such user in this organisation");
  input.assertShareableEmail?.(user.email);
  const r = await applyGrant(
    tx,
    actor,
    item,
    { principalType: "user", principalId: user.id, role: input.role },
    effects,
  );
  return { ...r, userId: user.id, email: user.email, invited: false };
}

/**
 * Pre-creates missing invited user rows in canonical ascending normalized-email order so two
 * concurrent sharing/publish batches inviting the same set of new emails in opposite orders
 * never deadlock on `users_org_email_unique`. Returns the set of emails newly inserted by this call.
 */
export async function ensureInvitedUsersCanonicalOrderTx(
  tx: Executor,
  actor: Actor,
  item: ItemRow,
  emails: readonly string[],
  assertShareableEmail?: (email: string) => void,
): Promise<Set<string>> {
  const uniqueSorted = [...new Set(emails.map((e) => normalizeEmail(e)))].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const invited = new Set<string>();
  for (const email of uniqueSorted) {
    assertShareableEmail?.(email);
    const [existing] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.orgId, item.orgId), eq(users.email, email)));
    if (existing) continue;
    const id = newId("user");
    const inserted = await tx
      .insert(users)
      .values({
        id,
        orgId: item.orgId,
        email,
        displayName: email.slice(0, email.indexOf("@")) || email,
        signedInAt: null,
        invitedByUserId: actor.userId,
      })
      .onConflictDoNothing({ target: [users.orgId, users.email] })
      .returning({ id: users.id });
    if (inserted[0]) {
      invited.add(email);
      await writeAudit(tx, {
        ...actorFields(actor),
        action: "user.invite",
        outcome: "allowed",
        itemId: item.id,
        detail: { userId: id },
      });
    }
  }
  return invited;
}

/**
 * Grants a role to a person by email, creating a not-yet-signed-in user row (audited as
 * `user.invite`) if nobody in the item's organisation has that email.
 */
export async function applyGrantForEmail(
  tx: Executor,
  actor: Actor,
  item: ItemRow,
  input: { email: string; role: GrantableRole },
  effects?: SharingEffects,
): Promise<{ before: GrantableRole | null; after: GrantableRole; userId: string; invited: boolean }> {
  assertGrantableRole(input.role);
  const email = normalizeEmail(input.email);
  let invited = false;
  let [user] = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.orgId, item.orgId), eq(users.email, email)));
  if (!user) {
    const id = newId("user");
    const inserted = await tx
      .insert(users)
      .values({
        id,
        orgId: item.orgId,
        email,
        displayName: email.slice(0, email.indexOf("@")) || email,
        signedInAt: null,
        invitedByUserId: actor.userId,
      })
      .onConflictDoNothing({ target: [users.orgId, users.email] })
      .returning({ id: users.id });
    if (inserted[0]) {
      invited = true;
      await writeAudit(tx, {
        ...actorFields(actor),
        action: "user.invite",
        outcome: "allowed",
        itemId: item.id,
        detail: { userId: id },
      });
      user = inserted[0];
    } else {
      [user] = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.orgId, item.orgId), eq(users.email, email)));
    }
  }
  if (!user) throw new Error("invited user vanished");
  const r = await applyGrant(
    tx,
    actor,
    item,
    { principalType: "user", principalId: user.id, role: input.role },
    effects,
  );
  return { ...r, userId: user.id, invited };
}

/** Removes a person's grant by email. False if there was no such user or grant. */
export async function applyRemoveGrantForEmail(
  tx: Executor,
  actor: Actor,
  item: ItemRow,
  input: { email: string },
  effects?: SharingEffects,
): Promise<boolean> {
  const email = normalizeEmail(input.email);
  const [user] = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.orgId, item.orgId), eq(users.email, email)));
  if (!user) return false;
  return applyRemoveGrant(tx, actor, item, { principalType: "user", principalId: user.id }, effects);
}

/**
 * Sets link mode (`organisation` defaults to viewer). Audits `item.link_mode` with before and
 * after. Turning the organisation link off revokes the item's viewer copies
 * (revokeViewerCopies) and records how many in the audit row; changing the link's role does
 * not, since every role can view and every view session is read-only. A link that carried
 * editor, turned off or lowered, re-keys the item's working copy (revokeEditing).
 */
export async function applyLinkMode(
  tx: Executor,
  actor: Actor,
  item: ItemRow,
  input: LinkModeInput,
  effects?: SharingEffects,
): Promise<{ mode: "restricted" | "organisation"; role: GrantableRole | null }> {
  let role: GrantableRole | null = null;
  if (input.mode === "organisation") {
    role = input.role ?? "viewer";
    assertGrantableRole(role);
  } else if (input.mode !== "restricted") {
    throw new InvalidError("mode must be restricted or organisation");
  }
  await tx.update(items).set({ linkMode: input.mode, linkRole: role }).where(eq(items.id, item.id));
  // `item` is the row read under the lock, so its link mode is the one before this change.
  const revoked =
    item.linkMode === "organisation" && input.mode === "restricted"
      ? await revokeViewerCopies(tx, item, effects)
      : null;
  // Editing is taken away only when the link carried editor before: turned off (role null) or
  // lowered. A viewer or commenter link never gave anyone a token that writes.
  const rekeyed =
    item.linkMode === "organisation" &&
    lowersEditor(item.linkRole as GrantableRole | null, input.mode === "restricted" ? null : role)
      ? await revokeEditing(tx, item, effects)
      : null;
  await writeAudit(tx, {
    ...actorFields(actor),
    action: "item.link_mode",
    outcome: "allowed",
    itemId: item.id,
    detail: {
      before: { mode: item.linkMode, role: item.linkRole },
      after: { mode: input.mode, role },
      ...(revoked === null ? {} : { viewerDocumentsRevoked: revoked }),
      ...(rekeyed === null ? {} : { workingCopiesRekeyed: rekeyed }),
    },
  });
  return { mode: input.mode, role };
}
