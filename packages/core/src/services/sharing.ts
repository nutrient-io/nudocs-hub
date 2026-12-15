import { and, asc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { type Actor, type Principal, RANK, resolveActor, type Scope, shareDenialReason } from "../access.js";
import { type AuditAction, deny, runAudited } from "../audit.js";
import type { Executor } from "../db/client.js";
import { agents, agentTokens, grants, orgFeatureFlags, users } from "../db/schema.js";
import { ForbiddenError, InvalidError } from "../errors.js";
import { normalizeId } from "../ids.js";
import { type CoreDeps, type ItemRow, requireItem, requireTokenUnexpiredNow } from "./common.js";
import type { FeatureFlagMap } from "./feature-flags.js";
import {
  applyGrant,
  applyGrantForEmail,
  applyGrantForUserId,
  applyLinkMode,
  applyRemoveGrant,
  applyRemoveGrantForEmail,
  assertGrantableRole,
  ensureInvitedUsersCanonicalOrderTx,
  type GrantableRole,
  type GrantPrincipal,
  type LinkModeInput,
  type SharingEffects,
} from "./grants-tx.js";
import { normalizeEmail } from "./identity.js";
import { purgePendingBlobs } from "./purge.js";
import { purgeViewerDocuments } from "./viewer-documents.js";
import { rekeyWorkingCopiesAfterCommit } from "./working-copies.js";

export { GRANTABLE_ROLES, type GrantableRole, type GrantPrincipal, type LinkModeInput } from "./grants-tx.js";

export interface ShareActorVerification {
  /** Expected browser session generation (for `AUTH_MODE=oidc` human sessions). */
  expectedSessionGen?: number;
  /** Active canonical OIDC issuer in `AUTH_MODE=oidc`, or `null`/undefined outside OIDC mode. */
  expectedOidcIssuer?: string | null;
  /** Optional email-domain check matching `ALLOWED_EMAIL_DOMAINS`. */
  isActorAllowed?: (email: string) => boolean;
  /** When set for a bearer-backed agent actor, rechecks live `agent_tokens` flag under the org lock. */
  requireAgentTokensEnabled?: { defaults: FeatureFlagMap };
}

/**
 * Re-verifies an acting user/agent's live session, domain eligibility, feature flag, and bearer
 * token under the canonical lock order BEFORE acquiring any item or storage lock:
 * `oidc-signin:<org>` (shared) -> `org-feature-flag:<org>:agent_tokens` (shared, when applicable)
 * -> `users FOR SHARE` -> `agent_tokens FOR SHARE`.
 */
export async function verifyActorCredentialTx(
  tx: Executor,
  actor: Actor,
  action: AuditAction,
  requiredAgentScopes: readonly Scope[],
  verification?: ShareActorVerification,
  detail?: Record<string, unknown>,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`oidc-signin:${actor.orgId}`}::text, 0))`,
  );
  if (actor.agentId !== null && actor.tokenId && verification?.requireAgentTokensEnabled) {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`org-feature-flag:${actor.orgId}:agent_tokens`}::text, 0))`,
    );
    const [flagRow] = await tx
      .select({ enabled: orgFeatureFlags.enabled })
      .from(orgFeatureFlags)
      .where(and(eq(orgFeatureFlags.orgId, actor.orgId), eq(orgFeatureFlags.flagKey, "agent_tokens")));
    const enabled = flagRow ? flagRow.enabled : verification.requireAgentTokensEnabled.defaults.agent_tokens;
    if (!enabled) {
      throw deny(
        actor,
        action,
        new ForbiddenError("agent tokens are disabled for this organization"),
        "feature_disabled",
        detail,
      );
    }
  }
  const requiredIssuer =
    typeof verification?.expectedOidcIssuer === "string" && verification.expectedOidcIssuer.length > 0
      ? verification.expectedOidcIssuer
      : null;

  if (actor.userId !== null) {
    const [user] = await tx
      .select({
        email: users.email,
        oidcIssuer: users.oidcIssuer,
        oidcSub: users.oidcSub,
        signedInAt: users.signedInAt,
        sessionGeneration: users.sessionGeneration,
      })
      .from(users)
      .where(and(eq(users.orgId, actor.orgId), eq(users.id, actor.userId)))
      .for("share");

    if (
      !user ||
      (user.oidcIssuer !== null && user.signedInAt === null) ||
      (requiredIssuer !== null &&
        (user.oidcIssuer !== requiredIssuer || user.oidcSub === null || user.signedInAt === null)) ||
      (verification?.expectedSessionGen !== undefined &&
        user.sessionGeneration !== verification.expectedSessionGen) ||
      (verification?.isActorAllowed !== undefined && !verification.isActorAllowed(user.email))
    ) {
      throw deny(
        actor,
        action,
        new ForbiddenError("your sign-in session is no longer valid; sign in again"),
        "session_revoked",
        detail,
      );
    }
  }

  if (actor.agentId !== null) {
    if (requiredIssuer !== null && !actor.tokenId) {
      throw deny(
        actor,
        action,
        new ForbiddenError("your agent token is no longer valid; sign in again"),
        "token_revoked",
        detail,
      );
    }
    if (actor.tokenId !== null) {
      const [token] = await tx
        .select({
          id: agentTokens.id,
          issuedOidcIssuer: agentTokens.issuedOidcIssuer,
          scopes: agentTokens.scopes,
        })
        .from(agentTokens)
        .where(
          and(
            eq(agentTokens.id, actor.tokenId),
            eq(agentTokens.orgId, actor.orgId),
            eq(agentTokens.agentId, actor.agentId),
            isNull(agentTokens.revokedAt),
            or(isNull(agentTokens.expiresAt), gt(agentTokens.expiresAt, sql`clock_timestamp()`)),
          ),
        )
        .for("share");
      const tokenScopes = token?.scopes ?? [];
      const hasAllScopes = requiredAgentScopes.every((s) => tokenScopes.includes(s));
      if (!token || !hasAllScopes || (requiredIssuer !== null && token.issuedOidcIssuer !== requiredIssuer)) {
        throw deny(
          actor,
          action,
          new ForbiddenError("your agent token is no longer valid; sign in again"),
          "token_revoked",
          detail,
        );
      }
    }
  }
}

