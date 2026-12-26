import {
  type InfiniteData,
  type QueryClient,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { ApiError, errorMessage } from "../../api/client";
import type { ApprovalList, ApprovalSummary, DashboardSummary, Item, Role } from "../../api/types";
import { api, getSessionGeneration } from "../../app/api";
import { toastError, toastSuccess } from "../../lib/toasts";

export const itemKeys = {
  item: (id: string) => ["item", id] as const,
  versions: (id: string) => ["versions", id] as const,
  files: (id: string) => ["files", id] as const,
  /** Lightweight `limit=1` existence probe for hiding/showing the Files tab on HTML items. */
  filesProbe: (id: string) => ["files-probe", id] as const,
  audit: (id: string) => ["audit", id] as const,
  sharing: (id: string) => ["sharing", id] as const,
  /** Never refetched by `invalidateItem`: every list is an audited `comment.list`. */
  comments: (id: string, threadId?: string) =>
    threadId ? (["comment-thread", id, threadId] as const) : (["comments", id] as const),
  commentAnchors: (id: string, versionId?: string) =>
    versionId ? (["comment-anchors", id, versionId] as const) : (["comment-anchors", id] as const),
  /** Threads started on this page and not yet on a loaded page of the list (never fetched). */
  commentsLocal: (id: string) => ["comments-local", id] as const,
  /** The deletions this page has seen in the list or a write's answer (never fetched). */
  commentsDeleted: (id: string) => ["comments-deleted", id] as const,
  /** Version-pinned review approvals, optionally scoped to one version. */
  approvals: (id: string, versionId?: string) =>
    versionId ? (["approvals", id, versionId] as const) : (["approvals", id] as const),
  /** Lightweight version-scoped aggregate counts for the top-bar pill (no review notes or joins). */
  approvalSummary: (id: string, versionId?: string) =>
    versionId ? (["approval-summary", id, versionId] as const) : (["approval-summary", id] as const),
};

// Items recently closed by a 404 (access revoked or deleted). Blocks `findCachedItem` from
// rendering stale Library/Dashboard placeholder data on a quick SPA revisit until a fresh,
// non-aborted `GET /api/items/:id` started AFTER the denial confirms access again.
const recentlyDeniedItems = new Set<string>();
let itemDenySeq = 0;
const latestItemDenySeq = new Map<string, number>();

/** Synchronously flags an item as denied so subsequent revisits require a fresh item read. */
export function markItemDeniedFlag(id: string): void {
  recentlyDeniedItems.add(id);
  latestItemDenySeq.set(id, ++itemDenySeq);
}

/** Evicts cached item, version, files, and approval queries once an access-revoked visit closes. */
export function clearDeniedItemCaches(queryClient: QueryClient, id: string): void {
  recentlyDeniedItems.add(id);
  void queryClient.cancelQueries({ queryKey: itemKeys.item(id), exact: true });
  queryClient.removeQueries({ queryKey: itemKeys.item(id) });
  queryClient.removeQueries({ queryKey: itemKeys.versions(id) });
  queryClient.removeQueries({ queryKey: itemKeys.files(id) });
  queryClient.removeQueries({ queryKey: itemKeys.filesProbe(id) });
  queryClient.removeQueries({ queryKey: itemKeys.approvalSummary(id) });
  queryClient.removeQueries({ queryKey: itemKeys.approvals(id) });
  void queryClient.invalidateQueries({ queryKey: ["items"] });
  void queryClient.invalidateQueries({ queryKey: ["dashboard"] });
}

/**
 * Looks up an item already loaded in the Library (`["items", ...]`) or Needs My Review
 * (`["dashboard"]`) React Query cache so clicking through renders immediately while the audited
 * `GET /api/items/:id` request still runs in the background.
 */
export function findCachedItem(queryClient: QueryClient, id: string): { item: Item } | undefined {
  if (recentlyDeniedItems.has(id)) return undefined;
  let best: { item: Item; updatedAt: number } | undefined;
  for (const [key, data] of queryClient.getQueriesData<InfiniteData<{ items: Item[] }>>({
    queryKey: ["items"],
  })) {
    if (!data?.pages) continue;
    const updatedAt = queryClient.getQueryState(key)?.dataUpdatedAt ?? 0;
    for (const page of data.pages) {
      const found = page.items?.find((candidate) => candidate.id === id);
      if (found && (!best || updatedAt >= best.updatedAt)) {
        best = { item: found, updatedAt };
      }
    }
  }
  const dashboard = queryClient.getQueryData<DashboardSummary>(["dashboard"]);
  if (dashboard) {
    const updatedAt = queryClient.getQueryState(["dashboard"])?.dataUpdatedAt ?? 0;
    const candidate =
      dashboard.review_items?.find((r) => r.item.id === id)?.item ??
      dashboard.recent_items?.find((item) => item.id === id);
    if (candidate && (!best || updatedAt >= best.updatedAt)) {
      best = { item: candidate, updatedAt };
    }
  }
  return best ? { item: best.item } : undefined;
}

export const useItem = (id: string, enabled = true) => {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: itemKeys.item(id),
    queryFn: async ({ signal }) => {
      const denySeqAtStart = latestItemDenySeq.get(id) ?? 0;
      const res = await api.getItem(id);
      // Only clear a denial flag when this read started AFTER the latest denial and was not cancelled.
      if (!signal.aborted && (latestItemDenySeq.get(id) ?? 0) === denySeqAtStart) {
        recentlyDeniedItems.delete(id);
      }
      return res;
    },
    placeholderData: () => findCachedItem(queryClient, id),
    enabled,
  });
};

