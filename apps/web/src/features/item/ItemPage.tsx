import type { CommentAnchor } from "@artifact-hub/sandbox/client";
import { useQueryClient } from "@tanstack/react-query";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ApiError, downloadUrl, errorMessage } from "../../api/client";
import type { Item, Version } from "../../api/types";
import { api } from "../../app/api";
import { type ItemPanel, itemPath, linkClick, navigate } from "../../app/router";
import { useSignedIn } from "../../app/session";
import { AccountMenu } from "../../components/AccountMenu";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import {
  DottedClockIcon,
  DottedCommentIcon,
  NutrientSymbolIcon,
  ShareOutIcon,
  SidebarPanelIcon,
} from "../../components/icons/NutrientIcons";
import { ErrorState, Loading, NotFoundPage } from "../../components/states";
import { Time } from "../../components/Time";
import { InlineAlert, LockIcon } from "../../components/ui";
import { commentsTabTitle } from "../../lib/comments";
import { DATA_CLASS_LABEL, KIND_LABEL, ROLE_LABEL } from "../../lib/format";
import type { PassageStatus } from "../../lib/passages";
import { toastSuccess } from "../../lib/toasts";
import { useDocumentTitle } from "../../lib/useDocumentTitle";
import { OriginalTemplate } from "../templates/ReviewedTemplates";
import { TemplateDialog } from "../templates/TemplateDialog";
import { ActivityPanel } from "./ActivityPanel";
import { ApprovalsPanel, approvalPillSummaryFromCounts, useApprovalsController } from "./ApprovalsPanel";
import { CommentsPanel, useComments } from "./CommentsPanel";
import { FilesPanel } from "./FilesPanel";
import { ItemCollectionsRow } from "./ItemCollectionsRow";
import styles from "./ItemPage.module.css";
import { usePageAccessMemory } from "./PageAccessPanel";
import { PagePermissionsDialog } from "./PagePermissionsDialog";
import { PresenceBar, useItemPresence } from "./PresenceBar";
import {
  canEdit,
  clearDeniedItemCaches,
  getApprovalNotFoundSeq,
  invalidateItem,
  isOwner,
  itemKeys,
  markItemDeniedFlag,
  useApprovalSummary,
  useApprovals,
  useFilesExistence,
  useItem,
  useVersions,
} from "./queries";
import { RenameDialog } from "./RenameDialog";
import { ItemLinkDialog, type ShareTab, SharingDialog } from "./SharingDialog";
import { ShortcutsDialog } from "./ShortcutsDialog";
import { useItemShortcuts } from "./useItemShortcuts";
import { VersionsPanel } from "./VersionsPanel";
import type { CommentDisplay, CommentSidebar, HtmlRenderInfo } from "./viewers/types";
import { Viewer } from "./viewers/Viewer";

export function ItemPage({
  itemId,
  versionId,
  initialPanel,
}: {
  itemId: string;
  versionId: string | null;
  initialPanel?: ItemPanel;
}) {
  // A 404 that a read of Page access or Approvals met closes the item by itself, whatever the
  // page's own reads answer after it (round 2 of the final review). Evict cached item data
  // once closed so any quick SPA revisit must confirm fresh access via `GET /api/items/:id`.
  const queryClient = useQueryClient();
  const [gone, setGone] = useState(false);
  const itemQuery = useItem(itemId, !gone);
  const versionsQuery = useVersions(itemId, !gone);
  const close = useCallback(() => {
    markItemDeniedFlag(itemId);
    setGone(true);
  }, [itemId]);
  useEffect(() => {
    if (gone) clearDeniedItemCaches(queryClient, itemId);
  }, [gone, queryClient, itemId]);
  // When the initial settled parallel /versions load is one publish behind GET /items/:id,
  // reconcile the history list once so History catches up while the viewer keeps rendering. Wait
  // until both initial fetches settle (not warm cache data) before marking the check done, and
  // leave later Refresh / PageAccess flows to manage their own reads (P16).
  const [initialPairChecked, setInitialPairChecked] = useState(false);
  const [reconcilingInitialVersions, setReconcilingInitialVersions] = useState(false);
  const [confirmedPinned, setConfirmedPinned] = useState<Version | null>(null);
  const [itemSettledOnMount, setItemSettledOnMount] = useState(
    () => !itemQuery.isPlaceholderData && itemQuery.status === "success" && itemQuery.fetchStatus === "idle",
  );
  useEffect(() => {
    if (
      !itemSettledOnMount &&
      !itemQuery.isPlaceholderData &&
      itemQuery.status === "success" &&
      itemQuery.fetchStatus === "idle"
    ) {
      setItemSettledOnMount(true);
    }
  }, [itemSettledOnMount, itemQuery.isPlaceholderData, itemQuery.status, itemQuery.fetchStatus]);
  const authoritativeItem = !itemQuery.isPlaceholderData ? itemQuery.data?.item : undefined;
  const authoritativeVersionId = authoritativeItem?.current_version_id ?? null;
  const matchedPinnedVersion = versionId
    ? versionsQuery.data?.versions.find((v) => v.id === versionId)
    : undefined;
  useEffect(() => {
    if (!versionId || !authoritativeItem) return;
    if (matchedPinnedVersion) {
      setConfirmedPinned((prev) =>
        prev?.id === matchedPinnedVersion.id && prev.size === matchedPinnedVersion.size
          ? prev
          : matchedPinnedVersion,
      );
      return;
    }
    if (authoritativeItem.current_version_id === versionId) {
      setConfirmedPinned((prev) =>
        prev?.id === versionId
          ? prev
          : {
              id: authoritativeItem.current_version_id,
              item_id: authoritativeItem.id,
              number: authoritativeItem.current_version_number,
              author: authoritativeItem.owner,
              agent: null,
              message: null,
              created_at: authoritativeItem.updated_at,
              size: null,
              sha256: null,
            },
      );
    }
  }, [versionId, authoritativeItem, matchedPinnedVersion]);
  const versionsLoaded = Boolean(versionsQuery.data);
  const currentInVersions =
    Boolean(authoritativeVersionId) &&
    Boolean(versionsQuery.data?.versions.some((v) => v.id === authoritativeVersionId));
  const initialPairSettled =
    !itemQuery.isPlaceholderData &&
    itemQuery.status === "success" &&
    itemQuery.fetchStatus === "idle" &&
    versionsQuery.status === "success" &&
    versionsQuery.fetchStatus === "idle" &&
    Boolean(authoritativeVersionId) &&
    versionsLoaded;
  const refetchVersions = versionsQuery.refetch;
  useEffect(() => {
    if (initialPairChecked || !initialPairSettled) return;
    setInitialPairChecked(true);
    if (!currentInVersions) {
      setReconcilingInitialVersions(true);
      void refetchVersions().finally(() => setReconcilingInitialVersions(false));
    }
  }, [initialPairChecked, initialPairSettled, currentInVersions, refetchVersions]);
  useDocumentTitle(authoritativeItem?.title);

  if (gone) {
    return (
      <div className={styles.statePage}>
        <NotFoundPage />
      </div>
    );
  }
  const notFound = (e: unknown) => e instanceof ApiError && e.isNotFound;
  if (itemQuery.isError && (notFound(itemQuery.error) || !itemQuery.data || itemQuery.isPlaceholderData)) {
    if (notFound(itemQuery.error)) {
      return (
        <div className={styles.statePage}>
          <NotFoundPage />
        </div>
      );
    }
    return (
      <div className={styles.statePage}>
        <ErrorState
          title="Could not load this item"
          message={errorMessage(itemQuery.error)}
          onRetry={() => {
            void itemQuery.refetch();
            if (
              versionsQuery.isError ||
              (versionsQuery.isPending && !versionsQuery.data && versionsQuery.fetchStatus === "idle")
            ) {
              void versionsQuery.refetch();
            }
          }}
        />
      </div>
    );
  }
  if (itemQuery.isPending) {
    return (
      <div className={styles.statePage}>
        <Loading label="Loading the item…" />
      </div>
    );
  }
  if (versionsQuery.isError && notFound(versionsQuery.error)) {
    return (
      <div className={styles.statePage}>
        <NotFoundPage />
      </div>
    );
  }
  const item = itemQuery.data.item;
  const versionsPending =
    versionsQuery.isPending && !versionsQuery.data && versionsQuery.fetchStatus !== "idle";
  const versionsError =
    versionsQuery.isError && !versionsQuery.data
      ? versionsQuery.error
      : versionsQuery.isPending && !versionsQuery.data && versionsQuery.fetchStatus === "idle"
        ? new Error("Version history was not loaded.")
        : null;
  const pinnedFallback = confirmedPinned?.id === versionId ? confirmedPinned : undefined;
  const needsVersionLookup = Boolean(versionId && versionId !== item.current_version_id && !pinnedFallback);
  const pinnedMissingFromHistory =
    needsVersionLookup &&
    Boolean(versionsQuery.data) &&
    !versionsQuery.data?.versions.some((v) => v.id === versionId);
  const needsInitialReconcile = initialPairSettled && !initialPairChecked && !currentInVersions;
  const pinnedMissingFromReconcilingHistory =
    pinnedMissingFromHistory &&
    (reconcilingInitialVersions ||
      needsInitialReconcile ||
      (!initialPairChecked &&
        !versionsQuery.isError &&
        (itemQuery.fetchStatus !== "idle" || versionsQuery.fetchStatus !== "idle")));
  if (needsVersionLookup && (versionsPending || pinnedMissingFromReconcilingHistory)) {
    return (
      <div className={styles.statePage}>
        <Loading label="Loading versions…" />
      </div>
    );
  }
  if (
    needsVersionLookup &&
    (Boolean(versionsError) || (pinnedMissingFromHistory && (versionsQuery.isError || !currentInVersions)))
  ) {
    return (
      <div className={styles.statePage}>
        <ErrorState
          title="Could not load the versions"
          message={
            versionsError
              ? errorMessage(versionsError)
              : versionsQuery.isError
                ? errorMessage(versionsQuery.error)
                : "Could not confirm whether that version exists. Try again."
          }
          onRetry={() => void versionsQuery.refetch()}
        />
      </div>
    );
  }
  const refreshError = itemQuery.isError
    ? itemQuery.error
    : versionsQuery.isError && (versionsQuery.data || Boolean(pinnedFallback))
      ? versionsQuery.error
      : null;
  // On a warm return visit where cached item metadata is stale and history does not yet confirm
  // the current version, defer mounting a fallback viewer until revalidation settles so we do not
  // open an outdated version and immediately replace it.
  const staleUnconfirmedFallback =
    !itemSettledOnMount && !currentInVersions && itemQuery.fetchStatus === "fetching";
  return (
    <ItemView
      item={item}
      itemConfirming={itemQuery.isPlaceholderData || staleUnconfirmedFallback}
      versions={versionsQuery.data?.versions ?? []}
      versionsPending={versionsPending}
      versionsError={versionsError}
      versionId={versionId}
      pinnedFallback={pinnedFallback}
      initialPanel={initialPanel}
      refreshError={refreshError}
      onNotFound={close}
      onRetryVersions={() => void versionsQuery.refetch()}
      onRetryRefresh={() => {
        void itemQuery.refetch();
        void versionsQuery.refetch();
      }}
    />
  );
}