/**
 * Re-checks live agent-token expiry against `clock_timestamp()` AFTER blocking row/storage locks
 * have been acquired. A `FOR SHARE` lock prevents revocation while waiting, not clock expiry.
 */
export async function assertAgentTokenUnexpiredTx(
  tx: Executor,
  actor: Actor,
  action: AuditAction,
  detail?: Record<string, unknown>,
): Promise<void> {
  if (!actor.tokenId) return;
  const [row] = (await tx.execute(sql`
    SELECT (expires_at IS NOT NULL AND expires_at <= clock_timestamp()) AS expired
    FROM agent_tokens WHERE id = ${actor.tokenId}`)) as unknown as { expired: boolean }[];
  if (row?.expired) {
    throw deny(
      actor,
      action,
      new ForbiddenError("your agent token has expired; sign in again"),
      "token_expired",
      detail,
    );
  }
}

/**
 * Loads the item for a sharing change. The actor must be able to see the item (else
 * NotFound) and must be its owner — a person, or a delegated agent with the `share`
 * scope acting for the owner (else Forbidden). Revalidates user & bearer credentials
 * under transaction locks before mutating grants, and re-checks live-clock token expiry
 * after waiting on the item lock.
 */
async function requireSharer(
  tx: Executor,
  actor: Actor,
  action: AuditAction,
  itemId: string,
  verification?: ShareActorVerification,
): Promise<ItemRow> {
  await verifyActorCredentialTx(tx, actor, action, ["share"], verification, { itemId });
  const { item } = await requireItem(tx, actor, action, itemId, RANK.viewer, { lock: true });
  await requireTokenUnexpiredNow(tx, actor, action, itemId);
  const reason = shareDenialReason(actor, item.ownerUserId);
  if (reason) {
    throw deny(actor, action, new ForbiddenError("only the owner can change sharing"), reason, { itemId });
  }
  return item;
}

/**
 * Runs a sharing change that may revoke viewer copies (grants-tx.ts revokeViewerCopies), then,
 * after commit, deletes the queued copies at the provider, so the session tokens bound to them
 * stop working within seconds. Best effort, as in deleteItem: a provider failure leaves the
 * change committed and the rows pending for the scheduled purge.
 */