export const useVersions = (id: string, enabled = true) =>
  useQuery({
    queryKey: itemKeys.versions(id),
    queryFn: () => api.listVersions(id),
    enabled,
  });

// Symmetric monotonic ordering per (itemId, versionId): prefer the hub's strictly monotonic
// `summary.revision` whenever present (so a confirmed mutation at revision N+1 always beats a
// pre-commit read at revision N, while a delayed mutation at revision N never rolls back a newer
// post-commit read at revision N+1), falling back to client request sequence when unversioned.
let approvalFetchSeq = 0;
const latestApprovalStartSeq = new Map<string, number>();
const latestSummaryCommitSeq = new Map<string, number>();
const latestSummaryRevision = new Map<string, number>();
let approvalNotFoundSeq = 0;
const latestApprovalNotFoundSeq = new Map<string, number>();

function approvalSeqKey(id: string, versionId?: string, sessionGen = getSessionGeneration()): string {
  return `${sessionGen}:${id}:${versionId ?? ""}`;
}

/**
 * Derives `pending_for_me` from returned approval rows when absent (e.g. a new web bundle talking
 * to an older hub during a rolling deploy that ignores `?summary=1` and omits `pending_for_me`).
 */
export function normalizeApprovalSummary(res: ApprovalList, currentUserId?: string): ApprovalSummary {
  if (res.summary.pending_for_me !== undefined || !currentUserId) return res.summary;
  const targetVersionId = res.summary.version_id;
  const pendingForMe = res.approvals.some(
    (a) =>
      a.status === "pending" &&
      a.reviewer.id === currentUserId &&
      (!targetVersionId || a.version_id === targetVersionId),
  );
  return { ...res.summary, pending_for_me: pendingForMe };
}

/** Monotonic sequence of live 404 responses actually received for this (itemId, versionId). */
export function getApprovalNotFoundSeq(id: string, versionId?: string): number {
  return latestApprovalNotFoundSeq.get(approvalSeqKey(id, versionId)) ?? 0;
}

/**
 * Returns true if `incoming` is at least as fresh as the currently committed summary for `key`.
 * When `incoming` carries a hub `revision`, it establishes the first committed revision on a cold
 * cache (so a confirmed mutation beats a pre-commit GET started later) and thereafter higher
 * `revision` strictly wins regardless of HTTP arrival order.
 */
function isIncomingSummaryFresh(key: string, incoming: ApprovalSummary | undefined, seq: number): boolean {
  const prevRev = latestSummaryRevision.get(key);
  const nextRev = incoming?.revision;
  if (nextRev !== undefined) {
    if (prevRev === undefined) return true;
    if (nextRev < prevRev) return false;
    if (nextRev > prevRev) return true;
  }
  return seq >= (latestSummaryCommitSeq.get(key) ?? 0) && seq >= (latestApprovalStartSeq.get(key) ?? 0);
}

/** Commits a summary into the shared `approvalSummary` cache only if no newer read/write won. */
export function commitApprovalSummary(
  queryClient: QueryClient,
  id: string,
  versionId: string | undefined,
  summary: ApprovalSummary,
  seq: number,
): void {
  const key = approvalSeqKey(id, versionId);
  if (!isIncomingSummaryFresh(key, summary, seq)) return;
  latestSummaryCommitSeq.set(key, Math.max(latestSummaryCommitSeq.get(key) ?? 0, seq));
  if (summary.revision !== undefined) {
    latestSummaryRevision.set(key, Math.max(latestSummaryRevision.get(key) ?? -1, summary.revision));
  }
  queryClient.setQueryData<ApprovalList>(itemKeys.approvalSummary(id, versionId), {
    item_id: id,
    approvals: [],
    summary,
  });
}

