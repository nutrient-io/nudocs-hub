import { useRef, useState, useSyncExternalStore } from "react";
import styles from "./ViewerDiagnosticsPanel.module.css";
import type { ViewerReport } from "./viewerDiagnostics";

export function ViewerDiagnosticsPanel({ report }: { report: ViewerReport }) {
  const text = useSyncExternalStore(report.subscribe, report.snapshot);
  const output = useRef<HTMLTextAreaElement>(null);
  const [message, setMessage] = useState("");
  if (!text) return null;

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setMessage("Report copied");
    } catch {
      output.current?.focus();
      output.current?.select();
      setMessage("Select and copy the report manually.");
    }
  }
  function clear() {
    report.stop();
    const url = new URL(location.href);
    url.searchParams.delete("diagnostics");
    history.replaceState(history.state, "", url);
  }
  return (
    <details className={styles.panel} data-testid="viewer-diagnostics">
      <summary>Diagnostics</summary>
      <div className={styles.body}>
        <strong>Viewer activity</strong>
        <p>
          Up to 64 events stay in this tab. Seconds restart on each page load. Some sign-in redirects are
          hidden or appear as network errors.
        </p>
        <textarea ref={output} aria-label="Viewer activity" rows={10} readOnly value={text} />
        <div className={styles.actions}>
          <button type="button" onClick={copy}>
            Copy report
          </button>
          <button type="button" onClick={clear}>
            Stop and clear
          </button>
        </div>
        <span role="status">{message}</span>
      </div>
    </details>
  );
}
