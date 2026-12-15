import { describe, expect, it } from "vitest";
import type { Approval } from "../../api/types";
import {
  approvalPillSummary,
  approvalPillSummaryFromCounts,
  filterReviewerSuggestions,
  isValidReviewerEmail,
  mergeApprovalInList,
} from "./ApprovalsPanel";

function mkApproval(overrides: Partial<Approval> = {}): Approval {
  return {
    id: "apr_1",
    item_id: "itm_1",
    version_id: "ver_1",
    version_number: 1,
    outdated: false,
    status: "pending",
    note: null,
    reviewer: { id: "usr_bob", email: "bob@nutrient.io", name: "Bob" },
    requested_by: { email: "alice@nutrient.io", name: "Alice" },
    requested_by_agent: null,
    created_at: "2026-12-07T00:00:00.000Z",
    decided_at: null,
    ...overrides,
  };
}

describe("approvalPillSummary", () => {
  it("hides the pill for non-editors when there are no approvals at all", () => {
    const res = approvalPillSummary([], "ver_1", "usr_carol", false);
    expect(res.visible).toBe(false);
  });

  it("shows a calm Review pill for editors even before any approval is requested", () => {
    const res = approvalPillSummary([], "ver_1", "usr_alice", true);
    expect(res).toMatchObject({ visible: true, label: "Review", tone: "neutral" });
  });

  it("prioritizes Review requested when the signed-in user has a pending sign-off on the shown version", () => {
    const res = approvalPillSummary(
      [
        mkApproval({
          id: "apr_1",
          status: "approved",
          reviewer: { id: "usr_carol", email: "c@n.io", name: "C" },
        }),
        mkApproval({
          id: "apr_2",
          status: "changes_requested",
          reviewer: { id: "usr_dan", email: "d@n.io", name: "D" },
        }),
        mkApproval({
          id: "apr_3",
          status: "pending",
          reviewer: { id: "usr_bob", email: "b@n.io", name: "Bob" },
        }),
      ],
      "ver_1",
      "usr_bob",
      false,
    );
    expect(res).toMatchObject({
      visible: true,
      label: "Review requested",
      tone: "action",
      pendingForMe: true,
      pendingCount: 1,
      approvedCount: 1,
      changesRequestedCount: 1,
    });
  });

  it("shows Changes requested ahead of generic In review or Approved for other viewers", () => {
    const res = approvalPillSummary(
      [
        mkApproval({ id: "apr_1", status: "approved" }),
        mkApproval({
          id: "apr_2",
          status: "changes_requested",
          reviewer: { id: "usr_dan", email: "d@n.io", name: "D" },
        }),
      ],
      "ver_1",
      "usr_alice",
      true,
    );
    expect(res).toMatchObject({ visible: true, label: "Changes requested", tone: "warning" });
  });

  it("shows In review with count for pending requests assigned to others", () => {
    const single = approvalPillSummary(
      [mkApproval({ id: "apr_1", status: "pending" })],
      "ver_1",
      "usr_alice",
      true,
    );
    expect(single).toMatchObject({ visible: true, label: "In review", tone: "pending", pendingCount: 1 });

    const multi = approvalPillSummary(
      [
        mkApproval({ id: "apr_1", status: "pending" }),
        mkApproval({
          id: "apr_2",
          status: "pending",
          reviewer: { id: "usr_dan", email: "d@n.io", name: "D" },
        }),
      ],
      "ver_1",
      "usr_alice",
      true,
    );
    expect(multi).toMatchObject({ visible: true, label: "In review (2)", tone: "pending", pendingCount: 2 });
  });

  it("shows Approved once all active requests on the shown version are approved, ignoring cancelled rows", () => {
    const res = approvalPillSummary(
      [
        mkApproval({ id: "apr_1", status: "approved" }),
        mkApproval({
          id: "apr_2",
          status: "cancelled",
          reviewer: { id: "usr_dan", email: "d@n.io", name: "D" },
        }),
      ],
      "ver_1",
      "usr_alice",
      false,
    );
    expect(res).toMatchObject({ visible: true, label: "Approved", tone: "approved", approvedCount: 1 });
  });

  it("stays visible with neutral Review tone when only an earlier version was approved (version-pinned)", () => {
    const res = approvalPillSummary(
      [mkApproval({ id: "apr_old", version_id: "ver_1", version_number: 1, status: "approved" })],
      "ver_2",
      "usr_carol",
      false,
    );
    expect(res).toMatchObject({
      visible: true,
      label: "Review",
      tone: "neutral",
      approvedCount: 0,
      priorApprovedCount: 1,
    });
  });
  it("keeps the pill visible for non-editors when the initial approvals load fails so retry stays reachable", () => {
    const res = approvalPillSummary([], "ver_1", "usr_carol", false, true);
    expect(res).toMatchObject({ visible: true, label: "Review", tone: "neutral" });
  });

  it("uses summary prior_approved count when the version-scoped query returns no rows for v2", () => {
    const res = approvalPillSummary([], "ver_2", "usr_carol", false, false, 1);
    expect(res).toMatchObject({
      visible: true,
      label: "Review",
      tone: "neutral",
      approvedCount: 0,
      priorApprovedCount: 1,
    });
  });
});

