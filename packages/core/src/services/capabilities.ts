// Bridge capabilities (Milestone 6, M6a step 2; docs/ARCHITECTURE.md "Declaration " and "Approval
// "): the one function that normalises declared names, the declaration's blob, a
// version's declared set, the item's grants and the owner's approval.
//
// Core owns the `capabilities` blob: publishItem and addVersion make it from the names they are
// given (items.ts), and validateExtraBlobs refuses that role from callers, so what is declared
// and what can be approved are judged by one normaliser. Core does not import the sandbox
// package: whether a name could be effective is the caller's policy (`approvable`), which the
// hub builds from capabilityStatus and the capabilities its build serves.

import { and, eq, inArray, isNull } from "drizzle-orm";
import { type Principal, RANK, resolveActor } from "../access.js";
import { actorFields, deny, runAudited, writeAudit } from "../audit.js";
import type { Executor } from "../db/client.js";
import {
  blobs,
  CAPABILITY_NAME_PATTERN,
  capabilityGrants,
  items,
  versionBlobs,
  versions,
} from "../db/schema.js";
import { ForbiddenError, InvalidError } from "../errors.js";
import { type CoreDeps, type ItemView, requireItem, toItemView } from "./common.js";
import { type ShareActorVerification, verifyActorCredentialTx } from "./sharing.js";

/** The blob role a version's declaration is stored under. Callers cannot store under it. */
export const CAPABILITIES_ROLE = "capabilities";
/** Most names one version may declare. */
export const MAX_CAPABILITIES = 32;

const CAPABILITY = new RegExp(CAPABILITY_NAME_PATTERN);

/**
 * The declared names as stored: an array of at most MAX_CAPABILITIES names, each `state`,
 * `files`, `viewer`, `ai` or `connector:<system>`, returned sorted and without repeats. Takes an
 * array and nothing else: "left out" (inherit, or declare nothing) is the caller's to decide
 * before it calls, and `null` is refused like any other value that is not an array.
 */
export function normalizeCapabilities(caps: unknown): string[] {
  if (!Array.isArray(caps) || caps.length > MAX_CAPABILITIES) {
    throw new InvalidError(`capabilities must be an array of at most ${MAX_CAPABILITIES} names`);
  }
  const out = new Set<string>();
  for (const c of caps) {
    if (typeof c !== "string" || !CAPABILITY.test(c)) {
      throw new InvalidError("capabilities may be state, files, viewer, ai or connector:<system>");
    }
    out.add(c);
  }
  return [...out].sort();
}

/** The declaration's blob for a list that is not empty (already normalised); null for none. */
export function capabilitiesBlob(
  names: readonly string[],
): { role: string; bytes: Uint8Array; mediaType: string } | null {
  if (names.length === 0) return null;
  return {
    role: CAPABILITIES_ROLE,
    bytes: new TextEncoder().encode(JSON.stringify({ declared: names })),
    mediaType: "application/json",
  };
}

/**
 * The names a version declares. `null` when `versionId` is not a version of this live item of
 * this organisation; `[]` when the version has no `capabilities` blob, and also (with a line in
 * the log) for a blob whose content is not exactly `{"declared": [names]}`. Checks no access:
 * the caller has. Reads storage, so it is never called inside a transaction. A failed
 * read of storage throws.
 */