/**
 * Allocates a monotonic sequence number BEFORE an approval mutation starts, so a delayed mutation
 * response cannot overwrite newer reads or mutations that ran while it was in flight.
 */
export function allocateApprovalMutationSeq(id: string, versionId?: string): number {
  const seq = ++approvalFetchSeq;
  latestApprovalStartSeq.set(approvalSeqKey(id, versionId), seq);
  return seq;
}

/**
 * True iff a completed mutation response should be applied to the local approval caches.
 * A confirmed mutation whose hub `revision` exceeds the cached revision always wins over an
 * earlier pre-commit GET; a delayed mutation with a lower hub `revision` is discarded.
 */
export function isApprovalMutationFresh(
  id: string,
  versionId: string | undefined,
  serverSummary: ApprovalSummary | undefined,
  mutationSeq: number,
): boolean {
  return isIncomingSummaryFresh(approvalSeqKey(id, versionId), serverSummary, mutationSeq);
}

/** Cancels older in-flight approval reads when applying a still-current mutation response. */
export function cancelStaleApprovalReads(
  queryClient: QueryClient,
  id: string,
  versionId?: string,
): Promise<void> {
  return Promise.all([
    queryClient.cancelQueries({ queryKey: itemKeys.approvalSummary(id, versionId), exact: true }),
    queryClient.cancelQueries({ queryKey: itemKeys.approvals(id, versionId), exact: true }),
  ]).then(() => undefined);
}

/** Personal alerts are independent of formal review requests and approval revisions. */
export function useVersionAlerts(itemId: string, userId: string) {
  const queryClient = useQueryClient();
  const session = getSessionGeneration();
  return useMutation({
    mutationFn: (change: { muted: boolean } | { dismiss_version_id: string }) =>
      api.updateVersionAlerts(itemId, userId, change),
    retry: false,
    onSettled: async (_result, error, change) => {
      if (session !== getSessionGeneration()) return;
      if (error) toastError("Could not update version alerts", errorMessage(error));
      else if ("muted" in change) {
        if (change.muted)
          toastSuccess("Version alerts muted", "Turn them back on in this document’s Approvals panel.");
        else toastSuccess("Version alerts on", "You’ll see future versions in Needs my review.");
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["dashboard"] }),
        queryClient.invalidateQueries({ queryKey: ["items"] }),
        queryClient.invalidateQueries({ queryKey: itemKeys.approvals(itemId) }),
      ]);
    },
  });
}

/** Version-pinned review approvals (viewer+, audited only on denial). */
export const useApprovals = (id: string, versionId?: string, enabled = true, currentUserId?: string) => {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: itemKeys.approvals(id, versionId),
    queryFn: async ({ signal }) => {
      const sessionGen = getSessionGeneration();
      const seq = ++approvalFetchSeq;
      const key = approvalSeqKey(id, versionId, sessionGen);
      latestApprovalStartSeq.set(key, seq);
      void queryClient.cancelQueries({ queryKey: itemKeys.approvalSummary(id, versionId), exact: true });
      try {
        const raw = await api.listApprovals(id, versionId, { signal });
        const summary = normalizeApprovalSummary(raw, currentUserId);
        const res: ApprovalList = summary === raw.summary ? raw : { ...raw, summary };
        if (getSessionGeneration() !== sessionGen) return res;
        if (!isIncomingSummaryFresh(key, res.summary, seq)) {
          const fresher = queryClient.getQueryData<ApprovalList>(itemKeys.approvals(id, versionId));
          if (fresher) return fresher;
        }
        commitApprovalSummary(queryClient, id, versionId, res.summary, seq);
        return res;
      } catch (err) {
        if (
          !signal.aborted &&
          getSessionGeneration() === sessionGen &&
          err instanceof ApiError &&
          err.isNotFound
        ) {
          latestApprovalNotFoundSeq.set(key, ++approvalNotFoundSeq);
        }
        throw err;
      }
    },
    refetchOnMount: (query) => query.state.status === "error" || query.isStale(),
    enabled,
  });
};