describe("isValidReviewerEmail", () => {
  it("accepts concrete email addresses including single-label domains and rejects bare name search queries", () => {
    expect(isValidReviewerEmail("bob@nutrient.io")).toBe(true);
    expect(isValidReviewerEmail("alex@intranet")).toBe(true);
    expect(isValidReviewerEmail("  alice.smith+test@example.co.uk  ")).toBe(true);
    expect(isValidReviewerEmail("Bob")).toBe(false);
    expect(isValidReviewerEmail("bob@")).toBe(false);
    expect(isValidReviewerEmail("bob @nutrient.io")).toBe(false);
    expect(isValidReviewerEmail("")).toBe(false);
  });
});

describe("filterReviewerSuggestions", () => {
  it("excludes pending and approved reviewers but keeps reviewers who requested changes", () => {
    const matches = [
      { email: "pending@nutrient.io", name: "Pending" },
      { email: "approved@nutrient.io", name: "Approved" },
      { email: "changes@nutrient.io", name: "Changes" },
      { email: "fresh@nutrient.io", name: "Fresh" },
    ];
    const active: Approval[] = [
      mkApproval({
        id: "apr_p",
        status: "pending",
        reviewer: { id: "u1", email: "pending@nutrient.io", name: "Pending" },
      }),
      mkApproval({
        id: "apr_a",
        status: "approved",
        reviewer: { id: "u2", email: "approved@nutrient.io", name: "Approved" },
      }),
      mkApproval({
        id: "apr_c",
        status: "changes_requested",
        reviewer: { id: "u3", email: "changes@nutrient.io", name: "Changes" },
      }),
    ];
    expect(filterReviewerSuggestions(matches, active).map((p) => p.email)).toEqual([
      "changes@nutrient.io",
      "fresh@nutrient.io",
    ]);
  });
});

describe("approvalPillSummaryFromCounts", () => {
  it("drives the top-bar pill strictly from aggregate summary counts and pending_for_me", () => {
    expect(
      approvalPillSummaryFromCounts(
        {
          version_id: "ver_1",
          pending: 2,
          approved: 1,
          changes_requested: 1,
          prior_approved: 0,
          pending_for_me: true,
        },
        false,
      ),
    ).toMatchObject({ visible: true, label: "Review requested", tone: "action", pendingForMe: true });

    expect(
      approvalPillSummaryFromCounts(
        {
          version_id: "ver_1",
          pending: 0,
          approved: 0,
          changes_requested: 0,
          prior_approved: 1,
          pending_for_me: false,
        },
        false,
      ),
    ).toMatchObject({ visible: true, label: "Review", tone: "neutral", priorApprovedCount: 1 });

    expect(
      approvalPillSummaryFromCounts(
        {
          version_id: "ver_1",
          pending: 0,
          approved: 0,
          changes_requested: 0,
          prior_approved: 0,
          pending_for_me: false,
        },
        false,
      ).visible,
    ).toBe(false);
  });
});

