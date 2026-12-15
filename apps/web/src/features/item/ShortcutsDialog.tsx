import { ActionButton } from "../../components/ui";
import styles from "./ShortcutsDialog.module.css";

interface ShortcutRow {
  key: string;
  label: string;
}

export function ShortcutsDialog({ canShare, onClose }: { canShare: boolean; onClose: () => void }) {
  const rows: ShortcutRow[] = [
    { key: "D", label: "Toggle details drawer" },
    { key: "C", label: "Open comments" },
    ...(canShare ? [{ key: "S", label: "Open share dialog" }] : []),
    { key: "Esc", label: "Close drawer or dialog" },
    { key: "?", label: "Show or hide these shortcuts" },
  ];

  return (
    <div className={styles.backdrop}>
      <button
        type="button"
        className={styles.scrim}
        aria-label="Close keyboard shortcuts"
        onClick={onClose}
      />
      <div
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-label="Keyboard shortcuts"
        data-testid="shortcuts-dialog"
      >
        <div className={styles.header}>
          <h2 className={styles.title}>Keyboard shortcuts</h2>
          <ActionButton label="Close" variant="secondary" size="sm" onPress={onClose} />
        </div>
        <ul className={styles.list}>
          {rows.map((r) => (
            <li key={r.key} className={styles.row}>
              <span className={styles.desc}>{r.label}</span>
              <kbd className={styles.kbd}>{r.key}</kbd>
            </li>
          ))}
        </ul>
        <p className={styles.note}>Shortcuts are disabled while typing or editing a document.</p>
      </div>
    </div>
  );
}
