import { useDeferredValue } from "react";
import { DesignComparison } from "./DesignComparison";
import type { Design, Variable } from "./design";
import styles from "./TemplateDialog.module.css";

const kinds = {
  text: "Text",
  control: "Control",
  "style-width": "Width · %",
  "style-height": "Height · %",
  number: "Readout",
  width: "Bar width",
  height: "Bar height",
  percent: "Width · %",
  points: "Chart points",
};

export function DesignFields({
  design,
  title,
  busy,
  change,
  reviewed,
  confirm,
}: {
  design: Design;
  title: string;
  busy: boolean;
  change?: (variables: Variable[]) => void;
  reviewed?: boolean;
  confirm?: (value: boolean) => void;
}) {
  const { variables, removed } = design;
  const deferred = useDeferredValue(variables);
  const controls = variables.flatMap((v, i) => (v.kind === "control" ? [{ name: v.name, index: i }] : []));
  return (
    <>
      <DesignComparison
        original={design.original}
        candidate={design.render(change ? deferred : variables, title)}
      />
      {change ? (
        <div className={styles.designFields}>
          <div className={styles.summary}>
            <strong>Check what changed</strong>
            <p>
              Both views omit external resources and source scripts. The template keeps supported styles and
              chart geometry. Inspect those for confidential data too.
            </p>
            <p>
              Removed or replaced · {removed.scripts} custom scripts · {removed.elements} elements ·{" "}
              {removed.attributes} attributes · {removed.styles} style rules
            </p>
            {design.losses.length > 0 ? <p>Excluded: {design.losses.join(", ")}.</p> : null}
            {design.geometry.length > 0 ? (
              <details>
                <summary>Retained styles, geometry and limits ({design.geometry.length})</summary>
                <p className={styles.sourceText}>{design.geometry.join(" · ")}</p>
                <p>
                  If these numbers reveal private information, change them in a separate source copy or use
                  the fictional rebuild.
                </p>
              </details>
            ) : null}
            {removed.scripts > 0 ? (
              <p role="alert">
                Custom JavaScript won’t run in the template. Reconnect supported numeric controls below. For
                other behavior, cancel and adapt the source first.
              </p>
            ) : null}
          </div>
          <strong>Variables · {variables.length}</strong>
          <p>
            Review each original and its replacement. Some dimensions start at their original size. Link a
            readout or bar to a control to keep them in sync.
          </p>
          {variables.map((variable, i) => {
            const update = (patch: Partial<Variable>) =>
              change(variables.map((v, index) => (index === i ? { ...v, ...patch } : v)));
            const label = `Field ${i + 1}`;
            const linked = variable.linked === undefined ? undefined : variables[variable.linked];
            return (
              <fieldset disabled={busy} key={label} className={styles.mapping}>
                <legend>
                  {label} · {kinds[variable.kind]}
                </legend>
                <div className={styles.sourceText} dir="auto">
                  Original · {variable.original || "Empty"}
                </div>
                <label className={styles.number}>
                  Variable name
                  <input
                    value={variable.name}
                    aria-label={`${label} name`}
                    autoComplete="off"
                    maxLength={48}
                    onChange={(e) => update({ name: e.target.value })}
                  />
                </label>
                <label className={styles.number}>
                  {linked ? "Linked value" : "Fictional value"}
                  <input
                    value={linked ? design.valueAt(variables, i) : variable.value}
                    disabled={!!linked}
                    aria-label={`${label} value`}
                    autoComplete="off"
                    maxLength={variable.kind === "points" ? 2400 : 300}
                    onChange={(e) => update({ value: e.target.value })}
                  />
                </label>
                {controls.length > 0 && ["number", "width", "height", "percent"].includes(variable.kind) ? (
                  <label className={styles.number}>
                    Connect to
                    <select
                      aria-label={`${label} control`}
                      value={variable.linked ?? ""}
                      onChange={(e) =>
                        update({ linked: e.target.value === "" ? undefined : Number(e.target.value) })
                      }
                    >
                      <option value="">Independent</option>
                      {controls.map((c) => (
                        <option key={c.index} value={c.index}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
              </fieldset>
            );
          })}
        </div>
      ) : null}
      {confirm ? (
        <label className={styles.inspection}>
          <input
            type="checkbox"
            checked={!!reviewed}
            disabled={busy}
            onChange={(e) => confirm(e.target.checked)}
          />
          I compared the two layouts, verified the remaining styles and chart geometry are safe to share and
          checked the replacement values and bindings.
        </label>
      ) : null}
    </>
  );
}
