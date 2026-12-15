// Principals and the access rule. The rule is written ONCE, as SQL (`roleRankSql`), and
// used both for single-item checks and for filtering lists inside the query.

import { and, eq, isNull, type SQL, sql } from "drizzle-orm";
import type { Db, Executor } from "./db/client.js";
import { agents, grants, items, users } from "./db/schema.js";
import { InvalidError } from "./errors.js";

export const SCOPES = ["read", "comment", "publish", "share", "audit"] as const;
export type Scope = (typeof SCOPES)[number];

export const ROLES = ["viewer", "commenter", "editor", "owner"] as const;
export type Role = (typeof ROLES)[number];
export type EffectiveRole = Role | "none";

export type UserPrincipal = { kind: "user"; userId: string };
export type AgentPrincipal = {
  kind: "agent";
  agentId: string;
  tokenScopes: readonly Scope[];
  onBehalfOfUserId?: string;
  /** The token that authenticated this principal, when known (recorded in audit detail). */
  tokenId?: string;
};
export type Principal = UserPrincipal | AgentPrincipal;

export const RANK = { none: 0, viewer: 1, commenter: 2, editor: 3, owner: 4 } as const;
export type Rank = (typeof RANK)[keyof typeof RANK];

export function roleFromRank(rank: number): EffectiveRole {
  switch (rank) {
    case 1:
      return "viewer";
    case 2:
      return "commenter";
    case 3:
      return "editor";
    case 4:
      return "owner";
    default:
      return "none";
  }
}

/**
 * The highest rank a token's scopes allow. `publish` permits content changes (editor);
 * without it a token never exceeds commenter; `read` alone is viewer. No scope permits
 * owner: owner-only actions (delete) need the person themselves, and sharing is gated
 * separately by the `share` scope (see `canShare`).
 */
export function scopeCap(scopes: readonly Scope[]): Rank {
  if (scopes.includes("publish")) return RANK.editor;
  if (scopes.includes("comment")) return RANK.commenter;
  if (scopes.includes("read")) return RANK.viewer;
  return RANK.none;
}

/** A principal resolved against the database. */
export interface Actor {
  orgId: string;
  /** The person: the user themself, or the user a delegated agent acts for. Null for service agents. */
  userId: string | null;
  agentId: string | null;
  agentKind: "delegated" | "service" | null;
  scopes: readonly Scope[] | null;
  tokenId: string | null;
}

export async function resolveActor(db: Executor, principal: Principal): Promise<Actor> {
  if (principal.kind === "user") {
    const [user] = await db
      .select({ id: users.id, orgId: users.orgId })
      .from(users)
      .where(eq(users.id, principal.userId));
    if (!user) throw new InvalidError("unknown user principal");
    return {
      orgId: user.orgId,
      userId: user.id,
      agentId: null,
      agentKind: null,
      scopes: null,
      tokenId: null,
    };
  }
  const [agent] = await db
    .select({ id: agents.id, orgId: agents.orgId, kind: agents.kind, userId: agents.userId })
    .from(agents)
    .where(eq(agents.id, principal.agentId));
  if (!agent) throw new InvalidError("unknown agent principal");
  if (
    principal.onBehalfOfUserId !== undefined &&
    principal.onBehalfOfUserId !== (agent.userId ?? undefined)
  ) {
    throw new InvalidError("agent principal does not act for that user");
  }
  for (const s of principal.tokenScopes) {
    if (!(SCOPES as readonly string[]).includes(s)) throw new InvalidError(`unknown scope ${s}`);
  }
  return {
    orgId: agent.orgId,
    userId: agent.userId,
    agentId: agent.id,
    agentKind: agent.kind,
    scopes: [...principal.tokenScopes],
    tokenId: principal.tokenId ?? null,
  };
}

const rankOf = (roleExpr: SQL | unknown) =>
  sql`(CASE ${roleExpr} WHEN 'viewer' THEN 1 WHEN 'commenter' THEN 2 WHEN 'editor' THEN 3 WHEN 'owner' THEN 4 ELSE 0 END)`;

