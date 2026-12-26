import { type UseQueryResult, useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { ApiError, errorMessage } from "../../api/client";
import type {
  Approval,
  ApprovalDecision,
  ApprovalList,
  ApprovalSummary,
  Item,
  PersonSuggestion,
  Version,
} from "../../api/types";
import { api, getSessionGeneration } from "../../app/api";
import { useSignedIn } from "../../app/session";
import { ErrorState, Loading } from "../../components/states";
import { Time } from "../../components/Time";
import { ActionButton, InlineAlert, Tag, TextInput } from "../../components/ui";
import { toastSuccess } from "../../lib/toasts";
import styles from "./ApprovalsPanel.module.css";
import {
  allocateApprovalMutationSeq,
  cancelStaleApprovalReads,
  canEdit,
  commitApprovalSummary,
  invalidateItem,
  isApprovalMutationFresh,
  isOwner,
  itemKeys,
  useApprovals,
  useVersionAlerts,
} from "./queries";
import { usePeopleSuggestions } from "./usePeopleSuggestions";

/** Requires a concrete email address matching the approval service (rejects bare name queries like "Bob"). */
export function isValidReviewerEmail(raw: string): boolean {
  return /^[^\s@]+@[^\s@]+$/.test(raw.trim());
}

/**
 * Exclude reviewers who are already pending or approved on the shown version, while retaining
 * reviewers who requested changes (since `requestApproval` supports returning them to pending).
 */
export function filterReviewerSuggestions(
  matches: readonly PersonSuggestion[],
  activeForShown: readonly Approval[],
): PersonSuggestion[] {
  const ineligible = new Set(
    activeForShown
      .filter((a) => a.status === "pending" || a.status === "approved")
      .map((a) => a.reviewer.email.toLowerCase()),
  );
  return matches.filter((p) => !ineligible.has(p.email.toLowerCase()));
}

/** Applies a mutation's returned approval row directly to the cached list before background refresh settles. */
export function mergeApprovalInList(
  prev: ApprovalList | undefined,
  updated: Approval,
  currentUserId?: string,
  authoritativeSummary?: ApprovalSummary,
): ApprovalList | undefined {
  if (!prev) return prev;
  const idx = prev.approvals.findIndex((a) => a.id === updated.id);
  const approvals =
    idx >= 0 ? prev.approvals.map((a, i) => (i === idx ? updated : a)) : [updated, ...prev.approvals];
  if (authoritativeSummary && authoritativeSummary.version_id === prev.summary.version_id) {
    // Only advance the cached detail list's revision when the mutation itself accounts for the
    // revision step AND the merged rows match the server's counts. An idempotent re-request of an
    // already-pending row does not increment `approval_revision`, so any revision increase there
    // (or any multi-step jump / count mismatch) means another write landed elsewhere and untouched
    // rows must stay locked until a full detail GET reconciles them.
    const prevRev = prev.summary.revision;
    const nextRev = authoritativeSummary.revision;
    const prevRow = idx >= 0 ? prev.approvals[idx] : undefined;
    const idempotentPendingNoop =
      prevRow !== undefined &&
      prevRow.status === "pending" &&
      updated.status === "pending" &&
      prevRow.decided_at === updated.decided_at &&
      prevRow.note === updated.note;
    const maxExpectedRev = prevRev !== undefined ? prevRev + (idempotentPendingNoop ? 0 : 1) : undefined;
    const forSummary = approvals.filter((a) => a.version_id === prev.summary.version_id);
    const countsMismatch =
      forSummary.filter((a) => a.status === "pending").length !== authoritativeSummary.pending ||
      forSummary.filter((a) => a.status === "approved").length !== authoritativeSummary.approved ||
      forSummary.filter((a) => a.status === "changes_requested").length !==
        authoritativeSummary.changes_requested;
    const missedIntermediateWrite =
      (maxExpectedRev !== undefined && nextRev !== undefined && nextRev > maxExpectedRev) || countsMismatch;
    return {
      ...prev,
      approvals,
      summary: missedIntermediateWrite
        ? { ...authoritativeSummary, revision: prevRev }
        : authoritativeSummary,
    };
  }
  const forSummary = approvals.filter((a) => a.version_id === prev.summary.version_id);
  const pendingForMe =
    currentUserId !== undefined
      ? forSummary.some((a) => a.status === "pending" && a.reviewer.id === currentUserId)
      : prev.summary.pending_for_me;
  return {
    ...prev,
    approvals,
    summary: {
      ...prev.summary,
      version_id: prev.summary.version_id,
      pending: forSummary.filter((a) => a.status === "pending").length,
      approved: forSummary.filter((a) => a.status === "approved").length,
      changes_requested: forSummary.filter((a) => a.status === "changes_requested").length,
      ...(pendingForMe !== undefined ? { pending_for_me: pendingForMe } : {}),
    },
  };
}

export interface ApprovalsDraftState {
  requestOpen: boolean;
  reviewerEmail: string;
  picked: string | null;
  noteById: Record<string, string>;
  requestPending: boolean;
  busyId: string | null;
  error: string | null;
}

export const EMPTY_APPROVALS_DRAFT: ApprovalsDraftState = {
  requestOpen: false,
  reviewerEmail: "",
  picked: null,
  noteById: {},
  requestPending: false,
  busyId: null,
  error: null,
};

export interface ApprovalsController {
  drafts: ApprovalsDraftState;
  updateDrafts: (updater: (prev: ApprovalsDraftState) => ApprovalsDraftState) => void;
  submitRequest: () => Promise<void>;
  decide: (approval: Approval, decision: ApprovalDecision) => Promise<void>;
  cancel: (approval: Approval) => Promise<void>;
}

/**
 * Lifted approvals draft + mutation controller owned by `ItemView` so closing and reopening the
 * docked Approvals popover preserves typed notes, in-flight request/decision state, and errors.
 */
export function useApprovalsController(
  itemId: string,
  shownVersionId: string | undefined,
  shownNumber: number,
  currentUserId?: string,
  editable = true,
): ApprovalsController {
  const queryClient = useQueryClient();
  const editableRef = useRef(editable);
  editableRef.current = editable;
  const versionKey = shownVersionId ?? "__none__";
  const [draftsByVersion, setDraftsByVersion] = useState<Record<string, ApprovalsDraftState>>({});
  const draftsByVersionRef = useRef(draftsByVersion);
  draftsByVersionRef.current = draftsByVersion;
  const drafts = draftsByVersion[versionKey] ?? EMPTY_APPROVALS_DRAFT;

  const updateDraftsFor = useCallback(
    (targetKey: string, updater: (prev: ApprovalsDraftState) => ApprovalsDraftState) => {
      setDraftsByVersion((prevMap) => {
        const prev = prevMap[targetKey] ?? EMPTY_APPROVALS_DRAFT;
        const next = { ...prevMap, [targetKey]: updater(prev) };
        draftsByVersionRef.current = next;
        return next;
      });
    },
    [],
  );

  const updateDrafts = useCallback(
    (updater: (prev: ApprovalsDraftState) => ApprovalsDraftState) => {
      updateDraftsFor(versionKey, updater);
    },
    [updateDraftsFor, versionKey],
  );

  const refresh = useCallback(
    () => invalidateItem(queryClient, itemId, { item: false }),
    [queryClient, itemId],
  );

  const applyApprovalToCache = useCallback(
    (
      targetVersionId: string | undefined,
      updated: Approval,
      serverSummary: ApprovalSummary | undefined,
      mutationSeq: number,
      sessionGen: number,
    ) => {
      // Never write cache entries or cancel reads if a different user signed in while in flight.
      if (getSessionGeneration() !== sessionGen) return;
      // If a genuinely newer server revision (or newer read/write when unversioned) already won
      // while this mutation was in flight, do not roll back cached rows or counts — let the
      // follow-up `refresh()` reconcile cleanly.
      if (!isApprovalMutationFresh(itemId, targetVersionId, serverSummary, mutationSeq)) return;
      const cancelPromise = cancelStaleApprovalReads(queryClient, itemId, targetVersionId);
      queryClient.setQueryData<ApprovalList>(itemKeys.approvals(itemId, targetVersionId), (prev) =>
        mergeApprovalInList(prev, updated, currentUserId, serverSummary),
      );
      if (targetVersionId) {
        queryClient.setQueryData<ApprovalList>(itemKeys.approvals(itemId), (prev) =>
          mergeApprovalInList(prev, updated, currentUserId, serverSummary),
        );
        // Only commit aggregate counts into the shared pill summary when the mutation returned an
        // authoritative server summary; never overwrite a newer summary with stale local detail rows.
        if (serverSummary) {
          commitApprovalSummary(queryClient, itemId, targetVersionId, serverSummary, mutationSeq);
        }
      }
      return cancelPromise;
    },
    [queryClient, itemId, currentUserId],
  );

  const submitRequest = useCallback(async () => {
    if (!editableRef.current) return;
    const targetKey = versionKey;
    const targetVersionId = shownVersionId;
    const targetVersionNumber = shownNumber;
    const current = draftsByVersionRef.current[targetKey] ?? EMPTY_APPROVALS_DRAFT;
    const email = current.reviewerEmail.trim();
    if (!isValidReviewerEmail(email) || current.requestPending) return;
    const sessionGen = getSessionGeneration();
    const mutationSeq = allocateApprovalMutationSeq(itemId, targetVersionId);
    updateDraftsFor(targetKey, (prev) => ({ ...prev, requestPending: true, error: null }));
    try {
      const { approval, summary } = await api.requestApproval(itemId, {
        email,
        ...(targetVersionId ? { version_id: targetVersionId } : {}),
      });
      if (getSessionGeneration() !== sessionGen) return;
      await applyApprovalToCache(targetVersionId, approval, summary, mutationSeq, sessionGen);
      if (getSessionGeneration() !== sessionGen) return;
      try {
        await refresh();
      } finally {
        if (getSessionGeneration() === sessionGen) {
          updateDraftsFor(targetKey, (prev) => ({
            ...prev,
            requestPending: false,
            reviewerEmail: prev.reviewerEmail.trim() === email ? "" : prev.reviewerEmail,
            picked: prev.reviewerEmail.trim() === email ? null : prev.picked,
            requestOpen: prev.reviewerEmail.trim() === email ? false : prev.requestOpen,
          }));
        }
      }
      if (getSessionGeneration() === sessionGen) {
        toastSuccess(`Requested sign-off from ${email} on version ${targetVersionNumber}`);
      }
    } catch (err) {
      if (getSessionGeneration() === sessionGen) {
        updateDraftsFor(targetKey, (prev) => ({ ...prev, requestPending: false, error: errorMessage(err) }));
      }
    }
  }, [itemId, versionKey, shownVersionId, shownNumber, applyApprovalToCache, refresh, updateDraftsFor]);

  const decide = useCallback(
    async (approval: Approval, decision: ApprovalDecision) => {
      const targetKey = approval.version_id || versionKey;
      const current = draftsByVersionRef.current[targetKey] ?? EMPTY_APPROVALS_DRAFT;
      if (current.busyId) return;
      // A fresh sign-off on an already approved row has no note editor.
      // Keep its existing review note when confirming for guest links.
      const submittedNote =
        approval.status === "approved" && approval.can_reapprove_for_guests
          ? (approval.note ?? "")
          : (current.noteById[approval.id] ?? "");
      const trimmedNote = submittedNote.trim();
      const sessionGen = getSessionGeneration();
      const mutationSeq = allocateApprovalMutationSeq(itemId, approval.version_id);
      updateDraftsFor(targetKey, (prev) => ({ ...prev, busyId: approval.id, error: null }));
      try {
        const { approval: updated, summary } = await api.decideApproval(itemId, approval.id, {
          decision,
          ...(trimmedNote ? { note: trimmedNote } : {}),
        });
        if (getSessionGeneration() !== sessionGen) return;
        await applyApprovalToCache(approval.version_id, updated, summary, mutationSeq, sessionGen);
        if (getSessionGeneration() !== sessionGen) return;
        try {
          await refresh();
        } finally {
          if (getSessionGeneration() === sessionGen) {
            updateDraftsFor(targetKey, (prev) => {
              const nextNotes = { ...prev.noteById };
              if ((nextNotes[approval.id] ?? "") === submittedNote) {
                delete nextNotes[approval.id];
              }
              return { ...prev, busyId: null, noteById: nextNotes };
            });
          }
        }
        if (getSessionGeneration() === sessionGen) {
          toastSuccess(
            decision === "approved"
              ? `Approved version ${approval.version_number}`
              : `Requested changes on version ${approval.version_number}`,
          );
        }
      } catch (err) {
        if (getSessionGeneration() === sessionGen) {
          updateDraftsFor(targetKey, (prev) => ({ ...prev, busyId: null, error: errorMessage(err) }));
        }
      }
    },
    [itemId, versionKey, applyApprovalToCache, refresh, updateDraftsFor],
  );

  const cancel = useCallback(
    async (approval: Approval) => {
      const targetKey = approval.version_id || versionKey;
      const current = draftsByVersionRef.current[targetKey] ?? EMPTY_APPROVALS_DRAFT;
      if (current.busyId) return;
      const sessionGen = getSessionGeneration();
      const mutationSeq = allocateApprovalMutationSeq(itemId, approval.version_id);
      updateDraftsFor(targetKey, (prev) => ({ ...prev, busyId: approval.id, error: null }));
      try {
        const { approval: updated, summary } = await api.cancelApproval(itemId, approval.id);
        if (getSessionGeneration() !== sessionGen) return;
        await applyApprovalToCache(approval.version_id, updated, summary, mutationSeq, sessionGen);
        if (getSessionGeneration() !== sessionGen) return;
        try {
          await refresh();
        } finally {
          if (getSessionGeneration() === sessionGen) {
            updateDraftsFor(targetKey, (prev) => ({ ...prev, busyId: null }));
          }
        }
        if (getSessionGeneration() === sessionGen) {
          toastSuccess("Cancelled approval request");
        }
      } catch (err) {
        if (getSessionGeneration() === sessionGen) {
          updateDraftsFor(targetKey, (prev) => ({ ...prev, busyId: null, error: errorMessage(err) }));
        }
      }
    },
    [itemId, versionKey, applyApprovalToCache, refresh, updateDraftsFor],
  );

  return { drafts, updateDrafts, submitRequest, decide, cancel };
}

export type ApprovalPillTone = "action" | "warning" | "pending" | "approved" | "neutral";

export interface ApprovalPillSummary {
  visible: boolean;
  label: string;
  tone: ApprovalPillTone;
  pendingForMe: boolean;
  pendingCount: number;
  approvedCount: number;
  changesRequestedCount: number;
  priorApprovedCount: number;
}

/**
 * Pure summary driving the persistent top-bar Review/Approved pill on ItemPage from server-side
 * aggregate counts (so item open does not need to transfer reviewer details or notes).
 */
export function approvalPillSummaryFromCounts(
  summary: ApprovalSummary | undefined,
  editable: boolean,
  hasError = false,
): ApprovalPillSummary {
  const pendingForMe = Boolean(summary?.pending_for_me);
  const pendingCount = summary?.pending ?? 0;
  const approvedCount = summary?.approved ?? 0;
  const changesRequestedCount = summary?.changes_requested ?? 0;
  const priorApprovedCount = summary?.prior_approved ?? 0;
  const hasActive = pendingCount > 0 || approvedCount > 0 || changesRequestedCount > 0;

  const visible = editable || hasError || hasActive || priorApprovedCount > 0;
  if (!visible) {
    return {
      visible: false,
      label: "Review",
      tone: "neutral",
      pendingForMe: false,
      pendingCount: 0,
      approvedCount: 0,
      changesRequestedCount: 0,
      priorApprovedCount: 0,
    };
  }

  if (pendingForMe) {
    return {
      visible: true,
      label: "Review requested",
      tone: "action",
      pendingForMe: true,
      pendingCount,
      approvedCount,
      changesRequestedCount,
      priorApprovedCount,
    };
  }
  if (changesRequestedCount > 0) {
    return {
      visible: true,
      label:
        changesRequestedCount === 1 ? "Changes requested" : `Changes requested (${changesRequestedCount})`,
      tone: "warning",
      pendingForMe: false,
      pendingCount,
      approvedCount,
      changesRequestedCount,
      priorApprovedCount,
    };
  }
  if (pendingCount > 0) {
    return {
      visible: true,
      label: pendingCount === 1 ? "In review" : `In review (${pendingCount})`,
      tone: "pending",
      pendingForMe: false,
      pendingCount,
      approvedCount,
      changesRequestedCount,
      priorApprovedCount,
    };
  }
  if (approvedCount > 0) {
    return {
      visible: true,
      label: approvedCount === 1 ? "Approved" : `Approved (${approvedCount})`,
      tone: "approved",
      pendingForMe: false,
      pendingCount,
      approvedCount,
      changesRequestedCount,
      priorApprovedCount,
    };
  }
  return {
    visible: true,
    label: "Review",
    tone: "neutral",
    pendingForMe: false,
    pendingCount: 0,
    approvedCount: 0,
    changesRequestedCount: 0,
    priorApprovedCount,
  };
}

/**
 * Pure summary driving the persistent top-bar Review/Approved pill on ItemPage from full rows.
 * Evaluated against the currently shown version (`shownVersionId`).
 */
export function approvalPillSummary(
  approvals: readonly Approval[],
  shownVersionId: string | undefined,
  currentUserId: string,
  editable: boolean,
  hasError = false,
  summaryPriorApproved?: number,
): ApprovalPillSummary {
  const activeForShown = approvals.filter((a) => a.version_id === shownVersionId && a.status !== "cancelled");
  return approvalPillSummaryFromCounts(
    {
      version_id: shownVersionId ?? null,
      pending: activeForShown.filter((a) => a.status === "pending").length,
      approved: activeForShown.filter((a) => a.status === "approved").length,
      changes_requested: activeForShown.filter((a) => a.status === "changes_requested").length,
      prior_approved:
        summaryPriorApproved ??
        approvals.filter((a) => a.version_id !== shownVersionId && a.status === "approved").length,
      pending_for_me: activeForShown.some((a) => a.reviewer.id === currentUserId && a.status === "pending"),
    },
    editable,
    hasError,
  );
}

function statusTag(status: Approval["status"]): {
  label: string;
  variant: "green" | "red" | "neutral" | "blue";
} {
  switch (status) {
    case "approved":
      return { label: "Approved", variant: "green" };
    case "changes_requested":
      return { label: "Changes requested", variant: "red" };
    case "cancelled":
      return { label: "Cancelled", variant: "neutral" };
    default:
      return { label: "Pending review", variant: "blue" };
  }
}

export function ApprovalsPanel({
  item,
  shown,
  query: externalQuery,
  controller: externalController,
  docked = false,
  rowsOutdated = false,
}: {
  item: Item;
  shown: Version | undefined;
  query?: UseQueryResult<ApprovalList>;
  controller?: ApprovalsController;
  /** True when rendered inside the top-bar docked approvals popover. */
  docked?: boolean;
  /** True when cached reviewer rows lag behind a newer top-bar summary; disables row decisions until refreshed. */
  rowsOutdated?: boolean;
}) {
  const { config, user } = useSignedIn();
  const exampleDomain = config.allowed_email_domains[0] ?? "example.com";
  const shownVersionId = shown?.id ?? item.current_version_id ?? undefined;
  const shownNumber = shown?.number ?? item.current_version_number;
  const editable = canEdit(item);
  const owner = isOwner(item);

  const internalQuery = useApprovals(
    item.id,
    shownVersionId,
    !externalQuery && Boolean(shownVersionId),
    user.id,
  );
  const query = externalQuery ?? internalQuery;
  const alerts = useVersionAlerts(item.id, user.id);
  const muted = query.data?.version_alerts_muted;

  const internalController = useApprovalsController(item.id, shownVersionId, shownNumber, user.id, editable);
  const { drafts, updateDrafts, submitRequest, decide, cancel } = externalController ?? internalController;

  const allApprovals = query.data?.approvals ?? [];
  const activeForShown = allApprovals.filter(
    (a) => a.version_id === shownVersionId && a.status !== "cancelled",
  );
  const priorApprovedCount =
    query.data?.summary.prior_approved ??
    allApprovals.filter((a) => a.version_number < shownNumber && a.status === "approved").length;

  const canSearch = config.people_search === true;
  const matches = usePeopleSuggestions(
    drafts.reviewerEmail,
    editable &&
      canSearch &&
      drafts.requestOpen &&
      !drafts.requestPending &&
      drafts.picked !== drafts.reviewerEmail,
  );
  const suggestions = filterReviewerSuggestions(matches, activeForShown);

  // Hide completely for non-editors when there are no approvals at all (unless in docked mode).
  if (!docked && !editable && activeForShown.length === 0 && priorApprovedCount === 0) return null;

  const isEmptyCompact =
    !docked &&
    activeForShown.length === 0 &&
    priorApprovedCount === 0 &&
    !drafts.requestOpen &&
    !drafts.error;

  // Never display cached approval data once access is revoked (while retrying a cached 404 after
  // access may have been restored, show a neutral loading state until the fresh check settles).
  if (query.isError && query.error instanceof ApiError && query.error.isNotFound) {
    return query.fetchStatus !== "idle" ? <Loading label="Checking approvals…" /> : null;
  }

  if (isEmptyCompact) {
    return (
      <section className={styles.compactRow} aria-label="Version approvals" data-testid="approvals-panel">
        <span className={styles.compactLabel}>Approvals</span>
        <span className={styles.compactDot} aria-hidden="true">
          ·
        </span>
        <button
          type="button"
          className={styles.compactTrigger}
          onClick={() => updateDrafts((prev) => ({ ...prev, requestOpen: true, error: null }))}
        >
          Request approval
        </button>
      </section>
    );
  }

  return (
    <section
      className={docked ? styles.dockedBox : styles.box}
      aria-label="Version approvals"
      data-testid="approvals-panel"
    >
      <div className={styles.head}>
        <h3 className={styles.title}>Approvals (v{shownNumber})</h3>
        {editable ? (
          <ActionButton
            label={drafts.requestOpen ? "Cancel" : "Request approval"}
            variant="ghost"
            size="sm"
            isDisabled={drafts.requestPending}
            onPress={() => updateDrafts((prev) => ({ ...prev, requestOpen: !prev.requestOpen, error: null }))}
          />
        ) : null}
      </div>

      {muted !== undefined ? (
        <div>
          <ActionButton
            label={muted ? "Unmute version alerts" : "Mute version alerts"}
            variant="secondary"
            size="sm"
            isDisabled={alerts.isPending || query.isFetching || query.isError}
            onPress={() => alerts.mutate({ muted: !muted })}
          />
        </div>
      ) : null}

      {query.isError && query.data ? (
        <div data-testid="approvals-refresh-error">
          <InlineAlert
            arrangement="multi"
            variant="warning"
            title="Could not refresh approvals"
            description={`${errorMessage(query.error)} Showing last-known status.`}
            actionLabel="Try again"
            onAction={() => void query.refetch()}
          />
        </div>
      ) : rowsOutdated ? (
        <div data-testid="approvals-stale-rows">
          <InlineAlert
            arrangement="multi"
            variant="info"
            title="Updating approvals…"
            description="Approvals changed elsewhere. Decisions will unlock once the latest rows load."
            {...(query.fetchStatus === "idle"
              ? { actionLabel: "Refresh", onAction: () => void query.refetch() }
              : {})}
          />
        </div>
      ) : null}

      {drafts.error ? (
        <InlineAlert
          arrangement="multi"
          variant="error"
          title="Approval update failed"
          description={drafts.error}
        />
      ) : null}

      {editable && drafts.requestOpen ? (
        <form
          className={styles.requestForm}
          onSubmit={(e) => {
            e.preventDefault();
            void submitRequest();
          }}
          data-testid="approval-request-form"
        >
          <TextInput
            label="Reviewer email (must already have access)"
            type={canSearch ? "text" : "email"}
            autoComplete="off"
            placeholder={canSearch ? "Name or work email address" : `teammate@${exampleDomain}`}
            value={drafts.reviewerEmail}
            onChange={(value) =>
              updateDrafts((prev) => ({
                ...prev,
                reviewerEmail: value,
                picked: prev.picked === value ? prev.picked : null,
              }))
            }
            isDisabled={drafts.requestPending}
            autoFocus
          />
          {suggestions.length > 0 ? (
            <ul
              className={styles.suggestions}
              aria-label="People matching"
              data-testid="approval-people-suggestions"
            >
              {suggestions.map((p) => (
                <li key={p.email}>
                  <button
                    type="button"
                    className={styles.suggestion}
                    data-email={p.email}
                    disabled={drafts.requestPending}
                    onClick={() =>
                      updateDrafts((prev) => ({
                        ...prev,
                        picked: p.email,
                        reviewerEmail: p.email,
                      }))
                    }
                  >
                    <span className={styles.suggestionName}>{p.name || p.email}</span>
                    <span className={styles.suggestionEmail}>{p.email}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          <div className={styles.actions}>
            <ActionButton
              type="submit"
              label={drafts.requestPending ? "Requesting…" : `Request sign-off on v${shownNumber}`}
              variant="primary"
              size="sm"
              isDisabled={drafts.requestPending || !isValidReviewerEmail(drafts.reviewerEmail)}
            />
          </div>
        </form>
      ) : null}

      {query.isPending && !query.data ? (
        <Loading label="Loading approvals…" />
      ) : query.isError && !query.data ? (
        <ErrorState message={errorMessage(query.error)} onRetry={() => void query.refetch()} />
      ) : activeForShown.length > 0 ? (
        <ul className={styles.list}>
          {activeForShown.map((a) => {
            const tag = statusTag(a.status);
            const isAssignedToMe = a.reviewer.id === user.id;
            const canCancelThis =
              a.status === "pending" && (owner || (editable && a.requested_by?.email === user.email));
            return (
              <li key={a.id} className={styles.row} data-testid={`approval-row-${a.status}`}>
                <div className={styles.rowTop}>
                  <span className={styles.reviewer}>
                    {a.reviewer.name} <span className={styles.meta}>({a.reviewer.email})</span>
                  </span>
                  <Tag variant={tag.variant} size="sm">
                    {tag.label}
                  </Tag>
                </div>
                {a.decided_at ? (
                  <span className={styles.meta}>
                    Decided <Time iso={a.decided_at} />
                  </span>
                ) : (
                  <span className={styles.meta}>
                    Requested <Time iso={a.created_at} />
                  </span>
                )}
                {a.note ? <p className={styles.note}>{a.note}</p> : null}

                {isAssignedToMe &&
                a.status === "approved" &&
                a.can_reapprove_for_guests &&
                config.features?.guest_links !== false ? (
                  <div className={styles.actions}>
                    <ActionButton
                      label={
                        drafts.busyId === a.id
                          ? "Saving…"
                          : `Approve v${a.version_number} again for guest links`
                      }
                      variant="secondary"
                      size="sm"
                      isDisabled={drafts.busyId !== null || rowsOutdated || query.isFetching || query.isError}
                      onPress={() => void decide(a, "approved")}
                    />
                  </div>
                ) : null}

                {isAssignedToMe && (a.status === "pending" || a.status === "changes_requested") ? (
                  <div className={styles.decideBox} data-testid="approval-decision-form">
                    <TextInput
                      label="Review note (optional)"
                      placeholder="Add context for your decision…"
                      value={drafts.noteById[a.id] ?? ""}
                      onChange={(v) =>
                        updateDrafts((prev) => ({
                          ...prev,
                          noteById: { ...prev.noteById, [a.id]: v },
                        }))
                      }
                      isDisabled={drafts.busyId === a.id}
                    />
                    <div className={styles.actions}>
                      <ActionButton
                        label={drafts.busyId === a.id ? "Saving…" : `Approve v${a.version_number}`}
                        variant="primary"
                        size="sm"
                        isDisabled={drafts.busyId !== null || rowsOutdated}
                        onPress={() => void decide(a, "approved")}
                      />
                      <ActionButton
                        label="Request changes"
                        variant="secondary"
                        size="sm"
                        isDisabled={drafts.busyId !== null || rowsOutdated}
                        onPress={() => void decide(a, "changes_requested")}
                      />
                    </div>
                  </div>
                ) : null}

                {canCancelThis ? (
                  <div className={styles.actions}>
                    <ActionButton
                      label="Withdraw request"
                      variant="ghost"
                      size="sm"
                      isDisabled={drafts.busyId !== null || rowsOutdated}
                      onPress={() => void cancel(a)}
                    />
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className={`${styles.meta} ${styles.emptyNote}`}>
          No sign-offs requested on version {shownNumber} yet.
          {priorApprovedCount > 0 ? ` (${priorApprovedCount} approval on an earlier version.)` : ""}
        </p>
      )}
    </section>
  );
}
