import type { DashboardWaitingThread, Item, ItemScope, ItemSortKey, SortDir } from "../../api/types";
import { KIND_LABEL } from "../../lib/format";

export type LibraryScope = ItemScope;
export type LibrarySortKey = ItemSortKey;
export type LibrarySortDir = SortDir;
export type LibraryViewMode = "list" | "grid";

export function parseLibraryViewMode(raw: string | null | undefined): LibraryViewMode {
  return raw === "grid" ? "grid" : "list";
}

/**
 * Returns the non-billing cached cover URL for an item's current version ONLY when the server
 * reported `has_cover === true`, guaranteeing zero speculative `/cover` requests from list views.
 */
export function coverThumbnailUrl(
  item: Pick<Item, "id" | "current_version_id" | "has_cover">,
): string | null {
  if (item.has_cover !== true || !item.current_version_id) return null;
  return `/api/items/${encodeURIComponent(item.id)}/versions/${encodeURIComponent(item.current_version_id)}/cover?cached=1`;
}

export function isOwnedByUser(item: Item, userId: string): boolean {
  return item.role === "owner" || item.owner_user_id === userId;
}

export function itemNeedsReview(item: Item): boolean {
  return Boolean(item.review?.pending_approval_for_me || (item.review?.waiting_threads_for_me ?? 0) > 0);
}

export interface ReviewStatusBadge {
  label: string;
  tone: "attention" | "success" | "error";
}

export function reviewStatusBadge(item: Item): ReviewStatusBadge | null {
  const review = item.review;
  if (!review) return null;
  if (review.pending_approval_for_me) {
    return { label: "Review requested", tone: "attention" };
  }
  if (review.changes_requested_approvals > 0) {
    return { label: "Changes requested", tone: "error" };
  }
  if (review.approved_approvals > 0) {
    return { label: "Approved", tone: "success" };
  }
  return null;
}

export function threadAuthorLabel(thread: DashboardWaitingThread): string {
  const person = thread.latest_author?.name || thread.latest_author?.email || "";
  if (thread.latest_agent) {
    return person ? `${thread.latest_agent.name} (${person})` : thread.latest_agent.name;
  }
  return person || "Someone";
}

export function shouldShowCollectionsRow(
  collectionCount: number,
  creating: boolean,
  activeCollectionId: string,
): boolean {
  return collectionCount > 0 || creating || activeCollectionId !== "";
}

export function ownerDisplayInfo(
  item: Item,
  userId: string,
): { label: string; isSelf: boolean; tooltip: string } {
  const isSelf = isOwnedByUser(item, userId);
  if (isSelf) {
    return {
      label: "You",
      isSelf: true,
      tooltip: item.owner.name ? `${item.owner.name} (${item.owner.email})` : item.owner.email,
    };
  }
  return {
    label: item.owner.name || item.owner.email,
    isSelf: false,
    tooltip: item.owner.email,
  };
}

export function filterItemsByScope(items: Item[], scope: LibraryScope, userId: string): Item[] {
  if (scope === "all") return items;
  if (scope === "owned") return items.filter((item) => isOwnedByUser(item, userId));
  if (scope === "review") return items.filter(itemNeedsReview);
  return items.filter((item) => !isOwnedByUser(item, userId));
}

export function nextSortState(
  currentKey: LibrarySortKey,
  currentDir: LibrarySortDir,
  clickedKey: LibrarySortKey,
): { key: LibrarySortKey; dir: LibrarySortDir } {
  if (currentKey === clickedKey) {
    return { key: clickedKey, dir: currentDir === "asc" ? "desc" : "asc" };
  }
  return { key: clickedKey, dir: clickedKey === "updated_at" ? "desc" : "asc" };
}

export function sortLibraryItems(items: Item[], key: LibrarySortKey, dir: LibrarySortDir): Item[] {
  const factor = dir === "asc" ? 1 : -1;
  return [...items].sort((a, b) => {
    let cmp = 0;
    if (key === "title") {
      cmp = a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
    } else if (key === "kind") {
      cmp = KIND_LABEL[a.kind].localeCompare(KIND_LABEL[b.kind], undefined, { sensitivity: "base" });
    } else {
      const ta = Date.parse(a.updated_at);
      const tb = Date.parse(b.updated_at);
      cmp = (Number.isNaN(ta) ? 0 : ta) - (Number.isNaN(tb) ? 0 : tb);
    }
    if (cmp !== 0) return cmp * factor;

    // Deterministic tie-breaker: newest updated_at first, then title, then id.
    const timeTie = (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0);
    if (timeTie !== 0) return timeTie;
    const titleTie = a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
    if (titleTie !== 0) return titleTie;
    return a.id.localeCompare(b.id);
  });
}
