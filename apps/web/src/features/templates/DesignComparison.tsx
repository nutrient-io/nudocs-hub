import { useRef, useState, useSyncExternalStore } from "react";
import styles from "./DesignComparison.module.css";
import { staticDesign } from "./design-image";

const phone = "(max-width: 679px)";

function watchWidth(update: () => void) {
  const query = window.matchMedia(phone);
  query.addEventListener("change", update);
  return () => query.removeEventListener("change", update);
}

const views = ["Source", "Both", "Template"] as const;

export function DesignComparison({ original, candidate }: { original: string; candidate: string }) {
  const comparison = useRef<HTMLElement>(null);
  const compact = useSyncExternalStore(
    watchWidth,
    () => window.matchMedia(phone).matches,
    () => false,
  );
  const [choice, setChoice] = useState<(typeof views)[number]>("Both");
  const view = compact && choice === "Both" ? "Template" : choice;
  const source = staticDesign(original);
  const template = staticDesign(candidate);
  if (!source || !template) return <p role="alert">The static comparison is unavailable.</p>;

  return (
    <section ref={comparison} className={styles.comparison} aria-label="Design comparison">
      <div className={styles.bar}>
        <strong>Design preview</strong>
        <div className={styles.switcher}>
          {views.map((name) =>
            name === "Both" && compact ? null : (
              <button
                key={name}
                type="button"
                aria-pressed={name === view}
                onClick={() => {
                  setChoice(name);
                  // The switch may be visible while the sandbox below it
                  // is clipped by the dialog and the browser defers painting.
                  comparison.current?.scrollIntoView({ block: "nearest" });
                }}
              >
                {name}
              </button>
            ),
          )}
        </div>
      </div>
      <div className={view === "Both" ? styles.split : styles.single}>
        {[
          {
            title: "Source layout",
            caption: "Converted source",
            document: source,
            hidden: view === "Template",
          },
          {
            title: "Proposed template",
            caption: "Proposed template",
            document: template,
            hidden: view === "Source",
          },
        ]
          .filter((pane) => !pane.hidden)
          .map((pane) => (
            <figure key={pane.title} className={styles.pane}>
              <figcaption>{pane.caption}</figcaption>
              <div className={styles.frame}>
                <iframe title={pane.title} sandbox="" referrerPolicy="no-referrer" srcDoc={pane.document} />
              </div>
            </figure>
          ))}
      </div>
      <p className={styles.note}>
        The source preview omits scripts, external files and unsupported elements. The PNG shows the first
        1080 × 720 pixels of the proposed template.
      </p>
    </section>
  );
}