describe("mergeApprovalInList", () => {
  it("replaces the decided approval immediately and recomputes summary counts including pending_for_me", () => {
    const initial = {
      item_id: "itm_1",
      approvals: [mkApproval({ id: "apr_1", version_id: "ver_1", status: "pending" })],
      summary: {
        version_id: "ver_1",
        pending: 1,
        approved: 0,
        changes_requested: 0,
        pending_for_me: true,
      },
    };
    const merged = mergeApprovalInList(
      initial,
      mkApproval({ id: "apr_1", version_id: "ver_1", status: "approved", note: "Ship it" }),
      "usr_bob",
    );
    expect(merged?.approvals[0]?.status).toBe("approved");
    expect(merged?.approvals[0]?.note).toBe("Ship it");
    expect(merged?.summary).toEqual({
      version_id: "ver_1",
      pending: 0,
      approved: 1,
      changes_requested: 0,
      pending_for_me: false,
    });
  });

  it("preserves authoritative server summary counts (e.g. another reviewer's changes request) over incomplete local rows", () => {
    const initial = {
      item_id: "itm_1",
      approvals: [mkApproval({ id: "apr_1", version_id: "ver_1", status: "pending" })],
      summary: {
        version_id: "ver_1",
        pending: 1,
        approved: 0,
        changes_requested: 0,
        pending_for_me: true,
      },
    };
    const merged = mergeApprovalInList(
      initial,
      mkApproval({ id: "apr_1", version_id: "ver_1", status: "approved" }),
      "usr_bob",
      {
        version_id: "ver_1",
        pending: 0,
        approved: 1,
        changes_requested: 1,
        prior_approved: 0,
        pending_for_me: false,
      },
    );
    expect(merged?.approvals[0]?.status).toBe("approved");
    expect(merged?.summary).toEqual({
      version_id: "ver_1",
      pending: 0,
      approved: 1,
      changes_requested: 1,
      prior_approved: 0,
      pending_for_me: false,
    });
  });

  it("retains the cached list revision when a mutation skips over unseen writes from another tab", () => {
    const initial = {
      item_id: "itm_1",
      approvals: [mkApproval({ id: "apr_1", version_id: "ver_1", status: "pending" })],
      summary: {
        version_id: "ver_1",
        pending: 1,
        approved: 0,
        changes_requested: 0,
        pending_for_me: true,
        revision: 1,
      },
    };
    const mergedGap = mergeApprovalInList(
      initial,
      mkApproval({ id: "apr_2", version_id: "ver_1", status: "pending" }),
      "usr_bob",
      {
        version_id: "ver_1",
        pending: 1,
        approved: 1,
        changes_requested: 0,
        prior_approved: 0,
        pending_for_me: false,
        revision: 3,
      },
    );
    expect(mergedGap?.summary.revision).toBe(1);

    const mergedContiguous = mergeApprovalInList(
      initial,
      mkApproval({ id: "apr_1", version_id: "ver_1", status: "approved" }),
      "usr_bob",
      {
        version_id: "ver_1",
        pending: 0,
        approved: 1,
        changes_requested: 0,
        prior_approved: 0,
        pending_for_me: false,
        revision: 2,
      },
    );
    expect(mergedContiguous?.summary.revision).toBe(2);

    // An idempotent re-request on an already-pending row does not increment approval_revision;
    // if the server reports a +1 revision bump from another tab's decision, keep the list stale.
    const mergedIdempotentWithExternalWrite = mergeApprovalInList(
      {
        item_id: "itm_1",
        approvals: [
          mkApproval({ id: "apr_1", version_id: "ver_1", status: "pending" }),
          mkApproval({
            id: "apr_2",
            version_id: "ver_1",
            status: "pending",
            reviewer: { id: "usr_carol", email: "carol@nutrient.io", name: "Carol" },
          }),
        ],
        summary: {
          version_id: "ver_1",
          pending: 2,
          approved: 0,
          changes_requested: 0,
          pending_for_me: true,
          revision: 2,
        },
      },
      mkApproval({
        id: "apr_2",
        version_id: "ver_1",
        status: "pending",
        reviewer: { id: "usr_carol", email: "carol@nutrient.io", name: "Carol" },
      }),
      "usr_bob",
      {
        version_id: "ver_1",
        pending: 1,
        approved: 1,
        changes_requested: 0,
        prior_approved: 0,
        pending_for_me: false,
        revision: 3,
      },
    );
    expect(mergedIdempotentWithExternalWrite?.summary.revision).toBe(2);
  });
});