export async function declaredCapabilities(
  deps: CoreDeps,
  orgId: string,
  itemId: string,
  versionId: string,
): Promise<string[] | null> {
  const [row] = await deps.db
    .select({ sha256: versionBlobs.blobSha256, size: blobs.size })
    .from(versions)
    .innerJoin(items, and(eq(items.orgId, versions.orgId), eq(items.id, versions.itemId)))
    .leftJoin(
      versionBlobs,
      and(
        eq(versionBlobs.orgId, versions.orgId),
        eq(versionBlobs.versionId, versions.id),
        eq(versionBlobs.role, CAPABILITIES_ROLE),
      ),
    )
    .leftJoin(blobs, and(eq(blobs.orgId, versionBlobs.orgId), eq(blobs.sha256, versionBlobs.blobSha256)))
    .where(
      and(
        eq(versions.id, versionId),
        eq(versions.itemId, itemId),
        eq(versions.orgId, orgId),
        isNull(items.deletedAt),
      ),
    );
  if (!row) return null;
  if (row.sha256 === null || row.size === null) return [];
  const bytes = await deps.blobs.get({ namespace: orgId, sha256: row.sha256, size: row.size });
  const names = decodeDeclaration(bytes);
  if (names === null) {
    // Ids only: the content may be anything a writer from before this rule stored.
    console.warn(
      `core: the capabilities blob of version ${versionId} (item ${itemId}) is not a declaration; read as declaring nothing`,
    );
    return [];
  }
  return names;
}

/** The names of `{"declared": [...]}` and nothing else, normalised; null for any other content. */
function decodeDeclaration(bytes: Uint8Array): string[] | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "declared") return null;
  try {
    return normalizeCapabilities((value as { declared: unknown }).declared);
  } catch {
    return null;
  }
}

/** Every grant the item has, sorted. Read with whatever `tx` sees (after the lock, in a write). */
export async function listCapabilityApprovals(tx: Executor, itemId: string): Promise<string[]> {
  const rows = await tx
    .select({ capability: capabilityGrants.capability })
    .from(capabilityGrants)
    .where(eq(capabilityGrants.itemId, itemId));
  return rows.map((r) => r.capability).sort();
}

export interface CapabilityApprovalChange {
  approve: string[];
  revoke: string[];
}

export interface CapabilityApprovalPolicy {
  /**
   * Whether an approval of `name` could make it effective for this item, given the declared set
   * of the version the first read found current. Built by the hub from capabilityStatus and the
   * capabilities its build serves.
   */
  approvable(name: string, declared: readonly string[], item: ItemView): boolean;
}

export interface CapabilityApprovalResult {
  itemId: string;
  /** Every grant the item has after the change, sorted. */
  approved: string[];
  /** What this call changed, each sorted. */
  changes: { approved: string[]; revoked: string[] };
}

/**
 * The owner approves or revokes capabilities for an item, modelled on
 * setHtmlInteractive. Checks, in order:
 *  1. an agent token, whatever its scopes: Forbidden, reason `owner_in_person_only`, before
 *     anything about the item is read; audited as a denied `item.capabilities`;
 *  2. no access: the standard NotFound (`not_found` / `no_access`); audited;
 *  3. not the owner: Forbidden, `not_owner`; audited;
 *  4. the item is not html: InvalidError;
 *  then the request itself (judged only after 2 to 4, so no access and not the owner are
 *  answered and audited whatever names were sent): every name valid, at least one name, no name
 *  in both lists, else InvalidError;
 *  5. a name to approve that the item's current version does not declare, or that no approval
 *     could make effective for this item (`policy.approvable`): InvalidError naming them;
 *  6. a name already approved, and a name to revoke that has no grant: no change.
 * Two phases: checks 2 to 4 in a short transaction without a lock; then, only with `approve`,
 * the declared set of the version that read found current is fetched (storage, no transaction
 * held); then one transaction under the item row lock makes checks 2 to 4 again (the rank read
 * after the lock, C121), then 5 and 6, writes, and writes one allowed `item.capabilities` row
 * with `{approved, revoked, after}` (names only), also when nothing changed. A version made
 * current between the fetch and the lock does not stop the grant: it is effective only where
 * the name is declared. The result comes from that transaction; nothing is read after it.
 */
