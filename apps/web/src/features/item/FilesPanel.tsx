import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { errorMessage, fileDownloadUrl } from "../../api/client";
import type { ArtifactFile, Item } from "../../api/types";
import { api } from "../../app/api";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { ErrorState, Loading } from "../../components/states";
import { Time } from "../../components/Time";
import table from "../../components/table.module.css";
import { ActionButton, InlineAlert } from "../../components/ui";
import { formatBytes } from "../../lib/format";
import { toastSuccess } from "../../lib/toasts";
import styles from "./ItemPage.module.css";
import { itemKeys, useFiles } from "./queries";

/**
 * The "Files" tab of an HTML item (editors and owners): lists files saved through
 * the `files` capability in commit order, lets editors download them as attachments or delete
 * them with confirmation, and continues to work even after `files` is revoked. Never displays
 * uploader identity.
 */
export function FilesPanel({ item }: { item: Item }) {
  const queryClient = useQueryClient();
  const query = useFiles(item.id);
  const [deleting, setDeleting] = useState<ArtifactFile | null>(null);
  const [deletePending, setDeletePending] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  if (query.isPending) return <Loading label="Loading files…" />;
  if (query.isError && !query.data) {
    return (
      <ErrorState
        title="Could not load the files"
        message={errorMessage(query.error)}
        onRetry={() => void query.refetch()}
      />
    );
  }

  const files = query.data.pages.flatMap((p) => p.files);

  const remove = async () => {
    if (!deleting) return;
    setDeletePending(true);
    setDeleteError(null);
    try {
      await api.deleteFile(item.id, deleting.id);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: itemKeys.files(item.id) }),
        queryClient.invalidateQueries({ queryKey: itemKeys.filesProbe(item.id) }),
        queryClient.invalidateQueries({ queryKey: itemKeys.audit(item.id) }),
      ]);
      toastSuccess(`Deleted “${deleting.name}”`);
      setDeleting(null);
    } catch (err) {
      setDeleteError(errorMessage(err));
    } finally {
      setDeletePending(false);
    }
  };

  return (
    <div className={styles.files} data-testid="files-panel">
      {query.isError ? (
        <InlineAlert
          arrangement="multi"
          variant="warning"
          title={query.isFetchNextPageError ? "Could not load more files" : "Could not refresh the files"}
          description={errorMessage(query.error)}
          actionLabel="Try again"
          onAction={() => void (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch())}
        />
      ) : null}
      {files.length === 0 ? (
        <p className={styles.muted} data-testid="files-empty">
          No files saved yet.
        </p>
      ) : (
        <>
          <div className={table.card}>
            <div className={table.scroll}>
              <table className={table.table} data-testid="files-table">
                <thead>
                  <tr>
                    <th className={table.th}>Name</th>
                    <th className={table.th}>Type</th>
                    <th className={table.th}>Size</th>
                    <th className={table.th}>Saved</th>
                    <th className={table.th}>
                      <span className={styles.visuallyHidden}>Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {files.map((file) => (
                    <tr key={file.id} className={table.row} data-testid="file-row" data-file-id={file.id}>
                      <td className={table.td}>
                        <span className={styles.fileName} data-testid="file-name">
                          {file.name}
                        </span>
                      </td>
                      <td className={table.td}>
                        <span className={styles.fileType} data-testid="file-media-type">
                          {file.media_type}
                        </span>
                      </td>
                      <td className={`${table.td} ${table.nowrap}`} data-testid="file-size">
                        {formatBytes(file.size)}
                      </td>
                      <td className={`${table.td} ${table.nowrap}`}>
                        <Time iso={file.created_at} />
                      </td>
                      <td className={table.td}>
                        <div className={table.actions}>
                          <ActionButton
                            label="Download"
                            size="sm"
                            variant="ghost"
                            aria-label={`Download ${file.name}`}
                            onPress={() => window.location.assign(fileDownloadUrl(item.id, file.id))}
                          />
                          <ActionButton
                            label="Delete"
                            size="sm"
                            variant="error-secondary"
                            aria-label={`Delete ${file.name}`}
                            onPress={() => {
                              setDeleteError(null);
                              setDeleting(file);
                            }}
                          />
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {query.hasNextPage ? (
            <div>
              <ActionButton
                label={query.isFetchingNextPage ? "Loading…" : "Load more"}
                variant="secondary"
                isDisabled={query.isFetchingNextPage}
                onPress={() => void query.fetchNextPage()}
                data-testid="files-load-more"
              />
            </div>
          ) : null}
        </>
      )}

      {deleting ? (
        <ConfirmDialog
          title={`Delete “${deleting.name}”?`}
          confirmLabel="Delete file"
          danger
          isPending={deletePending}
          error={deleteError}
          onConfirm={() => void remove()}
          onCancel={() => setDeleting(null)}
        >
          <p>
            “{deleting.name}” will be permanently deleted from this item. Pages using it will no longer be
            able to read it. This cannot be undone.
          </p>
        </ConfirmDialog>
      ) : null}
    </div>
  );
}
