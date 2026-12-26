// Sign-In Home Dashboard & "Needs my review" inbox summary.
//
// Security & audit invariants:
// - Strictly scoped by `visibleItemWhere(actor)` and `roleRankSql(actor, { includeLink: false }) > 0`
//   (organisation-link-only items never leak into another person's dashboard).
// - C49: returns thread metadata (counts, latest author/agent, version, timestamp, reopened flag)
//   and approval metadata — never comment body text or quotes, which stay behind audited `comment.list`.
// - C36/C38: PgBouncer transaction-mode safe; any capability blob reads run outside DB transactions.

import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type Principal, RANK, resolveActor, roleRankSql, visibleItemWhere } from "../access.js";
import {
  capabilityGrants,
  items,
  users,
  versionAlerts,
  versionApprovals,
  versionBlobs,
  versions,
} from "../db/schema.js";
import { uuidToUlid } from "../ids.js";
import { CAPABILITIES_ROLE, declaredCapabilities } from "./capabilities.js";
import { listCollectionsForItems } from "./collections.js";
import {
  type CoreDeps,
  type ItemView,
  itemCurrentVersionJoin,
  itemMetaColumns,
  itemOwnerJoin,
  toItemView,
} from "./common.js";
import {
  attachItemSummaries,
  itemNeedsReviewSql,
  listReadyCoverVersions,
  searchItemsPage,
  waitingThreadConditionSql,
} from "./items.js";

export interface DashboardWaitingThread {
  threadId: string;
  versionNumber: number;
  commentCount: number;
  latestAt: Date;
  latestAuthor: { email: string; name: string } | null;
  latestAgent: { id: string; name: string } | null;
  reopened: boolean;
}

export interface DashboardPendingApproval {
  id: string;
  versionId: string;
  versionNumber: number;
  requestedBy: { email: string; name: string } | null;
  createdAt: Date;
}

interface DashboardVersionAlert {
  versionId: string;
  versionNumber: number;
  approvedVersionNumber: number;
  message: string | null;
  total: number;
}

export interface DashboardReviewEntry {
  item: ItemView;
  versionAlerts: DashboardVersionAlert[];
  pendingApproval: DashboardPendingApproval | null;
  waitingThreads: DashboardWaitingThread[];
  waitingThreadCount: number;
  unapprovedCapabilities: number;
  latestActivityAt: Date;
}

export interface DashboardCounts {
  reviewItems: number;
  pendingApprovals: number;
  waitingThreads: number;
  unapprovedCapabilities: number;
}

export interface DashboardSummary {
  counts: DashboardCounts;
  reviewItems: DashboardReviewEntry[];
  recentItems: ItemView[];
}

export interface DashboardOptions {
  /** Max grouped artifact cards to return in `reviewItems` (default 12, max 50). */
  reviewLimit?: number;
  /** Max recent artifacts to return in `recentItems` (default 6, max 20). */
  recentLimit?: number;
}

const DEFAULT_REVIEW_LIMIT = 12;
const DEFAULT_RECENT_LIMIT = 6;
const MAX_CANDIDATE_ITEMS = 60;
const MAX_THREADS_PER_ITEM = 3;