async function withRevocation<T>(
  deps: CoreDeps,
  change: (effects: SharingEffects) => Promise<T>,
): Promise<T> {
  const effects: SharingEffects = { viewerDocumentIds: [], workingCopyIds: [], blobPurgeIds: [] };
  const result = await change(effects);
  if (effects.blobPurgeIds.length > 0) {
    try {
      await purgePendingBlobs(deps, { ids: effects.blobPurgeIds, limit: effects.blobPurgeIds.length });
    } catch {
      // Left pending; the scheduled purge completes it.
    }
  }
  if (deps.viewerStore && effects.viewerDocumentIds.length > 0) {
    try {
      await purgeViewerDocuments(deps, deps.viewerStore, { ids: effects.viewerDocumentIds });
    } catch {
      // Left pending; the scheduled purge completes it.
    }
  }
  // Waits at most 15 s for the move, which goes on after; a failed export or upload still deletes
  // the old document. What is left requested is moved by the next open or the minute sweep.
  await rekeyWorkingCopiesAfterCommit(deps, effects.workingCopyIds);
  return result;
}

/** Creates or changes a grant. Audits the role before and after. */
export async function setGrant(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  input: GrantPrincipal & { role: GrantableRole; actorVerification?: ShareActorVerification },
): Promise<{ before: GrantableRole | null; after: GrantableRole }> {
  const actor = await resolveActor(deps.db, principal);
  return withRevocation(deps, (effects) =>
    runAudited(deps.db, async (tx) => {
      const item = await requireSharer(tx, actor, "grant.set", itemId, input.actorVerification);
      const res = await applyGrant(tx, actor, item, input, effects);
      await requireTokenUnexpiredNow(tx, actor, "grant.set", itemId);
      return res;
    }),
  );
}

/** Removes a grant. The owner cannot be removed. Returns false (and audits nothing) if there was no grant. */
export async function removeGrant(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  input: GrantPrincipal & { actorVerification?: ShareActorVerification },
): Promise<boolean> {
  const actor = await resolveActor(deps.db, principal);
  return withRevocation(deps, (effects) =>
    runAudited(deps.db, async (tx) => {
      const item = await requireSharer(tx, actor, "grant.remove", itemId, input.actorVerification);
      const res = await applyRemoveGrant(tx, actor, item, input, effects);
      await requireTokenUnexpiredNow(tx, actor, "grant.remove", itemId);
      return res;
    }),
  );
}

/** Sets link mode. `organisation` gives everyone in the item's org `role` (default viewer) with the link. */
export async function setLinkMode(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  input: LinkModeInput & { actorVerification?: ShareActorVerification },
): Promise<{ mode: "restricted" | "organisation"; role: GrantableRole | null }> {
  const actor = await resolveActor(deps.db, principal);
  return withRevocation(deps, (effects) =>
    runAudited(deps.db, async (tx) => {
      const item = await requireSharer(tx, actor, "item.link_mode", itemId, input.actorVerification);
      const res = await applyLinkMode(tx, actor, item, input, effects);
      await requireTokenUnexpiredNow(tx, actor, "item.link_mode", itemId);
      return res;
    }),
  );
}

/**
 * Grants a role to a person by email. If nobody with that email exists in the item's
 * organisation, creates the user row in the not-yet-signed-in state (`signed_in_at` null,
 * audited as `user.invite`), so the grant applies when they first sign in. The same sharing
 * rule as setGrant applies, and is checked BEFORE any user row is created. Which email
 * domains may be invited is the caller's policy.
 */
export async function setGrantForEmail(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  input: { email: string; role: GrantableRole; actorVerification?: ShareActorVerification },
): Promise<{ before: GrantableRole | null; after: GrantableRole; userId: string; invited: boolean }> {
  const actor = await resolveActor(deps.db, principal);
  return withRevocation(deps, (effects) =>
    runAudited(deps.db, async (tx) => {
      const item = await requireSharer(tx, actor, "grant.set", itemId, input.actorVerification);
      const res = await applyGrantForEmail(tx, actor, item, input, effects);
      await requireTokenUnexpiredNow(tx, actor, "grant.set", itemId);
      return res;
    }),
  );
}

/** Removes a person's grant by email. Returns false if there was no such user or grant. The owner cannot be removed. */
export async function removeGrantForEmail(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  input: { email: string; actorVerification?: ShareActorVerification },
): Promise<boolean> {
  const actor = await resolveActor(deps.db, principal);
  return withRevocation(deps, (effects) =>
    runAudited(deps.db, async (tx) => {
      const item = await requireSharer(tx, actor, "grant.remove", itemId, input.actorVerification);
      const res = await applyRemoveGrantForEmail(tx, actor, item, input, effects);
      await requireTokenUnexpiredNow(tx, actor, "grant.remove", itemId);
      return res;
    }),
  );
}

