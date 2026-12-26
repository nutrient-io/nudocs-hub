import { type InfiniteData, QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { DashboardSummary, Item } from "../../api/types";
import {
  allocateApprovalMutationSeq,
  commitApprovalSummary,
  findCachedItem,
  isApprovalMutationFresh,
  itemKeys,
  normalizeApprovalSummary,
} from "./queries";

function makeItem(overrides: Partial<Item> & { id: string }): Item {
  return {
    kind: "html",
    title: "Test item",
    owner_user_id: "usr_1",
    owner: { email: "alice@nutrient.io", name: "Alice" },
    data_class: "working",
    link: { mode: "restricted", role: null },
    current_version_id: "ver_1",
    current_version_number: 1,
    created_at: "2026-12-06T00:00:00.000Z",
    updated_at: "2026-12-06T00:00:00.000Z",
    role: "owner",
    url: `https://hub.example/i/${overrides.id}`,
    ...overrides,
  };
}

describe("findCachedItem", () => {
  it("seeds from the freshest matching Library infinite query cache", () => {
    const qc = new QueryClient();
    const older = makeItem({ id: "itm_1", title: "Older title", current_version_number: 1 });
    const newer = makeItem({ id: "itm_1", title: "Newer title", current_version_number: 2 });

    qc.setQueryData<InfiniteData<{ items: Item[]; next_cursor: string | null }>>(
      ["items", { scope: "all" }],
      { pages: [{ items: [older], next_cursor: null }], pageParams: [null] },
      { updatedAt: 1000 },
    );
    qc.setQueryData<InfiniteData<{ items: Item[]; next_cursor: string | null }>>(
      ["items", { scope: "owned" }],
      { pages: [{ items: [newer], next_cursor: null }], pageParams: [null] },
      { updatedAt: 2000 },
    );

    expect(findCachedItem(qc, "itm_1")?.item.title).toBe("Newer title");
    expect(findCachedItem(qc, "itm_missing")).toBeUndefined();
  });

  it("falls back to cached dashboard review_items and recent_items when Library is not populated", () => {
    const qc = new QueryClient();
    const reviewItem = makeItem({ id: "itm_review", title: "Needs review" });
    const recentItem = makeItem({ id: "itm_recent", title: "Recent item" });
    const summary: DashboardSummary = {
      counts: {
        review_items: 1,
        pending_approvals: 1,
        waiting_threads: 0,
        unapproved_capabilities: 0,
      },
      review_items: [
        {
          item: reviewItem,
          version_alert_count: 0,
          version_alerts: [],
          pending_approval: null,
          waiting_threads: [],
          waiting_thread_count: 0,
          unapproved_capabilities: 0,
          latest_activity_at: "2026-12-06T00:00:00.000Z",
        },
      ],
      recent_items: [recentItem],
    };
    qc.setQueryData(["dashboard"], summary, { updatedAt: 3000 });

    expect(findCachedItem(qc, "itm_review")?.item.title).toBe("Needs review");
    expect(findCachedItem(qc, "itm_recent")?.item.title).toBe("Recent item");
  });
});

describe("approval summary revision ordering", () => {
  it("applies a confirmed mutation (revision 1) over an intervening pre-commit GET (revision 0) while rejecting a delayed mutation (revision 1) behind a newer GET (revision 2)", () => {
    const qc = new QueryClient();
    const itemId = "itm_rev_test";
    const versionId = "ver_rev_1";

    // Initial mutation starts before a reopen GET that reads pre-commit revision 0.
    const postSeq = allocateApprovalMutationSeq(itemId, versionId);
    const preCommitGetSeq = allocateApprovalMutationSeq(itemId, versionId);
    commitApprovalSummary(
      qc,
      itemId,
      versionId,
      {
        version_id: versionId,
        pending: 0,
        approved: 0,
        changes_requested: 0,
        prior_approved: 0,
        pending_for_me: false,
        revision: 0,
      },
      preCommitGetSeq,
    );

    // POST commits at revision 1 -> must beat the pre-commit GET despite having an earlier client seq.
    const postSummary = {
      version_id: versionId,
      pending: 1,
      approved: 0,
      changes_requested: 0,
      prior_approved: 0,
      pending_for_me: false,
      revision: 1,
    };
    expect(isApprovalMutationFresh(itemId, versionId, postSummary, postSeq)).toBe(true);
    commitApprovalSummary(qc, itemId, versionId, postSummary, postSeq);
    expect(
      qc.getQueryData<{ summary: { pending: number; revision?: number } }>(
        itemKeys.approvalSummary(itemId, versionId),
      )?.summary,
    ).toMatchObject({
      pending: 1,
      revision: 1,
    });

    // Now a newer GET reads revision 2 (reviewer approved); a delayed mutation response at revision 1 must be ignored.
    const newerGetSeq = allocateApprovalMutationSeq(itemId, versionId);
    commitApprovalSummary(
      qc,
      itemId,
      versionId,
      {
        version_id: versionId,
        pending: 0,
        approved: 1,
        changes_requested: 0,
        prior_approved: 0,
        pending_for_me: false,
        revision: 2,
      },
      newerGetSeq,
    );
    expect(isApprovalMutationFresh(itemId, versionId, postSummary, postSeq)).toBe(false);
  });

  it("accepts the first versioned mutation on a cold cache even when a later pre-commit GET is still in flight", () => {
    const qc = new QueryClient();
    const itemId = "itm_cold_rev_test";
    const versionId = "ver_cold_1";

    // Cold visit: POST starts before a summary GET triggered by closing the popover, and neither
    // has committed a revision yet.
    const postSeq = allocateApprovalMutationSeq(itemId, versionId);
    const pendingGetSeq = allocateApprovalMutationSeq(itemId, versionId);

    const postSummary = {
      version_id: versionId,
      pending: 1,
      approved: 0,
      changes_requested: 0,
      prior_approved: 0,
      pending_for_me: false,
      revision: 1,
    };
    expect(isApprovalMutationFresh(itemId, versionId, postSummary, postSeq)).toBe(true);
    commitApprovalSummary(qc, itemId, versionId, postSummary, postSeq);

    // If the earlier pre-commit GET (revision 0) settles afterward, it must not roll back revision 1.
    commitApprovalSummary(
      qc,
      itemId,
      versionId,
      {
        version_id: versionId,
        pending: 0,
        approved: 0,
        changes_requested: 0,
        prior_approved: 0,
        pending_for_me: false,
        revision: 0,
      },
      pendingGetSeq,
    );

    expect(
      qc.getQueryData<{ summary: { pending: number; revision?: number } }>(
        itemKeys.approvalSummary(itemId, versionId),
      )?.summary,
    ).toMatchObject({
      pending: 1,
      revision: 1,
    });
  });

  it("derives pending_for_me from legacy approval rows when an older hub omits it during a rolling deploy", () => {
    const legacy = {
      item_id: "itm_legacy",
      approvals: [
        {
          id: "apr_1",
          item_id: "itm_legacy",
          version_id: "ver_1",
          version_number: 1,
          outdated: false,
          status: "pending" as const,
          note: null,
          reviewer: { id: "usr_bob", email: "bob@nutrient.io", name: "Bob" },
          requested_by: { email: "alice@nutrient.io", name: "Alice" },
          requested_by_agent: null,
          created_at: "2026-12-07T00:00:00.000Z",
          decided_at: null,
        },
      ],
      summary: {
        version_id: "ver_1",
        pending: 1,
        approved: 0,
        changes_requested: 0,
        prior_approved: 0,
      },
    };
    expect(normalizeApprovalSummary(legacy, "usr_bob").pending_for_me).toBe(true);
    expect(normalizeApprovalSummary(legacy, "usr_alice").pending_for_me).toBe(false);
  });
});
