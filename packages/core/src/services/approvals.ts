// Version-pinned review approvals / sign-offs.
//
// Access & governance invariants:
// - `listApprovals`: viewer+ on the item (audited only on denial).
// - `requestApproval`: editor+ on the item (a delegated or service agent with `publish` can
//   request human sign-off on a version it published). Target reviewer must exist and have
//   viewer+ access to the item so they can actually open and inspect the version.
// - `decideApproval`: signed-in human IN PERSON only (C7 — agents can never approve or request
//   changes on behalf of a reviewer), and strictly the assigned reviewer with current viewer+
//   access on the item.
// - `cancelApproval`: item owner (in person) or editor+ requester.
// - Every approval is pinned to an immutable `version_id`: publishing a new version does not
//   silently carry forward earlier approvals.
// - Audit details hold ids, versionId, and decision only — never review note text.

import { and, desc, eq, lt, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type Principal, RANK, resolveActor } from "../access.js";
import { actorFields, deny, runAudited, writeAudit } from "../audit.js";
import type { Executor } from "../db/client.js";
import {
  agents,
  guestStaleApprovals,
  items,
  users,
  versionAlertMutes,
  versionAlerts,
  versionApprovals,
  versions,
} from "../db/schema.js";
import { ForbiddenError, InvalidError, NotFoundError } from "../errors.js";
import { newId } from "../ids.js";
import { type CoreDeps, loadItemWithRank, requireItem } from "./common.js";

export const APPROVAL_STATUSES = ["pending", "approved", "changes_requested", "cancelled"] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export const APPROVAL_DECISIONS = ["approved", "changes_requested"] as const;
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

export const MAX_APPROVAL_NOTE_CHARS = 1000;

export interface ApprovalView {
  id: string;
  itemId: string;
  versionId: string;
  versionNumber: number;
  outdated: boolean;
  status: ApprovalStatus;
  canReapproveForGuests?: boolean;
  note: string | null;
  reviewer: { id: string; email: string; name: string };
  requestedBy: { email: string; name: string } | null;
  requestedByAgent: { id: string; name: string } | null;
  createdAt: Date;
  decidedAt: Date | null;
}

export interface ApprovalSummary {
  versionId: string | null;
  pending: number;
  approved: number;
  changesRequested: number;
  priorApproved: number;
  pendingForMe: boolean;
  /** Strictly monotonic item-level approval write counter (`items.approval_revision`). */
  revision: number;
}

export interface ApprovalListResult {
  approvals: ApprovalView[];
  summary: ApprovalSummary;
  versionAlertsMuted?: boolean;
}

export interface ApprovalMutationResult {
  approval: ApprovalView;
  summary: ApprovalSummary;
}

async function readApprovalRevision(tx: Executor, itemId: string): Promise<number> {
  const [row] = await tx
    .select({ approvalRevision: items.approvalRevision })
    .from(items)
    .where(eq(items.id, itemId));
  return Number(row?.approvalRevision ?? 0);
}

async function loadApprovalSummary(
  tx: Executor,
  itemId: string,
  summaryVersionId: string | null,
  actorUserId: string | null,
  revision: number,
): Promise<ApprovalSummary> {
  let priorApproved = 0;
  let pending = 0;
  let approved = 0;
  let changesRequested = 0;
  let pendingForMe = false;

  if (summaryVersionId) {
    const [targetVer] = await tx
      .select({ number: versions.number })
      .from(versions)
      .where(and(eq(versions.itemId, itemId), eq(versions.id, summaryVersionId)));
    if (targetVer) {
      const [row] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(versionApprovals)
        .innerJoin(versions, eq(versions.id, versionApprovals.versionId))
        .where(
          and(
            eq(versionApprovals.itemId, itemId),
            lt(versions.number, targetVer.number),
            eq(versionApprovals.status, "approved"),
          ),
        );
      priorApproved = Number(row?.count ?? 0);
    }

    const pendingForMeExpr = actorUserId
      ? sql<boolean>`coalesce(bool_or(${versionApprovals.status} = 'pending' and ${versionApprovals.reviewerUserId} = ${actorUserId}), false)`
      : sql<boolean>`false`;
    const [counts] = await tx
      .select({
        pending: sql<number>`count(*) filter (where ${versionApprovals.status} = 'pending')::int`,
        approved: sql<number>`count(*) filter (where ${versionApprovals.status} = 'approved')::int`,
        changesRequested: sql<number>`count(*) filter (where ${versionApprovals.status} = 'changes_requested')::int`,
        pendingForMe: pendingForMeExpr,
      })
      .from(versionApprovals)
      .where(and(eq(versionApprovals.itemId, itemId), eq(versionApprovals.versionId, summaryVersionId)));
    pending = Number(counts?.pending ?? 0);
    approved = Number(counts?.approved ?? 0);
    changesRequested = Number(counts?.changesRequested ?? 0);
    pendingForMe = Boolean(counts?.pendingForMe);
  }

  return {
    versionId: summaryVersionId,
    pending,
    approved,
    changesRequested,
    priorApproved,
    pendingForMe,
    revision,
  };
}

