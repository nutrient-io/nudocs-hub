// Reading the audit trail of one item. Owner only (same rule as changing sharing).

import { and, desc, eq, ne, notInArray, or, sql } from "drizzle-orm";
import { type Principal, RANK, resolveActor, shareDenialReason } from "../access.js";
import { auditDetailWithUlids, deny, runAudited } from "../audit.js";
import { agents, auditEvents, users } from "../db/schema.js";
import { ForbiddenError } from "../errors.js";
import { type CoreDeps, requireItem } from "./common.js";
import { decodeCursor, encodeCursor, pageSize } from "./cursor.js";
import type { Page } from "./items.js";

/**
 * Allowed reads that the Activity panel hides by default: a page view's metadata
 * read and a list of the comments. Their rows are still written and still readable.
 */
export const VIEW_ACTIONS = ["item.get", "comment.list"] as const;

export interface AuditEventView {
  id: string;
  at: Date;
  action: string;
  outcome: "allowed" | "denied";
  reason: string | null;
  actorUserId: string | null;
  /** The person who acted (for a delegated agent, the person it acted for); null if none. */
  actor: { email: string; name: string } | null;
  actorAgentId: string | null;
  /** The agent that acted, if any. */
  agent: { id: string; name: string } | null;
  itemId: string | null;
  versionId: string | null;
  detail: Record<string, unknown>;
}

/**
 * The item's audit events, newest first, paged (limit 1–100, default 50, opaque cursor).
 * The caller must be the owner in person, or a delegated agent with `share` acting for the
 * owner. No access gives NotFound; access without ownership gives Forbidden. Denials are
 * audited as `audit.list`. A deleted item is NotFound for everyone, the owner included.
 * `hideViews` leaves out allowed metadata reads (`VIEW_ACTIONS`) so pages are not emptied by
 * them; denied ones stay. Nothing is removed from the log.
 */
export async function listItemAuditEvents(
  deps: CoreDeps,
  principal: Principal,
  itemId: string,
  opts: { limit?: number; cursor?: string; hideViews?: boolean } = {},
): Promise<Page<AuditEventView>> {
  const limit = pageSize(opts.limit);
  const after = opts.cursor ? decodeCursor(opts.cursor) : null;
  const actor = await resolveActor(deps.db, principal);
  return runAudited(deps.db, async (tx) => {
    const { item } = await requireItem(tx, actor, "audit.list", itemId, RANK.viewer, { lock: false });
    const reason = shareDenialReason(actor, item.ownerUserId);
    if (reason) {
      throw deny(actor, "audit.list", new ForbiddenError("only the owner can read the audit log"), reason, {
        itemId,
      });
    }
    const rows = await tx
      .select({
        event: auditEvents,
        actorEmail: users.email,
        actorName: users.displayName,
        agentName: agents.name,
        ts: sql<string>`to_char(${auditEvents.at} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(auditEvents)
      .leftJoin(users, and(eq(users.orgId, auditEvents.orgId), eq(users.id, auditEvents.actorUserId)))
      .leftJoin(agents, and(eq(agents.orgId, auditEvents.orgId), eq(agents.id, auditEvents.actorAgentId)))
      .where(
        and(
          eq(auditEvents.orgId, item.orgId),
          eq(auditEvents.itemId, item.id),
          after
            ? sql`(${auditEvents.at}, ${auditEvents.id}) < (${after.ts}::timestamptz, ${after.id})`
            : undefined,
          opts.hideViews
            ? or(ne(auditEvents.outcome, "allowed"), notInArray(auditEvents.action, [...VIEW_ACTIONS]))
            : undefined,
        ),
      )
      .orderBy(desc(auditEvents.at), desc(auditEvents.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      entries: page.map(({ event: e, actorEmail, actorName, agentName }) => ({
        id: e.id,
        at: e.at,
        action: e.action,
        outcome: e.outcome,
        reason: e.reason,
        actorUserId: e.actorUserId,
        actor: e.actorUserId ? { email: actorEmail ?? "", name: actorName ?? "" } : null,
        actorAgentId: e.actorAgentId,
        agent: e.actorAgentId ? { id: e.actorAgentId, name: agentName ?? "" } : null,
        itemId: e.itemId,
        versionId: e.versionId,
        detail: auditDetailWithUlids(e.detail),
      })),
      nextCursor: rows.length > limit && last ? encodeCursor(last.ts, last.event.id) : null,
    };
  });
}
