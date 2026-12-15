import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ApiError, downloadUrl, errorMessage } from "../../api/client";
import type { Item, Version } from "../../api/types";
import { api } from "../../app/api";
import { itemPath, navigate } from "../../app/router";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Time } from "../../components/Time";
import { ActionButton } from "../../components/ui";
import { formatBytes } from "../../lib/format";
import { toastSuccess } from "../../lib/toasts";
import { CompareDialog } from "./CompareDialog";
import { canEdit, invalidateItem } from "./queries";
import styles from "./VersionsPanel.module.css";

/** Avoid duplicate "via" when the agent label already carries one (e.g. "MCP via Cloudflare Access"). */
export function formatVersionAgent(agentName: string): string {
  return /\bvia\b/i.test(agentName) ? ` · ${agentName}` : ` via ${agentName}`;
}

/** All versions, newest first, as a vertical stacked timeline with Open, Restore, Compare and Download. */
export function VersionsPanel({
  item,
  versions,
  shownId,
  editing = false,
}: {
  item: Item;
  versions: Version[];
  shownId: string;
  /** True while a live browser edit session (DOCX) holds un-flushed edits in the iframe. */
  editing?: boolean;
}) {
  const queryClient = useQueryClient();
  const [restoring, setRestoring] = useState<Version | null>(null);
  const [comparing, setComparing] = useState<{ from: Version; to: Version } | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const newestFirst = [...versions].sort((a, b) => b.number - a.number);
  const editable = canEdit(item);
  /** The version before `v` by number: what "Compare" compares it with. */
  const previous = (v: Version) =>
    versions.filter((x) => x.number < v.number).sort((a, b) => b.number - a.number)[0];

  const restore = async () => {
    if (!restoring) return;
    setPending(true);
    setError(null);
    try {
      const { version } = await api.restore(item.id, restoring.id);
      await invalidateItem(queryClient, item.id);
      toastSuccess(`Restored version ${restoring.number} as version ${version.number}`);
      setRestoring(null);
      navigate(itemPath(item.id));
    } catch (err) {
      if (err instanceof ApiError && err.code === "edit_finalized") {
        void invalidateItem(queryClient, item.id);
      }
      setError(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <div className={styles.wrap}>
      {editing ? (
        <p className={styles.editingHint} data-testid="versions-editing-hint" role="note">
          Click <strong>Done editing</strong> before opening or restoring another version.
        </p>
      ) : null}
      <ol className={styles.timeline} data-testid="versions-table">
        {newestFirst.map((v) => {
          const current = v.id === item.current_version_id;
          const shown = v.id === shownId;
          const prev = previous(v);
          return (
            <li
              key={v.id}
              className={`${styles.card} ${current ? styles.cardCurrent : ""}`}
              data-testid="version-row"
              data-version={v.number}
            >
              <div className={styles.topRow}>
                <div className={styles.versionHead}>
                  <span className={`${styles.dot} ${current ? styles.dotCurrent : ""}`} aria-hidden="true" />
                  <span className={styles.versionNumber}>v{v.number}</span>
                  {current ? <span className={`${styles.badge} ${styles.badgeCurrent}`}>Current</span> : null}
                  {shown && !current ? (
                    <span className={`${styles.badge} ${styles.badgeViewing}`}>Viewing</span>
                  ) : null}
                </div>
                <div className={styles.metaRight}>
                  <Time iso={v.created_at} />
                  <span aria-hidden="true">·</span>
                  <span>{formatBytes(v.size)}</span>
                </div>
              </div>

              <p className={styles.message}>
                {v.message ? v.message : <span className={styles.noMessage}>No message</span>}
              </p>

              <p className={styles.author}>
                by <strong title={v.author.email}>{v.author.name || v.author.email}</strong>
                {v.agent ? <span className={styles.agent}>{formatVersionAgent(v.agent.name)}</span> : null}
              </p>

              <div className={styles.actions}>
                {!shown ? (
                  <ActionButton
                    label="Open"
                    size="sm"
                    variant="secondary"
                    aria-label={`Open version ${v.number}`}
                    isDisabled={editing}
                    onPress={() => navigate(itemPath(item.id, current ? null : v.id))}
                  />
                ) : null}
                {editable && !current ? (
                  <ActionButton
                    label="Restore"
                    size="sm"
                    variant="secondary"
                    aria-label={`Restore version ${v.number}`}
                    isDisabled={editing}
                    onPress={() => {
                      setError(null);
                      setRestoring(v);
                    }}
                  />
                ) : null}
                {item.kind === "pdf" && prev ? (
                  <ActionButton
                    label="Compare"
                    size="sm"
                    variant="secondary"
                    aria-label={`Compare version ${v.number} with version ${prev.number}`}
                    onPress={() => setComparing({ from: prev, to: v })}
                  />
                ) : null}
                <ActionButton
                  label="Download"
                  size="sm"
                  variant="secondary"
                  aria-label={`Download version ${v.number}`}
                  onPress={() => window.location.assign(downloadUrl(item.id, v.id))}
                />
              </div>
            </li>
          );
        })}
      </ol>
      {comparing ? (
        <CompareDialog
          item={item}
          from={comparing.from}
          to={comparing.to}
          onClose={() => setComparing(null)}
        />
      ) : null}
      {restoring ? (
        <ConfirmDialog
          title={`Restore version ${restoring.number}?`}
          confirmLabel="Restore"
          isPending={pending}
          error={error}
          onConfirm={() => void restore()}
          onCancel={() => setRestoring(null)}
        >
          <p>
            This adds version {item.current_version_number + 1} with the contents of version{" "}
            {restoring.number} and makes it the current version. No version is deleted.
          </p>
        </ConfirmDialog>
      ) : null}
    </div>
  );
}