export async function setCapabilityApprovals(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  change: CapabilityApprovalChange,
  policy: CapabilityApprovalPolicy,
  actorVerification?: ShareActorVerification,
): Promise<CapabilityApprovalResult> {
  const actor = await resolveActor(deps.db, principal);
  if (actor.agentKind !== null) {
    // Before anything about the item is read, and before the request is judged: an agent
    // learns nothing about the item from this route.
    return runAudited(deps.db, async (tx) => {
      if (actorVerification) {
        await verifyActorCredentialTx(tx, actor, "item.capabilities", [], actorVerification);
      }
      throw deny(
        actor,
        "item.capabilities",
        new ForbiddenError("only the owner, signed in in person, can approve a page's capabilities"),
        "owner_in_person_only",
        { itemId },
      );
    });
  }
  /** Checks 2 to 4, in `tx`. */
  const ownerHtmlItem = async (tx: Executor, lock: boolean): Promise<ItemView> => {
    if (actorVerification) {
      await verifyActorCredentialTx(tx, actor, "item.capabilities", [], actorVerification);
    }
    const { item, rank, meta } = await requireItem(tx, actor, "item.capabilities", itemId, RANK.viewer, {
      lock,
    });
    if (actor.userId !== item.ownerUserId) {
      throw deny(
        actor,
        "item.capabilities",
        new ForbiddenError("only the owner can approve a page's capabilities"),
        "not_owner",
        { itemId },
      );
    }
    if (item.kind !== "html") throw new InvalidError("only html items have capabilities");
    return toItemView(item, rank, meta);
  };

  const seen = await runAudited(deps.db, (tx) => ownerHtmlItem(tx, false));
  // The request is judged only now, after access, ownership and the kind: a stranger gets the
  // standard 404 and an editor 403, each audited, whatever names they sent.
  const approve = namesOf(change?.approve, "approve");
  const revoke = namesOf(change?.revoke, "revoke");
  if (approve.length + revoke.length === 0) throw new InvalidError("name at least one capability");
  const both = approve.filter((n) => revoke.includes(n));
  if (both.length > 0)
    throw new InvalidError(`a name cannot be approved and revoked at once: ${both.join(", ")}`);
  // `null` (the version is no longer one of this live item: it was deleted after the first read)
  // is read as declaring nothing. That is safe here, unlike in an answer: the locked transaction
  // below refuses a deleted item (the standard 404) before check 5 looks at this set.
  const declared =
    approve.length > 0 && seen.currentVersionId
      ? ((await declaredCapabilities(deps, seen.orgId, seen.id, seen.currentVersionId)) ?? [])
      : [];

  return runAudited(deps.db, async (tx) => {
    const item = await ownerHtmlItem(tx, true);
    const refused = approve.filter((n) => !declared.includes(n) || !policy.approvable(n, declared, item));
    if (refused.length > 0) {
      throw new InvalidError(
        `cannot approve ${refused.join(", ")}: the current version does not declare it, or it cannot be effective for this item`,
      );
    }
    const before = await listCapabilityApprovals(tx, item.id);
    const approved = approve.filter((n) => !before.includes(n));
    const revoked = revoke.filter((n) => before.includes(n));
    if (approved.length > 0) {
      await tx
        .insert(capabilityGrants)
        .values(
          approved.map((capability) => ({
            orgId: item.orgId,
            itemId: item.id,
            capability,
            approvedByUserId: actor.userId as string,
          })),
        )
        .onConflictDoNothing();
    }
    if (revoked.length > 0) {
      await tx
        .delete(capabilityGrants)
        .where(and(eq(capabilityGrants.itemId, item.id), inArray(capabilityGrants.capability, revoked)));
    }
    const after = [...before.filter((n) => !revoked.includes(n)), ...approved].sort();
    await writeAudit(tx, {
      ...actorFields(actor),
      action: "item.capabilities",
      outcome: "allowed",
      itemId: item.id,
      versionId: item.currentVersionId,
      detail: { approved, revoked, after },
    });
    return { itemId: item.id, approved: after, changes: { approved, revoked } };
  });
}

/** One list of the request: left out is empty; otherwise the normaliser's rule, sorted. */
function namesOf(list: unknown, field: string): string[] {
  if (list === undefined) return [];
  try {
    return normalizeCapabilities(list);
  } catch (err) {
    if (err instanceof InvalidError) throw new InvalidError(`${field}: ${err.message}`);
    throw err;
  }
}
