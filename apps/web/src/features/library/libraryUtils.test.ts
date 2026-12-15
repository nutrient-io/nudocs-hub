import { describe, expect, it } from "vitest";
import type { Item } from "../../api/types";
import {
  coverThumbnailUrl,
  filterItemsByScope,
  itemNeedsReview,
  nextSortState,
  ownerDisplayInfo,
  parseLibraryViewMode,
  reviewStatusBadge,
  shouldShowCollectionsRow,
  sortLibraryItems,
  threadAuthorLabel,
} from "./libraryUtils";

function makeItem(overrides: Partial<Item> & { id: string; title: string }): Item {
  return {
    kind: "html",
    owner_user_id: "usr_alice",
    owner: { name: "Alice", email: "alice@nutrient.io" },
    data_class: "working",
    link: { mode: "restricted", role: null },
    current_version_id: "ver_1",
    current_version_number: 1,
    created_at: "2026-12-01T10:00:00.000Z",
    updated_at: "2026-12-01T10:00:00.000Z",
    role: "owner",
    url: `https://hub.example/i/${overrides.id}`,
    ...overrides,
  };
}

describe("filterItemsByScope", () => {
  const mine = makeItem({ id: "itm_1", title: "Mine", owner_user_id: "usr_alice", role: "owner" });
  const shared = makeItem({
    id: "itm_2",
    title: "Shared",
    owner_user_id: "usr_bob",
    owner: { name: "Bob", email: "bob@nutrient.io" },
    role: "commenter",
  });

  it("filters by all, owned, shared, and review", () => {
    const waiting = makeItem({
      id: "itm_3",
      title: "Needs Review",
      owner_user_id: "usr_bob",
      role: "commenter",
      review: {
        pending_approval_for_me: true,
        pending_approvals: 1,
        approved_approvals: 0,
        changes_requested_approvals: 0,
        waiting_threads_for_me: 0,
      },
    });
    expect(filterItemsByScope([mine, shared, waiting], "all", "usr_alice").map((i) => i.id)).toEqual([
      "itm_1",
      "itm_2",
      "itm_3",
    ]);
    expect(filterItemsByScope([mine, shared, waiting], "owned", "usr_alice").map((i) => i.id)).toEqual([
      "itm_1",
    ]);
    expect(filterItemsByScope([mine, shared, waiting], "shared", "usr_alice").map((i) => i.id)).toEqual([
      "itm_2",
      "itm_3",
    ]);
    expect(filterItemsByScope([mine, shared, waiting], "review", "usr_alice").map((i) => i.id)).toEqual([
      "itm_3",
    ]);
    expect(itemNeedsReview(waiting)).toBe(true);
    expect(itemNeedsReview(mine)).toBe(false);
  });
});

describe("reviewStatusBadge and threadAuthorLabel", () => {
  it("prioritizes pending_approval_for_me over changes_requested and approved", () => {
    const pendingForMe = makeItem({
      id: "itm_1",
      title: "A",
      review: {
        pending_approval_for_me: true,
        pending_approvals: 1,
        approved_approvals: 1,
        changes_requested_approvals: 1,
        waiting_threads_for_me: 0,
      },
    });
    expect(reviewStatusBadge(pendingForMe)).toEqual({ label: "Review requested", tone: "attention" });

    const changes = makeItem({
      id: "itm_2",
      title: "B",
      review: {
        pending_approval_for_me: false,
        pending_approvals: 0,
        approved_approvals: 1,
        changes_requested_approvals: 1,
        waiting_threads_for_me: 0,
      },
    });
    expect(reviewStatusBadge(changes)).toEqual({ label: "Changes requested", tone: "error" });

    const approved = makeItem({
      id: "itm_3",
      title: "C",
      review: {
        pending_approval_for_me: false,
        pending_approvals: 0,
        approved_approvals: 1,
        changes_requested_approvals: 0,
        waiting_threads_for_me: 0,
      },
    });
    expect(reviewStatusBadge(approved)).toEqual({ label: "Approved", tone: "success" });
    expect(reviewStatusBadge(makeItem({ id: "itm_4", title: "D" }))).toBeNull();
  });

  it("formats human and agent thread author labels", () => {
    expect(
      threadAuthorLabel({
        thread_id: "thr_1",
        version_number: 1,
        comment_count: 1,
        latest_at: "2026-12-01T10:00:00.000Z",
        latest_author: { name: "Bob", email: "bob@nutrient.io" },
        latest_agent: null,
        reopened: false,
      }),
    ).toBe("Bob");
    expect(
      threadAuthorLabel({
        thread_id: "thr_2",
        version_number: 1,
        comment_count: 2,
        latest_at: "2026-12-01T10:00:00.000Z",
        latest_author: { name: "Alice", email: "alice@nutrient.io" },
        latest_agent: { id: "agt_1", name: "Claude" },
        reopened: true,
      }),
    ).toBe("Claude (Alice)");
  });
});

