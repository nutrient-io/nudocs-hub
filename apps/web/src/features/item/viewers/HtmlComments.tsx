import type {
  CommentAnchor,
  CommentPoint,
  CommentTransport,
  HtmlCommentAnchor,
  PassageRange,
} from "@artifact-hub/sandbox/client";
import { useQuery } from "@tanstack/react-query";
import { type CSSProperties, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ApiError } from "../../../api/client";
import type { Item, Version } from "../../../api/types";
import { api } from "../../../app/api";
import { getUserInitials } from "../../../components/AccountMenu";
import {
  DockMoveIcon,
  DottedCommentIcon,
  DottedEyeIcon,
  DottedPinIcon,
  SelectCursorIcon,
} from "../../../components/icons/NutrientIcons";
import { Tip } from "../../../components/Tip";
import { XIcon } from "../../../components/ui";
import { COMMENT_ACTIVITY_POLL_MS } from "../../../lib/comments";
import { type PagePin, pagePins } from "../../../lib/passages";
import { NewThread, PageCommentThread } from "../CommentsPanel";
import { itemKeys } from "../queries";
import styles from "./HtmlComments.module.css";
import type { CommentDisplay, HtmlCommentControls } from "./types";

type Point = Omit<CommentPoint, "index">;
type DockPosition = "bottom" | "left";
type SelectionDraft = { anchor: HtmlCommentAnchor; x: number; y: number };
type Popover = { key: string; point?: Point } & (
  | { kind: "draft"; anchor: CommentAnchor }
  | { kind: "thread"; anchor: CommentAnchor | PassageRange; reveal?: boolean }
);
/** An agent's mark for a 24px marker: a robot head, drawn for that size. */
function AgentMark() {
  return (
    <svg width="11" height="11" viewBox="0 0 13 13" fill="none" aria-hidden="true">
      <path d="M6.5 1.2v1.6" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
      <rect x="1.6" y="3.2" width="9.8" height="7.6" rx="2.2" stroke="currentColor" strokeWidth="1.2" />
      <circle cx="4.7" cy="6.8" r="1" fill="currentColor" />
      <circle cx="8.3" cy="6.8" r="1" fill="currentColor" />
    </svg>
  );
}

/** The key of the new comment being written in the sidebar, among the watched anchors. */
const SIDEBAR_DRAFT = "draft-sidebar";

/** Markers that end at the same spot sit side by side, this far apart. */
const MARKER_STEP = 22;

const DOCK_STORAGE_KEY = "ah.dockPosition";
const NO_ANCHORS: PagePin[] = [];
const DISPLAY_OPTIONS = [
  { value: "hidden", shortLabel: "Hide", label: "Hide comment pins" },
  { value: "shown", shortLabel: "Pins", label: "Show comment pins" },
  { value: "highlighted", shortLabel: "Highlight", label: "Highlight commented elements" },
] as const;

function readDockPosition(): DockPosition {
  try {
    return window.localStorage.getItem(DOCK_STORAGE_KEY) === "left" ? "left" : "bottom";
  } catch {
    return "bottom";
  }
}

const pointStyle = (point: Point | undefined) =>
  point ? ({ "--pin-x": `${point.x}px`, "--pin-y": `${point.y}px` } as CSSProperties) : undefined;
const markerStyle = (point: Point, slot: number) =>
  ({ "--pin-x": `${point.x + slot * MARKER_STEP}px`, "--pin-y": `${point.y}px` }) as CSSProperties;

function CommentDisplayControl({
  value,
  onChange,
}: {
  value: CommentDisplay;
  onChange(value: CommentDisplay): void;
}) {
  const name = useId();
  return (
    <div role="radiogroup" aria-label="Page comment visibility" className={styles.displayControl}>
      {DISPLAY_OPTIONS.map(({ value: option, shortLabel, label }) => (
        <label key={option} className={styles.displayOption} title={label}>
          <input
            type="radio"
            name={name}
            aria-label={label}
            checked={value === option}
            onChange={() => onChange(option)}
          />
          <span className={styles.displayOptionLabel} aria-hidden="true">
            {shortLabel}
          </span>
        </label>
      ))}
    </div>
  );
}

