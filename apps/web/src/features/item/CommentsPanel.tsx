import type { CommentAnchor, HtmlCommentAnchor } from "@artifact-hub/sandbox/client";
import { type InfiniteData, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { ApiError, errorMessage } from "../../api/client";
import type { Comment, CommentList, Item, Thread, Version } from "../../api/types";
import { api } from "../../app/api";
import { itemPath, linkClick } from "../../app/router";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { EmptyState, ErrorState, Loading } from "../../components/states";
import { Time } from "../../components/Time";
import { ActionButton, InlineAlert, Tag, TextInput } from "../../components/ui";
import {
  activityAfterWrite,
  applyCounts,
  applyThread,
  commentAuthor,
  deleteConfirmText,
  flattenThreads,
  keepDeletions,
  keptOffPage,
  NOTHING_DELETED,
  newestCommentNumber,
  noteDeletions,
  probeDelayMs,
  resolverWords,
  type SeenDeletions,
  sameActivity,
  showsDelete,
  splitThreads,
  THREAD_CHANGED_NOTICE,
  versionRelation,
  withDeletions,
} from "../../lib/comments";
import { ROLE_LABEL } from "../../lib/format";
import { type PassageStatus, passagePlacement } from "../../lib/passages";
import { toastSuccess } from "../../lib/toasts";
import styles from "./CommentsPanel.module.css";
import { invalidateItem, itemKeys } from "./queries";

type CommentPages = InfiniteData<CommentList, string | null>;

/**
 * The item's threads. Every list is audited by the hub (`comment.list`), so the list is loaded
 * when the tab is first opened on this page (`enabled`), never polled or refetched on focus,
 * kept in step with this page's own writes from their responses, and listed again only when the
 * activity poll (`useCommentActivity`) sees a change or the person presses Refresh. Held by the
 * item page (not the tab), so switching tabs does not list again; dropped when the page is left
 * (`gcTime: 0`). Every result is shown with the deletions this page has seen (`select`,
 * withDeletions): the query library writes a list's answer over the cache as it was read, and
 * Load more writes back the pages it captured when it started, so a delete applied meanwhile
 * would otherwise be undone on screen.
 */
export function useComments(itemId: string, enabled: boolean, threadId?: string) {
  const queryClient = useQueryClient();
  // Held here, with the list, so threads started on this page live as long as the list does.
  useLocalThreads(itemId);
  const seen = useSeenDeletions(itemId);
  const select = useCallback(
    (data: CommentPages): CommentPages => {
      const pages = withDeletions(data.pages, seen);
      return pages === data.pages ? data : { ...data, pages };
    },
    [seen],
  );
  return useInfiniteQuery({
    queryKey: itemKeys.comments(itemId, threadId),
    queryFn: async ({ pageParam, signal }) => {
      const localKey = itemKeys.commentsLocal(itemId);
      const local = queryClient.getQueryData<Thread[]>(localKey) ?? [];
      const page = await api.listComments(itemId, pageParam, threadId);
      if (!threadId && !signal.aborted && !pageParam && page.activity?.revision !== undefined) {
        const previous = queryClient.getQueryData<CommentPages>(itemKeys.comments(itemId))?.pages[0]
          ?.activity;
        if (previous?.revision !== page.activity.revision) {
          const offPage = local.filter((thread) => !page.threads.some((listed) => listed.id === thread.id));
          const removed = new Set<string>();
          await Promise.all(
            offPage.map(async (thread) => {
              if (!page.next_cursor) removed.add(thread.id);
              else {
                try {
                  const result = await api.listComments(itemId, null, thread.id);
                  if (result.threads.length === 0) removed.add(thread.id);
                } catch {
                  // Keep the placeholder until a list confirms the deletion.
                }
              }
            }),
          );
          if (!signal.aborted && removed.size) {
            queryClient.setQueryData<Thread[]>(localKey, (old) =>
              old?.filter((thread) => !removed.has(thread.id)),
            );
          }
        }
      }
      if (!signal.aborted) noteSeenDeletions(queryClient, itemId, page.threads, page.activity?.revision);
      return page;
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
    select,
    enabled,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

export type CommentsQuery = ReturnType<typeof useComments>;

/** The deletions this page has seen (see SeenDeletions). Never fetched; dropped with the page. */
function useSeenDeletions(itemId: string): SeenDeletions {
  const q = useQuery({
    queryKey: itemKeys.commentsDeleted(itemId),
    queryFn: () => NOTHING_DELETED,
    enabled: false,
    initialData: NOTHING_DELETED,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
  });
  return q.data;
}

function noteSeenDeletions(
  queryClient: ReturnType<typeof useQueryClient>,
  itemId: string,
  threads: readonly Thread[],
  revision?: number,
) {
  queryClient.setQueryData<SeenDeletions>(itemKeys.commentsDeleted(itemId), (seen = NOTHING_DELETED) =>
    noteDeletions(seen, threads, revision),
  );
}

/**
 * Threads started on this page, kept beside the list until a loaded page holds them (see
 * keptOffPage). Never fetched: written by this page's own writes only, dropped with the page.
 */
function useLocalThreads(itemId: string): Thread[] {
  const q = useQuery({
    queryKey: itemKeys.commentsLocal(itemId),
    queryFn: () => [] as Thread[],
    enabled: false,
    initialData: [] as Thread[],
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
  });
  return q.data;
}

/** The hub's answer for an item that is gone or that the caller may not read (the same). */
/** A thread started on the page (an element point or a passage selected there), not in the drawer. */
const startedOnPage = (thread: Thread) => thread.anchor?.kind === "html";
const isRefusal = (err: unknown) => err instanceof ApiError && (err.status === 404 || err.status === 403);

/** A function, so the type checker does not carry a narrowing across an `await`. */
const pageHidden = () => document.visibilityState === "hidden";

/**
 * While the Comments tab is shown (this hook lives in its panel) and the page is visible, asks
 * every 15 s for the item's activity marker: numbers only, not audited. When it
 * differs from the marker of the last list (or of this page's own last write), lists again
 * (audited: one `comment.list` per loaded page, as every refetch of the list does). Nothing is
 * asked, and nothing listed, while the page is hidden; on being shown again it asks at once. A
 * probe answered 404 or 403 is not taken at its word, since a hub without the probe route
 * answers the same: the tab lists again (the list route is on every release; again every loaded
 * page, one audited row each), stops for good only when the list is refused too, and otherwise
 * goes on, more slowly after each refused probe in a row (probeDelayMs). Other failures, of the
 * probe or of the list it led to (across two releases a later page's cursor can be refused,
 * C153), are tried again the next round, with the comments already loaded still shown. The
 * tab's counts follow the marker of the list on screen, the first list included.
 */
function useCommentActivity(itemId: string, query: CommentsQuery) {
  const queryClient = useQueryClient();
  const latest = useRef(query);
  latest.current = query;
  const ready = query.data !== undefined;
  const marker = query.data?.pages[0]?.activity;
  const threads = marker?.threads;
  const openThreads = marker?.open_threads;
  useEffect(() => {
    if (threads === undefined || openThreads === undefined) return;
    queryClient.setQueryData<{ item: Item }>(itemKeys.item(itemId), (old) =>
      old?.item.comments &&
      (old.item.comments.threads !== threads || old.item.comments.open_threads !== openThreads)
        ? { item: { ...old.item, comments: { threads, open_threads: openThreads } } }
        : old,
    );
  }, [threads, openThreads, queryClient, itemId]);
  useEffect(() => {
    if (!ready) return;
    let stopped = false;
    let inFlight = false;
    let refusedInARow = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(timer);
      if (!stopped && !pageHidden()) timer = setTimeout(probe, probeDelayMs(refusedInARow));
    };
    const probe = async () => {
      if (stopped || inFlight || pageHidden()) return;
      inFlight = true;
      // A list or own write that lands while the probe is out is at least as new: skip the compare.
      const listedAt = latest.current.dataUpdatedAt;
      try {
        const now = await api.commentActivity(itemId);
        refusedInARow = 0;
        const q = latest.current;
        if (stopped || q.isFetching || q.dataUpdatedAt !== listedAt) return;
        if (sameActivity(q.data?.pages[0]?.activity, now)) return;
        // Hidden while the probe was out: list when shown again (the probe is asked again then).
        if (pageHidden()) return;
        await q.refetch();
        // The owner's Activity now has the list's row; mark it stale without fetching it.
        void queryClient.invalidateQueries({ queryKey: itemKeys.audit(itemId), refetchType: "none" });
      } catch (err) {
        if (
          err instanceof ApiError &&
          (err.status === 404 || err.status === 403) &&
          !stopped &&
          !pageHidden()
        ) {
          // The list decides: refused too, the item is gone or no longer the caller's to read.
          // A list already under way (Load more, Refresh) is joined, not cancelled.
          const r = await latest.current.refetch({ cancelRefetch: false });
          const refused = r.error instanceof ApiError && (r.error.status === 404 || r.error.status === 403);
          if (refused) stopped = true;
          else refusedInARow++;
        }
      } finally {
        inFlight = false;
        schedule();
      }
    };
    const onVisibility = () => {
      if (pageHidden()) clearTimeout(timer);
      else void probe();
    };
    document.addEventListener("visibilitychange", onVisibility);
    schedule();
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [ready, itemId, queryClient]);
}

/**
 * Puts a write's returned thread into the list and the item's counts, without asking the hub
 * again. `started`: the answer of this page's own new thread (NewThread), the one write that
 * registers a thread as started here (decision C136's placeholder).
 */
function useApplyThread(itemId: string) {
  const queryClient = useQueryClient();
  return (
    thread: Thread,
    { started = false, removedAnchor = false }: { started?: boolean; removedAnchor?: boolean } = {},
  ) => {
    // The list stands refused (404 or 403): the item is gone or no longer the caller's to read,
    // and the poll has stopped on it. A write's answer from before that changes nothing: written
    // into the list it would put the query back to success, hide the refusal and show the reply.
    const listState = queryClient.getQueryState(itemKeys.comments(itemId));
    if (listState?.status === "error" && isRefusal(listState.error)) return;
    const seen = queryClient.getQueryData<SeenDeletions>(itemKeys.commentsDeleted(itemId));
    if (thread.revision !== undefined && thread.revision < (seen?.revision ?? 0)) {
      void queryClient.invalidateQueries({ queryKey: itemKeys.comments(itemId) });
      if (thread.anchor) {
        void queryClient.invalidateQueries({ queryKey: itemKeys.comments(itemId, thread.id) });
      }
      return;
    }
    noteSeenDeletions(queryClient, itemId, [thread], thread.revision);
    let delta: ReturnType<typeof applyThread>["delta"] | null =
      started && startedOnPage(thread) ? { threads: 1, open_threads: thread.resolved ? 0 : 1 } : null;
    const scopedKey = itemKeys.comments(itemId, thread.id);
    const scopedState = queryClient.getQueryState(scopedKey);
    const scoped =
      scopedState?.status === "error" && isRefusal(scopedState.error)
        ? undefined
        : queryClient.getQueryData<CommentPages>(scopedKey);
    const scopedBefore = scoped ? flattenThreads(scoped.pages).find((t) => t.id === thread.id) : undefined;
    if (scoped) {
      queryClient.setQueryData(scopedKey, updateCommentPages(scoped, thread, scopedBefore).data);
    }
    // Deleting the starter can strip the anchor. A resolution affects every newer version.
    if (thread.anchor || removedAnchor) {
      void queryClient.invalidateQueries({ queryKey: itemKeys.commentAnchors(itemId) });
    }
    const localKey = itemKeys.commentsLocal(itemId);
    const local = queryClient.getQueryData<Thread[]>(localKey) ?? [];
    const pagesNow = queryClient.getQueryData<CommentPages>(itemKeys.comments(itemId));
    const onPage = pagesNow ? flattenThreads(pagesNow.pages).some((t) => t.id === thread.id) : false;
    const startedHere = local.find((t) => t.id === thread.id);
    // A thread this page started, which no loaded page holds any more: update it where it is.
    const offPage = startedHere ?? (!started ? scopedBefore : undefined);
    if (offPage && !onPage) {
      const kept = keepDeletions([offPage], thread);
      if (startedHere) {
        queryClient.setQueryData<Thread[]>(localKey, (l = []) =>
          l.map((t) => (t.id === thread.id ? kept : t)),
        );
      }
      const d = {
        threads: 0,
        open_threads: (kept.resolved === null ? 1 : 0) - (offPage.resolved === null ? 1 : 0),
      };
      if (d.open_threads !== 0) {
        queryClient.setQueryData<{ item: Item }>(itemKeys.item(itemId), (old) =>
          old?.item.comments ? { item: { ...old.item, comments: applyCounts(old.item.comments, d) } } : old,
        );
      }
      // The marker cannot be moved from a thread outside the loaded pages: the next poll lists.
      queryClient.setQueryData<CommentPages>(itemKeys.comments(itemId), (old) => {
        const [first, ...rest] = old?.pages ?? [];
        return old && first ? { ...old, pages: [{ ...first, activity: undefined }, ...rest] } : old;
      });
      void queryClient.invalidateQueries({ queryKey: itemKeys.audit(itemId), refetchType: "none" });
      void queryClient.invalidateQueries({ queryKey: ["dashboard"], refetchType: "none" });
      void queryClient.invalidateQueries({ queryKey: ["items"], refetchType: "none" });
      return;
    }
    // A thread this page started is also kept beside the list, so a later list cannot drop it
    // without a word. Decided by the start's own answer, not by whether a page holds the thread:
    // a list can show it before that answer arrives, and a reply's or a resolve's answer can
    // arrive after a list moved a thread someone else started off the loaded pages.
    if (started && !startedHere) queryClient.setQueryData<Thread[]>(localKey, (l = []) => [...l, thread]);
    else if (startedHere) {
      queryClient.setQueryData<Thread[]>(localKey, (l = []) =>
        l.map((t) => (t.id === thread.id ? thread : t)),
      );
    }
    queryClient.setQueryData<CommentPages>(itemKeys.comments(itemId), (old) => {
      if (!old) return old;
      // The thread as this page shows it: its parts on every loaded page put together.
      const before = flattenThreads(old.pages).find((t) => t.id === thread.id);
      const r = updateCommentPages(old, thread, before);
      delta = r.delta;
      return r.data;
    });
    const d = delta as ReturnType<typeof applyThread>["delta"] | null;
    if (d && (d.threads !== 0 || d.open_threads !== 0)) {
      queryClient.setQueryData<{ item: Item }>(itemKeys.item(itemId), (old) =>
        old?.item.comments ? { item: { ...old.item, comments: applyCounts(old.item.comments, d) } } : old,
      );
    }
    // The owner's Activity is now behind; mark it stale without fetching it (it is fetched when shown).
    void queryClient.invalidateQueries({ queryKey: itemKeys.audit(itemId), refetchType: "none" });
    void queryClient.invalidateQueries({ queryKey: ["dashboard"], refetchType: "none" });
    void queryClient.invalidateQueries({ queryKey: ["items"], refetchType: "none" });
  };
}

function updateCommentPages(old: CommentPages, thread: Thread, before: Thread | undefined) {
  const { pages, delta } = applyThread(old.pages, thread);
  const [first, ...rest] = pages;
  return {
    delta,
    data: {
      ...old,
      pages: first
        ? [{ ...first, activity: activityAfterWrite(first.activity, before, thread) }, ...rest]
        : pages,
    },
  };
}

function useRemoveThread(itemId: string) {
  const queryClient = useQueryClient();
  return (thread: Thread, revision: number) => {
    const key = itemKeys.comments(itemId);
    const listState = queryClient.getQueryState(key);
    if (listState?.status === "error" && isRefusal(listState.error)) return;
    noteSeenDeletions(queryClient, itemId, [], revision);
    const cached = queryClient.getQueryData<CommentPages>(key);
    const before = cached && flattenThreads(cached.pages).find((t) => t.id === thread.id);
    if (thread.anchor) {
      queryClient.setQueryData<CommentPages>(
        itemKeys.comments(itemId, thread.id),
        (old) =>
          old && { ...old, pages: old.pages.map((page) => ({ ...page, threads: [], activity: undefined })) },
      );
      void queryClient.invalidateQueries({ queryKey: itemKeys.commentAnchors(itemId) });
    }
    queryClient.setQueryData<CommentPages>(
      key,
      (old) =>
        old && {
          ...old,
          pages: old.pages.map((page, i) => ({
            ...page,
            threads: page.threads.filter((t) => t.id !== thread.id),
            ...(i === 0 ? { activity: undefined } : {}),
          })),
        },
    );
    queryClient.setQueryData<Thread[]>(itemKeys.commentsLocal(itemId), (old) =>
      old?.filter((t) => t.id !== thread.id),
    );
    const removed = before ?? (thread.anchor ? thread : undefined);
    if (removed) {
      queryClient.setQueryData<{ item: Item }>(itemKeys.item(itemId), (old) =>
        old?.item.comments
          ? {
              item: {
                ...old.item,
                comments: applyCounts(old.item.comments, {
                  threads: -1,
                  open_threads: removed.resolved ? 0 : -1,
                }),
              },
            }
          : old,
      );
    }
    void queryClient.invalidateQueries({ queryKey: itemKeys.audit(itemId), refetchType: "none" });
    void queryClient.invalidateQueries({ queryKey: ["dashboard"], refetchType: "none" });
    void queryClient.invalidateQueries({ queryKey: ["items"], refetchType: "none" });
  };
}

/** How the panel and the page beside it stay in step while both are shown. */
export interface PageLink {
  /** The thread selected on the page or in the panel; its card is marked and scrolled to. */
  focusedThreadId: string | null;
  /** Open threads whose passage the page could not find. */
  missing: ReadonlySet<string>;
  passages: ReadonlyMap<string, PassageStatus>;
  /** A new comment started on the page (selected text or a dropped pin), written here. */
  draft: CommentAnchor | null;
  onFocus(threadId: string | null, reveal?: boolean): void;
  onDraftDone(): void;
}

export function CommentsPanel({
  item,
  versions,
  versionsError,
  onRetryVersions,
  shown,
  query,
  onShowOnPage,
  page,
}: {
  item: Item;
  versions: Version[];
  versionsError?: unknown;
  onRetryVersions?: () => void;
  shown: Version | undefined;
  query: CommentsQuery;
  onShowOnPage?: (thread: Thread) => void;
  page?: PageLink;
}) {
  const queryClient = useQueryClient();
  const [refreshing, setRefreshing] = useState(false);
  const [showResolved, setShowResolved] = useState(false);
  const drafts = useRef(new Map<string, string>());
  useCommentActivity(item.id, query);
  const local = useLocalThreads(item.id);

  const refresh = async () => {
    setRefreshing(true);
    try {
      // The item (counts, current version), its versions, and the threads.
      await Promise.all([invalidateItem(queryClient, item.id), query.refetch()]);
    } finally {
      setRefreshing(false);
    }
  };

  const toolbar = (
    <div className={styles.toolbar}>
      <span className={styles.liveStatus} data-testid="comments-live-status">
        <span className={styles.liveDot} aria-hidden="true" />
        <span>Live updates</span>
      </span>
      <button
        type="button"
        className={styles.refreshBtn}
        disabled={refreshing || query.isPending}
        onClick={() => void refresh()}
        data-testid="comments-refresh"
      >
        <svg
          className={`${styles.btnIcon} ${refreshing ? styles.spin : ""}`}
          viewBox="0 0 16 16"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M13.5 8a5.5 5.5 0 1 1-1.35-3.6M13.5 2.75V6h-3.25"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <span>{refreshing ? "Refreshing…" : "Refresh"}</span>
      </button>
    </div>
  );

  if (query.isPending) return <Loading label="Loading comments…" />;
  if (query.isError && !query.data) {
    return (
      <ErrorState
        title="Could not load the comments"
        message={errorMessage(query.error)}
        onRetry={() => void query.refetch()}
      />
    );
  }

  const listError = query.isError ? (
    <div data-testid="comments-list-error">
      <InlineAlert
        arrangement="multi"
        variant="error"
        title="Could not list the comments again"
        description={`${errorMessage(query.error)} These are the comments as last listed; press Refresh to try again.`}
      />
    </div>
  ) : null;
  const historyError = versionsError ? (
    <div data-testid="comments-versions-error">
      <InlineAlert
        arrangement="multi"
        variant="warning"
        title="Version history unavailable"
        description="Links to earlier versions are hidden until history loads."
        {...(onRetryVersions ? { actionLabel: "Try again", onAction: onRetryVersions } : {})}
      />
    </div>
  ) : null;
  const first = query.data.pages[0];
  const canComment = first?.can_comment === true;
  const threads = flattenThreads(query.data.pages);
  const kept = keptOffPage(threads, local);
  const { open, resolved } = splitThreads(threads);
  // The last page ended inside a thread (the hub cuts a thread too large for a page).
  const lastPage = query.data.pages[query.data.pages.length - 1];
  const cutAtEnd = (lastPage?.threads[lastPage.threads.length - 1]?.more_comments ?? 0) > 0;
  const shownNumber = shown?.number ?? item.current_version_number;
  // A Resolve refused with thread_changed lists again, once: the person pressed it.
  const reload = async () => {
    const r = await query.refetch();
    return r.isError ? r.error : null;
  };
  const ctx: ThreadContext = {
    item,
    versions,
    shownNumber,
    canComment,
    reload,
    loadMore: query.fetchNextPage,
    drafts: drafts.current,
    onShowOnPage,
    page,
  };

  return (
    <div className={styles.panel} data-testid="comments-panel">
      {toolbar}
      {listError}
      {historyError}
      {canComment && page?.draft ? (
        <NewThread
          key={JSON.stringify(page.draft)}
          item={item}
          shown={shown}
          anchor={page.draft}
          variant="panel"
          onCancel={page.onDraftDone}
          onCreated={(thread) => {
            page.onDraftDone();
            page.onFocus(thread.id);
          }}
        />
      ) : canComment ? (
        <NewThread item={item} shown={shown} />
      ) : (
        <p className={styles.readOnly} data-testid="comments-read-only">
          You can read these comments but not add to them: your role on this item is{" "}
          {ROLE_LABEL[first?.role ?? item.role].toLowerCase()}.
        </p>
      )}

      {threads.length === 0 ? (
        <EmptyState title="No comments yet">
          {canComment ? (
            <p>Start a thread about version {shownNumber} above.</p>
          ) : (
            <p>Nobody has commented on this item.</p>
          )}
        </EmptyState>
      ) : null}

      {open.length > 0 ? (
        <section aria-label="Open threads" className={styles.group}>
          {open.map((t) => (
            <ThreadCard key={t.id} thread={t} ctx={ctx} />
          ))}
        </section>
      ) : threads.length > 0 ? (
        <p className={styles.muted}>No open threads.</p>
      ) : null}

      {kept.length > 0 ? (
        <section aria-label="Your threads further down" className={styles.group}>
          {kept.map((t) => (
            <p key={t.id} className={styles.muted} data-testid="thread-kept" data-thread-id={t.id}>
              A thread you started here is further down the list: Load more threads below to see it.
            </p>
          ))}
        </section>
      ) : null}

      {resolved.length > 0 ? (
        <section aria-label="Resolved threads" className={styles.group}>
          <div className={styles.resolvedHead}>
            <h3 className={styles.groupTitle}>Resolved ({resolved.length})</h3>
            <ActionButton
              label={showResolved ? "Hide resolved threads" : "Show resolved threads"}
              variant="ghost"
              size="sm"
              onPress={() => setShowResolved((v) => !v)}
              aria-expanded={showResolved}
            />
          </div>
          {showResolved ? resolved.map((t) => <ThreadCard key={t.id} thread={t} ctx={ctx} />) : null}
        </section>
      ) : null}

      {query.hasNextPage ? (
        <div>
          <ActionButton
            label={
              query.isFetchingNextPage ? "Loading…" : cutAtEnd ? "Load more comments" : "Load more threads"
            }
            variant="secondary"
            isDisabled={query.isFetchingNextPage}
            onPress={() => void query.fetchNextPage()}
          />
        </div>
      ) : null}
    </div>
  );
}

export function PageCommentThread({
  item,
  version,
  threadId,
  passage,
  location,
  canComment,
  drafts,
  hideQuote,
}: {
  item: Item;
  version: Version;
  threadId: string;
  passage?: PassageStatus;
  location?: HtmlCommentAnchor;
  canComment: boolean;
  drafts: Map<string, string>;
  /** The passage is highlighted beside the popover, so the quote would only repeat it. */
  hideQuote?: boolean;
}) {
  const query = useComments(item.id, true, threadId);
  useCommentActivity(item.id, query);
  const reload = async () => {
    const result = await query.refetch();
    return result.isError ? result.error : null;
  };
  if (query.isPending) return <Loading label="Loading thread…" />;
  if (!query.data || isRefusal(query.error)) {
    return (
      <ErrorState
        title="Could not load the thread"
        message={errorMessage(query.error)}
        onRetry={() => void reload()}
      />
    );
  }
  const thread = flattenThreads(query.data.pages).find((t) => t.id === threadId);
  if (!thread) return <p className={styles.muted}>This thread is unavailable.</p>;
  const ctx: ThreadContext = {
    item,
    versions: [version],
    shownNumber: version.number,
    canComment: canComment && query.data.pages[0]?.can_comment === true,
    reload,
    loadMore: query.fetchNextPage,
    drafts,
    compact: true,
    passage,
    location,
    hideQuote,
  };
  return (
    <>
      {query.isError ? (
        <InlineAlert
          arrangement="multi"
          variant="error"
          title="Could not refresh the thread"
          description={errorMessage(query.error)}
        />
      ) : null}
      <ThreadCard thread={thread} ctx={ctx} />
      {query.hasNextPage ? (
        <ActionButton
          label={query.isFetchingNextPage ? "Loading…" : "Load more comments"}
          size="sm"
          variant="secondary"
          isDisabled={query.isFetching}
          onPress={() => void query.fetchNextPage()}
        />
      ) : null}
    </>
  );
}

interface ThreadContext {
  item: Item;
  versions: Version[];
  shownNumber: number;
  canComment: boolean;
  /** Lists the comments again (an audited read); the error, if it failed. */
  reload: () => Promise<unknown>;
  onShowOnPage?: (thread: Thread) => void;
  /** The page beside the panel, when it shows this item's comments (HTML). */
  page?: PageLink;
  compact?: boolean;
  passage?: PassageStatus;
  location?: HtmlCommentAnchor;
  /** The quoted passage is highlighted right beside the thread: do not repeat it. */
  hideQuote?: boolean;
  loadMore: () => Promise<unknown>;
  /**
   * Unsent replies by thread id, held by the panel: a list that arrives by itself can move a
   * card between the open and resolved groups, which remounts it.
   */
  drafts: Map<string, string>;
}

function QuoteIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M6.5 6.5H4.25A1.25 1.25 0 0 0 3 7.75v2.5A1.25 1.25 0 0 0 4.25 11.5h1A1.25 1.25 0 0 0 6.5 10.25V6.5Zm0 0C6.5 4.8 5.5 3.75 4 3.5M13 6.5h-2.25A1.25 1.25 0 0 0 9.5 7.75v2.5a1.25 1.25 0 0 0 1.25 1.25h1A1.25 1.25 0 0 0 13 10.25V6.5Zm0 0c0-1.7-1-2.75-2.5-3"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CheckIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.25 8.5 6.5 11.75 12.75 4.75"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ReopenIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.5 8a4.5 4.5 0 1 0 1.25-3.12M3.5 2.75V5.75h3"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function OpenVersionIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M5.5 10.5 11 5M6.75 5H11v4.25"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function LocateIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="3" stroke="currentColor" strokeWidth="1.4" />
      <path
        d="M8 2.25v2M8 11.75v2M2.25 8h2M11.75 8h2"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

function EditPencilIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M11.35 2.65a1.414 1.414 0 0 1 2 2L5.7 12.3l-2.95.95.95-2.95 7.65-7.65Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function TrashIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M3.25 4.5h9.5M6 4.5V3.25A.75.75 0 0 1 6.75 2.5h2.5a.75.75 0 0 1 .75.75V4.5m1.25 0-.55 7.8a1.25 1.25 0 0 1-1.25 1.2H6.55a1.25 1.25 0 0 1-1.25-1.2L4.75 4.5"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** The composer for a new thread, on the version being shown, with optional quoted passage. */
export function NewThread({
  item,
  shown,
  anchor,
  initialQuote,
  onCreated,
  onDirtyChange,
  onCancel,
  variant = anchor ? "page" : "panel",
}: {
  item: Item;
  shown: Version | undefined;
  anchor?: CommentAnchor;
  initialQuote?: string;
  onCreated?: (thread: Thread) => void;
  /** Whether the person has typed a comment that is not sent yet. */
  onDirtyChange?: (dirty: boolean) => void;
  /** Offers a Cancel button that drops this new comment. */
  onCancel?: () => void;
  /** Laid out for a popover on the page, or for the Comments panel. */
  variant?: "page" | "panel";
}) {
  const apply = useApplyThread(item.id);
  const [body, setBody] = useState("");
  const [quote, setQuote] = useState(initialQuote ?? "");
  const [quoteOpen, setQuoteOpen] = useState(Boolean(initialQuote));
  const [lastSelection, setLastSelection] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const number = shown?.number ?? item.current_version_number;
  // A passage selected on the page: the highlight shows it, the anchor carries it.
  const passage = anchor?.text?.exact;
  const dirty = body.trim().length > 0;
  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);

  // Track active non-empty text selections made in the host document outside the composer so the
  // single quote action prefills only live selections (never reads cross-origin iframes: C50).
  useEffect(() => {
    if (anchor) {
      formRef.current?.querySelector("textarea")?.focus({ preventScroll: true });
      return;
    }
    const onSelectionChange = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        setLastSelection("");
        return;
      }
      if (formRef.current && sel.anchorNode && formRef.current.contains(sel.anchorNode)) {
        setLastSelection("");
        return;
      }
      const text = sel.toString().replace(/\s+/g, " ").trim();
      setLastSelection(text.length > 0 ? text.slice(0, 1000) : "");
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, [anchor]);

  const submit = async () => {
    if (!body.trim() || pending) return;
    setPending(true);
    setError(null);
    const trimmedQuote = quote.trim();
    try {
      const r = await api.startThread(item.id, {
        body,
        ...(trimmedQuote && !passage ? { quote: trimmedQuote } : {}),
        ...(shown ? { version_id: shown.id } : {}),
        ...(anchor ? { anchor } : {}),
      });
      apply(r.thread, { started: true });
      setBody("");
      setQuote("");
      setQuoteOpen(false);
      setLastSelection("");
      toastSuccess(`Started a thread on version ${r.thread.version_number}`);
      onCreated?.(r.thread);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  const toggleQuote = () => {
    if (quoteOpen) {
      setQuote("");
      setQuoteOpen(false);
      return;
    }
    if (lastSelection) {
      setQuote(lastSelection);
      setLastSelection("");
    }
    setQuoteOpen(true);
  };

  const onFormKeyDown = (event: ReactKeyboardEvent<HTMLFormElement>) => {
    if (event.nativeEvent.isComposing) return;
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void submit();
    }
  };

  return (
    <form
      ref={formRef}
      className={variant === "page" ? styles.pageComposer : styles.composer}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      onKeyDown={onFormKeyDown}
      data-testid="new-thread"
    >
      {passage ? (
        <p className={styles.composerPassage} data-testid="new-thread-passage" title={passage}>
          {passage}
        </p>
      ) : null}
      {quoteOpen && !passage ? (
        <div className={styles.quoteBox} data-testid="new-thread-quote-box">
          <TextInput
            isMultiLine
            rows={2}
            label="Quoted passage (optional)"
            placeholder="Paste or edit the passage you are commenting on…"
            value={quote}
            onChange={setQuote}
            isDisabled={pending}
          />
        </div>
      ) : null}
      <TextInput
        isMultiLine
        rows={3}
        label={anchor ? "Comment" : `New comment on version ${number}`}
        value={body}
        onChange={setBody}
        isDisabled={pending}
      />
      {error ? (
        <InlineAlert
          arrangement="multi"
          variant="error"
          title="Could not add the comment"
          description={error}
        />
      ) : null}
      <div className={styles.composerActions}>
        {!passage ? (
          <div className={styles.composerActionsStart}>
            <button
              type="button"
              className={`${styles.composerSecondaryBtn} ${quoteOpen ? styles.composerSecondaryActive : ""}`}
              disabled={pending}
              data-testid="new-thread-quote-toggle"
              onMouseDown={(event) => {
                // Keep a live host-document selection intact until onClick reads it.
                if (!quoteOpen && lastSelection) event.preventDefault();
              }}
              onClick={toggleQuote}
            >
              <QuoteIcon className={styles.btnIcon} />
              <span>{quoteOpen ? "Remove quote" : lastSelection ? "Quote selection" : "Quote passage"}</span>
            </button>
          </div>
        ) : null}
        <div className={styles.composerActionsEnd}>
          {onCancel ? (
            <button
              type="button"
              className={styles.composerSecondaryBtn}
              disabled={pending}
              onClick={onCancel}
            >
              Cancel
            </button>
          ) : null}
          <button type="submit" className={styles.submitBtn} disabled={!body.trim() || pending}>
            {pending ? "Commenting…" : "Comment"}
          </button>
        </div>
      </div>
    </form>
  );
}

function ThreadCard({ thread, ctx }: { thread: Thread; ctx: ThreadContext }) {
  const { item, versions, shownNumber, canComment, reload, loadMore, drafts, onShowOnPage, page } = ctx;
  const focused = page?.focusedThreadId === thread.id;
  const missing = page?.missing.has(thread.id) === true;
  const cardRef = useRef<HTMLElement>(null);
  // Picked on the page: bring the card into view in the panel. Only the panel's own scroller
  // moves (scrollIntoView would also scroll the app page around it).
  useEffect(() => {
    const card = cardRef.current;
    if (!focused || !card) return;
    let scroller = card.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) {
      scroller = scroller.parentElement;
    }
    if (!scroller) return;
    const c = card.getBoundingClientRect();
    const s = scroller.getBoundingClientRect();
    const by = c.top < s.top ? c.top - s.top - 12 : c.bottom > s.bottom ? c.bottom - s.bottom + 12 : 0;
    if (by !== 0) scroller.scrollBy({ top: by, behavior: "smooth" });
  }, [focused]);
  const apply = useApplyThread(item.id);
  const removeThread = useRemoveThread(item.id);
  const queryClient = useQueryClient();
  const commentsKey = itemKeys.comments(item.id, ctx.compact ? thread.id : undefined);
  const [reply, setReplyState] = useState(() => drafts.get(thread.id) ?? "");
  const setReply = (value: string) => {
    if (value) drafts.set(thread.id, value);
    else drafts.delete(thread.id);
    setReplyState(value);
  };
  const [pending, setPending] = useState<"reply" | "resolve" | "edit" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState(false);
  const [editing, setEditing] = useState<{ id: string; body: string } | null>(null);
  const [deleting, setDeleting] = useState<Comment | "thread" | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const replyInputId = useId();
  const replyHintId = useId();
  const editInputId = useId();
  const editInputRef = useRef<HTMLTextAreaElement>(null);
  const editButtonsRef = useRef(new Map<string, HTMLButtonElement>());
  const restoreEditFocusRef = useRef<string | null>(null);
  const editingId = editing?.id ?? null;
  useEffect(() => {
    if (editingId) {
      editInputRef.current?.focus({ preventScroll: true });
      return;
    }
    const targetId = restoreEditFocusRef.current;
    if (targetId) {
      restoreEditFocusRef.current = null;
      editButtonsRef.current.get(targetId)?.focus({ preventScroll: true });
    }
  }, [editingId]);
  const relation = versionRelation(thread.version_number, shownNumber);
  const passage = ctx.passage ?? page?.passages.get(thread.id);
  const carried = relation === "older" && !thread.resolved && thread.quote !== null && passage === "matched";
  const onPage = relation === "same" || carried;
  const versionExists = versions.some((v) => v.id === thread.version_id);
  const versionHref = itemPath(
    item.id,
    thread.version_id === item.current_version_id ? null : thread.version_id,
  );

  // A refresh or pagination request started before the mutation can still carry the old text.
  const applyMutation = async (answer: Thread | null, revision: number) => {
    const state = queryClient.getQueryState(commentsKey);
    const fetching = state?.fetchStatus === "fetching";
    const fetchingMore = state?.fetchMeta?.fetchMore?.direction === "forward";
    const cancel = (key: ReturnType<typeof itemKeys.comments>) =>
      queryClient.cancelQueries({ queryKey: key, exact: true });
    await Promise.all([
      cancel(commentsKey),
      ...(thread.anchor ? [cancel(itemKeys.comments(item.id, ctx.compact ? undefined : thread.id))] : []),
    ]);
    if (answer) apply(answer, { removedAnchor: Boolean(thread.anchor && !answer.anchor) });
    else removeThread(thread, revision);
    if (fetching) void (fetchingMore ? loadMore() : reload());
  };

  const run = async (kind: "reply" | "resolve" | "edit", call: () => Promise<{ thread: Thread }>) => {
    setPending(kind);
    setError(null);
    setNotice(false);
    try {
      const r = await call();
      if (kind === "edit") await applyMutation(r.thread, r.thread.revision ?? 0);
      else apply(r.thread);
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.code === "thread_changed") {
        // Someone commented after what is on screen; the thread is still open. List again so the
        // new comment is shown, and say so. Kept pending until the list is back.
        const failed = await reload();
        if (failed) setError(errorMessage(failed));
        setNotice(true);
      } else {
        setError(errorMessage(err));
      }
      return false;
    } finally {
      setPending(null);
    }
  };

  // Resolve says which comments the person has seen: the newest number on screen in this card.
  const toggleResolved = () =>
    run("resolve", () =>
      thread.resolved
        ? api.reopenThread(item.id, thread.id)
        : api.resolveThread(item.id, thread.id, newestCommentNumber(thread)),
    );

  const sendReply = async () => {
    if (!reply.trim() || pending || deletePending) return;
    if (await run("reply", () => api.reply(item.id, thread.id, reply))) setReply("");
  };

  const saveEdit = async () => {
    if (!editing?.body.trim() || pending) return;
    if (await run("edit", () => api.editComment(item.id, thread.id, editing.id, editing.body))) {
      setEditing(null);
    }
  };

  const confirmDelete = (target: Comment | "thread") => {
    setDeleteError(null);
    setDeleting(target);
  };

  const remove = async () => {
    if (!deleting) return;
    setDeletePending(true);
    setDeleteError(null);
    try {
      const r =
        deleting === "thread"
          ? await api.deleteThread(item.id, thread.id)
          : await api.deleteComment(item.id, thread.id, deleting.id);
      if (!r.thread) drafts.delete(thread.id);
      await applyMutation(r.thread, r.revision);
      toastSuccess(deleting === "thread" ? "Deleted thread" : `Deleted comment ${deleting.number}`);
      setDeleting(null);
    } catch (err) {
      setDeleteError(errorMessage(err));
    } finally {
      setDeletePending(false);
    }
  };

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: a shortcut for pointer users; the card's "Show on page" button does the same from the keyboard.
    <article
      ref={cardRef}
      className={ctx.compact ? styles.pageThread : styles.thread}
      data-testid="thread"
      data-thread-id={thread.id}
      data-state={thread.resolved ? "resolved" : "open"}
      data-focused={focused || undefined}
      aria-label={`Thread on version ${thread.version_number}`}
      // Clicking a card (not one of its controls) selects it and shows its place on the page.
      onClick={(event) => {
        if (!page || !thread.anchor || thread.resolved || !onPage || missing) return;
        if ((event.target as Element).closest("button, a, input, textarea, [role='button']")) return;
        page.onFocus(thread.id, true);
      }}
    >
      <header className={styles.threadHead}>
        <div className={styles.threadHeadTop}>
          <div className={styles.threadContext}>
            <span className={styles.versionBadge} data-testid="thread-version">
              {carried ? `From v${thread.version_number}` : `On version ${thread.version_number}`}
            </span>
            {carried && passagePlacement(thread.anchor, ctx.location) === "moved" ? (
              <Tag size="sm" variant="neutral">
                Moved
              </Tag>
            ) : null}
            {relation === "older" && !carried ? (
              <Tag size="sm" variant="neutral">
                Outdated
              </Tag>
            ) : null}
            {relation === "newer" ? (
              <Tag size="sm" variant="neutral">
                Newer version
              </Tag>
            ) : null}
            {relation !== "same" && (versionExists || ctx.compact) ? (
              <a href={versionHref} onClick={linkClick(versionHref)} className={styles.versionLink}>
                <span>Open version {thread.version_number}</span>
                <OpenVersionIcon className={styles.linkIcon} />
              </a>
            ) : null}
            {onPage && thread.anchor && onShowOnPage && !missing ? (
              <button type="button" className={styles.locateBtn} onClick={() => onShowOnPage(thread)}>
                <LocateIcon className={styles.linkIcon} />
                <span>Show on page</span>
              </button>
            ) : null}
          </div>
          {canComment ? (
            <div className={styles.threadActions}>
              <button
                type="button"
                className={`${styles.resolveBtn} ${thread.resolved ? styles.reopenBtn : ""}`}
                // A thread not loaded to its end is not resolved from here: its reopen number, which
                // counts as read, could stand above comments not on screen yet.
                disabled={
                  pending !== null || deletePending || (!thread.resolved && (thread.more_comments ?? 0) > 0)
                }
                onClick={() => void toggleResolved()}
              >
                {thread.resolved ? (
                  <ReopenIcon className={styles.btnIcon} />
                ) : (
                  <CheckIcon className={styles.btnIcon} />
                )}
                <span>
                  {pending === "resolve"
                    ? thread.resolved
                      ? "Reopening…"
                      : "Resolving…"
                    : thread.resolved
                      ? "Reopen"
                      : "Resolve"}
                </span>
              </button>
              {thread.can_delete ? (
                <button
                  type="button"
                  className={`${styles.iconActionBtn} ${styles.iconActionDanger}`}
                  aria-label="Delete thread"
                  title="Delete thread"
                  disabled={pending !== null || deletePending}
                  onClick={() => confirmDelete("thread")}
                >
                  <TrashIcon className={styles.btnIcon} />
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
        {thread.resolved ? (
          <div data-testid="thread-resolved" className={styles.statusBannerResolved}>
            <Tag size="sm" variant="green">
              Resolved
            </Tag>{" "}
            <span className={styles.statusText}>
              by {resolverWords(thread.resolved)}, <Time iso={thread.resolved.at} />
            </span>
          </div>
        ) : null}
        {thread.reopened ? (
          <div data-testid="thread-reopened" className={styles.statusBannerReopened}>
            <span className={styles.reopenedDot} aria-hidden="true" />
            <span className={styles.statusText}>
              Reopened by {resolverWords(thread.reopened)}, <Time iso={thread.reopened.at} />, no reply yet
            </span>
          </div>
        ) : null}
      </header>

      {thread.quote && !ctx.hideQuote ? (
        <blockquote className={styles.quote} data-testid="thread-quote">
          {thread.quote}
        </blockquote>
      ) : null}
      {!thread.resolved && passage === "ambiguous" ? (
        <p className={styles.passageMissing}>
          Multiple passages match. Open the original version to see the comment in context.
        </p>
      ) : null}
      {missing && relation === "same" ? (
        <p className={styles.passageMissing} data-testid="thread-passage-missing">
          Passage not found on this page. The text may have changed since this comment was written.
        </p>
      ) : null}

      <ol className={styles.comments}>
        {thread.comments.map((c) => {
          const who = commentAuthor(c);
          const canEditComment = canComment && c.can_edit && !c.deleted && editing?.id !== c.id;
          const canDeleteComment = showsDelete(c, canComment);
          return (
            <li key={c.id} className={styles.comment} data-testid="comment" data-number={c.number}>
              <div className={styles.commentHead}>
                <div className={styles.commentIdentity}>
                  <div className={styles.commentAuthorRow}>
                    <strong className={styles.author} title={who.title ?? undefined}>
                      {who.name}
                    </strong>
                    {who.via ? (
                      <>
                        {" "}
                        <span className={styles.viaBadge}>{who.via}</span>
                      </>
                    ) : null}
                  </div>
                  <div className={styles.commentMeta}>
                    <Time iso={c.created_at} />
                    {c.edited_at && !c.deleted ? <span className={styles.editedMark}> · Edited</span> : null}
                  </div>
                </div>
                {canEditComment || canDeleteComment ? (
                  <div className={styles.commentActions}>
                    {canEditComment ? (
                      <button
                        ref={(el) => {
                          if (el) editButtonsRef.current.set(c.id, el);
                          else editButtonsRef.current.delete(c.id);
                        }}
                        type="button"
                        className={styles.iconActionBtn}
                        aria-label={`Edit comment ${c.number}`}
                        title="Edit comment"
                        disabled={pending !== null || deletePending}
                        onClick={() => {
                          setError(null);
                          setEditing({ id: c.id, body: c.body ?? "" });
                        }}
                      >
                        <EditPencilIcon className={styles.btnIcon} />
                      </button>
                    ) : null}
                    {canDeleteComment ? (
                      <button
                        type="button"
                        className={`${styles.iconActionBtn} ${styles.iconActionDanger}`}
                        aria-label={`Delete comment ${c.number}`}
                        title="Delete comment"
                        disabled={pending !== null || deletePending}
                        onClick={() => confirmDelete(c)}
                      >
                        <TrashIcon className={styles.btnIcon} />
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
              {c.deleted || c.body === null ? (
                <p className={styles.deleted} data-testid="comment-deleted">
                  comment deleted
                </p>
              ) : canComment && c.can_edit && editing?.id === c.id ? (
                <form
                  className={styles.editForm}
                  onSubmit={(event) => {
                    event.preventDefault();
                    void saveEdit();
                  }}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) return;
                    if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      restoreEditFocusRef.current = c.id;
                      setEditing(null);
                      setError(null);
                    } else if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                      event.preventDefault();
                      void saveEdit();
                    }
                  }}
                >
                  <label htmlFor={editInputId} className={styles.visuallyHidden}>
                    Edit comment {c.number}
                  </label>
                  <textarea
                    ref={editInputRef}
                    id={editInputId}
                    className={styles.editInput}
                    rows={3}
                    value={editing.body}
                    onChange={(event) => setEditing({ id: c.id, body: event.target.value })}
                    disabled={pending !== null || deletePending}
                  />
                  <div className={styles.editActions}>
                    <button
                      type="button"
                      className={styles.composerSecondaryBtn}
                      disabled={pending === "edit"}
                      onClick={() => {
                        restoreEditFocusRef.current = c.id;
                        setEditing(null);
                        setError(null);
                      }}
                    >
                      Cancel edit
                    </button>
                    <button
                      type="submit"
                      className={styles.submitBtn}
                      disabled={!editing.body.trim() || pending !== null || deletePending}
                    >
                      {pending === "edit" ? "Saving…" : "Save comment"}
                    </button>
                  </div>
                </form>
              ) : (
                // Untrusted text: a text node only, never HTML or Markdown; CSS keeps line breaks.
                <p className={styles.body} data-testid="comment-body">
                  {c.body}
                </p>
              )}
            </li>
          );
        })}
      </ol>
      {(thread.more_comments ?? 0) > 0 ? (
        <p className={styles.muted} data-testid="thread-more">
          {thread.more_comments === 1
            ? "1 more comment in this thread is not loaded yet: Load more below. Resolve once it is loaded."
            : `${thread.more_comments} more comments in this thread are not loaded yet: Load more below. Resolve once they are loaded.`}
        </p>
      ) : null}

      {notice ? (
        // Plain text, fixed wording: never the new comment's text.
        <div data-testid="thread-notice">
          <InlineAlert
            arrangement="multi"
            variant="warning"
            title={THREAD_CHANGED_NOTICE.title}
            description={THREAD_CHANGED_NOTICE.description}
          />
        </div>
      ) : null}

      {error ? (
        <InlineAlert arrangement="multi" variant="error" title="That did not work" description={error} />
      ) : null}

      {canComment ? (
        <form
          className={styles.replyForm}
          onSubmit={(e) => {
            e.preventDefault();
            void sendReply();
          }}
        >
          <div className={styles.replyBox}>
            <label htmlFor={replyInputId} className={styles.visuallyHidden}>
              Reply
            </label>
            <textarea
              id={replyInputId}
              className={styles.replyInput}
              rows={reply.includes("\n") ? 3 : 1}
              placeholder="Write a reply…"
              aria-describedby={thread.resolved ? replyHintId : undefined}
              value={reply}
              onChange={(e) => setReply(e.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                  event.preventDefault();
                  void sendReply();
                }
              }}
              disabled={pending !== null || deletePending}
            />
            <button
              type="submit"
              className={styles.replySubmitBtn}
              disabled={!reply.trim() || pending !== null || deletePending}
            >
              {pending === "reply" ? "Replying…" : "Reply"}
            </button>
          </div>
          {thread.resolved ? (
            <p id={replyHintId} className={styles.replyHint}>
              This thread is resolved: replying reopens it.
            </p>
          ) : null}
        </form>
      ) : null}

      {deleting ? (
        <ConfirmDialog
          title={deleting === "thread" ? "Delete this thread?" : `Delete comment ${deleting.number}?`}
          confirmLabel={deleting === "thread" ? "Delete thread" : "Delete comment"}
          danger
          isPending={deletePending}
          error={deleteError}
          onConfirm={() => void remove()}
          onCancel={() => setDeleting(null)}
        >
          <p data-testid="delete-confirm-text">
            {deleting === "thread"
              ? "This removes the thread, all its comments, and any quoted passage. This cannot be undone."
              : deleteConfirmText(deleting, thread)}
          </p>
        </ConfirmDialog>
      ) : null}
    </article>
  );
}
