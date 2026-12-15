import type { ReactNode } from "react";
import { navigate } from "../app/router";
import styles from "./states.module.css";
import { ActionButton, InlineAlert, ProgressSpinner } from "./ui";

export function Loading({ label = "Loading…" }: { label?: string }) {
  return (
    <div className={styles.center} role="status" aria-live="polite">
      <ProgressSpinner aria-label={label} size="md" />
      <span className={styles.muted}>{label}</span>
    </div>
  );
}

export function ErrorState({
  title = "Could not load this",
  message,
  onRetry,
}: {
  title?: string;
  message: string;
  onRetry?: () => void;
}) {
  return (
    <div className={styles.block}>
      <InlineAlert
        arrangement="multi"
        variant="error"
        title={title}
        description={message}
        {...(onRetry ? { actionLabel: "Try again", onAction: onRetry } : {})}
      />
    </div>
  );
}

/** One page for "does not exist" and "not shared with you": the API does not distinguish. */
export function NotFoundPage({ what = "item" }: { what?: string }) {
  return (
    <div className={styles.page} data-testid="not-found">
      <h1 className={styles.title}>This {what} isn’t available</h1>
      <p className={styles.muted}>
        It may have been removed, the link may be out of date, or it hasn’t been shared with you yet. If
        someone sent you this link, ask them to share access with you.
      </p>
      <div>
        <ActionButton label="Back to the library" variant="secondary" onPress={() => navigate("/")} />
      </div>
    </div>
  );
}

export function EmptyState({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className={styles.empty}>
      <h2 className={styles.emptyTitle}>{title}</h2>
      <div className={styles.muted}>{children}</div>
    </div>
  );
}