function normalizeNote(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") throw new InvalidError("note must be a string");
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if ([...trimmed].length > MAX_APPROVAL_NOTE_CHARS) {
    throw new InvalidError(`note must be at most ${MAX_APPROVAL_NOTE_CHARS} characters`);
  }
  return trimmed;
}

async function loadApprovalViews(
  tx: Executor,
  itemId: string,
  currentVersionId: string | null,
  filter?: { versionId?: string; approvalId?: string; guestReviewerId?: string },
): Promise<ApprovalView[]> {
  const reviewer = alias(users, "reviewer");
  const requester = alias(users, "requester");
  const conds = [eq(versionApprovals.itemId, itemId)];
  if (filter?.versionId) conds.push(eq(versionApprovals.versionId, filter.versionId));
  if (filter?.approvalId) conds.push(eq(versionApprovals.id, filter.approvalId));

  const rows = await tx
    .select({
      id: versionApprovals.id,
      itemId: versionApprovals.itemId,
      versionId: versionApprovals.versionId,
      versionNumber: versions.number,
      status: versionApprovals.status,
      note: versionApprovals.note,
      createdAt: versionApprovals.createdAt,
      decidedAt: versionApprovals.decidedAt,
      reviewerId: reviewer.id,
      canReapproveForGuests: filter?.guestReviewerId
        ? sql<boolean>`${reviewer.id} = ${filter.guestReviewerId} and ${versionApprovals.status} = 'approved'
            and exists (select 1 from ${guestStaleApprovals} stale
                        where stale.version_id = ${versionApprovals.versionId}
                          and stale.reviewer_user_id = ${reviewer.id})`
        : sql<boolean>`false`,
      reviewerEmail: reviewer.email,
      reviewerName: reviewer.displayName,
      requesterEmail: requester.email,
      requesterName: requester.displayName,
      agentId: agents.id,
      agentName: agents.name,
    })
    .from(versionApprovals)
    .innerJoin(versions, eq(versions.id, versionApprovals.versionId))
    .innerJoin(
      reviewer,
      and(eq(reviewer.orgId, versionApprovals.orgId), eq(reviewer.id, versionApprovals.reviewerUserId)),
    )
    .leftJoin(
      requester,
      and(eq(requester.orgId, versionApprovals.orgId), eq(requester.id, versionApprovals.requestedByUserId)),
    )
    .leftJoin(
      agents,
      and(eq(agents.orgId, versionApprovals.orgId), eq(agents.id, versionApprovals.requestedByAgentId)),
    )
    .where(and(...conds))
    .orderBy(desc(versions.number), desc(versionApprovals.createdAt), desc(versionApprovals.id));

  return rows.map((r) => ({
    id: r.id,
    itemId: r.itemId,
    versionId: r.versionId,
    versionNumber: r.versionNumber,
    outdated: currentVersionId !== null && r.versionId !== currentVersionId,
    status: r.status as ApprovalStatus,
    ...(r.canReapproveForGuests ? { canReapproveForGuests: true } : {}),
    note: r.note,
    reviewer: { id: r.reviewerId, email: r.reviewerEmail, name: r.reviewerName },
    requestedBy:
      r.requesterEmail && r.requesterName ? { email: r.requesterEmail, name: r.requesterName } : null,
    requestedByAgent: r.agentId && r.agentName ? { id: r.agentId, name: r.agentName } : null,
    createdAt: r.createdAt,
    decidedAt: r.decidedAt,
  }));
}