export type SharePersonInput =
  | { email: string; role: GrantableRole; userId?: undefined }
  | { userId: string; role: GrantableRole; email?: undefined };

export interface SharingUpdateInput {
  /** People to grant (or change) by immutable Hub `userId` or by email. */
  people?: SharePersonInput[];
  /** Emails whose grants to remove. */
  removePeople?: string[];
  /** Immutable Hub user IDs whose grants to remove. */
  removeUserIds?: string[];
  /** Link mode: a role sets `organisation` with that role; "off" sets `restricted`. */
  organisation?: GrantableRole | "off";
  /** Optional caller domain policy enforced on resolved user emails inside the grant transaction. */
  assertShareableEmail?: (email: string) => void;
  /** Optional live session/token/flag policy enforced under the sharing transaction locks. */
  actorVerification?: ShareActorVerification;
}

export interface SharingUpdateResult {
  granted: {
    email: string;
    userId: string;
    before: GrantableRole | null;
    after: GrantableRole;
    invited: boolean;
  }[];
  removed: { email: string; removed: boolean }[];
  removedUserIds?: { userId: string; removed: boolean }[];
  link: { mode: "restricted" | "organisation"; role: GrantableRole | null } | null;
}

/** At most this many people per sharing change (publish or updateSharing). */
export const MAX_SHARE_PEOPLE = 50;

/** Validates people and removals: roles, userId/email shape, duplicates, count. Throws InvalidError. */
export function normalizeSharePeople(
  people: readonly { email?: unknown; userId?: unknown; role: unknown }[] | undefined,
  removePeople: readonly unknown[] = [],
  removeUserIds: readonly unknown[] = [],
): { people: SharePersonInput[]; removePeople: string[]; removeUserIds: string[] } {
  const list = people ?? [];
  if (list.length + removePeople.length + removeUserIds.length > MAX_SHARE_PEOPLE) {
    throw new InvalidError(`at most ${MAX_SHARE_PEOPLE} people per sharing change`);
  }
  const seenEmails = new Set<string>();
  const seenUserIds = new Set<string>();
  const outPeople: SharePersonInput[] = list.map((p) => {
    assertGrantableRole(p.role);
    const hasUserId = p.userId !== undefined;
    const hasEmail = p.email !== undefined;
    if (hasUserId && hasEmail) {
      throw new InvalidError("specify either userId or email for a person, not both");
    }
    if (hasUserId) {
      const uid = typeof p.userId === "string" ? normalizeId(p.userId, "user") : null;
      if (!uid) throw new InvalidError("a valid userId is required");
      if (seenUserIds.has(uid)) throw new InvalidError(`${uid} is listed more than once`);
      seenUserIds.add(uid);
      return { userId: uid, role: p.role };
    }
    const email = normalizeEmail(p.email);
    if (seenEmails.has(email)) throw new InvalidError(`${email} is listed more than once`);
    seenEmails.add(email);
    return { email, role: p.role };
  });
  const outRemove = removePeople.map((e) => {
    const email = normalizeEmail(e);
    if (seenEmails.has(email)) throw new InvalidError(`${email} is listed more than once`);
    seenEmails.add(email);
    return email;
  });
  const outRemoveUserIds = removeUserIds.map((raw) => {
    const uid = typeof raw === "string" ? normalizeId(raw, "user") : null;
    if (!uid) throw new InvalidError("a valid userId is required");
    if (seenUserIds.has(uid)) throw new InvalidError(`${uid} is listed more than once`);
    seenUserIds.add(uid);
    return uid;
  });
  return { people: outPeople, removePeople: outRemove, removeUserIds: outRemoveUserIds };
}

/**
 * Resolves all referenced emails and userIds within `orgId` to canonical recipient keys before any
 * mutation runs so one request can never grant/change/remove the same person via email + userId aliases.
 */