describe("nextSortState", () => {
  it("toggles active column direction and picks natural defaults for new columns", () => {
    expect(nextSortState("updated_at", "desc", "updated_at")).toEqual({ key: "updated_at", dir: "asc" });
    expect(nextSortState("updated_at", "asc", "updated_at")).toEqual({ key: "updated_at", dir: "desc" });
    expect(nextSortState("updated_at", "desc", "title")).toEqual({ key: "title", dir: "asc" });
    expect(nextSortState("title", "asc", "title")).toEqual({ key: "title", dir: "desc" });
    expect(nextSortState("title", "desc", "kind")).toEqual({ key: "kind", dir: "asc" });
    expect(nextSortState("kind", "asc", "updated_at")).toEqual({ key: "updated_at", dir: "desc" });
  });
});

describe("sortLibraryItems", () => {
  const items: Item[] = [
    makeItem({ id: "itm_1", title: "Beta Doc", kind: "docx", updated_at: "2026-12-01T10:00:00.000Z" }),
    makeItem({ id: "itm_2", title: "alpha Page", kind: "html", updated_at: "2026-12-03T10:00:00.000Z" }),
    makeItem({ id: "itm_3", title: "Gamma Sheet", kind: "xlsx", updated_at: "2026-12-02T10:00:00.000Z" }),
  ];

  it("sorts by updated_at desc and asc without mutating input", () => {
    const desc = sortLibraryItems(items, "updated_at", "desc");
    expect(desc.map((i) => i.id)).toEqual(["itm_2", "itm_3", "itm_1"]);
    expect(items.map((i) => i.id)).toEqual(["itm_1", "itm_2", "itm_3"]);

    const asc = sortLibraryItems(items, "updated_at", "asc");
    expect(asc.map((i) => i.id)).toEqual(["itm_1", "itm_3", "itm_2"]);
  });

  it("sorts by title case-insensitively", () => {
    expect(sortLibraryItems(items, "title", "asc").map((i) => i.id)).toEqual(["itm_2", "itm_1", "itm_3"]);
    expect(sortLibraryItems(items, "title", "desc").map((i) => i.id)).toEqual(["itm_3", "itm_1", "itm_2"]);
  });

  it("sorts by display kind label (Excel, HTML, Word)", () => {
    expect(sortLibraryItems(items, "kind", "asc").map((i) => i.id)).toEqual(["itm_3", "itm_2", "itm_1"]);
    expect(sortLibraryItems(items, "kind", "desc").map((i) => i.id)).toEqual(["itm_1", "itm_2", "itm_3"]);
  });
});

describe("shouldShowCollectionsRow", () => {
  it("hides the collections row when there are zero collections and user is not creating", () => {
    expect(shouldShowCollectionsRow(0, false, "")).toBe(false);
  });

  it("shows the collections row when creating, filtering, or when collections exist", () => {
    expect(shouldShowCollectionsRow(0, true, "")).toBe(true);
    expect(shouldShowCollectionsRow(1, false, "")).toBe(true);
    expect(shouldShowCollectionsRow(0, false, "col_1")).toBe(true);
  });
});

describe("ownerDisplayInfo", () => {
  it("displays You with full identity tooltip for items owned by the signed-in user", () => {
    const mine = makeItem({ id: "itm_1", title: "Mine", owner_user_id: "usr_alice", role: "owner" });
    expect(ownerDisplayInfo(mine, "usr_alice")).toEqual({
      label: "You",
      isSelf: true,
      tooltip: "Alice (alice@nutrient.io)",
    });
  });

  it("displays the owner name for items owned by someone else", () => {
    const shared = makeItem({
      id: "itm_2",
      title: "Shared",
      owner_user_id: "usr_bob",
      owner: { name: "Bob", email: "bob@nutrient.io" },
      role: "commenter",
    });
    expect(ownerDisplayInfo(shared, "usr_alice")).toEqual({
      label: "Bob",
      isSelf: false,
      tooltip: "bob@nutrient.io",
    });
  });
});

describe("parseLibraryViewMode & coverThumbnailUrl", () => {
  it("defaults to list for missing or unexpected values and accepts grid", () => {
    expect(parseLibraryViewMode(null)).toBe("list");
    expect(parseLibraryViewMode(undefined)).toBe("list");
    expect(parseLibraryViewMode("table")).toBe("list");
    expect(parseLibraryViewMode("list")).toBe("list");
    expect(parseLibraryViewMode("grid")).toBe("grid");
  });

  it("only returns a cached cover URL when has_cover is true and current_version_id is set", () => {
    expect(coverThumbnailUrl(makeItem({ id: "itm_1", title: "No cover", has_cover: false }))).toBeNull();
    expect(coverThumbnailUrl(makeItem({ id: "itm_1", title: "Undefined cover" }))).toBeNull();
    expect(
      coverThumbnailUrl(
        makeItem({ id: "itm_1", title: "No version", current_version_id: "", has_cover: true }),
      ),
    ).toBeNull();
    expect(
      coverThumbnailUrl(
        makeItem({ id: "itm_1", title: "With cover", current_version_id: "ver_2", has_cover: true }),
      ),
    ).toBe("/api/items/itm_1/versions/ver_2/cover?cached=1");
  });
});