/** Lightweight version-scoped approval counts for item open (no review notes or reviewer joins). */
export const useApprovalSummary = (
  id: string,
  versionId?: string,
  enabled = true,
  currentUserId?: string,
) => {
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: itemKeys.approvalSummary(id, versionId),
    queryFn: async ({ signal }) => {
      const sessionGen = getSessionGeneration();
      const seq = ++approvalFetchSeq;
      const key = approvalSeqKey(id, versionId, sessionGen);
      latestApprovalStartSeq.set(key, seq);
      void queryClient.cancelQueries({ queryKey: itemKeys.approvals(id, versionId), exact: true });
      try {
        const raw = await api.listApprovals(id, versionId, { summaryOnly: true, signal });
        const summary = normalizeApprovalSummary(raw, currentUserId);
        const res: ApprovalList = { item_id: raw.item_id, approvals: [], summary };
        if (getSessionGeneration() !== sessionGen) return res;
        if (!isIncomingSummaryFresh(key, res.summary, seq)) {
          const fresher =
            queryClient.getQueryData<ApprovalList>(itemKeys.approvalSummary(id, versionId)) ??
            queryClient.getQueryData<ApprovalList>(itemKeys.approvals(id, versionId));
          if (fresher) {
            return { item_id: fresher.item_id, approvals: [], summary: fresher.summary };
          }
        }
        latestSummaryCommitSeq.set(key, Math.max(latestSummaryCommitSeq.get(key) ?? 0, seq));
        if (res.summary.revision !== undefined) {
          latestSummaryRevision.set(
            key,
            Math.max(latestSummaryRevision.get(key) ?? -1, res.summary.revision),
          );
        }
        return res;
      } catch (err) {
        if (
          !signal.aborted &&
          getSessionGeneration() === sessionGen &&
          err instanceof ApiError &&
          err.isNotFound
        ) {
          latestApprovalNotFoundSeq.set(key, ++approvalNotFoundSeq);
        }
        throw err;
      }
    },
    refetchOnMount: (query) => query.state.status === "error" || query.isStale(),
    enabled,
  });
};

/** Lightweight `limit=1` existence probe for showing/hiding the Files tab without full pagination. */
export const useFilesExistence = (id: string, enabled = true) =>
  useQuery({
    queryKey: itemKeys.filesProbe(id),
    queryFn: () => api.listFiles(id, null, 1),
    staleTime: 0,
    enabled,
  });

/** Stored files saved by an HTML page (editors and owners; not audited when allowed). */
export const useFiles = (id: string, enabled = true) => {
  const queryClient = useQueryClient();
  return useInfiniteQuery({
    queryKey: itemKeys.files(id),
    queryFn: async ({ pageParam }) => {
      const res = await api.listFiles(id, pageParam);
      if (pageParam === null) {
        queryClient.setQueryData(itemKeys.filesProbe(id), {
          files: res.files.slice(0, 1),
          next_cursor: res.next_cursor,
        });
      }
      return res;
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
    staleTime: 0,
    enabled,
  });
};

/**
 * After a change to an item: refresh its versions, activity, sharing and the library, and the
 * item itself unless `item: false`. Every GET of the item is audited by the hub as `item.get`,
 * so a change that cannot alter what the page shows (a sharing change) skips it.
 */
export function invalidateItem(queryClient: QueryClient, id: string, opts: { item?: boolean } = {}) {
  return Promise.all([
    ...(opts.item === false ? [] : [queryClient.invalidateQueries({ queryKey: itemKeys.item(id) })]),
    queryClient.invalidateQueries({ queryKey: itemKeys.versions(id) }),
    queryClient.invalidateQueries({ queryKey: itemKeys.files(id) }),
    queryClient.invalidateQueries({ queryKey: itemKeys.filesProbe(id) }),
    queryClient.invalidateQueries({ queryKey: itemKeys.audit(id) }),
    queryClient.invalidateQueries({ queryKey: itemKeys.sharing(id) }),
    queryClient.invalidateQueries({ queryKey: itemKeys.approvals(id) }),
    queryClient.invalidateQueries({ queryKey: itemKeys.approvalSummary(id) }),
    queryClient.invalidateQueries({ queryKey: ["items"] }),
    queryClient.invalidateQueries({ queryKey: ["dashboard"] }),
  ]);
}

const RANK: Record<Role, number> = { viewer: 1, commenter: 2, editor: 3, owner: 4 };

export const canEdit = (item: Pick<Item, "role">) => RANK[item.role] >= RANK.editor;
export const isOwner = (item: Pick<Item, "role">) => item.role === "owner";
