import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { errorMessage } from "../../api/client";
import type { DashboardReviewEntry, DataClass, Item, Kind } from "../../api/types";
import { api } from "../../app/api";
import { itemPath, libraryPath, linkClick, navigate } from "../../app/router";
import { useSignedIn } from "../../app/session";
import { AccountMenu } from "../../components/AccountMenu";
import {
  DottedCommentIcon,
  DottedFolderIcon,
  DottedHomeIcon,
  DottedLayersIcon,
  DottedMcpIcon,
  DottedPageIcon,
  DottedSearchIcon,
  NutrientSymbolIcon,
  SidebarPanelIcon,
} from "../../components/icons/NutrientIcons";
import { EmptyState, ErrorState, Loading } from "../../components/states";
import { Time } from "../../components/Time";
import table from "../../components/table.module.css";
import { ActionButton, SearchInput, Tag } from "../../components/ui";
import { DATA_CLASS_LABEL, KIND_LABEL, ROLE_LABEL } from "../../lib/format";
import { toastError, toastSuccess } from "../../lib/toasts";
import { useVersionAlerts } from "../item/queries";
import { isEditableTarget } from "../item/useItemShortcuts";
import { TemplateDialog } from "../templates/TemplateDialog";
import styles from "./LibraryPage.module.css";
import {
  coverThumbnailUrl,
  type LibraryScope,
  type LibrarySortDir,
  type LibrarySortKey,
  type LibraryViewMode,
  nextSortState,
  ownerDisplayInfo,
  parseLibraryViewMode,
  reviewStatusBadge,
  shouldShowCollectionsRow,
  threadAuthorLabel,
} from "./libraryUtils";
import { templates } from "./templates";

export const itemsKey = ["items"] as const;
export const dashboardKey = ["dashboard"] as const;
export const collectionsKey = ["collections"] as const;

const RAIL_STORAGE_KEY = "ah.libraryRailCollapsed";
const VIEW_STORAGE_KEY = "ah.libraryView";