type DrawerMode = "closed" | "history" | "comments";
type HistoryTab = "versions" | "activity" | "files";

function ItemView({
  item,
  itemConfirming,
  versions,
  versionsPending,
  versionsError,
  versionId,
  pinnedFallback,
  initialPanel,
  refreshError,
  onNotFound,
  onRetryVersions,
  onRetryRefresh,
}: {
  item: Item;
  /** True while rendering cached Library/Dashboard placeholder data before GET /api/items/:id settles. */
  itemConfirming: boolean;
  versions: Version[];
  versionsPending: boolean;
  versionsError: unknown;
  versionId: string | null;
  pinnedFallback?: Version;
  initialPanel?: ItemPanel;
  refreshError: unknown;
  /** Closes the item: a read of Page access was answered 404. */
  onNotFound: () => void;
  onRetryVersions: () => void;
  onRetryRefresh: () => void;
}) {
  const { config, user } = useSignedIn();
  const fullPageRef = useRef<HTMLDivElement>(null);
  const topBarRef = useRef<HTMLElement>(null);
  const titleMenuWrapRef = useRef<HTMLDivElement>(null);
  const titleTriggerRef = useRef<HTMLButtonElement>(null);
  const approvalsWrapRef = useRef<HTMLDivElement>(null);
  const approvalsTriggerRef = useRef<HTMLButtonElement>(null);
  const approvalsPopoverRef = useRef<HTMLDivElement>(null);

  const [drawerMode, setDrawerMode] = useState<DrawerMode>(
    initialPanel === "comments" ? "comments" : "closed",
  );
  const [historyTab, setHistoryTab] = useState<HistoryTab>("versions");
  const [titleMenuOpen, setTitleMenuOpen] = useState(false);
  const [approvalsOpen, setApprovalsOpen] = useState(false);
  const [htmlRenderInfo, setHtmlRenderInfo] = useState<HtmlRenderInfo | null>(null);
  const [commentableVersion, setCommentableVersion] = useState<string | null>(null);
  const [commentDisplay, setCommentDisplay] = useState<CommentDisplay>("shown");
  // While the Comments sidebar is open: the thread selected there (and on the page), a new
  // comment started from the page, and the threads whose passage the page could not find.
  const [pageFocus, setPageFocus] = useState<CommentSidebar["focus"]>(null);
  const [pageDraft, setPageDraft] = useState<CommentAnchor | null>(null);
  const [missingPassages, setMissingPassages] = useState<ReadonlySet<string>>(() => new Set());
  const [passageStatuses, setPassageStatuses] = useState<ReadonlyMap<string, PassageStatus>>(() => new Map());
  const focusThread = useCallback((threadId: string | null, reveal = false) => {
    setPageFocus(threadId ? { threadId, reveal } : null);
  }, []);
  const startPageDraft = useCallback((anchor: CommentAnchor) => {
    setPageFocus(null);
    setPageDraft(anchor);
  }, []);

  const queryClient = useQueryClient();

  // Share dialog (owners: People & Org + External guests) & unified Page Permissions dialog (HTML).
  const [sharingTab, setSharingTab] = useState<ShareTab | null>(null);
  const [pagePermissionsOpen, setPagePermissionsOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [templateVersion, setTemplateVersion] = useState<string | null>(null);
  const [originalOpen, setOriginalOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deletePending, setDeletePending] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const anyModalOpen =
    sharingTab !== null ||
    pagePermissionsOpen ||
    shortcutsOpen ||
    renaming ||
    deleting ||
    templateVersion !== null ||
    originalOpen;

  // Listed once the Comments sidebar is first opened on this page (after item confirmation: C49),
  // and kept while toggling panels.
  const [commentsOpened, setCommentsOpened] = useState(initialPanel === "comments");
  const commentsQuery = useComments(item.id, !itemConfirming && commentsOpened);
  // Page access memory outlives the Page Permissions dialog so reads & writes finish across closes.
  const pageAccess = usePageAccessMemory(item, onNotFound);

  // Publish live top bar height (`--item-topbar-height`) and popover offset (`--item-popover-top`,
  // clearing any sticky `[data-testid="viewer-notice"]` banner below the bar) while keeping
  // `--hub-header-height: 0px` inside `.workspace`.
  useLayoutEffect(() => {
    const pageEl = fullPageRef.current;
    const barEl = topBarRef.current;
    if (!pageEl || !barEl) return;
    let observedNotice: Element | null = null;
    const resizeObserver = typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => sync()) : null;
    const sync = () => {
      const barRect = barEl.getBoundingClientRect();
      const height = Math.ceil(barRect.height);
      pageEl.style.setProperty("--item-topbar-height", `${height}px`);
      const noticeEl = pageEl.querySelector('[data-testid="viewer-notice"]');
      if (noticeEl !== observedNotice) {
        if (observedNotice && resizeObserver) resizeObserver.unobserve(observedNotice);
        observedNotice = noticeEl;
        if (observedNotice && resizeObserver) resizeObserver.observe(observedNotice);
      }
      const noticeBottom = noticeEl ? Math.ceil(noticeEl.getBoundingClientRect().bottom) : 0;
      const popoverTop = Math.max(Math.ceil(barRect.bottom), noticeBottom) + 7;
      pageEl.style.setProperty("--item-popover-top", `${popoverTop}px`);
    };
    sync();
    resizeObserver?.observe(barEl);
    const mutationObserver = typeof MutationObserver !== "undefined" ? new MutationObserver(sync) : null;
    mutationObserver?.observe(pageEl, { childList: true, subtree: true });
    window.addEventListener("resize", sync);
    return () => {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
      window.removeEventListener("resize", sync);
    };
  }, []);

  // Dismiss the More actions ('···') menu on click-outside, Escape, or iframe focus (window blur).
  useEffect(() => {
    if (!titleMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (titleMenuWrapRef.current?.contains(e.target as Node)) return;
      setTitleMenuOpen(false);
    };
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as Node | null;
      if (!target || target === document.body || titleMenuWrapRef.current?.contains(target)) return;
      setTitleMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || anyModalOpen) return;
      const active = document.activeElement;
      if (active && active !== document.body && !titleMenuWrapRef.current?.contains(active)) return;
      e.preventDefault();
      e.stopPropagation();
      setTitleMenuOpen(false);
      titleTriggerRef.current?.focus({ preventScroll: true });
    };
    let blurTimer: number | undefined;
    let blurRaf: number | undefined;
    const cancelBlurCheck = () => {
      if (blurTimer !== undefined) {
        window.clearTimeout(blurTimer);
        blurTimer = undefined;
      }
      if (blurRaf !== undefined) {
        window.cancelAnimationFrame(blurRaf);
        blurRaf = undefined;
      }
    };
    const onWindowBlur = () => {
      // Only dismiss when focus moved into an embedded artifact iframe (not on tab/app switches,
      // so unsaved inputs such as a new collection name stay intact). In Firefox, activeElement
      // updates to the HTMLIFrameElement after the synchronous blur event finishes, so re-check
      // on the next task and animation frame.
      if (document.activeElement instanceof HTMLIFrameElement) {
        setTitleMenuOpen(false);
        return;
      }
      cancelBlurCheck();
      blurTimer = window.setTimeout(() => {
        blurTimer = undefined;
        if (document.activeElement instanceof HTMLIFrameElement) {
          setTitleMenuOpen(false);
          return;
        }
        blurRaf = window.requestAnimationFrame(() => {
          blurRaf = undefined;
          if (document.activeElement instanceof HTMLIFrameElement) {
            setTitleMenuOpen(false);
          }
        });
      }, 0);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("focusin", onFocusIn);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("focus", cancelBlurCheck);
    return () => {
      cancelBlurCheck();
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("focusin", onFocusIn);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onWindowBlur);
      window.removeEventListener("focus", cancelBlurCheck);
    };
  }, [titleMenuOpen, anyModalOpen]);

  // Dismiss the docked Approvals popover on click-outside, focus leaving to another control,
  // Escape (when foreground), or iframe focus (window blur) without losing drafts or errors.
  useEffect(() => {
    if (!approvalsOpen) return;
    if (!approvalsWrapRef.current?.contains(document.activeElement)) {
      approvalsPopoverRef.current?.focus({ preventScroll: true });
    }
    const onPointerDown = (e: MouseEvent) => {
      if (approvalsWrapRef.current?.contains(e.target as Node)) return;
      setApprovalsOpen(false);
    };
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as Node | null;
      if (!target || target === document.body || approvalsWrapRef.current?.contains(target)) return;
      setApprovalsOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || anyModalOpen) return;
      const active = document.activeElement;
      if (active && active !== document.body && !approvalsWrapRef.current?.contains(active)) return;
      e.preventDefault();
      e.stopPropagation();
      setApprovalsOpen(false);
      (approvalsTriggerRef.current ?? titleTriggerRef.current)?.focus({ preventScroll: true });
    };
    let blurTimer: number | undefined;
    let blurRaf: number | undefined;
    const cancelBlurCheck = () => {
      if (blurTimer !== undefined) {
        window.clearTimeout(blurTimer);
        blurTimer = undefined;
      }
      if (blurRaf !== undefined) {
        window.cancelAnimationFrame(blurRaf);
        blurRaf = undefined;
      }
    };
    const onWindowBlur = () => {
      // In Firefox, document.activeElement updates to the HTMLIFrameElement after the synchronous
      // blur event finishes, so re-check on the next task and animation frame.
      if (document.activeElement instanceof HTMLIFrameElement) {
        setApprovalsOpen(false);
        return;
      }
      cancelBlurCheck();
      blurTimer = window.setTimeout(() => {
        blurTimer = undefined;
        if (document.activeElement instanceof HTMLIFrameElement) {
          setApprovalsOpen(false);
          return;
        }
        blurRaf = window.requestAnimationFrame(() => {
          blurRaf = undefined;
          if (document.activeElement instanceof HTMLIFrameElement) {
            setApprovalsOpen(false);
          }
        });
      }, 0);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("focusin", onFocusIn);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("focus", cancelBlurCheck);
    return () => {
      cancelBlurCheck();
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("focusin", onFocusIn);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onWindowBlur);
      window.removeEventListener("focus", cancelBlurCheck);
    };
  }, [approvalsOpen, anyModalOpen]);

  const fallbackCurrent = useMemo<Version | undefined>(
    () =>
      item.current_version_id
        ? {
            id: item.current_version_id,
            item_id: item.id,
            number: item.current_version_number,
            author: item.owner,
            agent: null,
            message: null,
            created_at: item.updated_at,
            size: null,
            sha256: null,
          }
        : undefined,
    [item.current_version_id, item.current_version_number, item.id, item.owner, item.updated_at],
  );
  // Always fall back to the authoritative current version on `item` whenever version history is
  // still loading, failed, or one publish behind, so the viewer never drops to "no versions".
  const current = versions.find((v) => v.id === item.current_version_id) ?? fallbackCurrent;
  const requested = versionId
    ? (versions.find((v) => v.id === versionId) ??
      (versionId === item.current_version_id ? current : pinnedFallback))
    : undefined;
  const shown = requested ?? current;
  const isPinnedOldVersion = Boolean(requested && requested.id !== item.current_version_id);
  const hasPageComments = shown?.id === commentableVersion;
  const owner = isOwner(item);
  const firstVersion =
    config.template_catalog && owner && item.kind === "html" ? versions.find((v) => v.number === 1) : null;
  const editable = canEdit(item);
  const presenceViewers = useItemPresence(
    item.id,
    "viewing",
    !itemConfirming && config.features?.presence !== false,
  );
  const otherPresenceViewers = useMemo(
    () =>
      presenceViewers
        .filter((v) => v.userId !== user.id)
        .sort((a, b) => {
          if (a.mode !== b.mode) return a.mode === "editing" ? -1 : 1;
          return (a.name || a.email).localeCompare(b.name || b.email);
        }),
    [presenceViewers, user.id],
  );
  const otherEditorsCount = otherPresenceViewers.filter((v) => v.mode === "editing").length;
  const latestNumber = Math.max(item.current_version_number, ...versions.map((v) => v.number));

  const waitingApprovalCount =
    item.kind === "html" && item.capabilities?.can_approve
      ? item.capabilities.declared.filter((name) => item.capabilities?.status[name] === "not_approved").length
      : 0;
  const openThreads = item.comments?.open_threads ?? 0;
  const chromeOpen = drawerMode !== "closed";
  const isCommentsMode = drawerMode === "comments";
  useEffect(() => {
    if (!isCommentsMode) {
      setPageFocus(null);
      setPageDraft(null);
    }
  }, [isCommentsMode]);
  // A different version shows different passages: what was missing is not known yet.
  const shownId = shown?.id;
  useEffect(() => {
    if (shownId !== undefined) setMissingPassages(new Set());
  }, [shownId]);
  const commentSidebar = useMemo<CommentSidebar | undefined>(
    () =>
      isCommentsMode
        ? { focus: pageFocus, draft: pageDraft, onFocus: focusThread, onDraft: startPageDraft }
        : undefined,
    [focusThread, isCommentsMode, pageDraft, pageFocus, startPageDraft],
  );
  const shownVersionId = shown?.id ?? item.current_version_id ?? undefined;
  const shownVersionNumber = shown?.number ?? item.current_version_number;
  // Load lightweight version-scoped approval counts on item open (no review notes or joins);
  // load full reviewer rows only when the docked Approvals popover opens.
  const approvalSummaryEnabled = !itemConfirming && Boolean(shownVersionId);
  const approvalSummaryQuery = useApprovalSummary(
    item.id,
    shownVersionId,
    approvalSummaryEnabled && !approvalsOpen,
    user.id,
  );
  const approvalsQuery = useApprovals(
    item.id,
    shownVersionId,
    approvalSummaryEnabled && approvalsOpen,
    user.id,
  );
  // Snapshot the live-404 sequence when entering this (item, version) visit so neither a cached 404
  // from a prior visit nor a cancelled retry restoring that cached 404 can close the item prematurely.
  const approvalsVisitKey = `${item.id}:${shownVersionId ?? ""}`;
  const lastApprovalsVisitKeyRef = useRef(approvalsVisitKey);
  const visitStartNotFoundSeqRef = useRef(getApprovalNotFoundSeq(item.id, shownVersionId));
  if (lastApprovalsVisitKeyRef.current !== approvalsVisitKey) {
    lastApprovalsVisitKeyRef.current = approvalsVisitKey;
    visitStartNotFoundSeqRef.current = getApprovalNotFoundSeq(item.id, shownVersionId);
  }
  const currentNotFoundSeq = getApprovalNotFoundSeq(item.id, shownVersionId);
  // Close the item immediately if an approvals read actually returned 404 during this visit
  // (access revoked or item deleted), matching Page access.
  useEffect(() => {
    const sawLive404 = currentNotFoundSeq > visitStartNotFoundSeqRef.current;
    const summary404 =
      approvalSummaryQuery.fetchStatus === "idle" &&
      approvalSummaryQuery.isError &&
      approvalSummaryQuery.error instanceof ApiError &&
      approvalSummaryQuery.error.isNotFound;
    const detail404 =
      approvalsQuery.fetchStatus === "idle" &&
      approvalsQuery.isError &&
      approvalsQuery.error instanceof ApiError &&
      approvalsQuery.error.isNotFound;
    if (sawLive404 && (summary404 || detail404)) {
      onNotFound();
    }
  }, [
    currentNotFoundSeq,
    approvalSummaryQuery.fetchStatus,
    approvalSummaryQuery.isError,
    approvalSummaryQuery.error,
    approvalsQuery.fetchStatus,
    approvalsQuery.isError,
    approvalsQuery.error,
    onNotFound,
  ]);
  const approvalsOpenRef = useRef(approvalsOpen);
  approvalsOpenRef.current = approvalsOpen;
  const approvalSummaryIsStaleRef = useRef(approvalSummaryQuery.isStale);
  approvalSummaryIsStaleRef.current = approvalSummaryQuery.isStale;
  const approvalSummaryFetchStatusRef = useRef(approvalSummaryQuery.fetchStatus);
  approvalSummaryFetchStatusRef.current = approvalSummaryQuery.fetchStatus;
  const refetchApprovalSummaryRef = useRef(approvalSummaryQuery.refetch);
  refetchApprovalSummaryRef.current = approvalSummaryQuery.refetch;
  const approvalsIsStaleRef = useRef(approvalsQuery.isStale);
  approvalsIsStaleRef.current = approvalsQuery.isStale;
  const approvalsFetchStatusRef = useRef(approvalsQuery.fetchStatus);
  approvalsFetchStatusRef.current = approvalsQuery.fetchStatus;
  const approvalsSettledBeforeRef = useRef(false);
  approvalsSettledBeforeRef.current = approvalsQuery.dataUpdatedAt > 0 || approvalsQuery.errorUpdatedAt > 0;
  const refetchApprovalsRef = useRef(approvalsQuery.refetch);
  refetchApprovalsRef.current = approvalsQuery.refetch;
  const prevApprovalsOpen = useRef(false);
  useEffect(() => {
    const justOpened = approvalsOpen && !prevApprovalsOpen.current;
    const justClosed = !approvalsOpen && prevApprovalsOpen.current;
    prevApprovalsOpen.current = approvalsOpen;
    if (justClosed) {
      // Cancel any in-flight detail read from the closed opening so reopening immediately starts a
      // fresh request rather than silently reusing a stale read started before close.
      void queryClient.cancelQueries({ queryKey: itemKeys.approvals(item.id, shownVersionId), exact: true });
      return;
    }
    if (justOpened && approvalSummaryEnabled && approvalsSettledBeforeRef.current) {
      void refetchApprovalsRef.current({ cancelRefetch: true });
    }
  }, [approvalsOpen, approvalSummaryEnabled, queryClient, item.id, shownVersionId]);
  useEffect(() => {
    if (!approvalSummaryEnabled) return;
    const revalidateIfStale = () => {
      if (document.visibilityState === "hidden") return;
      if (approvalsOpenRef.current) {
        if (approvalsIsStaleRef.current && approvalsFetchStatusRef.current === "idle") {
          void refetchApprovalsRef.current();
        }
      } else if (approvalSummaryIsStaleRef.current && approvalSummaryFetchStatusRef.current === "idle") {
        void refetchApprovalSummaryRef.current();
      }
    };
    window.addEventListener("focus", revalidateIfStale);
    document.addEventListener("visibilitychange", revalidateIfStale);
    return () => {
      window.removeEventListener("focus", revalidateIfStale);
      document.removeEventListener("visibilitychange", revalidateIfStale);
    };
  }, [approvalSummaryEnabled]);
  const approvalsController = useApprovalsController(
    item.id,
    shownVersionId,
    shownVersionNumber,
    user.id,
    editable,
  );
  // Both `useApprovalSummary` and `useApprovals` commit their freshest sequence-ordered summary
  // into the shared `approvalSummary` cache, so the pill never rolls back to stale detail rows.
  const latestApprovalSummary = approvalSummaryQuery.data?.summary ?? approvalsQuery.data?.summary;
  const approvalsRowsOutdated = Boolean(
    approvalsQuery.data &&
      latestApprovalSummary &&
      (latestApprovalSummary.revision !== undefined && approvalsQuery.data.summary.revision !== undefined
        ? approvalsQuery.data.summary.revision < latestApprovalSummary.revision
        : approvalsQuery.data.summary.pending !== latestApprovalSummary.pending ||
          approvalsQuery.data.summary.approved !== latestApprovalSummary.approved ||
          approvalsQuery.data.summary.changes_requested !== latestApprovalSummary.changes_requested ||
          Boolean(approvalsQuery.data.summary.pending_for_me) !==
            Boolean(latestApprovalSummary.pending_for_me)),
  );
  const approvalsLoadFailed =
    (approvalSummaryQuery.isError || (approvalsOpen && approvalsQuery.isError)) && !latestApprovalSummary;
  const approvalsRefreshFailed =
    Boolean(latestApprovalSummary) &&
    (approvalSummaryQuery.isError || (approvalsOpen && approvalsQuery.isError));
  const approvalPill = useMemo(
    () => approvalPillSummaryFromCounts(latestApprovalSummary, editable, approvalsLoadFailed),
    [latestApprovalSummary, editable, approvalsLoadFailed],
  );
  const isHistoryMode = drawerMode === "history";
  const tabIdPrefix = useId();
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});

  // Hide the Files tab on HTML items only after confirming they neither declare/approve `files`
  // nor hold stored files (bounded `limit=1` probe); keep a route to FilesPanel's error/retry UI if
  // the lookup fails.
  const declaresOrApprovedFiles =
    item.kind === "html" &&
    Boolean(item.capabilities?.declared.includes("files") || item.capabilities?.approved.includes("files"));
  const filesProbe = useFilesExistence(
    item.id,
    !itemConfirming &&
      item.kind === "html" &&
      editable &&
      !declaresOrApprovedFiles &&
      (isHistoryMode || titleMenuOpen),
  );
  const hasStoredFiles = Boolean(filesProbe.data?.files.length);
  const showFilesTab =
    declaresOrApprovedFiles ||
    hasStoredFiles ||
    filesProbe.isError ||
    (historyTab === "files" && filesProbe.fetchStatus !== "idle");

  const historyTabs: readonly HistoryTab[] = useMemo(
    () => (showFilesTab ? (["versions", "activity", "files"] as const) : (["versions", "activity"] as const)),
    [showFilesTab],
  );
  const activeHistoryTab: HistoryTab = historyTab === "files" && !showFilesTab ? "versions" : historyTab;
  useEffect(() => {
    if (historyTab === "files" && !showFilesTab) {
      setHistoryTab("versions");
    }
  }, [historyTab, showFilesTab]);

  const handleTabKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
      let nextIndex: number | null = null;
      if (e.key === "ArrowRight") nextIndex = (currentIndex + 1) % historyTabs.length;
      else if (e.key === "ArrowLeft")
        nextIndex = (currentIndex - 1 + historyTabs.length) % historyTabs.length;
      else if (e.key === "Home") nextIndex = 0;
      else if (e.key === "End") nextIndex = historyTabs.length - 1;
      if (nextIndex === null) return;
      e.preventDefault();
      const nextKey = historyTabs[nextIndex];
      if (!nextKey) return;
      setHistoryTab(nextKey);
      tabRefs.current[nextKey]?.focus();
    },
    [historyTabs],
  );

  const openHistory = useCallback((nextTab: HistoryTab = "versions") => {
    setHistoryTab(nextTab);
    setDrawerMode("history");
  }, []);

  const toggleHistory = useCallback(() => {
    if (drawerMode === "history") {
      setDrawerMode("closed");
    } else {
      setHistoryTab("versions");
      setDrawerMode("history");
    }
  }, [drawerMode]);

  const openCommentsSidebar = useCallback(() => {
    setCommentsOpened(true);
    setDrawerMode("comments");
  }, []);

  const toggleComments = useCallback(() => {
    if (drawerMode === "comments") {
      setDrawerMode("closed");
    } else {
      setCommentsOpened(true);
      setDrawerMode("comments");
    }
  }, [drawerMode]);

  const openShareDialog = useCallback((initialTab: ShareTab = "people") => {
    setTitleMenuOpen(false);
    setApprovalsOpen(false);
    setSharingTab(initialTab);
  }, []);

  const openPagePermissions = useCallback(() => {
    setTitleMenuOpen(false);
    setApprovalsOpen(false);
    setPagePermissionsOpen(true);
  }, []);

  const toggleShortcuts = useCallback(() => setShortcutsOpen((open) => !open), []);
  const closeShortcuts = useCallback(() => setShortcutsOpen(false), []);

  useItemShortcuts({
    enabled: !itemConfirming,
    canShare: owner,
    shortcutsOpen,
    onToggleChrome: toggleHistory,
    onOpenComments: openCommentsSidebar,
    onOpenShare: () => openShareDialog("people"),
    onToggleShortcuts: toggleShortcuts,
    onCloseShortcuts: closeShortcuts,
  });

  useEffect(() => {
    if (!chromeOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
      if (
        sharingTab !== null ||
        pagePermissionsOpen ||
        renaming ||
        deleting ||
        shortcutsOpen ||
        titleMenuOpen ||
        approvalsOpen
      ) {
        return;
      }
      if (document.querySelector('[role="dialog"], [data-testid="confirm-dialog"]')) return;
      setDrawerMode("closed");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    chromeOpen,
    sharingTab,
    pagePermissionsOpen,
    renaming,
    deleting,
    shortcutsOpen,
    titleMenuOpen,
    approvalsOpen,
  ]);

  const remove = async () => {
    setDeletePending(true);
    setDeleteError(null);
    try {
      await api.deleteItem(item.id);
      queryClient.removeQueries({ queryKey: ["item", item.id] });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["items"] }),
        queryClient.invalidateQueries({ queryKey: ["dashboard"] }),
      ]);
      toastSuccess(`Deleted “${item.title}”`);
      navigate("/");
    } catch (err) {
      setDeleteError(errorMessage(err));
      setDeletePending(false);
    }
  };

  const missingPinnedVersion =
    Boolean(versionId && !requested) &&
    !versionsPending &&
    !versionsError &&
    (!item.current_version_id || versions.some((v) => v.id === item.current_version_id));
  const hasTopBanners = missingPinnedVersion || isPinnedOldVersion || Boolean(refreshError);

  return (
    <div ref={fullPageRef} className={styles.fullPage} data-testid="item-fullscreen">
      <header ref={topBarRef} className={styles.topBar}>
        <div
          className={styles.topBarInner}
          role="toolbar"
          aria-label="Artifact controls"
          data-testid="chrome-pill"
        >
          <div className={styles.topBarLeft}>
            <a
              href="/"
              onClick={linkClick("/")}
              className={styles.homeLink}
              aria-label="Back to Home"
              title="Back to Home"
              data-testid="item-back-to-library"
            >
              <NutrientSymbolIcon size={18} className={styles.homeLogo} />
            </a>
            <span className={styles.barDivider} aria-hidden="true" />
            <div className={styles.titleGroup}>
              <span className={styles.titleText} data-testid="item-title" title={item.title}>
                {item.title}
              </span>
              {item.data_class !== "working" ? (
                <span
                  role="img"
                  className={styles.lockBadge}
                  title={DATA_CLASS_LABEL[item.data_class]}
                  aria-label={DATA_CLASS_LABEL[item.data_class]}
                  data-testid="data-class-badge"
                >
                  <LockIcon aria-hidden="true" />
                </span>
              ) : null}
              {!isPinnedOldVersion && shown ? (
                <span className={styles.versionChip} data-testid="version-chip">
                  v{shown.number}
                </span>
              ) : null}
            </div>

            <div ref={titleMenuWrapRef} className={styles.titleMenuWrap}>
              <button
                ref={titleTriggerRef}
                type="button"
                className={styles.moreButton}
                disabled={itemConfirming}
                aria-label={
                  waitingApprovalCount > 0
                    ? `More actions (${waitingApprovalCount} page permissions waiting)`
                    : otherEditorsCount > 0
                      ? `More actions (${otherEditorsCount} other ${otherEditorsCount === 1 ? "person" : "people"} editing)`
                      : otherPresenceViewers.length > 0
                        ? `More actions (${otherPresenceViewers.length} other ${otherPresenceViewers.length === 1 ? "person" : "people"} active)`
                        : "More actions"
                }
                title="More actions"
                aria-expanded={titleMenuOpen}
                aria-haspopup="dialog"
                data-testid="title-menu-trigger"
                onClick={() => {
                  setApprovalsOpen(false);
                  setTitleMenuOpen((open) => !open);
                }}
              >
                <span aria-hidden="true">···</span>
                {waitingApprovalCount > 0 ? (
                  <span className={styles.moreWarnDot} aria-hidden="true" />
                ) : otherPresenceViewers.length > 0 ? (
                  <span
                    className={`${styles.morePresenceDot} ${otherEditorsCount > 0 ? styles.morePresenceDotEditing : ""}`}
                    data-testid="more-presence-dot"
                    aria-hidden="true"
                  />
                ) : null}
              </button>

              {titleMenuOpen ? (
                <div
                  className={styles.titleMenu}
                  role="dialog"
                  aria-label="More actions"
                  data-testid="title-menu"
                >
                  <div className={styles.titleMenuMeta}>
                    <div className={styles.titleMenuMetaPrimary}>
                      <span>{KIND_LABEL[item.kind]}</span>
                      <span aria-hidden="true">·</span>
                      <span>by {item.owner.name || item.owner.email}</span>
                      {shown ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>v{shown.number}</span>
                        </>
                      ) : null}
                      <span aria-hidden="true">·</span>
                      <span>{DATA_CLASS_LABEL[item.data_class]}</span>
                    </div>
                    <div className={styles.titleMenuMetaSub}>
                      Updated <Time iso={item.updated_at} /> · {ROLE_LABEL[item.role]}
                    </div>
                  </div>

                  <div className={styles.titleMenuCollections}>
                    <ItemCollectionsRow
                      itemId={item.id}
                      assigned={item.collections ?? []}
                      editable={editable}
                    />
                  </div>

                  {otherPresenceViewers.length > 0 ? (
                    <div className={styles.titleMenuPresence} data-testid="title-menu-presence">
                      <div className={styles.titleMenuPresenceLabel}>Active now</div>
                      <ul className={styles.titleMenuPresenceList}>
                        {otherPresenceViewers.map((v) => (
                          <li key={v.userId} className={styles.titleMenuPresenceRow}>
                            <span className={styles.titleMenuPresenceName}>{v.name || v.email}</span>
                            <span
                              className={`${styles.titleMenuPresenceMode} ${v.mode === "editing" ? styles.titleMenuPresenceEditing : ""}`}
                            >
                              {v.mode === "editing" ? "Editing" : "Viewing"}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : null}

                  <hr className={styles.titleMenuDivider} />

                  <div className={styles.titleMenuGroup}>
                    {editable ? (
                      <button
                        type="button"
                        className={styles.titleMenuItem}
                        data-testid="title-menu-rename"
                        onClick={() => {
                          setTitleMenuOpen(false);
                          setRenaming(true);
                        }}
                      >
                        Rename
                      </button>
                    ) : null}
                    {shown ? (
                      <a
                        href={downloadUrl(item.id, shown.id)}
                        className={styles.titleMenuItem}
                        data-testid="download-original"
                        onClick={() => setTitleMenuOpen(false)}
                      >
                        Download original
                      </a>
                    ) : null}
                    {config.template_drafts && owner && item.kind === "html" && shown && !itemConfirming ? (
                      <button
                        type="button"
                        className={styles.titleMenuItem}
                        onClick={() => {
                          setTitleMenuOpen(false);
                          setTemplateVersion(shown.id);
                        }}
                      >
                        Publish as template
                      </button>
                    ) : null}
                    {firstVersion?.sha256 &&
                    firstVersion.message?.startsWith("From template ") &&
                    !itemConfirming ? (
                      <button
                        type="button"
                        className={styles.titleMenuItem}
                        onClick={() => {
                          setTitleMenuOpen(false);
                          setOriginalOpen(true);
                        }}
                      >
                        Share original template
                      </button>
                    ) : null}
                    {showFilesTab && editable ? (
                      <button
                        type="button"
                        className={styles.titleMenuItem}
                        onClick={() => {
                          setTitleMenuOpen(false);
                          openHistory("files");
                        }}
                      >
                        Files
                      </button>
                    ) : null}
                    {item.kind === "html" ? (
                      <button
                        type="button"
                        className={styles.titleMenuItem}
                        data-testid="title-menu-page-access"
                        onClick={() => {
                          setTitleMenuOpen(false);
                          openPagePermissions();
                        }}
                      >
                        <span>Page permissions</span>
                        {waitingApprovalCount > 0 ? (
                          <span className={styles.menuBadgeWarn}>{waitingApprovalCount}</span>
                        ) : null}
                      </button>
                    ) : null}
                    {!approvalPill.visible && shownVersionId ? (
                      <button
                        type="button"
                        className={styles.titleMenuItem}
                        data-testid="title-menu-approvals"
                        onClick={() => {
                          setTitleMenuOpen(false);
                          setApprovalsOpen(true);
                        }}
                      >
                        Approvals
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={styles.titleMenuItem}
                      onClick={() => {
                        setTitleMenuOpen(false);
                        setShortcutsOpen(true);
                      }}
                    >
                      <span>Keyboard shortcuts</span>
                      <kbd className={styles.menuKbd}>?</kbd>
                    </button>
                  </div>

                  {owner ? (
                    <>
                      <hr className={styles.titleMenuDivider} />
                      <div className={styles.titleMenuGroup}>
                        <button
                          type="button"
                          className={`${styles.titleMenuItem} ${styles.titleMenuDanger}`}
                          onClick={() => {
                            setTitleMenuOpen(false);
                            setDeleteError(null);
                            setDeleting(true);
                          }}
                        >
                          Delete
                        </button>
                      </div>
                    </>
                  ) : null}
                </div>
              ) : null}
            </div>

            {isPinnedOldVersion && requested ? (
              <a
                href={itemPath(item.id)}
                onClick={linkClick(itemPath(item.id))}
                className={styles.pinnedLatestPill}
                data-testid="pinned-latest-link"
              >
                Viewing v{requested.number} · Latest
              </a>
            ) : null}
          </div>

          <div className={styles.topBarRight}>
            {waitingApprovalCount > 0 ? (
              <button
                type="button"
                className={`${styles.barButton} ${styles.barWarn}`}
                data-testid="pill-page-access"
                onClick={openPagePermissions}
              >
                Page permissions ({waitingApprovalCount})
              </button>
            ) : null}
            {!itemConfirming && (approvalPill.visible || approvalsOpen) ? (
              <div ref={approvalsWrapRef} className={styles.approvalsWrap}>
                {approvalPill.visible ? (
                  <button
                    ref={approvalsTriggerRef}
                    type="button"
                    className={`${styles.barButton} ${styles.approvalsPill} ${
                      approvalPill.tone === "action"
                        ? styles.barApprovalAction
                        : approvalPill.tone === "approved"
                          ? styles.barApprovalApproved
                          : approvalPill.tone === "warning"
                            ? styles.barApprovalWarn
                            : approvalPill.tone === "pending"
                              ? styles.barApprovalPending
                              : styles.barSecondary
                    } ${approvalsOpen ? styles.barButtonActive : ""}`}
                    aria-expanded={approvalsOpen}
                    aria-haspopup="dialog"
                    title={
                      approvalsRefreshFailed
                        ? "Could not refresh approvals — showing last-known status"
                        : undefined
                    }
                    data-testid="pill-approvals"
                    data-approval-tone={approvalPill.tone}
                    data-approval-stale={approvalsRefreshFailed ? "true" : undefined}
                    onClick={() => {
                      setTitleMenuOpen(false);
                      setApprovalsOpen((open) => !open);
                    }}
                  >
                    <span className={styles.approvalsPillText}>{approvalPill.label}</span>
                  </button>
                ) : null}
                {approvalsOpen ? (
                  <div
                    ref={approvalsPopoverRef}
                    tabIndex={-1}
                    className={styles.approvalsPopover}
                    role="dialog"
                    aria-label="Version approvals"
                    data-testid="approvals-popover"
                  >
                    <ApprovalsPanel
                      item={item}
                      shown={shown}
                      query={approvalsQuery}
                      controller={approvalsController}
                      docked
                      rowsOutdated={approvalsRowsOutdated}
                    />
                  </div>
                ) : null}
              </div>
            ) : null}
            {presenceViewers.length > 1 ? (
              <div className={styles.presenceSlot}>
                <PresenceBar viewers={presenceViewers} currentUserId={user.id} />
              </div>
            ) : null}

            <button
              type="button"
              className={`${styles.barButton} ${isHistoryMode ? styles.barButtonActive : ""}`}
              disabled={itemConfirming}
              aria-expanded={isHistoryMode}
              data-testid="toggle-chrome"
              onClick={toggleHistory}
            >
              <DottedClockIcon size={16} className={styles.barIcon} />
              <span className={styles.barLabel}>History</span>
            </button>

            <button
              type="button"
              className={`${styles.barButton} ${isCommentsMode ? styles.barButtonActive : ""}`}
              disabled={itemConfirming}
              aria-expanded={isCommentsMode}
              aria-label={commentsTabTitle(item.comments)}
              data-testid="pill-comments"
              onClick={toggleComments}
            >
              <DottedCommentIcon size={16} className={styles.barIcon} />
              <span className={styles.barLabel}>Comments</span>
              {openThreads > 0 ? <span className={styles.barCount}>{openThreads}</span> : null}
            </button>

            <span className={styles.barDivider} aria-hidden="true" />
            <button
              type="button"
              className={`${styles.barButton} ${styles.barPrimary}`}
              disabled={itemConfirming}
              aria-label={owner ? "Share" : "Copy link"}
              data-testid={owner ? "pill-share" : "pill-copy-link"}
              onClick={() => openShareDialog("people")}
            >
              <ShareOutIcon size={14} className={styles.barPrimaryIcon} />
              <span className={styles.barPrimaryLabel}>{owner ? "Share" : "Copy link"}</span>
            </button>
            <AccountMenu compact />
          </div>
        </div>
      </header>

      {hasTopBanners ? (
        <div className={styles.topBanners}>
          {missingPinnedVersion ? (
            <InlineAlert
              arrangement="multi"
              variant="warning"
              title="That version does not exist"
              description="Showing the current version instead."
              actionLabel="Go to the current version"
              onAction={() => navigate(itemPath(item.id), { replace: true })}
            />
          ) : null}
          {isPinnedOldVersion && requested ? (
            <div className={styles.versionBanner} data-testid="version-banner">
              <span>
                You are viewing version {requested.number} of {latestNumber}.
              </span>
              <a href={itemPath(item.id)} onClick={linkClick(itemPath(item.id))}>
                Back to the current version
              </a>
            </div>
          ) : null}
          {refreshError ? (
            <div data-testid="page-refresh-error">
              <InlineAlert
                arrangement="multi"
                variant="warning"
                title="Could not refresh this page"
                description={`${errorMessage(refreshError)} What is shown may be out of date.`}
                actionLabel="Try again"
                onAction={onRetryRefresh}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      <div className={styles.workspace}>
        <div className={styles.viewerSlot}>
          {itemConfirming ? (
            <div className={styles.statePage}>
              <Loading label="Loading the item…" />
            </div>
          ) : shown ? (
            <Viewer
              item={item}
              version={shown}
              config={config}
              onHtmlRenderChange={item.kind === "html" ? setHtmlRenderInfo : undefined}
              modalOpen={sharingTab !== null || pagePermissionsOpen || renaming}
              htmlComments={
                item.kind === "html"
                  ? {
                      drawerOpen: chromeOpen,
                      display: commentDisplay,
                      onDisplayChange: setCommentDisplay,
                      onReadyChange: setCommentableVersion,
                      sidebar: commentSidebar,
                      onMissingChange: setMissingPassages,
                      onPassagesChange: setPassageStatuses,
                    }
                  : undefined
              }
              onItemChanged={() => void invalidateItem(queryClient, item.id)}
            />
          ) : (
            <div className={styles.statePage}>
              <ErrorState message="This item has no versions." />
            </div>
          )}
        </div>

        {!itemConfirming && chromeOpen ? (
          <aside
            className={styles.drawer}
            aria-label={isCommentsMode ? "Artifact comments" : "Artifact history"}
            data-testid="chrome-drawer"
          >
            <div className={styles.drawerTopBar}>
              <div className={styles.drawerTitleGroup}>
                {isCommentsMode ? (
                  <DottedCommentIcon size={16} className={styles.drawerIcon} />
                ) : (
                  <DottedClockIcon size={16} className={styles.drawerIcon} />
                )}
                <h2 className={styles.drawerHeading}>{isCommentsMode ? "Comments" : "History"}</h2>
              </div>
              <div className={styles.drawerTopRight}>
                <button
                  type="button"
                  className={styles.drawerCloseBtn}
                  aria-label={isCommentsMode ? "Close comments" : "Close history"}
                  title="Close panel"
                  data-testid="close-chrome"
                  onClick={() => setDrawerMode("closed")}
                >
                  <SidebarPanelIcon side="right" size={18} />
                </button>
              </div>
            </div>

            <div className={styles.drawerBody}>
              {isCommentsMode ? (
                <CommentsPanel
                  item={item}
                  versions={versions}
                  versionsError={versionsError}
                  onRetryVersions={onRetryVersions}
                  shown={shown}
                  query={commentsQuery}
                  onShowOnPage={hasPageComments ? (thread) => focusThread(thread.id, true) : undefined}
                  page={
                    hasPageComments
                      ? {
                          focusedThreadId: pageFocus?.threadId ?? null,
                          missing: missingPassages,
                          passages: passageStatuses,
                          draft: pageDraft,
                          onFocus: focusThread,
                          onDraftDone: () => setPageDraft(null),
                        }
                      : undefined
                  }
                />
              ) : (
                <>
                  <div className={styles.metaQuiet}>
                    <span data-testid="item-role">
                      Your role <strong>{ROLE_LABEL[item.role]}</strong>
                    </span>
                  </div>
                  {!owner ? (
                    <p className={styles.metaQuietNote}>
                      Only the owner can change sharing, see activity, or delete it.
                    </p>
                  ) : null}

                  <section
                    className={styles.panels}
                    aria-label={showFilesTab ? "Versions, activity and files" : "Versions and activity"}
                  >
                    <div role="tablist" aria-label="History sections" className={styles.tabList}>
                      {historyTabs.map((key, index) => {
                        const selected = activeHistoryTab === key;
                        const tabElId = `${tabIdPrefix}-tab-${key}`;
                        const panelElId = `${tabIdPrefix}-panel-${key}`;
                        return (
                          <button
                            key={key}
                            ref={(el) => {
                              tabRefs.current[key] = el;
                            }}
                            type="button"
                            role="tab"
                            id={tabElId}
                            aria-selected={selected}
                            aria-controls={panelElId}
                            tabIndex={selected ? 0 : -1}
                            className={`${styles.tabButton} ${selected ? styles.tabButtonActive : ""}`}
                            onClick={() => setHistoryTab(key)}
                            onKeyDown={(e) => handleTabKeyDown(e, index)}
                          >
                            {key === "versions"
                              ? versionsPending || versionsError
                                ? "Versions"
                                : `Versions (${versions.length})`
                              : key === "activity"
                                ? "Activity"
                                : "Files"}
                          </button>
                        );
                      })}
                    </div>

                    <div
                      role="tabpanel"
                      id={`${tabIdPrefix}-panel-${activeHistoryTab}`}
                      aria-labelledby={`${tabIdPrefix}-tab-${activeHistoryTab}`}
                      className={styles.panel}
                    >
                      {activeHistoryTab === "versions" ? (
                        versionsPending ? (
                          <Loading label="Loading versions…" />
                        ) : versionsError ? (
                          <ErrorState
                            title="Could not load the versions"
                            message={errorMessage(versionsError)}
                            onRetry={onRetryVersions}
                          />
                        ) : (
                          <VersionsPanel item={item} versions={versions} shownId={shown?.id ?? ""} />
                        )
                      ) : activeHistoryTab === "activity" ? (
                        owner ? (
                          <ActivityPanel itemId={item.id} versions={versions} />
                        ) : (
                          <p className={styles.muted}>
                            Only the owner can see who opened and changed this item.
                          </p>
                        )
                      ) : activeHistoryTab === "files" && showFilesTab ? (
                        editable ? (
                          <FilesPanel item={item} />
                        ) : (
                          <p className={styles.muted} data-testid="files-editors-only">
                            Only editors and the owner can see and manage files saved by this page.
                          </p>
                        )
                      ) : null}
                    </div>
                  </section>
                </>
              )}
            </div>
          </aside>
        ) : null}
      </div>

      {sharingTab !== null && !itemConfirming ? (
        owner ? (
          <SharingDialog item={item} initialTab={sharingTab} onClose={() => setSharingTab(null)} />
        ) : (
          <ItemLinkDialog item={item} onClose={() => setSharingTab(null)} />
        )
      ) : null}
      {pagePermissionsOpen && item.kind === "html" ? (
        <PagePermissionsDialog
          item={item}
          versions={versions}
          pageAccess={pageAccess}
          htmlRenderInfo={htmlRenderInfo}
          onItemChanged={() => void invalidateItem(queryClient, item.id)}
          onClose={() => setPagePermissionsOpen(false)}
        />
      ) : null}
      {shortcutsOpen ? <ShortcutsDialog canShare={owner} onClose={() => setShortcutsOpen(false)} /> : null}
      {originalOpen && firstVersion?.sha256 ? (
        <OriginalTemplate
          key={item.id}
          digest={firstVersion.sha256}
          credit={firstVersion.message}
          onClose={() => setOriginalOpen(false)}
        />
      ) : null}
      {templateVersion && owner ? (
        <TemplateDialog
          key={user.id + item.id + templateVersion}
          source={{ item_id: item.id, version_id: templateVersion }}
          onClose={() => setTemplateVersion(null)}
        />
      ) : null}
      {renaming ? (
        <RenameDialog item={item} onNotFound={onNotFound} onClose={() => setRenaming(false)} />
      ) : null}
      {deleting ? (
        <ConfirmDialog
          title={`Delete “${item.title}”?`}
          confirmLabel="Delete item"
          danger
          isPending={deletePending}
          error={deleteError}
          onConfirm={() => void remove()}
          onCancel={() => setDeleting(false)}
        >
          <p>
            “{item.title}” and{" "}
            {versionsPending ||
            versionsError ||
            (Boolean(item.current_version_id) && !versions.some((v) => v.id === item.current_version_id))
              ? "all its versions"
              : `all ${versions.length} ${versions.length === 1 ? "version" : "versions"}`}{" "}
            will be deleted for everyone it is shared with. Links to it will stop working. This cannot be
            undone.
          </p>
        </ConfirmDialog>
      ) : null}
    </div>
  );
}