/**
 * A user's rank on the `items` row in scope: max(owner, explicit user/org grant, org link role).
 * `userId` is a value, or a column (the Slack audience check ranks many users in one query).
 */
export function userRankSql(userId: string | SQL | null, includeLink: boolean): SQL {
  const owner = sql`(CASE WHEN ${items.ownerUserId} = ${userId} THEN 4 ELSE 0 END)`;
  const grant = sql`COALESCE((SELECT max(${rankOf(grants.role)}) FROM ${grants}
    WHERE ${grants.itemId} = ${items.id}
      AND ((${grants.principalType} = 'user' AND ${grants.principalId} = ${userId})
        OR (${grants.principalType} = 'org' AND ${grants.principalId} = ${items.orgId}))), 0)`;
  const link = includeLink
    ? sql`(CASE WHEN ${items.linkMode} = 'organisation' THEN ${rankOf(items.linkRole)} ELSE 0 END)`
    : sql`0`;
  return sql`GREATEST(${owner}, ${grant}, ${link})`;
}

/**
 * The access rule, as an SQL expression over the `items` row in scope. Callers must also
 * restrict to `items.org_id = actor.orgId` and live items (see `visibleItemWhere`).
 *
 *  - user:            max(owner, explicit grant (user or whole org), link role if link_mode=organisation)
 *  - delegated agent: min(its user's rank, cap from token scopes)
 *  - service agent:   min(its own explicit agent grants, cap from token scopes) — never the org link
 *
 * `includeLink=false` drops the organisation-link term; listItems uses it so that items
 * reachable only "with the link" are not enumerated.
 */
export function roleRankSql(actor: Actor, opts: { includeLink: boolean }): SQL<number> {
  if (actor.agentKind === null) {
    if (!actor.userId) throw new InvalidError("user actor without user id");
    return sql<number>`${userRankSql(actor.userId, opts.includeLink)}`.mapWith(Number);
  }
  const cap = scopeCap(actor.scopes ?? []);
  if (actor.agentKind === "delegated") {
    if (!actor.userId) throw new InvalidError("delegated agent without user");
    return sql<number>`LEAST(${userRankSql(actor.userId, opts.includeLink)}, ${sql.raw(String(cap))})`.mapWith(
      Number,
    );
  }
  const agentGrant = sql`COALESCE((SELECT max(${rankOf(grants.role)}) FROM ${grants}
    WHERE ${grants.itemId} = ${items.id}
      AND ${grants.principalType} = 'agent' AND ${grants.principalId} = ${actor.agentId}), 0)`;
  return sql<number>`LEAST(${agentGrant}, ${sql.raw(String(cap))})`.mapWith(Number);
}

export function visibleItemWhere(actor: Actor): SQL {
  return and(eq(items.orgId, actor.orgId), isNull(items.deletedAt)) as SQL;
}

/** May this actor change sharing (grants, link mode) on an item it can see? */
export function shareDenialReason(actor: Actor, ownerUserId: string): string | null {
  if (actor.userId !== ownerUserId) return "not_owner";
  if (actor.agentKind === "service") return "not_owner";
  if (actor.agentKind === "delegated" && !actor.scopes?.includes("share")) {
    return "missing_scope:share";
  }
  return null;
}

/**
 * The principal's effective role on an item. Returns "none" for items that do not exist,
 * are deleted, belong to another organisation, or are simply not shared with it.
 */
export async function effectiveRole(db: Db, principal: Principal, itemId: string): Promise<EffectiveRole> {
  const actor = await resolveActor(db, principal);
  const [row] = await db
    .select({ rank: roleRankSql(actor, { includeLink: true }) })
    .from(items)
    .where(and(eq(items.id, itemId), visibleItemWhere(actor)));
  return row ? roleFromRank(row.rank) : "none";
}