/** Lists version approvals on an item (optionally filtered to one version) plus version counts. */
export async function listApprovals(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  opts: { versionId?: string | null; summaryOnly?: boolean } = {},
): Promise<ApprovalListResult> {
  const actor = await resolveActor(deps.db, principal);
  return runAudited(
    deps.db,
    async (tx) => {
      const { item } = await requireItem(tx, actor, "item.get", itemId, RANK.viewer, { lock: false });
      const filterVersionId = opts.versionId?.trim() || undefined;
      const summaryVersionId = filterVersionId ?? item.currentVersionId;
      if (opts.summaryOnly) {
        const summary = await loadApprovalSummary(
          tx,
          item.id,
          summaryVersionId,
          actor.userId,
          item.approvalRevision,
        );
        return { approvals: [], summary };
      }

      let priorApproved = 0;
      if (summaryVersionId) {
        const [targetVer] = await tx
          .select({ number: versions.number })
          .from(versions)
          .where(and(eq(versions.itemId, item.id), eq(versions.id, summaryVersionId)));
        if (targetVer) {
          const [row] = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(versionApprovals)
            .innerJoin(versions, eq(versions.id, versionApprovals.versionId))
            .where(
              and(
                eq(versionApprovals.itemId, item.id),
                lt(versions.number, targetVer.number),
                eq(versionApprovals.status, "approved"),
              ),
            );
          priorApproved = Number(row?.count ?? 0);
        }
      }

      const revision = item.approvalRevision;
      const approvals = await loadApprovalViews(tx, item.id, item.currentVersionId, {
        ...(filterVersionId ? { versionId: filterVersionId } : {}),
        ...(item.kind === "html" &&
        item.dataClass !== "customer" &&
        actor.agentKind === null &&
        actor.userId &&
        actor.userId !== item.ownerUserId
          ? { guestReviewerId: actor.userId }
          : {}),
      });
      const forSummary = summaryVersionId ? approvals.filter((a) => a.versionId === summaryVersionId) : [];
      const summary: ApprovalSummary = {
        versionId: summaryVersionId,
        pending: forSummary.filter((a) => a.status === "pending").length,
        approved: forSummary.filter((a) => a.status === "approved").length,
        changesRequested: forSummary.filter((a) => a.status === "changes_requested").length,
        priorApproved,
        pendingForMe:
          actor.userId !== null &&
          forSummary.some((a) => a.status === "pending" && a.reviewer.id === actor.userId),
        revision,
      };
      if (principal.kind !== "user") return { approvals, summary };
      // A teammate's sign-off must not make this person look subscribed.
      const [settings] = await tx
        .select({
          muted: sql<boolean>`EXISTS (
          SELECT 1 FROM ${versionAlertMutes} m
          WHERE m.item_id = ${item.id} AND m.reviewer_user_id = ${principal.userId}
        )`,
          approved: sql<boolean>`EXISTS (
          SELECT 1 FROM ${versionApprovals} a
          WHERE a.item_id = ${item.id} AND a.reviewer_user_id = ${principal.userId} AND a.status = 'approved'
        )`,
        })
        .from(items)
        .where(eq(items.id, item.id));
      if (!settings?.muted && !settings?.approved) return { approvals, summary };
      return { approvals, summary, versionAlertsMuted: settings.muted };
    },
    { isolationLevel: "repeatable read" },
  );
}