export async function getDashboardSummary(
  deps: CoreDeps,
  principal: Principal,
  opts: DashboardOptions = {},
): Promise<DashboardSummary> {
  const reviewLimit = Math.min(Math.max(1, opts.reviewLimit ?? DEFAULT_REVIEW_LIMIT), 50);
  const recentLimit = Math.min(Math.max(1, opts.recentLimit ?? DEFAULT_RECENT_LIMIT), 20);
  const actor = await resolveActor(deps.db, principal);

  const recentPage = await searchItemsPage(deps, principal, {
    sort: "updated_at",
    dir: "desc",
    limit: recentLimit,
    includeSummary: true,
  });

  if (!actor.userId) {
    return {
      counts: { reviewItems: 0, pendingApprovals: 0, waitingThreads: 0, unapprovedCapabilities: 0 },
      reviewItems: [],
      recentItems: recentPage.entries,
    };
  }
  const uid = actor.userId;

  // Read alerts in the same statement as the live, non-link access check below.
  // Bound the preview, keeping older entries available as newer ones are dismissed.
  const alerts =
    actor.agentKind === null
      ? sql<DashboardVersionAlert[]>`(
    SELECT coalesce(json_agg(preview ORDER BY preview."versionNumber" DESC), '[]'::json)
    FROM (
      SELECT newer.id AS "versionId", newer.number AS "versionNumber",
             prior.number AS "approvedVersionNumber",
             CASE WHEN length(newer.message) > 240 THEN left(newer.message, 239) || '…' ELSE newer.message END AS message,
             count(*) OVER () AS total
      FROM ${versionAlerts} a
      JOIN ${versions} newer ON newer.id = a.version_id
      JOIN ${versions} prior ON prior.id = a.approved_version_id
      WHERE a.org_id = ${items.orgId} AND a.item_id = ${items.id} AND a.reviewer_user_id = ${uid}
      ORDER BY newer.number DESC
      LIMIT 3
    ) preview
  )`
      : sql<DashboardVersionAlert[]>`'[]'::json`;

  // Candidate items: match SQL review triggers OR owned HTML items with a capabilities blob
  // (so partially-approved HTML capability declarations are also checked accurately below).
  const candidateRows = await deps.db
    .select({
      item: items,
      alerts,
      rank: roleRankSql(actor, { includeLink: true }),
      hasCapBlob: sql<boolean>`(
        ${items.ownerUserId} = ${uid}
        AND ${items.kind} = 'html'
        AND ${items.currentVersionId} IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM ${versionBlobs} vb
          WHERE vb.org_id = ${items.orgId}
            AND vb.version_id = ${items.currentVersionId}
            AND vb.role = ${CAPABILITIES_ROLE}
        )
      )`,
      ...itemMetaColumns,
    })
    .from(items)
    .leftJoin(users, itemOwnerJoin)
    .leftJoin(versions, itemCurrentVersionJoin)
    .where(
      and(
        visibleItemWhere(actor),
        sql`${roleRankSql(actor, { includeLink: false })} > 0`,
        sql`(
          ${itemNeedsReviewSql(actor)}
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
          )
        )`,
      ),
    )
    .orderBy(desc(sql`COALESCE(${versions.createdAt}, ${items.createdAt})`), desc(items.id))
    .limit(MAX_CANDIDATE_ITEMS);

  if (candidateRows.length === 0) {
    return {
      counts: { reviewItems: 0, pendingApprovals: 0, waitingThreads: 0, unapprovedCapabilities: 0 },
      reviewItems: [],
      recentItems: recentPage.entries,
    };
  }

  const candidateIds = candidateRows.map((r) => r.item.id);
  const colMap = await listCollectionsForItems(deps.db, actor.orgId, candidateIds);
  const readyCoverVersions = await listReadyCoverVersions(
    deps.db,
    actor.orgId,
    candidateRows.map((r) => r.item.currentVersionId),
  );
  const alertsByItem = new Map(candidateRows.map((row) => [row.item.id, row.alerts]));
  const views = candidateRows.map(({ item, rank, alerts: _alerts, hasCapBlob: _hasCapBlob, ...meta }) => {
    const view = toItemView(item, rank, meta);
    view.collections = colMap.get(item.id) ?? [];
    view.hasCover = item.currentVersionId !== null && readyCoverVersions.has(item.currentVersionId);
    return view;
  });
  await attachItemSummaries(deps.db, actor, views);

  // 1. Load pending approvals assigned to the caller on each item's current version.
  const requester = alias(users, "requester");
  const approvalRows = await deps.db
    .select({
      id: versionApprovals.id,
      itemId: versionApprovals.itemId,
      versionId: versionApprovals.versionId,
      versionNumber: versions.number,
      createdAt: versionApprovals.createdAt,
      requesterEmail: requester.email,
      requesterName: requester.displayName,
    })
    .from(versionApprovals)
    .innerJoin(
      items,
      and(
        eq(items.orgId, versionApprovals.orgId),
        eq(items.id, versionApprovals.itemId),
        eq(items.currentVersionId, versionApprovals.versionId),
      ),
    )
    .innerJoin(versions, eq(versions.id, versionApprovals.versionId))
    .leftJoin(
      requester,
      and(eq(requester.orgId, versionApprovals.orgId), eq(requester.id, versionApprovals.requestedByUserId)),
    )
    .where(
      and(
        eq(versionApprovals.orgId, actor.orgId),
        inArray(versionApprovals.itemId, candidateIds),
        eq(versionApprovals.reviewerUserId, uid),
        eq(versionApprovals.status, "pending"),
      ),
    )
    .orderBy(desc(versionApprovals.createdAt));

  const approvalByItem = new Map<string, DashboardPendingApproval>();
  for (const r of approvalRows) {
    if (!approvalByItem.has(r.itemId)) {
      approvalByItem.set(r.itemId, {
        id: r.id,
        versionId: r.versionId,
        versionNumber: r.versionNumber,
        requestedBy:
          r.requesterEmail && r.requesterName ? { email: r.requesterEmail, name: r.requesterName } : null,
        createdAt: r.createdAt,
      });
    }
  }

  // 2. Load waiting open thread metadata (NO comment bodies or quotes) for items where caller can comment.
  const commentableIds = candidateRows.filter((r) => r.rank >= RANK.commenter).map((r) => r.item.id);
  const threadsByItem = new Map<string, { threads: DashboardWaitingThread[]; total: number }>();

  if (commentableIds.length > 0) {
    const idList = sql.join(
      commentableIds.map((id) => sql`${id}`),
      sql`, `,
    );
    const waitingRows = (await deps.db.execute(sql`
      SELECT
        ct.id AS thread_id,
        ct.item_id AS item_id,
        v.number AS version_number,
        (SELECT COUNT(*)::int FROM comments c_cnt WHERE c_cnt.thread_id = ct.id AND c_cnt.deleted_at IS NULL) AS comment_count,
        COALESCE(
          CASE
            WHEN ct.reopened_number IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM comments c2
              WHERE c2.thread_id = ct.id AND c2.deleted_at IS NULL AND c2.number >= ct.reopened_number
            ) THEN ct.reopened_at
            ELSE latest.created_at
          END,
          ct.created_at
        ) AS latest_at,
        (
          ct.reopened_number IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM comments c2
            WHERE c2.thread_id = ct.id AND c2.deleted_at IS NULL AND c2.number >= ct.reopened_number
          )
        ) AS is_reopened,
        CASE
          WHEN ct.reopened_number IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM comments c2
            WHERE c2.thread_id = ct.id AND c2.deleted_at IS NULL AND c2.number >= ct.reopened_number
          ) THEN reopen_u.email
          ELSE latest_u.email
        END AS latest_author_email,
        CASE
          WHEN ct.reopened_number IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM comments c2
            WHERE c2.thread_id = ct.id AND c2.deleted_at IS NULL AND c2.number >= ct.reopened_number
          ) THEN reopen_u.display_name
          ELSE latest_u.display_name
        END AS latest_author_name,
        CASE
          WHEN ct.reopened_number IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM comments c2
            WHERE c2.thread_id = ct.id AND c2.deleted_at IS NULL AND c2.number >= ct.reopened_number
          ) THEN reopen_a.id
          ELSE latest_a.id
        END AS latest_agent_id,
        CASE
          WHEN ct.reopened_number IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM comments c2
            WHERE c2.thread_id = ct.id AND c2.deleted_at IS NULL AND c2.number >= ct.reopened_number
          ) THEN reopen_a.name
          ELSE latest_a.name
        END AS latest_agent_name
      FROM comment_threads ct
      INNER JOIN versions v ON v.id = ct.version_id
      LEFT JOIN LATERAL (
        SELECT c.author_user_id, c.actor_agent_id, c.created_at
        FROM comments c
        WHERE c.thread_id = ct.id AND c.deleted_at IS NULL
        ORDER BY c.number DESC
        LIMIT 1
      ) latest ON TRUE
      LEFT JOIN users latest_u ON latest_u.org_id = ct.org_id AND latest_u.id = latest.author_user_id
      LEFT JOIN agents latest_a ON latest_a.org_id = ct.org_id AND latest_a.id = latest.actor_agent_id
      LEFT JOIN users reopen_u ON reopen_u.org_id = ct.org_id AND reopen_u.id = ct.reopened_by_user_id
      LEFT JOIN agents reopen_a ON reopen_a.org_id = ct.org_id AND reopen_a.id = ct.reopened_by_agent_id
      WHERE ct.org_id = ${actor.orgId}
        AND ct.item_id IN (${idList})
        AND ${waitingThreadConditionSql(uid)}
      ORDER BY latest_at DESC, ct.id DESC
    `)) as unknown as {
      thread_id: string;
      item_id: string;
      version_number: number;
      comment_count: number;
      latest_at: Date | string;
      is_reopened: boolean;
      latest_author_email: string | null;
      latest_author_name: string | null;
      latest_agent_id: string | null;
      latest_agent_name: string | null;
    }[];

    for (const row of waitingRows) {
      let bucket = threadsByItem.get(row.item_id);
      if (!bucket) {
        bucket = { threads: [], total: 0 };
        threadsByItem.set(row.item_id, bucket);
      }
      bucket.total += 1;
      if (bucket.threads.length < MAX_THREADS_PER_ITEM) {
        bucket.threads.push({
          threadId: row.thread_id,
          versionNumber: Number(row.version_number),
          commentCount: Number(row.comment_count),
          latestAt: row.latest_at instanceof Date ? row.latest_at : new Date(row.latest_at),
          latestAuthor:
            row.latest_author_email !== null
              ? { email: row.latest_author_email, name: row.latest_author_name ?? "" }
              : null,
          latestAgent:
            row.latest_agent_id && row.latest_agent_name
              ? { id: row.latest_agent_id, name: row.latest_agent_name }
              : null,
          reopened: Boolean(row.is_reopened),
        });
      }
    }
  }

  // 3. Check exact unapproved capabilities for owned HTML items with a capabilities blob (outside any DB tx: C36).
  const capCandidates = candidateRows.filter((r) => r.hasCapBlob && r.item.currentVersionId);
  const unapprovedCapsByItem = new Map<string, number>();
  if (capCandidates.length > 0) {
    const capItemIds = capCandidates.map((r) => r.item.id);
    const grantRows = await deps.db
      .select({ itemId: capabilityGrants.itemId, capability: capabilityGrants.capability })
      .from(capabilityGrants)
      .where(and(eq(capabilityGrants.orgId, actor.orgId), inArray(capabilityGrants.itemId, capItemIds)));
    const grantedByItem = new Map<string, Set<string>>();
    for (const g of grantRows) {
      let set = grantedByItem.get(g.itemId);
      if (!set) {
        set = new Set();
        grantedByItem.set(g.itemId, set);
      }
      set.add(g.capability);
    }
    await Promise.all(
      capCandidates.map(async (r) => {
        if (!r.item.currentVersionId) return;
        try {
          const declared = await declaredCapabilities(deps, actor.orgId, r.item.id, r.item.currentVersionId);
          if (!declared || declared.length === 0) return;
          const approved = grantedByItem.get(r.item.id) ?? new Set<string>();
          const unapproved = declared.filter((c) => !approved.has(c)).length;
          if (unapproved > 0) unapprovedCapsByItem.set(r.item.id, unapproved);
        } catch {
          // Best effort: never fail dashboard if one blob read fails.
        }
      }),
    );
  }

  // 4. Assemble grouped entries, filter to genuine review items, and sort by urgency + recency.
  const allEntries: DashboardReviewEntry[] = [];
  for (const view of views) {
    const pendingApproval = approvalByItem.get(view.id) ?? null;
    // JSON aggregates bypass the connection's UUID column codec.
    const versionAlerts = (alertsByItem.get(view.id) ?? []).map((alert) => ({
      ...alert,
      versionId: uuidToUlid(alert.versionId),
    }));
    const threadBucket = threadsByItem.get(view.id);
    const waitingThreads = threadBucket?.threads ?? [];
    const waitingThreadCount = threadBucket?.total ?? 0;
    const unapprovedCapabilities = unapprovedCapsByItem.get(view.id) ?? 0;

    if (!pendingApproval && !versionAlerts.length && waitingThreadCount === 0 && unapprovedCapabilities === 0)
      continue;

    const timestamps = [
      pendingApproval?.createdAt.getTime() ?? 0,
      waitingThreads[0]?.latestAt.getTime() ?? 0,
      view.updatedAt?.getTime() ?? view.createdAt.getTime(),
    ];
    const latestActivityAt = new Date(Math.max(...timestamps));

    allEntries.push({
      item: view,
      versionAlerts,
      pendingApproval,
      waitingThreads,
      waitingThreadCount,
      unapprovedCapabilities,
      latestActivityAt,
    });
  }

  allEntries.sort((a, b) => {
    const aUrgent = a.pendingApproval !== null || a.unapprovedCapabilities > 0 ? 1 : 0;
    const bUrgent = b.pendingApproval !== null || b.unapprovedCapabilities > 0 ? 1 : 0;
    if (aUrgent !== bUrgent) return bUrgent - aUrgent;
    const timeDiff = b.latestActivityAt.getTime() - a.latestActivityAt.getTime();
    if (timeDiff !== 0) return timeDiff;
    return b.item.id.localeCompare(a.item.id);
  });

  const counts: DashboardCounts = {
    reviewItems: allEntries.length,
    pendingApprovals: allEntries.filter((e) => e.pendingApproval !== null).length,
    waitingThreads: allEntries.reduce((sum, e) => sum + e.waitingThreadCount, 0),
    unapprovedCapabilities: allEntries.reduce((sum, e) => sum + e.unapprovedCapabilities, 0),
  };

  return {
    counts,
    reviewItems: allEntries.slice(0, reviewLimit),
    recentItems: recentPage.entries,
  };
}