export async function assertNoCanonicalRecipientConflicts(
  tx: Executor,
  orgId: string,
  people: readonly SharePersonInput[],
  removePeople: readonly string[] = [],
  removeUserIds: readonly string[] = [],
): Promise<void> {
  const referencedEmails = [
    ...new Set([
      ...people
        .filter((p): p is { email: string; role: GrantableRole } => "email" in p && p.email !== undefined)
        .map((p) => p.email),
      ...removePeople,
    ]),
  ];
  const emailToUserId = new Map<string, string>();
  if (referencedEmails.length > 0) {
    const existing = await tx
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(and(eq(users.orgId, orgId), inArray(users.email, referencedEmails)));
    for (const row of existing) {
      emailToUserId.set(row.email.toLowerCase(), row.id);
    }
  }
  const canonicalKeys = new Set<string>();
  const claim = (key: string, label: string) => {
    if (canonicalKeys.has(key)) {
      throw new InvalidError(`${label} is listed more than once in this sharing change`);
    }
    canonicalKeys.add(key);
  };
  for (const p of people) {
    if ("userId" in p && p.userId !== undefined) {
      claim(`user:${p.userId}`, p.userId);
    } else {
      const uid = emailToUserId.get(p.email);
      claim(uid ? `user:${uid}` : `email:${p.email}`, p.email);
    }
  }
  for (const email of removePeople) {
    const uid = emailToUserId.get(email);
    claim(uid ? `user:${uid}` : `email:${email}`, email);
  }
  for (const uid of removeUserIds) {
    claim(`user:${uid}`, uid);
  }
}

/**
 * Several sharing changes in ONE transaction: grants by email, removals by email, and the
 * link mode. All apply or none do. Same rule as setGrant (owner in person, or a delegated
 * agent with `share` acting for the owner). Each change writes its usual audit row
 * (`grant.set`, `user.invite`, `grant.remove`, `item.link_mode`). A refusal is audited under
 * the first kind of change requested (grant.set, then grant.remove, then item.link_mode).
 * Which email domains may be invited is the caller's policy. Removing a person or turning the
 * organisation link off deletes the item's viewer copies after commit, and removing access or
 * lowering a role below editor re-keys the item's working copy (withRevocation).
 */
export async function updateSharing(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  input: SharingUpdateInput,
): Promise<SharingUpdateResult> {
  const { people, removePeople, removeUserIds } = normalizeSharePeople(
    input.people,
    input.removePeople,
    input.removeUserIds,
  );
  const organisation = input.organisation;
  if (organisation !== undefined && organisation !== "off") assertGrantableRole(organisation);
  if (
    people.length === 0 &&
    removePeople.length === 0 &&
    removeUserIds.length === 0 &&
    organisation === undefined
  ) {
    throw new InvalidError("nothing to change: give people, removals or an organisation link role");
  }
  const action: AuditAction =
    people.length > 0
      ? "grant.set"
      : removePeople.length > 0 || removeUserIds.length > 0
        ? "grant.remove"
        : "item.link_mode";
  const actor = await resolveActor(deps.db, principal);
  return withRevocation(deps, (effects) =>
    runAudited(deps.db, async (tx) => {
      // Serialize against concurrent OIDC email updates (`signInOidcUser` holds exclusive
      // `oidc-signin:<org>`) so email -> userId resolution stays consistent across canonical
      // conflict detection and all subsequent grant/removal mutations in this transaction.
      // `requireSharer` acquires `oidc-signin:<org>` (shared), verifies live user/token/flag state,
      // and then locks the item row in canonical order.
      const item = await requireSharer(tx, actor, action, itemId, input.actorVerification);
      await assertNoCanonicalRecipientConflicts(tx, item.orgId, people, removePeople, removeUserIds);
      // Pre-create missing invited recipients in canonical ascending email order so concurrent
      // sharing batches inviting the same new emails in opposite orders cannot deadlock on
      // `users_org_email_unique`, while preserving the caller's response order below.
      const invitedEmails = await ensureInvitedUsersCanonicalOrderTx(
        tx,
        actor,
        item,
        people
          .filter((p): p is { email: string; role: GrantableRole } => "email" in p && p.email !== undefined)
          .map((p) => p.email),
        input.assertShareableEmail,
      );
      const granted: SharingUpdateResult["granted"] = [];
      for (const p of people) {
        if ("userId" in p && p.userId !== undefined) {
          const r = await applyGrantForUserId(
            tx,
            actor,
            item,
            {
              userId: p.userId,
              role: p.role,
              ...(input.assertShareableEmail ? { assertShareableEmail: input.assertShareableEmail } : {}),
            },
            effects,
          );
          granted.push(r);
        } else {
          input.assertShareableEmail?.(p.email);
          const r = await applyGrantForEmail(tx, actor, item, { email: p.email, role: p.role }, effects);
          granted.push({ email: p.email, ...r, invited: r.invited || invitedEmails.has(p.email) });
        }
      }
      const removed: SharingUpdateResult["removed"] = [];
      for (const email of removePeople) {
        removed.push({ email, removed: await applyRemoveGrantForEmail(tx, actor, item, { email }, effects) });
      }
      const removedUserIds: { userId: string; removed: boolean }[] = [];
      for (const userId of removeUserIds) {
        removedUserIds.push({
          userId,
          removed: await applyRemoveGrant(
            tx,
            actor,
            item,
            { principalType: "user", principalId: userId },
            effects,
          ),
        });
      }
      const link =
        organisation === undefined
          ? null
          : await applyLinkMode(
              tx,
              actor,
              item,
              organisation === "off" ? { mode: "restricted" } : { mode: "organisation", role: organisation },
              effects,
            );
      await requireTokenUnexpiredNow(tx, actor, action, itemId);
      return {
        granted,
        removed,
        ...(removedUserIds.length > 0 ? { removedUserIds } : {}),
        link,
      };
    }),
  );
}

