import type { CommentAnchor } from "@artifact-hub/sandbox/client";
import type { HubConfig, Item, Render, Version } from "../../../api/types";
import type { PassageStatus } from "../../../lib/passages";

export type HtmlRenderInfo =
  | { status: "loading" }
  | { status: "mounting"; mode: Render["mode"] }
  | { status: "rendered"; mode: Render["mode"]; report: Render["report"] }
  | { status: "cannot-render-static" }
  | { status: "error"; message: string };

export type CommentDisplay = "hidden" | "shown" | "highlighted";

/**
 * The Comments sidebar while it is open: page comments start and open there instead of in
 * popovers, and the sidebar stays open (the page only reports and highlights).
 */
export interface CommentSidebar {
  /** The thread selected in the sidebar; its passage is shown as the active one. */
  focus: { threadId: string; reveal: boolean } | null;
  /** A new comment being written in the sidebar about this place on the page. */
  draft: CommentAnchor | null;
  /** A thread was picked on the page (its highlight, marker or pin), or null for a click elsewhere. */
  onFocus(threadId: string | null): void;
  /** Text was selected or a pin dropped on the page: start a new comment there in the sidebar. */
  onDraft(anchor: CommentAnchor): void;
}

export interface HtmlCommentControls {
  drawerOpen: boolean;
  sidebar?: CommentSidebar;
  /** The open threads whose passage the page could not find, after each search. */
  onMissingChange?(threadIds: ReadonlySet<string>): void;
  onPassagesChange(statuses: ReadonlyMap<string, PassageStatus>): void;
  display: CommentDisplay;
  onDisplayChange(display: CommentDisplay): void;
  onReadyChange(versionId: string | null): void;
}

/**
 * What every viewer receives. A viewer shows one version of one item and owns everything it
 * mounts (such as frames): it must release them when unmounted or when `version`
 * changes. Viewers are chosen by kind in `Viewer.tsx`; to add one, implement this interface
 * and register it there.
 */
export interface ViewerProps {
  item: Item;
  /** The version to show (the current one unless the page has `?v=`). */
  version: Version;
  config: HubConfig;
  /** Called after the viewer changed something about the item (e.g. the render mode). */
  onItemChanged: () => void;
  /** Called when the HTML sandbox viewer's render state or static sanitization report changes. */
  onHtmlRenderChange?: (info: HtmlRenderInfo | null) => void;
  htmlComments?: HtmlCommentControls;
  /** True while a host modal (e.g. Share dialog) overlays the canvas. */
  modalOpen?: boolean;
}
