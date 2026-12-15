import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { errorMessage } from "../../api/client";
import type { AuditEvent, Version } from "../../api/types";
import { api } from "../../app/api";
import { ErrorState, Loading } from "../../components/states";
import { Time } from "../../components/Time";
import { ActionButton } from "../../components/ui";
import { describeEvent } from "../../lib/auditWords";
import styles from "./ItemPage.module.css";
import { itemKeys } from "./queries";

export type ActivityFilterMode = "changes" | "opens" | "full";

export function activityQueryViews(mode: ActivityFilterMode): "hide" | "show" {
  return mode === "full" ? "show" : "hide";
}

export function filterActivityEvents(events: readonly AuditEvent[], mode: ActivityFilterMode): AuditEvent[] {
  if (mode === "changes") {
    return events.filter((e) => !(e.action === "item.open" && e.outcome === "allowed"));
  }
  return [...events];
}

const FILTER_OPTIONS: readonly { mode: ActivityFilterMode; label: string; testId: string }[] = [
  { mode: "changes", label: "Changes", testId: "activity-filter-changes" },
  { mode: "opens", label: "Opens", testId: "activity-filter-opens" },
  { mode: "full", label: "Full audit", testId: "activity-filter-full" },
];

const FILTER_NOTE: Record<ActivityFilterMode, string> = {
  changes: "Showing changes and denials.",
  opens: "Showing changes, opens and denials. Metadata & comment reads hidden.",
  full: "Showing full audit log, including metadata & comment reads.",
};

/**
 * The item's audit trail in words, newest first, paged (owner only). Collapsed into a single
 * 3-state filter:
 * - Changes: mutations and denials only (hides routine allowed `item.open`, `item.get`, `comment.list`)
 * - Opens (default): changes, opens (`item.open`), and denials; metadata & comment reads stay hidden
 * - Full audit: every audit row including allowed `item.get` and `comment.list` reads
 */
export function ActivityPanel({ itemId, versions }: { itemId: string; versions: Version[] }) {
  const [mode, setMode] = useState<ActivityFilterMode>("opens");
  const views = activityQueryViews(mode);
  const query = useInfiniteQuery({
    // Under itemKeys.audit(itemId), so invalidating the item's activity reaches both views.
    queryKey: [...itemKeys.audit(itemId), views],
    queryFn: ({ pageParam }) => api.audit(itemId, pageParam, views),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
  });
  const ctx = useMemo(() => ({ versionNumbers: new Map(versions.map((v) => [v.id, v.number])) }), [versions]);
  const events = query.data?.pages.flatMap((p) => p.events) ?? [];
  const visibleEvents = useMemo(() => filterActivityEvents(events, mode), [events, mode]);

  const controls = (
    <div className={styles.activityHead}>
      <div className={styles.activityTopRow}>
        <fieldset className={styles.activityFilter} aria-label="Filter activity">
          {FILTER_OPTIONS.map((opt) => (
            <button
              key={opt.mode}
              type="button"
              className={`${styles.activityFilterBtn} ${mode === opt.mode ? styles.activityFilterBtnActive : ""}`}
              aria-pressed={mode === opt.mode}
              data-testid={opt.testId}
              onClick={() => setMode(opt.mode)}
            >
              {opt.label}
            </button>
          ))}
        </fieldset>
      </div>
      <p className={styles.activityNote}>{FILTER_NOTE[mode]}</p>
    </div>
  );

  if (query.isPending) return <Loading label="Loading activity…" />;
  if (query.isError) {
    return (
      <ErrorState
        title="Could not load the activity"
        message={errorMessage(query.error)}
        onRetry={() => void query.refetch()}
      />
    );
  }
  return (
    <div className={styles.activity}>
      {controls}
      {visibleEvents.length > 0 ? (
        <ol className={styles.events} data-testid="activity-list">
          {visibleEvents.map((e) => (
            <li key={e.id} className={styles.event} data-testid="activity-row" data-outcome={e.outcome}>
              <span className={e.outcome === "denied" ? styles.denied : undefined}>
                {describeEvent(e, ctx)}
              </span>
              <span className={styles.eventTime}>
                <Time iso={e.at} />
              </span>
            </li>
          ))}
        </ol>
      ) : (
        <p className={styles.muted} data-testid="activity-list">
          {mode === "changes" ? "No changes in the loaded activity." : "No activity recorded yet."}
        </p>
      )}
      {query.hasNextPage ? (
        <div>
          <ActionButton
            label={query.isFetchingNextPage ? "Loading…" : "Load older activity"}
            variant="secondary"
            isDisabled={query.isFetchingNextPage}
            onPress={() => void query.fetchNextPage()}
          />
        </div>
      ) : null}
    </div>
  );
}