/** Muting clears existing alerts. Unmuting only affects future publications. */
export async function updateVersionAlerts(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  change: { muted: boolean } | { dismissVersionId: string },
): Promise<void> {
  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    const action = "approval.alerts";
    const { item } = await requireItem(tx, actor, action, itemId, RANK.viewer, { lock: true });
    if (principal.kind !== "user") {
      throw deny(
        actor,
        action,
        new ForbiddenError("only people can manage their own alerts"),
        "agent_cannot_manage_alerts",
        { itemId },
      );
    }
    const reviewerUserId = principal.userId;
    if ("muted" in change) {
      if (change.muted) {
        await tx
          .insert(versionAlertMutes)
          .values({ orgId: item.orgId, itemId, reviewerUserId })
          .onConflictDoNothing();
      } else {
        await tx
          .delete(versionAlertMutes)
          .where(
            and(eq(versionAlertMutes.itemId, itemId), eq(versionAlertMutes.reviewerUserId, reviewerUserId)),
          );
      }
    }
    if ("dismissVersionId" in change || change.muted) {
      await tx
        .delete(versionAlerts)
        .where(
          and(
            eq(versionAlerts.itemId, itemId),
            eq(versionAlerts.reviewerUserId, reviewerUserId),
            "dismissVersionId" in change ? eq(versionAlerts.versionId, change.dismissVersionId) : undefined,
          ),
        );
    }
    await writeAudit(tx, { ...actorFields(actor), action, outcome: "allowed", itemId });
  });
}

/**
 * Requests a formal sign-off from `reviewerEmail` on `versionId` (defaults to the item's current
 * version). Requires editor+ rank. The reviewer must already have viewer+ access to the item.
 */
export async function requestApproval(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  input: { reviewerEmail: string; versionId?: string | null },
): Promise<ApprovalMutationResult> {
  const reviewerEmail = input.reviewerEmail?.trim().toLowerCase();
  if (!reviewerEmail || !/^[^\s@]+@[^\s@]+$/.test(reviewerEmail)) {
    throw new InvalidError("a valid reviewer email is required");
  }
  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    const { item } = await requireItem(tx, actor, "approval.request", itemId, RANK.editor, { lock: true });
    const versionId = input.versionId?.trim() || item.currentVersionId;
    if (!versionId) throw new NotFoundError("version");
    const [ver] = await tx
      .select({ id: versions.id })
      .from(versions)
      .where(and(eq(versions.itemId, item.id), eq(versions.id, versionId)));
    if (!ver) throw new NotFoundError("version");

    const [reviewer] = await tx
      .select({ id: users.id, orgId: users.orgId })
      .from(users)
      .where(and(eq(users.orgId, item.orgId), eq(users.email, reviewerEmail)));
    if (!reviewer) {
      throw new InvalidError("reviewer must already have access to this item (share it with them first)");
    }
    const reviewerActor = await resolveActor(tx, { kind: "user", userId: reviewer.id });
    const reviewerAccess = await loadItemWithRank(tx, reviewerActor, item.id, { lock: false });
    if (!reviewerAccess || reviewerAccess.rank < RANK.viewer) {
      throw new InvalidError("reviewer must already have access to this item (share it with them first)");
    }

    const [existing] = await tx
      .select()
      .from(versionApprovals)
      .where(and(eq(versionApprovals.versionId, versionId), eq(versionApprovals.reviewerUserId, reviewer.id)))
      .for("update");

    let approvalId: string;
    if (existing) {
      if (existing.status === "approved") {
        throw new InvalidError("this reviewer has already approved this version");
      }
      approvalId = existing.id;
      if (existing.status !== "pending") {
        await tx
          .update(versionApprovals)
          .set({
            status: "pending",
            note: null,
            decidedAt: null,
            requestedByUserId: actor.userId,
            requestedByAgentId: actor.agentId,
          })
          .where(eq(versionApprovals.id, existing.id));
      }
    } else {
      approvalId = newId("approval");
      await tx.insert(versionApprovals).values({
        id: approvalId,
        orgId: item.orgId,
        itemId: item.id,
        versionId,
        reviewerUserId: reviewer.id,
        requestedByUserId: actor.userId,
        requestedByAgentId: actor.agentId,
        status: "pending",
      });
    }

    await writeAudit(tx, {
      ...actorFields(actor),
      action: "approval.request",
      outcome: "allowed",
      itemId: item.id,
      versionId,
      detail: { approvalId, reviewerUserId: reviewer.id },
    });

    const revision = await readApprovalRevision(tx, item.id);
    const [view] = await loadApprovalViews(tx, item.id, item.currentVersionId, { approvalId });
    const summary = await loadApprovalSummary(tx, item.id, versionId, actor.userId, revision);
    return { approval: view as ApprovalView, summary };
  });
}