function readRailCollapsed(): boolean {
  try {
    return window.localStorage.getItem(RAIL_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function readLibraryView(): LibraryViewMode {
  try {
    return parseLibraryViewMode(window.localStorage.getItem(VIEW_STORAGE_KEY));
  } catch {
    return "list";
  }
}

const LIBRARY_SCOPES: readonly { value: Exclude<LibraryScope, "review">; label: string }[] = [
  { value: "all", label: "All" },
  { value: "owned", label: "Owned by me" },
  { value: "shared", label: "Shared with me" },
];

/** Client-side filter over loaded rows (kept for helpers/tests; LibraryPage uses server search). */
export function filterItems(items: Item[], text: string): Item[] {
  const needle = text.trim().toLowerCase();
  if (!needle) return items;
  return items.filter((i) =>
    [
      i.title,
      i.owner.name,
      i.owner.email,
      KIND_LABEL[i.kind],
      i.kind,
      DATA_CLASS_LABEL[i.data_class],
      ...(i.collections ?? []).map((c) => c.name),
    ]
      .join(" ")
      .toLowerCase()
      .includes(needle),
  );
}

function StarterPicker() {
  const queryClient = useQueryClient();
  const creating = useRef(false);
  const create = useMutation({
    mutationFn: (template: (typeof templates)[number]) => api.publishHtml(template),
    retry: false,
    onError: () => {
      creating.current = false;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: itemsKey });
      void queryClient.invalidateQueries({ queryKey: dashboardKey });
    },
  });

  return (
    <div className={styles.starters}>
      <p>
        Choose a report to create a private copy with sample data. Leave a comment, then ask your agent to
        revise it.
      </p>
      <div className={styles.starterGrid} aria-busy={create.isPending}>
        {templates.map((template) => (
          <button
            key={template.id}
            type="button"
            disabled={create.isPending}
            className={styles.starter}
            data-testid={`start-template-${template.id}`}
            onClick={() => {
              // Guard rapid activations before the pending render disables all six buttons.
              if (creating.current) return;
              creating.current = true;
              // Per-call callbacks only run while this picker is still mounted.
              create.mutate(template, { onSuccess: ({ item }) => navigate(itemPath(item.id)) });
            }}
          >
            <span className={styles.starterName}>
              {template.label}
              <span aria-hidden="true">+</span>
            </span>
            <span>{template.prompt}</span>
          </button>
        ))}
      </div>
      {create.isPending ? <div role="status">Creating {create.variables.label}…</div> : null}
      {create.isError ? (
        <div role="alert">Could not create your copy. {errorMessage(create.error)}</div>
      ) : null}
    </div>
  );
}

function ScopeIcon({ scope }: { scope: LibraryScope }) {
  switch (scope) {
    case "all":
      return <DottedHomeIcon width={17} height={17} />;
    case "review":
      return <DottedCommentIcon width={17} height={17} />;
    case "owned":
      return <DottedPageIcon width={17} height={17} />;
    case "shared":
      return <DottedLayersIcon width={17} height={17} />;
  }
}

function ReviewPill({ item }: { item: Item }) {
  const badge = reviewStatusBadge(item);
  if (!badge) return null;
  const cls =
    badge.tone === "attention"
      ? styles.reviewPillAttention
      : badge.tone === "error"
        ? styles.reviewPillError
        : styles.reviewPillSuccess;
  return (
    <span className={cls} data-testid="approval-status-badge">
      {badge.label}
    </span>
  );
}

function VersionAlerts({ entry }: { entry: DashboardReviewEntry }) {
  const { user } = useSignedIn();
  const alerts = useVersionAlerts(entry.item.id, user.id);
  const older = entry.version_alert_count - entry.version_alerts.length;
  return (
    <div className={styles.versionAlerts}>
      {entry.version_alerts.map((alert) => {
        const href = itemPath(entry.item.id, alert.version_id);
        return (
          <div key={alert.version_id} className={styles.versionAlert} data-testid="version-alert">
            <div className={styles.alertActions}>
              <a className={styles.versionLink} href={href} onClick={linkClick(href)}>
                Open v{alert.version_number}
              </a>
              <ActionButton
                variant="ghost"
                size="sm"
                label="Dismiss"
                aria-label={`Dismiss v${alert.version_number} alert`}
                isDisabled={alerts.isPending}
                onPress={() => alerts.mutate({ dismiss_version_id: alert.version_id })}
              />
            </div>
            <p>
              Your approval of v{alert.approved_version_number} does not carry over to v{alert.version_number}
              .
            </p>
            {alert.message ? <p className={styles.versionMessage}>{alert.message}</p> : null}
          </div>
        );
      })}
      {older > 0 ? (
        <span>
          {older} older {older === 1 ? "alert" : "alerts"}. Dismiss one above to see more.
        </span>
      ) : null}
      <ActionButton
        label="Mute version alerts"
        size="sm"
        isDisabled={alerts.isPending}
        onPress={() => alerts.mutate({ muted: true })}
      />
    </div>
  );
}

function DashboardReviewCard({ entry }: { entry: DashboardReviewEntry }) {
  const itemHref = itemPath(entry.item.id);
  const commentsHref = itemPath(entry.item.id, null, { panel: "comments" });
  const extraThreads = Math.max(0, entry.waiting_thread_count - entry.waiting_threads.length);

  return (
    <article className={styles.reviewCard} data-testid="dashboard-review-card" data-item-id={entry.item.id}>
      <div className={styles.reviewCardHead}>
        <div className={styles.reviewCardTitleWrap}>
          <a href={itemHref} onClick={linkClick(itemHref)} className={styles.reviewCardTitle}>
            {entry.item.title}
          </a>
          <div className={styles.reviewCardMeta}>
            <span>{KIND_LABEL[entry.item.kind]}</span>
            <span aria-hidden="true">·</span>
            <span>{entry.item.owner.name || entry.item.owner.email}</span>
            <span aria-hidden="true">·</span>
            <Time iso={entry.latest_activity_at} relative />
          </div>
        </div>
        <DataClassExceptionBadge dataClass={entry.item.data_class} />
      </div>

      {entry.pending_approval || entry.unapproved_capabilities > 0 ? (
        <div className={styles.reviewCardBadges}>
          {entry.pending_approval ? (
            <a
              href={itemPath(entry.item.id, entry.pending_approval.version_id)}
              onClick={linkClick(itemPath(entry.item.id, entry.pending_approval.version_id))}
              className={styles.reviewActionBadge}
              data-testid="dashboard-approval-badge"
            >
              Review requested · v{entry.pending_approval.version_number}
            </a>
          ) : null}
          {entry.unapproved_capabilities > 0 ? (
            <a
              href={itemHref}
              onClick={linkClick(itemHref)}
              className={styles.capabilityBadge}
              data-testid="dashboard-capability-badge"
            >
              {entry.unapproved_capabilities} page access
            </a>
          ) : null}
        </div>
      ) : null}

      {entry.version_alerts?.length ? <VersionAlerts entry={entry} /> : null}

      {entry.waiting_threads.length > 0 ? (
        <div className={styles.waitingThreadList}>
          {entry.waiting_threads.map((thread) => (
            <a
              key={thread.thread_id}
              href={commentsHref}
              onClick={linkClick(commentsHref)}
              className={styles.waitingThreadRow}
              data-testid="dashboard-thread-link"
            >
              <span className={styles.waitingThreadLeft}>
                <DottedCommentIcon width={13} height={13} />
                <span className={styles.waitingThreadAuthor}>{threadAuthorLabel(thread)}</span>
                <span className={styles.waitingThreadSub}>
                  v{thread.version_number} · {thread.comment_count}{" "}
                  {thread.comment_count === 1 ? "comment" : "comments"}
                </span>
                {thread.reopened ? <span className={styles.quietTag}>Reopened</span> : null}
              </span>
              <span className={styles.waitingThreadSub}>
                <Time iso={thread.latest_at} relative />
              </span>
            </a>
          ))}
          {extraThreads > 0 ? (
            <a href={commentsHref} onClick={linkClick(commentsHref)} className={styles.waitingThreadMore}>
              +{extraThreads} more {extraThreads === 1 ? "thread" : "threads"}
            </a>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

function DataClassExceptionBadge({ dataClass }: { dataClass: DataClass }) {
  if (dataClass === "working") return null;
  const isCustomer = dataClass === "customer";
  return (
    <span
      className={isCustomer ? styles.badgeCustomer : styles.badgeConfidential}
      data-testid="data-class-badge"
    >
      {DATA_CLASS_LABEL[dataClass]}
    </span>
  );
}

function SortChevron({ active, dir }: { active: boolean; dir: LibrarySortDir }) {
  return (
    <span className={styles.sortIcon} aria-hidden="true">
      {active ? (
        dir === "asc" ? (
          <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path
              d="M3 7.5 6 4.5l3 3"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        ) : (
          <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path
              d="M3 4.5 6 7.5l3-3"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        )
      ) : (
        <svg width="11" height="11" viewBox="0 0 12 12" fill="none" aria-hidden="true">
          <path
            d="M3.5 4.75 6 2.5l2.5 2.25M3.5 7.25 6 9.5l2.5-2.25"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )}
    </span>
  );
}

const KIND_BADGE_LABEL: Record<Kind, string> = {
  html: "HTML",
  pdf: "PDF",
  docx: "DOCX",
  xlsx: "XLSX",
};

function ListViewIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M3 4.25h10M3 8h10M3 11.75h10" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function GridViewIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" stroke="currentColor" strokeWidth="1.4" />
      <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" stroke="currentColor" strokeWidth="1.4" />
      <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" stroke="currentColor" strokeWidth="1.4" />
      <rect x="9" y="9" width="4.5" height="4.5" rx="1" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

function FormatGlyph({ kind }: { kind: Kind }) {
  switch (kind) {
    case "html":
      return (
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3" y="4.5" width="18" height="15" rx="2.5" stroke="currentColor" strokeWidth="1.5" />
          <path d="M3 8.5h18" stroke="currentColor" strokeWidth="1.4" />
          <path
            d="M9.5 12 7.25 14 9.5 16M14.5 12l2.25 2-2.25 2M12.6 11.5l-1.2 5"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "pdf":
      return (
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M6.5 3.5h7.2L18.5 8.3V19a1.5 1.5 0 0 1-1.5 1.5H6.5A1.5 1.5 0 0 1 5 19V5a1.5 1.5 0 0 1 1.5-1.5Z"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <path d="M13.5 3.5V8.5H18.5" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
          <path d="M8.5 13h7M8.5 16h4.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      );
    case "docx":
      return (
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M6.5 3.5h7.2L18.5 8.3V19a1.5 1.5 0 0 1-1.5 1.5H6.5A1.5 1.5 0 0 1 5 19V5a1.5 1.5 0 0 1 1.5-1.5Z"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinejoin="round"
          />
          <path d="M13.5 3.5V8.5H18.5" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
          <path
            d="M8.5 12h7M8.5 14.75h7M8.5 17.5h4.5"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </svg>
      );
    case "xlsx":
      return (
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="3.5" y="4.5" width="17" height="15" rx="2" stroke="currentColor" strokeWidth="1.5" />
          <path d="M3.5 9.5h17M3.5 14.5h17M9.5 4.5v15M15 4.5v15" stroke="currentColor" strokeWidth="1.35" />
        </svg>
      );
  }
}

function formatToneClass(kind: Kind): string {
  switch (kind) {
    case "html":
      return styles.formatToneHtml ?? "";
    case "pdf":
      return styles.formatTonePdf ?? "";
    case "docx":
      return styles.formatToneDocx ?? "";
    case "xlsx":
      return styles.formatToneXlsx ?? "";
  }
}

function GridCardCover({ item }: { item: Item }) {
  const coverUrl = coverThumbnailUrl(item);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showImage = coverUrl !== null && failedUrl !== coverUrl;

  if (showImage) {
    return (
      <img
        src={coverUrl}
        alt=""
        loading="lazy"
        decoding="async"
        className={styles.gridCoverImg}
        data-testid="library-cover-img"
        onError={() => setFailedUrl(coverUrl)}
        onLoad={(e) => {
          if (e.currentTarget.naturalWidth === 0) setFailedUrl(coverUrl);
        }}
      />
    );
  }

  return (
    <div
      className={`${styles.gridCoverFallback} ${formatToneClass(item.kind)}`}
      data-testid="library-cover-fallback"
      data-kind={item.kind}
    >
      <span className={styles.gridCoverIcon}>
        <FormatGlyph kind={item.kind} />
      </span>
      <span className={styles.gridCoverKindCode}>{KIND_BADGE_LABEL[item.kind]}</span>
    </div>
  );
}

function RowMiniThumbnail({ item }: { item: Item }) {
  const coverUrl = coverThumbnailUrl(item);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const showImage = coverUrl !== null && failedUrl !== coverUrl;

  if (!showImage) return null;

  return (
    <a
      href={itemPath(item.id)}
      onClick={linkClick(itemPath(item.id))}
      className={styles.rowThumb}
      aria-label={`Open ${item.title}`}
      tabIndex={-1}
    >
      <img
        src={coverUrl}
        alt=""
        loading="lazy"
        decoding="async"
        className={styles.rowThumbImg}
        data-testid="library-row-thumb"
        onError={() => setFailedUrl(coverUrl)}
        onLoad={(e) => {
          if (e.currentTarget.naturalWidth === 0) setFailedUrl(coverUrl);
        }}
      />
    </a>
  );
}

function readMobileViewport(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(max-width: 820px)").matches;
}

export function LibraryPage({
  scope = "all",
  collectionId = "",
}: {
  scope?: LibraryScope;
  collectionId?: string;
} = {}) {
  const { user, config } = useSignedIn();
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const brandName = config.brand_name ?? "NuDocs Hub";
  const queryClient = useQueryClient();
  const [isMobile, setIsMobile] = useState(readMobileViewport);
  const [railCollapsed, setRailCollapsed] = useState(readRailCollapsed);
  const [viewMode, setViewMode] = useState<LibraryViewMode>(readLibraryView);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [searchInput, setSearchInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [sortKey, setSortKey] = useState<LibrarySortKey>("updated_at");
  const [sortDir, setSortDir] = useState<LibrarySortDir>("desc");
  const [creating, setCreating] = useState(false);
  const [creatingInline, setCreatingInline] = useState(false);
  const [newName, setNewName] = useState("");
  const [createPending, setCreatePending] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const setLibraryLocation = useCallback(
    (next: { scope?: LibraryScope; collectionId?: string }) => {
      navigate(
        libraryPath({
          scope: next.scope ?? scope,
          collectionId: next.collectionId ?? collectionId,
        }),
      );
    },
    [scope, collectionId],
  );

  const searchWrapRef = useRef<HTMLDivElement>(null);
  const newCollectionInputRef = useRef<HTMLInputElement>(null);
  const inlineCollectionInputRef = useRef<HTMLInputElement>(null);
  const copiedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(max-width: 820px)");
    const sync = () => {
      setIsMobile(mq.matches);
      if (!mq.matches) setMobileNavOpen(false);
    };
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    if (!mobileNavOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMobileNavOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileNavOpen]);

  const effectiveRailCollapsed = !isMobile && railCollapsed;

  const selectViewMode = useCallback((next: LibraryViewMode) => {
    setViewMode(next);
    try {
      window.localStorage.setItem(VIEW_STORAGE_KEY, next);
    } catch {
      // Storage may be unavailable in restricted contexts.
    }
  }, []);

  const toggleRail = useCallback(() => {
    if (isMobile) {
      setMobileNavOpen((prev) => !prev);
      return;
    }
    setRailCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(RAIL_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // Storage may be unavailable in restricted contexts.
      }
      return next;
    });
  }, [isMobile]);

  const expandRailAndFocusSearch = useCallback(() => {
    if (isMobile) {
      setMobileNavOpen(true);
    } else if (railCollapsed) {
      setRailCollapsed(false);
      try {
        window.localStorage.setItem(RAIL_STORAGE_KEY, "0");
      } catch {
        // Ignore storage failure.
      }
    }
    window.requestAnimationFrame(() => {
      const input = searchWrapRef.current?.querySelector<HTMLInputElement>('input[type="search"], input');
      if (!input) return;
      input.focus();
      if (input.value) input.select();
    });
  }, [isMobile, railCollapsed]);

  useEffect(() => {
    if (creating) {
      newCollectionInputRef.current?.focus();
    }
  }, [creating]);

  useEffect(() => {
    if (creatingInline) {
      inlineCollectionInputRef.current?.focus();
    }
  }, [creatingInline]);

  useEffect(() => {
    const trimmed = searchInput.trim();
    if (!trimmed) {
      setDebouncedQuery("");
      return;
    }
    const timer = window.setTimeout(() => setDebouncedQuery(trimmed), 180);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    };
  }, []);

  // `/` keyboard shortcut focuses the Library search input (expanding the rail if collapsed).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableTarget(e.target)) return;
      if (document.querySelector('[role="dialog"], [data-testid="confirm-dialog"]')) return;
      e.preventDefault();
      expandRailAndFocusSearch();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expandRailAndFocusSearch]);

  const isReviewView = scope === "review";
  const hasActiveFilter = debouncedQuery.length > 0 || collectionId !== "" || scope !== "all";
  // A new member may already see shared reports in All. Keep starters in their empty Owned view.
  const showStarters =
    (scope === "all" || scope === "owned") && !collectionId && !debouncedQuery && !searchInput.trim();

  const clearFilters = useCallback(() => {
    setSearchInput("");
    setDebouncedQuery("");
    navigate(libraryPath());
  }, []);

  const collectionsQuery = useQuery({
    queryKey: collectionsKey,
    queryFn: () => api.listCollections(),
  });
  const collections = collectionsQuery.data?.collections ?? [];
  const showCollectionsRow = shouldShowCollectionsRow(collections.length, creating, collectionId);

  const dashboardQuery = useQuery({
    queryKey: isReviewView ? [...dashboardKey, "review"] : dashboardKey,
    queryFn: () => api.dashboard(),
    staleTime: 0,
    refetchOnWindowFocus: true,
    refetchInterval: 30_000,
  });
  // Check access on inbox entry and on return from an item before rendering personal alerts.
  const dashboard =
    dashboardQuery.isFetchedAfterMount && dashboardQuery.isSuccess ? dashboardQuery.data : undefined;
  const reviewItemCount = dashboard?.counts.review_items ?? 0;
  const reviewEntries = dashboard?.review_items ?? [];
  const filteredReviewEntries = useMemo(() => {
    const needle = debouncedQuery.trim().toLowerCase();
    if (!needle) return reviewEntries;
    return reviewEntries.filter((entry) =>
      [entry.item.title, entry.item.owner.name, entry.item.owner.email, KIND_LABEL[entry.item.kind]]
        .join(" ")
        .toLowerCase()
        .includes(needle),
    );
  }, [reviewEntries, debouncedQuery]);

  const query = useInfiniteQuery({
    queryKey: [...itemsKey, { q: debouncedQuery, collectionId, scope, sortKey, sortDir }],
    queryFn: ({ pageParam }) =>
      api.listItems(pageParam, {
        ...(debouncedQuery ? { q: debouncedQuery } : {}),
        ...(collectionId ? { collection_id: collectionId } : {}),
        ...(scope !== "all" ? { scope } : {}),
        sort: sortKey,
        dir: sortDir,
        include: "summary",
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
    enabled: !isReviewView,
  });

  const items = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);

  const activeCollection = collections.find((c) => c.id === collectionId);
  const pageTitle = isReviewView
    ? "Needs my review"
    : activeCollection
      ? activeCollection.name
      : scope === "owned"
        ? "Owned by me"
        : scope === "shared"
          ? "Shared with me"
          : "Library";

  const showLibraryCollectionsStrip = !isReviewView && !hasActiveFilter && collections.length > 0;

  const handleSort = (column: LibrarySortKey) => {
    const next = nextSortState(sortKey, sortDir, column);
    setSortKey(next.key);
    setSortDir(next.dir);
  };

  const handleCopyLink = async (item: Item) => {
    const url = `${window.location.origin}${itemPath(item.id)}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedId(item.id);
      toastSuccess("Link copied");
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = window.setTimeout(() => {
        setCopiedId((curr) => (curr === item.id ? null : curr));
        copiedTimerRef.current = null;
      }, 2000);
    } catch {
      toastError("Could not copy", "Your browser refused clipboard access.");
    }
  };

  const submitNewCollection = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed || createPending) return;
    setCreatePending(true);
    try {
      const res = await api.createCollection(trimmed);
      await queryClient.invalidateQueries({ queryKey: collectionsKey });
      setNewName("");
      setCreating(false);
      setCreatingInline(false);
      setMobileNavOpen(false);
      navigate(libraryPath({ scope: scope === "review" ? "all" : scope, collectionId: res.collection.id }));
      toastSuccess(`Created collection “${res.collection.name}”`);
    } catch (err) {
      toastError("Could not create collection", errorMessage(err));
    } finally {
      setCreatePending(false);
    }
  };

  const ariaSortFor = (col: LibrarySortKey): "ascending" | "descending" | "none" => {
    if (sortKey !== col) return "none";
    return sortDir === "asc" ? "ascending" : "descending";
  };

  return (
    <div
      className={`${styles.shell} ${effectiveRailCollapsed ? styles.railCollapsed : ""} ${mobileNavOpen ? styles.mobileNavOpen : ""}`}
    >
      <header className={styles.topBar}>
        <div className={styles.topBarLeft}>
          <button
            type="button"
            className={styles.sidebarToggle}
            aria-expanded={isMobile ? mobileNavOpen : !railCollapsed}
            aria-label={
              isMobile
                ? mobileNavOpen
                  ? "Close navigation"
                  : "Open navigation"
                : railCollapsed
                  ? "Expand sidebar"
                  : "Collapse sidebar"
            }
            title={
              isMobile
                ? mobileNavOpen
                  ? "Close navigation"
                  : "Open navigation"
                : railCollapsed
                  ? "Expand sidebar"
                  : "Collapse sidebar"
            }
            data-testid="lib-sidebar-toggle"
            onClick={toggleRail}
          >
            <SidebarPanelIcon side="left" width={18} height={18} />
            {isMobile && reviewItemCount > 0 ? (
              <span className={styles.mobileToggleDot} aria-hidden="true" />
            ) : null}
          </button>
          <a href="/" onClick={linkClick("/")} className={styles.brand}>
            <NutrientSymbolIcon width={21} height={14} />
            <span>{brandName}</span>
          </a>
        </div>
        <div className={styles.topBarRight}>
          {config.template_drafts ? (
            <ActionButton label="Templates" size="sm" onPress={() => setTemplatesOpen(true)} />
          ) : null}
          <AccountMenu compact />
        </div>
      </header>

      {templatesOpen ? <TemplateDialog key={user.id} onClose={() => setTemplatesOpen(false)} /> : null}
      <div className={styles.body}>
        {mobileNavOpen ? (
          <button
            type="button"
            className={styles.mobileBackdrop}
            aria-label="Close navigation"
            onClick={() => setMobileNavOpen(false)}
          />
        ) : null}
        <aside className={styles.rail} aria-label="Library navigation">
          {effectiveRailCollapsed ? (
            <button
              type="button"
              className={styles.railSearchCollapsed}
              aria-label="Search library"
              title="Search library (/)"
              onClick={expandRailAndFocusSearch}
            >
              <DottedSearchIcon width={17} height={17} />
            </button>
          ) : (
            <div className={styles.searchWrap} ref={searchWrapRef}>
              <SearchInput
                aria-label="Search library"
                placeholder="Search…"
                value={searchInput}
                onChange={setSearchInput}
                className={styles.search}
                data-testid="library-search"
              />
              {searchInput.length === 0 ? (
                <kbd className={styles.searchKeycap} title="Press / to search">
                  /
                </kbd>
              ) : null}
            </div>
          )}

          <div className={styles.railSection}>
            <div className={`${styles.railLabel} ${styles.hideCollapsed}`}>Review</div>
            <button
              type="button"
              className={`${styles.navItem} ${isReviewView ? styles.navItemActive : ""}`}
              aria-pressed={isReviewView}
              title={reviewItemCount > 0 ? `Needs my review (${reviewItemCount})` : "Needs my review"}
              data-testid="nav-needs-review"
              onClick={() => {
                setLibraryLocation({ scope: "review", collectionId: "" });
                setMobileNavOpen(false);
              }}
            >
              <span className={styles.navItemLeft}>
                <ScopeIcon scope="review" />
                <span className={styles.hideCollapsed}>Needs my review</span>
              </span>
              {reviewItemCount > 0 ? (
                <>
                  <span
                    className={`${styles.navBadge} ${styles.hideCollapsed}`}
                    data-testid="review-count-badge"
                  >
                    {reviewItemCount}
                  </span>
                  <span className={styles.navDotCollapsed} aria-hidden="true" />
                </>
              ) : null}
            </button>
          </div>

          <div className={styles.railSection}>
            <div className={`${styles.railLabel} ${styles.hideCollapsed}`}>Library</div>
            <fieldset
              className={styles.scopeList}
              aria-label="Filter by ownership"
              data-testid="scope-filter"
            >
              {LIBRARY_SCOPES.map((s) => {
                const active = scope === s.value && collectionId === "";
                return (
                  <button
                    key={s.value}
                    type="button"
                    className={`${styles.navItem} ${active ? styles.navItemActive : ""}`}
                    aria-pressed={scope === s.value}
                    title={s.label}
                    onClick={() => {
                      setLibraryLocation({ scope: s.value, collectionId: "" });
                      setMobileNavOpen(false);
                    }}
                  >
                    <span className={styles.navItemLeft}>
                      <ScopeIcon scope={s.value} />
                      <span className={styles.hideCollapsed}>{s.label}</span>
                    </span>
                  </button>
                );
              })}
            </fieldset>
          </div>

          <div className={styles.railSection}>
            <div className={`${styles.railLabel} ${styles.hideCollapsed}`}>Collections</div>
            {effectiveRailCollapsed ? (
              <button
                type="button"
                className={`${styles.navItem} ${collectionId ? styles.navItemActive : ""}`}
                title="Collections"
                aria-label="Collections"
                onClick={toggleRail}
              >
                <DottedFolderIcon width={17} height={17} />
              </button>
            ) : showCollectionsRow ? (
              <fieldset
                className={styles.collectionsTree}
                aria-label="Collections"
                data-testid="collections-bar"
              >
                <button
                  type="button"
                  className={`${styles.treeItem} ${collectionId === "" ? styles.treeItemActive : ""}`}
                  aria-pressed={collectionId === ""}
                  onClick={() => {
                    setLibraryLocation({ scope: scope === "review" ? "all" : scope, collectionId: "" });
                    setMobileNavOpen(false);
                  }}
                >
                  <span className={styles.treeDot} aria-hidden="true" />
                  <span className={styles.treeName}>All collections</span>
                </button>
                {collections.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className={`${styles.treeItem} ${collectionId === c.id ? styles.treeItemActive : ""}`}
                    aria-pressed={collectionId === c.id}
                    data-testid="collection-chip"
                    data-collection-id={c.id}
                    onClick={() => {
                      const nextScope = scope === "review" ? "all" : scope;
                      const nextCollection = collectionId === c.id ? "" : c.id;
                      setLibraryLocation({ scope: nextScope, collectionId: nextCollection });
                      setMobileNavOpen(false);
                    }}
                  >
                    <span className={styles.treeDot} aria-hidden="true" />
                    <span className={styles.treeName}>{c.name}</span>
                    <span className={styles.treeCount}>{c.item_count}</span>
                  </button>
                ))}
                {creating ? (
                  <form onSubmit={submitNewCollection} className={styles.newCollectionForm}>
                    <input
                      ref={newCollectionInputRef}
                      type="text"
                      className={styles.newCollectionInput}
                      placeholder="Collection name"
                      aria-label="New collection name"
                      maxLength={80}
                      value={newName}
                      onChange={(e) => setNewName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") {
                          setCreating(false);
                          setNewName("");
                        }
                      }}
                      data-testid="new-collection-input"
                    />
                    <div className={styles.newCollectionActions}>
                      <button
                        type="submit"
                        className={styles.smallPrimaryBtn}
                        disabled={createPending || !newName.trim()}
                        data-testid="new-collection-submit"
                      >
                        {createPending ? "Saving…" : "Create"}
                      </button>
                      <button
                        type="button"
                        className={styles.smallGhostBtn}
                        onClick={() => {
                          setCreating(false);
                          setNewName("");
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                ) : (
                  <button
                    type="button"
                    className={`${styles.treeItem} ${styles.newCollectionTrigger}`}
                    data-testid="new-collection-button"
                    onClick={() => setCreating(true)}
                  >
                    + New collection
                  </button>
                )}
              </fieldset>
            ) : (
              <button
                type="button"
                className={`${styles.navItem} ${styles.newCollectionNav}`}
                data-testid="new-collection-button"
                onClick={() => setCreating(true)}
              >
                <span className={styles.navItemLeft}>
                  <DottedFolderIcon width={17} height={17} />
                  <span>+ New collection</span>
                </span>
              </button>
            )}
          </div>

          <div className={`${styles.railSection} ${styles.railFooter}`}>
            <div className={`${styles.railLabel} ${styles.hideCollapsed}`}>Connect</div>
            <a
              href="/getting-started"
              onClick={linkClick("/getting-started")}
              className={styles.navItem}
              title="Connect AI & CLI"
            >
              <span className={styles.navItemLeft}>
                <DottedMcpIcon width={17} height={17} />
                <span className={styles.hideCollapsed}>Connect AI &amp; CLI</span>
              </span>
            </a>
          </div>
        </aside>

        <div className={styles.content}>
          <div className={styles.container}>
            <div className={styles.pageHeader}>
              <div className={styles.pageHeaderTitleGroup}>
                {activeCollection ? (
                  <a
                    href={libraryPath()}
                    onClick={linkClick(libraryPath())}
                    className={styles.backToLibraryLink}
                    data-testid="collection-back-link"
                  >
                    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                      <path
                        d="M10 3.5 5.5 8 10 12.5"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                    <span>Library</span>
                  </a>
                ) : null}
                <h1 className={styles.title}>{pageTitle}</h1>
              </div>
              {!isReviewView ? (
                <fieldset className={styles.viewToggle} aria-label="Library view">
                  <button
                    type="button"
                    className={`${styles.viewToggleBtn} ${viewMode === "list" ? styles.viewToggleBtnActive : ""}`}
                    aria-pressed={viewMode === "list"}
                    aria-label="List view"
                    title="List view"
                    data-testid="library-view-list"
                    onClick={() => selectViewMode("list")}
                  >
                    <ListViewIcon />
                    <span className={styles.viewToggleLabel}>List</span>
                  </button>
                  <button
                    type="button"
                    className={`${styles.viewToggleBtn} ${viewMode === "grid" ? styles.viewToggleBtnActive : ""}`}
                    aria-pressed={viewMode === "grid"}
                    aria-label="Grid view"
                    title="Grid view"
                    data-testid="library-view-grid"
                    onClick={() => selectViewMode("grid")}
                  >
                    <GridViewIcon />
                    <span className={styles.viewToggleLabel}>Grid</span>
                  </button>
                </fieldset>
              ) : null}
            </div>

            {isReviewView ? (
              <>
                {!dashboard && !dashboardQuery.isError ? (
                  <Loading label="Loading your review queue…" />
                ) : null}
                {dashboardQuery.isError ? (
                  <ErrorState
                    title="Could not load your review queue"
                    message={errorMessage(dashboardQuery.error)}
                    onRetry={() => void dashboardQuery.refetch()}
                  />
                ) : null}
                {dashboard && filteredReviewEntries.length === 0 && !debouncedQuery ? (
                  <EmptyState title="You're all caught up">
                    <p>No artifacts are currently waiting for your review.</p>
                    <p>
                      <ActionButton
                        label="Back to Library"
                        variant="secondary"
                        size="sm"
                        onPress={clearFilters}
                        data-testid="clear-filters"
                      />
                    </p>
                  </EmptyState>
                ) : null}
                {dashboard && filteredReviewEntries.length === 0 && debouncedQuery ? (
                  <EmptyState title="No matching reviews">
                    <p>No waiting artifact matches your search.</p>
                    <p>
                      <ActionButton
                        label="Clear search"
                        variant="secondary"
                        size="sm"
                        onPress={() => {
                          setSearchInput("");
                          setDebouncedQuery("");
                        }}
                        data-testid="clear-filters"
                      />
                    </p>
                  </EmptyState>
                ) : null}
                {dashboardQuery.isSuccess && filteredReviewEntries.length > 0 ? (
                  <section
                    className={styles.dashboardSection}
                    aria-label="Waiting on you"
                    data-testid="dashboard-review-panel"
                  >
                    <div className={styles.reviewGrid}>
                      {filteredReviewEntries.map((entry) => (
                        <DashboardReviewCard key={entry.item.id} entry={entry} />
                      ))}
                    </div>
                  </section>
                ) : null}
              </>
            ) : (
              <>
                {showLibraryCollectionsStrip ? (
                  <section
                    className={styles.dashboardSection}
                    aria-label="Collections"
                    data-testid="library-collections-strip"
                  >
                    <div className={styles.sectionHeader}>
                      <div className={styles.sectionHeadingRow}>
                        <h2 className={styles.sectionHeading}>Collections</h2>
                        <button
                          type="button"
                          className={styles.sectionPlusBtn}
                          aria-label="New collection"
                          title="New collection"
                          data-testid="library-new-collection-button"
                          onClick={() => {
                            setCreating(false);
                            setCreatingInline((open) => !open);
                          }}
                        >
                          +
                        </button>
                      </div>
                    </div>
                    <div className={styles.collectionsGrid}>
                      {collections.map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          className={styles.collectionCard}
                          data-testid="collection-card"
                          data-collection-id={c.id}
                          onClick={() => setLibraryLocation({ scope: "all", collectionId: c.id })}
                        >
                          <span className={styles.collectionCardHead}>
                            <DottedFolderIcon width={15} height={15} />
                            <span className={styles.collectionCardName}>{c.name}</span>
                          </span>
                          <span className={styles.collectionCardCount}>
                            {c.item_count} {c.item_count === 1 ? "artifact" : "artifacts"}
                          </span>
                        </button>
                      ))}
                      {creatingInline ? (
                        <form onSubmit={submitNewCollection} className={styles.inlineCollectionCard}>
                          <input
                            ref={inlineCollectionInputRef}
                            type="text"
                            className={styles.newCollectionInput}
                            placeholder="Collection name"
                            aria-label="New collection name"
                            maxLength={80}
                            value={newName}
                            onChange={(e) => setNewName(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Escape") {
                                setCreatingInline(false);
                                setNewName("");
                              }
                            }}
                            data-testid="library-new-collection-input"
                          />
                          <div className={styles.newCollectionActions}>
                            <button
                              type="submit"
                              className={styles.smallPrimaryBtn}
                              disabled={createPending || !newName.trim()}
                              data-testid="library-new-collection-submit"
                            >
                              {createPending ? "Saving…" : "Create"}
                            </button>
                            <button
                              type="button"
                              className={styles.smallGhostBtn}
                              onClick={() => {
                                setCreatingInline(false);
                                setNewName("");
                              }}
                            >
                              Cancel
                            </button>
                          </div>
                        </form>
                      ) : null}
                    </div>
                  </section>
                ) : null}

                {query.isSuccess && hasActiveFilter && items.length > 0 ? (
                  <div className={styles.filterSummary} data-testid="filter-summary">
                    <span>
                      Showing {items.length}
                      {query.hasNextPage ? "+" : ""}{" "}
                      {items.length === 1 && !query.hasNextPage ? "item" : "items"}
                    </span>
                    <button
                      type="button"
                      className={styles.clearFiltersBtn}
                      onClick={clearFilters}
                      data-testid="clear-filters"
                    >
                      Clear filters
                    </button>
                  </div>
                ) : null}

                {query.isPending ? <Loading label="Loading your items…" /> : null}
                {query.isError ? (
                  <ErrorState
                    title="Could not load the library"
                    message={errorMessage(query.error)}
                    onRetry={() => void query.refetch()}
                  />
                ) : null}

                {query.isSuccess && items.length === 0 && showStarters ? (
                  <EmptyState title="Start with a template">
                    <StarterPicker />
                    <a
                      href="/welcome"
                      onClick={linkClick("/welcome")}
                      className={styles.welcomeStarterCard}
                      data-testid="welcome-starter-link"
                    >
                      <span className={styles.welcomeStarterHead}>
                        <span className={styles.welcomeStarterTitle}>
                          Welcome to {config.brand_name?.trim() || "NuDocs Hub"}
                        </span>
                        <span className={styles.welcomeStarterBadge}>Sample · Read-only</span>
                      </span>
                      <span className={styles.welcomeStarterSub}>
                        Explore an interactive sample artifact to see how reports, comments, and private
                        sharing work.
                      </span>
                    </a>
                    <a
                      href="/getting-started"
                      onClick={linkClick("/getting-started")}
                      className={styles.inlineLink}
                    >
                      Connect Claude, ChatGPT, or another AI
                    </a>
                  </EmptyState>
                ) : null}

                {query.isSuccess && items.length === 0 && hasActiveFilter && !showStarters ? (
                  <EmptyState title="No matching items">
                    <p>No item you can see matches your current search or filters.</p>
                    <p>
                      <ActionButton
                        label="Clear filters"
                        variant="secondary"
                        size="sm"
                        onPress={clearFilters}
                        data-testid="clear-filters"
                      />
                    </p>
                  </EmptyState>
                ) : null}

                {items.length > 0 ? (
                  <div className={styles.dashboardSection}>
                    {showLibraryCollectionsStrip ? (
                      <div className={styles.sectionHeader}>
                        <h2 className={styles.sectionHeading}>All artifacts</h2>
                      </div>
                    ) : null}
                    {viewMode === "grid" ? (
                      <div className={styles.libraryGrid} data-testid="library-grid">
                        {items.map((item) => {
                          const openComments = item.comments?.open_threads ?? 0;
                          const orgLink = item.link.mode === "organisation";
                          const isCopied = copiedId === item.id;
                          const ownerInfo = ownerDisplayInfo(item, user.id);
                          return (
                            <article
                              key={item.id}
                              className={styles.gridCard}
                              data-testid="library-card"
                              data-item-id={item.id}
                            >
                              <a
                                href={itemPath(item.id)}
                                onClick={linkClick(itemPath(item.id))}
                                className={styles.gridCardPreview}
                                aria-label={`Open ${item.title}`}
                                tabIndex={-1}
                              >
                                <GridCardCover item={item} />
                              </a>
                              <div className={styles.gridCardBody}>
                                <div className={styles.gridCardHead}>
                                  <a
                                    href={itemPath(item.id)}
                                    onClick={linkClick(itemPath(item.id))}
                                    className={styles.gridCardTitle}
                                  >
                                    {item.title}
                                  </a>
                                </div>
                                {item.data_class !== "working" ||
                                reviewStatusBadge(item) !== null ||
                                orgLink ||
                                openComments > 0 ? (
                                  <div className={styles.gridCardBadges}>
                                    <DataClassExceptionBadge dataClass={item.data_class} />
                                    <ReviewPill item={item} />
                                    {orgLink ? (
                                      <span
                                        className={styles.quietTag}
                                        title={`Anyone at ${config.org_name} with the link can access`}
                                        data-testid="org-link-indicator"
                                      >
                                        Org link
                                      </span>
                                    ) : null}
                                    {openComments > 0 ? (
                                      <a
                                        href={itemPath(item.id, null, { panel: "comments" })}
                                        onClick={linkClick(itemPath(item.id, null, { panel: "comments" }))}
                                        className={styles.commentTag}
                                        title={`${openComments} open ${openComments === 1 ? "comment thread" : "comment threads"}`}
                                        data-testid="open-comments-indicator"
                                      >
                                        <DottedCommentIcon width={12} height={12} />
                                        {openComments}
                                      </a>
                                    ) : null}
                                  </div>
                                ) : null}
                                {item.collections && item.collections.length > 0 ? (
                                  <div className={styles.rowCollections}>
                                    {item.collections.map((c) => (
                                      <Tag key={c.id} size="sm" variant="neutral">
                                        {c.name}
                                      </Tag>
                                    ))}
                                  </div>
                                ) : null}
                                <div className={styles.gridCardFooter}>
                                  <div className={styles.gridCardMeta}>
                                    <span>{KIND_LABEL[item.kind]}</span>
                                    <span aria-hidden="true">·</span>
                                    <span title={ownerInfo.tooltip}>{ownerInfo.label}</span>
                                    <span aria-hidden="true">·</span>
                                    <Time iso={item.updated_at} relative />
                                  </div>
                                  <button
                                    type="button"
                                    className={`${styles.cardCopyLinkButton} ${isCopied ? styles.copyLinkCopied : ""}`}
                                    aria-label={`Copy link to ${item.title}`}
                                    onClick={() => void handleCopyLink(item)}
                                    data-testid="card-copy-link"
                                  >
                                    {isCopied ? "Copied" : "Copy link"}
                                  </button>
                                </div>
                              </div>
                            </article>
                          );
                        })}
                      </div>
                    ) : (
                      <div className={table.card}>
                        <div className={table.scroll}>
                          <table className={table.table} data-testid="library-table">
                            <thead>
                              <tr>
                                <th
                                  className={`${table.th} ${styles.titleCol}`}
                                  aria-sort={ariaSortFor("title")}
                                >
                                  <button
                                    type="button"
                                    className={`${styles.sortButton} ${sortKey === "title" ? styles.sortButtonActive : ""}`}
                                    onClick={() => handleSort("title")}
                                    data-testid="sort-title"
                                  >
                                    Title
                                    <SortChevron active={sortKey === "title"} dir={sortDir} />
                                  </button>
                                </th>
                                <th
                                  className={`${table.th} ${styles.kindCol} ${styles.hideMobile}`}
                                  aria-sort={ariaSortFor("kind")}
                                >
                                  <button
                                    type="button"
                                    className={`${styles.sortButton} ${sortKey === "kind" ? styles.sortButtonActive : ""}`}
                                    onClick={() => handleSort("kind")}
                                    data-testid="sort-kind"
                                  >
                                    Kind
                                    <SortChevron active={sortKey === "kind"} dir={sortDir} />
                                  </button>
                                </th>
                                <th className={`${table.th} ${styles.ownerCol} ${styles.hideMobile}`}>
                                  Owner
                                </th>
                                <th
                                  className={`${table.th} ${styles.updatedCol} ${styles.hideMobile}`}
                                  aria-sort={ariaSortFor("updated_at")}
                                >
                                  <button
                                    type="button"
                                    className={`${styles.sortButton} ${sortKey === "updated_at" ? styles.sortButtonActive : ""}`}
                                    onClick={() => handleSort("updated_at")}
                                    data-testid="sort-updated"
                                  >
                                    Last updated
                                    <SortChevron active={sortKey === "updated_at"} dir={sortDir} />
                                  </button>
                                </th>
                                <th className={`${table.th} ${styles.roleCol} ${styles.hideMobile}`}>
                                  Your role
                                </th>
                                <th className={`${table.th} ${styles.actionsCol} ${styles.hideMobile}`}>
                                  <span className={styles.visuallyHidden}>Actions</span>
                                </th>
                              </tr>
                            </thead>
                            <tbody>
                              {items.map((item) => {
                                const openComments = item.comments?.open_threads ?? 0;
                                const orgLink = item.link.mode === "organisation";
                                const isCopied = copiedId === item.id;
                                const ownerInfo = ownerDisplayInfo(item, user.id);
                                return (
                                  <tr
                                    key={item.id}
                                    className={`${table.row} ${styles.libraryRow}`}
                                    data-testid="library-row"
                                    data-item-id={item.id}
                                  >
                                    <td className={table.td}>
                                      <div className={styles.titleCellWrap}>
                                        <RowMiniThumbnail item={item} />
                                        <div className={styles.titleContent}>
                                          <div className={styles.titleLine}>
                                            <a
                                              href={itemPath(item.id)}
                                              onClick={linkClick(itemPath(item.id))}
                                              className={table.rowLink}
                                            >
                                              {item.title}
                                            </a>
                                            <DataClassExceptionBadge dataClass={item.data_class} />
                                            <ReviewPill item={item} />
                                            {orgLink ? (
                                              <span
                                                className={styles.quietTag}
                                                title={`Anyone at ${config.org_name} with the link can access`}
                                                data-testid="org-link-indicator"
                                              >
                                                Org link
                                              </span>
                                            ) : null}
                                            {openComments > 0 ? (
                                              <a
                                                href={itemPath(item.id, null, { panel: "comments" })}
                                                onClick={linkClick(
                                                  itemPath(item.id, null, { panel: "comments" }),
                                                )}
                                                className={styles.commentTag}
                                                title={`${openComments} open ${openComments === 1 ? "comment thread" : "comment threads"}`}
                                                data-testid="open-comments-indicator"
                                              >
                                                <DottedCommentIcon width={12} height={12} />
                                                {openComments}
                                              </a>
                                            ) : null}
                                          </div>
                                          {item.collections && item.collections.length > 0 ? (
                                            <div className={styles.rowCollections}>
                                              {item.collections.map((c) => (
                                                <Tag key={c.id} size="sm" variant="neutral">
                                                  {c.name}
                                                </Tag>
                                              ))}
                                            </div>
                                          ) : null}
                                          {isMobile ? (
                                            <div className={styles.mobileRowMeta}>
                                              <span>{KIND_LABEL[item.kind]}</span>
                                              <span aria-hidden="true">·</span>
                                              <span>{ownerInfo.label}</span>
                                              <span aria-hidden="true">·</span>
                                              <Time iso={item.updated_at} relative />
                                              {item.role !== "owner" ? (
                                                <>
                                                  <span aria-hidden="true">·</span>
                                                  <span>{ROLE_LABEL[item.role]}</span>
                                                </>
                                              ) : null}
                                            </div>
                                          ) : null}
                                        </div>
                                      </div>
                                    </td>
                                    <td
                                      className={`${table.td} ${table.nowrap} ${styles.monoCell} ${styles.hideMobile}`}
                                    >
                                      {KIND_LABEL[item.kind]}
                                    </td>
                                    <td
                                      className={`${table.td} ${table.nowrap} ${ownerInfo.isSelf ? styles.mutedMetaCell : styles.secondaryCell} ${styles.hideMobile}`}
                                      data-testid="owner-cell"
                                    >
                                      <span title={ownerInfo.tooltip}>{ownerInfo.label}</span>
                                    </td>
                                    <td
                                      className={`${table.td} ${table.nowrap} ${styles.monoCell} ${styles.hideMobile}`}
                                    >
                                      <Time iso={item.updated_at} relative />
                                    </td>
                                    <td
                                      className={`${table.td} ${table.nowrap} ${styles.hideMobile}`}
                                      data-testid="role-cell"
                                    >
                                      {item.role === "owner" ? (
                                        <span className={styles.mutedMetaText}>{ROLE_LABEL[item.role]}</span>
                                      ) : (
                                        <span className={styles.quietTag} data-testid="role-badge">
                                          {ROLE_LABEL[item.role]}
                                        </span>
                                      )}
                                    </td>
                                    <td className={`${table.td} ${styles.actionsCol} ${styles.hideMobile}`}>
                                      <button
                                        type="button"
                                        className={`${styles.copyLinkButton} ${isCopied ? styles.copyLinkCopied : ""}`}
                                        aria-label={`Copy link to ${item.title}`}
                                        onClick={() => void handleCopyLink(item)}
                                        data-testid="row-copy-link"
                                      >
                                        {isCopied ? "Copied" : "Copy link"}
                                      </button>
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    )}
                  </div>
                ) : null}

                {query.hasNextPage ? (
                  <div className={styles.more}>
                    <ActionButton
                      label={query.isFetchingNextPage ? "Loading…" : "Load more"}
                      variant="secondary"
                      isDisabled={query.isFetchingNextPage}
                      onPress={() => void query.fetchNextPage()}
                    />
                  </div>
                ) : null}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