export function HtmlComments({
  transport,
  item,
  version,
  controls,
}: {
  transport: CommentTransport;
  item: Item;
  version: Version;
  controls: HtmlCommentControls;
}) {
  const { drawerOpen, display, onDisplayChange, onReadyChange, sidebar } = controls;
  // With the Comments sidebar open, the page still takes new comments and picks threads, but they
  // open in the sidebar. Any other drawer (History) pauses commenting on the page.
  const blocked = drawerOpen && !sidebar;
  const sidebarRef = useRef(sidebar);
  sidebarRef.current = sidebar;
  const onMissingRef = useRef(controls.onMissingChange);
  onMissingRef.current = controls.onMissingChange;
  const [ready, setReady] = useState(false);
  const [placing, setPlacing] = useState(false);
  const [popover, setPopover] = useState<Popover | null>(null);
  const [selection, setSelection] = useState<SelectionDraft | null>(null);
  const [positions, setPositions] = useState<ReadonlyMap<string, Point | null>>(() => new Map());
  const [dockPosition, setDockPosition] = useState<DockPosition>(readDockPosition);
  const [visibilityOpen, setVisibilityOpen] = useState(false);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const sequence = useRef(0);
  const placement = useRef<number | null>(null);
  const watch = useRef<{ id: number; keys: string[]; passages: boolean }>(null);
  const focusReturn = useRef<HTMLElement | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const dockWrapRef = useRef<HTMLDivElement>(null);
  const drafts = useRef(new Map<string, string>());
  const revealed = useRef<Popover>(null);
  const anchorsByKey = useRef(new Map<string, CommentAnchor | PassageRange>());
  const popoverRef = useRef<HTMLElement>(null);
  // A new comment with text typed in it is not closed by a click elsewhere: Esc or × do that.
  const draftDirty = useRef(false);
  const setDraftDirty = useCallback((dirty: boolean) => {
    draftDirty.current = dirty;
  }, []);
  const dismiss = useCallback(() => {
    if (draftDirty.current) return;
    setPopover(null);
  }, []);

  const query = useQuery({
    queryKey: itemKeys.commentAnchors(item.id, version.id),
    queryFn: ({ signal }) => api.commentAnchors(item.id, version.id, signal),
    enabled: ready,
    refetchInterval: COMMENT_ACTIVITY_POLL_MS,
  });
  const refused =
    query.error instanceof ApiError && (query.error.status === 403 || query.error.status === 404);
  const canComment = !refused && query.data?.can_comment === true;
  const [snapshot, setSnapshot] = useState<{ text: string; revision: number } | null>(null);
  const candidates = refused ? undefined : query.data;
  const inspectPassages = Boolean(candidates?.earlier?.length);
  const { pins, statuses } = useMemo(() => pagePins(candidates, snapshot), [candidates, snapshot]);
  const { onPassagesChange } = controls;
  useEffect(() => {
    if (!inspectPassages) setSnapshot(null);
    onPassagesChange(statuses);
  }, [inspectPassages, onPassagesChange, statuses]);
  useEffect(() => () => onPassagesChange(new Map()), [onPassagesChange]);
  const visiblePins = display === "hidden" ? NO_ANCHORS : pins;
  const shown = refused || (popover?.kind === "draft" && !canComment) ? null : popover;

  const toggleDockPosition = useCallback(() => {
    setDockPosition((prev) => {
      const next: DockPosition = prev === "bottom" ? "left" : "bottom";
      try {
        window.localStorage.setItem(DOCK_STORAGE_KEY, next);
      } catch {
        // Ignore storage errors in restricted contexts.
      }
      return next;
    });
  }, []);

  const stopPlacement = useCallback(() => {
    if (placement.current === null) return;
    placement.current = null;
    setPlacing(false);
    transport.send({ kind: "placement", request: null });
  }, [transport]);

  const startPlacement = useCallback(() => {
    const id = ++sequence.current;
    focusReturn.current = addButton.current;
    setVisibilityOpen(false);
    setSelection(null);
    setPopover(null);
    placement.current = id;
    setPlacing(true);
    transport.send({ kind: "placement", request: id });
  }, [transport]);

  const close = useCallback(() => {
    stopPlacement();
    setPopover(null);
    const trigger = focusReturn.current?.isConnected ? focusReturn.current : addButton.current;
    trigger?.focus({ preventScroll: true });
  }, [stopPlacement]);

  useEffect(
    () =>
      transport.subscribe((event) => {
        if (event.kind === "ready") {
          setReady(true);
        } else if (event.kind === "passages") {
          if (watch.current?.passages) setSnapshot(event);
        } else if (event.kind === "selection") {
          setSelection({ anchor: event.anchor, x: event.x, y: event.y });
        } else if (event.kind === "activate") {
          const key = watch.current?.id === event.request ? watch.current.keys[event.index] : undefined;
          const anchor = key === undefined ? undefined : anchorsByKey.current.get(key);
          if (key === undefined || !anchor || key.startsWith("draft-")) return;
          stopPlacement();
          setSelection(null);
          if (sidebarRef.current) {
            sidebarRef.current.onFocus(key);
            return;
          }
          focusReturn.current = null;
          setPopover((current) => (current?.key === key ? current : { kind: "thread", key, anchor }));
        } else if (event.kind === "selection_cleared") {
          setSelection(null);
        } else if (event.kind === "dismiss") {
          if (sidebarRef.current) sidebarRef.current.onFocus(null);
          else dismiss();
        } else if (event.kind === "missing") {
          const current = watch.current;
          if (current?.id !== event.request) return;
          const missing = new Set<string>();
          for (const index of event.indexes) {
            const key = current.keys[index];
            if (key !== undefined && !key.startsWith("draft-")) missing.add(key);
          }
          onMissingRef.current?.(missing);
        } else if (event.kind === "hover") {
          const current = watch.current;
          if (current?.id !== event.request) return;
          setHoveredKey(event.index === null ? null : (current.keys[event.index] ?? null));
        } else if (event.kind === "positions") {
          const current = watch.current;
          if (current?.id !== event.request) return;
          const points = new Map<string, Point | null>(current.keys.map((key) => [key, null]));
          for (const { index, x, y, bounds, text, plain, location } of event.points) {
            const key = current.keys[index];
            if (key !== undefined) {
              points.set(key, { x, y, bounds, text, plain, location });
            }
          }
          setPositions(points);
        } else if (placement.current === event.request) {
          stopPlacement();
          if (event.kind === "picked" && sidebarRef.current) {
            sidebarRef.current.onDraft(event.anchor);
          } else if (event.kind === "picked") {
            setPopover({
              kind: "draft",
              key: `draft-${event.request}`,
              anchor: event.anchor,
              point: { x: event.x, y: event.y },
            });
          } else {
            close();
          }
        }
      }),
    [close, dismiss, stopPlacement, transport],
  );

  // A click on the app outside the open comment closes it too; markers, pins, the dock and
  // dialogs (a delete confirmation) handle their own clicks.
  const open = shown !== null;
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (!target || popoverRef.current?.contains(target)) return;
      if (
        target.closest(
          '[data-comment-keep], [role="dialog"], [role="alertdialog"], [data-testid="confirm-dialog"]',
        )
      )
        return;
      dismiss();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [dismiss, open]);

  useEffect(() => {
    if (shown?.kind !== "draft") draftDirty.current = false;
  }, [shown]);

  useEffect(() => {
    if (!ready) return;
    onReadyChange(version.id);
    return () => onReadyChange(null);
  }, [onReadyChange, ready, version.id]);

  useEffect(() => {
    // Popovers never show beside an open drawer; the Comments sidebar shows those threads.
    if (drawerOpen || refused) setPopover(null);
    if (blocked || refused) setSelection(null);
    if (blocked || !canComment) stopPlacement();
    if (!canComment) {
      setSelection(null);
      setPopover((current) => (current?.kind === "draft" ? null : current));
    }
  }, [blocked, canComment, drawerOpen, refused, stopPlacement]);

  // Dismiss visibility flyout on click-outside.
  useEffect(() => {
    if (!visibilityOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (dockWrapRef.current?.contains(e.target as Node)) return;
      setVisibilityOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [visibilityOpen]);

  const sidebarDraft = sidebar?.draft ?? null;
  const sidebarFocus = sidebar?.focus ?? null;
  // The thread selected in the sidebar is shown on the page even while pins are hidden, as a
  // thread opened in a popover is.
  const focusedPin = sidebarFocus ? pins.find((p) => p.thread_id === sidebarFocus.threadId) : undefined;
  const locations = useMemo(() => {
    const entries = new Map(visiblePins.map(({ thread_id, anchor }) => [thread_id, anchor]));
    if (shown?.anchor.kind === "passage") {
      // An open popover can outlive its match after a resolution or a page mutation.
      const current = pins.find((p) => p.thread_id === shown.key);
      if (current) entries.set(shown.key, current.anchor);
    } else if (shown) entries.set(shown.key, shown.anchor);
    if (focusedPin) entries.set(focusedPin.thread_id, focusedPin.anchor);
    if (sidebarDraft) entries.set(SIDEBAR_DRAFT, sidebarDraft);
    return [...entries];
  }, [visiblePins, pins, shown, focusedPin, sidebarDraft]);
  // The thread or new comment being looked at: in a popover, or selected in the sidebar.
  const activeKey = shown?.key ?? sidebarFocus?.threadId ?? (sidebarDraft ? SIDEBAR_DRAFT : null);
  const revealedFocus = useRef<typeof sidebarFocus>(null);

  useEffect(() => {
    if (!ready) return;
    if (locations.length === 0) setPositions((current) => (current.size ? new Map() : current));
    const id = ++sequence.current;
    const keys = locations.map(([key]) => key);
    let reveal =
      shown?.kind === "thread" && shown.reveal && revealed.current !== shown ? keys.indexOf(shown.key) : -1;
    if (reveal !== -1) revealed.current = shown;
    if (reveal === -1 && sidebarFocus?.reveal && revealedFocus.current !== sidebarFocus) {
      reveal = keys.indexOf(sidebarFocus.threadId);
      revealedFocus.current = sidebarFocus;
    }
    const active = activeKey === null ? -1 : keys.indexOf(activeKey);
    watch.current = { id, keys, passages: inspectPassages };
    anchorsByKey.current = new Map(locations);
    transport.send({
      kind: "watch",
      request: id,
      passages: inspectPassages,
      anchors: locations.map(([, anchor]) => anchor),
      ...(reveal >= 0 ? { reveal } : {}),
      ...(active >= 0 ? { active } : {}),
    });
  }, [activeKey, locations, ready, shown, sidebarFocus, transport, inspectPassages]);

  // The page keeps blank room after its last line only while the dock sits at the bottom.
  useEffect(() => {
    if (ready) transport.send({ kind: "end_space", on: dockPosition === "bottom" });
  }, [dockPosition, ready, transport]);

  useEffect(() => {
    if (shown?.kind === "thread") closeButton.current?.focus({ preventScroll: true });
  }, [shown]);

  useEffect(() => {
    if (!placing && !shown && !visibilityOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        document.querySelector('[data-testid="confirm-dialog"]')
      )
        return;
      event.preventDefault();
      if (visibilityOpen) {
        setVisibilityOpen(false);
      } else {
        close();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [close, placing, shown, visibilityOpen]);

  if (!ready) return null;
  const measured = shown ? positions.get(shown.key) : undefined;
  const selectedPoint =
    shown?.anchor.kind === "passage" && statuses.get(shown.key) !== "matched"
      ? undefined
      : measured === undefined
        ? shown?.point
        : (measured ?? undefined);
  // In sidebar mode the active thread's element is outlined too, and a new comment's place shows.
  const activePoint = shown ? selectedPoint : activeKey ? (positions.get(activeKey) ?? undefined) : undefined;
  const draftPoint = sidebarDraft ? (positions.get(SIDEBAR_DRAFT) ?? undefined) : undefined;
  const highlights = new Map<string, NonNullable<Point["bounds"]>>();
  const highlightedPoints =
    display === "highlighted" ? visiblePins.map(({ thread_id }) => positions.get(thread_id)) : [];
  for (const bounds of [...highlightedPoints, activePoint].map((point) => point?.bounds)) {
    if (bounds) highlights.set(`${bounds.left}:${bounds.top}:${bounds.width}:${bounds.height}`, bounds);
  }
  const changeDisplay = (value: CommentDisplay) => {
    onDisplayChange(value);
    if (value === "hidden") setPopover((current) => (current?.kind === "thread" ? null : current));
  };
  const showSelectedPin =
    shown && selectedPoint && !visiblePins.some(({ thread_id }) => thread_id === shown.key);
  // Markers that would land on top of each other (passages ending at the same spot) take the
  // next slot to the right.
  const markerSlots = new Map<string, number>();
  const rows: { x: number; y: number; used: number }[] = [];
  const markerKeys = [
    ...visiblePins.map(({ thread_id }) => thread_id),
    ...(showSelectedPin ? [shown.key] : []),
  ];
  for (const key of markerKeys) {
    const point = key === shown?.key ? selectedPoint : positions.get(key);
    if (!point?.text) continue;
    const row = rows.find((r) => Math.abs(r.y - point.y) < 14 && Math.abs(r.x - point.x) < MARKER_STEP);
    if (row) markerSlots.set(key, row.used++);
    else rows.push({ x: point.x, y: point.y, used: 1 });
  }
  const showSelectionPill = canComment && !placing && !blocked && !shown && selection !== null;

  const tipPlacement = dockPosition === "bottom" ? "top" : "right";
  const moveLabel = dockPosition === "bottom" ? "Move toolbar to left side" : "Move toolbar to bottom";

  return (
    <div className={styles.layer} data-comment-display={display}>
      {placing ? (
        <p className={styles.placementHint} role="status">
          Click anywhere on the page to drop a comment pin. Press Esc to cancel.
        </p>
      ) : null}

      {[...highlights].map(([key, { left, top, width, height }]) => (
        <span
          key={key}
          className={styles.highlight}
          style={{ left, top, width, height }}
          aria-hidden="true"
          data-testid="page-comment-highlight"
        />
      ))}

      {visiblePins.map((pin) => {
        const { thread_id, anchor, author, agent } = pin;
        const origin = "version_number" in pin ? ` from v${pin.version_number}` : "";
        const point = positions.get(thread_id);
        if (!point) return null;
        const selected = activeKey === thread_id;
        const open = (event: { currentTarget: HTMLButtonElement }) => {
          if (sidebar) {
            sidebar.onFocus(selected ? null : thread_id);
            return;
          }
          if (selected) {
            close();
            return;
          }
          setSelection(null);
          focusReturn.current = event.currentTarget;
          setPopover({ kind: "thread", key: thread_id, anchor, point });
        };
        // Who started the thread: their initials, or the agent's mark for an agent's thread.
        const by = agent ? agent.name || "an agent" : author ? author.name || author.email : null;
        const initials = author && !agent ? getUserInitials(author.name, author.email) : "";
        const face = initials ? (
          <span className={styles.markerInitials}>{initials}</span>
        ) : agent ? (
          <AgentMark />
        ) : (
          <DottedCommentIcon size={12} />
        );
        if (point.text) {
          // A highlighted passage: a dot at the end of the passage that grows into this marker.
          return (
            <button
              key={thread_id}
              className={styles.marker}
              data-testid="page-comment-marker"
              data-comment-keep
              data-selected={selected || undefined}
              data-expanded={hoveredKey === thread_id || point.plain || undefined}
              style={markerStyle(point, markerSlots.get(thread_id) ?? 0)}
              type="button"
              title={(by ? `Comment by ${by}` : "Comment") + origin}
              aria-label={(by ? `Open comment by ${by}` : "Open comment thread") + origin}
              aria-expanded={selected}
              tabIndex={placing ? -1 : undefined}
              disabled={placing}
              onClick={open}
            >
              {face}
            </button>
          );
        }
        return (
          // An element: the same marker, always grown (no highlight says a comment is here), its
          // pointed corner on the spot that was clicked.
          <button
            key={thread_id}
            className={styles.pin}
            data-testid="page-comment-pin"
            data-comment-keep
            data-selected={selected || undefined}
            style={pointStyle(point)}
            type="button"
            title={by ? `Comment by ${by}` : "Comment"}
            aria-label={by ? `Open comment by ${by}` : "Open comment thread"}
            aria-expanded={selected}
            tabIndex={placing ? -1 : undefined}
            disabled={placing}
            onClick={open}
          >
            {face}
          </button>
        );
      })}

      {draftPoint?.text ? (
        <span className={styles.marker} data-selected style={markerStyle(draftPoint, 0)} aria-hidden="true">
          <DottedCommentIcon size={12} />
        </span>
      ) : draftPoint ? (
        <span className={styles.selectedPin} style={pointStyle(draftPoint)} aria-hidden="true">
          <DottedCommentIcon size={12} />
        </span>
      ) : null}

      {showSelectedPin && selectedPoint?.text ? (
        <span
          className={styles.marker}
          data-selected
          style={markerStyle(selectedPoint, markerSlots.get(shown.key) ?? 0)}
          aria-hidden="true"
        >
          <DottedCommentIcon size={13} />
        </span>
      ) : showSelectedPin ? (
        <span className={styles.selectedPin} style={pointStyle(selectedPoint)} aria-hidden="true">
          <DottedCommentIcon size={12} />
        </span>
      ) : null}

      {showSelectionPill && selection ? (
        <button
          type="button"
          className={styles.selectionPill}
          style={pointStyle({ x: selection.x, y: selection.y })}
          data-testid="selection-comment-pill"
          data-comment-keep
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            const draft = selection;
            setSelection(null);
            // The passage is highlighted from here on; the browser's selection would cover it.
            transport.send({ kind: "clear_selection" });
            if (sidebar) {
              sidebar.onDraft(draft.anchor);
              return;
            }
            setPopover({
              kind: "draft",
              key: `draft-sel-${++sequence.current}`,
              anchor: draft.anchor,
              point: { x: draft.x, y: draft.y },
            });
          }}
        >
          <DottedCommentIcon size={15} className={styles.selectionPillIcon} />
          <span>Add comment</span>
        </button>
      ) : null}

      {shown ? (
        <section
          ref={popoverRef}
          className={styles.popover}
          style={pointStyle(selectedPoint)}
          role="dialog"
          aria-label={shown.kind === "draft" ? "New page comment" : "Page comment thread"}
        >
          <header className={styles.header}>
            <h2>{shown.kind === "draft" ? "New comment" : "Comment thread"}</h2>
            <button
              type="button"
              className={styles.close}
              ref={closeButton}
              aria-label="Close comment"
              onClick={close}
            >
              <XIcon aria-hidden="true" />
            </button>
          </header>
          <div className={styles.content} key={shown.key}>
            {shown.kind === "draft" ? (
              <NewThread
                item={item}
                shown={version}
                anchor={shown.anchor}
                onDirtyChange={setDraftDirty}
                onCreated={(thread) =>
                  setPopover((current) =>
                    current === shown
                      ? {
                          kind: "thread",
                          key: thread.id,
                          anchor: thread.anchor ?? shown.anchor,
                          point: selectedPoint,
                        }
                      : current,
                  )
                }
              />
            ) : (
              <PageCommentThread
                item={item}
                version={version}
                threadId={shown.key}
                passage={statuses.get(shown.key)}
                location={selectedPoint?.location}
                canComment={canComment}
                drafts={drafts.current}
                hideQuote={selectedPoint?.text === true && shown.anchor.kind !== "passage"}
              />
            )}
          </div>
        </section>
      ) : null}

      {!refused ? (
        <div
          ref={dockWrapRef}
          className={styles.dockWrap}
          data-dock={dockPosition}
          data-testid="canvas-dock"
          data-comment-keep
        >
          {visibilityOpen ? (
            <div className={styles.visibilityFlyout} data-testid="dock-visibility-flyout">
              <CommentDisplayControl value={display} onChange={changeDisplay} />
            </div>
          ) : null}

          <div className={styles.dock} role="toolbar" aria-label="Page annotation tools">
            <Tip text="Select text to comment" placement={tipPlacement}>
              <button
                type="button"
                className={`${styles.dockBtn} ${!placing ? styles.dockBtnActive : ""}`}
                aria-label="Select text tool"
                aria-pressed={!placing}
                data-testid="dock-select-tool"
                onClick={() => {
                  setVisibilityOpen(false);
                  stopPlacement();
                }}
              >
                <SelectCursorIcon size={22} />
              </button>
            </Tip>

            {canComment && !blocked ? (
              <Tip text="Drop a comment pin anywhere on the page" placement={tipPlacement}>
                <button
                  ref={addButton}
                  type="button"
                  className={`${styles.dockBtn} ${placing ? styles.dockBtnPinActive : ""}`}
                  aria-label="Add comment on page"
                  aria-pressed={placing}
                  onClick={placing ? close : startPlacement}
                >
                  <DottedPinIcon size={22} />
                </button>
              </Tip>
            ) : null}

            <Tip text={`Comment visibility: ${display}`} placement={tipPlacement}>
              <button
                type="button"
                className={`${styles.dockBtn} ${visibilityOpen ? styles.dockBtnOpen : ""} ${
                  display === "hidden" ? styles.dockBtnDim : ""
                }`}
                aria-label="Page comment visibility options"
                aria-expanded={visibilityOpen}
                data-testid="dock-visibility-toggle"
                onClick={() => setVisibilityOpen((v) => !v)}
              >
                <DottedEyeIcon size={22} />
                {display === "highlighted" ? (
                  <span className={styles.dockAccentDot} aria-hidden="true" />
                ) : null}
              </button>
            </Tip>

            <span className={styles.dockDivider} aria-hidden="true" />

            <Tip text={moveLabel} placement={tipPlacement}>
              <button
                type="button"
                className={styles.dockBtn}
                aria-label={moveLabel}
                data-testid="dock-move-toggle"
                onClick={() => {
                  setVisibilityOpen(false);
                  toggleDockPosition();
                }}
              >
                <DockMoveIcon dock={dockPosition} size={20} />
              </button>
            </Tip>
          </div>
        </div>
      ) : null}
    </div>
  );
}
