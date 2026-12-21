import { useEffect } from "react";
import { downloadUrl, inlinePdfUrl } from "../../../api/client";
import { recordViewerEvent } from "../../../app/viewerDiagnostics";
import { ActionButton } from "../../../components/ui";
import { KIND_LABEL } from "../../../lib/format";
import type { ViewerProps } from "./types";
import styles from "./viewers.module.css";

/** Native PDF display and original downloads require no external services. */
export function DocumentViewer({ item, version }: ViewerProps) {
  const kind = KIND_LABEL[item.kind];
  useEffect(() => {
    // Native PDF plugins do not consistently emit iframe load events.
    recordViewerEvent(item.kind === "pdf" ? "PDF preview requested" : "Download view");
  }, [item.kind]);
  if (item.kind === "pdf") {
    return (
      <div className={styles.viewer} data-testid="native-pdf-viewer">
        <div className={styles.nativePdfBar}>
          <div className={styles.nativePdfInfo}>
            <span className={styles.nativePdfLabel}>Read-only browser PDF preview</span>
          </div>
          <ActionButton
            label="Download original"
            variant="secondary"
            size="sm"
            onPress={() => window.location.assign(downloadUrl(item.id, version.id))}
            data-testid="viewer-download"
          />
        </div>
        <div className={styles.stage}>
          <iframe
            className={styles.nativePdfFrame}
            src={inlinePdfUrl(item.id, version.id)}
            title={item.title}
            referrerPolicy="no-referrer"
            data-testid="native-pdf-frame"
          />
        </div>
      </div>
    );
  }

  return (
    <div className={styles.unavailable} data-testid="viewer-unavailable">
      <h2 className={styles.unavailableTitle}>{kind} document</h2>
      <p className={styles.muted}>Download the original {kind} file to open it on your device.</p>
      <div>
        <ActionButton
          label="Download original"
          variant="primary"
          onPress={() => window.location.assign(downloadUrl(item.id, version.id))}
          data-testid="viewer-download"
        />
      </div>
    </div>
  );
}