/**
 * Records a reviewer's decision (`approved` or `changes_requested`) on a version approval.
 * Strictly human in-person only: agent tokens are always refused.
 */
export async function decideApproval(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  approvalId: string,
  input: { decision: ApprovalDecision; note?: string | null },
): Promise<ApprovalMutationResult> {
  if (!(APPROVAL_DECISIONS as readonly string[]).includes(input.decision)) {
    throw new InvalidError("decision must be approved or changes_requested");
  }
  const note = normalizeNote(input.note);
  const actor = await resolveActor(deps.db, principal);

  return runAudited(deps.db, async (tx) => {
    const { item } = await requireItem(tx, actor, "approval.decide", itemId, RANK.viewer, { lock: true });
    if (actor.agentKind !== null || actor.userId === null) {
      throw deny(
        actor,
        "approval.decide",
        new ForbiddenError("version approvals must be decided by a person in person, not an agent"),
        "agent_cannot_decide_approval",
        { itemId: item.id, detail: { approvalId } },
      );
    }

    const [row] = await tx
      .select()
      .from(versionApprovals)
      .where(and(eq(versionApprovals.itemId, item.id), eq(versionApprovals.id, approvalId)))
      .for("update");
    if (!row) throw new NotFoundError("approval");

    if (row.reviewerUserId !== actor.userId) {
      throw deny(
        actor,
        "approval.decide",
        new ForbiddenError("only the assigned reviewer can decide this approval"),
        "not_assigned_reviewer",
        { itemId: item.id, versionId: row.versionId, detail: { approvalId } },
      );
    }
    if (row.status === "cancelled") {
      throw new InvalidError("this approval request was cancelled");
    }

    await tx
      .update(versionApprovals)
      .set({
        status: input.decision,
        note,
        decidedAt: sql`now()`,
      })
      .where(eq(versionApprovals.id, row.id));

    await writeAudit(tx, {
      ...actorFields(actor),
      action: "approval.decide",
      outcome: "allowed",
      itemId: item.id,
      versionId: row.versionId,
      detail: { approvalId: row.id, decision: input.decision },
    });

    const revision = await readApprovalRevision(tx, item.id);
    const [view] = await loadApprovalViews(tx, item.id, item.currentVersionId, { approvalId: row.id });
    const summary = await loadApprovalSummary(tx, item.id, row.versionId, actor.userId, revision);
    return { approval: view as ApprovalView, summary };
  });
}

/** Cancels a pending approval request. Allowed for the item owner or an editor+ requester. */
export async function cancelApproval(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  approvalId: string,
): Promise<ApprovalMutationResult> {
  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    const { item, rank } = await requireItem(tx, actor, "approval.cancel", itemId, RANK.editor, {
      lock: true,
    });
    const [row] = await tx
      .select()
      .from(versionApprovals)
      .where(and(eq(versionApprovals.itemId, item.id), eq(versionApprovals.id, approvalId)))
      .for("update");
    if (!row) throw new NotFoundError("approval");

    const isRequester =
      (actor.userId !== null && row.requestedByUserId === actor.userId) ||
      (actor.agentId !== null && row.requestedByAgentId === actor.agentId);
    if (rank < RANK.owner && !isRequester) {
      throw deny(
        actor,
        "approval.cancel",
        new ForbiddenError("only the requester or item owner can cancel an approval request"),
        "not_requester",
        { itemId: item.id, versionId: row.versionId, detail: { approvalId } },
      );
    }
    if (row.status !== "pending") {
      throw new InvalidError("only a pending approval request can be cancelled");
    }

    await tx
      .update(versionApprovals)
      .set({ status: "cancelled", decidedAt: sql`now()` })
      .where(eq(versionApprovals.id, row.id));

    await writeAudit(tx, {
      ...actorFields(actor),
      action: "approval.cancel",
      outcome: "allowed",
      itemId: item.id,
      versionId: row.versionId,
      detail: { approvalId: row.id },
    });

    const revision = await readApprovalRevision(tx, item.id);
    const [view] = await loadApprovalViews(tx, item.id, item.currentVersionId, { approvalId: row.id });
    const summary = await loadApprovalSummary(tx, item.id, row.versionId, actor.userId, revision);
    return { approval: view as ApprovalView, summary };
  });
}