export interface GrantView {
  principalType: "user" | "agent" | "org";
  principalId: string;
  role: GrantableRole;
  /** For user grants. */
  email: string | null;
  displayName: string | null;
  /** For user grants: false while the person has never signed in. */
  signedIn: boolean | null;
  /** For agent grants. */
  agentName: string | null;
  grantedByUserId: string;
  grantedByAgentId: string | null;
  createdAt: Date;
}

export interface SharingView {
  itemId: string;
  owner: { userId: string; email: string; displayName: string };
  linkMode: "restricted" | "organisation";
  linkRole: GrantableRole | null;
  grants: GrantView[];
}

/**
 * The item's sharing: owner, link mode and every grant. Same rule as changing sharing (the
 * owner in person, or a delegated agent with `share` acting for the owner); a principal
 * that cannot see the item gets NotFound, one that can but is not the owner gets Forbidden.
 * Only denials are audited (`grant.list`).
 */
export async function listGrants(deps: CoreDeps, principal: Principal, itemId: string): Promise<SharingView> {
  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    const { item } = await requireItem(tx, actor, "grant.list", itemId, RANK.viewer, { lock: false });
    const reason = shareDenialReason(actor, item.ownerUserId);
    if (reason) {
      throw deny(actor, "grant.list", new ForbiddenError("only the owner can read sharing"), reason, {
        itemId,
      });
    }
    const [owner] = await tx
      .select({ userId: users.id, email: users.email, displayName: users.displayName })
      .from(users)
      .where(and(eq(users.orgId, item.orgId), eq(users.id, item.ownerUserId)));
    if (!owner) throw new Error("item owner vanished");
    const rows = await tx
      .select()
      .from(grants)
      .where(eq(grants.itemId, item.id))
      .orderBy(asc(grants.createdAt), asc(grants.id));
    const userIds = rows.filter((r) => r.principalType === "user").map((r) => r.principalId);
    const agentIds = rows.filter((r) => r.principalType === "agent").map((r) => r.principalId);
    const userRows =
      userIds.length === 0
        ? []
        : await tx
            .select({
              id: users.id,
              email: users.email,
              displayName: users.displayName,
              signedInAt: users.signedInAt,
            })
            .from(users)
            .where(and(eq(users.orgId, item.orgId), inArray(users.id, userIds)));
    const agentRows =
      agentIds.length === 0
        ? []
        : await tx
            .select({ id: agents.id, name: agents.name })
            .from(agents)
            .where(and(eq(agents.orgId, item.orgId), inArray(agents.id, agentIds)));
    return {
      itemId: item.id,
      owner,
      linkMode: item.linkMode,
      linkRole: (item.linkRole ?? null) as GrantableRole | null,
      grants: rows.map((r) => {
        const u = r.principalType === "user" ? userRows.find((x) => x.id === r.principalId) : undefined;
        const a = r.principalType === "agent" ? agentRows.find((x) => x.id === r.principalId) : undefined;
        return {
          principalType: r.principalType,
          principalId: r.principalId,
          role: r.role as GrantableRole,
          email: u?.email ?? null,
          displayName: u?.displayName ?? null,
          signedIn: u ? u.signedInAt !== null : null,
          agentName: a?.name ?? null,
          grantedByUserId: r.grantedByUserId,
          grantedByAgentId: r.grantedByAgentId,
          createdAt: r.createdAt,
        };
      }),
    };
  });
}
